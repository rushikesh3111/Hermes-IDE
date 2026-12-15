/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler, timeout } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../base/common/observable.js';
import { joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { isLocation } from '../../../../editor/common/languages.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { HermesModelEngine, IHermesBridgeService } from '../../../../platform/hermes/common/hermesBridge.js';
import { buildHermesTextToolInstructions, HermesToolBlockStreamFilter, parseHermesTextToolCalls } from '../../../../platform/hermes/common/hermesToolProtocol.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { MultiDiffEditorInput } from '../../../contrib/multiDiffEditor/browser/multiDiffEditorInput.js';
import { MultiDiffEditorItem } from '../../../contrib/multiDiffEditor/browser/multiDiffSourceResolverService.js';
import { ChatRequestQueueKind, IChatLocationData, IChatMultiDiffInnerData, IChatProgress, IChatService } from '../../../contrib/chat/common/chatService/chatService.js';
import { IChatRequestModeInfo } from '../../../contrib/chat/common/model/chatModel.js';
import { ChatQuestionCarouselData } from '../../../contrib/chat/common/model/chatProgressTypes/chatQuestionCarouselData.js';
import { IChatRequestVariableEntry } from '../../../contrib/chat/common/attachments/chatVariableEntries.js';
import { ChatAgentLocation, ChatModeKind } from '../../../contrib/chat/common/constants.js';
import { ChatMessageRole, IChatMessage, IChatResponseToolUsePart, ILanguageModelsService } from '../../../contrib/chat/common/languageModels.js';
import { IChatAgentHistoryEntry, IChatAgentImplementation, IChatAgentRequest, IChatAgentResult, IChatAgentService } from '../../../contrib/chat/common/participants/chatAgents.js';
import { IEditorService } from '../../editor/common/editorService.js';
import { ITextFileService } from '../../textfile/common/textfiles.js';
import { IWorkingCopyFileService } from '../../workingCopy/common/workingCopyFileService.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../statusbar/browser/statusbar.js';
import { IViewsService } from '../../views/common/viewsService.js';
import { HermesConfiguration, HermesConnectionState, HermesExecutionMode, IHermesService } from '../common/hermesService.js';
import { HermesActivityStepKind, IHermesActivityService, IHermesPendingChange, IHermesPlanStep } from './hermesActivityService.js';
import { HERMES_ACTIVITY_VIEW_ID } from './hermesActivityView.js';
import { getHermesIconFileUri } from './hermesBranding.js';
import { parseSkillFrontmatter } from './hermesEcosystemService.js';
import './hermesPluginsView.js';
import './hermesSkillsView.js';
import './hermesConnectorsView.js';
import { IHermesCustomProviderService } from './hermesCustomProviderService.js';
import { openHermesProvidersEditor } from './hermesProvidersEditor.js';
import { HERMES_VENDOR_ID, HermesLanguageModelProvider } from './hermesLanguageModelProvider.js';
import { redactGatewayUrl } from './hermesGatewayClient.js';
import { DEFAULT_HERMES_GATEWAY_URL } from './hermesServiceImpl.js';
import { HermesSecretKey, onDidChangeHermesSecret, readHermesSecret, writeHermesSecret } from './hermesSecrets.js';
import {
	buildInitialTaskPlan,
	buildMultiDiffInnerData,
	buildStagedDiffUri,
	classifyClientProviderError,
	extractCommandRule,
	HERMES_STAGED_SCHEME,
	HermesPermissionManager,
	HermesStagedContentProvider,
	isProviderErrorMessage,
	loadSerializedStagedChanges,
	parseStagedDiffUri,
	saveStagedChangesToStorage,
	shouldGenerateTaskPlan,
} from './hermesWorkflowService.js';
import { buildApplyFnForStagedChange, buildWorkspaceSystemPrompt, createAppliedChangeHandlers, executeWorkspaceTool, HERMES_WORKSPACE_READ_TOOL_SCHEMAS, HERMES_WORKSPACE_READ_TOOLS, HERMES_WORKSPACE_TOOL_SCHEMAS, HERMES_WORKSPACE_TOOLS, IHermesToolApprovalRequest, IWorkspaceToolResult, normalizeWorkspaceToolName } from './hermesWorkspaceTools.js';

export const HERMES_CONNECT_COMMAND_ID = 'hermes.connect';
export const HERMES_DISCONNECT_COMMAND_ID = 'hermes.disconnect';
export const HERMES_SWITCH_ENGINE_COMMAND_ID = 'hermes.switchModelEngine';
export const HERMES_APPROVE_CHANGE_COMMAND_ID = 'hermes.approveChange';
export const HERMES_REJECT_CHANGE_COMMAND_ID = 'hermes.rejectChange';
export const HERMES_REVIEW_CHANGES_COMMAND_ID = 'hermes.reviewChanges';
export const HERMES_REVOKE_PERMISSIONS_COMMAND_ID = 'hermes.revokePermissions';
export const HERMES_CONFIGURE_API_KEY_COMMAND_ID = 'hermes.configureApiKey';
export const HERMES_RETRY_LAST_TASK_COMMAND_ID = 'hermes.retryLastTask';
export const HERMES_SWITCH_MODEL_COMMAND_ID = 'hermes.switchModel';
export const HERMES_CONNECT_LLM_PROVIDER_COMMAND_ID = 'hermes.connectLlmProvider';
export const HERMES_AGENT_ID = 'hermes.agent';

const configurationRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);
configurationRegistry.registerConfiguration({
	id: 'hermes',
	title: localize('hermesConfigurationTitle', "Hermes Agent"),
	type: 'object',
	// The gateway address, tokens and bridge network settings are application-scoped so that the
	// settings of an opened folder cannot send the user's token to another server or expose the bridge.
	properties: {
		[HermesConfiguration.GatewayUrl]: {
			type: 'string',
			scope: ConfigurationScope.APPLICATION,
			default: DEFAULT_HERMES_GATEWAY_URL,
			description: localize('hermes.gatewayUrl', "WebSocket URL of the Hermes gateway (for example, ws://localhost:3000/api/ws or wss://your-server/api/ws)."),
		},
		[HermesConfiguration.AuthToken]: {
			type: 'string',
			scope: ConfigurationScope.APPLICATION,
			default: '',
			markdownDescription: localize('hermes.authTokenSecret', "Optional authentication token or username:password for the Hermes gateway. Set it with the **Hermes: Connect to Gateway** command: it is then kept in the OS secret store, and a value typed here is moved there and removed from settings.json. It stays here only when no OS secret store is available."),
		},
		[HermesConfiguration.AutoConnect]: {
			type: 'boolean',
			scope: ConfigurationScope.APPLICATION,
			default: true,
			description: localize('hermes.autoConnect', "Automatically connect to the configured Hermes gateway URL on startup."),
		},
		[HermesConfiguration.ModelEngine]: {
			type: 'string',
			enum: ['secondary', 'primary'],
			enumDescriptions: [
				localize('hermes.modelEngine.secondary', "Default Hermes free model engine (DeepSeek, Big Pickle, Nemotron, etc.)"),
				localize('hermes.modelEngine.primary', "Alternate Hermes model engine"),
			],
			default: 'secondary',
			description: localize('hermes.modelEngine', "Select which Hermes model engine supplies models."),
		},
		[HermesConfiguration.FreeModelsOnly]: {
			type: 'boolean',
			default: true,
			description: localize('hermes.freeModelsOnly', "Show only free models in the Hermes model picker."),
		},
		[HermesConfiguration.ModelApiKey]: {
			type: 'string',
			scope: ConfigurationScope.APPLICATION,
			default: '',
			markdownDescription: localize('hermes.modelApiKeySecret', "Optional API key for Hermes platform models. Set it with the **Hermes: Configure Model API Key** command: it is then kept in the OS secret store, and a value typed here is moved there and removed from settings.json. It stays here only when no OS secret store is available."),
		},
		[HermesConfiguration.BridgePort]: {
			type: 'number',
			scope: ConfigurationScope.APPLICATION,
			default: 8083,
			description: localize('hermes.bridgePort', "Preferred local port for the Hermes model bridge."),
		},
		[HermesConfiguration.BridgeHost]: {
			type: 'string',
			scope: ConfigurationScope.APPLICATION,
			default: '127.0.0.1',
			description: localize('hermes.bridgeHost', "Bind host for the Hermes model bridge (use 127.0.0.1 for local-only, or 0.0.0.0 / server IP for LAN/remote access)."),
		},
		[HermesConfiguration.ExecutionMode]: {
			type: 'string',
			// A workspace that is not trusted must not be able to turn off review
			restricted: true,
			enum: ['review', 'autoApply', 'readOnly'],
			enumDescriptions: [
				localize('hermes.executionMode.review', "Review Mode (Default): File changes are saved to the workspace right away and listed for review. Accept keeps a change, Reject reverts it."),
				localize('hermes.executionMode.autoApply', "Auto-Apply Mode: File changes are saved to the workspace without review."),
				localize('hermes.executionMode.readOnly', "Read-Only Mode: Agent can inspect the workspace, but file modifications are blocked."),
			],
			default: 'review',
			description: localize('hermes.executionMode', "Controls how Hermes Agent handles file modifications."),
		},
	},
});

registerAction2(class SelectHermesExecutionModeAction extends Action2 {
	constructor() {
		super({
			id: 'hermes.selectExecutionMode',
			title: localize2('hermes.selectExecutionMode', "Hermes: Select Execution Mode"),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const quickInputService = accessor.get(IQuickInputService);
		const configurationService = accessor.get(IConfigurationService);
		const current = configurationService.getValue<string>(HermesConfiguration.ExecutionMode) || 'review';
		const describe = (id: string, text: string) => current === id ? localize('hermes.modeActive', "Active: {0}", text) : text;
		const picks = [
			{ id: 'review', label: localize('hermes.modeReview', "Review Mode (Default)"), description: describe('review', localize('hermes.modeReviewDescription', "Save changes, then Accept to keep or Reject to revert")) },
			{ id: 'autoApply', label: localize('hermes.modeAutoApply', "Auto-Apply Mode"), description: describe('autoApply', localize('hermes.modeAutoApplyDescription', "Save changes without review")) },
			{ id: 'readOnly', label: localize('hermes.modeReadOnly', "Read-Only Mode"), description: describe('readOnly', localize('hermes.modeReadOnlyDescription', "Block all file modifications")) },
		];
		const picked = await quickInputService.pick(picks, { placeHolder: localize('hermes.pickExecutionMode', "Select Hermes Agent file execution mode") });
		if (picked) {
			await configurationService.updateValue(HermesConfiguration.ExecutionMode, picked.id, ConfigurationTarget.USER);
		}
	}
});

registerAction2(class ConnectHermesAction extends Action2 {
	constructor() {
		super({
			id: HERMES_CONNECT_COMMAND_ID,
			title: localize2('hermes.connect', "Hermes: Connect to Gateway..."),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const quickInputService = accessor.get(IQuickInputService);
		const configurationService = accessor.get(IConfigurationService);
		const hermesService = accessor.get(IHermesService);
		const notificationService = accessor.get(INotificationService);
		const secretStorageService = accessor.get(ISecretStorageService);

		const currentUrl = configurationService.getValue<string>(HermesConfiguration.GatewayUrl) || DEFAULT_HERMES_GATEWAY_URL;
		const url = await quickInputService.input({
			title: localize('hermes.connectTitle', "Connect to Hermes Agent"),
			prompt: localize('hermes.connectPrompt', "Enter your Hermes gateway WebSocket URL"),
			placeHolder: DEFAULT_HERMES_GATEWAY_URL,
			value: currentUrl,
			ignoreFocusLost: true,
			validateInput: async value => {
				const trimmed = value.trim();
				if (!trimmed.startsWith('ws://') && !trimmed.startsWith('wss://')) {
					return localize('hermes.invalidUrl', "URL must start with ws:// or wss://");
				}
				return undefined;
			},
		});

		if (!url) {
			return;
		}

		const trimmedUrl = url.trim();
		// The stored token is offered only for the same server: Enter on a new URL must not send the old server's token there
		const sameServer = trimmedUrl === currentUrl.trim();
		const currentAuth = sameServer ? await readHermesSecret(HermesSecretKey.GatewayAuthToken, secretStorageService, configurationService) : '';
		const authInput = await quickInputService.input({
			title: localize('hermes.authTitle', "Hermes Authentication (Optional)"),
			prompt: localize('hermes.authPrompt', "Enter username:password (e.g. admin:admin) or token, or press Enter to skip for local 127.0.0.1"),
			placeHolder: localize('hermes.authPlaceholder', "username:password or token (optional)"),
			value: currentAuth,
			password: true,
			ignoreFocusLost: true,
		});

		if (authInput === undefined) {
			return;
		}

		// Store the token before the URL: saving the URL can start an automatic reconnect, which must
		// not send the previous server's token to the new one.
		const trimmedAuth = authInput.trim();
		await writeHermesSecret(HermesSecretKey.GatewayAuthToken, trimmedAuth, secretStorageService, configurationService);
		await configurationService.updateValue(HermesConfiguration.GatewayUrl, trimmedUrl, ConfigurationTarget.USER);

		try {
			await hermesService.connect(trimmedUrl, trimmedAuth || undefined);
			notificationService.info(localize('hermes.connectedInfo', "Connected to Hermes gateway at {0}", trimmedUrl));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			notificationService.error(localize('hermes.connectFailed', "Failed to connect to Hermes at {0}: {1}", trimmedUrl, msg));
		}
	}
});

registerAction2(class DisconnectHermesAction extends Action2 {
	constructor() {
		super({
			id: HERMES_DISCONNECT_COMMAND_ID,
			title: localize2('hermes.disconnect', "Hermes: Disconnect from Gateway"),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const hermesService = accessor.get(IHermesService);
		hermesService.disconnect();
	}
});

registerAction2(class SwitchHermesEngineAction extends Action2 {
	constructor() {
		super({
			id: HERMES_SWITCH_ENGINE_COMMAND_ID,
			title: localize2('hermes.switchModelEngine', "Hermes: Switch Model Engine"),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const configurationService = accessor.get(IConfigurationService);
		const current = configurationService.getValue<HermesModelEngine>(HermesConfiguration.ModelEngine) ?? 'primary';
		const next: HermesModelEngine = current === 'primary' ? 'secondary' : 'primary';
		await configurationService.updateValue(HermesConfiguration.ModelEngine, next, ConfigurationTarget.USER);
	}
});

registerAction2(class ApproveHermesChangeAction extends Action2 {
	constructor() {
		super({
			id: HERMES_APPROVE_CHANGE_COMMAND_ID,
			title: localize2('hermes.approveChange', "Hermes: Accept Change"),
			icon: Codicon.check,
			f1: false,
			menu: [{
				id: MenuId.EditorTitle,
				when: ContextKeyExpr.equals('resourceScheme', HERMES_STAGED_SCHEME),
				group: 'navigation',
				order: 1,
			}],
		});
	}

	override async run(accessor: ServicesAccessor, arg?: string | URI): Promise<void> {
		const activityService = accessor.get(IHermesActivityService);
		const notificationService = accessor.get(INotificationService);
		const editorService = accessor.get(IEditorService);
		const parsed = arg instanceof URI ? parseStagedDiffUri(arg) : (typeof arg === 'string' && arg.startsWith(`${HERMES_STAGED_SCHEME}:`) ? parseStagedDiffUri(URI.parse(arg)) : undefined);
		const changeId = parsed?.changeId ?? (typeof arg === 'string' ? arg : undefined) ?? (editorService.activeEditor?.resource ? parseStagedDiffUri(editorService.activeEditor.resource)?.changeId : undefined);
		if (changeId) {
			await activityService.approveChange(changeId);
			const ch = activityService.getPendingChanges().find(c => c.id === changeId);
			if (ch?.error) {
				notificationService.error(ch.error);
			} else if (ch?.status === 'approved') {
				notificationService.info(ch.appliedToDisk
					? localize('hermes.changeKept', "Kept the change to {0}.", ch.renameTo || ch.filePath)
					: localize('hermes.changeApproved', "Applied proposed change to {0}.", ch.filePath));
			}
		} else {
			await activityService.approveAllPending();
		}
	}
});

registerAction2(class RejectHermesChangeAction extends Action2 {
	constructor() {
		super({
			id: HERMES_REJECT_CHANGE_COMMAND_ID,
			title: localize2('hermes.rejectChange', "Hermes: Reject Change"),
			icon: Codicon.discard,
			f1: false,
			menu: [{
				id: MenuId.EditorTitle,
				when: ContextKeyExpr.equals('resourceScheme', HERMES_STAGED_SCHEME),
				group: 'navigation',
				order: 2,
			}],
		});
	}

	override async run(accessor: ServicesAccessor, arg?: string | URI): Promise<void> {
		const activityService = accessor.get(IHermesActivityService);
		const notificationService = accessor.get(INotificationService);
		const editorService = accessor.get(IEditorService);
		const parsed = arg instanceof URI ? parseStagedDiffUri(arg) : (typeof arg === 'string' && arg.startsWith(`${HERMES_STAGED_SCHEME}:`) ? parseStagedDiffUri(URI.parse(arg)) : undefined);
		const changeId = parsed?.changeId ?? (typeof arg === 'string' ? arg : undefined) ?? (editorService.activeEditor?.resource ? parseStagedDiffUri(editorService.activeEditor.resource)?.changeId : undefined);
		if (changeId) {
			await activityService.rejectChange(changeId);
			const ch = activityService.getPendingChanges().find(c => c.id === changeId);
			if (ch?.error) {
				notificationService.error(ch.error);
			} else if (ch?.status === 'rejected') {
				notificationService.info(ch.appliedToDisk
					? localize('hermes.changeReverted', "Reverted the change to {0}.", ch.filePath)
					: localize('hermes.changeRejected', "Rejected proposed change to {0}. Original file preserved.", ch.filePath));
			}
		} else {
			await activityService.rejectAllPending();
		}
	}
});

registerAction2(class ReviewHermesChangesAction extends Action2 {
	constructor() {
		super({
			id: HERMES_REVIEW_CHANGES_COMMAND_ID,
			title: localize2('hermes.reviewChanges', "Hermes: Review File Changes"),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor, changeId?: string): Promise<void> {
		const activityService = accessor.get(IHermesActivityService);
		const editorService = accessor.get(IEditorService);
		const instantiationService = accessor.get(IInstantiationService);
		const workspaceService = accessor.get(IWorkspaceContextService);
		const notificationService = accessor.get(INotificationService);

		const pending = activityService.getPendingFileChanges();
		if (pending.length === 0) {
			notificationService.info(localize('hermes.noStagedChanges', "No Hermes file changes are waiting for review."));
			return;
		}

		const target = changeId ? pending.find(c => c.id === changeId) : (pending.length === 1 ? pending[0] : undefined);
		if (target) {
			await editorService.openEditor({
				original: { resource: buildStagedDiffUri(target.id, 'original', target.filePath) },
				modified: { resource: buildStagedDiffUri(target.id, 'modified', target.renameTo || target.filePath) },
				label: localize('hermes.changeDiffLabel', "{0} (Hermes Change)", target.renameTo || target.filePath),
				options: { preserveFocus: false },
			});
			return;
		}

		const folders = workspaceService.getWorkspace().folders;
		const root = folders.length > 0 ? folders[0].uri : undefined;
		const source = URI.parse(`multi-diff-editor:hermes-staged-${Date.now()}`);
		const items = pending.map(ch => new MultiDiffEditorItem(
			buildStagedDiffUri(ch.id, 'original', ch.filePath),
			buildStagedDiffUri(ch.id, 'modified', ch.renameTo || ch.filePath),
			root ? joinPath(root, ch.renameTo || ch.filePath) : URI.file(ch.renameTo || ch.filePath),
		));
		const input = instantiationService.createInstance(
			MultiDiffEditorInput,
			source,
			localize('hermes.multiDiffTitle', "Hermes File Changes ({0} files)", pending.length),
			items,
			false,
		);
		await editorService.openEditor(input, { preserveFocus: false });
	}
});

export class HermesContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.hermes';

	private readonly _statusBarEntry: IStatusbarEntryAccessor;
	private readonly _llmProviderStatusBarEntry: IStatusbarEntryAccessor;
	private readonly bridgeService: IHermesBridgeService | undefined;
	private readonly permissionManager: HermesPermissionManager;
	private readonly _gatewaySessionsByResource = new Map<string, string>();
	/** The last failed task of each chat (by session resource), most recent last. Cleared when the chat sends a new request. */
	private readonly _failedTasks = new Map<string, {
		readonly message: string;
		readonly sessionResource: URI;
		modelId: string | undefined;
		// Sent again with the retry, so that it runs like the original request: same mode, attachments and place
		readonly modeInfo: IChatRequestModeInfo | undefined;
		readonly attachedContext: IChatRequestVariableEntry[];
		readonly location: ChatAgentLocation;
		readonly locationData: IChatLocationData | undefined;
	}>();
	/** Number of Hermes turns running now, in any chat. */
	private _runningTurns = 0;
	/** Snapshot refreshes for changes the user made in the IDE during a turn. */
	private _userChangeRefresh: Promise<void> = Promise.resolve();

	constructor(
		@IHermesService private readonly hermesService: IHermesService,
		@IChatAgentService private readonly chatAgentService: IChatAgentService,
		@IChatService private readonly chatService: IChatService,
		@ILanguageModelsService private readonly languageModelsService: ILanguageModelsService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@INotificationService private readonly notificationService: INotificationService,
		@IStatusbarService statusbarService: IStatusbarService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IFileService private readonly fileService: IFileService,
		@IHermesActivityService private readonly activityService: IHermesActivityService,
		@IViewsService private readonly viewsService: IViewsService,
		@IStorageService private readonly storageService: IStorageService,
		@ITextModelService textModelService: ITextModelService,
		@IModelService private readonly modelService: IModelService,
		@ILanguageService languageService: ILanguageService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IEditorService private readonly editorService: IEditorService,
		@IHermesCustomProviderService private readonly customProviderService: IHermesCustomProviderService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@ITextFileService textFileService: ITextFileService,
		@IWorkingCopyFileService workingCopyFileService: IWorkingCopyFileService,
	) {
		super();

		// Saves and file operations made in the IDE while a Hermes turn runs are the user's, not the
		// agent's: move the workspace snapshots forward so they are neither listed for review nor undone.
		this._register(textFileService.files.onDidSave(e => this.recordUserWorkspaceChange([e.model.resource])));
		this._register(workingCopyFileService.onDidRunWorkingCopyFileOperation(e => this.recordUserWorkspaceChange(e.files.flatMap(f => f.source ? [f.source, f.target] : [f.target]))));

		this.permissionManager = this._register(new HermesPermissionManager(this.storageService));
		const stagedContentProvider = this._register(new HermesStagedContentProvider(this.activityService, this.modelService, languageService));
		this._register(textModelService.registerTextModelContentProvider(HERMES_STAGED_SCHEME, stagedContentProvider));

		const contrib = this;
		this._register(registerAction2(class RevokeHermesPermissionsAction extends Action2 {
			constructor() {
				super({
					id: HERMES_REVOKE_PERMISSIONS_COMMAND_ID,
					title: localize2('hermes.revokePermissions', "Hermes: Revoke Saved Permissions"),
					f1: true,
				});
			}

			override async run(): Promise<void> {
				await contrib.revokeSavedPermissions();
			}
		}));

		this._register(registerAction2(class ConfigureHermesApiKeyAction extends Action2 {
			constructor() {
				super({
					id: HERMES_CONFIGURE_API_KEY_COMMAND_ID,
					title: localize2('hermes.configureApiKey', "Hermes: Sign In / Configure Model API Key..."),
					f1: true,
				});
			}

			override async run(): Promise<void> {
				await contrib.configureModelApiKey();
			}
		}));

		this._register(registerAction2(class RetryHermesTaskAction extends Action2 {
			constructor() {
				super({
					id: HERMES_RETRY_LAST_TASK_COMMAND_ID,
					title: localize2('hermes.retryLastTask', "Hermes: Retry Last Failed Task"),
					f1: true,
				});
			}

			override async run(_accessor: ServicesAccessor, sessionKey?: unknown): Promise<void> {
				await contrib.retryLastFailedTask(typeof sessionKey === 'string' ? sessionKey : undefined);
			}
		}));

		this._register(registerAction2(class SwitchHermesModelAction extends Action2 {
			constructor() {
				super({
					id: HERMES_SWITCH_MODEL_COMMAND_ID,
					title: localize2('hermes.switchModel', "Hermes: Switch Model..."),
					f1: true,
				});
			}

			override async run(_accessor: ServicesAccessor, sessionKey?: unknown): Promise<void> {
				await contrib.switchHermesModel(typeof sessionKey === 'string' ? sessionKey : undefined);
			}
		}));

		this._register(registerAction2(class ConnectHermesLlmProviderAction extends Action2 {
			constructor() {
				super({
					id: HERMES_CONNECT_LLM_PROVIDER_COMMAND_ID,
					title: localize2('hermes.connectLlmProvider', "Hermes: Connect LLM Provider..."),
					f1: true,
				});
			}

			override async run(): Promise<void> {
				await openHermesProvidersEditor(contrib.editorService, contrib.instantiationService);
			}
		}));

		try {
			this.bridgeService = instantiationService.invokeFunction(accessor => accessor.get(IHermesBridgeService));
		} catch {
			this.bridgeService = undefined;
		}

		// Changes still waiting for review survive restarts. Restore them once the bridge is available,
		// because accepting or reverting them validates paths through it.
		this.restoreStagedWorkspaceChanges();
		const saveScheduler = this._register(new RunOnceScheduler(() => saveStagedChangesToStorage(this.storageService, this.activityService), 300));
		this._register(this.activityService.onDidChangeActivity(() => saveScheduler.schedule()));
		this._register(this.storageService.onWillSaveState(() => {
			if (saveScheduler.isScheduled()) {
				saveScheduler.cancel();
				saveStagedChangesToStorage(this.storageService, this.activityService);
			}
		}));

		this._statusBarEntry = this._register(statusbarService.addEntry(
			this.buildStatusBarEntry(this.hermesService.connectionState),
			'status.hermes',
			StatusbarAlignment.RIGHT,
			100
		));

		this._llmProviderStatusBarEntry = this._register(statusbarService.addEntry(
			this.buildLlmProviderStatusBarEntry(),
			'status.hermes.llmProvider',
			StatusbarAlignment.RIGHT,
			101
		));
		this._register(this.customProviderService.onDidChangeProviders(() => {
			this._llmProviderStatusBarEntry.update(this.buildLlmProviderStatusBarEntry());
		}));

		this._register(this.hermesService.onDidChangeConnectionState(state => {
			if (state !== HermesConnectionState.Connected) {
				this._gatewaySessionsByResource.clear();
			} else {
				this.syncBridgeToHermes().catch(() => undefined);
			}
			this._statusBarEntry.update(this.buildStatusBarEntry(state));
			this.chatAgentService.updateAgent(HERMES_AGENT_ID, this.buildAgentMetadata(state));
		}));

		if (this.bridgeService) {
			this.languageModelsService.deltaLanguageModelChatProviderDescriptors([{
				vendor: HERMES_VENDOR_ID,
				displayName: 'Hermes',
				configuration: undefined,
				managementCommand: undefined,
				when: undefined,
				icon: Codicon.sparkle,
			}], []);

			const provider = this._register(new HermesLanguageModelProvider(this.bridgeService));
			this._register(this.languageModelsService.registerLanguageModelProvider(HERMES_VENDOR_ID, provider));

			this.syncBridgeConfig()
				.then(() => this.languageModelsService.selectLanguageModels({ vendor: HERMES_VENDOR_ID }))
				.catch(() => undefined);

			const resyncBridge = () => {
				this.syncBridgeConfig().then(() => {
					if (this.hermesService.connectionState === HermesConnectionState.Connected) {
						return this.syncBridgeToHermes();
					}
					return undefined;
				}).catch(() => undefined);
			};
			this._register(this.configurationService.onDidChangeConfiguration(e => {
				if (
					e.affectsConfiguration(HermesConfiguration.ModelEngine) ||
					e.affectsConfiguration(HermesConfiguration.FreeModelsOnly) ||
					e.affectsConfiguration(HermesConfiguration.BridgePort) ||
					e.affectsConfiguration(HermesConfiguration.BridgeHost)
				) {
					resyncBridge();
				}
			}));
			this._register(onDidChangeHermesSecret(HermesSecretKey.ModelApiKey, this.secretStorageService, this.configurationService)(() => resyncBridge()));

			this._register(this.bridgeService.onDidProviderError(err => {
				const reason = err.isAuthRequired
					? localize('hermes.authRequiredError', "Hermes model provider requires authentication or reached its anonymous free-tier limit: {0}", err.message)
					: err.isRateLimit
						? localize('hermes.rateLimitError', "Hermes model engine hit a usage limit ({0}). Retry, configure an API key, or switch models.", err.message)
						: localize('hermes.engineError', "Hermes model engine error ({0}): {1}", err.code, err.message);

				this.notificationService.prompt(
					Severity.Warning,
					reason,
					[
						{
							label: localize('hermes.configureKeyAction', "Configure API Key"),
							run: () => {
								this.configureModelApiKey().catch(() => undefined);
							}
						},
						{
							label: localize('hermes.switchEngineAction', "Switch Model Engine"),
							run: () => {
								const current = this.configurationService.getValue<HermesModelEngine>(HermesConfiguration.ModelEngine) ?? 'primary';
								const next: HermesModelEngine = current === 'primary' ? 'secondary' : 'primary';
								this.configurationService.updateValue(HermesConfiguration.ModelEngine, next, ConfigurationTarget.USER);
							}
						},
					]
				);
			}));
		}

		this.registerHermesChatAgent();
	}

	/**
	 * The chat mode (Ask, Edit, Agent) the request was sent in. Only the Chat view has a mode picker: inline
	 * chat and terminal chat always report Ask, although they are used to change code, so they get no mode.
	 */
	private getRequestModeKind(request: IChatAgentRequest): ChatModeKind | undefined {
		if (request.location !== ChatAgentLocation.Chat) {
			return undefined;
		}
		return this.chatService.getSession(request.sessionResource)?.getRequests().find(r => r.id === request.requestId)?.modeInfo?.kind;
	}

	/**
	 * The files, selections and snippets attached to the request (#file, the editor selection, pasted
	 * code), as text for the model, so that it sees what the user pointed at. Empty when nothing is attached.
	 */
	private async buildAttachedContext(request: IChatAgentRequest): Promise<string> {
		const rootUri = this.workspaceContextService.getWorkspace().folders.at(0)?.uri;
		const describe = (uri: URI) => (rootUri && relativePath(rootUri, uri)) || uri.fsPath || uri.toString();
		const sections: string[] = [];
		let budget = 200_000;
		const add = (title: string, body: string) => {
			if (budget <= 0) {
				return;
			}
			const text = body.length > budget ? `${body.slice(0, budget)}\n[... truncated]` : body;
			budget -= text.length;
			sections.push(`### ${title}\n\`\`\`\n${text}\n\`\`\``);
		};
		const readText = async (uri: URI): Promise<string | undefined> => {
			const model = this.modelService.getModel(uri);
			if (model) {
				return model.getValue();
			}
			try {
				return (await this.fileService.readFile(uri, { limits: { size: 2 * 1024 * 1024 } })).value.toString();
			} catch {
				return undefined;
			}
		};

		for (const entry of request.variables?.variables ?? []) {
			if (entry.kind === 'implicit' && !entry.enabled) {
				continue;
			}
			if (entry.kind === 'paste') {
				add(entry.copiedFrom ? `Pasted code from ${describe(entry.copiedFrom.uri)}` : 'Pasted code', entry.code);
				continue;
			}
			if (entry.kind === 'string') {
				if (entry.value) {
					add(entry.name, entry.value);
				}
				continue;
			}
			const uri = IChatRequestVariableEntry.toUri(entry);
			if (entry.kind === 'directory') {
				if (uri) {
					sections.push(`### Attached folder: ${describe(uri)}`);
				}
				continue;
			}
			if (entry.kind !== 'file' && entry.kind !== 'implicit' && entry.kind !== 'symbol') {
				if (typeof entry.value === 'string' && entry.value) {
					add(entry.name, entry.value);
				}
				continue;
			}
			if (!uri) {
				continue;
			}
			const text = await readText(uri);
			if (text === undefined) {
				sections.push(`### ${describe(uri)}\n(could not be read)`);
				continue;
			}
			const range = isLocation(entry.value) ? entry.value.range : undefined;
			if (range) {
				const lines = text.split(/\r?\n/).slice(range.startLineNumber - 1, range.endLineNumber);
				add(`${describe(uri)}, lines ${range.startLineNumber}-${range.endLineNumber}`, lines.join('\n'));
			} else {
				add(describe(uri), text);
			}
		}
		// Inline chat in an editor: the lines the user selected (or the cursor's surroundings)
		const location = request.locationData;
		if (location?.type === ChatAgentLocation.EditorInline) {
			const documentUri = URI.revive(location.document);
			const text = await readText(documentUri);
			if (text !== undefined) {
				const range = location.wholeRange;
				const lines = text.split(/\r?\n/).slice(range.startLineNumber - 1, range.endLineNumber);
				add(`${describe(documentUri)}, lines ${range.startLineNumber}-${range.endLineNumber} (selected in the editor)`, lines.join('\n'));
			}
		}
		return sections.length > 0 ? `\n\n## Attached context\n\n${sections.join('\n\n')}` : '';
	}

	private recordUserWorkspaceChange(resources: readonly URI[]): void {
		const bridgeService = this.bridgeService;
		const rootUri = this.workspaceContextService.getWorkspace().folders.at(0)?.uri;
		if (!bridgeService || !rootUri || this._runningTurns === 0) {
			return;
		}
		const relPaths = resources
			.map(resource => relativePath(rootUri, resource))
			.filter((rel): rel is string => !!rel && !rel.startsWith('..'));
		if (relPaths.length === 0) {
			return;
		}
		this._userChangeRefresh = this._userChangeRefresh
			.then(() => bridgeService.refreshWorkspaceSnapshots(rootUri.fsPath, relPaths))
			.catch(() => undefined);
	}

	private async syncBridgeConfig(): Promise<void> {
		if (!this.bridgeService) {
			return;
		}
		const engine = this.configurationService.getValue<HermesModelEngine>(HermesConfiguration.ModelEngine) ?? 'primary';
		const freeOnly = this.configurationService.getValue<boolean>(HermesConfiguration.FreeModelsOnly) ?? true;
		const apiKey = await readHermesSecret(HermesSecretKey.ModelApiKey, this.secretStorageService, this.configurationService);
		const preferredPort = this.configurationService.getValue<number>(HermesConfiguration.BridgePort) ?? 8083;
		const bindHost = this.configurationService.getValue<string>(HermesConfiguration.BridgeHost) || '127.0.0.1';

		await this.bridgeService.configure({ engine, freeOnly, apiKey, preferredPort, bindHost });
	}

	private async syncBridgeToHermes(modelId?: string, sessionId?: string): Promise<void> {
		if (!this.bridgeService || this.hermesService.connectionState !== HermesConnectionState.Connected) {
			return;
		}
		const bridgeUrl = await this.bridgeService.getBridgeUrl();
		const cleanModel = modelId && this.customProviderService.isCustomModelIdentifier(modelId)
			? this.customProviderService.toBridgeModelId(modelId)
			: (modelId?.startsWith(`${HERMES_VENDOR_ID}/`) ? modelId.slice(HERMES_VENDOR_ID.length + 1) : modelId);
		await this.hermesService.configureModelBridge(bridgeUrl, cleanModel, sessionId);
	}

	private buildLlmProviderStatusBarEntry(): IStatusbarEntry {
		const providers = this.customProviderService.getProviders();
		const connected = providers.filter(p => p.enabled && p.connected);
		const hasError = providers.some(p => p.enabled && p.status === 'error');
		return {
			name: localize('hermes.llmProviderStatusName', "Connect LLM Provider"),
			text: connected.length > 0
				? `$(${hasError ? 'warning' : 'plug'}) LLM: ${connected.length}`
				: `$(plug) Connect LLM Provider`,
			ariaLabel: connected.length > 0
				? localize('hermes.llmProvidersAria', "{0} custom LLM provider(s) connected", connected.length)
				: localize('hermes.connectLlmProviderAria', "Connect LLM Provider"),
			tooltip: connected.length > 0
				? localize('hermes.llmProvidersTooltip', "{0} custom LLM provider(s) connected. Click to manage providers.", connected.length)
				: localize('hermes.connectLlmProviderTooltip', "Connect OpenAI, Anthropic, Gemini, Copilot, OpenRouter, DeepSeek, Groq, Ollama, Azure, or custom providers"),
			command: HERMES_CONNECT_LLM_PROVIDER_COMMAND_ID,
		};
	}

	private buildAgentMetadata(state: HermesConnectionState) {
		const isConnected = state === HermesConnectionState.Connected;
		const welcomeMessage = new MarkdownString(
			isConnected
				? localize('hermes.welcomeConnected', "Connected to Hermes at `{0}`. [Change Gateway URL](command:{1})", redactGatewayUrl(this.hermesService.gatewayUrl), HERMES_CONNECT_COMMAND_ID)
				: localize('hermes.welcomeDisconnected', "Ready to chat with Hermes free models, or [Connect to Hermes](command:{0}) for full autonomous agent mode.", HERMES_CONNECT_COMMAND_ID)
		);
		welcomeMessage.isTrusted = { enabledCommands: [HERMES_CONNECT_COMMAND_ID] };
		const hermesIconUri = getHermesIconFileUri();
		return {
			icon: hermesIconUri,
			iconDark: hermesIconUri,
			sampleRequest: localize('hermes.sampleRequest', "Inspect this project and suggest improvements"),
			isSticky: false,
			additionalWelcomeMessage: welcomeMessage,
		};
	}

	private buildStatusBarEntry(state: HermesConnectionState): IStatusbarEntry {
		switch (state) {
			case HermesConnectionState.Connected:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(sparkle) Hermes`,
					ariaLabel: localize('hermes.statusConnectedTooltip', "Hermes Connected ({0}) — Click to change URL", redactGatewayUrl(this.hermesService.gatewayUrl)),
					tooltip: localize('hermes.statusConnectedTooltip', "Hermes Connected ({0}) — Click to change URL", redactGatewayUrl(this.hermesService.gatewayUrl)),
					command: HERMES_CONNECT_COMMAND_ID,
				};
			case HermesConnectionState.Connecting:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(loading~spin) Hermes`,
					ariaLabel: localize('hermes.statusConnectingTooltip', "Connecting to Hermes ({0})...", redactGatewayUrl(this.hermesService.gatewayUrl)),
					tooltip: localize('hermes.statusConnectingTooltip', "Connecting to Hermes ({0})...", redactGatewayUrl(this.hermesService.gatewayUrl)),
					command: HERMES_CONNECT_COMMAND_ID,
				};
			case HermesConnectionState.Error:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(warning) Hermes`,
					ariaLabel: localize('hermes.statusErrorTooltip', "Hermes Connection Error: {0} — Click to connect", this.hermesService.lastError ?? 'Unknown error'),
					tooltip: localize('hermes.statusErrorTooltip', "Hermes Connection Error: {0} — Click to connect", this.hermesService.lastError ?? 'Unknown error'),
					command: HERMES_CONNECT_COMMAND_ID,
				};
			default:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(plug) Hermes`,
					ariaLabel: localize('hermes.statusDisconnectedTooltip', "Hermes Standalone Mode — Click to connect Hermes gateway"),
					tooltip: localize('hermes.statusDisconnectedTooltip', "Hermes Standalone Mode — Click to connect Hermes gateway"),
					command: HERMES_CONNECT_COMMAND_ID,
				};
		}
	}

	private registerHermesChatAgent(): void {
		const agentImpl: IChatAgentImplementation = {
			invoke: async (request, progress, history, token) => {
				this._runningTurns++;
				try {
					return await this.invokeHermesAgent(request, progress, history, token);
				} finally {
					this._runningTurns--;
				}
			},
		};

		this._register(this.chatAgentService.registerDynamicAgent(
			{
				id: HERMES_AGENT_ID,
				name: 'Hermes',
				fullName: 'Hermes Agent',
				description: localize('hermes.agentDescription', "Hermes coding agent and built-in platform models"),
				extensionId: new ExtensionIdentifier('hermes.hermes-agent'),
				extensionVersion: '1.0.0',
				extensionPublisherId: 'hermes',
				extensionDisplayName: 'Hermes Agent',
				isDefault: true,
				isDynamic: true,
				isCore: true,
				metadata: this.buildAgentMetadata(this.hermesService.connectionState),
				slashCommands: [],
				locations: [ChatAgentLocation.Chat, ChatAgentLocation.EditorInline, ChatAgentLocation.Terminal],
				modes: [ChatModeKind.Agent, ChatModeKind.Edit, ChatModeKind.Ask],
				disambiguation: [],
			},
			agentImpl
		));
	}

	private async invokeHermesAgent(
		request: IChatAgentRequest,
		progress: (parts: IChatProgress[]) => void,
		history: IChatAgentHistoryEntry[],
		token: CancellationToken
	): Promise<IChatAgentResult> {
		if (isProviderErrorMessage(request.message)) {
			this.emitProviderErrorRecovery(progress, {
				isAuthRequired: /without signing in|sign in|\/login/i.test(request.message),
				isRateLimit: /allowance|rate.?limit|refreshes/i.test(request.message),
				message: 'That text is a provider error notice, not a development task. Use the options below to sign in, switch models, or retry your last task.',
			}, request.sessionResource);
			return {};
		}
		// A new request replaces this chat's failed task, so that Retry never re-sends an older one
		this._failedTasks.delete(request.sessionResource.toString());

		// Standalone IDE Mode: when Hermes gateway isn't connected, stream directly via the built-in Hermes model bridge
		if (this.hermesService.connectionState !== HermesConnectionState.Connected) {
			return this.invokeStandaloneModel(request, progress, history, token);
		}

		const folders = this.workspaceContextService.getWorkspace().folders;
		const rootUri = folders.length > 0 ? folders[0].uri : undefined;
		const cwd = rootUri ? rootUri.fsPath : undefined;

		const sessionKey = request.sessionResource.toString();
		let sessionId = this._gatewaySessionsByResource.get(sessionKey);
		if (!sessionId) {
			sessionId = await this.hermesService.createSession(cwd);
			this._gatewaySessionsByResource.set(sessionKey, sessionId);
		}

		// Sync selected model to Hermes session before running the turn
		await this.syncBridgeToHermes(request.userSelectedModelId, sessionId).catch(() => undefined);

		const startedAt = Date.now();
		// Set once the turn below is running: Stop in the Activity view ends the chat turn too
		let stopTurn: (() => void) | undefined;
		// Stop can be pressed before the turn is running (while the snapshot and attachments are prepared)
		let stopRequested = false;
		const taskId = this.activityService.startTask(request.message, 'hermes-agent', () => {
			stopRequested = true;
			this.hermesService.interruptSession(sessionId).catch(() => undefined);
			stopTurn?.();
		}, sessionKey);
		this.viewsService.openView(HERMES_ACTIVITY_VIEW_ID, false).catch(() => undefined);

		const usePlan = shouldGenerateTaskPlan(request.message);
		const planSteps: IHermesPlanStep[] = usePlan ? buildInitialTaskPlan(request.message) : [];
		if (usePlan) {
			this.activityService.setTaskPlan(taskId, planSteps);
			this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
		}

		const liveDiffObs = observableValue<IChatMultiDiffInnerData>('hermesConnectedLiveDiff', { title: 'Staged File Changes', resources: [] });
		let multiDiffEmitted = false;
		const syncLiveMultiDiff = () => {
			const staged = this.activityService.getPendingFileChanges(taskId);
			if (staged.length === 0) {
				return;
			}
			liveDiffObs.set(buildMultiDiffInnerData(staged, rootUri), undefined);
			if (!multiDiffEmitted) {
				multiDiffEmitted = true;
				progress([{
					kind: 'multiDiffData',
					multiDiffData: liveDiffObs,
					collapsed: false,
					readOnly: false,
					toJSON: () => ({
						kind: 'multiDiffData',
						multiDiffData: liveDiffObs.get(),
						collapsed: false,
						readOnly: false,
					}),
				}]);
			}
		};

		const fileEditToolNames = new Set(['write_file', 'patch', 'edit_file', 'create_file', 'append_file', 'delete_file', 'patch_file', 'apply_patch']);
		const readOnlyToolNames = new Set(['read_file', 'list_dir', 'search_files', 'web_search', 'web_extract', 'skill_view', 'skills_list', 'clarify', 'session_search', 'memory']);
		// Hermes Agent runs its own tools, so Ask mode is enforced by undoing file changes (Read-Only Mode)
		// and by telling the agent not to make any
		const askMode = this.getRequestModeKind(request) === ChatModeKind.Ask;
		const executionMode: HermesExecutionMode = askMode ? 'readOnly' : this.getExecutionMode();
		const promptText = `${askMode ? '[Ask mode: answer the question only. Do not change files or run commands that change anything; if changes are needed, describe them and tell the user to switch to Agent mode.]\n\n' : ''}${request.message}${await this.buildAttachedContext(request)}`;
		const bridgeService = this.bridgeService;
		// Hermes Agent runs its tools itself and writes straight to the workspace. Comparing the workspace with
		// a snapshot from the start of the turn lists what the tools changed for review (Review Mode), or
		// undoes it (Read-Only Mode). The changes stay on disk, so the agent can read and build on them.
		const workspaceSnapshotPromise: Promise<string | undefined> = cwd && bridgeService && executionMode !== 'autoApply'
			? bridgeService.createWorkspaceSnapshot(cwd).catch(() => undefined)
			: Promise.resolve(undefined);
		const preEditSnapshots = new Map<string, Promise<{ relPath: string; targetUri: URI; existed: boolean; originalContent: string } | undefined>>();
		let changeCapture: Promise<void> = Promise.resolve();
		const executedCommands: Array<{ command: string; output: string; isError: boolean }> = [];

		const resolveGatewayFileTarget = (args: Record<string, unknown>): { rawPath: string; targetUri: URI; relPath: string } | undefined => {
			if (!rootUri) {
				return undefined;
			}
			const raw = args.path ?? args.file_path ?? args.target_file ?? args.file;
			if (typeof raw !== 'string' || !raw.trim()) {
				return undefined;
			}
			const cleaned = raw.trim();
			const targetUri = /^([a-zA-Z]:[\\/]|\/)/.test(cleaned)
				? URI.file(cleaned)
				: joinPath(rootUri, ...cleaned.replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean));
			const rel = relativePath(rootUri, targetUri);
			if (rel === undefined || rel.startsWith('..')) {
				return undefined;
			}
			return { rawPath: cleaned, targetUri, relPath: rel };
		};

		const captureToolChanges = async (preEdit: Promise<{ relPath: string; targetUri: URI; existed: boolean; originalContent: string } | undefined> | undefined): Promise<void> => {
			if (!rootUri) {
				return;
			}
			const snapshotId = await workspaceSnapshotPromise;
			if (snapshotId && bridgeService) {
				// Changes the user saved meanwhile are not the agent's
				await this._userChangeRefresh;
				const changes = await bridgeService.diffWorkspaceSnapshot(snapshotId, executionMode === 'readOnly');
				if (executionMode === 'readOnly') {
					if (changes.length > 0) {
						progress([{
							kind: 'warning',
							content: new MarkdownString(localize('hermes.readOnlyUndone', "Read-Only Mode: undid the agent's changes to {0}.", changes.map(c => c.filePath).join(', '))),
							isError: false,
						}]);
					}
					return;
				}
				for (const change of changes) {
					this.activityService.recordAppliedChange(taskId, change.filePath, change.operation, change.originalContent, change.proposedContent, createAppliedChangeHandlers(rootUri, this.fileService, bridgeService));
				}
			} else if (preEdit) {
				// No workspace snapshot: compare the file the tool targeted with its state at tool start
				const snap = await preEdit;
				if (!snap) {
					return;
				}
				const existsAfter = await this.fileService.exists(snap.targetUri);
				const contentAfter = existsAfter ? (await this.fileService.readFile(snap.targetUri)).value.toString() : '';
				if (existsAfter === snap.existed && contentAfter === snap.originalContent) {
					return;
				}
				if (executionMode === 'readOnly') {
					if (snap.existed) {
						await this.fileService.writeFile(snap.targetUri, VSBuffer.fromString(snap.originalContent));
					} else if (existsAfter) {
						await this.fileService.del(snap.targetUri, { recursive: true });
					}
					return;
				}
				const operation = !existsAfter ? 'delete' : snap.existed ? 'edit' : 'create';
				this.activityService.recordAppliedChange(taskId, snap.relPath, operation, snap.originalContent, contentAfter, createAppliedChangeHandlers(rootUri, this.fileService, bridgeService));
			}
			syncLiveMultiDiff();
		};

		// Give the snapshot a moment to finish, so that the first tool call is compared with the state before it
		await Promise.race([workspaceSnapshotPromise, timeout(3000)]);

		return new Promise<IChatAgentResult>((resolve) => {
			const turnStore = new DisposableStore();
			const activeToolSteps = new Map<string, string>();
			const pendingServerRequests = new Map<string, string>();
			const activeCarousels = new Map<string, ChatQuestionCarouselData>();
			const handledServerRequests = new Set<string>();
			let awaitingUserInputCount = 0;
			let streamedTextLength = 0;
			let finished = false;
			let inactivityTimer: ReturnType<typeof setTimeout> | undefined;

			const finish = (result: IChatAgentResult = {}, status: 'completed' | 'failed' | 'cancelled' = 'completed', summary?: string) => {
				if (!finished) {
					finished = true;
					if (inactivityTimer) {
						clearTimeout(inactivityTimer);
						inactivityTimer = undefined;
					}
					for (const c of activeCarousels.values()) {
						c.dismiss(undefined);
					}
					activeCarousels.clear();
					if (usePlan) {
						this.updatePlanStepState(taskId, planSteps, 'plan-analyze', 'completed');
						this.updatePlanStepState(taskId, planSteps, 'plan-implement', status === 'completed' ? 'completed' : 'failed');
						this.updatePlanStepState(taskId, planSteps, 'plan-verify', status === 'completed' ? 'completed' : 'failed', summary);
						this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, false);
					}
					this.activityService.completeTask(taskId, status, summary);
					turnStore.dispose();
					// One last capture picks up writes made after the last tool event (or when the turn ended
					// early), so that they are listed for review or undone in Read-Only Mode
					const finalCapture = changeCapture.then(() => captureToolChanges(undefined)).catch(() => undefined);
					Promise.race([finalCapture, timeout(10_000)]).finally(() => {
						workspaceSnapshotPromise
							.then(snapshotId => snapshotId ? bridgeService?.disposeWorkspaceSnapshot(snapshotId) : undefined)
							.catch(() => undefined);
						resolve(result);
					});
				}
			};

			const resetInactivityTimer = () => {
				if (inactivityTimer) {
					clearTimeout(inactivityTimer);
					inactivityTimer = undefined;
				}
				if (awaitingUserInputCount > 0 || finished) {
					return;
				}
				inactivityTimer = setTimeout(() => {
					const msg = localize('hermes.turnTimeout', "Hermes timed out waiting for a final response (120s inactivity). Please retry.");
					progress([{ kind: 'warning', content: new MarkdownString(msg), isError: true }]);
					// Stop the agent too, so that it does not go on changing files after the turn has ended
					this.hermesService.interruptSession(sessionId).catch(() => undefined);
					finish({}, 'failed', msg);
				}, 120_000);
			};
			resetInactivityTimer();

			const beginUserInputWait = () => {
				awaitingUserInputCount++;
				if (inactivityTimer) {
					clearTimeout(inactivityTimer);
					inactivityTimer = undefined;
				}
			};
			const endUserInputWait = () => {
				awaitingUserInputCount = Math.max(0, awaitingUserInputCount - 1);
				resetInactivityTimer();
			};

			turnStore.add(token.onCancellationRequested(() => {
				this.hermesService.interruptSession(sessionId).catch(() => undefined);
				finish({}, 'cancelled', 'Cancelled by user');
			}));
			stopTurn = () => finish({}, 'cancelled', 'Stopped by user');

			// The agent cannot answer once the gateway connection is gone: end the turn now
			// instead of waiting for the inactivity timeout (or forever, while a question is open)
			turnStore.add(this.hermesService.onDidChangeConnectionState(state => {
				// A reconnect also ends the turn: the gateway session is not carried over to the new connection
				if (state === HermesConnectionState.Connected || finished) {
					return;
				}
				const reason = this.hermesService.lastError;
				const msg = reason
					? localize('hermes.turnDisconnectedReason', "The connection to the Hermes gateway was lost ({0}), so this turn stopped. Reconnect and retry.", reason)
					: localize('hermes.turnDisconnected', "The connection to the Hermes gateway was lost, so this turn stopped. Reconnect and retry.");
				progress([{ kind: 'warning', content: new MarkdownString(msg), isError: true }]);
				this.rememberFailedTask(request, request.userSelectedModelId);
				finish({}, 'failed', msg);
			}));

			turnStore.add(this.hermesService.onDidReceiveServerRequest(req => {
				if (req.sessionId && req.sessionId !== sessionId) {
					return;
				}
				const reqKey = String(req.id);
				if (handledServerRequests.has(reqKey)) {
					return;
				}
				handledServerRequests.add(reqKey);

				if (req.method === 'approval') {
					const command = String(req.params.command ?? req.params.description ?? req.params.tool_name ?? 'Gateway operation');
					const description = typeof req.params.description === 'string' && req.params.description.trim()
						? req.params.description
						: 'Hermes Agent requested permission to execute this command.';
					const toolName = typeof req.params.tool_name === 'string' ? req.params.tool_name : 'terminal';
					const ruleKey = toolName === 'terminal' || toolName === 'run_command' ? extractCommandRule(command) : `${toolName}:${command.slice(0, 48)}`;
					const stepId = this.activityService.addStep(taskId, 'command', `Approval required: ${command}`);

					void (async () => {
						beginUserInputWait();
						try {
							if (usePlan) {
								this.updatePlanStepState(taskId, planSteps, 'plan-analyze', 'completed');
								this.updatePlanStepState(taskId, planSteps, 'plan-implement', 'approval_required', ruleKey);
								this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
							}
							const decision = await this.requestInlineApproval(
								progress,
								taskId,
								request.sessionResource.toString(),
								{
									category: toolName.includes('delete') ? 'delete' : 'command',
									title: `${toolName}: ${ruleKey}`,
									commandOrOperation: command,
									reason: description,
									cwd: cwd || '.',
									ruleKey,
								},
								token,
								carousel => activeCarousels.set(reqKey, carousel)
							);
							activeCarousels.delete(reqKey);
							if (usePlan) {
								this.updatePlanStepState(taskId, planSteps, 'plan-implement', decision.approved ? 'in_progress' : 'failed');
								this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
							}
							if (decision.approved) {
								await this.hermesService.respondServerRequest(req.id, {
									choice: decision.scope === 'always' ? 'always' : decision.scope === 'session' ? 'session' : 'once',
								});
								this.activityService.completeStep(taskId, stepId, `Approved (${decision.scope})`);
							} else {
								await this.hermesService.respondServerRequest(req.id, {
									choice: 'deny',
									reason: decision.feedback,
								});
								this.activityService.failStep(taskId, stepId, decision.feedback ? `Rejected: ${decision.feedback}` : 'Rejected by user');
							}
						} finally {
							activeCarousels.delete(reqKey);
							endUserInputWait();
						}
					})().catch(() => undefined);
				} else if (req.method === 'clarify') {
					const batchQuestions = Array.isArray(req.params.questions) ? req.params.questions as Array<{ qid?: unknown; question?: unknown; choices?: unknown; multi_select?: unknown }> : undefined;
					const singleQuestion = typeof req.params.question === 'string' ? req.params.question : '';
					const singleChoices = Array.isArray(req.params.choices) ? req.params.choices.map(c => String(c)) : undefined;
					const singleMulti = Boolean(req.params.multi_select);
					const stepId = this.activityService.addStep(taskId, 'plan', `Waiting for user input: ${(singleQuestion || 'Clarification').slice(0, 80)}`);

					void (async () => {
						beginUserInputWait();
						this.activityService.setTaskPhase(taskId, 'Waiting for approval');
						if (usePlan) {
							this.updatePlanStepState(taskId, planSteps, 'plan-implement', 'approval_required', 'User input');
							this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
						}
						try {
							if (batchQuestions && batchQuestions.length > 0) {
								const carousel = new ChatQuestionCarouselData(
									batchQuestions.map((q, idx) => {
										const qid = String(q.qid ?? `q_${idx}`);
										const qText = String(q.question ?? 'Please clarify');
										const qChoices = Array.isArray(q.choices) && q.choices.length > 0 ? q.choices.map(c => String(c)) : undefined;
										const qLooksLikePerm = !qChoices && /\b(allow|approve|permission|execute|run|command|terminal|confirm|proceed)\b/i.test(qText);
										const effectiveQChoices = qChoices ?? (qLooksLikePerm ? ['Allow Once', 'Allow for This Session', 'Always Allow', 'Reject'] : undefined);
										return effectiveQChoices
											? {
												id: qid,
												type: (q.multi_select ? 'multiSelect' : 'singleSelect') as 'multiSelect' | 'singleSelect',
												title: qLooksLikePerm ? localize('hermes.clarifyPermissionTitle', "Permission required") : qText,
												message: qLooksLikePerm ? new MarkdownString(qText) : undefined,
												allowFreeformInput: true,
												defaultValue: effectiveQChoices[0],
												options: effectiveQChoices.map((c, i) => ({ id: `${qid}_${i}`, label: c, value: c })),
											}
											: {
												id: qid,
												type: 'text' as const,
												title: qText,
											};
									}),
									true
								);
								activeCarousels.set(reqKey, carousel);
								progress([carousel]);
								const cancelSub = token.onCancellationRequested(() => carousel.dismiss(undefined));
								const { answers } = await carousel.completion.p;
								cancelSub.dispose();
								const mapped: Record<string, string> = {};
								if (answers) {
									for (const [k, v] of Object.entries(answers)) {
										if (typeof v === 'string') {
											mapped[k] = v;
										} else if (v && typeof v === 'object') {
											const obj = v as { selectedValue?: string; selectedValues?: string[]; freeformValue?: string };
											mapped[k] = obj.freeformValue || obj.selectedValue || (Array.isArray(obj.selectedValues) ? obj.selectedValues.join(', ') : '');
										}
									}
								}
								await this.hermesService.respondServerRequest(req.id, answers ? { answers: mapped } : {});
								this.activityService.completeStep(taskId, stepId, answers ? 'Answered by user' : 'Skipped');
							} else {
								const looksLikePermission = (!singleChoices || singleChoices.length === 0)
									&& /\b(allow|approve|permission|execute|run|command|terminal|confirm|proceed)\b/i.test(singleQuestion);
								const effectiveChoices = singleChoices && singleChoices.length > 0
									? singleChoices
									: looksLikePermission
										? ['Allow Once', 'Allow for This Session', 'Always Allow', 'Reject']
										: undefined;

								const carousel = new ChatQuestionCarouselData(
									[
										effectiveChoices
											? {
												id: 'clarify',
												type: singleMulti ? 'multiSelect' : 'singleSelect',
												title: looksLikePermission
													? localize('hermes.clarifyPermissionTitle', "Permission required")
													: localize('hermes.clarifyTitle', "Hermes needs your input"),
												message: new MarkdownString(singleQuestion || 'Please choose an option:'),
												allowFreeformInput: true,
												defaultValue: effectiveChoices[0],
												options: effectiveChoices.map((c, i) => ({ id: `opt_${i}`, label: c, value: c })),
											}
											: {
												id: 'clarify',
												type: 'text',
												title: localize('hermes.clarifyTitle', "Hermes needs your input"),
												message: new MarkdownString(singleQuestion || 'Please respond:'),
											}
									],
									true
								);
								activeCarousels.set(reqKey, carousel);
								progress([carousel]);
								const cancelSub = token.onCancellationRequested(() => carousel.dismiss(undefined));
								const { answers } = await carousel.completion.p;
								cancelSub.dispose();
								let answerStr = '';
								const raw = answers?.['clarify'];
								if (typeof raw === 'string') {
									answerStr = raw;
								} else if (raw && typeof raw === 'object') {
									const obj = raw as { selectedValue?: string; selectedValues?: string[]; freeformValue?: string };
									answerStr = obj.freeformValue?.trim() || obj.selectedValue || (Array.isArray(obj.selectedValues) ? obj.selectedValues.join(', ') : '') || '';
								}
								await this.hermesService.respondServerRequest(req.id, { answer: answerStr });
								this.activityService.completeStep(taskId, stepId, answerStr ? `User: ${answerStr}` : 'Skipped');
							}
						} finally {
							activeCarousels.delete(reqKey);
							this.activityService.setTaskPhase(taskId, 'Running');
							if (usePlan) {
								this.updatePlanStepState(taskId, planSteps, 'plan-implement', 'in_progress');
								this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
							}
							endUserInputWait();
						}
					})().catch(() => undefined);
				} else if (req.method === 'sudo' || req.method === 'secret') {
					const promptText = String(req.params.prompt ?? req.params.command ?? req.params.env_var ?? 'Authentication required');
					const stepId = this.activityService.addStep(taskId, 'command', `Input required: ${req.method}`);
					void (async () => {
						beginUserInputWait();
						this.activityService.setTaskPhase(taskId, 'Waiting for approval');
						try {
							const carousel = new ChatQuestionCarouselData(
								[{
									id: 'secret',
									type: 'text',
									password: true,
									title: req.method === 'sudo' ? localize('hermes.sudoTitle', "Sudo password required") : localize('hermes.secretTitle', "Secret input required"),
									message: new MarkdownString(`\`${promptText}\``),
								}],
								true
							);
							activeCarousels.set(reqKey, carousel);
							progress([carousel]);
							const cancelSub = token.onCancellationRequested(() => carousel.dismiss(undefined));
							const { answers } = await carousel.completion.p;
							cancelSub.dispose();
							const val = typeof answers?.['secret'] === 'string' ? answers['secret'] : '';
							await this.hermesService.respondServerRequest(req.id, { value: val });
							this.activityService.completeStep(taskId, stepId, val ? 'Submitted' : 'Skipped');
						} finally {
							activeCarousels.delete(reqKey);
							this.activityService.setTaskPhase(taskId, 'Running');
							endUserInputWait();
						}
					})().catch(() => undefined);
				}
			}));

			turnStore.add(this.hermesService.onDidReceiveRequestCancel(cancel => {
				const reqKey = String(cancel.id);
				const carousel = activeCarousels.get(reqKey);
				if (carousel) {
					activeCarousels.delete(reqKey);
					carousel.dismiss(undefined);
				}
				const changeId = pendingServerRequests.get(reqKey);
				if (changeId) {
					pendingServerRequests.delete(reqKey);
					void this.activityService.rejectChange(changeId);
				}
			}));

			turnStore.add(this.hermesService.onDidReceiveEvent(ev => {
				if (ev.sessionId && ev.sessionId !== sessionId) {
					return;
				}
				resetInactivityTimer();
				const text = typeof ev.payload.text === 'string'
					? ev.payload.text
					: (typeof ev.payload.delta === 'string'
						? ev.payload.delta
						: (typeof ev.payload.content === 'string' ? ev.payload.content : ''));

				switch (ev.type) {
					case 'reasoning.delta':
					case 'thinking.delta':
						this.activityService.setTaskPhase(taskId, 'Thinking');
						if (text) {
							progress([{ kind: 'thinking', value: text }]);
						}
						break;
					case 'message.interim':
						this.activityService.setTaskPhase(taskId, 'Running');
						if (text && !ev.payload.already_streamed) {
							streamedTextLength += text.length;
							progress([{ kind: 'markdownContent', content: new MarkdownString(`${text}\n\n`) }]);
						}
						break;
					case 'message.delta':
						this.activityService.setTaskPhase(taskId, 'Running');
						if (text) {
							streamedTextLength += text.length;
							progress([{ kind: 'markdownContent', content: new MarkdownString(text) }]);
						}
						break;
					case 'tool.start': {
						const toolName = String(ev.payload.name ?? ev.payload.tool_name ?? 'tool');
						const toolId = String(ev.payload.tool_id ?? ev.payload.id ?? `${toolName}-${Date.now()}`);
						const args = (ev.payload.args && typeof ev.payload.args === 'object') ? ev.payload.args as Record<string, unknown> : {};
						this.activityService.setTaskPhase(taskId, 'Tool execution');
						if (usePlan) {
							this.updatePlanStepState(taskId, planSteps, 'plan-analyze', 'completed');
							this.updatePlanStepState(taskId, planSteps, 'plan-implement', 'in_progress');
							this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
						}

						if (fileEditToolNames.has(toolName) && executionMode !== 'autoApply') {
							const targetInfo = resolveGatewayFileTarget(args);
							if (targetInfo) {
								preEditSnapshots.set(toolId, (async () => {
									const existed = await this.fileService.exists(targetInfo.targetUri);
									const originalContent = existed
										? (await this.fileService.readFile(targetInfo.targetUri)).value.toString()
										: '';
									return { relPath: targetInfo.relPath, targetUri: targetInfo.targetUri, existed, originalContent };
								})().catch(() => undefined));
							}
						}

						if (toolName === 'skill_view') {
							const skillName = String(args.name ?? ev.payload.context ?? 'skill');
							this.activityService.recordSkillUsage(taskId, skillName, 'loading', 'Reading skill instructions');
							const stepId = this.activityService.addStep(taskId, 'read', `Loading skill: ${skillName}`, { detail: 'Reading skill instructions' });
							activeToolSteps.set(toolId, stepId);
						} else if (toolName === 'skills_list') {
							const stepId = this.activityService.addStep(taskId, 'inspect', 'Discovering available skills');
							activeToolSteps.set(toolId, stepId);
						} else if (toolName === 'skill_manage') {
							const action = String(args.action ?? 'create');
							const skillName = String(args.name ?? 'new-skill');
							const category = typeof args.category === 'string' ? args.category : undefined;
							const rawContent = typeof args.content === 'string' ? args.content : '';
							const parsed = rawContent ? parseSkillFrontmatter(rawContent) : undefined;
							if (action === 'create' || action === 'edit' || action === 'patch') {
								this.activityService.recordSkillCreation(taskId, skillName, action === 'create' ? 'creating' : 'saving', {
									description: parsed?.description,
									category,
								});
							}
							const stepId = this.activityService.addStep(taskId, action === 'delete' ? 'delete' : 'create', `${action === 'create' ? 'Creating' : 'Updating'} skill: ${skillName}`);
							activeToolSteps.set(toolId, stepId);
						} else {
							const ctx = typeof ev.payload.context === 'string' && ev.payload.context ? ` (${ev.payload.context})` : '';
							const stepKind: HermesActivityStepKind =
								toolName === 'read_file' ? 'read'
									: toolName === 'write_file' ? 'create'
										: toolName === 'patch' || toolName === 'edit_file' ? 'edit'
											: toolName === 'search_files' || toolName === 'web_search' ? 'search'
												: toolName === 'delegate_task' ? 'plan'
													: 'command';
							const stepId = this.activityService.addStep(taskId, stepKind, `Running ${toolName}${ctx}`);
							activeToolSteps.set(toolId, stepId);
						}

						progress([{
							kind: 'progressMessage',
							id: `hermes-tool-${toolId}`,
							shimmer: true,
							content: new MarkdownString(localize('hermes.toolRunning', "Running `{0}`...", toolName)),
						}]);
						break;
					}
					case 'tool.complete': {
						const toolName = String(ev.payload.name ?? ev.payload.tool_name ?? 'tool');
						const toolId = String(ev.payload.tool_id ?? ev.payload.id ?? toolName);
						const args = (ev.payload.args && typeof ev.payload.args === 'object') ? ev.payload.args as Record<string, unknown> : {};
						const summary = typeof ev.payload.summary === 'string' ? ` — ${ev.payload.summary}` : '';
						const stepId = activeToolSteps.get(toolId);
						activeToolSteps.delete(toolId);

						let resultObj: Record<string, unknown> | undefined;
						if (ev.payload.result && typeof ev.payload.result === 'object') {
							resultObj = ev.payload.result as Record<string, unknown>;
						} else if (typeof ev.payload.result === 'string') {
							try {
								const parsed = JSON.parse(ev.payload.result);
								if (parsed && typeof parsed === 'object') {
									resultObj = parsed as Record<string, unknown>;
								}
							} catch {
								// non-JSON result
							}
						}
						const explicitFailure = resultObj && 'success' in resultObj && resultObj.success === false;
						const errText = explicitFailure ? String(resultObj?.error ?? resultObj?.message ?? 'Tool failed') : undefined;

						if (toolName === 'terminal' || toolName === 'run_command') {
							executedCommands.push({
								command: String(args.command ?? ev.payload.context ?? toolName),
								output: typeof ev.payload.summary === 'string' ? ev.payload.summary : (explicitFailure ? (errText ?? 'Failed') : 'Completed'),
								isError: Boolean(explicitFailure),
							});
						}

						const preEdit = preEditSnapshots.get(toolId);
						preEditSnapshots.delete(toolId);
						if (executionMode !== 'autoApply' && (preEdit || !readOnlyToolNames.has(toolName))) {
							// Tools can change files even when they report a failure, so every write-capable tool is checked
							changeCapture = changeCapture.then(() => captureToolChanges(preEdit)).catch(() => undefined);
						}

						if (toolName === 'skill_view') {
							const skillName = String(args.name ?? ev.payload.context ?? 'skill');
							this.activityService.recordSkillUsage(
								taskId,
								skillName,
								explicitFailure ? 'failed' : 'completed',
								explicitFailure ? errText : 'Skill instructions loaded & executed'
							);
							if (stepId) {
								if (explicitFailure) {
									this.activityService.failStep(taskId, stepId, errText);
								} else {
									this.activityService.completeStep(taskId, stepId, `Using skill: ${skillName} — completed`);
								}
							}
						} else if (toolName === 'skill_manage') {
							const action = String(args.action ?? 'create');
							const skillName = String(args.name ?? 'new-skill');
							const savedPath = typeof resultObj?.path === 'string' ? resultObj.path : undefined;
							if (action === 'create' || action === 'edit' || action === 'patch') {
								if (explicitFailure) {
									this.activityService.recordSkillCreation(taskId, skillName, 'failed', { error: errText });
								} else {
									this.activityService.recordSkillCreation(taskId, skillName, action === 'create' ? 'saved' : 'updated', { path: savedPath });
								}
							}
							if (stepId) {
								if (explicitFailure) {
									this.activityService.failStep(taskId, stepId, errText);
								} else {
									this.activityService.completeStep(taskId, stepId, savedPath ? `Saved at ${savedPath}` : 'Saved successfully');
								}
							}
						} else if (stepId) {
							if (explicitFailure) {
								this.activityService.failStep(taskId, stepId, errText);
							} else {
								this.activityService.completeStep(taskId, stepId, typeof ev.payload.summary === 'string' ? ev.payload.summary : undefined);
							}
						}

						progress([{
							kind: 'progressMessage',
							id: `hermes-tool-${toolId}`,
							shimmer: false,
							content: new MarkdownString(localize('hermes.toolDone', "Completed `{0}`{1}", toolName, summary)),
						}]);
						break;
					}
					case 'error': {
						const errMsg = String(ev.payload.message ?? 'Unknown Hermes error');
						this.rememberFailedTask(request, request.userSelectedModelId);
						const classified = classifyClientProviderError(errMsg);
						this.emitProviderErrorRecovery(progress, classified, request.sessionResource);
						finish({}, 'failed', classified.message);
						break;
					}
					case 'message.complete': {
						const statusStr = typeof ev.payload.status === 'string' ? ev.payload.status : 'completed';
						const errStr = typeof ev.payload.error === 'string' ? ev.payload.error : '';
						void changeCapture.then(() => {
							if (statusStr === 'failed' || errStr) {
								const errMsg = errStr || localize('hermes.completeFailed', "Hermes agent failed to generate a response.");
								this.rememberFailedTask(request, request.userSelectedModelId);
								const classified = classifyClientProviderError(errMsg);
								this.emitProviderErrorRecovery(progress, classified, request.sessionResource);
								finish({}, 'failed', classified.message);
								return;
							}
							if (text.trim().length > 0 && streamedTextLength === 0) {
								streamedTextLength += text.length;
								progress([{ kind: 'markdownContent', content: new MarkdownString(text) }]);
							}
							const stagedForTask = this.activityService.getPendingFileChanges(taskId);
							if (stagedForTask.length > 0) {
								syncLiveMultiDiff();
							}
							if (usePlan && (stagedForTask.length > 0 || executedCommands.length > 0)) {
								const summaryMd = this.buildFinalTaskSummaryMarkdown({
									taskOutcome: 'completed',
									elapsedMs: Date.now() - startedAt,
									stagedChanges: stagedForTask,
									executedCommands,
									rootUri,
									includeHeader: streamedTextLength === 0,
								});
								if (summaryMd) {
									const md = new MarkdownString(summaryMd);
									md.isTrusted = true;
									progress([{ kind: 'markdownContent', content: md }]);
									streamedTextLength += summaryMd.length;
								}
							}
							if (streamedTextLength === 0) {
								const noReplyMsg = localize('hermes.emptyFinalReply', "Hermes finished processing without returning a final answer. Please retry or check your model configuration.");
								progress([{ kind: 'warning', content: new MarkdownString(noReplyMsg), isError: true }]);
								finish({}, 'failed', noReplyMsg);
								return;
							}
							finish({}, 'completed');
						});
						break;
					}
				}
			}));

			// Stopped or cancelled while the turn was being prepared: do not send the prompt at all
			if (stopRequested) {
				finish({}, 'cancelled', 'Stopped by user');
				return;
			}
			if (token.isCancellationRequested) {
				finish({}, 'cancelled', 'Cancelled by user');
				return;
			}
			this.hermesService.submitPrompt(sessionId, promptText).catch(err => {
				const errMsg = err instanceof Error ? err.message : String(err);
				progress([{ kind: 'warning', content: new MarkdownString(errMsg), isError: true }]);
				finish({}, 'failed', errMsg);
			});
		});
	}

	private async invokeStandaloneModel(
		request: IChatAgentRequest,
		progress: (parts: IChatProgress[]) => void,
		history: IChatAgentHistoryEntry[],
		token: CancellationToken
	): Promise<IChatAgentResult> {
		let modelId = request.userSelectedModelId;
		if (!modelId) {
			const preferred = this.customProviderService.getPreferredDefaultModel();
			if (preferred) {
				modelId = preferred;
			} else {
				const available = await this.languageModelsService.selectLanguageModels({ vendor: HERMES_VENDOR_ID });
				modelId = available[0];
			}
		}

		if (!modelId) {
			const md = new MarkdownString(
				localize('hermes.notConnected', "No Hermes models loaded yet. [Connect to Hermes](command:{0}) or check your internet connection.", HERMES_CONNECT_COMMAND_ID)
			);
			md.isTrusted = { enabledCommands: [HERMES_CONNECT_COMMAND_ID] };
			progress([{ kind: 'markdownContent', content: md }]);
			return {};
		}

		// Models without native function calling get the tools described in the system prompt and write
		// their tool calls as text, which is parsed here.
		const customCaps = this.customProviderService.getCapabilitiesForIdentifier(modelId);
		let useTextTools = (customCaps !== undefined && !customCaps.supportsTools)
			|| this.languageModelsService.lookupLanguageModel(modelId)?.capabilities?.toolCalling === false;
		if (customCaps && !customCaps.supportsTools) {
			progress([{
				kind: 'warning',
				content: new MarkdownString(localize('hermes.customNoTools', "Note: The selected model from {0} does not advertise native tool calling. Hermes will describe its tools in the prompt and read tool calls from the reply instead.", customCaps.providerName)),
				isError: false,
			}]);
		}

		const linkedCts = new CancellationTokenSource(token);
		const startedAt = Date.now();
		const conversationId = request.sessionResource.toString();
		const taskId = this.activityService.startTask(request.message, modelId, () => linkedCts.cancel(), conversationId);
		this.viewsService.openView(HERMES_ACTIVITY_VIEW_ID, false).catch(() => undefined);

		const usePlan = shouldGenerateTaskPlan(request.message);
		const planSteps: IHermesPlanStep[] = usePlan ? buildInitialTaskPlan(request.message) : [];
		if (usePlan) {
			this.activityService.setTaskPlan(taskId, planSteps);
			this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
		}

		// Ask mode answers questions: the model only gets the tools that read the workspace
		const askMode = this.getRequestModeKind(request) === ChatModeKind.Ask;
		const executionMode: HermesExecutionMode = askMode ? 'readOnly' : this.getExecutionMode();
		const toolDefinitions = askMode ? HERMES_WORKSPACE_READ_TOOLS : HERMES_WORKSPACE_TOOLS;
		const toolSchemas = askMode ? HERMES_WORKSPACE_READ_TOOL_SCHEMAS : HERMES_WORKSPACE_TOOL_SCHEMAS;
		const ctxStepId = this.activityService.addStep(taskId, 'inspect', localize('hermes.activity.workspace', "Analyzing workspace structure"));
		const workspacePrompt = await buildWorkspaceSystemPrompt(this.workspaceContextService, this.fileService, executionMode);
		const systemPrompt = askMode
			? `${workspacePrompt}\n\nASK MODE: the user is asking a question. Answer it. Only list_dir, read_file and search_files are available in this mode: do not change files or run commands. If the request needs changes, explain them and tell the user to switch to Agent mode.`
			: workspacePrompt;
		const attachedContext = await this.buildAttachedContext(request);
		this.activityService.completeStep(taskId, ctxStepId);
		if (usePlan) {
			this.updatePlanStepState(taskId, planSteps, 'plan-analyze', 'completed');
			this.updatePlanStepState(taskId, planSteps, 'plan-implement', 'in_progress');
			this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
		}

		const buildSystemMessage = (): IChatMessage => ({
			role: ChatMessageRole.System,
			content: [{
				type: 'text',
				value: useTextTools ? `${systemPrompt}\n\n${buildHermesTextToolInstructions(toolSchemas)}` : systemPrompt,
			}],
		});
		const messages: IChatMessage[] = [
			buildSystemMessage(),
			...history.flatMap(entry => [
				{ role: ChatMessageRole.User, content: [{ type: 'text' as const, value: entry.request.message }] },
				{
					role: ChatMessageRole.Assistant,
					content: [{
						type: 'text' as const,
						value: entry.response
							.filter(part => part.kind === 'markdownContent')
							.map(part => (part as { content: { value: string } }).content.value)
							.join('')
					}]
				},
			]),
			{ role: ChatMessageRole.User, content: [{ type: 'text' as const, value: `${request.message}${attachedContext}` }] },
		];

		let taskOutcome: 'completed' | 'failed' | 'cancelled' = 'completed';
		let taskSummary: string | undefined;
		let totalResponseChars = 0;
		const executedCommands: Array<{ command: string; output: string; isError: boolean }> = [];
		const folders = this.workspaceContextService.getWorkspace().folders;
		const rootUri = folders.length > 0 ? folders[0].uri : undefined;
		const liveDiffObs = observableValue<IChatMultiDiffInnerData>('hermesLiveDiff', { title: 'File Changes', resources: [] });
		let multiDiffEmitted = false;

		const syncLiveMultiDiff = () => {
			const changed = this.activityService.getPendingFileChanges(taskId);
			if (changed.length === 0) {
				return;
			}
			liveDiffObs.set(buildMultiDiffInnerData(changed, rootUri), undefined);
			if (!multiDiffEmitted) {
				multiDiffEmitted = true;
				progress([{
					kind: 'multiDiffData',
					multiDiffData: liveDiffObs,
					collapsed: false,
					readOnly: false,
					toJSON: () => ({
						kind: 'multiDiffData',
						multiDiffData: liveDiffObs.get(),
						collapsed: false,
						readOnly: false,
					}),
				}]);
			}
		};

		try {
			// Large documents are written in several create/append steps, so allow plenty of tool rounds
			const maxToolTurns = 40;
			let switchedToTextTools = false;
			let reachedTurnLimit = true;
			for (let turn = 0; turn < maxToolTurns; turn++) {
				if (linkedCts.token.isCancellationRequested) {
					taskOutcome = 'cancelled';
					reachedTurnLimit = false;
					break;
				}

				this.activityService.setTaskPhase(taskId, turn === 0 ? 'Planning' : 'Running');
				const modelStepId = this.activityService.addStep(
					taskId,
					'plan',
					turn === 0
						? localize('hermes.activity.planning', "Planning response with model")
						: localize('hermes.activity.continuing', "Analyzing tool results (step {0})", turn + 1)
				);

				let turnText = '';
				const toolCalls: IChatResponseToolUsePart[] = [];
				// Tool markup in the reply text is hidden from the chat; the calls are shown as progress instead
				const displayFilter = new HermesToolBlockStreamFilter();
				const showText = (text: string) => {
					if (text) {
						totalResponseChars += text.length;
						progress([{ kind: 'markdownContent', content: new MarkdownString(text) }]);
					}
				};
				try {
					const response = await this.languageModelsService.sendChatRequest(
						modelId,
						undefined,
						messages,
						useTextTools ? {} : { tools: toolDefinitions },
						linkedCts.token
					);
					for await (const part of response.stream) {
						const items = Array.isArray(part) ? part : [part];
						for (const item of items) {
							if (item.type === 'text' && item.value) {
								turnText += item.value;
								showText(displayFilter.push(item.value));
							} else if (item.type === 'tool_use') {
								toolCalls.push(item);
							}
						}
					}
					await response.result;
				} catch (err) {
					if (!useTextTools && !switchedToTextTools && !turnText && toolCalls.length === 0 && isToolsUnsupportedError(err)) {
						// The model refused native tools: describe them in the prompt and read the calls from the reply text
						useTextTools = true;
						switchedToTextTools = true;
						messages[0] = buildSystemMessage();
						this.activityService.completeStep(taskId, modelStepId, localize('hermes.activity.textTools', "Model has no native tool calling; retrying with text tool calls"));
						turn--;
						continue;
					}
					throw err;
				}
				showText(displayFilter.flush());
				this.activityService.completeStep(taskId, modelStepId);

				// Tool calls written in the reply text, by models without native tool calling or that fall back to it
				let assistantText = turnText;
				let parseErrors: string[] = [];
				if (toolCalls.length === 0) {
					const parsed = parseHermesTextToolCalls(turnText, HERMES_WORKSPACE_TOOL_SCHEMAS);
					parseErrors = parsed.errors;
					parsed.calls.forEach((call, index) => toolCalls.push({
						type: 'tool_use',
						name: call.name,
						toolCallId: `hermes_text_${turn}_${index}`,
						parameters: call.arguments,
					}));
					if (!useTextTools) {
						assistantText = parsed.text;
					}
				}
				if (toolCalls.length === 0 && parseErrors.length === 0) {
					reachedTurnLimit = false;
					break;
				}

				// Text tool calls are replayed as text; native ones as tool_use parts with tool_result answers
				messages.push({
					role: ChatMessageRole.Assistant,
					content: useTextTools
						? [{ type: 'text', value: turnText }]
						: [...(assistantText.trim() ? [{ type: 'text' as const, value: assistantText }] : []), ...toolCalls],
				});

				const textResults: string[] = [];
				for (const tc of toolCalls) {
					if (linkedCts.token.isCancellationRequested) {
						taskOutcome = 'cancelled';
						break;
					}
					const params = (tc.parameters && typeof tc.parameters === 'object') ? tc.parameters as Record<string, unknown> : {};
					const toolName = normalizeWorkspaceToolName(tc.name);
					const activityInfo = this.describeToolActivity(toolName, params);
					this.activityService.setTaskPhase(
						taskId,
						toolName === 'read_file' || toolName === 'list_dir' || toolName === 'search_files'
							? 'Reading files'
							: toolName === 'create_file' || toolName === 'append_file'
								? 'Creating files'
								: toolName === 'edit_file' || toolName === 'patch_file' || toolName === 'rename_file' || toolName === 'delete_file'
									? 'Reviewing changes'
									: 'Tool execution'
					);
					const stepId = this.activityService.addStep(taskId, activityInfo.kind, activityInfo.label, {
						filePath: activityInfo.filePath,
					});

					progress([{
						kind: 'progressMessage',
						id: `hermes-tool-${tc.toolCallId}`,
						shimmer: true,
						content: new MarkdownString(activityInfo.label),
					}]);

					const res = await executeWorkspaceTool(
						tc.name,
						params,
						this.workspaceContextService,
						this.fileService,
						this.bridgeService,
						{
							activityService: this.activityService,
							taskId,
							executionMode,
							readToolsOnly: askMode,
							requestApproval: async req => {
								if (usePlan) {
									this.updatePlanStepState(taskId, planSteps, 'plan-implement', 'approval_required', req.title);
									this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
								}
								const decision = await this.requestInlineApproval(progress, taskId, conversationId, req, linkedCts.token);
								if (usePlan) {
									this.updatePlanStepState(taskId, planSteps, 'plan-implement', decision.approved ? 'in_progress' : 'failed');
									this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, true);
								}
								return decision;
							},
						},
					);

					if (toolName === 'run_command') {
						executedCommands.push({
							command: String(params.command ?? params.cmd ?? ''),
							output: res.output.split('\n')[0],
							isError: Boolean(res.isError),
						});
					}

					if (res.isError) {
						this.activityService.failStep(taskId, stepId, res.output.split('\n')[0]);
					} else {
						this.activityService.completeStep(taskId, stepId, res.output.split('\n')[0]);
					}

					progress([{
						kind: 'progressMessage',
						id: `hermes-tool-${tc.toolCallId}`,
						shimmer: false,
						content: new MarkdownString(this.describeToolResult(tc.name, res)),
					}]);

					if (res.changes && res.changes.length > 0) {
						syncLiveMultiDiff();
					}

					if (useTextTools) {
						textResults.push(`[${res.isError ? 'tool error' : 'tool result'}: ${tc.name}]\n${res.output}`);
					} else {
						messages.push({
							role: ChatMessageRole.User,
							content: [{
								type: 'tool_result',
								toolCallId: tc.toolCallId,
								value: [{ type: 'text', value: res.output }],
								isError: res.isError,
							}],
						});
					}
				}
				if (parseErrors.length > 0) {
					textResults.push(`[tool error]\n${parseErrors.join('\n')}`);
				}
				if (textResults.length > 0) {
					messages.push({ role: ChatMessageRole.User, content: [{ type: 'text', value: textResults.join('\n\n') }] });
				}
				if (taskOutcome === 'cancelled') {
					reachedTurnLimit = false;
					break;
				}
			}

			if (reachedTurnLimit) {
				progress([{
					kind: 'warning',
					content: new MarkdownString(localize('hermes.toolTurnLimit', "Hermes stopped after {0} tool steps. Ask it to continue if the task is not finished yet.", maxToolTurns)),
					isError: false,
				}]);
			}

			if (usePlan) {
				this.updatePlanStepState(taskId, planSteps, 'plan-implement', taskOutcome === 'cancelled' ? 'failed' : 'completed');
				this.updatePlanStepState(taskId, planSteps, 'plan-verify', taskOutcome === 'cancelled' ? 'failed' : 'completed');
				this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, false);
			}

			const changedForTask = this.activityService.getPendingFileChanges(taskId);
			if (changedForTask.length > 0) {
				syncLiveMultiDiff();
			}

			// Judge an empty reply before the summary is added, since the summary itself is output
			const producedNothing = totalResponseChars === 0 && changedForTask.length === 0 && executedCommands.length === 0 && taskOutcome !== 'cancelled';
			if (!producedNothing && (totalResponseChars === 0 || (usePlan && changedForTask.length > 0))) {
				const summaryMd = this.buildFinalTaskSummaryMarkdown({
					taskOutcome,
					elapsedMs: Date.now() - startedAt,
					stagedChanges: changedForTask,
					executedCommands,
					rootUri,
					includeHeader: totalResponseChars === 0,
				});
				if (summaryMd) {
					const md = new MarkdownString(summaryMd);
					md.isTrusted = true;
					progress([{ kind: 'markdownContent', content: md }]);
					totalResponseChars += summaryMd.length;
				}
			}

			if (producedNothing) {
				const fallbackMsg = localize('hermes.emptyStandaloneReply', "Hermes finished processing without generating a response. Please retry.");
				progress([{ kind: 'warning', content: new MarkdownString(fallbackMsg), isError: true }]);
				taskOutcome = 'failed';
				taskSummary = fallbackMsg;
			}
		} catch (err) {
			// Stop is not an error: no error message, sign-in or retry links
			const cancelled = linkedCts.token.isCancellationRequested;
			const classified = classifyClientProviderError(err);
			taskOutcome = cancelled ? 'cancelled' : 'failed';
			taskSummary = cancelled ? 'Stopped by user' : classified.message;
			if (usePlan) {
				this.updatePlanStepState(taskId, planSteps, 'plan-verify', 'failed', taskSummary);
				this.emitTaskPlanProgress(progress, taskId, planSteps, startedAt, false);
			}
			if (!cancelled) {
				this.rememberFailedTask(request, modelId);
				this.emitProviderErrorRecovery(progress, classified, request.sessionResource);
			}
		} finally {
			this.activityService.completeTask(taskId, taskOutcome, taskSummary);
			linkedCts.dispose();
		}

		return {};
	}

	private describeToolResult(name: string, res: IWorkspaceToolResult): string {
		if (res.isError) {
			return localize('hermes.toolFailed', "Failed `{0}`: {1}", name, res.output.split('\n')[0]);
		}
		const changes = res.changes ?? [];
		if (changes.length === 1) {
			const change = changes[0];
			return localize('hermes.toolSaved', "Saved `{0}` (`+{1}` / `-{2}`)", change.renameTo || change.filePath, change.addedCount, change.removedCount);
		}
		if (changes.length > 1) {
			return localize('hermes.toolSavedMany', "Saved changes to {0} files", changes.length);
		}
		return localize('hermes.toolCompleted', "Completed `{0}`: {1}", name, res.output.split('\n')[0]);
	}

	private async requestInlineApproval(
		progress: (parts: IChatProgress[]) => void,
		taskId: string,
		conversationId: string,
		req: IHermesToolApprovalRequest,
		token: CancellationToken,
		onCreatedCarousel?: (carousel: ChatQuestionCarouselData) => void,
	): Promise<{ approved: boolean; feedback?: string; scope: 'once' | 'session' | 'always' | 'deny' }> {
		const existingScope = this.permissionManager.isAllowed(req.ruleKey, conversationId);
		if (existingScope) {
			return { approved: true, scope: existingScope };
		}

		this.activityService.setTaskPhase(taskId, 'Waiting for approval');
		const carousel = new ChatQuestionCarouselData(
			[
				{
					id: 'approval',
					type: 'singleSelect',
					title: localize('hermes.approvalTitle', "Permission required — Allow {0}?", req.title),
					message: new MarkdownString(`**Reason:** ${req.reason}  \n**Working Directory:** \`${req.cwd}\``),
					context: req.commandOrOperation,
					allowFreeformInput: true,
					defaultValue: 'once',
					options: [
						{ id: 'once', label: localize('hermes.allowOnce', "Allow Once"), value: 'once' },
						{ id: 'session', label: localize('hermes.allowSession', "Allow for This Session ('{0}')", req.ruleKey), value: 'session' },
						{ id: 'always', label: localize('hermes.allowAlways', "Always Allow ('{0}')", req.ruleKey), value: 'always' },
						{ id: 'reject', label: localize('hermes.rejectOption', "Reject (tell agent what to do instead)"), value: 'reject' },
					],
				},
			],
			true,
		);
		onCreatedCarousel?.(carousel);
		progress([carousel]);

		const cancelSub = token.onCancellationRequested(() => carousel.dismiss(undefined));
		try {
			const { answers } = await carousel.completion.p;
			this.activityService.setTaskPhase(taskId, 'Running');
			if (!answers || !answers['approval']) {
				return { approved: false, scope: 'deny' };
			}
			const ans = answers['approval'] as { selectedValue?: string; freeformValue?: string };
			const selected = ans.selectedValue ?? 'reject';
			const freeform = typeof ans.freeformValue === 'string' ? ans.freeformValue.trim() : undefined;
			if (selected === 'once') {
				return { approved: true, scope: 'once' };
			}
			if (selected === 'session') {
				this.permissionManager.grantPermission(req.ruleKey, 'session', req.category, conversationId);
				return { approved: true, scope: 'session' };
			}
			if (selected === 'always') {
				this.permissionManager.grantPermission(req.ruleKey, 'always', req.category, conversationId);
				return { approved: true, scope: 'always' };
			}
			return { approved: false, scope: 'deny', feedback: freeform || (selected !== 'reject' ? selected : undefined) };
		} finally {
			cancelSub.dispose();
		}
	}

	private updatePlanStepState(
		taskId: string,
		steps: IHermesPlanStep[],
		stepId: string,
		status: IHermesPlanStep['status'],
		detail?: string
	): void {
		const step = steps.find(s => s.id === stepId);
		if (step) {
			step.status = status;
			if (detail !== undefined) {
				step.detail = detail;
			}
		}
		this.activityService.updatePlanStep(taskId, stepId, status, detail);
	}

	private emitTaskPlanProgress(
		progress: (parts: IChatProgress[]) => void,
		taskId: string,
		steps: readonly IHermesPlanStep[],
		startedAt: number,
		shimmer: boolean
	): void {
		const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
		const lines = steps.map(s => {
			const icon = s.status === 'completed' ? '✓'
				: s.status === 'in_progress' ? '◐'
					: s.status === 'approval_required' ? '⚠'
						: s.status === 'failed' ? '✕'
							: '○';
			return `${icon} ${s.title}${s.detail ? ` (${s.detail})` : ''}`;
		});
		progress([{
			kind: 'progressMessage',
			id: `hermes-plan-${taskId}`,
			shimmer,
			content: new MarkdownString(`**Execution Plan** (${elapsedSec}s)\n\n${lines.join('  \n')}`),
		}]);
	}

	private buildFinalTaskSummaryMarkdown(opts: {
		taskOutcome: 'completed' | 'failed' | 'cancelled';
		elapsedMs: number;
		stagedChanges: readonly IHermesPendingChange[];
		executedCommands: ReadonlyArray<{ command: string; output: string; isError: boolean }>;
		rootUri: URI | undefined;
		includeHeader: boolean;
	}): string {
		const sec = (opts.elapsedMs / 1000).toFixed(1);
		const statusLabel = opts.taskOutcome === 'cancelled'
			? 'Cancelled'
			: opts.taskOutcome === 'failed'
				? 'Failed'
				: opts.stagedChanges.length > 0
					? 'Completed (Changes Ready for Review)'
					: 'Completed';
		const parts: string[] = [];
		if (opts.includeHeader) {
			parts.push(`### Task Summary — ${statusLabel} (${sec}s)`);
		}
		if (opts.stagedChanges.length > 0) {
			const totalAdd = opts.stagedChanges.reduce((s, c) => s + c.addedCount, 0);
			const totalDel = opts.stagedChanges.reduce((s, c) => s + c.removedCount, 0);
			parts.push(`**Changed Files (${opts.stagedChanges.length} files, \`+${totalAdd}\` / \`-${totalDel}\`), saved in the workspace and listed under Files with changes:**`);
			for (const ch of opts.stagedChanges) {
				const target = opts.rootUri ? joinPath(opts.rootUri, ch.renameTo || ch.filePath).toString() : ch.filePath;
				parts.push(`- \`${ch.operation.toUpperCase()}\` [${ch.filePath}](${target}) (\`+${ch.addedCount}\` / \`-${ch.removedCount}\`)`);
			}
		}
		if (opts.executedCommands.length > 0) {
			parts.push(`**Commands Executed:**`);
			for (const cmd of opts.executedCommands) {
				parts.push(`- \`${cmd.command}\` — ${cmd.isError ? 'Failed' : 'Passed'} (${cmd.output})`);
			}
		}
		return parts.join('\n');
	}

	private restoreStagedWorkspaceChanges(): void {
		const folders = this.workspaceContextService.getWorkspace().folders;
		const root = folders.length > 0 ? folders[0].uri : undefined;
		if (!root) {
			return;
		}
		for (const item of loadSerializedStagedChanges(this.storageService)) {
			// Entries saved by earlier versions were staged without being written: Accept writes them
			const appliedToDisk = item.appliedToDisk === true;
			const handlers = appliedToDisk
				? createAppliedChangeHandlers(root, this.fileService, this.bridgeService)
				: { accept: buildApplyFnForStagedChange(item, root, this.fileService, this.bridgeService) };
			this.activityService.restorePendingChange({ ...item, appliedToDisk }, handlers);
		}
	}

	private rememberFailedTask(request: IChatAgentRequest, modelId: string | undefined): void {
		const key = request.sessionResource.toString();
		this._failedTasks.delete(key);
		const modeInfo = this.chatService.getSession(request.sessionResource)?.getRequests().find(r => r.id === request.requestId)?.modeInfo;
		this._failedTasks.set(key, {
			message: request.message,
			sessionResource: request.sessionResource,
			modelId,
			modeInfo,
			attachedContext: [...request.variables.variables],
			location: request.location,
			locationData: request.locationData,
		});
	}

	private emitProviderErrorRecovery(
		progress: (parts: IChatProgress[]) => void,
		classified: { isAuthRequired: boolean; isRateLimit: boolean; message: string },
		sessionResource: URI,
	): void {
		// The links name their chat, so that they act on this chat's task even when clicked later
		const sessionKey = sessionResource.toString();
		const commandArgs = encodeURIComponent(JSON.stringify([sessionKey]));
		const pendingCount = this.activityService.getPendingFileChanges().length;
		const preservedNote = pendingCount > 0
			? `\n\n> ${pendingCount} file change${pendingCount === 1 ? ' is' : 's are'} waiting for review in the **Files with changes** panel.`
			: '';
		const actions: string[] = [];
		if (classified.isAuthRequired) {
			actions.push(`[🔑 Sign In / Configure API Key](command:${HERMES_CONFIGURE_API_KEY_COMMAND_ID})`);
		}
		if (this._failedTasks.has(sessionKey)) {
			actions.push(`[↻ Retry Task](command:${HERMES_RETRY_LAST_TASK_COMMAND_ID}?${commandArgs})`);
		}
		actions.push(`[⇄ Switch Model](command:${HERMES_SWITCH_MODEL_COMMAND_ID}?${commandArgs})`);
		actions.push(`[🔌 Configure Provider](command:${HERMES_CONNECT_LLM_PROVIDER_COMMAND_ID})`);
		if (!classified.isAuthRequired) {
			actions.push(`[🔑 Configure API Key](command:${HERMES_CONFIGURE_API_KEY_COMMAND_ID})`);
		}

		progress([{ kind: 'warning', content: new MarkdownString(classified.message), isError: true }]);
		const md = new MarkdownString(`${actions.join('  ·  ')}${preservedNote}`);
		md.isTrusted = {
			enabledCommands: [
				HERMES_CONFIGURE_API_KEY_COMMAND_ID,
				HERMES_RETRY_LAST_TASK_COMMAND_ID,
				HERMES_SWITCH_MODEL_COMMAND_ID,
				HERMES_CONNECT_LLM_PROVIDER_COMMAND_ID,
			],
		};
		progress([{ kind: 'markdownContent', content: md }]);
	}

	private async configureModelApiKey(): Promise<void> {
		const current = await readHermesSecret(HermesSecretKey.ModelApiKey, this.secretStorageService, this.configurationService);
		const entered = await this.quickInputService.input({
			title: localize('hermes.apiKeyTitle', "Hermes Model Provider Sign In / API Key"),
			prompt: localize('hermes.apiKeyPrompt', "Enter your Hermes / OpenCode / Kilo API key for authenticated access (leave empty to use anonymous free tier)"),
			placeHolder: localize('hermes.apiKeyPlaceholder', "sk-..."),
			value: current,
			password: true,
			ignoreFocusLost: true,
		});
		if (entered === undefined) {
			return;
		}
		await writeHermesSecret(HermesSecretKey.ModelApiKey, entered, this.secretStorageService, this.configurationService);
		await this.syncBridgeConfig();
		await this.bridgeService?.listModels(true).catch(() => undefined);
		this.notificationService.info(
			entered.trim()
				? localize('hermes.apiKeySaved', "Hermes Model API key saved. You can now retry your task with authenticated access.")
				: localize('hermes.apiKeyCleared', "Hermes Model API key cleared.")
		);
	}

	private async retryLastFailedTask(sessionKey?: string): Promise<void> {
		// From the Command Palette: the most recent failure in any chat
		const key = sessionKey ?? [...this._failedTasks.keys()].at(-1);
		const task = key ? this._failedTasks.get(key) : undefined;
		if (!key || !task) {
			this.notificationService.info(sessionKey
				? localize('hermes.noFailedTaskInChat', "This chat has no failed Hermes task to retry. A newer request in the chat replaced it, or it was already retried.")
				: localize('hermes.noFailedTask', "No failed Hermes task is available to retry."));
			return;
		}
		this._failedTasks.delete(key);
		const failed = (reason: string) => {
			// Keep the task, so that Retry can be clicked again
			if (!this._failedTasks.has(key)) {
				this._failedTasks.set(key, task);
			}
			this.notificationService.error(localize('hermes.retryFailed', "Could not retry the Hermes task: {0}", reason));
		};
		try {
			// The failed turn can still be finishing (its last change capture): queue the retry behind it
			const busy = this.chatService.getSession(task.sessionResource)?.requestInProgress.get() ?? false;
			const result = await this.chatService.sendRequest(task.sessionResource, task.message, {
				// With the model chosen in Switch Model, if any
				userSelectedModelId: task.modelId,
				modeInfo: task.modeInfo,
				attachedContext: task.attachedContext,
				location: task.location,
				locationData: task.locationData,
				queue: busy ? ChatRequestQueueKind.Queued : undefined,
			});
			const final = result.kind === 'queued' ? await result.deferred : result;
			if (final.kind === 'rejected') {
				failed(final.reason);
			}
		} catch (err) {
			failed(err instanceof Error ? err.message : String(err));
		}
	}

	private async switchHermesModel(sessionKey?: string): Promise<void> {
		const failedTask = sessionKey ? this._failedTasks.get(sessionKey) : undefined;
		const models = (await this.bridgeService?.listModels(false).catch(() => [])) ?? [];
		const currentEngine = this.configurationService.getValue<HermesModelEngine>(HermesConfiguration.ModelEngine) ?? 'secondary';
		const engineLabel = currentEngine === 'secondary' ? 'Primary (Kilo / OpenRouter)' : 'Secondary (OpenCode)';
		const picks: Array<{ label: string; description?: string; action: 'switchEngine' | 'model'; modelId?: string }> = [
			{
				label: localize('hermes.switchEnginePick', "$(arrow-swap) Switch Model Engine to {0}", engineLabel),
				description: 'Swap between built-in Hermes model engines',
				action: 'switchEngine',
			},
			...models.slice(0, 25).map(m => ({
				label: m.name,
				description: m.isFree ? 'Free' : 'Paid',
				action: 'model' as const,
				modelId: m.id,
			})),
		];
		const picked = await this.quickInputService.pick(picks, {
			placeHolder: localize('hermes.pickModel', "Select a Hermes model or switch model engine"),
		});
		if (!picked) {
			return;
		}
		if (picked.action === 'switchEngine') {
			const next: HermesModelEngine = currentEngine === 'primary' ? 'secondary' : 'primary';
			await this.configurationService.updateValue(HermesConfiguration.ModelEngine, next, ConfigurationTarget.USER);
			await this.syncBridgeConfig();
			if (failedTask) {
				// The failed model belongs to the other engine: the retry uses the new engine's default model
				failedTask.modelId = undefined;
			}
			this.notificationService.info(failedTask
				? localize('hermes.engineSwitchedRetry', "Switched Hermes model engine to {0}. Click Retry Task to run the task again with it.", next)
				: localize('hermes.engineSwitched', "Switched Hermes model engine to {0}.", next));
		} else if (picked.modelId) {
			const modelIdentifier = `${HERMES_VENDOR_ID}/${picked.modelId}`;
			if (this.hermesService.connectionState === HermesConnectionState.Connected && sessionKey) {
				const gatewaySessionId = this._gatewaySessionsByResource.get(sessionKey);
				await this.syncBridgeToHermes(modelIdentifier, gatewaySessionId).catch(() => undefined);
			}
			if (failedTask) {
				failedTask.modelId = modelIdentifier;
			}
			this.notificationService.info(failedTask
				? localize('hermes.modelSelectedRetry', "Selected {0}. Click Retry Task to run the task again with it.", picked.label)
				: localize('hermes.modelSelectedInfo', "Selected {0}. Select it in the chat model picker to use it for new requests.", picked.label));
		}
	}

	private getExecutionMode(): HermesExecutionMode {
		const mode = this.configurationService.getValue<string>(HermesConfiguration.ExecutionMode);
		return mode === 'autoApply' || mode === 'readOnly' ? mode : 'review';
	}

	private async revokeSavedPermissions(): Promise<void> {
		const perms = this.permissionManager.listPersistentPermissions();
		if (perms.length === 0) {
			this.notificationService.info(localize('hermes.noSavedPermissions', "No persistent Hermes command permissions are currently saved."));
			return;
		}
		const items = [
			{ label: localize('hermes.revokeAll', "$(trash) Revoke All Saved Permissions ({0})", perms.length), rule: '__ALL__' },
			...perms.map(p => ({ label: p.rule, description: p.category, rule: p.rule })),
		];
		const picked = await this.quickInputService.pick(items, {
			placeHolder: localize('hermes.pickRevokePermission', "Select a saved Hermes permission to revoke"),
		});
		if (!picked) {
			return;
		}
		if (picked.rule === '__ALL__') {
			this.permissionManager.clearAllPermissions();
			this.notificationService.info(localize('hermes.allPermissionsRevoked', "All saved Hermes permissions have been revoked."));
		} else {
			this.permissionManager.revokePermission(picked.rule);
			this.notificationService.info(localize('hermes.permissionRevoked', "Revoked saved permission for '{0}'.", picked.rule));
		}
	}

	private describeToolActivity(name: string, params: Record<string, unknown>): { kind: HermesActivityStepKind; label: string; filePath?: string } {
		const pathValue = params.path ?? params.file_path ?? params.filePath;
		const targetPath = typeof pathValue === 'string' ? pathValue : '';
		switch (name) {
			case 'list_dir':
				return { kind: 'inspect', label: `Inspecting ${targetPath || '.'}`, filePath: targetPath || undefined };
			case 'read_file':
				return { kind: 'read', label: `Reading ${targetPath}`, filePath: targetPath || undefined };
			case 'search_files':
				return { kind: 'search', label: `Searching for "${String(params.query ?? params.pattern ?? '')}"` };
			case 'create_file':
				return { kind: 'create', label: `Writing ${targetPath}`, filePath: targetPath || undefined };
			case 'append_file':
				return { kind: 'edit', label: `Appending to ${targetPath}`, filePath: targetPath || undefined };
			case 'edit_file':
			case 'patch_file':
				return { kind: 'edit', label: `Updating ${targetPath}`, filePath: targetPath || undefined };
			case 'rename_file':
				return { kind: 'edit', label: `Moving ${String(params.oldPath ?? params.old_path ?? '')} to ${String(params.newPath ?? params.new_path ?? '')}` };
			case 'delete_file':
				return { kind: 'delete', label: `Deleting ${targetPath}` };
			case 'run_command': {
				const cmd = String(params.command ?? params.cmd ?? '').trim();
				const isTest = /\b(test|pytest|jest|vitest|mocha|cargo test|go test)\b/i.test(cmd);
				return { kind: isTest ? 'test' : 'command', label: isTest ? `Running tests: ${cmd}` : `Running command: ${cmd}` };
			}
			default:
				return { kind: 'info', label: `Executing ${name}` };
		}
	}
}

/**
 * Whether a model request failed because the model or provider does not accept native tool definitions.
 */
function isToolsUnsupportedError(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /no endpoints? found that supports? tool|(?:does not|doesn't|do not|cannot) support (?:tools|tool use|tool calling|tool calls|function calling)|(?:tools?|tool use|tool calling|function calling) (?:is |are )?(?:not supported|unsupported)/i.test(message);
}

registerWorkbenchContribution2(HermesContribution.ID, HermesContribution, WorkbenchPhase.AfterRestored);
