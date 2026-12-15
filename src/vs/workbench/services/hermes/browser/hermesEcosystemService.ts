/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { parse as parseYaml, YamlMapNode, YamlNode } from '../../../../base/common/yaml.js';
import { localize } from '../../../../nls.js';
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
	/** `sourceMarkdown`: an imported SKILL.md whose other frontmatter fields are kept. */
	createSkill(name: string, description: string, category: string, instructions: string, sourceMarkdown?: string): Promise<void>;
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

const SKILL_FRONTMATTER_PATTERN = /^---\r?\n(?<frontmatter>[\s\S]*?)\r?\n---\r?\n?(?<body>[\s\S]*)$/;

function collapseWhitespace(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

/**
 * Formats a string as a YAML scalar: plain when that is unambiguous, otherwise as an escaped
 * double-quoted string (JSON string escapes are valid YAML escapes).
 */
function formatYamlString(value: string): string {
	if (/^[A-Za-z_][\w .,;()/'+-]*$/.test(value) && value === value.trim() && !/^(?:true|false|yes|no|on|off|y|n|null)$/i.test(value)) {
		return value;
	}
	// Also escape characters that YAML treats as line breaks or does not accept unescaped
	return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * Replaces the given top-level keys of a frontmatter block and keeps every other line as is.
 * A key whose value is unchanged keeps its original formatting; a missing key is added at the top.
 */
function replaceFrontmatterValues(frontmatter: string, header: YamlMapNode, values: ReadonlyArray<{ readonly key: string; readonly value: string }>): string {
	const edits: { start: number; end: number; text: string }[] = [];
	const added: string[] = [];
	for (const { key, value } of values) {
		const text = `${key}: ${formatYamlString(value)}`;
		const property = header.properties.find(p => p.key.value === key);
		if (!property) {
			added.push(text);
			continue;
		}
		if (property.value.type === 'scalar' && collapseWhitespace(property.value.value) === value) {
			continue;
		}
		// The value may span several lines (block scalars); replace at least the rest of the key's line
		const lineEnd = frontmatter.indexOf('\n', property.key.startOffset);
		let end = Math.max(property.value.endOffset, lineEnd === -1 ? frontmatter.length : lineEnd);
		while (end > property.key.startOffset && (frontmatter[end - 1] === '\n' || frontmatter[end - 1] === '\r')) {
			end--;
		}
		edits.push({ start: property.key.startOffset, end, text });
	}
	let result = frontmatter;
	for (const edit of edits.sort((a, b) => b.start - a.start)) {
		result = result.substring(0, edit.start) + edit.text + result.substring(edit.end);
	}
	return [...added, result].join('\n');
}

/**
 * Builds the SKILL.md content. When `existingContent` is given (editing), all other frontmatter
 * fields of it are kept and only `name` and `description` are replaced.
 */
export function buildSkillMarkdown(name: string, description: string, instructions: string, existingContent?: string): string {
	const safeName = name.trim();
	const safeDesc = collapseWhitespace(description);
	const body = instructions.trim();
	const frontmatter = existingContent?.match(SKILL_FRONTMATTER_PATTERN)?.groups?.frontmatter;
	const header = frontmatter !== undefined ? parseYaml(frontmatter) : undefined;
	if (frontmatter !== undefined && header?.type === 'map' && header.style === 'block') {
		const updated = replaceFrontmatterValues(frontmatter, header, [{ key: 'name', value: safeName }, { key: 'description', value: safeDesc }]);
		return `---\n${updated}\n---\n\n${body}\n`;
	}
	return `---\nname: ${formatYamlString(safeName)}\ndescription: ${formatYamlString(safeDesc)}\n---\n\n${body}\n`;
}

function getFrontmatterString(frontmatter: string, header: YamlNode | undefined, key: string): string | undefined {
	if (header?.type === 'map') {
		const property = header.properties.find(p => p.key.value === key);
		if (property?.value.type === 'scalar' && property.value.value.trim()) {
			return property.value.value.trim();
		}
	}
	// Lenient fallback for values that are not valid YAML, e.g. an unquoted `description: #1 tool`
	const value = frontmatter.match(new RegExp(`^${key}:[ \\t]*(?<value>\\S.*)$`, 'm'))?.groups?.value.trim();
	if (!value || /^[|>][1-9+-]*(?:\s+#.*)?$/.test(value)) {
		return undefined;
	}
	return value.replace(/^['"]|['"]$/g, '') || undefined;
}

export function parseSkillFrontmatter(raw: string): { name?: string; description?: string; body: string } {
	const groups = raw.match(SKILL_FRONTMATTER_PATTERN)?.groups;
	if (!groups) {
		return { body: raw };
	}
	const frontmatter = groups.frontmatter;
	const header = parseYaml(frontmatter);
	const description = getFrontmatterString(frontmatter, header, 'description');
	return {
		name: getFrontmatterString(frontmatter, header, 'name'),
		description: description !== undefined ? collapseWhitespace(description) : undefined,
		body: (groups.body ?? '').trim(),
	};
}

/**
 * Body returned by gateway write endpoints. They can answer with a success status and
 * `{ ok: false }`, so the body has to be checked as well.
 */
interface IGatewayActionResult {
	readonly ok?: boolean;
	readonly error?: string;
	readonly message?: string;
	readonly detail?: string;
}

function throwIfGatewayFailed(res: IGatewayActionResult | undefined, fallbackMessage: string): void {
	if (res && typeof res === 'object' && res.ok === false) {
		throw new Error(res.error || res.message || res.detail || fallbackMessage);
	}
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
	/** Identifies the latest plugins request; replies of older requests are dropped. */
	private _pluginsRequestId = 0;
	private _pluginsFetchedAt = 0;

	private _skills: IHermesSkillItem[] = [];
	private _skillsLoading = false;
	private _skillsError: string | undefined;
	private _skillsInFlight: Promise<void> | undefined;
	/** Identifies the latest skills request; replies of older requests are dropped. */
	private _skillsRequestId = 0;
	private _skillsFetchedAt = 0;
	private readonly _skillContentCache = new Map<string, IHermesSkillDetail>();
	/** Changes whenever the skill content cache is cleared, so a reply that started before is not cached. */
	private _skillContentCacheVersion = 0;

	private _connectors: IHermesConnectorItem[] = [];
	private _connectorsLoading = false;
	private _connectorsError: string | undefined;
	private _connectorsInFlight: Promise<void> | undefined;
	/** Identifies the latest connectors request; replies of older requests are dropped. */
	private _connectorsRequestId = 0;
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
				// Drop requests still in flight, so a late reply of this connection is not shown after a reconnect
				this._plugins = [];
				this._pluginsError = undefined;
				this._pluginsLoading = false;
				this._pluginsInFlight = undefined;
				this._pluginsRequestId++;
				this._pluginsFetchedAt = 0;
				this._skills = [];
				this._skillsError = undefined;
				this._skillsLoading = false;
				this._skillsInFlight = undefined;
				this._skillsRequestId++;
				this._skillsFetchedAt = 0;
				this._skillContentCache.clear();
				this._skillContentCacheVersion++;
				this._connectors = [];
				this._connectorsError = undefined;
				this._connectorsLoading = false;
				this._connectorsInFlight = undefined;
				this._connectorsRequestId++;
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
		// A forced refresh starts a new request: one in flight may have started before the change to show
		if (this._pluginsInFlight && !force) {
			return this._pluginsInFlight;
		}
		if (!force && this._plugins.length > 0 && (Date.now() - this._pluginsFetchedAt) < HermesEcosystemService.CACHE_TTL_MS) {
			return;
		}

		const requestId = ++this._pluginsRequestId;
		this._pluginsLoading = true;
		this._pluginsError = undefined;
		this._onDidChangePlugins.fire();

		this._pluginsInFlight = (async () => {
			try {
				const [hubResp, catalogResp] = await Promise.all([
					this.hermesService.gatewayHttpRequest<{ plugins?: IHubAgentPluginRow[] }>('GET', '/api/dashboard/plugins/hub'),
					this.hermesService.gatewayHttpRequest<{ entries?: ICatalogEntry[] }>('GET', '/api/dashboard/plugins/catalog').catch(() => ({ entries: [] as ICatalogEntry[] })),
				]);
				if (requestId !== this._pluginsRequestId) {
					await this._pluginsInFlight; // superseded: callers get the newest request's result
					return;
				}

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
				if (requestId !== this._pluginsRequestId) {
					await this._pluginsInFlight;
					return;
				}
				this._pluginsError = err instanceof Error ? err.message : String(err);
				this.logService.warn('[hermes-ecosystem] Failed to fetch plugins:', this._pluginsError);
			} finally {
				if (requestId === this._pluginsRequestId) {
					this._pluginsLoading = false;
					this._pluginsInFlight = undefined;
					this._onDidChangePlugins.fire();
				}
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
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('POST', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}/enable`);
		throwIfGatewayFailed(res, localize('hermes.ecosystem.enablePluginFailed', "Failed to enable plugin '{0}'.", name));
		await this.refreshPlugins(true);
	}

	async disablePlugin(name: string): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('POST', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}/disable`);
		throwIfGatewayFailed(res, localize('hermes.ecosystem.disablePluginFailed', "Failed to disable plugin '{0}'.", name));
		await this.refreshPlugins(true);
	}

	async updatePlugin(name: string): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('POST', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}/update`);
		throwIfGatewayFailed(res, localize('hermes.ecosystem.updatePluginFailed', "Failed to update plugin '{0}'.", name));
		await this.refreshPlugins(true);
	}

	async uninstallPlugin(name: string): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('DELETE', `/api/dashboard/agent-plugins/${encodeURIComponent(name)}`);
		throwIfGatewayFailed(res, localize('hermes.ecosystem.uninstallPluginFailed', "Failed to uninstall plugin '{0}'.", name));
		await this.refreshPlugins(true);
	}

	async refreshSkills(force = false): Promise<void> {
		if (!this.isConnected) {
			this._skills = [];
			this._skillsError = undefined;
			this._onDidChangeSkills.fire();
			return;
		}
		// A forced refresh starts a new request: one in flight may have started before the change to show
		if (this._skillsInFlight && !force) {
			return this._skillsInFlight;
		}
		if (!force && this._skills.length > 0 && (Date.now() - this._skillsFetchedAt) < HermesEcosystemService.CACHE_TTL_MS) {
			return;
		}
		if (force) {
			this._skillContentCache.clear();
			this._skillContentCacheVersion++;
		}

		const requestId = ++this._skillsRequestId;
		this._skillsLoading = true;
		this._skillsError = undefined;
		this._onDidChangeSkills.fire();

		this._skillsInFlight = (async () => {
			try {
				const rows = await this.hermesService.gatewayHttpRequest<IApiSkillRow[]>('GET', '/api/skills');
				if (requestId !== this._skillsRequestId) {
					await this._skillsInFlight; // superseded: callers get the newest request's result
					return;
				}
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
				if (requestId !== this._skillsRequestId) {
					await this._skillsInFlight;
					return;
				}
				this._skillsError = err instanceof Error ? err.message : String(err);
				this.logService.warn('[hermes-ecosystem] Failed to fetch skills:', this._skillsError);
			} finally {
				if (requestId === this._skillsRequestId) {
					this._skillsLoading = false;
					this._skillsInFlight = undefined;
					this._onDidChangeSkills.fire();
				}
			}
		})();

		return this._skillsInFlight;
	}

	async getSkillContent(name: string): Promise<IHermesSkillDetail> {
		const cached = this._skillContentCache.get(name);
		if (cached) {
			return cached;
		}
		const cacheVersion = this._skillContentCacheVersion;
		const detail = await this.hermesService.gatewayHttpRequest<IHermesSkillDetail>(
			'GET',
			`/api/skills/content?name=${encodeURIComponent(name)}`
		);
		if (cacheVersion === this._skillContentCacheVersion) {
			this._skillContentCache.set(name, detail);
		}
		return detail;
	}

	async toggleSkill(name: string, enabled: boolean): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('PUT', '/api/skills/toggle', { name, enabled });
		throwIfGatewayFailed(res, enabled
			? localize('hermes.ecosystem.enableSkillFailed', "Failed to enable skill '{0}'.", name)
			: localize('hermes.ecosystem.disableSkillFailed', "Failed to disable skill '{0}'.", name));
		await this.refreshSkills(true);
	}

	async createSkill(name: string, description: string, category: string, instructions: string, sourceMarkdown?: string): Promise<void> {
		const trimmedName = name.trim();
		const err = validateSkillInput(trimmedName, description, instructions);
		if (err) {
			throw new Error(err);
		}
		if (this._skills.some(s => s.name === trimmedName)) {
			throw new Error(`A skill named '${trimmedName}' already exists. Choose a different name or edit the existing skill.`);
		}
		// An imported SKILL.md keeps its other frontmatter fields (version, tags, ...)
		const content = buildSkillMarkdown(trimmedName, description, instructions, sourceMarkdown);
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('POST', '/api/skills', {
			name: trimmedName,
			content,
			category: category.trim() || undefined,
		});
		throwIfGatewayFailed(res, localize('hermes.ecosystem.createSkillFailed', "Failed to create skill '{0}'.", trimmedName));
		await this.refreshSkills(true);
	}

	async updateSkill(name: string, content: string): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('PUT', '/api/skills/content', { name, content });
		throwIfGatewayFailed(res, localize('hermes.ecosystem.updateSkillFailed', "Failed to update skill '{0}'.", name));
		await this.refreshSkills(true);
	}

	async deleteSkill(name: string): Promise<void> {
		try {
			const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('DELETE', `/api/skills?name=${encodeURIComponent(name)}`);
			throwIfGatewayFailed(res, localize('hermes.ecosystem.deleteSkillFailed', "Failed to delete skill '{0}'.", name));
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
		await this.createSkill(name, description, category || 'custom', body, rawMarkdown);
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
		// A forced refresh starts a new request: one in flight may have started before the change to show
		if (this._connectorsInFlight && !force) {
			return this._connectorsInFlight;
		}
		if (!force && this._connectors.length > 0 && (Date.now() - this._connectorsFetchedAt) < HermesEcosystemService.CACHE_TTL_MS) {
			return;
		}

		const requestId = ++this._connectorsRequestId;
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
				if (requestId !== this._connectorsRequestId) {
					await this._connectorsInFlight; // superseded: callers get the newest request's result
					return;
				}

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
				if (requestId !== this._connectorsRequestId) {
					await this._connectorsInFlight;
					return;
				}
				this._connectorsError = err instanceof Error ? err.message : String(err);
				this.logService.warn('[hermes-ecosystem] Failed to fetch connectors:', this._connectorsError);
			} finally {
				if (requestId === this._connectorsRequestId) {
					this._connectorsLoading = false;
					this._connectorsInFlight = undefined;
					this._onDidChangeConnectors.fire();
				}
			}
		})();

		return this._connectorsInFlight;
	}

	async installConnector(name: string, env: Record<string, string> = {}): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('POST', '/api/mcp/catalog/install', { name, env });
		throwIfGatewayFailed(res, localize('hermes.ecosystem.installConnectorFailed', "Failed to install connector '{0}'.", name));
		await this.refreshConnectors(true);
	}

	async toggleConnector(name: string, enabled: boolean): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('PUT', `/api/mcp/servers/${encodeURIComponent(name)}/enabled`, { enabled });
		throwIfGatewayFailed(res, enabled
			? localize('hermes.ecosystem.enableConnectorFailed', "Failed to enable connector '{0}'.", name)
			: localize('hermes.ecosystem.disableConnectorFailed', "Failed to disable connector '{0}'.", name));
		await this.refreshConnectors(true);
	}

	async authenticateConnector(name: string): Promise<IHermesConnectorAuthResult> {
		const res = await this.hermesService.gatewayHttpRequest<IHermesConnectorAuthResult>(
			'POST',
			`/api/mcp/servers/${encodeURIComponent(name)}/auth`
		);
		throwIfGatewayFailed(res, localize('hermes.ecosystem.authConnectorFailed', "Failed to sign in to connector '{0}'.", name));
		await this.refreshConnectors(true);
		return res;
	}

	async testConnector(name: string): Promise<{ ok: boolean; tools_count?: number; error?: string; message?: string }> {
		return this.hermesService.gatewayHttpRequest('POST', `/api/mcp/servers/${encodeURIComponent(name)}/test`);
	}

	async removeConnector(name: string): Promise<void> {
		const res = await this.hermesService.gatewayHttpRequest<IGatewayActionResult>('DELETE', `/api/mcp/servers/${encodeURIComponent(name)}`);
		throwIfGatewayFailed(res, localize('hermes.ecosystem.removeConnectorFailed', "Failed to remove connector '{0}'.", name));
		await this.refreshConnectors(true);
	}
}

registerSingleton(IHermesEcosystemService, HermesEcosystemService, InstantiationType.Delayed);

