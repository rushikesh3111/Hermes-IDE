/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'http';
import { HermesModelEngine, HermesProviderErrorType, IHermesBridgeError, IHermesBridgeModel } from '../../common/hermesBridge.js';

export interface IBridgeForwardResult {
	readonly ok: boolean;
	readonly status: number;
	readonly isRateLimit: boolean;
	readonly isAuthRequired?: boolean;
	readonly errorType?: HermesProviderErrorType;
	readonly message: string;
}

export function classifyProviderError(status: number, rawMessage: string): {
	errorType: HermesProviderErrorType;
	isRateLimit: boolean;
	isAuthRequired: boolean;
	cleanMessage: string;
} {
	const msg = rawMessage.trim();
	const isAuthMsg = /\b(without signing in|sign in|unauthorized|invalid.*api.?key|missing.*api.?key|authentication required|forbidden)\b|\/login/i.test(msg);
	const isRateMsg = /\b(allowance|rate.?limit|too many requests|quota|refreshes in|usage.?limit|free.?tier.?limit)\b/i.test(msg);
	const isAuthRequired = status === 401 || status === 403 || isAuthMsg;
	const isRateLimit = status === 429 || isRateMsg;
	const errorType: HermesProviderErrorType = isAuthRequired
		? 'auth_required'
		: isRateLimit
			? 'rate_limit'
			: isTransientStatus(status)
				? 'transient'
				: 'other';

	const cleanMessage = msg
		.replace(/\s*To sign in:\s*\/login\.?/gi, ' Configure a Hermes Model API Key or switch models to continue.')
		.trim();

	return { errorType, isRateLimit, isAuthRequired, cleanMessage: cleanMessage || `Provider request failed (${status})` };
}

export interface IBridgeForwardOptions {
	readonly deferErrorResponse?: boolean;
	readonly maxRetries?: number;
	/**
	 * Keep the truncation marker on emulated tool calls whose arguments were cut off by the model output
	 * limit. Only the Hermes-IDE workbench understands the marker; other clients get plain arguments.
	 */
	readonly preserveToolTruncationMarkers?: boolean;
}

export interface IBridgeAdapter {
	readonly engine: HermesModelEngine;
	listModels(apiKey?: string): Promise<IHermesBridgeModel[]>;
	forwardChatCompletions(
		body: Record<string, unknown>,
		apiKey: string | undefined,
		res: http.ServerResponse,
		onError: (err: IHermesBridgeError) => void,
		options?: IBridgeForwardOptions
	): Promise<IBridgeForwardResult | void>;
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

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

export function getRetryDelayMs(attempt: number, retryAfterHeader: string | null, randomFn: () => number = Math.random): number {
	if (retryAfterHeader) {
		const seconds = Number(retryAfterHeader);
		if (Number.isFinite(seconds) && seconds > 0) {
			return Math.min(8000, Math.max(250, Math.round(seconds * 1000)));
		}
		const dateMs = Date.parse(retryAfterHeader);
		if (Number.isFinite(dateMs)) {
			const delta = dateMs - Date.now();
			if (delta > 0) {
				return Math.min(8000, Math.max(250, delta));
			}
		}
	}
	const base = Math.min(6000, 750 * Math.pow(2, attempt));
	const jitterFactor = 0.75 + randomFn() * 0.5;
	return Math.min(8000, Math.round(base * jitterFactor));
}

export function isTransientStatus(status: number): boolean {
	return status === 429 || status === 408 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Whether the client closed the connection before the response was completed.
 */
export function isClientGone(res: http.ServerResponse): boolean {
	return res.destroyed && !res.writableFinished;
}

/**
 * Guards initial response headers and idle gaps between stream chunks without
 * killing long-running, actively streaming LLM responses at a fixed wall-clock cap.
 * When a client response is given, the upstream request is also cancelled as soon as
 * the client goes away (for example when the user stops the chat request).
 */
export class StreamTimeoutController {
	private readonly _controller = new AbortController();
	private _timer: ReturnType<typeof setTimeout> | undefined;
	private _clientClosed = false;
	private readonly _onClientClose = () => {
		if (this.clientResponse && isClientGone(this.clientResponse)) {
			this._clientClosed = true;
			this._controller.abort(new DOMException('The client closed the request', 'AbortError'));
		}
	};

	constructor(
		private readonly initialTimeoutMs = 90_000,
		private readonly idleTimeoutMs = 180_000,
		private readonly clientResponse?: http.ServerResponse,
	) {
		this.arm(this.initialTimeoutMs);
		if (clientResponse) {
			clientResponse.once('close', this._onClientClose);
			this._onClientClose();
		}
	}

	get signal(): AbortSignal {
		return this._controller.signal;
	}

	/** Whether the request was cancelled because the client went away. */
	get clientClosed(): boolean {
		return this._clientClosed;
	}

	touch(): void {
		this.arm(this.idleTimeoutMs);
	}

	dispose(): void {
		this.clearTimer();
		this.clientResponse?.off('close', this._onClientClose);
	}

	private clearTimer(): void {
		if (this._timer) {
			clearTimeout(this._timer);
			this._timer = undefined;
		}
	}

	private arm(ms: number): void {
		this.clearTimer();
		this._timer = setTimeout(() => {
			this._controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
		}, ms);
	}
}

/**
 * Shared OpenAI-compatible HTTP forwarding helper for streaming SSE and JSON responses.
 * Retries transient 429/503/network errors with exponential backoff before failing.
 */
export async function forwardOpenAICompatibleRequest(
	endpointUrl: string,
	headers: Record<string, string>,
	body: Record<string, unknown>,
	engine: HermesModelEngine,
	res: http.ServerResponse,
	onError: (err: IHermesBridgeError) => void,
	options?: IBridgeForwardOptions
): Promise<IBridgeForwardResult> {
	const isStream = body.stream === true;
	const maxRetries = options?.maxRetries ?? 2;
	const deferErrorResponse = options?.deferErrorResponse ?? false;

	let lastStatus = 502;
	let lastMessage = 'Upstream request failed';

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (isClientGone(res)) {
			return { ok: false, status: 499, isRateLimit: false, message: 'The client cancelled the request' };
		}
		const timeoutCtrl = new StreamTimeoutController(undefined, undefined, res);
		let upstream: Response;
		try {
			upstream = await fetch(endpointUrl, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...headers,
				},
				body: JSON.stringify(body),
				signal: timeoutCtrl.signal,
			});
		} catch (err) {
			timeoutCtrl.dispose();
			if (timeoutCtrl.clientClosed) {
				return { ok: false, status: 499, isRateLimit: false, message: 'The client cancelled the request' };
			}
			const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
			lastStatus = isTimeout ? 408 : 502;
			lastMessage = isTimeout ? 'Upstream model request timed out' : (err instanceof Error ? err.message : String(err));
			if (attempt < maxRetries) {
				await sleep(getRetryDelayMs(attempt, null));
				continue;
			}
			break;
		}

		if (upstream.ok) {
			if (isStream && upstream.body) {
				timeoutCtrl.touch();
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
						timeoutCtrl.touch();
						if (value) {
							res.write(Buffer.from(value));
						}
					}
				} catch (streamErr) {
					if (!timeoutCtrl.clientClosed) {
						const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
						res.write(`data: ${JSON.stringify({ error: { message: `Stream interrupted: ${msg}`, code: 502 } })}\n\n`);
						res.write('data: [DONE]\n\n');
					}
				} finally {
					timeoutCtrl.dispose();
					res.end();
				}
				return { ok: true, status: 200, isRateLimit: false, message: '' };
			}

			timeoutCtrl.dispose();
			const text = await upstream.text();
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(text);
			return { ok: true, status: 200, isRateLimit: false, message: '' };
		}

		timeoutCtrl.dispose();

		const rawText = await upstream.text().catch(() => upstream.statusText);
		let parsedMsg = rawText || upstream.statusText;
		try {
			const parsed = JSON.parse(rawText);
			parsedMsg = parsed?.error?.message || parsed?.message || parsedMsg;
		} catch {
			// keep raw text
		}

		const classified = classifyProviderError(upstream.status, parsedMsg);
		lastStatus = upstream.status;
		lastMessage = classified.cleanMessage;

		// Only retry transient errors (429, 408, 500, 502, 503, 504); never retry 400/401/403/404
		if (isTransientStatus(upstream.status) && !classified.isAuthRequired && attempt < maxRetries) {
			await sleep(getRetryDelayMs(attempt, upstream.headers.get('retry-after')));
			continue;
		}
		break;
	}

	const finalClassified = classifyProviderError(lastStatus, lastMessage);
	if (!deferErrorResponse) {
		onError({
			engine,
			code: lastStatus,
			message: finalClassified.cleanMessage,
			isRateLimit: finalClassified.isRateLimit,
			isAuthRequired: finalClassified.isAuthRequired,
			errorType: finalClassified.errorType,
		});
		if (!res.headersSent) {
			res.writeHead(lastStatus, { 'Content-Type': 'application/json' });
		}
		res.end(JSON.stringify({
			error: {
				message: finalClassified.cleanMessage,
				type: finalClassified.errorType,
				code: lastStatus,
				isRateLimit: finalClassified.isRateLimit,
				isAuthRequired: finalClassified.isAuthRequired,
			},
		}));
	}
	return {
		ok: false,
		status: lastStatus,
		isRateLimit: finalClassified.isRateLimit,
		isAuthRequired: finalClassified.isAuthRequired,
		errorType: finalClassified.errorType,
		message: finalClassified.cleanMessage,
	};
}
