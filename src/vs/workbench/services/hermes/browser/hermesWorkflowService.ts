/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelContentProvider } from '../../../../editor/common/services/resolverService.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IChatMultiDiffInnerData } from '../../../contrib/chat/common/chatService/chatService.js';
import { HermesFileChangeOp, IHermesActivityService, IHermesPendingChange, IHermesPlanStep } from './hermesActivityService.js';

export const HERMES_STAGED_SCHEME = 'hermes-staged';
const PERMISSIONS_STORAGE_KEY = 'hermes.approvedActions.v1';
const STAGED_CHANGES_STORAGE_KEY = 'hermes.stagedChanges.v1';

export type HermesApprovalScope = 'once' | 'session' | 'always' | 'deny';

export interface IHermesApprovalDecision {
	readonly approved: boolean;
	readonly scope: HermesApprovalScope;
	readonly feedback?: string;
}

export interface IHermesSavedPermission {
	readonly rule: string;
	readonly grantedAt: number;
	readonly category: 'command' | 'delete' | 'external';
}

export interface ISerializedStagedChange {
	readonly id: string;
	readonly taskId: string;
	readonly sessionResource?: string;
	readonly filePath: string;
	readonly operation: HermesFileChangeOp;
	readonly renameTo?: string;
	readonly originalContent: string;
	readonly proposedContent: string;
	readonly createdAt: number;
	/**
	 * Whether the change is already on disk. Missing in entries saved by earlier versions, which
	 * staged changes without writing them.
	 */
	readonly appliedToDisk?: boolean;
}

/** Shell syntax that chains, pipes, redirects or substitutes commands. */
const SHELL_COMPOSITION = /[;&|`<>\n\r]|\$\(/;
/** Programs that run code given inline, so their first words say nothing about what runs. */
const INLINE_CODE_RUNNERS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'eval', 'exec', 'env', 'sudo', 'xargs', 'python', 'python3', 'node', 'deno', 'bun', 'perl', 'ruby', 'php', 'pwsh', 'powershell', 'cmd', 'npx', 'pnpx']);

/**
 * Extracts a concise, safe rule key from a shell command (ignoring leading `cd <dir> &&`).
 * A command that chains, pipes, redirects or substitutes other commands, or that runs inline code,
 * gets the whole command as its key, so that allowing it never allows a different command.
 */
export function extractCommandRule(command: string): string {
	let trimmed = command.trim();
	const cdPrefix = trimmed.match(/^cd\s+(?<dir>"[^"]+"|'[^']+'|\S+)\s*&&\s*(?<rest>.+)$/s);
	if (cdPrefix?.groups && !/[`$]/.test(cdPrefix.groups.dir)) {
		trimmed = cdPrefix.groups.rest.trim();
	}
	if (SHELL_COMPOSITION.test(trimmed)) {
		return command.trim();
	}
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (tokens.length > 0 && INLINE_CODE_RUNNERS.has(tokens[0].toLowerCase())) {
		return command.trim();
	}
	if (tokens.length === 0) {
		return command.trim();
	}
	if ((tokens[0] === 'pnpm' || tokens[0] === 'npm' || tokens[0] === 'yarn' || tokens[0] === 'git' || tokens[0] === 'cargo') && tokens.length >= 2) {
		if (tokens[1] === 'run' && tokens.length >= 3) {
			return `${tokens[0]} ${tokens[1]} ${tokens[2]}`;
		}
		return `${tokens[0]} ${tokens[1]}`;
	}
	return tokens.slice(0, 2).join(' ');
}

/**
 * Detects if text is an echoed LLM provider error / rate-limit / auth notice rather than a real user prompt.
 */
export function isProviderErrorMessage(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 500) {
		return false;
	}
	return /^(?:@hermes\s+)?(?:you've used up the allowance|hermes model engine|hermes model request failed|http\s*429|rate limit exceeded|authentication required|invalid api key)/i.test(trimmed)
		|| (/without signing in/i.test(trimmed) && /allowance|refreshes in|sign in/i.test(trimmed));
}

export function classifyClientProviderError(err: unknown): { isAuthRequired: boolean; isRateLimit: boolean; message: string } {
	const obj = err && typeof err === 'object' ? err as { message?: unknown; isAuthRequired?: unknown; isRateLimit?: unknown; statusCode?: unknown } : undefined;
	const rawMsg = err instanceof Error ? err.message : (typeof obj?.message === 'string' ? obj.message : String(err));
	const msg = rawMsg.replace(/\s*To sign in:\s*\/login\.?/gi, '').trim();
	const isAuthRequired = obj?.isAuthRequired === true
		|| obj?.statusCode === 401
		|| obj?.statusCode === 403
		|| /\b(without signing in|sign in|unauthorized|invalid.*api.?key|missing.*api.?key|authentication required)\b|\/login/i.test(rawMsg);
	const isRateLimit = obj?.isRateLimit === true
		|| obj?.statusCode === 429
		|| /\b(allowance|rate.?limit|too many requests|quota|refreshes in)\b/i.test(rawMsg);
	return { isAuthRequired, isRateLimit, message: msg };
}

/**
 * Determines whether a user prompt warrants a structured multi-step task plan.
 * Simple Q&A or yes/no questions skip unnecessary task plans.
 */
export function shouldGenerateTaskPlan(prompt: string): boolean {
	const text = prompt.trim();
	if (!text) {
		return false;
	}
	const lower = text.toLowerCase();
	if (text.length < 90 && /^(hi|hello|hey|thanks|thank you|yes|no|ok|okay)\b/i.test(lower)) {
		return false;
	}
	const devActionPattern = /\b(create|edit|fix|implement|build|refactor|update|delete|test|run|write|add|remove|modify|install|debug|investigate|develop|design|setup|configure|integrate|migrate|optimize|support|feature|component|page|search|filter|workflow|bug|issue|file|service|endpoint|api)\b/i;
	if (text.length < 140 && /^(what|who|when|where|why|how|is|are|can|does|do|did|answer with)\b/i.test(lower) && !devActionPattern.test(lower)) {
		return false;
	}
	return devActionPattern.test(lower) || text.length >= 120;
}

export function buildInitialTaskPlan(prompt: string): IHermesPlanStep[] {
	const shortGoal = prompt.trim().replace(/\s+/g, ' ').slice(0, 72);
	return [
		{ id: 'plan-analyze', title: `Analyze request & inspect workspace (${shortGoal}${prompt.trim().length > 72 ? '...' : ''})`, status: 'in_progress' },
		{ id: 'plan-implement', title: 'Apply file changes & run commands', status: 'pending' },
		{ id: 'plan-verify', title: 'Verify changes & summarize results', status: 'pending' },
	];
}

export function buildStagedDiffUri(changeId: string, side: 'original' | 'modified', filePath: string): URI {
	const safePath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
	return URI.from({
		scheme: HERMES_STAGED_SCHEME,
		authority: side,
		path: `/${safePath}`,
		query: `changeId=${encodeURIComponent(changeId)}`,
	});
}

export function parseStagedDiffUri(uri: URI): { changeId: string; side: 'original' | 'modified'; filePath: string } | undefined {
	if (uri.scheme !== HERMES_STAGED_SCHEME) {
		return undefined;
	}
	const side = uri.authority === 'original' ? 'original' : uri.authority === 'modified' ? 'modified' : undefined;
	if (!side) {
		return undefined;
	}
	const match = uri.query.match(/(?:^|&)changeId=([^&]+)/);
	if (!match?.[1]) {
		return undefined;
	}
	return {
		changeId: decodeURIComponent(match[1]),
		side,
		filePath: uri.path.replace(/^\/+/, ''),
	};
}

export function buildMultiDiffInnerData(changes: readonly IHermesPendingChange[], rootUri: URI | undefined): IChatMultiDiffInnerData {
	return {
		title: changes.length === 1
			? `1 File Change (${changes[0].filePath})`
			: `${changes.length} File Changes`,
		resources: changes.map(ch => ({
			originalUri: buildStagedDiffUri(ch.id, 'original', ch.filePath),
			modifiedUri: buildStagedDiffUri(ch.id, 'modified', ch.renameTo || ch.filePath),
			goToFileUri: rootUri ? joinPath(rootUri, ch.renameTo || ch.filePath) : URI.file(ch.renameTo || ch.filePath),
			added: ch.addedCount,
			removed: ch.removedCount,
		})),
	};
}

/**
 * Manages scoped HITL permissions (session-scoped and persistent) with revocation.
 */
export class HermesPermissionManager extends Disposable {
	private readonly _sessionPermissions = new Map<string, Set<string>>();
	private readonly _persistentPermissions = new Map<string, IHermesSavedPermission>();

	private readonly _onDidChangePermissions = this._register(new Emitter<void>());
	readonly onDidChangePermissions: Event<void> = this._onDidChangePermissions.event;

	constructor(
		private readonly storageService?: IStorageService,
	) {
		super();
		this.loadFromStorage();
	}

	private loadFromStorage(): void {
		if (!this.storageService) {
			return;
		}
		try {
			const raw = this.storageService.get(PERMISSIONS_STORAGE_KEY, StorageScope.PROFILE);
			if (!raw) {
				return;
			}
			const parsed = JSON.parse(raw) as IHermesSavedPermission[];
			if (Array.isArray(parsed)) {
				for (const item of parsed) {
					if (item && typeof item.rule === 'string') {
						this._persistentPermissions.set(item.rule, item);
					}
				}
			}
		} catch {
			// Ignore malformed stored permissions
		}
	}

	private saveToStorage(): void {
		if (!this.storageService) {
			return;
		}
		const list = Array.from(this._persistentPermissions.values());
		this.storageService.store(PERMISSIONS_STORAGE_KEY, JSON.stringify(list), StorageScope.PROFILE, StorageTarget.USER);
	}

	isAllowed(rule: string, conversationId?: string): 'session' | 'always' | undefined {
		if (this._persistentPermissions.has(rule)) {
			return 'always';
		}
		if (conversationId) {
			const set = this._sessionPermissions.get(conversationId);
			if (set?.has(rule)) {
				return 'session';
			}
		}
		return undefined;
	}

	grantPermission(rule: string, scope: 'session' | 'always', category: 'command' | 'delete' | 'external', conversationId?: string): void {
		if (scope === 'session') {
			const key = conversationId || '__default__';
			let set = this._sessionPermissions.get(key);
			if (!set) {
				set = new Set<string>();
				this._sessionPermissions.set(key, set);
			}
			set.add(rule);
			this._onDidChangePermissions.fire();
			return;
		}

		this._persistentPermissions.set(rule, {
			rule,
			category,
			grantedAt: Date.now(),
		});
		this.saveToStorage();
		this._onDidChangePermissions.fire();
	}

	revokePermission(rule: string): void {
		let changed = false;
		if (this._persistentPermissions.delete(rule)) {
			this.saveToStorage();
			changed = true;
		}
		for (const set of this._sessionPermissions.values()) {
			if (set.delete(rule)) {
				changed = true;
			}
		}
		if (changed) {
			this._onDidChangePermissions.fire();
		}
	}

	clearConversationPermissions(conversationId: string): void {
		if (this._sessionPermissions.delete(conversationId)) {
			this._onDidChangePermissions.fire();
		}
	}

	clearAllPermissions(): void {
		this._sessionPermissions.clear();
		this._persistentPermissions.clear();
		this.saveToStorage();
		this._onDidChangePermissions.fire();
	}

	listPersistentPermissions(): readonly IHermesSavedPermission[] {
		return Array.from(this._persistentPermissions.values());
	}
}

/**
 * Provides virtual text models for `hermes-staged:` URIs so VS Code's native Diff Editor and
 * MultiDiffEditor can show the original and changed content of the changes Hermes tracks for review.
 */
export class HermesStagedContentProvider extends Disposable implements ITextModelContentProvider {
	constructor(
		private readonly activityService: IHermesActivityService,
		private readonly modelService: IModelService,
		private readonly languageService: ILanguageService,
	) {
		super();
	}

	async provideTextContent(resource: URI): Promise<ITextModel | null> {
		const parsed = parseStagedDiffUri(resource);
		if (!parsed) {
			return null;
		}
		const change = this.activityService.getPendingChanges().find(c => c.id === parsed.changeId);
		const text = change
			? (parsed.side === 'original' ? change.originalContent : change.proposedContent)
			: '';

		const existing = this.modelService.getModel(resource);
		if (existing) {
			if (existing.getValue() !== text) {
				existing.setValue(text);
			}
			return existing;
		}

		const languageSelection = this.languageService.createByFilepathOrFirstLine(resource);
		return this.modelService.createModel(text, languageSelection, resource);
	}
}

export function saveStagedChangesToStorage(storageService: IStorageService, activityService: IHermesActivityService): void {
	const pending = activityService.getPendingFileChanges().map<ISerializedStagedChange>(c => ({
		id: c.id,
		taskId: c.taskId,
		sessionResource: c.sessionResource,
		filePath: c.filePath,
		operation: c.operation as HermesFileChangeOp,
		renameTo: c.renameTo,
		originalContent: c.originalContent,
		proposedContent: c.proposedContent,
		createdAt: c.createdAt,
		appliedToDisk: c.appliedToDisk,
	}));
	if (pending.length === 0) {
		storageService.remove(STAGED_CHANGES_STORAGE_KEY, StorageScope.WORKSPACE);
		return;
	}
	storageService.store(STAGED_CHANGES_STORAGE_KEY, JSON.stringify(pending), StorageScope.WORKSPACE, StorageTarget.MACHINE);
}

export function loadSerializedStagedChanges(storageService: IStorageService): ISerializedStagedChange[] {
	try {
		const raw = storageService.get(STAGED_CHANGES_STORAGE_KEY, StorageScope.WORKSPACE);
		if (!raw) {
			return [];
		}
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) {
			return [];
		}
		return parsed.filter((item): item is ISerializedStagedChange =>
			!!item
			&& typeof item.id === 'string'
			&& typeof item.filePath === 'string'
			&& typeof item.originalContent === 'string'
			&& typeof item.proposedContent === 'string'
			&& (item.operation === 'create' || item.operation === 'edit' || item.operation === 'delete' || item.operation === 'rename')
		);
	} catch {
		return [];
	}
}

