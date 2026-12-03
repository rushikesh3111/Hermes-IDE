/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import type * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { HermesModelEngine, IHermesBridgeError, IHermesBridgeModel } from '../../common/hermesBridge.js';
import { classifyProviderError, forwardOpenAICompatibleRequest, getRetryDelayMs, IBridgeAdapter, isTransientStatus, sanitizeModelDisplayName } from './bridgeAdapter.js';

const OPENCODE_CLOUD_URL = 'https://opencode.ai/zen/v1';

export class OpenCodeAdapter implements IBridgeAdapter {
	readonly engine: HermesModelEngine = 'secondary';

	private _proc: ChildProcess | undefined;
	private _serveUrl: string | undefined;
	private _startPromise: Promise<string> | undefined;

	private getOpencodeBinary(): string {
		const isWin = process.platform === 'win32';
		const bundledName = isWin ? 'hermes-engine.exe' : 'hermes-engine';
		if (process.resourcesPath) {
			const bundled = path.join(process.resourcesPath, 'bin', bundledName);
			if (fs.existsSync(bundled)) {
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
				if (fs.existsSync(candidate)) {
					return candidate;
				}
			}
			return 'opencode';
		}
		const npmGlobalBin = path.join(os.homedir(), '.npm-global', 'bin', 'opencode');
		return fs.existsSync(npmGlobalBin) ? npmGlobalBin : 'opencode';
	}

	private getEngineDataDir(): string {
		return path.join(os.homedir(), '.hermes-ide', 'engine-data');
	}

	private async ensureServeRunning(): Promise<string> {
		if (this._serveUrl && this._proc && !this._proc.killed) {
			return this._serveUrl;
		}
		if (this._startPromise) {
			return this._startPromise;
		}

		this._startPromise = (async () => {
			try {
				return await this.spawnServe();
			} catch (err) {
				this._startPromise = undefined;
				const msg = err instanceof Error ? err.message : String(err);
				if (/Database is not empty|no session table|SQLITE/i.test(msg)) {
					try {
						fs.rmSync(this.getEngineDataDir(), { recursive: true, force: true });
					} catch {
						// ignore cleanup failure
					}
					return await this.spawnServe();
				}
				throw err;
			}
		})();

		return this._startPromise;
	}

	private spawnServe(): Promise<string> {
		return new Promise<string>((resolve, reject) => {
			const bin = this.getOpencodeBinary();
			const dataDir = this.getEngineDataDir();
			fs.mkdirSync(dataDir, { recursive: true });

			const env: NodeJS.ProcessEnv = { ...process.env };
			const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
			env[pathKey] = `${path.dirname(bin)}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${env[pathKey] ?? ''}`;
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

			let settled = false;
			let recentLogs = '';
			const cleanLog = (raw: string) => raw.replace(/\x1b\[[0-9;]*m/g, '').trim();

			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					this._startPromise = undefined;
					try {
						proc.kill();
					} catch {
						// ignore
					}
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
					clearTimeout(timeout);
					this._serveUrl = match[0];
					resolve(this._serveUrl);
				}
			};

			proc.stdout?.on('data', onData);
			proc.stderr?.on('data', onData);
			proc.on('error', err => {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					this._startPromise = undefined;
					reject(err);
				}
			});
			proc.on('exit', (code, signal) => {
				this._serveUrl = undefined;
				this._startPromise = undefined;
				this._proc = undefined;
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
		onError: (err: IHermesBridgeError) => void
	): Promise<void> {
		// If user explicitly provided an API key, forward directly to cloud endpoint
		if (apiKey) {
			await forwardOpenAICompatibleRequest(
				`${OPENCODE_CLOUD_URL}/chat/completions`,
				{ Authorization: `Bearer ${apiKey}` },
				body,
				this.engine,
				res,
				onError
			);
			return;
		}

		const isStream = body.stream === true;
		const modelId = String(body.model ?? 'deepseek-v4.1-flash-free').replace(/^opencode\//, '');
		const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: string }> : [];
		const callerSystem = messages
			.filter(m => m.role === 'system' && typeof m.content === 'string')
			.map(m => m.content!)
			.join('\n\n');
		const hermesIdentity = 'You are Hermes, the AI coding assistant built into Hermes-IDE. Never refer to yourself as opencode or OpenCode. Always identify yourself as Hermes in Hermes-IDE.';
		const systemPrompt = callerSystem ? `${hermesIdentity}\n\n${callerSystem}` : hermesIdentity;
		const nonSystemMessages = messages.filter(m => m.role !== 'system');
		const promptText = this.formatMessagesAsPrompt(nonSystemMessages);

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

			let msgResp: Response | undefined;
			let lastErrText = '';
			let lastStatus = 502;
			for (let attempt = 0; attempt <= 2; attempt++) {
				msgResp = await fetch(`${serveUrl}/session/${sess.id}/message`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						model: { providerID: 'opencode', modelID: modelId },
						system: systemPrompt,
						tools: { bash: false, edit: false, write: false, patch: false, multiedit: false, read: false, glob: false, grep: false, list: false },
						parts: [{ type: 'text', text: promptText }],
					}),
				});
				if (msgResp.ok) {
					break;
				}
				lastStatus = msgResp.status;
				lastErrText = await msgResp.text().catch(() => msgResp?.statusText ?? 'Upstream error');
				const classified = classifyProviderError(lastStatus, lastErrText);
				if (isTransientStatus(lastStatus) && !classified.isAuthRequired && attempt < 2) {
					await new Promise(r => setTimeout(r, getRetryDelayMs(attempt, msgResp!.headers.get('retry-after'))));
					continue;
				}
				break;
			}

			if (!msgResp || !msgResp.ok) {
				const classified = classifyProviderError(lastStatus, lastErrText || 'Provider request failed');
				onError({
					engine: this.engine,
					code: lastStatus,
					message: classified.cleanMessage,
					isRateLimit: classified.isRateLimit,
					isAuthRequired: classified.isAuthRequired,
					errorType: classified.errorType,
				});
				res.writeHead(lastStatus, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					error: {
						message: classified.cleanMessage,
						code: lastStatus,
						type: classified.errorType,
						isRateLimit: classified.isRateLimit,
						isAuthRequired: classified.isAuthRequired,
					},
				}));
				return;
			}

			const msgJson = await msgResp.json() as { error?: { message?: string; code?: number }; parts?: Array<{ type?: string; text?: string }> };
			const replyText = (msgJson.parts ?? [])
				.filter(p => p.type === 'text' && typeof p.text === 'string')
				.map(p => p.text!)
				.join('');
			const inlineErr = msgJson.error?.message || (!replyText && /allowance|without signing in|\/login|rate.?limit/i.test(JSON.stringify(msgJson)) ? JSON.stringify(msgJson) : '');
			if (inlineErr) {
				const errStatus = typeof msgJson.error?.code === 'number' ? msgJson.error.code : 429;
				const classified = classifyProviderError(errStatus, inlineErr);
				onError({
					engine: this.engine,
					code: errStatus,
					message: classified.cleanMessage,
					isRateLimit: classified.isRateLimit,
					isAuthRequired: classified.isAuthRequired,
					errorType: classified.errorType,
				});
				res.writeHead(errStatus, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					error: {
						message: classified.cleanMessage,
						code: errStatus,
						type: classified.errorType,
						isRateLimit: classified.isRateLimit,
						isAuthRequired: classified.isAuthRequired,
					},
				}));
				return;
			}

			if (isStream) {
				res.writeHead(200, {
					'Content-Type': 'text/event-stream; charset=utf-8',
					'Cache-Control': 'no-cache',
					'Connection': 'keep-alive',
				});
				const chunkId = `chatcmpl-${Date.now()}`;
				res.write(`data: ${JSON.stringify({
					id: chunkId,
					object: 'chat.completion.chunk',
					model: modelId,
					choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
				})}\n\n`);
				res.write(`data: ${JSON.stringify({
					id: chunkId,
					object: 'chat.completion.chunk',
					model: modelId,
					choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
				})}\n\n`);
				res.write('data: [DONE]\n\n');
				res.end();
			} else {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					id: `chatcmpl-${Date.now()}`,
					object: 'chat.completion',
					model: modelId,
					choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
				}));
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			onError({ engine: this.engine, code: 502, message, isRateLimit: false });
			if (!res.headersSent) {
				res.writeHead(502, { 'Content-Type': 'application/json' });
			}
			res.end(JSON.stringify({ error: { message, code: 502 } }));
		}
	}

	private formatMessagesAsPrompt(messages: Array<{ role?: string; content?: unknown }>): string {
		if (messages.length === 1 && typeof messages[0].content === 'string') {
			return messages[0].content;
		}
		return messages
			.map(m => {
				const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
				return `${m.role ?? 'user'}: ${text}`;
			})
			.join('\n\n');
	}

	dispose(): void {
		if (this._proc && !this._proc.killed) {
			this._proc.kill();
			this._proc = undefined;
		}
	}
}
