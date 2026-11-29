/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { IHermesBridgeModel, IHermesBridgeService } from '../../../../platform/hermes/common/hermesBridge.js';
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
		const cleanModelId = modelId.startsWith(`${HERMES_VENDOR_ID}/`) ? modelId.slice(HERMES_VENDOR_ID.length + 1) : modelId;

		const openAIMessages = messages.map(m => ({
			role: m.role === ChatMessageRole.System ? 'system' : m.role === ChatMessageRole.Assistant ? 'assistant' : 'user',
			content: m.content.map(part => part.type === 'text' ? part.value : '').join(''),
		}));

		const controller = new AbortController();
		const cancelSub = token.onCancellationRequested(() => controller.abort());

		const response = await fetch(`${bridgeUrl}/chat/completions`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model: cleanModelId,
				messages: openAIMessages,
				stream: true,
				...(options.modelOptions ?? {}),
			}),
			signal: controller.signal,
		});

		if (!response.ok || !response.body) {
			cancelSub.dispose();
			const errText = await response.text().catch(() => response.statusText);
			throw new Error(errText || `Hermes model request failed (${response.status})`);
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();

		const stream = (async function* (): AsyncIterable<IChatResponsePart> {
			let buffer = '';
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) {
						break;
					}
					buffer += decoder.decode(value, { stream: true });
					const lines = buffer.split('\n');
					buffer = lines.pop() ?? '';

					for (const line of lines) {
						const trimmed = line.trim();
						if (!trimmed.startsWith('data:')) {
							continue;
						}
						const payload = trimmed.slice(5).trim();
						if (payload === '[DONE]') {
							return;
						}
						try {
							const parsed = JSON.parse(payload);
							const delta = parsed?.choices?.[0]?.delta?.content;
							if (typeof delta === 'string' && delta.length > 0) {
								yield { type: 'text', value: delta };
							}
						} catch {
							// ignore malformed SSE chunk
						}
					}
				}
			} finally {
				cancelSub.dispose();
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

