/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { HERMES_WORKBENCH_CLIENT_HEADER, HERMES_WORKBENCH_CLIENT_VALUE, IHermesBridgeModel, IHermesBridgeService } from '../../../../platform/hermes/common/hermesBridge.js';
import { IHermesToolSchema, parseToolCallArgumentsText, toHermesToolSchemas } from '../../../../platform/hermes/common/hermesToolProtocol.js';
import { ChatAgentLocation } from '../../../contrib/chat/common/constants.js';
import {
	ChatMessageRole,
	IChatMessage,
	IChatResponsePart,
	ILanguageModelChatInfoOptions,
	ILanguageModelChatMetadataAndIdentifier,
	ILanguageModelChatProvider,
	ILanguageModelChatRequestOptions,
	ILanguageModelChatResponse,
} from '../../../contrib/chat/common/languageModels.js';

export const HERMES_VENDOR_ID = 'hermes';
const HERMES_EXTENSION_ID = new ExtensionIdentifier('hermes.hermes-agent');

/**
 * Converts an `error` event received inside an SSE stream (for example when the upstream connection
 * drops mid-response) into the same error shape as a failed HTTP response.
 */
function createStreamError(raw: unknown): Error {
	const info = (raw && typeof raw === 'object' ? raw : { message: String(raw) }) as { message?: unknown; code?: unknown; type?: unknown; isRateLimit?: unknown; isAuthRequired?: unknown };
	const message = typeof info.message === 'string' && info.message.trim() ? info.message.trim() : 'The model stream reported an error.';
	const statusCode = typeof info.code === 'number' ? info.code : undefined;
	const err = new Error(message) as Error & { statusCode?: number; errorType?: string; isRateLimit?: boolean; isAuthRequired?: boolean };
	err.statusCode = statusCode;
	err.errorType = typeof info.type === 'string' ? info.type : undefined;
	err.isRateLimit = info.isRateLimit === true || statusCode === 429;
	err.isAuthRequired = info.isAuthRequired === true || statusCode === 401 || statusCode === 403;
	return err;
}

export class HermesLanguageModelProvider extends Disposable implements ILanguageModelChatProvider {

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private _models: readonly IHermesBridgeModel[] = [];

	constructor(
		private readonly bridgeService: IHermesBridgeService,
	) {
		super();

		this._register(this.bridgeService.onDidModelsChange(models => {
			this._models = models;
			this._onDidChange.fire();
		}));
	}

	async provideLanguageModelChatInfo(_options: ILanguageModelChatInfoOptions, _token: CancellationToken): Promise<ILanguageModelChatMetadataAndIdentifier[]> {
		if (this._models.length === 0) {
			this._models = await this.bridgeService.listModels(false).catch(() => []);
		}

		return this._models.map((m, idx) => ({
			identifier: `${HERMES_VENDOR_ID}/${m.id}`,
			metadata: {
				id: m.id,
				name: m.name,
				vendor: HERMES_VENDOR_ID,
				version: '1.0',
				family: HERMES_VENDOR_ID,
				extension: HERMES_EXTENSION_ID,
				maxInputTokens: Math.max(4096, m.contextLength - 8192),
				maxOutputTokens: 8192,
				maxContextWindowTokens: m.contextLength,
				isUserSelectable: true,
				isDefaultForLocation: { [ChatAgentLocation.Chat]: idx === 0 },
				detail: m.isFree ? 'Free' : 'Paid',
				multiplierNumeric: m.isFree ? 0 : undefined,
				capabilities: {
					agentMode: true,
					toolCalling: m.supportsTools,
				},
			},
		}));
	}

	async sendChatRequest(
		modelId: string,
		messages: IChatMessage[],
		_from: ExtensionIdentifier | undefined,
		options: ILanguageModelChatRequestOptions,
		token: CancellationToken
	): Promise<ILanguageModelChatResponse> {
		const bridgeUrl = await this.bridgeService.getBridgeUrl();
		const bridgeToken = await this.bridgeService.getBridgeToken();
		const cleanModelId = modelId.startsWith(`${HERMES_VENDOR_ID}/`) ? modelId.slice(HERMES_VENDOR_ID.length + 1) : modelId;

		const openAIMessages: Array<Record<string, unknown>> = [];
		for (const m of messages) {
			const toolResults = m.content.filter(p => p.type === 'tool_result');
			if (toolResults.length > 0) {
				for (const tr of toolResults) {
					if (tr.type === 'tool_result') {
						const textVal = tr.value.map(v => v.type === 'text' ? v.value : '').join('');
						openAIMessages.push({
							role: 'tool',
							tool_call_id: tr.toolCallId,
							content: textVal,
						});
					}
				}
				continue;
			}

			const toolUses = m.content.filter(p => p.type === 'tool_use');
			const textContent = m.content.map(part => part.type === 'text' ? part.value : '').join('');
			if (m.role === ChatMessageRole.Assistant && toolUses.length > 0) {
				openAIMessages.push({
					role: 'assistant',
					content: textContent || null,
					tool_calls: toolUses.map(tu => ({
						id: tu.type === 'tool_use' ? tu.toolCallId : '',
						type: 'function',
						function: {
							name: tu.type === 'tool_use' ? tu.name : '',
							arguments: JSON.stringify(tu.type === 'tool_use' ? (tu.parameters ?? {}) : {}),
						},
					})),
				});
				continue;
			}

			openAIMessages.push({
				role: m.role === ChatMessageRole.System ? 'system' : m.role === ChatMessageRole.Assistant ? 'assistant' : 'user',
				content: textContent,
			});
		}

		const tools = Array.isArray(options.tools) && options.tools.length > 0 ? options.tools : undefined;
		const toolSchemas = new Map<string, IHermesToolSchema>(toHermesToolSchemas(tools).map(s => [s.name, s]));
		const controller = new AbortController();
		const cancelSub = token.onCancellationRequested(() => controller.abort());

		const response = await fetch(`${bridgeUrl}/chat/completions`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': `Bearer ${bridgeToken}`,
				[HERMES_WORKBENCH_CLIENT_HEADER]: HERMES_WORKBENCH_CLIENT_VALUE,
			},
			body: JSON.stringify({
				model: cleanModelId,
				messages: openAIMessages,
				stream: true,
				...(tools ? { tools } : {}),
				...(options.modelOptions ?? {}),
			}),
			signal: controller.signal,
		});

		if (!response.ok || !response.body) {
			cancelSub.dispose();
			const errText = await response.text().catch(() => response.statusText);
			let cleanMessage = errText || `Hermes model request failed (${response.status})`;
			let errorType: string | undefined;
			let isRateLimit = response.status === 429;
			let isAuthRequired = response.status === 401 || response.status === 403;
			try {
				const parsed = JSON.parse(errText);
				if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
					cleanMessage = parsed.error.message.trim();
				}
				if (typeof parsed?.error?.type === 'string') {
					errorType = parsed.error.type;
				}
				if (typeof parsed?.error?.isRateLimit === 'boolean') {
					isRateLimit = parsed.error.isRateLimit;
				}
				if (typeof parsed?.error?.isAuthRequired === 'boolean') {
					isAuthRequired = parsed.error.isAuthRequired;
				}
			} catch {
				// keep raw text if not JSON
			}
			const err = new Error(cleanMessage) as Error & { statusCode?: number; errorType?: string; isRateLimit?: boolean; isAuthRequired?: boolean };
			err.statusCode = response.status;
			err.errorType = errorType;
			err.isRateLimit = isRateLimit;
			err.isAuthRequired = isAuthRequired;
			throw err;
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();

		const stream = (async function* (): AsyncIterable<IChatResponsePart> {
			let buffer = '';
			let finishReason: string | undefined;
			const pendingToolCalls = new Map<number, { id: string; name: string; args: string }>();

			const flushToolCalls = (): IChatResponsePart[] => {
				const parts: IChatResponsePart[] = [];
				// A call cut off by the output limit (finish_reason "length") gets salvaged arguments plus a
				// truncation marker, so the tool executor can save the partial file and ask for the rest.
				const truncated = finishReason === 'length';
				for (const [, tc] of [...pendingToolCalls.entries()].sort((a, b) => a[0] - b[0])) {
					if (!tc.name) {
						continue;
					}
					parts.push({
						type: 'tool_use',
						name: tc.name,
						toolCallId: tc.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
						parameters: parseToolCallArgumentsText(tc.args, truncated, toolSchemas.get(tc.name)),
					});
				}
				pendingToolCalls.clear();
				return parts;
			};

			const processLine = (line: string): { parts: IChatResponsePart[]; done: boolean } => {
				const trimmed = line.trim();
				if (!trimmed.startsWith('data:')) {
					return { parts: [], done: false };
				}
				const payload = trimmed.slice(5).trim();
				if (payload === '[DONE]') {
					return { parts: flushToolCalls(), done: true };
				}
				let parsed: { error?: unknown; choices?: Array<{ delta?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }> };
				try {
					parsed = JSON.parse(payload);
				} catch {
					return { parts: [], done: false }; // ignore malformed SSE chunk
				}
				if (parsed?.error) {
					throw createStreamError(parsed.error);
				}
				const parts: IChatResponsePart[] = [];
				const choice = parsed?.choices?.[0];
				const delta = choice?.delta;
				if (typeof delta?.content === 'string' && delta.content.length > 0) {
					parts.push({ type: 'text', value: delta.content });
				}
				if (Array.isArray(delta?.tool_calls)) {
					for (const tcDelta of delta.tool_calls as Array<{ index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }>) {
						const idx = typeof tcDelta.index === 'number' ? tcDelta.index : 0;
						let entry = pendingToolCalls.get(idx);
						if (!entry) {
							entry = { id: '', name: '', args: '' };
							pendingToolCalls.set(idx, entry);
						}
						if (typeof tcDelta.id === 'string' && tcDelta.id) {
							entry.id = tcDelta.id;
						}
						if (typeof tcDelta.function?.name === 'string' && tcDelta.function.name) {
							entry.name += tcDelta.function.name;
						}
						if (typeof tcDelta.function?.arguments === 'string') {
							entry.args += tcDelta.function.arguments;
						} else if (tcDelta.function?.arguments && typeof tcDelta.function.arguments === 'object') {
							// Some providers send the arguments as an object instead of a JSON string.
							entry.args += JSON.stringify(tcDelta.function.arguments);
						}
					}
				}
				if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
					finishReason = choice.finish_reason;
					if (finishReason === 'tool_calls') {
						parts.push(...flushToolCalls());
					}
				}
				return { parts, done: false };
			};

			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						// Process a final line that was not terminated by a newline.
						buffer += decoder.decode();
						const last = buffer ? processLine(buffer) : { parts: [], done: false };
						yield* last.parts;
						yield* flushToolCalls();
						break;
					}
					buffer += decoder.decode(value, { stream: true });
					const lines = buffer.split('\n');
					buffer = lines.pop() ?? '';

					for (const line of lines) {
						const result = processLine(line);
						yield* result.parts;
						if (result.done) {
							return;
						}
					}
				}
			} finally {
				cancelSub.dispose();
				reader.cancel().catch(() => undefined);
			}
		})();

		return {
			stream,
			result: Promise.resolve({}),
		};
	}

	async provideTokenCount(_modelId: string, message: string | IChatMessage, _token: CancellationToken): Promise<number> {
		const text = typeof message === 'string'
			? message
			: message.content.map(p => p.type === 'text' ? p.value : '').join('');
		return Math.ceil(text.length / 4);
	}
}

