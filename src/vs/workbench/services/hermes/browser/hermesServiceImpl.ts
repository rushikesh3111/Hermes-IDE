/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IHermesBridgeService, IHermesGatewayRequestCancel, IHermesGatewayServerRequest } from '../../../../platform/hermes/common/hermesBridge.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { HermesConfiguration, HermesConnectionState, IHermesGatewayEvent, IHermesService } from '../common/hermesService.js';
import { HermesGatewayClient } from './hermesGatewayClient.js';

export const DEFAULT_HERMES_GATEWAY_URL = 'ws://127.0.0.1:9119/api/ws';

export class HermesService extends Disposable implements IHermesService {
	readonly _serviceBrand: undefined;

	private readonly _client = this._register(new HermesGatewayClient());
	private readonly _bridgeService: IHermesBridgeService | undefined;
	private _connectionState: HermesConnectionState = HermesConnectionState.Disconnected;
	private _gatewayUrl: string;
	private _lastError: string | undefined;

	private readonly _onDidChangeConnectionState = this._register(new Emitter<HermesConnectionState>());
	readonly onDidChangeConnectionState: Event<HermesConnectionState> = this._onDidChangeConnectionState.event;

	private readonly _onDidReceiveEvent = this._register(new Emitter<IHermesGatewayEvent>());
	readonly onDidReceiveEvent: Event<IHermesGatewayEvent> = this._onDidReceiveEvent.event;

	private readonly _onDidReceiveServerRequest = this._register(new Emitter<IHermesGatewayServerRequest>());
	readonly onDidReceiveServerRequest: Event<IHermesGatewayServerRequest> = this._onDidReceiveServerRequest.event;

	private readonly _onDidReceiveRequestCancel = this._register(new Emitter<IHermesGatewayRequestCancel>());
	readonly onDidReceiveRequestCancel: Event<IHermesGatewayRequestCancel> = this._onDidReceiveRequestCancel.event;

	get connectionState(): HermesConnectionState {
		return this._connectionState;
	}

	get gatewayUrl(): string {
		return this._gatewayUrl;
	}

	get lastError(): string | undefined {
		return this._lastError;
	}

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ILogService private readonly logService: ILogService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		try {
			this._bridgeService = instantiationService.invokeFunction(a => a.get(IHermesBridgeService));
		} catch {
			this._bridgeService = undefined;
		}

		this._gatewayUrl = this.configurationService.getValue<string>(HermesConfiguration.GatewayUrl) || DEFAULT_HERMES_GATEWAY_URL;

		if (this._bridgeService) {
			this._register(this._bridgeService.onDidGatewayEvent(ev => this._onDidReceiveEvent.fire(ev)));
			this._register(this._bridgeService.onDidGatewayServerRequest(req => this._onDidReceiveServerRequest.fire(req)));
			this._register(this._bridgeService.onDidGatewayRequestCancel(cancel => this._onDidReceiveRequestCancel.fire(cancel)));
			this._register(this._bridgeService.onDidGatewayClose(reason => {
				if (this._connectionState === HermesConnectionState.Connected) {
					this._lastError = reason;
					this.setConnectionState(reason ? HermesConnectionState.Error : HermesConnectionState.Disconnected);
				}
			}));
		} else {
			this._register(this._client.onDidReceiveEvent(ev => this._onDidReceiveEvent.fire(ev)));
			this._register(this._client.onDidReceiveServerRequest(req => this._onDidReceiveServerRequest.fire(req)));
			this._register(this._client.onDidReceiveRequestCancel(cancel => this._onDidReceiveRequestCancel.fire(cancel)));
			this._register(this._client.onDidClose(reason => {
				if (this._connectionState === HermesConnectionState.Connected) {
					this._lastError = reason;
					this.setConnectionState(reason ? HermesConnectionState.Error : HermesConnectionState.Disconnected);
				}
			}));
		}

		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(HermesConfiguration.GatewayUrl) || e.affectsConfiguration(HermesConfiguration.AuthToken)) {
				const newUrl = this.configurationService.getValue<string>(HermesConfiguration.GatewayUrl) || '';
				this._gatewayUrl = newUrl || DEFAULT_HERMES_GATEWAY_URL;
				if (newUrl && this.configurationService.getValue<boolean>(HermesConfiguration.AutoConnect)) {
					this.connect(newUrl).catch(err => {
						this.logService.warn('[hermes] Auto-reconnect failed:', err);
					});
				}
			}
		}));

		if (this._gatewayUrl && this.configurationService.getValue<boolean>(HermesConfiguration.AutoConnect)) {
			this.connect(this._gatewayUrl).catch(err => {
				this.logService.info('[hermes] Initial auto-connect skipped or failed:', err instanceof Error ? err.message : String(err));
			});
		}
	}

	async connect(url?: string, authToken?: string): Promise<void> {
		const targetUrl = (url ?? this.configurationService.getValue<string>(HermesConfiguration.GatewayUrl) ?? DEFAULT_HERMES_GATEWAY_URL).trim();
		const token = authToken ?? this.configurationService.getValue<string>(HermesConfiguration.AuthToken);

		if (!targetUrl) {
			throw new Error('Hermes gateway URL is empty');
		}

		this._gatewayUrl = targetUrl;
		this._lastError = undefined;
		this.setConnectionState(HermesConnectionState.Connecting);

		try {
			if (this._bridgeService) {
				await this._bridgeService.gatewayConnect(targetUrl, token);
			} else {
				await this._client.connect(targetUrl, token);
			}
			this.setConnectionState(HermesConnectionState.Connected);
			this.logService.info(`[hermes] Connected to gateway at ${targetUrl}`);
		} catch (err) {
			this._lastError = err instanceof Error ? err.message : String(err);
			this.setConnectionState(HermesConnectionState.Error);
			throw err;
		}
	}

	disconnect(): void {
		if (this._bridgeService) {
			this._bridgeService.gatewayDisconnect().catch(() => undefined);
		} else {
			this._client.disconnect();
		}
		this._lastError = undefined;
		this.setConnectionState(HermesConnectionState.Disconnected);
	}

	private request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		if (this._bridgeService) {
			return this._bridgeService.gatewayRequest(method, params) as Promise<T>;
		}
		return this._client.request<T>(method, params);
	}

	async createSession(cwd?: string): Promise<string> {
		const result = await this.request<{ session_id?: string; id?: string }>('session.create', cwd ? { cwd } : {});
		const sessionId = result?.session_id ?? result?.id;
		if (!sessionId) {
			throw new Error('Hermes gateway did not return a session_id');
		}
		return sessionId;
	}

	async submitPrompt(sessionId: string, text: string): Promise<void> {
		await this.request('prompt.submit', { session_id: sessionId, text });
	}

	async interruptSession(sessionId: string): Promise<void> {
		await this.request('session.interrupt', { session_id: sessionId });
	}

	async respondServerRequest(id: string | number, result?: unknown, error?: { code: number; message: string }): Promise<void> {
		if (this._bridgeService) {
			await this._bridgeService.gatewayRespondServerRequest(id, result, error);
		} else {
			this._client.respondServerRequest(id, result, error);
		}
	}

	async configureModelBridge(_baseUrl: string, modelId?: string, sessionId?: string): Promise<void> {
		if (modelId) {
			await this.request('config.set', { key: 'model', value: modelId, ...(sessionId ? { session_id: sessionId } : {}) });
		}
	}

	async gatewayHttpRequest<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
		if (this._connectionState !== HermesConnectionState.Connected) {
			throw new Error('Not connected to Hermes gateway');
		}
		if (this._bridgeService) {
			const res = await this._bridgeService.gatewayHttpRequest(method, path, body);
			if (!res.ok) {
				const err = new Error(res.error || `Hermes API error (${res.status})`) as Error & { status?: number };
				err.status = res.status;
				throw err;
			}
			return res.data as T;
		}
		const parsed = new URL(this._gatewayUrl);
		const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
		const resp = await fetch(`${proto}//${parsed.host}${path}`, {
			method,
			headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
		const text = await resp.text();
		let data: unknown = undefined;
		try {
			data = text ? JSON.parse(text) : undefined;
		} catch {
			data = text;
		}
		if (!resp.ok) {
			const detail = (data && typeof data === 'object' && ('detail' in data || 'error' in data))
				? String((data as Record<string, unknown>).detail ?? (data as Record<string, unknown>).error)
				: `HTTP ${resp.status}`;
			const err = new Error(detail) as Error & { status?: number };
			err.status = resp.status;
			throw err;
		}
		return data as T;
	}

	async deleteLocalSkill(name: string): Promise<{ success: boolean; message?: string; error?: string }> {
		if (this._bridgeService) {
			return this._bridgeService.deleteLocalSkill(name);
		}
		return { success: false, error: 'Local skill deletion requires desktop bridge service.' };
	}

	private setConnectionState(state: HermesConnectionState): void {
		if (this._connectionState !== state) {
			this._connectionState = state;
			this._onDidChangeConnectionState.fire(state);
		}
	}
}

registerSingleton(IHermesService, HermesService, InstantiationType.Delayed);
