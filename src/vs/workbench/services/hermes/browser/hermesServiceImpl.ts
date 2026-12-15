/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationError, isCancellationError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IHermesBridgeService, IHermesGatewayRequestCancel, IHermesGatewayServerRequest } from '../../../../platform/hermes/common/hermesBridge.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { HermesConfiguration, HermesConnectionState, IHermesGatewayEvent, IHermesService } from '../common/hermesService.js';
import { HermesGatewayClient, redactGatewayUrl } from './hermesGatewayClient.js';
import { HermesSecretKey, readHermesSecret } from './hermesSecrets.js';

export const DEFAULT_HERMES_GATEWAY_URL = 'ws://127.0.0.1:9119/api/ws';

/** Gateway HTTP reads fail after this long. */
const GATEWAY_HTTP_READ_TIMEOUT_MS = 60_000;
/** Gateway HTTP writes fail after this long; some, such as installing a plugin or connector, take minutes. */
const GATEWAY_HTTP_WRITE_TIMEOUT_MS = 5 * 60_000;
/** Settings that change together (URL and token) cause a single reconnect. */
const SETTINGS_RECONNECT_DELAY_MS = 300;

function defaultGatewayHttpTimeout(method: string): number {
	const upper = method.toUpperCase();
	return upper === 'GET' || upper === 'HEAD' ? GATEWAY_HTTP_READ_TIMEOUT_MS : GATEWAY_HTTP_WRITE_TIMEOUT_MS;
}

export class HermesService extends Disposable implements IHermesService {
	readonly _serviceBrand: undefined;

	private readonly _client = this._register(new HermesGatewayClient());
	private readonly _bridgeService: IHermesBridgeService | undefined;
	private _connectionState: HermesConnectionState = HermesConnectionState.Disconnected;
	private _gatewayUrl: string;
	private _lastError: string | undefined;

	/** Increases with every connect and disconnect: only the newest connect attempt may change the connection state. */
	private _connectGeneration = 0;
	/** The newest connect attempt; replaced attempts report its outcome. */
	private _currentConnect: Promise<void> | undefined;
	/** The connect attempt that last opened (or started to open) the gateway connection, 0 when none. */
	private _transportGeneration = 0;
	private readonly _settingsReconnect = this._register(new RunOnceScheduler(() => this.reconnectFromSettings(), SETTINGS_RECONNECT_DELAY_MS));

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
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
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
			const urlChanged = e.affectsConfiguration(HermesConfiguration.GatewayUrl);
			// Moving the token from settings.json to the secret store clears the setting; that is not a new token
			const settingsToken = this.configurationService.getValue<unknown>(HermesConfiguration.AuthToken);
			const tokenChanged = e.affectsConfiguration(HermesConfiguration.AuthToken) && typeof settingsToken === 'string' && !!settingsToken.trim();
			if (urlChanged || tokenChanged) {
				const newUrl = this.configurationService.getValue<string>(HermesConfiguration.GatewayUrl) || '';
				this._gatewayUrl = newUrl || DEFAULT_HERMES_GATEWAY_URL;
				if (newUrl && this.configurationService.getValue<boolean>(HermesConfiguration.AutoConnect)) {
					this._settingsReconnect.schedule();
				}
			}
		}));

		if (this._gatewayUrl && this.configurationService.getValue<boolean>(HermesConfiguration.AutoConnect)) {
			this.connect(this._gatewayUrl).catch(err => {
				this.logService.info('[hermes] Initial auto-connect skipped or failed:', err instanceof Error ? err.message : String(err));
			});
		}
	}

	/**
	 * Connects to the gateway. The newest call wins: an attempt that is replaced by a later `connect`
	 * or `disconnect` closes its own connection, leaves the connection state alone and reports the
	 * outcome of the newest attempt instead (or a cancellation error after `disconnect`).
	 */
	async connect(url?: string, authToken?: string): Promise<void> {
		const targetUrl = (url ?? this.configurationService.getValue<string>(HermesConfiguration.GatewayUrl) ?? DEFAULT_HERMES_GATEWAY_URL).trim();

		if (!targetUrl) {
			throw new Error('Hermes gateway URL is empty');
		}

		this._settingsReconnect.cancel();
		const generation = ++this._connectGeneration;
		this._currentConnect = undefined;
		const attempt = this.doConnect(generation, targetUrl, authToken);
		if (generation === this._connectGeneration) {
			this._currentConnect = attempt;
		}
		return attempt;
	}

	private async doConnect(generation: number, targetUrl: string, authToken: string | undefined): Promise<void> {
		this._gatewayUrl = targetUrl;
		this._lastError = undefined;
		this.setConnectionState(HermesConnectionState.Connecting);

		try {
			await this.connectTransport(generation, targetUrl, authToken);
		} catch (err) {
			if (generation === this._connectGeneration) {
				this._lastError = err instanceof Error ? err.message : String(err);
				this.setConnectionState(HermesConnectionState.Error);
				throw err;
			}
		}

		if (generation !== this._connectGeneration) {
			if (this._currentConnect) {
				return this._currentConnect;
			}
			throw new CancellationError();
		}
		this.setConnectionState(HermesConnectionState.Connected);
		this.logService.info(`[hermes] Connected to gateway at ${redactGatewayUrl(targetUrl)}`);
	}

	private async connectTransport(generation: number, targetUrl: string, authToken: string | undefined): Promise<void> {
		// Read when connecting, so that a reconnect uses the token stored by then
		const token = authToken ?? await readHermesSecret(HermesSecretKey.GatewayAuthToken, this.secretStorageService, this.configurationService, this.logService);
		if (generation !== this._connectGeneration) {
			return;
		}
		this._transportGeneration = generation;
		if (this._bridgeService) {
			await this._bridgeService.gatewayConnect(targetUrl, token || undefined);
		} else {
			await this._client.connect(targetUrl, token || undefined);
		}
		if (generation !== this._connectGeneration && this._transportGeneration === generation) {
			// Replaced while the socket was opening, and no newer attempt has replaced the socket yet
			this._transportGeneration = 0;
			this.disconnectTransport();
		}
	}

	private reconnectFromSettings(): void {
		const url = this.configurationService.getValue<string>(HermesConfiguration.GatewayUrl);
		if (!url || !this.configurationService.getValue<boolean>(HermesConfiguration.AutoConnect)) {
			return;
		}
		this.connect(url).catch(err => {
			if (!isCancellationError(err)) {
				this.logService.warn('[hermes] Auto-reconnect failed:', err instanceof Error ? err.message : String(err));
			}
		});
	}

	disconnect(): void {
		this._settingsReconnect.cancel();
		this._connectGeneration++;
		this._currentConnect = undefined;
		this._transportGeneration = 0;
		this.disconnectTransport();
		this._lastError = undefined;
		this.setConnectionState(HermesConnectionState.Disconnected);
	}

	private disconnectTransport(): void {
		if (this._bridgeService) {
			this._bridgeService.gatewayDisconnect().catch(() => undefined);
		} else {
			this._client.disconnect();
		}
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

	async gatewayHttpRequest<T = unknown>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
		if (this._connectionState !== HermesConnectionState.Connected) {
			throw new Error('Not connected to Hermes gateway');
		}
		const timeout = timeoutMs ?? defaultGatewayHttpTimeout(method);
		if (this._bridgeService) {
			const res = await this._bridgeService.gatewayHttpRequest(method, path, body, timeout);
			if (!res.ok) {
				const err = new Error(res.error || `Hermes API error (${res.status})`) as Error & { status?: number };
				err.status = res.status;
				throw err;
			}
			return res.data as T;
		}
		const parsed = new URL(this._gatewayUrl);
		const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
		let resp: Response;
		let text: string;
		try {
			// The timeout also covers reading the response body
			resp = await fetch(`${proto}//${parsed.host}${path}`, {
				method,
				headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(timeout),
			});
			text = await resp.text();
		} catch (err) {
			if (err instanceof Error && err.name === 'TimeoutError') {
				throw new Error(`Hermes gateway did not answer ${method.toUpperCase()} ${path} within ${Math.round(timeout / 1000)} seconds`);
			}
			throw err;
		}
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
