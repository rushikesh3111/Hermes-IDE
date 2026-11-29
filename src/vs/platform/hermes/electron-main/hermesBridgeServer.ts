/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as http from 'http';
import { Disposable } from '../../../base/common/lifecycle.js';
import { IHermesBridgeError, IHermesBridgeModel } from '../common/hermesBridge.js';
import { IBridgeAdapter } from './adapters/bridgeAdapter.js';

export class HermesBridgeServer extends Disposable {

	private _server: http.Server | undefined;
	private _port: number = 0;
	private _host: string = '127.0.0.1';

	constructor(
		private readonly getAdapter: (modelId?: string) => IBridgeAdapter,
		private readonly getApiKey: () => string | undefined,
		private readonly getCachedModels: () => readonly IHermesBridgeModel[],
		private readonly onProviderError: (err: IHermesBridgeError) => void,
	) {
		super();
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

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			res.end();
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
			const rawBody = await this.readBody(req);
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
			const result = await adapter.forwardChatCompletions(parsed, this.getApiKey(), res, this.onProviderError, { deferErrorResponse: true });

			if (result && !result.ok && !res.headersSent) {
				// On transient rate-limit (429) or upstream overload (502/503), fall back to other healthy free models
				const shouldFallback = result.isRateLimit || result.status === 502 || result.status === 503;
				let finalResult = result;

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

					for (const candidate of cached.slice(0, 2)) {
						const fallbackAdapter = this.getAdapter(candidate.id);
						const fbResult = await fallbackAdapter.forwardChatCompletions(
							{ ...parsed, model: candidate.id },
							this.getApiKey(),
							res,
							this.onProviderError,
							{ deferErrorResponse: true, maxRetries: 1 }
						);
						if (!fbResult || fbResult.ok || res.headersSent) {
							return;
						}
						finalResult = fbResult;
					}
				}

				const friendlyMessage = finalResult.isRateLimit
					? 'Free model provider is temporarily rate-limited. Retries and fallback models were exhausted — please wait a few seconds and try again.'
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

	private readBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
			req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
			req.on('error', reject);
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

