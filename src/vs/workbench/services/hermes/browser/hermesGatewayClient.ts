/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IHermesGatewayRequestCancel, IHermesGatewayServerRequest } from '../../../../platform/hermes/common/hermesBridge.js';
import { IHermesGatewayEvent } from '../common/hermesService.js';

interface IPendingRequest {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
}

/**
 * Browser-compatible JSON-RPC 2.0 WebSocket client for Hermes `tui_gateway`.
 */
export class HermesGatewayClient extends Disposable {

	private _ws: WebSocket | undefined;
	private _nextId = 1;
	private readonly _pending = new Map<number, IPendingRequest>();

	private readonly _onDidReceiveEvent = this._register(new Emitter<IHermesGatewayEvent>());
	readonly onDidReceiveEvent: Event<IHermesGatewayEvent> = this._onDidReceiveEvent.event;

	private readonly _onDidReceiveServerRequest = this._register(new Emitter<IHermesGatewayServerRequest>());
	readonly onDidReceiveServerRequest: Event<IHermesGatewayServerRequest> = this._onDidReceiveServerRequest.event;

	private readonly _onDidReceiveRequestCancel = this._register(new Emitter<IHermesGatewayRequestCancel>());
	readonly onDidReceiveRequestCancel: Event<IHermesGatewayRequestCancel> = this._onDidReceiveRequestCancel.event;

	private readonly _onDidClose = this._register(new Emitter<string | undefined>());
	readonly onDidClose: Event<string | undefined> = this._onDidClose.event;

	get isConnected(): boolean {
		return this._ws !== undefined && this._ws.readyState === WebSocket.OPEN;
	}

	async connect(url: string, authToken?: string): Promise<void> {
		this.disconnect();

		const resolvedToken = authToken || await this.tryResolveLocalSessionToken(url);
		const targetUrl = this.buildAuthenticatedUrl(url, resolvedToken);

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const ws = new WebSocket(targetUrl);
			this._ws = ws;

			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					ws.close();
					reject(new Error(`Timed out connecting to Hermes gateway at ${url}`));
				}
			}, 10000);

			ws.onopen = () => {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					try {
						const capId = this._nextId++;
						ws.send(JSON.stringify({ jsonrpc: '2.0', id: capId, method: 'client.capabilities', params: { server_requests: true } }));
					} catch {
						// best effort
					}
					resolve();
				}
			};

			ws.onerror = () => {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					reject(new Error(`Failed to connect to Hermes gateway at ${url}`));
				}
			};

			ws.onclose = (ev) => {
				clearTimeout(timeout);
				const reason = ev.reason || (ev.code !== 1000 ? `Connection closed (code ${ev.code})` : undefined);
				if (!settled) {
					settled = true;
					reject(new Error(reason ?? `Connection closed while connecting to ${url}`));
				}
				this.rejectAllPending(new Error(reason ?? 'Disconnected from Hermes gateway'));
				if (this._ws === ws) {
					this._ws = undefined;
				}
				this._onDidClose.fire(reason);
			};

			ws.onmessage = (ev) => {
				this.handleMessage(String(ev.data));
			};
		});
	}

	disconnect(): void {
		if (this._ws) {
			const ws = this._ws;
			this._ws = undefined;
			ws.onclose = null;
			ws.onerror = null;
			ws.onmessage = null;
			ws.close(1000, 'Client disconnected');
		}
		this.rejectAllPending(new Error('Disconnected from Hermes gateway'));
	}

	async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
			throw new Error('Not connected to Hermes gateway');
		}

		const id = this._nextId++;
		const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });

		return new Promise<T>((resolve, reject) => {
			this._pending.set(id, {
				resolve: resolve as (result: unknown) => void,
				reject,
			});
			this._ws!.send(frame);
		});
	}

	private async tryResolveLocalSessionToken(rawUrl: string): Promise<string | undefined> {
		try {
			const parsed = new URL(rawUrl);
			if (parsed.searchParams.has('token')) {
				return undefined;
			}
			if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
				return undefined;
			}
			const httpProtocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
			const resp = await fetch(`${httpProtocol}//${parsed.host}/`);
			if (!resp.ok) {
				return undefined;
			}
			const html = await resp.text();
			const match = html.match(/__HERMES_SESSION_TOKEN__\s*=\s*"([^"]+)"/);
			return match?.[1];
		} catch {
			return undefined;
		}
	}

	private buildAuthenticatedUrl(rawUrl: string, authToken?: string): string {
		if (!authToken) {
			return rawUrl;
		}
		try {
			const parsed = new URL(rawUrl);
			if (!parsed.searchParams.has('token')) {
				parsed.searchParams.set('token', authToken);
			}
			return parsed.toString();
		} catch {
			return rawUrl;
		}
	}

	private handleMessage(raw: string): void {
		for (const line of raw.split('\n')) {
			const trimmed = line.trim();
			if (!trimmed) {
				continue;
			}
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(trimmed);
			} catch {
				continue;
			}

			// JSON-RPC response
			if (typeof msg.id === 'number' && this._pending.has(msg.id)) {
				const pending = this._pending.get(msg.id)!;
				this._pending.delete(msg.id);
				if (msg.error && typeof msg.error === 'object') {
					const errObj = msg.error as Record<string, unknown>;
					pending.reject(new Error(String(errObj.message ?? 'Hermes RPC error')));
				} else {
					pending.resolve(msg.result);
				}
				continue;
			}

			// Incoming server->client JSON-RPC request
			if ((typeof msg.id === 'string' || typeof msg.id === 'number') && typeof msg.method === 'string' && msg.method !== 'event') {
				const reqParams = (msg.params && typeof msg.params === 'object') ? msg.params as Record<string, unknown> : {};
				const sessionId = String(msg.session_id ?? reqParams.session_id ?? reqParams.gateway_session_id ?? '');
				this._onDidReceiveServerRequest.fire({
					id: msg.id,
					method: msg.method,
					sessionId,
					params: reqParams,
				});
				continue;
			}

			// Gateway event notification
			const params = (msg.params && typeof msg.params === 'object') ? msg.params as Record<string, unknown> : undefined;
			const eventType = typeof msg.event === 'string'
				? msg.event
				: (msg.method === 'event' && params && typeof params.type === 'string' ? params.type : undefined);

			if (eventType) {
				const sessionId = String(msg.session_id ?? params?.session_id ?? '');
				const payload = (msg.payload && typeof msg.payload === 'object'
					? msg.payload
					: (params?.payload && typeof params.payload === 'object' ? params.payload : {})) as Record<string, unknown>;

				if (eventType === 'request.cancel') {
					const cancelId = payload.id;
					if (typeof cancelId === 'string' || typeof cancelId === 'number') {
						this._onDidReceiveRequestCancel.fire({
							id: cancelId,
							method: typeof payload.method === 'string' ? payload.method : undefined,
							reason: typeof payload.reason === 'string' ? payload.reason : undefined,
						});
					}
				}

				this._onDidReceiveEvent.fire({
					type: eventType,
					sessionId,
					payload,
				});
			}
		}
	}

	respondServerRequest(id: string | number, result?: unknown, error?: { code: number; message: string }): void {
		if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
			throw new Error('Not connected to Hermes gateway');
		}
		const frame = error
			? JSON.stringify({ jsonrpc: '2.0', id, error })
			: JSON.stringify({ jsonrpc: '2.0', id, result: result ?? {} });
		this._ws.send(frame);
	}

	private rejectAllPending(error: Error): void {
		for (const [, pending] of this._pending) {
			pending.reject(error);
		}
		this._pending.clear();
	}

	override dispose(): void {
		this.disconnect();
		super.dispose();
	}
}

