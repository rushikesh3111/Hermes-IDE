/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'http';
import {
	HermesCustomProviderType,
	HermesModelEngine,
	IHermesBridgeError,
	IHermesBridgeModel,
	IHermesCustomProviderConfig,
	IHermesCustomProviderTestResult,
} from '../../common/hermesBridge.js';
import { classifyProviderError, forwardOpenAICompatibleRequest, IBridgeAdapter, IBridgeForwardOptions, IBridgeForwardResult, StreamTimeoutController } from './bridgeAdapter.js';

export const CUSTOM_MODEL_PREFIX = 'custom/';

export function encodeCustomModelId(providerId: string, modelId: string): string {
	return `${CUSTOM_MODEL_PREFIX}${providerId}/${modelId}`;
}

export function parseCustomModelId(rawModelId: string | undefined): { providerId: string; modelId: string } | undefined {
	if (!rawModelId || !rawModelId.startsWith(CUSTOM_MODEL_PREFIX)) {
		return undefined;
	}
	const rest = rawModelId.slice(CUSTOM_MODEL_PREFIX.length);
	const slashIdx = rest.indexOf('/');
	if (slashIdx <= 0 || slashIdx >= rest.length - 1) {
		return undefined;
	}
	return {
		providerId: rest.slice(0, slashIdx),
		modelId: rest.slice(slashIdx + 1),
	};
}

function normalizeBaseUrl(url: string): string {
	return url.trim().replace(/\/+$/, '');
}

function throwProviderDiscoveryError(status: number, rawBody: string): never {
	let parsedMsg = rawBody;
	try {
		const j = JSON.parse(rawBody);
		parsedMsg = j?.error?.message || j?.message || rawBody;
	} catch {
		// keep raw
	}
	const err = new Error(classifyProviderError(status, parsedMsg).cleanMessage) as Error & { statusCode?: number };
	err.statusCode = status;
	throw err;
}

function buildManualModels(config: IHermesCustomProviderConfig): IHermesBridgeModel[] {
	const ids = (config.manualModelIds ?? []).map(s => s.trim()).filter(Boolean);
	if (config.type === 'azure' && config.azureDeployment?.trim() && !ids.includes(config.azureDeployment.trim())) {
		ids.unshift(config.azureDeployment.trim());
	}
	return ids.map(id => ({
		id,
		name: id,
		contextLength: 128000,
		isFree: config.type === 'ollama',
		supportsTools: true,
	}));
}

function buildAuthHeaders(config: IHermesCustomProviderConfig): Record<string, string> {
	const headers: Record<string, string> = {};
	const key = config.apiKey?.trim();
	if (config.type === 'anthropic') {
		if (key) {
			headers['x-api-key'] = key;
		}
		headers['anthropic-version'] = '2023-06-01';
	} else if (config.type === 'azure') {
		if (key) {
			headers['api-key'] = key;
		}
	} else if (config.type === 'openrouter') {
		if (key) {
			headers['Authorization'] = `Bearer ${key}`;
		}
		headers['HTTP-Referer'] = 'https://hermes-ide.local';
		headers['X-Title'] = 'Hermes IDE';
	} else if (key) {
		headers['Authorization'] = `Bearer ${key}`;
	}
	return headers;
}

export async function discoverModelsForCustomProvider(config: IHermesCustomProviderConfig): Promise<IHermesBridgeModel[]> {
	const base = normalizeBaseUrl(config.baseUrl);
	const manual = buildManualModels(config);
	const headers = buildAuthHeaders(config);

	if (config.type === 'ollama') {
		const ollamaRoot = base.replace(/\/v1$/, '');
		const resp = await fetch(`${ollamaRoot}/api/tags`, { signal: AbortSignal.timeout(10000) });
		if (resp.ok) {
			const json = await resp.json() as { models?: Array<{ name?: string; model?: string; details?: { parameter_size?: string } }> };
			const rows = Array.isArray(json?.models) ? json.models : [];
			const discovered: IHermesBridgeModel[] = rows
				.map(r => r.name || r.model || '')
				.filter(Boolean)
				.map(id => ({
					id,
					name: id,
					contextLength: 32768,
					isFree: true,
					supportsTools: true,
				}));
			return mergeModels(discovered, manual);
		}
		// Fallback to /v1/models
		const v1Resp = await fetch(`${ollamaRoot}/v1/models`, { signal: AbortSignal.timeout(10000) });
		if (!v1Resp.ok) {
			throw new Error(`Ollama discovery failed (${resp.status})`);
		}
		const v1Json = await v1Resp.json() as { data?: Array<{ id?: string; name?: string }> };
		const v1Models = (v1Json.data ?? []).filter(r => typeof r.id === 'string').map(r => ({
			id: String(r.id),
			name: String(r.name ?? r.id),
			contextLength: 32768,
			isFree: true,
			supportsTools: true,
		}));
		return mergeModels(v1Models, manual);
	}

	if (config.type === 'gemini') {
		const key = config.apiKey?.trim();
		const nativeBase = base.includes('/openai')
			? base.replace(/\/openai$/, '')
			: 'https://generativelanguage.googleapis.com/v1beta';
		const url = key ? `${nativeBase}/models?key=${encodeURIComponent(key)}` : `${nativeBase}/models`;
		const resp = await fetch(url, { signal: AbortSignal.timeout(12000) });
		if (!resp.ok) {
			const txt = await resp.text().catch(() => resp.statusText);
			throw new Error(classifyProviderError(resp.status, txt).cleanMessage);
		}
		const json = await resp.json() as {
			models?: Array<{
				name?: string;
				displayName?: string;
				inputTokenLimit?: number;
				supportedGenerationMethods?: string[];
			}>;
		};
		const discovered = (json.models ?? [])
			.filter(m => typeof m.name === 'string' && (!m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')))
			.map(m => {
				const id = String(m.name).replace(/^models\//, '');
				return {
					id,
					name: m.displayName || id,
					contextLength: Number(m.inputTokenLimit ?? 128000) || 128000,
					isFree: false,
					supportsTools: true,
				};
			});
		return mergeModels(discovered, manual);
	}

	if (config.type === 'azure') {
		const apiVersion = config.azureApiVersion?.trim() || '2024-10-21';
		try {
			const resp = await fetch(`${base}/openai/models?api-version=${encodeURIComponent(apiVersion)}`, {
				headers,
				signal: AbortSignal.timeout(12000),
			});
			if (resp.ok) {
				const json = await resp.json() as { data?: Array<{ id?: string }> };
				const discovered = (json.data ?? [])
					.filter(r => typeof r.id === 'string')
					.map(r => ({ id: String(r.id), name: String(r.id), contextLength: 128000, isFree: false, supportsTools: true }));
				const merged = mergeModels(manual, discovered);
				if (merged.length > 0) {
					return merged;
				}
			} else if (manual.length === 0) {
				const txt = await resp.text().catch(() => resp.statusText);
				throw new Error(classifyProviderError(resp.status, txt).cleanMessage);
			}
		} catch (err) {
			if (manual.length > 0) {
				return manual;
			}
			throw err;
		}
		return manual;
	}

	// OpenAI, Anthropic (/v1/models), OpenRouter, DeepSeek, Groq, Copilot, Custom
	const modelsUrl = `${base}/models`;
	const resp = await fetch(modelsUrl, {
		headers,
		signal: AbortSignal.timeout(12000),
	});
	if (!resp.ok) {
		if (manual.length > 0 && resp.status === 404) {
			return manual;
		}
		const txt = await resp.text().catch(() => resp.statusText);
		throwProviderDiscoveryError(resp.status, txt);
	}
	const json = await resp.json() as { data?: Array<Record<string, unknown>> };
	const rows = Array.isArray(json?.data) ? json.data : [];
	const discovered: IHermesBridgeModel[] = rows
		.filter(row => typeof row.id === 'string')
		.map(row => {
			const id = String(row.id);
			const display = typeof row.display_name === 'string'
				? row.display_name
				: (typeof row.name === 'string' ? row.name : id);
			const contextLength = Number(row.context_length ?? row.max_tokens ?? 128000) || 128000;
			const pricing = row.pricing as Record<string, unknown> | undefined;
			const isFree = id.endsWith(':free') || (pricing ? Number(pricing.prompt ?? NaN) === 0 && Number(pricing.completion ?? NaN) === 0 : false);
			return {
				id,
				name: display,
				contextLength,
				isFree,
				supportsTools: true,
			};
		});
	return mergeModels(discovered, manual);
}

function mergeModels(primary: readonly IHermesBridgeModel[], extra: readonly IHermesBridgeModel[]): IHermesBridgeModel[] {
	const seen = new Set<string>();
	const out: IHermesBridgeModel[] = [];
	for (const m of [...primary, ...extra]) {
		if (!seen.has(m.id)) {
			seen.add(m.id);
			out.push(m);
		}
	}
	return out;
}

export async function testCustomProviderConnection(config: IHermesCustomProviderConfig): Promise<IHermesCustomProviderTestResult> {
	const started = Date.now();
	try {
		const models = await discoverModelsForCustomProvider(config);
		return {
			ok: true,
			status: 200,
			message: models.length > 0
				? `Connected to ${config.name} (${models.length} model${models.length === 1 ? '' : 's'} available).`
				: `Connected to ${config.name}. Add a manual Model ID if discovery returned none.`,
			models,
			latencyMs: Date.now() - started,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const explicitStatus = err && typeof err === 'object' && typeof (err as { statusCode?: unknown }).statusCode === 'number'
			? (err as { statusCode: number }).statusCode
			: undefined;
		const isAuth = explicitStatus === 401 || explicitStatus === 403 || /401|403|unauthorized|invalid.*api.?key|incorrect api key|authentication/i.test(msg);
		return {
			ok: false,
			status: explicitStatus ?? (isAuth ? 401 : 502),
			message: msg,
			models: [],
			latencyMs: Date.now() - started,
		};
	}
}

export class CustomProviderAdapter implements IBridgeAdapter {
	readonly engine: HermesModelEngine = 'primary';

	constructor(
		private readonly config: IHermesCustomProviderConfig,
	) { }

	async listModels(): Promise<IHermesBridgeModel[]> {
		return discoverModelsForCustomProvider(this.config);
	}

	async forwardChatCompletions(
		body: Record<string, unknown>,
		_apiKey: string | undefined,
		res: http.ServerResponse,
		onError: (err: IHermesBridgeError) => void,
		options?: IBridgeForwardOptions
	): Promise<IBridgeForwardResult> {
		const parsed = parseCustomModelId(typeof body.model === 'string' ? body.model : undefined);
		const cleanModel = parsed ? parsed.modelId : String(body.model ?? '');
		const nextBody: Record<string, unknown> = { ...body, model: cleanModel };

		if (this.config.type === 'anthropic') {
			return this.forwardAnthropicMessages(nextBody, res, onError, options);
		}

		const endpointUrl = this.resolveChatEndpoint(cleanModel);
		const headers = buildAuthHeaders(this.config);
		return forwardOpenAICompatibleRequest(endpointUrl, headers, nextBody, this.engine, res, onError, options);
	}

	private resolveChatEndpoint(modelId: string): string {
		if (this.config.customEndpoint?.trim()) {
			return this.config.customEndpoint.trim();
		}
		const base = normalizeBaseUrl(this.config.baseUrl);
		if (this.config.type === 'azure') {
			const deployment = encodeURIComponent(this.config.azureDeployment?.trim() || modelId);
			const apiVersion = encodeURIComponent(this.config.azureApiVersion?.trim() || '2024-10-21');
			return `${base}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
		}
		if (this.config.type === 'ollama') {
			const root = base.replace(/\/v1$/, '');
			return `${root}/v1/chat/completions`;
		}
		if (this.config.type === 'gemini') {
			const geminiOpenAIBase = base.includes('/openai')
				? base
				: 'https://generativelanguage.googleapis.com/v1beta/openai';
			return `${geminiOpenAIBase}/chat/completions`;
		}
		return `${base}/chat/completions`;
	}

	private async forwardAnthropicMessages(
		body: Record<string, unknown>,
		res: http.ServerResponse,
		onError: (err: IHermesBridgeError) => void,
		options?: IBridgeForwardOptions
	): Promise<IBridgeForwardResult> {
		const base = normalizeBaseUrl(this.config.baseUrl);
		const endpoint = this.config.customEndpoint?.trim() || `${base}/messages`;
		const headers = {
			'Content-Type': 'application/json',
			...buildAuthHeaders(this.config),
		};

		const rawMessages = Array.isArray(body.messages) ? body.messages as Array<Record<string, unknown>> : [];
		const systemParts: string[] = [];
		const anthropicMessages: Array<Record<string, unknown>> = [];

		for (const msg of rawMessages) {
			const role = String(msg.role ?? 'user');
			if (role === 'system') {
				if (typeof msg.content === 'string' && msg.content.trim()) {
					systemParts.push(msg.content);
				}
				continue;
			}
			if (role === 'tool') {
				anthropicMessages.push({
					role: 'user',
					content: [{
						type: 'tool_result',
						tool_use_id: String(msg.tool_call_id ?? ''),
						content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
					}],
				});
				continue;
			}
			if (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
				const blocks: Array<Record<string, unknown>> = [];
				if (typeof msg.content === 'string' && msg.content) {
					blocks.push({ type: 'text', text: msg.content });
				}
				for (const tc of msg.tool_calls as Array<{ id?: string; function?: { name?: string; arguments?: string } }>) {
					let input: Record<string, unknown> = {};
					try {
						input = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
					} catch {
						input = {};
					}
					blocks.push({
						type: 'tool_use',
						id: String(tc.id ?? `tool_${Date.now()}`),
						name: String(tc.function?.name ?? ''),
						input,
					});
				}
				anthropicMessages.push({ role: 'assistant', content: blocks });
				continue;
			}
			anthropicMessages.push({
				role: role === 'assistant' ? 'assistant' : 'user',
				content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
			});
		}

		const tools = Array.isArray(body.tools)
			? (body.tools as Array<{ function?: { name?: string; description?: string; parameters?: unknown } }>)
				.filter(t => t.function?.name)
				.map(t => ({
					name: t.function!.name!,
					description: t.function!.description ?? '',
					input_schema: t.function!.parameters ?? { type: 'object', properties: {} },
				}))
			: undefined;

		const isStream = body.stream === true;
		const payload: Record<string, unknown> = {
			model: String(body.model ?? ''),
			max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : 8192,
			messages: anthropicMessages,
			stream: isStream,
			...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
			...(tools && tools.length > 0 ? { tools } : {}),
		};

		const timeoutCtrl = new StreamTimeoutController(undefined, undefined, res);
		let upstream: Response;
		try {
			upstream = await fetch(endpoint, {
				method: 'POST',
				headers,
				body: JSON.stringify(payload),
				signal: timeoutCtrl.signal,
			});
		} catch (err) {
			timeoutCtrl.dispose();
			if (timeoutCtrl.clientClosed) {
				return { ok: false, status: 499, isRateLimit: false, message: 'The client cancelled the request' };
			}
			const msg = err instanceof Error ? err.message : String(err);
			const classified = classifyProviderError(502, msg);
			if (!options?.deferErrorResponse && !res.headersSent) {
				onError({ engine: this.engine, code: 502, message: classified.cleanMessage, isRateLimit: false, isAuthRequired: false, errorType: 'transient' });
				res.writeHead(502, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: { message: classified.cleanMessage, code: 502, type: 'transient' } }));
			}
			return { ok: false, status: 502, isRateLimit: false, errorType: 'transient', message: classified.cleanMessage };
		}

		if (!upstream.ok) {
			timeoutCtrl.dispose();
			const raw = await upstream.text().catch(() => upstream.statusText);
			let parsedMsg = raw;
			try {
				const j = JSON.parse(raw);
				parsedMsg = j?.error?.message || j?.message || raw;
			} catch {
				// keep raw
			}
			const classified = classifyProviderError(upstream.status, parsedMsg);
			if (!options?.deferErrorResponse && !res.headersSent) {
				onError({
					engine: this.engine,
					code: upstream.status,
					message: classified.cleanMessage,
					isRateLimit: classified.isRateLimit,
					isAuthRequired: classified.isAuthRequired,
					errorType: classified.errorType,
				});
				res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					error: {
						message: classified.cleanMessage,
						code: upstream.status,
						type: classified.errorType,
						isRateLimit: classified.isRateLimit,
						isAuthRequired: classified.isAuthRequired,
					},
				}));
			}
			return {
				ok: false,
				status: upstream.status,
				isRateLimit: classified.isRateLimit,
				isAuthRequired: classified.isAuthRequired,
				errorType: classified.errorType,
				message: classified.cleanMessage,
			};
		}

		if (!isStream || !upstream.body) {
			timeoutCtrl.dispose();
			const json = await upstream.json() as {
				content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
			};
			const text = (json.content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join('');
			const toolCalls = (json.content ?? [])
				.filter(b => b.type === 'tool_use')
				.map(b => ({
					id: b.id ?? `call_${Date.now()}`,
					type: 'function',
					function: { name: b.name ?? '', arguments: JSON.stringify(b.input ?? {}) },
				}));
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({
				id: `chatcmpl-${Date.now()}`,
				object: 'chat.completion',
				model: body.model,
				choices: [{
					index: 0,
					message: { role: 'assistant', content: text, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
					finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
				}],
			}));
			return { ok: true, status: 200, isRateLimit: false, message: '' };
		}

		timeoutCtrl.touch();
		res.writeHead(200, {
			'Content-Type': 'text/event-stream; charset=utf-8',
			'Cache-Control': 'no-cache',
			'Connection': 'keep-alive',
		});
		const reader = upstream.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		const chunkId = `chatcmpl-${Date.now()}`;
		let toolIndex = -1;

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				timeoutCtrl.touch();
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split(/\r?\n/);
				buffer = lines.pop() ?? '';
				for (const line of lines) {
					const trimmed = line.trim();
					if (!trimmed.startsWith('data:')) {
						continue;
					}
					const dataStr = trimmed.slice(5).trim();
					if (!dataStr || dataStr === '[DONE]') {
						continue;
					}
					try {
						const ev = JSON.parse(dataStr) as {
							type?: string;
							content_block?: { type?: string; id?: string; name?: string };
							delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
						};
						if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
							toolIndex++;
							res.write(`data: ${JSON.stringify({
								id: chunkId,
								object: 'chat.completion.chunk',
								model: body.model,
								choices: [{
									index: 0,
									delta: {
										tool_calls: [{
											index: toolIndex,
											id: ev.content_block.id ?? `call_${Date.now()}`,
											type: 'function',
											function: { name: ev.content_block.name ?? '', arguments: '' },
										}],
									},
									finish_reason: null,
								}],
							})}\n\n`);
						} else if (ev.type === 'content_block_delta') {
							if (ev.delta?.type === 'text_delta' && ev.delta.text) {
								res.write(`data: ${JSON.stringify({
									id: chunkId,
									object: 'chat.completion.chunk',
									model: body.model,
									choices: [{ index: 0, delta: { content: ev.delta.text }, finish_reason: null }],
								})}\n\n`);
							} else if (ev.delta?.type === 'input_json_delta' && ev.delta.partial_json) {
								res.write(`data: ${JSON.stringify({
									id: chunkId,
									object: 'chat.completion.chunk',
									model: body.model,
									choices: [{
										index: 0,
										delta: {
											tool_calls: [{
												index: Math.max(0, toolIndex),
												function: { arguments: ev.delta.partial_json },
											}],
										},
										finish_reason: null,
									}],
								})}\n\n`);
							}
						} else if (ev.type === 'message_stop') {
							res.write(`data: ${JSON.stringify({
								id: chunkId,
								object: 'chat.completion.chunk',
								model: body.model,
								choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
							})}\n\n`);
						}
					} catch {
						// ignore partial JSON
					}
				}
			}
			res.write('data: [DONE]\n\n');
		} catch (streamErr) {
			const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
			res.write(`data: ${JSON.stringify({ error: { message: `Stream interrupted: ${msg}`, code: 502 } })}\n\n`);
			res.write('data: [DONE]\n\n');
		} finally {
			timeoutCtrl.dispose();
			res.end();
		}
		return { ok: true, status: 200, isRateLimit: false, message: '' };
	}
}

export const CUSTOM_PROVIDER_DEFAULTS: Record<HermesCustomProviderType, { label: string; baseUrl: string; requiresApiKey: boolean }> = {
	openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', requiresApiKey: true },
	anthropic: { label: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', requiresApiKey: true },
	gemini: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', requiresApiKey: true },
	copilot: { label: 'GitHub Copilot', baseUrl: 'https://api.githubcopilot.com', requiresApiKey: true },
	openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', requiresApiKey: true },
	deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', requiresApiKey: true },
	groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', requiresApiKey: true },
	ollama: { label: 'Ollama', baseUrl: 'http://localhost:11434/v1', requiresApiKey: false },
	azure: { label: 'Azure OpenAI', baseUrl: 'https://YOUR-RESOURCE.openai.azure.com', requiresApiKey: true },
	custom: { label: 'Custom Provider', baseUrl: 'https://api.example.com/v1', requiresApiKey: false },
};
