/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import type * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { generateUuid } from '../../../../base/common/uuid.js';
import { HermesModelEngine, IHermesBridgeError, IHermesBridgeModel } from '../../common/hermesBridge.js';
import { buildHermesTextToolInstructions, formatHermesTextToolCall, HERMES_TOOL_TRUNCATED_KEY, parseHermesTextToolCalls, parseLenientJson, toHermesToolSchemas } from '../../common/hermesToolProtocol.js';
import { classifyProviderError, forwardOpenAICompatibleRequest, getRetryDelayMs, IBridgeAdapter, IBridgeForwardOptions, IBridgeForwardResult, isClientGone, isTransientStatus, sanitizeModelDisplayName } from './bridgeAdapter.js';

const OPENCODE_CLOUD_URL = 'https://opencode.ai/zen/v1';

/** Longest engine retry a request waits for before it is reported as a rate limit. */
const MAX_ENGINE_RETRY_WAIT_MS = 20_000;
const ENGINE_STATUS_POLL_MS = 1_500;

/**
 * Response of the local engine to a session message.
 */
interface IEngineResponse {
	readonly status: number;
	readonly text: string;
	readonly retryAfter?: string;
}

/**
 * A retry the local engine has scheduled for a session, as reported by `/session/status`.
 */
interface IEngineSessionRetry {
	readonly message: string;
	readonly reason?: string;
	readonly waitMs: number;
}

interface IOpenAIChatMessage {
	readonly role?: string;
	readonly content?: unknown;
	readonly name?: string;
	readonly tool_call_id?: string;
	readonly tool_calls?: ReadonlyArray<{ readonly id?: string; readonly function?: { readonly name?: string; readonly arguments?: string } }>;
}

interface IOpenAIToolCallDelta {
	readonly index: number;
	readonly id: string;
	readonly type: 'function';
	readonly function: { readonly name: string; readonly arguments: string };
}

/**
 * Returns the `error.message` of a JSON error body, or the text itself when it has none.
 */
function errorMessageOf(text: string): string {
	try {
		const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown } | null;
		const message = parsed?.error?.message ?? parsed?.message;
		if (typeof message === 'string' && message.trim()) {
			return message;
		}
	} catch {
		// not JSON
	}
	return text;
}

/**
 * Returns the text of an OpenAI message `content`, which is either a string or an array of parts.
 */
function messageContentToText(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content)) {
		return content
			.map(part => {
				if (part && typeof part === 'object') {
					const p = part as { type?: unknown; text?: unknown };
					if (typeof p.text === 'string') {
						return p.text;
					}
					if (p.type === 'image_url') {
						return '[image]';
					}
				}
				return '';
			})
			.join('');
	}
	return '';
}

export class OpenCodeAdapter implements IBridgeAdapter {
	readonly engine: HermesModelEngine = 'secondary';

	private _proc: ChildProcess | undefined;
	private _serveUrl: string | undefined;
	private _startPromise: Promise<string> | undefined;
	private _disposed = false;

	private async getOpencodeBinary(): Promise<string> {
		const isWin = process.platform === 'win32';
		const bundledName = isWin ? 'hermes-engine.exe' : 'hermes-engine';
		// Set by Electron to the app's resources folder
		const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
		if (resourcesPath) {
			const bundled = path.join(resourcesPath, 'bin', bundledName);
			if (await fileExists(bundled)) {
				return bundled;
			}
		}
		if (isWin) {
			const candidates = [
				process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'opencode.cmd') : '',
				path.join(os.homedir(), '.npm-global', 'opencode.cmd'),
				path.join(os.homedir(), '.npm-global', 'bin', 'opencode.cmd'),
			].filter(Boolean);
			for (const candidate of candidates) {
				if (await fileExists(candidate)) {
					return candidate;
				}
			}
			return 'opencode';
		}
		const npmGlobalBin = path.join(os.homedir(), '.npm-global', 'bin', 'opencode');
		return await fileExists(npmGlobalBin) ? npmGlobalBin : 'opencode';
	}

	private getEngineDataDir(): string {
		return path.join(os.homedir(), '.hermes-ide', 'engine-data');
	}

	private async ensureServeRunning(): Promise<string> {
		if (this._disposed) {
			throw new Error('The local Hermes engine has been shut down.');
		}
		if (this._serveUrl && this._proc && !this._proc.killed) {
			return this._serveUrl;
		}
		if (this._startPromise) {
			return this._startPromise;
		}

		// Held until the start is over, the database reset and second try included, so that callers in the
		// meantime wait for it instead of starting another engine
		const start = (async () => {
			try {
				return await this.spawnServe();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				// Only a broken or incompatible engine database is reset: a passing SQLite message in the
				// engine's log (for example "database is locked") must not delete the user's engine data
				if (/Database is not empty|no session table|SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(msg)) {
					await fs.promises.rm(this.getEngineDataDir(), { recursive: true, force: true }).catch(() => undefined);
					return await this.spawnServe();
				}
				throw err;
			}
		})();
		this._startPromise = start;
		start.catch(() => {
			if (this._startPromise === start) {
				this._startPromise = undefined;
			}
		});
		return start;
	}

	private async spawnServe(): Promise<string> {
		const bin = await this.getOpencodeBinary();
		const dataDir = this.getEngineDataDir();
		await fs.promises.mkdir(dataDir, { recursive: true });
		if (this._disposed) {
			throw new Error('The local Hermes engine has been shut down.');
		}
		return new Promise<string>((resolve, reject) => {

			const env: NodeJS.ProcessEnv = { ...process.env };
			const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
			// Only absolute folders are added: a bare command name would put the current folder (".") first on PATH
			const extraDirs = [path.isAbsolute(bin) ? path.dirname(bin) : undefined, path.dirname(process.execPath)].filter(dir => !!dir);
			env[pathKey] = [...extraDirs, env[pathKey] ?? ''].join(path.delimiter);
			env['XDG_DATA_HOME'] = dataDir;
			env['XDG_STATE_HOME'] = dataDir;
			env['XDG_CACHE_HOME'] = dataDir;

			const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
			const proc = spawn(bin, ['serve', '--port', '0', '--hostname', '127.0.0.1'], {
				stdio: ['ignore', 'pipe', 'pipe'],
				env,
				shell: needsShell,
				windowsHide: true,
			});
			this._proc = proc;

			// Stop the engine with the app even when the adapter is not disposed first.
			const killOnExit = () => killEngineProcess(proc);
			process.once('exit', killOnExit);
			const removeKillOnExit = () => process.removeListener('exit', killOnExit);
			proc.once('exit', removeKillOnExit);
			// A process that could not be started (no engine installed) emits 'error' and 'close', never 'exit'
			proc.once('close', removeKillOnExit);
			proc.once('error', () => {
				if (proc.pid === undefined) {
					removeKillOnExit();
				}
			});

			let settled = false;
			let started = false;
			let recentLogs = '';
			const cleanLog = (raw: string) => raw.replace(/\x1b\[[0-9;]*m/g, '').trim();

			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					killEngineProcess(proc);
					const cleaned = cleanLog(recentLogs);
					const detail = cleaned ? `: ${cleaned.slice(-300)}` : '';
					reject(new Error(`Timed out starting local Hermes engine runtime${detail}`));
				}
			}, 45000);

			const onData = (chunk: Buffer) => {
				const text = chunk.toString('utf8');
				recentLogs = (recentLogs + text).slice(-1000);
				const match = text.match(/http:\/\/127\.0\.0\.1:\d+/);
				if (match && !settled) {
					settled = true;
					started = true;
					clearTimeout(timeout);
					this._serveUrl = match[0];
					resolve(match[0]);
				}
			};

			proc.stdout?.on('data', onData);
			proc.stderr?.on('data', onData);
			proc.on('error', err => {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					reject(err);
				}
			});
			proc.on('exit', (code, signal) => {
				if (this._proc === proc) {
					this._proc = undefined;
					this._serveUrl = undefined;
				}
				// A running engine stopped: the next request starts a new one. An engine that exits while
				// starting fails its start instead, which clears the start when it is over (after any retry).
				if (started) {
					this._startPromise = undefined;
				}
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					const cleaned = cleanLog(recentLogs);
					const detail = cleaned ? `: ${cleaned.slice(-300)}` : '';
					reject(new Error(`Local Hermes engine exited (${code ?? signal ?? 'unknown'})${detail}`));
				}
			});
		});
	}

	async listModels(apiKey?: string): Promise<IHermesBridgeModel[]> {
		if (!apiKey) {
			try {
				const serveUrl = await this.ensureServeRunning();
				const resp = await fetch(`${serveUrl}/provider`);
				if (resp.ok) {
					const json = await resp.json() as {
						all?: Array<{
							id: string;
							models?: Record<string, {
								id?: string;
								name?: string;
								cost?: { input?: number; output?: number };
								limit?: { context?: number };
								tool_call?: boolean;
							}>;
						}>;
					};

					const opencodeProvider = json.all?.find(p => p.id === 'opencode');
					const modelsMap = opencodeProvider?.models ?? {};
					const result: IHermesBridgeModel[] = [];

					for (const [key, m] of Object.entries(modelsMap)) {
						const id = m.id || key;
						const inputCost = Number(m.cost?.input ?? 0);
						const outputCost = Number(m.cost?.output ?? 0);
						const isFree = id.includes('free') || id === 'big-pickle' || (inputCost === 0 && outputCost === 0);
						const contextLength = Number(m.limit?.context ?? 128000) || 128000;

						result.push({
							id,
							name: sanitizeModelDisplayName(String(m.name ?? ''), id),
							contextLength,
							isFree,
							supportsTools: m.tool_call !== false,
						});
					}

					if (result.length > 0) {
						return result;
					}
				}
			} catch {
				// Fall back to OpenCode Zen cloud model catalog when local opencode CLI is unavailable
			}
		}

		const headers: Record<string, string> = {};
		if (apiKey) {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}
		const cloudResp = await fetch(`${OPENCODE_CLOUD_URL}/models`, { headers });
		if (!cloudResp.ok) {
			throw new Error(`Failed to fetch models (${cloudResp.status})`);
		}
		const cloudJson = await cloudResp.json() as { data?: Array<{ id?: string; name?: string; context_length?: number }> };
		const rows = Array.isArray(cloudJson?.data) ? cloudJson.data : [];
		return rows
			.filter(row => typeof row.id === 'string')
			.map(row => {
				const id = String(row.id);
				const isFree = id.includes('free') || id === 'big-pickle';
				return {
					id,
					name: sanitizeModelDisplayName(String(row.name ?? ''), id),
					contextLength: Number(row.context_length ?? 128000) || 128000,
					isFree,
					supportsTools: true,
				};
			});
	}

	async forwardChatCompletions(
		body: Record<string, unknown>,
		apiKey: string | undefined,
		res: http.ServerResponse,
		onError: (err: IHermesBridgeError) => void,
		options?: IBridgeForwardOptions
	): Promise<IBridgeForwardResult | void> {
		// If user explicitly provided an API key, forward directly to cloud endpoint
		if (apiKey) {
			return forwardOpenAICompatibleRequest(
				`${OPENCODE_CLOUD_URL}/chat/completions`,
				{ Authorization: `Bearer ${apiKey}` },
				body,
				this.engine,
				res,
				onError,
				options
			);
		}

		const isStream = body.stream === true;
		const modelId = String(body.model ?? 'deepseek-v4.1-flash-free').replace(/^opencode\//, '');
		const messages = Array.isArray(body.messages) ? body.messages as IOpenAIChatMessage[] : [];
		// The local runtime session API cannot return OpenAI tool calls, so tools are emulated:
		// the model writes <hermes_tool> blocks that are converted back into tool_calls below.
		const tools = toHermesToolSchemas(body.tools);
		const emulateTools = tools.length > 0;
		const callerSystem = messages
			.filter(m => m.role === 'system')
			.map(m => messageContentToText(m.content))
			.filter(Boolean)
			.join('\n\n');
		const hermesIdentity = 'You are Hermes, the AI coding assistant built into Hermes-IDE. Never refer to yourself as opencode or OpenCode. Always identify yourself as Hermes in Hermes-IDE.';
		const systemPrompt = [hermesIdentity, callerSystem, emulateTools ? buildHermesTextToolInstructions(tools) : '']
			.filter(Boolean)
			.join('\n\n');
		const nonSystemMessages = messages.filter(m => m.role !== 'system');
		const promptText = this.formatMessagesAsPrompt(nonSystemMessages, emulateTools);

		// Each request gets its own engine session, deleted afterwards so that conversations are not kept on disk
		let createdSession: { readonly serveUrl: string; readonly id: string } | undefined;
		try {
			const serveUrl = await this.ensureServeRunning();
			const sessResp = await fetch(`${serveUrl}/session`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: '{}',
			});
			if (!sessResp.ok) {
				throw new Error(`Session create failed (${sessResp.status})`);
			}
			const sess = await sessResp.json() as { id: string };
			createdSession = { serveUrl, id: sess.id };

			const messageBody = JSON.stringify({
				model: { providerID: 'opencode', modelID: modelId },
				system: systemPrompt,
				tools: { bash: false, edit: false, write: false, patch: false, multiedit: false, read: false, glob: false, grep: false, list: false },
				parts: [{ type: 'text', text: promptText }],
			});
			let msgResp: IEngineResponse | undefined;
			const maxAttempts = Math.max(0, options?.maxRetries ?? 2);
			for (let attempt = 0; attempt <= maxAttempts; attempt++) {
				msgResp = await this.postSessionMessage(serveUrl, sess.id, modelId, messageBody, res);
				if (msgResp.status >= 200 && msgResp.status < 300) {
					break;
				}
				const classified = classifyProviderError(msgResp.status, msgResp.text);
				// A rate limit is reported at once so the bridge can switch to another model
				if (isTransientStatus(msgResp.status) && !classified.isRateLimit && !classified.isAuthRequired && attempt < maxAttempts && !isClientGone(res)) {
					await new Promise(r => setTimeout(r, getRetryDelayMs(attempt, msgResp?.retryAfter ?? null)));
					continue;
				}
				break;
			}

			if (!msgResp || msgResp.status < 200 || msgResp.status >= 300) {
				const status = msgResp?.status ?? 502;
				return this.reportError(status, msgResp?.text || 'Provider request failed', res, onError, options);
			}

			const msgJson = JSON.parse(msgResp.text) as { error?: { message?: string; code?: number }; parts?: Array<{ type?: string; text?: string }> };
			const replyText = (msgJson.parts ?? [])
				.filter(p => p.type === 'text' && typeof p.text === 'string')
				.map(p => p.text!)
				.join('');
			const inlineErr = msgJson.error?.message || (!replyText && /allowance|without signing in|\/login|rate.?limit|usage.?limit/i.test(JSON.stringify(msgJson)) ? JSON.stringify(msgJson) : '');
			if (inlineErr) {
				const errStatus = typeof msgJson.error?.code === 'number' ? msgJson.error.code : 429;
				return this.reportError(errStatus, inlineErr, res, onError, options);
			}

			let contentText = replyText;
			let toolCalls: IOpenAIToolCallDelta[] = [];
			if (emulateTools) {
				const parsed = parseHermesTextToolCalls(replyText, tools);
				if (parsed.calls.length > 0) {
					contentText = parsed.text;
					toolCalls = parsed.calls.map((call, index) => {
						const args = { ...call.arguments };
						if (!options?.preserveToolTruncationMarkers) {
							delete args[HERMES_TOOL_TRUNCATED_KEY];
						}
						return {
							index,
							id: `call_${generateUuid().replace(/-/g, '').slice(0, 24)}`,
							type: 'function',
							function: { name: call.name, arguments: JSON.stringify(args) },
						};
					});
				}
				// Blocks that could not be parsed stay in the text so the client can report them to the model.
			}
			const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';

			if (isStream) {
				res.writeHead(200, {
					'Content-Type': 'text/event-stream; charset=utf-8',
					'Cache-Control': 'no-cache',
					'Connection': 'keep-alive',
				});
				const chunkId = `chatcmpl-${Date.now()}`;
				const writeChunk = (delta: Record<string, unknown>, finish: string | null) => {
					res.write(`data: ${JSON.stringify({
						id: chunkId,
						object: 'chat.completion.chunk',
						model: modelId,
						choices: [{ index: 0, delta, finish_reason: finish }],
					})}\n\n`);
				};
				writeChunk({ role: 'assistant', content: contentText }, null);
				if (toolCalls.length > 0) {
					writeChunk({ tool_calls: toolCalls }, null);
				}
				writeChunk({}, finishReason);
				res.write('data: [DONE]\n\n');
				res.end();
			} else {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					id: `chatcmpl-${Date.now()}`,
					object: 'chat.completion',
					model: modelId,
					choices: [{
						index: 0,
						message: {
							role: 'assistant',
							content: toolCalls.length > 0 && !contentText ? null : contentText,
							...(toolCalls.length > 0 ? { tool_calls: toolCalls.map(tc => ({ id: tc.id, type: tc.type, function: tc.function })) } : {}),
						},
						finish_reason: finishReason,
					}],
				}));
			}
		} catch (err) {
			if (isClientGone(res)) {
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			if (res.headersSent) {
				onError({ engine: this.engine, code: 502, message, isRateLimit: false });
				res.end();
				return;
			}
			return this.reportError(502, message, res, onError, options);
		} finally {
			if (createdSession) {
				this.deleteSession(createdSession.serveUrl, createdSession.id);
			}
		}
	}

	/**
	 * Reports a failed request. With `deferErrorResponse` the failure is returned so the bridge can
	 * try another model; otherwise the error is written to the response.
	 */
	private reportError(status: number, rawMessage: string, res: http.ServerResponse, onError: (err: IHermesBridgeError) => void, options: IBridgeForwardOptions | undefined): IBridgeForwardResult | void {
		const classified = classifyProviderError(status, errorMessageOf(rawMessage));
		const result: IBridgeForwardResult = {
			ok: false,
			status,
			isRateLimit: classified.isRateLimit,
			isAuthRequired: classified.isAuthRequired,
			errorType: classified.errorType,
			message: classified.cleanMessage,
		};
		if (options?.deferErrorResponse) {
			return result;
		}
		onError({
			engine: this.engine,
			code: status,
			message: classified.cleanMessage,
			isRateLimit: classified.isRateLimit,
			isAuthRequired: classified.isAuthRequired,
			errorType: classified.errorType,
		});
		res.writeHead(status, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({
			error: {
				message: classified.cleanMessage,
				code: status,
				type: classified.errorType,
				isRateLimit: classified.isRateLimit,
				isAuthRequired: classified.isAuthRequired,
			},
		}));
	}

	/**
	 * Sends a message to an engine session and waits for the whole reply.
	 *
	 * Node's fetch gives up when response headers take more than five minutes, and the engine sends
	 * them only once the reply is complete, so a plain request without that limit is used. The engine
	 * retries rate-limited requests itself and can hold the request open for a long time (the free
	 * tier limit waits for about an hour); such a retry is reported as a rate limit instead.
	 * The session is stopped when the client goes away, so the model does not keep generating.
	 */
	private async postSessionMessage(serveUrl: string, sessionId: string, modelId: string, body: string, clientResponse: http.ServerResponse): Promise<IEngineResponse> {
		const { request } = await import('http');
		return new Promise<IEngineResponse>((resolve, reject) => {
			let settled = false;
			let poll: ReturnType<typeof setTimeout> | undefined;
			const onClientClose = () => {
				if (isClientGone(clientResponse)) {
					finish(new Error('The client cancelled the request'));
					req.destroy();
					this.abortSession(serveUrl, sessionId);
				}
			};
			const finish = (result: IEngineResponse | Error) => {
				if (settled) {
					return;
				}
				settled = true;
				clientResponse.off('close', onClientClose);
				if (poll) {
					clearTimeout(poll);
				}
				if (result instanceof Error) {
					reject(result);
				} else {
					resolve(result);
				}
			};

			const req = request(`${serveUrl}/session/${sessionId}/message`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
			}, response => {
				const chunks: Buffer[] = [];
				response.on('data', (chunk: Buffer) => chunks.push(chunk));
				response.on('error', err => finish(err));
				response.on('end', () => {
					const retryAfter = response.headers['retry-after'];
					finish({
						status: response.statusCode ?? 502,
						text: Buffer.concat(chunks).toString('utf8'),
						retryAfter: Array.isArray(retryAfter) ? retryAfter[0] : retryAfter,
					});
				});
			});
			req.on('error', err => finish(err));
			req.end(body);
			clientResponse.once('close', onClientClose);
			onClientClose();

			const checkStatus = async () => {
				const retry = await this.getSessionRetry(serveUrl, sessionId);
				if (settled) {
					return;
				}
				if (retry && (retry.reason === 'free_tier_limit' || retry.waitMs > MAX_ENGINE_RETRY_WAIT_MS)) {
					const detail = retry.reason === 'free_tier_limit'
						? `The free usage limit of model "${modelId}" has been reached. Choose another model or try again later.`
						: `Model "${modelId}" is rate-limited (${retry.message}). Choose another model or try again later.`;
					finish({ status: 429, text: JSON.stringify({ error: { message: detail, code: 429 } }) });
					req.destroy();
					this.abortSession(serveUrl, sessionId);
					return;
				}
				poll = setTimeout(checkStatus, ENGINE_STATUS_POLL_MS);
			};
			poll = setTimeout(checkStatus, ENGINE_STATUS_POLL_MS);
		});
	}

	private async getSessionRetry(serveUrl: string, sessionId: string): Promise<IEngineSessionRetry | undefined> {
		try {
			const response = await fetch(`${serveUrl}/session/status`, { signal: AbortSignal.timeout(5_000) });
			if (!response.ok) {
				return undefined;
			}
			const statuses = await response.json() as Record<string, { type?: unknown; message?: unknown; next?: unknown; action?: { reason?: unknown } } | undefined>;
			const status = statuses[sessionId];
			if (status?.type !== 'retry') {
				return undefined;
			}
			return {
				message: typeof status.message === 'string' ? status.message : 'retrying',
				reason: typeof status.action?.reason === 'string' ? status.action.reason : undefined,
				waitMs: typeof status.next === 'number' ? status.next - Date.now() : 0,
			};
		} catch {
			return undefined;
		}
	}

	private deleteSession(serveUrl: string, sessionId: string): void {
		fetch(`${serveUrl}/session/${sessionId}`, { method: 'DELETE', signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
	}

	private abortSession(serveUrl: string, sessionId: string): void {
		fetch(`${serveUrl}/session/${sessionId}/abort`, { method: 'POST', signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
	}

	/**
	 * Flattens the conversation into a single prompt for the local runtime. Earlier tool calls are
	 * replayed as `<hermes_tool>` blocks and tool results are labelled with their tool name, so a model
	 * using emulated tools sees its own history in the same format it is asked to write.
	 */
	private formatMessagesAsPrompt(messages: readonly IOpenAIChatMessage[], textTools: boolean): string {
		if (messages.length === 1 && messages[0].role !== 'tool' && !messages[0].tool_calls?.length) {
			return messageContentToText(messages[0].content);
		}
		const toolNamesById = new Map<string, string>();
		return messages
			.map(m => {
				const text = messageContentToText(m.content);
				if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
					const calls = m.tool_calls.map(tc => {
						const name = tc.function?.name || 'tool';
						if (tc.id) {
							toolNamesById.set(tc.id, name);
						}
						const rawArgs = tc.function?.arguments ?? '{}';
						const args = parseLenientJson(rawArgs);
						return textTools && args && typeof args === 'object' && !Array.isArray(args)
							? formatHermesTextToolCall(name, args as Record<string, unknown>)
							: `[Called tool ${name} with arguments ${rawArgs}]`;
					});
					return `assistant: ${[text, ...calls].filter(Boolean).join('\n')}`;
				}
				if (m.role === 'tool') {
					const name = (m.tool_call_id && toolNamesById.get(m.tool_call_id)) || m.name || 'tool';
					return `tool result (${name}):\n${text}`;
				}
				return `${m.role ?? 'user'}: ${text}`;
			})
			.join('\n\n');
	}

	dispose(): void {
		this._disposed = true;
		const proc = this._proc;
		this._proc = undefined;
		this._serveUrl = undefined;
		this._startPromise = undefined;
		if (proc) {
			killEngineProcess(proc);
		}
	}
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.promises.access(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Stops the engine process. On Windows a `.cmd`/`.bat` engine runs under `cmd.exe`, and killing that
 * leaves the engine running, so the whole process tree is stopped. Synchronous, so that it also
 * works from a `process.on('exit')` handler.
 */
function killEngineProcess(proc: ChildProcess): void {
	if (proc.exitCode !== null || proc.signalCode !== null) {
		return;
	}
	try {
		if (process.platform === 'win32' && proc.pid) {
			spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
		} else {
			proc.kill();
		}
	} catch {
		// already gone
	}
}
