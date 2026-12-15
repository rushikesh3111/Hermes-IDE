/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { generateUuid } from '../../../base/common/uuid.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable, toDisposable } from '../../../base/common/lifecycle.js';
import { ILogService } from '../../log/common/log.js';
import { HermesModelEngine, IHermesBridgeConfig, IHermesBridgeError, IHermesBridgeModel, IHermesBridgeService, IHermesCapturedWorkspaceChange, IHermesCommandResult, IHermesCustomProviderConfig, IHermesCustomProviderTestResult, IHermesGatewayEventMsg, IHermesGatewayRequestCancel, IHermesGatewayServerRequest, IHermesHttpResponse, IHermesSafePathResult, IHermesSkillDeleteResult } from '../common/hermesBridge.js';
import { IBridgeAdapter } from './adapters/bridgeAdapter.js';
import { CustomProviderAdapter, discoverModelsForCustomProvider, parseCustomModelId, testCustomProviderConnection } from './adapters/customProviderAdapter.js';
import { KiloAdapter } from './adapters/kiloAdapter.js';
import { OpenCodeAdapter } from './adapters/openCodeAdapter.js';
import { HermesBridgeServer } from './hermesBridgeServer.js';

const COMMAND_TIMEOUT_MS = 180_000;
const COMMAND_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const SNAPSHOT_IGNORED_DIRS = new Set(['node_modules', '.git', 'out', '.build', '.next', 'dist', 'target', '__pycache__', '.venv', 'venv', '.cache']);
const SNAPSHOT_MAX_FILES = 10_000;
const WALK_BATCH_SIZE = 32;
const SNAPSHOT_MAX_DEPTH = 10;
const SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_MAX_TOTAL_BYTES = 96 * 1024 * 1024;
const SNAPSHOT_MAX_COUNT = 12;
const SNAPSHOT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

const GATEWAY_CONNECT_TIMEOUT_MS = 10_000;
const GATEWAY_REQUEST_TIMEOUT_MS = 60_000;
const GATEWAY_HTTP_TIMEOUT_MS = 60_000;

/**
 * Where and how one gateway connect attempt reaches the gateway.
 */
interface IGatewayConnection {
	/** WebSocket URL, including the `token` or `ticket` query parameter when there is one. */
	readonly wsUrl: string;
	readonly httpBaseUrl: string | undefined;
	readonly cookieHeader: string | undefined;
	readonly bearerToken: string | undefined;
}

/**
 * Hides credentials (such as `?token=`) in a gateway URL so that it can be shown in an error.
 */
function redactGatewayUrl(rawUrl: string): string {
	return rawUrl
		.replace(/(?<name>[?&][^=&#]*(?:token|ticket|secret|password|key|auth)[^=&#]*=)[^&#]*/gi, '$<name>REDACTED')
		.replace(/(?<user>\/\/[^/?#@:]*:)[^/?#@]*@/, '$<user>REDACTED@');
}

function isTimeoutError(err: unknown): boolean {
	return err instanceof Error && err.name === 'TimeoutError';
}

interface IWorkspaceSnapshotFile {
	readonly mtimeMs: number;
	readonly size: number;
	/** Text content, or `undefined` for binary files and files over the size budget. */
	readonly content: string | undefined;
}

interface IWorkspaceSnapshot {
	/** The folder as given (resolved), so that a refresh finds its snapshots without waiting. */
	readonly cwd: string;
	readonly root: string;
	readonly files: Map<string, IWorkspaceSnapshotFile>;
	readonly createdAt: number;
	/** Whether every file was visited; otherwise a file missing from `files` may have existed before. */
	complete: boolean;
	/** The walks (create, diff) and refreshes of the snapshot, run one at a time in the order they were asked for. */
	queue: Promise<unknown>;
	/**
	 * Paths the user changed (saved, deleted, renamed) whose refresh has not run yet, with a count of the pending
	 * refreshes. A diff that is running does not report or undo them: they are the user's changes, not the agent's.
	 */
	readonly pendingUserChanges: Map<string, number>;
}

function isPendingUserChange(snapshot: IWorkspaceSnapshot, relPath: string): boolean {
	for (const changed of snapshot.pendingUserChanges.keys()) {
		if (relPath === changed || relPath.startsWith(changed + '/')) {
			return true;
		}
	}
	return false;
}

/** Runs a task after the snapshot's earlier walks and refreshes. */
function enqueueSnapshotTask<T>(snapshot: IWorkspaceSnapshot, task: () => Promise<T>): Promise<T> {
	const run = snapshot.queue.then(task, task);
	snapshot.queue = run.catch(() => undefined);
	return run;
}

export class HermesBridgeMainService extends Disposable implements IHermesBridgeService {
	readonly _serviceBrand: undefined;

	/** Owns the local engine process, which is stopped when this service is disposed. */
	private readonly _openCodeAdapter = new OpenCodeAdapter();
	private readonly _adapters: Record<HermesModelEngine, IBridgeAdapter> = {
		primary: new KiloAdapter(),
		secondary: this._openCodeAdapter,
	};
	private readonly _customAdapters = new Map<string, CustomProviderAdapter>();

	private _engine: HermesModelEngine = 'secondary';
	private _apiKey: string | undefined;
	private _freeOnly: boolean = true;
	private _preferredPort: number = 8083;
	private _bindHost: string = '127.0.0.1';
	private _models: IHermesBridgeModel[] = [];
	private readonly _modelToEngine = new Map<string, HermesModelEngine>();
	private _startPromise: Promise<string> | undefined;

	private readonly _onDidModelsChange = this._register(new Emitter<readonly IHermesBridgeModel[]>());
	readonly onDidModelsChange: Event<readonly IHermesBridgeModel[]> = this._onDidModelsChange.event;

	private readonly _onDidProviderError = this._register(new Emitter<IHermesBridgeError>());
	readonly onDidProviderError: Event<IHermesBridgeError> = this._onDidProviderError.event;

	private readonly _onDidGatewayEvent = this._register(new Emitter<IHermesGatewayEventMsg>());
	readonly onDidGatewayEvent: Event<IHermesGatewayEventMsg> = this._onDidGatewayEvent.event;

	private readonly _onDidGatewayServerRequest = this._register(new Emitter<IHermesGatewayServerRequest>());
	readonly onDidGatewayServerRequest: Event<IHermesGatewayServerRequest> = this._onDidGatewayServerRequest.event;

	private readonly _onDidGatewayRequestCancel = this._register(new Emitter<IHermesGatewayRequestCancel>());
	readonly onDidGatewayRequestCancel: Event<IHermesGatewayRequestCancel> = this._onDidGatewayRequestCancel.event;

	private readonly _onDidGatewayClose = this._register(new Emitter<string | undefined>());
	readonly onDidGatewayClose: Event<string | undefined> = this._onDidGatewayClose.event;

	private _gwWs: WebSocket | undefined;
	private _gwNextId = 1;
	private readonly _gwPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	/** Increases with every gateway connect and disconnect, so that an older connect attempt can tell it was replaced. */
	private _gwConnectGeneration = 0;
	/** Fails the gateway connect attempt that is waiting for its socket to open, if any. */
	private _gwAbortConnecting: ((error: Error) => void) | undefined;
	/** Host and credentials of the open gateway connection, set together once its socket is open. */
	private _gwHttpBaseUrl: string | undefined;
	private _gwCookieHeader: string | undefined;
	private _gwBearerToken: string | undefined;
	private _localHermesGatewayTokens: string[] = [];
	private readonly _workspaceSnapshots = new Map<string, IWorkspaceSnapshot>();
	/** Agent commands that have not finished yet; they are stopped when the service is disposed. */
	private readonly _runningCommands = new Set<ChildProcess>();

	private readonly _server: HermesBridgeServer;

	constructor(
		@ILogService private readonly logService: ILogService,
	) {
		super();

		this._register(this._openCodeAdapter);
		this._register(toDisposable(() => {
			for (const child of this._runningCommands) {
				killProcessTree(child, 'SIGKILL');
			}
			this._runningCommands.clear();
		}));
		this._server = this._register(new HermesBridgeServer(
			modelId => {
				const custom = parseCustomModelId(modelId);
				if (custom) {
					const adapter = this._customAdapters.get(custom.providerId);
					if (adapter) {
						return adapter;
					}
				}
				const mapped = modelId ? this._modelToEngine.get(modelId) : undefined;
				return this._adapters[mapped ?? this._engine];
			},
			engine => this.apiKeyFor(engine),
			() => this.filteredModels(),
			err => this._onDidProviderError.fire(err),
			() => this._localHermesGatewayTokens,
		));

		this.loadLocalHermesGatewayTokens().catch(() => undefined);

		this.ensureStarted().catch(err => {
			this.logService.warn('[hermes-bridge] Failed to start bridge server:', err);
		});
		this.listModels(true).catch(err => {
			this.logService.info('[hermes-bridge] Initial model list fetch failed:', err instanceof Error ? err.message : String(err));
		});
	}

	private async loadLocalHermesGatewayTokens(): Promise<void> {
		try {
			const envPath = path.join(os.homedir(), '.hermes', '.env');
			const raw = await fs.readFile(envPath, 'utf8');
			const tokens: string[] = [];
			for (const line of raw.split(/\r?\n/)) {
				const m = line.match(/^HERMES_CUSTOM_LOCALHOST_\d+_API_KEY\s*=\s*(.+)$/);
				if (m?.[1]) {
					const val = m[1].trim().replace(/^['"]|['"]$/g, '');
					if (val) {
						tokens.push(val);
					}
				}
			}
			this._localHermesGatewayTokens = tokens;
		} catch {
			// ~/.hermes/.env may not exist in standalone mode
		}
	}

	private ensureStarted(): Promise<string> {
		if (!this._startPromise) {
			this._startPromise = this._server.start(this._preferredPort, this._bindHost).then(url => {
				this.logService.info(`[hermes-bridge] Listening on ${url} (bind=${this._bindHost})`);
				return url;
			});
		}
		return this._startPromise;
	}

	/**
	 * The configured API key belongs to the selected engine and is never sent to the other one.
	 */
	private apiKeyFor(engine: HermesModelEngine): string | undefined {
		return engine === this._engine ? this._apiKey : undefined;
	}

	async getBridgeUrl(): Promise<string> {
		return this.ensureStarted();
	}

	async getBridgeToken(): Promise<string> {
		return this._server.token;
	}

	async getEngine(): Promise<HermesModelEngine> {
		return this._engine;
	}

	async listModels(forceRefresh = false): Promise<readonly IHermesBridgeModel[]> {
		if (this._models.length === 0 || forceRefresh) {
			const order: HermesModelEngine[] = this._engine === 'secondary' ? ['secondary', 'primary'] : ['primary', 'secondary'];
			const combined: IHermesBridgeModel[] = [];
			const seen = new Set<string>();
			this._modelToEngine.clear();

			const results = await Promise.allSettled(order.map(async engine => ({
				engine,
				models: await this._adapters[engine].listModels(this.apiKeyFor(engine)),
			})));

			for (const res of results) {
				if (res.status === 'fulfilled') {
					for (const model of res.value.models) {
						if (!seen.has(model.id)) {
							seen.add(model.id);
							this._modelToEngine.set(model.id, res.value.engine);
							combined.push(model);
						}
					}
				} else {
					const message = res.reason instanceof Error ? res.reason.message : String(res.reason);
					this.logService.warn('[hermes-bridge] Failed to refresh models from an engine:', message);
				}
			}

			if (combined.length > 0) {
				this._models = combined;
				this._onDidModelsChange.fire(this.filteredModels());
			}
		}
		return this.filteredModels();
	}

	async configure(config: IHermesBridgeConfig): Promise<void> {
		let shouldRefresh = false;

		if (config.engine && config.engine !== this._engine) {
			this._engine = config.engine;
			this._models = [];
			shouldRefresh = true;
		}
		if (config.apiKey !== undefined && config.apiKey !== this._apiKey) {
			this._apiKey = config.apiKey || undefined;
			shouldRefresh = true;
		}
		if (config.freeOnly !== undefined && config.freeOnly !== this._freeOnly) {
			this._freeOnly = config.freeOnly;
			this._onDidModelsChange.fire(this.filteredModels());
		}
		if (config.preferredPort && config.preferredPort !== this._preferredPort) {
			this._preferredPort = config.preferredPort;
		}
		if (config.bindHost && config.bindHost !== this._bindHost) {
			if (config.bindHost !== '127.0.0.1' && config.bindHost !== 'localhost' && config.bindHost !== '::1') {
				this.logService.warn(`[hermes-bridge] WARNING: Binding local model bridge to non-loopback host "${config.bindHost}". Bearer authentication is enforced, but network exposure is discouraged.`);
			}
			this._bindHost = config.bindHost;
			this._startPromise = undefined;
		}

		await this.ensureStarted();
		if (shouldRefresh) {
			await this.listModels(true);
		}
	}

	async syncCustomProviders(providers: readonly IHermesCustomProviderConfig[]): Promise<void> {
		this._customAdapters.clear();
		for (const p of providers) {
			if (p.enabled) {
				this._customAdapters.set(p.id, new CustomProviderAdapter(p));
			}
		}
	}

	async testCustomProvider(config: IHermesCustomProviderConfig): Promise<IHermesCustomProviderTestResult> {
		return testCustomProviderConnection(config);
	}

	async discoverCustomProviderModels(config: IHermesCustomProviderConfig): Promise<readonly IHermesBridgeModel[]> {
		return discoverModelsForCustomProvider(config);
	}

	private filteredModels(): readonly IHermesBridgeModel[] {
		return this._freeOnly ? this._models.filter(m => m.isFree) : this._models;
	}

	async gatewayConnect(url: string, authToken?: string): Promise<void> {
		// The newest connect wins: this replaces (and fails) any connect still in progress
		this.resetGatewayConnection();
		const generation = this._gwConnectGeneration;
		const displayUrl = redactGatewayUrl(url);
		const connection = await this.resolveAuthenticatedGatewayUrl(url, authToken);
		if (generation !== this._gwConnectGeneration) {
			throw new Error(`Connecting to Hermes gateway at ${displayUrl} was replaced by a newer connection`);
		}

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			let ws: WebSocket;
			try {
				ws = new WebSocket(connection.wsUrl);
			} catch {
				reject(new Error(`Invalid Hermes gateway URL: ${displayUrl}`));
				return;
			}
			this._gwWs = ws;

			const fail = (error: Error) => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				if (this._gwAbortConnecting === fail) {
					this._gwAbortConnecting = undefined;
				}
				// The socket never opened: close it without reporting a closed connection
				ws.onopen = null;
				ws.onclose = null;
				ws.onerror = null;
				ws.onmessage = null;
				ws.close();
				if (this._gwWs === ws) {
					this._gwWs = undefined;
				}
				reject(error);
			};
			this._gwAbortConnecting = fail;

			const timer = setTimeout(() => fail(new Error(`Timed out connecting to Hermes gateway at ${displayUrl}`)), GATEWAY_CONNECT_TIMEOUT_MS);

			ws.onopen = () => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				if (this._gwAbortConnecting === fail) {
					this._gwAbortConnecting = undefined;
				}
				// HTTP requests go to this connection's host, with its credentials, only once it is open
				this._gwHttpBaseUrl = connection.httpBaseUrl;
				this._gwCookieHeader = connection.cookieHeader;
				this._gwBearerToken = connection.bearerToken;
				// Advertise server->client request support so Hermes Gateway sends approval/clarify prompts
				try {
					const capId = this._gwNextId++;
					ws.send(JSON.stringify({ jsonrpc: '2.0', id: capId, method: 'client.capabilities', params: { server_requests: true } }));
				} catch {
					// best effort
				}
				resolve();
			};
			ws.onerror = () => {
				fail(new Error(`Failed to connect to Hermes gateway at ${displayUrl}`));
			};
			ws.onclose = ev => {
				const reason = ev.reason || (ev.code !== 1000 ? `Connection closed (code ${ev.code})` : undefined);
				if (!settled) {
					fail(new Error(reason ?? `Connection closed while connecting to ${displayUrl}`));
					return;
				}
				if (this._gwWs === ws) {
					this._gwWs = undefined;
				}
				this.rejectAllGatewayRequests(new Error(reason ? `Hermes gateway disconnected: ${reason}` : 'Hermes gateway disconnected'));
				this._onDidGatewayClose.fire(reason);
			};
			ws.onmessage = ev => {
				for (const line of String(ev.data).split('\n')) {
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
					if (typeof msg.id === 'number' && this._gwPending.has(msg.id)) {
						const p = this._gwPending.get(msg.id)!;
						this._gwPending.delete(msg.id);
						if (msg.error && typeof msg.error === 'object') {
							p.reject(new Error(String((msg.error as Record<string, unknown>).message ?? 'Hermes RPC error')));
						} else {
							p.resolve(msg.result);
						}
						continue;
					}
					// Incoming server->client JSON-RPC request (e.g. approval, sudo, clarify)
					if ((typeof msg.id === 'string' || typeof msg.id === 'number') && typeof msg.method === 'string' && msg.method !== 'event') {
						const params = (msg.params && typeof msg.params === 'object') ? msg.params as Record<string, unknown> : {};
						const sessionId = String(msg.session_id ?? params.session_id ?? params.gateway_session_id ?? '');
						this._onDidGatewayServerRequest.fire({
							id: msg.id,
							method: msg.method,
							sessionId,
							params,
						});
						continue;
					}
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
								this._onDidGatewayRequestCancel.fire({
									id: cancelId,
									method: typeof payload.method === 'string' ? payload.method : undefined,
									reason: typeof payload.reason === 'string' ? payload.reason : undefined,
								});
							}
						}
						this._onDidGatewayEvent.fire({ type: eventType, sessionId, payload });
					}
				}
			};
		});
	}

	async gatewayDisconnect(): Promise<void> {
		this.resetGatewayConnection();
	}

	/**
	 * Closes the gateway connection and fails a connect that is still in progress. Synchronous, so
	 * that a connect that follows takes over before anything else runs.
	 */
	private resetGatewayConnection(): void {
		this._gwConnectGeneration++;
		const abortConnecting = this._gwAbortConnecting;
		this._gwAbortConnecting = undefined;
		abortConnecting?.(new Error('Connecting to Hermes gateway was replaced by a newer connection or cancelled'));
		this._gwHttpBaseUrl = undefined;
		this._gwCookieHeader = undefined;
		this._gwBearerToken = undefined;
		if (this._gwWs) {
			const ws = this._gwWs;
			this._gwWs = undefined;
			ws.onopen = null;
			ws.onclose = null;
			ws.onerror = null;
			ws.onmessage = null;
			ws.close(1000, 'Client disconnected');
		}
		this.rejectAllGatewayRequests(new Error('Hermes gateway disconnected'));
	}

	private rejectAllGatewayRequests(error: Error): void {
		for (const [, p] of this._gwPending) {
			p.reject(error);
		}
		this._gwPending.clear();
	}

	async gatewayRequest(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
		const ws = this._gwWs;
		if (!ws || ws.readyState !== WebSocket.OPEN) {
			throw new Error('Not connected to Hermes gateway');
		}
		const timeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : GATEWAY_REQUEST_TIMEOUT_MS;
		const id = this._gwNextId++;
		const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this._gwPending.delete(id)) {
					reject(new Error(`Hermes gateway did not answer '${method}' within ${Math.round(timeout / 1000)} seconds`));
				}
			}, timeout);
			this._gwPending.set(id, {
				resolve: value => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: error => {
					clearTimeout(timer);
					reject(error);
				},
			});
			try {
				ws.send(frame);
			} catch (err) {
				this._gwPending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	async gatewayRespondServerRequest(id: string | number, result?: unknown, error?: { code: number; message: string }): Promise<void> {
		if (!this._gwWs || this._gwWs.readyState !== WebSocket.OPEN) {
			throw new Error('Not connected to Hermes gateway');
		}
		const frame = error
			? JSON.stringify({ jsonrpc: '2.0', id, error })
			: JSON.stringify({ jsonrpc: '2.0', id, result: result ?? {} });
		this._gwWs.send(frame);
	}

	async resolveSafeWorkspacePath(workspaceRoot: string, targetPath: string): Promise<IHermesSafePathResult> {
		return resolveSafeWorkspacePathNode(workspaceRoot, targetPath);
	}

	async gatewayHttpRequest(method: string, reqPath: string, body?: unknown, timeoutMs?: number): Promise<IHermesHttpResponse> {
		if (!this._gwHttpBaseUrl) {
			return { status: 0, ok: false, data: undefined, error: 'Not connected to Hermes gateway' };
		}
		const normalizedPath = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
		const url = `${this._gwHttpBaseUrl}${normalizedPath}`;
		const headers: Record<string, string> = {};
		if (this._gwCookieHeader) {
			headers['Cookie'] = this._gwCookieHeader;
		}
		if (this._gwBearerToken) {
			headers['Authorization'] = `Bearer ${this._gwBearerToken}`;
		}
		if (body !== undefined) {
			headers['Content-Type'] = 'application/json';
		}

		const timeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : GATEWAY_HTTP_TIMEOUT_MS;
		try {
			// The timeout also covers reading the response body
			const resp = await fetch(url, {
				method: method.toUpperCase(),
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(timeout),
			});
			const text = await resp.text();
			let data: unknown = undefined;
			try {
				data = text ? JSON.parse(text) : undefined;
			} catch {
				data = text;
			}
			let error: string | undefined;
			if (!resp.ok) {
				if (data && typeof data === 'object') {
					const rec = data as Record<string, unknown>;
					error = String(rec.detail ?? rec.error ?? rec.message ?? `HTTP ${resp.status}`);
				} else {
					error = typeof data === 'string' && data ? data : `HTTP ${resp.status}`;
				}
			}
			return { status: resp.status, ok: resp.ok, data, error };
		} catch (err) {
			return {
				status: 0,
				ok: false,
				data: undefined,
				error: isTimeoutError(err)
					? `Hermes gateway did not answer ${method.toUpperCase()} ${normalizedPath} within ${Math.round(timeout / 1000)} seconds`
					: err instanceof Error ? err.message : String(err),
			};
		}
	}

	async deleteLocalSkill(name: string): Promise<IHermesSkillDeleteResult> {
		if (!this._gwHttpBaseUrl) {
			return { success: false, error: 'Not connected to Hermes gateway' };
		}
		try {
			const parsed = new URL(this._gwHttpBaseUrl);
			if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
				return { success: false, error: 'Remote Hermes server does not expose DELETE /api/skills.' };
			}
		} catch {
			return { success: false, error: 'Invalid Hermes gateway URL.' };
		}

		const hermesHome = path.join(os.homedir(), '.hermes', 'hermes-agent');
		const venvPython = process.platform === 'win32'
			? path.join(hermesHome, 'venv', 'Scripts', 'python.exe')
			: path.join(hermesHome, 'venv', 'bin', 'python');
		const pyCode = [
			'import json, sys',
			'from tools.skill_manager_tool import _delete_skill',
			'res = _delete_skill(sys.argv[1])',
			'print(json.dumps(res))',
		].join('\n');

		return new Promise<IHermesSkillDeleteResult>((resolve) => {
			execFile(venvPython, ['-c', pyCode, name], {
				cwd: hermesHome,
				timeout: 15000,
				windowsHide: true,
			}, (error, stdout, stderr) => {
				if (error && !stdout.trim()) {
					resolve({ success: false, error: stderr?.trim() || error.message });
					return;
				}
				try {
					const parsed = JSON.parse(stdout.trim()) as { success?: boolean; message?: string; error?: string };
					resolve({
						success: Boolean(parsed.success),
						message: parsed.message,
						error: parsed.error,
					});
				} catch {
					resolve({ success: false, error: stderr?.trim() || stdout.trim() || 'Failed to delete skill' });
				}
			});
		});
	}

	/**
	 * Resolves the URL and credentials of one connect attempt. It does not change the service's
	 * state, so that concurrent attempts cannot mix up each other's host and credentials.
	 */
	private async resolveAuthenticatedGatewayUrl(rawUrl: string, authToken?: string): Promise<IGatewayConnection> {
		let httpBaseUrl: string | undefined;
		try {
			const parsed = new URL(rawUrl);
			const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
			httpBaseUrl = `${proto}//${parsed.host}`;
		} catch {
			httpBaseUrl = undefined;
		}
		let cookieHeader: string | undefined;

		const trimmed = authToken?.trim();
		if (trimmed && trimmed.includes(':')) {
			const idx = trimmed.indexOf(':');
			const username = trimmed.slice(0, idx);
			const password = trimmed.slice(idx + 1);
			const login = await this.loginAndMintTicket(rawUrl, username, password);
			cookieHeader = login?.cookieHeader;
			if (login?.ticket) {
				return { wsUrl: this.appendQueryParam(rawUrl, 'ticket', login.ticket), httpBaseUrl, cookieHeader, bearerToken: undefined };
			}
		}
		const token = trimmed || await this.tryResolveLocalToken(rawUrl);
		return {
			wsUrl: token ? this.appendQueryParam(rawUrl, 'token', token) : rawUrl,
			httpBaseUrl,
			cookieHeader,
			bearerToken: token || undefined,
		};
	}

	private async loginAndMintTicket(rawUrl: string, username: string, password: string): Promise<{ readonly cookieHeader: string | undefined; readonly ticket: string | undefined } | undefined> {
		try {
			const parsed = new URL(rawUrl);
			const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
			const base = `${proto}//${parsed.host}`;

			const providersResp = await fetch(`${base}/api/auth/providers`, { signal: AbortSignal.timeout(GATEWAY_CONNECT_TIMEOUT_MS) }).catch(() => undefined);
			let providerId = 'basic';
			if (providersResp?.ok) {
				const pJson = await providersResp.json() as { providers?: Array<{ id?: string; supports_password?: boolean }> };
				const pwProv = pJson.providers?.find(p => p.supports_password);
				if (pwProv?.id) {
					providerId = pwProv.id;
				}
			}

			const loginResp = await fetch(`${base}/auth/password-login`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ provider: providerId, username, password }),
				signal: AbortSignal.timeout(GATEWAY_CONNECT_TIMEOUT_MS),
			});
			if (!loginResp.ok) {
				return undefined;
			}
			const setCookies = typeof loginResp.headers.getSetCookie === 'function'
				? loginResp.headers.getSetCookie()
				: (loginResp.headers.get('set-cookie') ? [loginResp.headers.get('set-cookie')!] : []);
			const cookieHeader = setCookies.map(c => c.split(';')[0]).join('; ') || undefined;

			const ticketResp = await fetch(`${base}/api/auth/ws-ticket`, {
				method: 'POST',
				headers: cookieHeader ? { Cookie: cookieHeader } : {},
				signal: AbortSignal.timeout(GATEWAY_CONNECT_TIMEOUT_MS),
			}).catch(() => undefined);
			if (!ticketResp?.ok) {
				return { cookieHeader, ticket: undefined };
			}
			const ticketJson = await ticketResp.json().catch(() => undefined) as { ticket?: string } | undefined;
			return { cookieHeader, ticket: ticketJson?.ticket };
		} catch {
			return undefined;
		}
	}

	private async tryResolveLocalToken(rawUrl: string): Promise<string | undefined> {
		try {
			const parsed = new URL(rawUrl);
			if (parsed.searchParams.has('token') || parsed.searchParams.has('ticket') || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')) {
				return undefined;
			}
			const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
			const resp = await fetch(`${proto}//${parsed.host}/`, { signal: AbortSignal.timeout(GATEWAY_CONNECT_TIMEOUT_MS) });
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

	async runCommand(cwd: string, command: string): Promise<IHermesCommandResult> {
		return new Promise<IHermesCommandResult>(resolve => {
			let child: ChildProcess;
			try {
				// A process group of its own (POSIX) lets a timeout stop everything the command started.
				// Nobody can type into the command, so stdin is closed and prompts see end of input.
				child = spawn(command, {
					cwd: cwd || undefined,
					shell: true,
					detached: process.platform !== 'win32',
					windowsHide: true,
					stdio: ['ignore', 'pipe', 'pipe'],
				});
			} catch (err) {
				resolve({ stdout: '', stderr: err instanceof Error ? err.message : String(err), exitCode: 1, timedOut: false });
				return;
			}
			this._runningCommands.add(child);

			const output = { stdout: [] as Buffer[], stderr: [] as Buffer[], bytes: 0 };
			let truncated = false;
			const collect = (target: Buffer[], chunk: Buffer) => {
				if (truncated) {
					return;
				}
				const room = COMMAND_MAX_BUFFER_BYTES - output.bytes;
				target.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
				output.bytes += Math.min(chunk.length, room);
				if (chunk.length > room) {
					truncated = true;
					killProcessTree(child, 'SIGTERM');
				}
			};
			child.stdout?.on('data', (chunk: Buffer) => collect(output.stdout, chunk));
			child.stderr?.on('data', (chunk: Buffer) => collect(output.stderr, chunk));

			let timedOut = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			const timeoutTimer = setTimeout(() => {
				timedOut = true;
				killProcessTree(child, 'SIGTERM');
				killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), 3_000);
			}, COMMAND_TIMEOUT_MS);

			let settled = false;
			const finish = (exitCode: number, errorMessage?: string) => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timeoutTimer);
				if (killTimer) {
					clearTimeout(killTimer);
				}
				this._runningCommands.delete(child);
				// Background jobs started by the command may keep the pipes open; stop reading them
				child.stdout?.destroy();
				child.stderr?.destroy();
				let stderrText = Buffer.concat(output.stderr).toString('utf8');
				const notes: string[] = [];
				if (truncated) {
					notes.push(`Output exceeded ${COMMAND_MAX_BUFFER_BYTES / (1024 * 1024)} MB; the command was stopped and its output cut off.`);
				}
				if (timedOut) {
					notes.push(`Command timed out after ${COMMAND_TIMEOUT_MS / 1000}s and was stopped.`);
				} else if (errorMessage && !stderrText) {
					notes.push(errorMessage);
				}
				if (notes.length > 0) {
					stderrText += `${stderrText ? '\n' : ''}${notes.join('\n')}`;
				}
				resolve({
					stdout: Buffer.concat(output.stdout).toString('utf8'),
					stderr: stderrText,
					exitCode: timedOut || truncated ? (exitCode || 1) : exitCode,
					timedOut,
				});
			};
			child.on('error', err => finish(1, err.message));
			child.on('close', (code, signal) => finish(code ?? (signal ? 1 : 0)));
			// When the shell has exited, give its last output a moment to arrive instead of waiting for background jobs
			child.on('exit', (code, signal) => {
				setTimeout(() => finish(code ?? (signal ? 1 : 0)), 300);
			});
		});
	}

	async createWorkspaceSnapshot(cwd: string): Promise<string> {
		this.pruneWorkspaceSnapshots();
		const resolvedCwd = path.resolve(cwd);
		const root = await fs.realpath(resolvedCwd).catch(() => resolvedCwd);
		const files = new Map<string, IWorkspaceSnapshotFile>();
		// Registered before the walk, so that a file the user saves meanwhile is refreshed after the walk
		// (the walk may already have read the old content)
		const id = generateUuid();
		const snapshot: IWorkspaceSnapshot = { cwd: resolvedCwd, root, files, createdAt: Date.now(), complete: false, queue: Promise.resolve(), pendingUserChanges: new Map() };
		this._workspaceSnapshots.set(id, snapshot);
		let budget = SNAPSHOT_MAX_TOTAL_BYTES;
		await enqueueSnapshotTask(snapshot, async () => {
			snapshot.complete = await walkWorkspaceFiles(root, async (relPath, fullPath, stat) => {
				let content: string | undefined;
				if (stat.size <= SNAPSHOT_MAX_FILE_BYTES && stat.size <= budget) {
					// Files are read in parallel, so the budget is reserved before reading
					budget -= stat.size;
					content = await readTextFile(fullPath);
					if (content === undefined) {
						budget += stat.size;
					}
				}
				files.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
			});
		});
		return id;
	}

	async diffWorkspaceSnapshot(snapshotId: string, restoreOriginals: boolean): Promise<readonly IHermesCapturedWorkspaceChange[]> {
		const snapshot = this._workspaceSnapshots.get(snapshotId);
		if (!snapshot) {
			return [];
		}
		return enqueueSnapshotTask(snapshot, () => this.diffSnapshot(snapshot, restoreOriginals));
	}

	private async diffSnapshot(snapshot: IWorkspaceSnapshot, restoreOriginals: boolean): Promise<IHermesCapturedWorkspaceChange[]> {
		const changes: IHermesCapturedWorkspaceChange[] = [];
		const seen = new Set<string>();

		await walkWorkspaceFiles(snapshot.root, async (relPath, fullPath, stat) => {
			seen.add(relPath);
			const before = snapshot.files.get(relPath);
			if (before && before.mtimeMs === stat.mtimeMs && before.size === stat.size) {
				return; // unchanged
			}
			if (!before && (!snapshot.complete || stat.mtimeMs < snapshot.createdAt - 2000)) {
				// The file may have existed before the snapshot but beyond the walk limits (a checkout or build
				// can also give it a new time). Reporting it as created would let Reject or Read-Only delete it.
				snapshot.files.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, content: stat.size <= SNAPSHOT_MAX_FILE_BYTES ? await readTextFile(fullPath) : undefined });
				return;
			}
			const content = stat.size <= SNAPSHOT_MAX_FILE_BYTES ? await readTextFile(fullPath) : undefined;
			if (isPendingUserChange(snapshot, relPath)) {
				return; // the user changed it: the refresh queued behind this diff takes it in
			}
			if (content === undefined) {
				// Binary or too large to review as text: the file stays as written and is no longer compared
				snapshot.files.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, content: undefined });
				return;
			}
			if (!before) {
				changes.push({ filePath: relPath, operation: 'create', originalContent: '', proposedContent: content });
				if (restoreOriginals) {
					await fs.rm(fullPath, { force: true }).catch(() => undefined);
					return;
				}
			} else if (before.content !== undefined && before.content !== content) {
				changes.push({ filePath: relPath, operation: 'edit', originalContent: before.content, proposedContent: content });
				if (restoreOriginals) {
					await fs.writeFile(fullPath, before.content, 'utf8').catch(() => undefined);
					const restored = await fs.stat(fullPath).catch(() => undefined);
					snapshot.files.set(relPath, { mtimeMs: restored?.mtimeMs ?? stat.mtimeMs, size: restored?.size ?? stat.size, content: before.content });
					return;
				}
			}
			snapshot.files.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
		});

		for (const [relPath, before] of snapshot.files) {
			if (seen.has(relPath)) {
				continue;
			}
			const stillMissing = await fs.lstat(path.join(snapshot.root, relPath)).then(() => false, () => true);
			if (!stillMissing) {
				continue; // not visited because of the walk limits
			}
			if (isPendingUserChange(snapshot, relPath)) {
				continue; // the user deleted or moved it
			}
			if (before.content === undefined) {
				snapshot.files.delete(relPath);
				continue;
			}
			changes.push({ filePath: relPath, operation: 'delete', originalContent: before.content, proposedContent: '' });
			if (restoreOriginals) {
				const safe = await resolveSafeWorkspacePathNode(snapshot.root, relPath).catch(() => undefined);
				if (safe) {
					await fs.mkdir(path.dirname(safe.resolvedPath), { recursive: true }).catch(() => undefined);
					await fs.writeFile(safe.resolvedPath, before.content, 'utf8').catch(() => undefined);
					const restored = await fs.stat(safe.resolvedPath).catch(() => undefined);
					if (restored) {
						snapshot.files.set(relPath, { mtimeMs: restored.mtimeMs, size: restored.size, content: before.content });
					}
				}
			} else {
				snapshot.files.delete(relPath);
			}
		}
		return changes;
	}

	async refreshWorkspaceSnapshots(cwd: string, relativePaths: readonly string[]): Promise<void> {
		if (this._workspaceSnapshots.size === 0 || relativePaths.length === 0) {
			return;
		}
		const resolvedCwd = path.resolve(cwd);
		const relPaths = [...new Set(relativePaths
			.map(rawPath => rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
			.filter(relPath => relPath.length > 0 && isInsideRoot(resolvedCwd, path.join(resolvedCwd, relPath))))];
		if (relPaths.length === 0) {
			return;
		}
		// Found and marked before any await: a diff that is running or asked for next skips these paths
		const snapshots = [...this._workspaceSnapshots.values()].filter(snapshot => snapshot.cwd === resolvedCwd || snapshot.root === resolvedCwd);
		const refreshes: Promise<void>[] = [];
		for (const snapshot of snapshots) {
			for (const relPath of relPaths) {
				snapshot.pendingUserChanges.set(relPath, (snapshot.pendingUserChanges.get(relPath) ?? 0) + 1);
			}
			refreshes.push(enqueueSnapshotTask(snapshot, () => this.refreshSnapshot(snapshot, relPaths)).finally(() => {
				for (const relPath of relPaths) {
					const count = (snapshot.pendingUserChanges.get(relPath) ?? 1) - 1;
					if (count > 0) {
						snapshot.pendingUserChanges.set(relPath, count);
					} else {
						snapshot.pendingUserChanges.delete(relPath);
					}
				}
			}));
		}
		await Promise.all(refreshes);
	}

	/** Takes the current state of the given files and folders into the snapshot. */
	private async refreshSnapshot(snapshot: IWorkspaceSnapshot, relPaths: readonly string[]): Promise<void> {
		const root = snapshot.root;
		for (const relPath of relPaths) {
			const fullPath = path.join(root, relPath);
			if (!isInsideRoot(root, fullPath)) {
				continue;
			}
			const stat = await fs.stat(fullPath).catch(() => undefined);
			if (stat?.isFile()) {
				const content = stat.size <= SNAPSHOT_MAX_FILE_BYTES ? await readTextFile(fullPath) : undefined;
				snapshot.files.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
				continue;
			}
			// A folder, or nothing any more: the snapshot holds its files, not the folder itself.
			// Drop them all, then take in the files the folder holds now (after a rename or copy).
			snapshot.files.delete(relPath);
			const prefix = relPath + '/';
			for (const key of [...snapshot.files.keys()]) {
				if (key.startsWith(prefix)) {
					snapshot.files.delete(key);
				}
			}
			if (stat?.isDirectory()) {
				await walkWorkspaceFiles(fullPath, async (subPath, subFullPath, subStat) => {
					const content = subStat.size <= SNAPSHOT_MAX_FILE_BYTES ? await readTextFile(subFullPath) : undefined;
					snapshot.files.set(prefix + subPath, { mtimeMs: subStat.mtimeMs, size: subStat.size, content });
				});
			}
		}
	}

	async disposeWorkspaceSnapshot(snapshotId: string): Promise<void> {
		this._workspaceSnapshots.delete(snapshotId);
	}

	private pruneWorkspaceSnapshots(): void {
		const now = Date.now();
		for (const [id, snapshot] of this._workspaceSnapshots) {
			if (now - snapshot.createdAt > SNAPSHOT_MAX_AGE_MS) {
				this._workspaceSnapshots.delete(id);
			}
		}
		while (this._workspaceSnapshots.size >= SNAPSHOT_MAX_COUNT) {
			const oldest = this._workspaceSnapshots.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this._workspaceSnapshots.delete(oldest);
		}
	}

	private appendQueryParam(rawUrl: string, key: string, value: string): string {
		try {
			const parsed = new URL(rawUrl);
			if (!parsed.searchParams.has(key)) {
				parsed.searchParams.set(key, value);
			}
			return parsed.toString();
		} catch {
			return rawUrl;
		}
	}
}

/**
 * Visits the regular files of a workspace (skipping dependency and build folders and symbolic links)
 * with bounded depth and file count. Paths passed to the visitor are relative and use `/` separators.
 * Returns whether every file was visited.
 */
async function walkWorkspaceFiles(root: string, visit: (relPath: string, fullPath: string, stat: { mtimeMs: number; size: number }) => Promise<void>): Promise<boolean> {
	let count = 0;
	let complete = true;
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > SNAPSHOT_MAX_DEPTH || count >= SNAPSHOT_MAX_FILES) {
			complete = false;
			return;
		}
		const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
		// The files of a folder are visited in parallel batches: a snapshot must be ready before the agent starts editing
		const files = entries.filter(entry => entry.isFile());
		if (count + files.length > SNAPSHOT_MAX_FILES) {
			complete = false;
		}
		for (let i = 0; i < files.length && count < SNAPSHOT_MAX_FILES; i += WALK_BATCH_SIZE) {
			const batch = files.slice(i, i + Math.min(WALK_BATCH_SIZE, SNAPSHOT_MAX_FILES - count));
			count += batch.length;
			await Promise.all(batch.map(async entry => {
				const fullPath = path.join(dir, entry.name);
				const stat = await fs.stat(fullPath).catch(() => undefined);
				if (stat) {
					await visit(path.relative(root, fullPath).replace(/\\/g, '/'), fullPath, stat);
				}
			}));
		}
		for (const entry of entries) {
			if (entry.isDirectory() && !SNAPSHOT_IGNORED_DIRS.has(entry.name)) {
				await walk(path.join(dir, entry.name), depth + 1);
			}
		}
	};
	await walk(root, 0);
	return complete;
}

/**
 * Stops a command and every process it started.
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) {
		return;
	}
	try {
		if (process.platform === 'win32') {
			execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
		} else {
			process.kill(-child.pid, signal);
		}
	} catch {
		// the process group has already exited
	}
}

/**
 * Reads a file as UTF-8 text, or returns `undefined` for binary or unreadable files.
 */
async function readTextFile(fullPath: string): Promise<string | undefined> {
	const buffer = await fs.readFile(fullPath).catch(() => undefined);
	if (!buffer || buffer.includes(0)) {
		return undefined;
	}
	return buffer.toString('utf8');
}

function isInsideRoot(canonicalRoot: string, canonicalCandidate: string): boolean {
	const rel = path.relative(canonicalRoot, canonicalCandidate);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves a user/agent-supplied path against a workspace root using `fs.realpath`
 * on the root and the target (or nearest existing ancestor for nonexistent paths)
 * to block `..` traversal, external absolute paths, and symlink escapes.
 * Note: `realpath` checks cannot eliminate TOCTOU races if an external process
 * swaps a symlink between validation and the subsequent filesystem operation.
 */
export async function resolveSafeWorkspacePathNode(workspaceRoot: string, rawTargetPath: string): Promise<IHermesSafePathResult> {
	const cleaned = (rawTargetPath || '.').trim() || '.';
	const canonicalRoot = await fs.realpath(path.resolve(workspaceRoot));
	const candidate = path.isAbsolute(cleaned)
		? path.resolve(cleaned)
		: path.resolve(canonicalRoot, cleaned);

	// Fast lexical guard before touching the filesystem
	if (!isInsideRoot(canonicalRoot, candidate)) {
		throw new Error(`Access denied: "${rawTargetPath}" is outside the opened workspace.`);
	}

	// Walk up until an existing ancestor is found, then canonicalize via realpath
	let probe = candidate;
	const missingSegments: string[] = [];
	while (true) {
		try {
			const realAncestor = await fs.realpath(probe);
			if (!isInsideRoot(canonicalRoot, realAncestor)) {
				throw new Error(`Access denied: "${rawTargetPath}" resolves via symlink outside the opened workspace.`);
			}
			const canonicalTarget = missingSegments.length > 0
				? path.join(realAncestor, ...missingSegments.reverse())
				: realAncestor;
			if (!isInsideRoot(canonicalRoot, canonicalTarget)) {
				throw new Error(`Access denied: "${rawTargetPath}" escapes the opened workspace.`);
			}
			const rel = path.relative(canonicalRoot, canonicalTarget).replace(/\\/g, '/') || '.';
			return { resolvedPath: canonicalTarget, relativePath: rel };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== 'ENOENT') {
				throw err;
			}
			const parent = path.dirname(probe);
			if (parent === probe) {
				throw new Error(`Access denied: no existing ancestor for "${rawTargetPath}".`);
			}
			missingSegments.push(path.basename(probe));
			probe = parent;
		}
	}
}

