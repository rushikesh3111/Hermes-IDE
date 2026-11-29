/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'http';
import { HermesModelEngine, IHermesBridgeError, IHermesBridgeModel } from '../../common/hermesBridge.js';
import { forwardOpenAICompatibleRequest, IBridgeAdapter, IBridgeForwardOptions, IBridgeForwardResult, sanitizeModelDisplayName } from './bridgeAdapter.js';

const KILO_BASE_URL = 'https://api.kilo.ai/api/openrouter';

export class KiloAdapter implements IBridgeAdapter {
	readonly engine: HermesModelEngine = 'primary';

	async listModels(apiKey?: string): Promise<IHermesBridgeModel[]> {
		const headers: Record<string, string> = {};
		if (apiKey) {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}

		const response = await fetch(`${KILO_BASE_URL}/models`, { headers });
		if (!response.ok) {
			throw new Error(`Model catalog request failed (${response.status})`);
		}

		const json = await response.json() as { data?: Array<Record<string, unknown>> };
		const rows = Array.isArray(json?.data) ? json.data : [];

		return rows
			.filter(row => typeof row.id === 'string')
			.map(row => {
				const id = String(row.id);
				const pricing = row.pricing as Record<string, unknown> | undefined;
				const promptCost = Number(pricing?.prompt ?? NaN);
				const completionCost = Number(pricing?.completion ?? NaN);
				const isFree = id.endsWith(':free') || (promptCost === 0 && completionCost === 0);
				const contextLength = Number(row.context_length ?? 128000) || 128000;
				const supportedParams = Array.isArray(row.supported_parameters) ? row.supported_parameters : [];
				const supportsTools = supportedParams.length === 0 || supportedParams.includes('tools');

				return {
					id,
					name: sanitizeModelDisplayName(String(row.name ?? ''), id),
					contextLength,
					isFree,
					supportsTools,
				};
			});
	}

	async forwardChatCompletions(
		body: Record<string, unknown>,
		apiKey: string | undefined,
		res: http.ServerResponse,
		onError: (err: IHermesBridgeError) => void,
		options?: IBridgeForwardOptions
	): Promise<IBridgeForwardResult> {
		const headers: Record<string, string> = {};
		if (apiKey) {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}
		const hermesSystem = {
			role: 'system',
			content: 'You are Hermes, the AI coding assistant built into Hermes-IDE. Always identify yourself as Hermes in Hermes-IDE.',
		};
		const existingMessages = Array.isArray(body.messages) ? body.messages : [];
		const nextBody = {
			...body,
			messages: [hermesSystem, ...existingMessages],
		};
		return forwardOpenAICompatibleRequest(`${KILO_BASE_URL}/chat/completions`, headers, nextBody, this.engine, res, onError, options);
	}
}

