/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { exec, execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { generateUuid } from '../../../base/common/uuid.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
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
const SNAPSHOT_MAX_FILES = 3000;
const SNAPSHOT_MAX_DEPTH = 10;
const SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_MAX_TOTAL_BYTES = 96 * 1024 * 1024;
const SNAPSHOT_MAX_COUNT = 12;
const SNAPSHOT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

interface IWorkspaceSnapshotFile {
	readonly mtimeMs: number;
	readonly size: number;
	/** Text content, or `undefined` for binary files and files over the size budget. */
	readonly content: string | undefined;
}

interface IWorkspaceSnapshot {
	readonly root: string;
	readonly files: Map<string, IWorkspaceSnapshotFile>;
	readonly createdAt: number;
}

export class HermesBridgeMainService extends Disposable implements IHermesBridgeService {
	readonly _serviceBrand: undefined;

	private readonly _adapters: Record<HermesModelEngine, IBridgeAdapter> = {
		primary: new KiloAdapter(),
		secondary: new OpenCodeAdapter(),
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
	private _gwHttpBaseUrl: string | undefined;
	private _gwCookieHeader: string | undefined;
	private _gwBearerToken: string | undefined;
	private _localHermesGatewayTokens: string[] = [];
	private readonly _workspaceSnapshots = new Map<string, IWorkspaceSnapshot>();

	private readonly _server: HermesBridgeServer;

	constructor(
		@ILogService private readonly logService: ILogService,
	) {
		super();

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
			() => this._apiKey,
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
				models: await this._adapters[engine].listModels(this._apiKey),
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
		await this.gatewayDisconnect();
		const targetUrl = await this.resolveAuthenticatedGatewayUrl(url, authToken);

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const ws = new WebSocket(targetUrl);
			this._gwWs = ws;

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					ws.close();
					reject(new Error(`Timed out connecting to Hermes gateway at ${url}`));
				}
			}, 10000);

			ws.onopen = () => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					// Advertise server->client request support so Hermes Gateway sends approval/clarify prompts
					try {
						const capId = this._gwNextId++;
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
					clearTimeout(timer);
					reject(new Error(`Failed to connect to Hermes gateway at ${url}`));
				}
			};
			ws.onclose = ev => {
				clearTimeout(timer);
				const reason = ev.reason || (ev.code !== 1000 ? `Connection closed (code ${ev.code})` : undefined);
				if (!settled) {
					settled = true;
					reject(new Error(reason ?? `Connection closed while connecting to ${url}`));
				}
				for (const [, p] of this._gwPending) {
					p.reject(new Error(reason ?? 'Disconnected from Hermes gateway'));
				}
				this._gwPending.clear();
				if (this._gwWs === ws) {
					this._gwWs = undefined;
				}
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
		this._gwHttpBaseUrl = undefined;
		this._gwCookieHeader = undefined;
		this._gwBearerToken = undefined;
		if (this._gwWs) {
			const ws = this._gwWs;
			this._gwWs = undefined;
			ws.onclose = null;
			ws.onerror = null;
			ws.onmessage = null;
			ws.close(1000, 'Client disconnected');
		}
		for (const [, p] of this._gwPending) {
			p.reject(new Error('Disconnected from Hermes gateway'));
		}
		this._gwPending.clear();
	}

	async gatewayRequest(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
		if (!this._gwWs || this._gwWs.readyState !== WebSocket.OPEN) {
			throw new Error('Not connected to Hermes gateway');
		}
		const id = this._gwNextId++;
		const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params });
		return new Promise((resolve, reject) => {
			this._gwPending.set(id, { resolve, reject });
			this._gwWs!.send(frame);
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

	async gatewayHttpRequest(method: string, reqPath: string, body?: unknown): Promise<IHermesHttpResponse> {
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

		try {
			const resp = await fetch(url, {
				method: method.toUpperCase(),
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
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
				error: err instanceof Error ? err.message : String(err),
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

	private async resolveAuthenticatedGatewayUrl(rawUrl: string, authToken?: string): Promise<string> {
		try {
			const parsed = new URL(rawUrl);
			const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
			this._gwHttpBaseUrl = `${proto}//${parsed.host}`;
		} catch {
			this._gwHttpBaseUrl = undefined;
		}
		this._gwCookieHeader = undefined;
		this._gwBearerToken = undefined;

		const trimmed = authToken?.trim();
		if (trimmed && trimmed.includes(':')) {
			const idx = trimmed.indexOf(':');
			const username = trimmed.slice(0, idx);
			const password = trimmed.slice(idx + 1);
			const ticket = await this.loginAndMintTicket(rawUrl, username, password);
			if (ticket) {
				return this.appendQueryParam(rawUrl, 'ticket', ticket);
			}
		}
		const token = trimmed || await this.tryResolveLocalToken(rawUrl);
		if (token) {
			this._gwBearerToken = token;
		}
		return token ? this.appendQueryParam(rawUrl, 'token', token) : rawUrl;
	}

	private async loginAndMintTicket(rawUrl: string, username: string, password: string): Promise<string | undefined> {
		try {
			const parsed = new URL(rawUrl);
			const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
			const base = `${proto}//${parsed.host}`;

			const providersResp = await fetch(`${base}/api/auth/providers`).catch(() => undefined);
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
			});
			if (!loginResp.ok) {
				return undefined;
			}
			const setCookies = typeof loginResp.headers.getSetCookie === 'function'
				? loginResp.headers.getSetCookie()
				: (loginResp.headers.get('set-cookie') ? [loginResp.headers.get('set-cookie')!] : []);
			const cookieHeader = setCookies.map(c => c.split(';')[0]).join('; ');
			if (cookieHeader) {
				this._gwCookieHeader = cookieHeader;
			}

			const ticketResp = await fetch(`${base}/api/auth/ws-ticket`, {
				method: 'POST',
				headers: cookieHeader ? { Cookie: cookieHeader } : {},
			});
			if (!ticketResp.ok) {
				return undefined;
			}
			const ticketJson = await ticketResp.json() as { ticket?: string };
			return ticketJson.ticket;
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
			const resp = await fetch(`${proto}//${parsed.host}/`);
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
		return new Promise<IHermesCommandResult>((resolve) => {
			exec(command, {
				cwd: cwd || undefined,
				timeout: COMMAND_TIMEOUT_MS,
				maxBuffer: COMMAND_MAX_BUFFER_BYTES,
				windowsHide: true,
			}, (error, stdout, stderr) => {
				const errorInfo = error as (Error & { code?: unknown; killed?: boolean; signal?: string }) | null;
				const timedOut = !!errorInfo?.killed && errorInfo.signal === 'SIGTERM';
				const exitCode = typeof errorInfo?.code === 'number' ? errorInfo.code : (errorInfo ? 1 : 0);
				let stderrText = String(stderr ?? '');
				if (timedOut) {
					stderrText += `${stderrText ? '\n' : ''}Command timed out after ${COMMAND_TIMEOUT_MS / 1000}s and was stopped.`;
				} else if (errorInfo && !stderrText) {
					stderrText = errorInfo.message;
				}
				resolve({
					stdout: String(stdout ?? ''),
					stderr: stderrText,
					exitCode,
					timedOut,
				});
			});
		});
	}

	async createWorkspaceSnapshot(cwd: string): Promise<string> {
		this.pruneWorkspaceSnapshots();
		const root = await fs.realpath(path.resolve(cwd)).catch(() => path.resolve(cwd));
		const files = new Map<string, IWorkspaceSnapshotFile>();
		let budget = SNAPSHOT_MAX_TOTAL_BYTES;
		await walkWorkspaceFiles(root, async (relPath, fullPath, stat) => {
			let content: string | undefined;
			if (stat.size <= SNAPSHOT_MAX_FILE_BYTES && stat.size <= budget) {
				content = await readTextFile(fullPath);
				if (content !== undefined) {
					budget -= stat.size;
				}
			}
			files.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
		});
		const id = generateUuid();
		this._workspaceSnapshots.set(id, { root, files, createdAt: Date.now() });
		return id;
	}

	async diffWorkspaceSnapshot(snapshotId: string, restoreOriginals: boolean): Promise<readonly IHermesCapturedWorkspaceChange[]> {
		const snapshot = this._workspaceSnapshots.get(snapshotId);
		if (!snapshot) {
			return [];
		}
		const changes: IHermesCapturedWorkspaceChange[] = [];
		const seen = new Set<string>();

		await walkWorkspaceFiles(snapshot.root, async (relPath, fullPath, stat) => {
			seen.add(relPath);
			const before = snapshot.files.get(relPath);
			if (before && before.mtimeMs === stat.mtimeMs && before.size === stat.size) {
				return; // unchanged
			}
			if (!before && stat.mtimeMs < snapshot.createdAt - 2000) {
				return; // existed before the snapshot but was beyond the walk limits; never report it as created
			}
			const content = stat.size <= SNAPSHOT_MAX_FILE_BYTES ? await readTextFile(fullPath) : undefined;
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
		const root = await fs.realpath(path.resolve(cwd)).catch(() => path.resolve(cwd));
		for (const snapshot of this._workspaceSnapshots.values()) {
			if (snapshot.root !== root) {
				continue;
			}
			for (const rawPath of relativePaths) {
				const relPath = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
				const fullPath = path.join(root, relPath);
				if (!isInsideRoot(root, fullPath)) {
					continue;
				}
				const stat = await fs.stat(fullPath).catch(() => undefined);
				if (!stat?.isFile()) {
					snapshot.files.delete(relPath);
					continue;
				}
				const content = stat.size <= SNAPSHOT_MAX_FILE_BYTES ? await readTextFile(fullPath) : undefined;
				snapshot.files.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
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
 */
async function walkWorkspaceFiles(root: string, visit: (relPath: string, fullPath: string, stat: { mtimeMs: number; size: number }) => Promise<void>): Promise<void> {
	let count = 0;
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > SNAPSHOT_MAX_DEPTH || count >= SNAPSHOT_MAX_FILES) {
			return;
		}
		const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (count >= SNAPSHOT_MAX_FILES) {
				return;
			}
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SNAPSHOT_IGNORED_DIRS.has(entry.name)) {
					await walk(fullPath, depth + 1);
				}
			} else if (entry.isFile()) {
				const stat = await fs.stat(fullPath).catch(() => undefined);
				if (stat) {
					count++;
					await visit(path.relative(root, fullPath).replace(/\\/g, '/'), fullPath, stat);
				}
			}
		}
	};
	await walk(root, 0);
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

