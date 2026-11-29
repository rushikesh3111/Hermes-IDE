/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'http';
import { HermesModelEngine, IHermesBridgeError, IHermesBridgeModel } from '../../common/hermesBridge.js';

export interface IBridgeAdapter {
	readonly engine: HermesModelEngine;
	listModels(apiKey?: string): Promise<IHermesBridgeModel[]>;
	forwardChatCompletions(
		body: Record<string, unknown>,
		apiKey: string | undefined,
		res: http.ServerResponse,
		onError: (err: IHermesBridgeError) => void
	): Promise<void>;
}

/**
 * Strips third-party provider prefixes so models present cleanly as Hermes platform models.
 */
export function sanitizeModelDisplayName(rawName: string, rawId: string): string {
	const base = (rawName || rawId).trim();
	return base
		.replace(/^(kilo|opencode|openrouter)\s*[:/\-]?\s*/i, '')
		.replace(/\b(kilo|opencode)\b/gi, 'Hermes')
		.replace(/\s*\(free\)\s*$/i, '')
		.trim() || 'Hermes Model';
}

/**
 * Shared OpenAI-compatible HTTP forwarding helper for streaming SSE and JSON responses.
 */
export async function forwardOpenAICompatibleRequest(
	endpointUrl: string,
	headers: Record<string, string>,
	body: Record<string, unknown>,
	engine: HermesModelEngine,
	res: http.ServerResponse,
	onError: (err: IHermesBridgeError) => void
): Promise<void> {
	const isStream = body.stream === true;
	let upstream: Response;

	try {
		upstream = await fetch(endpointUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...headers,
			},
			body: JSON.stringify(body),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const bridgeErr: IHermesBridgeError = { engine, code: 502, message, isRateLimit: false };
		onError(bridgeErr);
		res.writeHead(502, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: { message, type: 'upstream_connection_error', code: 502 } }));
		return;
	}

	if (!upstream.ok) {
		const rawText = await upstream.text().catch(() => upstream.statusText);
		let parsedMsg = rawText || upstream.statusText;
		try {
			const parsed = JSON.parse(rawText);
			parsedMsg = parsed?.error?.message || parsed?.message || parsedMsg;
		} catch {
			// keep raw text
		}
		const isRateLimit = upstream.status === 429;
		onError({ engine, code: upstream.status, message: parsedMsg, isRateLimit });
		res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ error: { message: parsedMsg, type: isRateLimit ? 'rate_limit_error' : 'upstream_error', code: upstream.status } }));
		return;
	}

	if (isStream && upstream.body) {
		res.writeHead(200, {
			'Content-Type': 'text/event-stream; charset=utf-8',
			'Cache-Control': 'no-cache',
			'Connection': 'keep-alive',
		});
		const reader = upstream.body.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				if (value) {
					res.write(Buffer.from(value));
				}
			}
		} finally {
			res.end();
		}
		return;
	}

	const text = await upstream.text();
	res.writeHead(200, { 'Content-Type': 'application/json' });
	res.end(text);
}
