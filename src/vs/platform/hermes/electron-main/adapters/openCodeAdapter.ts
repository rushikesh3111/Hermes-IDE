/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import type * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { HermesModelEngine, IHermesBridgeError, IHermesBridgeModel } from '../../common/hermesBridge.js';
import { forwardOpenAICompatibleRequest, IBridgeAdapter, sanitizeModelDisplayName } from './bridgeAdapter.js';

const OPENCODE_CLOUD_URL = 'https://opencode.ai/zen/v1';

export class OpenCodeAdapter implements IBridgeAdapter {
	readonly engine: HermesModelEngine = 'secondary';

	private _proc: ChildProcess | undefined;
	private _serveUrl: string | undefined;
	private _startPromise: Promise<string> | undefined;

	private getOpencodeBinary(): string {
		const npmGlobalBin = path.join(os.homedir(), '.npm-global', 'bin', 'opencode');
		return npmGlobalBin;
	}

	private async ensureServeRunning(): Promise<string> {
		if (this._serveUrl && this._proc && !this._proc.killed) {
			return this._serveUrl;
		}
		if (this._startPromise) {
			return this._startPromise;
		}

		this._startPromise = new Promise<string>((resolve, reject) => {
			const bin = this.getOpencodeBinary();
			const env = {
				...process.env,
				PATH: `${path.dirname(bin)}:${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
			};
			const proc = spawn(bin, ['serve', '--port', '0', '--hostname', '127.0.0.1'], {
				stdio: ['ignore', 'pipe', 'pipe'],
				env,
			});
			this._proc = proc;

			let settled = false;
			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					this._startPromise = undefined;
					reject(new Error('Timed out starting local OpenCode runtime'));
				}
			}, 15000);

			const onData = (chunk: Buffer) => {
				const match = chunk.toString('utf8').match(/http:\/\/127\.0\.0\.1:\d+/);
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
			proc.on('exit', () => {
				this._serveUrl = undefined;
				this._startPromise = undefined;
				this._proc = undefined;
			});
		});

		return this._startPromise;
	}

	async listModels(_apiKey?: string): Promise<IHermesBridgeModel[]> {
		const serveUrl = await this.ensureServeRunning();
		const resp = await fetch(`${serveUrl}/provider`);
		if (!resp.ok) {
			throw new Error(`Failed to fetch models (${resp.status})`);
		}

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

		return result;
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

			const msgResp = await fetch(`${serveUrl}/session/${sess.id}/message`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					model: { providerID: 'opencode', modelID: modelId },
					system: systemPrompt,
					parts: [{ type: 'text', text: promptText }],
				}),
			});

			if (!msgResp.ok) {
				const errText = await msgResp.text().catch(() => msgResp.statusText);
				const isRateLimit = msgResp.status === 429;
				onError({ engine: this.engine, code: msgResp.status, message: errText, isRateLimit });
				res.writeHead(msgResp.status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: { message: errText, code: msgResp.status } }));
				return;
			}

			const msgJson = await msgResp.json() as { parts?: Array<{ type?: string; text?: string }> };
			const replyText = (msgJson.parts ?? [])
				.filter(p => p.type === 'text' && typeof p.text === 'string')
				.map(p => p.text!)
				.join('');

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
