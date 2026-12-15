/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as http from 'http';
import { Disposable } from '../../../base/common/lifecycle.js';
import { HERMES_WORKBENCH_CLIENT_HEADER, HERMES_WORKBENCH_CLIENT_VALUE, HermesModelEngine, IHermesBridgeError, IHermesBridgeModel } from '../common/hermesBridge.js';
import { IBridgeAdapter, isClientGone } from './adapters/bridgeAdapter.js';

// Agent conversations carry whole documents in tool calls and tool results, so a long session that
// writes a large file easily exceeds a few megabytes. The server only listens for authenticated clients.
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
// An agent loop issues one request per tool step plus auxiliary requests (titles, approvals).
const RATE_LIMIT_MAX_REQUESTS = 600;

export function isAllowedBridgeOrigin(origin: string | undefined): boolean {
	if (!origin) {
		return true;
	}
	if (origin.startsWith('vscode-file://')) {
		return true;
	}
	// Compare the host exactly: a prefix test would also allow hosts such as localhost.example.com
	try {
		const { protocol, hostname } = new URL(origin);
		return (protocol === 'http:' || protocol === 'https:') && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]');
	} catch {
		return false;
	}
}

export class HermesBridgeServer extends Disposable {

	private _server: http.Server | undefined;
	private _port: number = 0;
	private _host: string = '127.0.0.1';
	private readonly _bridgeToken: string = crypto.randomBytes(24).toString('hex');
	private readonly _rateBuckets = new Map<string, number[]>();

	constructor(
		private readonly getAdapter: (modelId?: string) => IBridgeAdapter,
		/** Returns the API key for an engine; a key is only ever sent to the engine it belongs to. */
		private readonly getApiKey: (engine: HermesModelEngine) => string | undefined,
		private readonly getCachedModels: () => readonly IHermesBridgeModel[],
		private readonly onProviderError: (err: IHermesBridgeError) => void,
		private readonly getExtraAllowedTokens?: () => readonly string[],
	) {
		super();
	}

	get token(): string {
		return this._bridgeToken;
	}

	get url(): string {
		const displayHost = this._host === '0.0.0.0' ? '127.0.0.1' : this._host;
		return `http://${displayHost}:${this._port}/v1`;
	}

	async start(preferredPort = 8083, bindHost = '127.0.0.1'): Promise<string> {
		if (this._server && this._host === bindHost) {
			return this.url;
		}
		if (this._server) {
			this._server.close();
			this._server = undefined;
		}
		this._host = bindHost;

		const server = http.createServer((req, res) => {
			this.handleRequest(req, res).catch(err => {
				if (!res.headersSent) {
					res.writeHead(500, { 'Content-Type': 'application/json' });
				}
				res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
			});
		});

		this._server = server;
		server.requestTimeout = 0;

		const listenOn = (port: number) => new Promise<number>((resolve, reject) => {
			const onError = (err: NodeJS.ErrnoException) => {
				server.off('listening', onListening);
				reject(err);
			};
			const onListening = () => {
				server.off('error', onError);
				const addr = server.address();
				resolve(typeof addr === 'object' && addr ? addr.port : port);
			};
			server.once('error', onError);
			server.once('listening', onListening);
			server.listen(port, bindHost);
		});

		try {
			this._port = await listenOn(preferredPort);
		} catch {
			// Fall back to an ephemeral port if preferredPort is occupied
			this._port = await listenOn(0);
		}

		return this.url;
	}

	private isAuthorized(req: http.IncomingMessage): boolean {
		const auth = req.headers['authorization'];
		if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
			return false;
		}
		const supplied = Buffer.from(auth.slice(7).trim(), 'utf8');
		const candidates = [this._bridgeToken, ...(this.getExtraAllowedTokens?.() ?? [])].filter(Boolean);
		for (const candidate of candidates) {
			const expected = Buffer.from(candidate, 'utf8');
			if (supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)) {
				return true;
			}
		}
		return false;
	}

	private checkRateLimit(remoteIp: string): boolean {
		const now = Date.now();
		const cutoff = now - RATE_LIMIT_WINDOW_MS;
		const hits = (this._rateBuckets.get(remoteIp) ?? []).filter(t => t > cutoff);
		if (hits.length >= RATE_LIMIT_MAX_REQUESTS) {
			this._rateBuckets.set(remoteIp, hits);
			return false;
		}
		hits.push(now);
		this._rateBuckets.set(remoteIp, hits);
		return true;
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
		if (origin && !isAllowedBridgeOrigin(origin)) {
			res.writeHead(403, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ error: { message: 'Origin not allowed' } }));
			return;
		}
		if (origin) {
			res.setHeader('Access-Control-Allow-Origin', origin);
			res.setHeader('Vary', 'Origin');
		}
		res.setHeader('Access-Control-Allow-Headers', `Content-Type, Authorization, ${HERMES_WORKBENCH_CLIENT_HEADER}`);
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			res.end();
			return;
		}

		if (!this.isAuthorized(req)) {
			res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
			res.end(JSON.stringify({ error: { message: 'Unauthorized: invalid or missing bridge token' } }));
			return;
		}

		const remoteIp = req.socket.remoteAddress || '127.0.0.1';
		if (!this.checkRateLimit(remoteIp)) {
			res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '10' });
			res.end(JSON.stringify({ error: { message: 'Local bridge rate limit exceeded. Please retry shortly.', type: 'rate_limit_error', code: 429 } }));
			return;
		}

		const reqPath = (req.url ?? '/').split('?')[0];

		if (req.method === 'GET' && (reqPath === '/v1/models' || reqPath === '/models')) {
			const models = this.getCachedModels();
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({
				object: 'list',
				data: models.map(m => ({
					id: m.id,
					object: 'model',
					owned_by: 'hermes',
					context_length: m.contextLength,
					is_free: m.isFree,
				})),
			}));
			return;
		}

		if (req.method === 'POST' && (reqPath === '/v1/chat/completions' || reqPath === '/chat/completions')) {
			let rawBody: string;
			try {
				rawBody = await this.readBody(req, MAX_BODY_BYTES);
			} catch (err) {
				const isTooLarge = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE';
				res.writeHead(isTooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: { message: isTooLarge ? `Request body exceeds the ${MAX_BODY_BYTES / (1024 * 1024)} MB limit` : 'Failed to read request body' } }));
				return;
			}
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(rawBody || '{}');
			} catch {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: { message: 'Invalid JSON request body' } }));
				return;
			}
			const requestedModel = typeof parsed.model === 'string' ? parsed.model : undefined;
			const adapter = this.getAdapter(requestedModel);
			if (requestedModel) {
				res.setHeader('X-Hermes-Model', requestedModel);
				res.setHeader('X-Hermes-Engine', adapter.engine);
			}
			const preserveToolTruncationMarkers = req.headers[HERMES_WORKBENCH_CLIENT_HEADER] === HERMES_WORKBENCH_CLIENT_VALUE;
			const result = await adapter.forwardChatCompletions(parsed, this.getApiKey(adapter.engine), res, this.onProviderError, { deferErrorResponse: true, preserveToolTruncationMarkers });

			if (result && !result.ok && !res.headersSent && !isClientGone(res)) {
				// On transient rate-limit (429), timeout (408), or upstream 5xx (500/502/503/504), fall back to other healthy free models (built-in models only)
				const isCustomModel = Boolean(requestedModel?.startsWith('custom/'));
				const shouldFallback = !isCustomModel && (result.isRateLimit || result.status === 408 || result.status === 500 || result.status === 502 || result.status === 503 || result.status === 504);
				let finalResult = result;
				let activeModel = requestedModel ?? 'default';

				if (shouldFallback) {
					const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
					const preferredOrder = [
						'kilo-auto/free',
						'openrouter/free',
						'nvidia/nemotron-3.5-super-vl:free',
						'nvidia/nemotron-3.5-lightning:free',
						'liquid/lfm-3-1.7b:free',
						'baidu/ernie-5.5-flash-preview:free',
					];
					const cached = this.getCachedModels().filter(m =>
						m.id !== requestedModel &&
						m.isFree &&
						(!hasTools || m.supportsTools)
					);
					cached.sort((a, b) => {
						const ia = preferredOrder.indexOf(a.id);
						const ib = preferredOrder.indexOf(b.id);
						if (ia !== -1 && ib !== -1) { return ia - ib; }
						if (ia !== -1) { return -1; }
						if (ib !== -1) { return 1; }
						return 0;
					});

					for (const candidate of cached.slice(0, 3)) {
						if (isClientGone(res)) {
							return;
						}
						const fallbackAdapter = this.getAdapter(candidate.id);
						res.setHeader('X-Hermes-Model', candidate.id);
						res.setHeader('X-Hermes-Engine', fallbackAdapter.engine);
						const fbResult = await fallbackAdapter.forwardChatCompletions(
							{ ...parsed, model: candidate.id },
							this.getApiKey(fallbackAdapter.engine),
							res,
							this.onProviderError,
							{ deferErrorResponse: true, maxRetries: 1, preserveToolTruncationMarkers }
						);
						if (!fbResult || fbResult.ok || res.headersSent) {
							return;
						}
						activeModel = candidate.id;
						finalResult = fbResult;
					}
				}

				const friendlyMessage = finalResult.isRateLimit
					? `Model provider (${activeModel}) is rate-limited and no fallback model could answer. ${finalResult.message}`
					: finalResult.status === 401 || finalResult.status === 403
						? `Authentication failed for model (${activeModel}): ${finalResult.message}`
						: finalResult.message;
				this.onProviderError({
					engine: adapter.engine,
					code: finalResult.status,
					message: friendlyMessage,
					isRateLimit: finalResult.isRateLimit,
				});
				res.writeHead(finalResult.status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					error: {
						message: friendlyMessage,
						type: finalResult.isRateLimit ? 'rate_limit_error' : 'upstream_error',
						code: finalResult.status,
					},
				}));
			}
			return;
		}

		res.writeHead(404, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: { message: `Not found: ${reqPath}` } }));
	}

	private readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			let total = 0;
			let settled = false;
			req.on('data', chunk => {
				if (settled) { return; }
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				total += buf.length;
				if (total > maxBytes) {
					settled = true;
					req.resume();
					reject(new Error('PAYLOAD_TOO_LARGE'));
					return;
				}
				chunks.push(buf);
			});
			req.on('end', () => {
				if (!settled) {
					settled = true;
					resolve(Buffer.concat(chunks).toString('utf8'));
				}
			});
			req.on('error', err => {
				if (!settled) {
					settled = true;
					reject(err);
				}
			});
		});
	}

	override dispose(): void {
		if (this._server) {
			this._server.close();
			this._server = undefined;
		}
		super.dispose();
	}
}

