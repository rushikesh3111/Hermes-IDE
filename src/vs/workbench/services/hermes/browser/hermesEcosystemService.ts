/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { HermesConnectionState, IHermesService } from '../common/hermesService.js';

export const IHermesEcosystemService = createDecorator<IHermesEcosystemService>('hermesEcosystemService');

export type HermesPluginStatus = 'enabled' | 'disabled' | 'inactive' | 'available';

export interface IHermesPluginItem {
	readonly name: string;
	readonly description: string;
	readonly category: string;
	readonly publisher: string;
	readonly version: string;
	readonly status: HermesPluginStatus;
	readonly installed: boolean;
	readonly canRemove: boolean;
	readonly canUpdateGit: boolean;
	readonly updateAvailable: boolean;
	readonly path?: string;
	readonly docsUrl?: string;
	readonly repo?: string;
	readonly capabilitySummary?: string;
	readonly providesTools: readonly string[];
	readonly providesHooks: readonly string[];
}

export type HermesSkillProvenance = 'agent' | 'bundled' | 'hub';

export interface IHermesSkillItem {
	readonly name: string;
	readonly description: string;
	readonly category: string;
	readonly provenance: HermesSkillProvenance;
	readonly enabled: boolean;
	readonly usage: number;
	readonly isCustom: boolean;
}

export interface IHermesSkillDetail {
	readonly name: string;
	readonly content: string;
	readonly path: string;
}

export interface IHermesConnectorEnvSpec {
	readonly name: string;
	readonly prompt: string;
	readonly required: boolean;
}

export interface IHermesConnectorItem {
	readonly name: string;
	readonly description: string;
	readonly source: string;
	readonly transport: string;
	readonly authType: string;
	readonly requiredEnv: readonly IHermesConnectorEnvSpec[];
	readonly command?: string;
	readonly url?: string;
	readonly needsInstall: boolean;
	readonly installed: boolean;
	readonly enabled: boolean;
	readonly keywords: readonly string[];
}

export interface IHermesConnectorAuthResult {
	readonly ok?: boolean;
	readonly auth_url?: string;
	readonly flow_id?: string;
	readonly status?: string;
	readonly message?: string;
}

interface IHubAgentPluginRow {
	name: string;
	version?: string;
	description?: string;
	source?: string;
	runtime_status?: 'disabled' | 'enabled' | 'inactive';
	path?: string;
	can_remove?: boolean;
	can_update_git?: boolean;
}

interface ICatalogEntry {
	name: string;
	description?: string;
	repo?: string;
	tier?: 'official' | 'community';
	maintainer?: string;
	docs_url?: string;
	capability_summary?: string;
	capabilities?: {
		provides_tools?: string[];
		provides_hooks?: string[];
	};
	installed?: boolean;
	update_available?: boolean;
	runtime_status?: 'disabled' | 'enabled' | 'inactive' | null;
}

interface IApiSkillRow {
	name: string;
	description?: string;
	category?: string;
	enabled?: boolean;
	usage?: number;
	provenance?: HermesSkillProvenance;
}

export interface IHermesEcosystemService {
	readonly _serviceBrand: undefined;

	readonly onDidChangePlugins: Event<void>;
	readonly onDidChangeSkills: Event<void>;
	readonly onDidChangeConnectors: Event<void>;
	readonly onDidRequestOpenSkill: Event<string>;

	readonly plugins: readonly IHermesPluginItem[];
	readonly pluginsLoading: boolean;
	readonly pluginsError: string | undefined;

	readonly skills: readonly IHermesSkillItem[];
	readonly skillsLoading: boolean;
	readonly skillsError: string | undefined;

	readonly connectors: readonly IHermesConnectorItem[];
	readonly connectorsLoading: boolean;
	readonly connectorsError: string | undefined;
	readonly portalConfigured: boolean;

	readonly isConnected: boolean;

	refreshPlugins(force?: boolean): Promise<void>;
	installPlugin(identifier: string, catalogName?: string): Promise<void>;
	enablePlugin(name: string): Promise<void>;
	disablePlugin(name: string): Promise<void>;
	updatePlugin(name: string): Promise<void>;
	uninstallPlugin(name: string): Promise<void>;

	refreshSkills(force?: boolean): Promise<void>;
	getSkillContent(name: string): Promise<IHermesSkillDetail>;
	toggleSkill(name: string, enabled: boolean): Promise<void>;
	createSkill(name: string, description: string, category: string, instructions: string): Promise<void>;
	updateSkill(name: string, content: string): Promise<void>;
	deleteSkill(name: string): Promise<void>;
	importSkill(rawMarkdown: string, fallbackName?: string, category?: string): Promise<string>;
	requestOpenSkill(name: string): void;

	refreshConnectors(force?: boolean): Promise<void>;
	installConnector(name: string, env?: Record<string, string>): Promise<void>;
	toggleConnector(name: string, enabled: boolean): Promise<void>;
	authenticateConnector(name: string): Promise<IHermesConnectorAuthResult>;
	testConnector(name: string): Promise<{ ok: boolean; tools_count?: number; error?: string; message?: string }>;
	removeConnector(name: string): Promise<void>;
}

export function buildSkillMarkdown(name: string, description: string, instructions: string): string {
	const safeName = name.trim();
	const safeDesc = description.trim().replace(/\r?\n+/g, ' ');
	const body = instructions.trim();
	return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${body}\n`;
}

export function parseSkillFrontmatter(raw: string): { name?: string; description?: string; body: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) {
		return { body: raw };
	}
	const fm = match[1];
	const body = match[2] ?? '';
	const nameMatch = fm.match(/^name:\s*(.+)$/m);
	const descMatch = fm.match(/^description:\s*(.+)$/m);
	const stripQuotes = (s: string | undefined) => s?.trim().replace(/^['"]|['"]$/g, '');
	return {
		name: stripQuotes(nameMatch?.[1]),
		description: stripQuotes(descMatch?.[1]),
		body: body.trim(),
	};
}

export function validateSkillInput(name: string, description: string, instructions: string): string | undefined {
	const trimmedName = name.trim();
	if (!trimmedName) {
		return 'Skill name is required.';
	}
	if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(trimmedName)) {
		return 'Skill name must be lowercase alphanumeric with hyphens or underscores (e.g. my-custom-skill).';
	}
	if (!description.trim()) {
		return 'Skill description is required.';
	}
	if (!instructions.trim()) {
		return 'Skill instructions cannot be empty.';
	}
	return undefined;
}

export class HermesEcosystemService extends Disposable implements IHermesEcosystemService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangePlugins = this._register(new Emitter<void>());
	readonly onDidChangePlugins: Event<void> = this._onDidChangePlugins.event;

	private readonly _onDidChangeSkills = this._register(new Emitter<void>());
	readonly onDidChangeSkills: Event<void> = this._onDidChangeSkills.event;

	private readonly _onDidChangeConnectors = this._register(new Emitter<void>());
	readonly onDidChangeConnectors: Event<void> = this._onDidChangeConnectors.event;

	private readonly _onDidRequestOpenSkill = this._register(new Emitter<string>());
	readonly onDidRequestOpenSkill: Event<string> = this._onDidRequestOpenSkill.event;

	private _plugins: IHermesPluginItem[] = [];
	private _pluginsLoading = false;
	private _pluginsError: string | undefined;
	private _pluginsInFlight: Promise<void> | undefined;
	private _pluginsFetchedAt = 0;

	private _skills: IHermesSkillItem[] = [];
	private _skillsLoading = false;
	private _skillsError: string | undefined;
	private _skillsInFlight: Promise<void> | undefined;
	private _skillsFetchedAt = 0;
	private readonly _skillContentCache = new Map<string, IHermesSkillDetail>();

	private _connectors: IHermesConnectorItem[] = [];
	private _connectorsLoading = false;
	private _connectorsError: string | undefined;
	private _connectorsInFlight: Promise<void> | undefined;
	private _connectorsFetchedAt = 0;
	private _portalConfigured = false;
	private static readonly CACHE_TTL_MS = 30_000;

	get plugins(): readonly IHermesPluginItem[] { return this._plugins; }
	get pluginsLoading(): boolean { return this._pluginsLoading; }
	get pluginsError(): string | undefined { return this._pluginsError; }

	get skills(): readonly IHermesSkillItem[] { return this._skills; }
	get skillsLoading(): boolean { return this._skillsLoading; }
	get skillsError(): string | undefined { return this._skillsError; }

	get connectors(): readonly IHermesConnectorItem[] { return this._connectors; }
	get connectorsLoading(): boolean { return this._connectorsLoading; }
	get connectorsError(): string | undefined { return this._connectorsError; }
	get portalConfigured(): boolean { return this._portalConfigured; }

	get isConnected(): boolean {
		return this.hermesService.connectionState === HermesConnectionState.Connected;
	}

	constructor(
		@IHermesService private readonly hermesService: IHermesService,
		@ILogService private readonly logService: ILogService,
	) {
		super();

		this._register(this.hermesService.onDidChangeConnectionState(state => {
			if (state === HermesConnectionState.Connected) {
				this.refreshPlugins(true).catch(() => undefined);
				this.refreshSkills(true).catch(() => undefined);
				this.refreshConnectors(true).catch(() => undefined);
			} else if (state === HermesConnectionState.Disconnected || state === HermesConnectionState.Error) {
				this._plugins = [];
				this._pluginsError = undefined;
				this._pluginsLoading = false;
				this._pluginsFetchedAt = 0;
				this._skills = [];
				this._skillsError = undefined;
				this._skillsLoading = false;
				this._skillsFetchedAt = 0;
				this._skillContentCache.clear();
				this._connectors = [];
				this._connectorsError = undefined;
				this._connectorsLoading = false;
				this._connectorsFetchedAt = 0;
				this._portalConfigured = false;
				this._onDidChangePlugins.fire();
				this._onDidChangeSkills.fire();
				this._onDidChangeConnectors.fire();
			}
		}));

		this._register(this.hermesService.onDidReceiveEvent(ev => {
			if (ev.type === 'tool.complete') {
				const toolName = String(ev.payload.name ?? ev.payload.tool_name ?? '');
				if (toolName === 'skill_manage') {
					const rawRes = ev.payload.result;
					let ok = true;
					if (rawRes && typeof rawRes === 'object' && 'success' in rawRes) {
						ok = Boolean((rawRes as { success?: unknown }).success);
					}
					if (ok) {
						this.refreshSkills(true).catch(() => undefined);
					}
				}
			}
		}));

		if (this.isConnected) {
			this.refreshPlugins(true).catch(() => undefined);
			this.refreshSkills(true).catch(() => undefined);
			this.refreshConnectors(true).catch(() => undefined);
		}
	}

	async refreshPlugins(force = false): Promise<void> {
		if (!this.isConnected) {
			this._plugins = [];
			this._pluginsError = undefined;
			this._onDidChangePlugins.fire();
			return;
		}
		if (this._pluginsInFlight) {
			return this._pluginsInFlight;
		}
		if (!force && this._plugins.length > 0 && (Date.now() - this._pluginsFetchedAt) < HermesEcosystemService.CACHE_TTL_MS) {
			return;
		}

		this._pluginsLoading = true;
		this._pluginsError = undefined;
		this._onDidChangePlugins.fire();

		this._pluginsInFlight = (async () => {
			try {
				const [hubResp, catalogResp] = await Promise.all([
					this.hermesService.gatewayHttpRequest<{ plugins?: IHubAgentPluginRow[] }>('GET', '/api/dashboard/plugins/hub'),
					this.hermesService.gatewayHttpRequest<{ entries?: ICatalogEntry[] }>('GET', '/api/dashboard/plugins/catalog').catch(() => ({ entries: [] as ICatalogEntry[] })),
				]);

				const catalogMap = new Map<string, ICatalogEntry>();
				for (const entry of catalogResp?.entries ?? []) {
					catalogMap.set(entry.name, entry);
				}

				const merged: IHermesPluginItem[] = [];
				const seen = new Set<string>();

				for (const row of hubResp?.plugins ?? []) {
					seen.add(row.name);
					const cat = catalogMap.get(row.name);
					merged.push({
						name: row.name,
						description: row.description || cat?.description || '',
						category: cat?.tier === 'official' ? 'Official' : (row.source || 'Installed'),
						publisher: cat?.maintainer || row.source || 'Hermes',
						version: row.version || '0.0.0',
						status: row.runtime_status ?? 'inactive',
						installed: true,
						canRemove: Boolean(row.can_remove),
						canUpdateGit: Boolean(row.can_update_git),
						updateAvailable: Boolean(cat?.update_available),
						path: row.path,
						docsUrl: cat?.docs_url,
						repo: cat?.repo,
						capabilitySummary: cat?.capability_summary,
						providesTools: cat?.capabilities?.provides_tools ?? [],
						providesHooks: cat?.capabilities?.provides_hooks ?? [],
					});
				}

				for (const entry of catalogResp?.entries ?? []) {
					if (seen.has(entry.name) || entry.installed) {
						continue;
					}
					merged.push({
						name: entry.name,
						description: entry.description || '',
						category: entry.tier === 'official' ? 'Official' : 'Community',
						publisher: entry.maintainer || 'Catalog',
						version: 'catalog',
						status: 'available',
						installed: false,
						canRemove: false,
						canUpdateGit: false,
						updateAvailable: false,
						docsUrl: entry.docs_url,
						repo: entry.repo,
						capabilitySummary: entry.capability_summary,
						providesTools: entry.capabilities?.provides_tools ?? [],
						providesHooks: entry.capabilities?.provides_hooks ?? [],
					});
				}

				this._plugins = merged;
				this._pluginsFetchedAt = Date.now();
			} catch (err) {
				this._pluginsError = err instanceof Error ? err.message : String(err);
				this.logService.warn('[hermes-ecosystem] Failed to fetch plugins:', this._pluginsError);
			} finally {
				this._pluginsLoading = false;
				this._pluginsInFlight = undefined;
				this._onDidChangePlugins.fire();
			}
		})();

		return this._pluginsInFlight;
	}

	async installPlugin(identifier: string, catalogName?: string): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<{ ok: boolean; error?: string }>(
			'POST',
			'/api/dashboard/agent-plugins/install',
			{ identifier, enable: true, ...(catalogName ? { catalog_name: catalogName } : {}) }
		);
		if (!res.ok) {
			throw new Error(res.error || `Failed to install plugin '${identifier}'`);
		}
		await this.refreshPlugins(true);
	}

	async enablePlugin(name: string): Promise<void> {
		await this.hermesService.gatewayHttpRequest('POST', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}/enable`);
		await this.refreshPlugins(true);
	}

	async disablePlugin(name: string): Promise<void> {
		await this.hermesService.gatewayHttpRequest('POST', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}/disable`);
		await this.refreshPlugins(true);
	}

	async updatePlugin(name: string): Promise<void> {
		await this.hermesService.gatewayHttpRequest('POST', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}/update`);
		await this.refreshPlugins(true);
	}

	async uninstallPlugin(name: string): Promise<void> {
		await this.hermesService.gatewayHttpRequest('DELETE', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}`);
		await this.refreshPlugins(true);
	}

	async refreshSkills(force = false): Promise<void> {
		if (!this.isConnected) {
			this._skills = [];
			this._skillsError = undefined;
			this._onDidChangeSkills.fire();
			return;
		}
		if (this._skillsInFlight) {
			return this._skillsInFlight;
		}
		if (!force && this._skills.length > 0 && (Date.now() - this._skillsFetchedAt) < HermesEcosystemService.CACHE_TTL_MS) {
			return;
		}
		if (force) {
			this._skillContentCache.clear();
		}

		this._skillsLoading = true;
		this._skillsError = undefined;
		this._onDidChangeSkills.fire();

		this._skillsInFlight = (async () => {
			try {
				const rows = await this.hermesService.gatewayHttpRequest<IApiSkillRow[]>('GET', '/api/skills');
				this._skills = (rows ?? []).map(r => {
					const prov: HermesSkillProvenance = r.provenance ?? 'agent';
					return {
						name: r.name,
						description: r.description ?? '',
						category: r.category ?? 'general',
						provenance: prov,
						enabled: r.enabled !== false,
						usage: r.usage ?? 0,
						isCustom: prov === 'agent',
					};
				});
				this._skillsFetchedAt = Date.now();
			} catch (err) {
				this._skillsError = err instanceof Error ? err.message : String(err);
				this.logService.warn('[hermes-ecosystem] Failed to fetch skills:', this._skillsError);
			} finally {
				this._skillsLoading = false;
				this._skillsInFlight = undefined;
				this._onDidChangeSkills.fire();
			}
		})();

		return this._skillsInFlight;
	}

	async getSkillContent(name: string): Promise<IHermesSkillDetail> {
		const cached = this._skillContentCache.get(name);
		if (cached) {
			return cached;
		}
		const detail = await this.hermesService.gatewayHttpRequest<IHermesSkillDetail>(
			'GET',
			`/api/skills/content?name=${encodeURIComponent(name)}`
		);
		this._skillContentCache.set(name, detail);
		return detail;
	}

	async toggleSkill(name: string, enabled: boolean): Promise<void> {
		await this.hermesService.gatewayHttpRequest('PUT', '/api/skills/toggle', { name, enabled });
		await this.refreshSkills(true);
	}

	async createSkill(name: string, description: string, category: string, instructions: string): Promise<void> {
		const trimmedName = name.trim();
		const err = validateSkillInput(trimmedName, description, instructions);
		if (err) {
			throw new Error(err);
		}
		if (this._skills.some(s => s.name === trimmedName)) {
			throw new Error(`A skill named '${trimmedName}' already exists. Choose a different name or edit the existing skill.`);
		}
		const content = buildSkillMarkdown(trimmedName, description, instructions);
		await this.hermesService.gatewayHttpRequest('POST', '/api/skills', {
			name: trimmedName,
			content,
			category: category.trim() || undefined,
		});
		await this.refreshSkills(true);
	}

	async updateSkill(name: string, content: string): Promise<void> {
		await this.hermesService.gatewayHttpRequest('PUT', '/api/skills/content', { name, content });
		await this.refreshSkills(true);
	}

	async deleteSkill(name: string): Promise<void> {
		try {
			await this.hermesService.gatewayHttpRequest('DELETE', `/api/skills?name=${encodeURIComponent(name)}`);
		} catch (err) {
			const status = (err as { status?: number })?.status;
			if (status === 404 || status === 405) {
				const localRes = await this.hermesService.deleteLocalSkill(name);
				if (!localRes.success) {
					throw new Error(localRes.error || `Failed to delete skill '${name}'`);
				}
			} else {
				throw err;
			}
		}
		await this.refreshSkills(true);
	}

	async importSkill(rawMarkdown: string, fallbackName?: string, category?: string): Promise<string> {
		const parsed = parseSkillFrontmatter(rawMarkdown);
		const name = (parsed.name || fallbackName || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
		const description = (parsed.description || `Imported skill ${name}`).trim();
		const body = parsed.body || rawMarkdown.trim();
		await this.createSkill(name, description, category || 'custom', body);
		return name;
	}

	requestOpenSkill(name: string): void {
		this._onDidRequestOpenSkill.fire(name);
	}

	async refreshConnectors(force = false): Promise<void> {
		if (!this.isConnected) {
			this._connectors = [];
			this._connectorsError = undefined;
			this._portalConfigured = false;
			this._onDidChangeConnectors.fire();
			return;
		}
		if (this._connectorsInFlight) {
			return this._connectorsInFlight;
		}
		if (!force && this._connectors.length > 0 && (Date.now() - this._connectorsFetchedAt) < HermesEcosystemService.CACHE_TTL_MS) {
			return;
		}

		this._connectorsLoading = true;
		this._connectorsError = undefined;
		this._onDidChangeConnectors.fire();

		this._connectorsInFlight = (async () => {
			try {
				const [catResp, srvResp, portalResp] = await Promise.all([
					this.hermesService.gatewayHttpRequest<{
						entries?: Array<{
							name: string;
							description?: string;
							source?: string;
							transport?: string;
							auth_type?: string;
							required_env?: Array<{ name: string; prompt?: string; required?: boolean }>;
							command?: string;
							url?: string;
							needs_install?: boolean;
							installed?: boolean;
							enabled?: boolean;
							suggest?: { keywords?: string[] } | null;
						}>;
					}>('GET', '/api/mcp/catalog'),
					this.hermesService.gatewayHttpRequest<{
						servers?: Array<{ name: string; transport?: string; enabled?: boolean; url?: string; command?: string }>;
					}>('GET', '/api/mcp/servers').catch(() => ({ servers: [] })),
					this.hermesService.gatewayHttpRequest<{ authenticated?: boolean; configured?: boolean }>('GET', '/api/portal').catch(() => undefined),
				]);

				this._portalConfigured = Boolean(portalResp?.authenticated || portalResp?.configured);

				const merged: IHermesConnectorItem[] = [];
				const seen = new Set<string>();
				const serverMap = new Map<string, { transport?: string; enabled?: boolean; url?: string; command?: string }>();
				for (const s of srvResp?.servers ?? []) {
					serverMap.set(s.name, s);
				}

				for (const entry of catResp?.entries ?? []) {
					seen.add(entry.name);
					const srv = serverMap.get(entry.name);
					merged.push({
						name: entry.name,
						description: entry.description || '',
						source: entry.source || 'catalog',
						transport: entry.transport || srv?.transport || 'stdio',
						authType: entry.auth_type || 'none',
						requiredEnv: (entry.required_env ?? []).map(e => ({
							name: e.name,
							prompt: e.prompt || e.name,
							required: e.required !== false,
						})),
						command: entry.command || srv?.command,
						url: entry.url || srv?.url,
						needsInstall: Boolean(entry.needs_install),
						installed: Boolean(entry.installed || srv),
						enabled: srv ? srv.enabled !== false : Boolean(entry.enabled),
						keywords: entry.suggest?.keywords ?? [],
					});
				}

				for (const s of srvResp?.servers ?? []) {
					if (seen.has(s.name)) {
						continue;
					}
					merged.push({
						name: s.name,
						description: 'Custom configured MCP connector',
						source: 'custom',
						transport: s.transport || 'stdio',
						authType: 'none',
						requiredEnv: [],
						command: s.command,
						url: s.url,
						needsInstall: false,
						installed: true,
						enabled: s.enabled !== false,
						keywords: [],
					});
				}

				this._connectors = merged;
				this._connectorsFetchedAt = Date.now();
			} catch (err) {
				this._connectorsError = err instanceof Error ? err.message : String(err);
				this.logService.warn('[hermes-ecosystem] Failed to fetch connectors:', this._connectorsError);
			} finally {
				this._connectorsLoading = false;
				this._connectorsInFlight = undefined;
				this._onDidChangeConnectors.fire();
			}
		})();

		return this._connectorsInFlight;
	}

	async installConnector(name: string, env: Record<string, string> = {}): Promise<void> {
		await this.hermesService.gatewayHttpRequest('POST', '/api/mcp/catalog/install', { name, env });
		await this.refreshConnectors(true);
	}

	async toggleConnector(name: string, enabled: boolean): Promise<void> {
		await this.hermesService.gatewayHttpRequest('PUT', `/api/mcp/servers/${encodeURIComponent(name)}/enabled`, { enabled });
		await this.refreshConnectors(true);
	}

	async authenticateConnector(name: string): Promise<IHermesConnectorAuthResult> {
		const res = await this.hermesService.gatewayHttpRequest<IHermesConnectorAuthResult>(
			'POST',
			`/api/mcp/servers/${encodeURIComponent(name)}/auth`
		);
		await this.refreshConnectors(true);
		return res;
	}

	async testConnector(name: string): Promise<{ ok: boolean; tools_count?: number; error?: string; message?: string }> {
		return this.hermesService.gatewayHttpRequest('POST', `/api/mcp/servers/${encodeURIComponent(name)}/test`);
	}

	async removeConnector(name: string): Promise<void> {
		await this.hermesService.gatewayHttpRequest('DELETE', `/api/mcp/servers/${encodeURIComponent(name)}`);
		await this.refreshConnectors(true);
	}
}

registerSingleton(IHermesEcosystemService, HermesEcosystemService, InstantiationType.Delayed);

