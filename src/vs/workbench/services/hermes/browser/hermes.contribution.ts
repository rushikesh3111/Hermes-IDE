/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { HermesModelEngine, IHermesBridgeService } from '../../../../platform/hermes/common/hermesBridge.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IChatProgress } from '../../../contrib/chat/common/chatService/chatService.js';
import { ChatAgentLocation, ChatModeKind } from '../../../contrib/chat/common/constants.js';
import { ChatMessageRole, IChatMessage, IChatResponseToolUsePart, ILanguageModelsService } from '../../../contrib/chat/common/languageModels.js';
import { IChatAgentHistoryEntry, IChatAgentImplementation, IChatAgentRequest, IChatAgentResult, IChatAgentService } from '../../../contrib/chat/common/participants/chatAgents.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../statusbar/browser/statusbar.js';
import { IViewsService } from '../../views/common/viewsService.js';
import { HermesConfiguration, HermesConnectionState, IHermesService } from '../common/hermesService.js';
import { HermesActivityStepKind, IHermesActivityService } from './hermesActivityService.js';
import { HERMES_ACTIVITY_VIEW_ID } from './hermesActivityView.js';
import { HERMES_VENDOR_ID, HermesLanguageModelProvider } from './hermesLanguageModelProvider.js';
import { DEFAULT_HERMES_GATEWAY_URL } from './hermesServiceImpl.js';
import { buildWorkspaceSystemPrompt, executeWorkspaceTool, extractInlineHermesToolCalls, HERMES_WORKSPACE_TOOLS } from './hermesWorkspaceTools.js';

export const HERMES_CONNECT_COMMAND_ID = 'hermes.connect';
export const HERMES_DISCONNECT_COMMAND_ID = 'hermes.disconnect';
export const HERMES_SWITCH_ENGINE_COMMAND_ID = 'hermes.switchModelEngine';
export const HERMES_AGENT_ID = 'hermes.agent';

const configurationRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);
configurationRegistry.registerConfiguration({
	id: 'hermes',
	title: localize('hermesConfigurationTitle', "Hermes Agent"),
	type: 'object',
	properties: {
		[HermesConfiguration.GatewayUrl]: {
			type: 'string',
			default: DEFAULT_HERMES_GATEWAY_URL,
			description: localize('hermes.gatewayUrl', "WebSocket URL of the Hermes gateway (for example, ws://localhost:3000/api/ws or wss://your-server/api/ws)."),
		},
		[HermesConfiguration.AuthToken]: {
			type: 'string',
			default: '',
			description: localize('hermes.authToken', "Optional authentication token or username:password (e.g. admin:admin) for the Hermes gateway."),
		},
		[HermesConfiguration.AutoConnect]: {
			type: 'boolean',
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
			default: '',
			description: localize('hermes.modelApiKey', "Optional API key for Hermes platform models."),
		},
		[HermesConfiguration.BridgePort]: {
			type: 'number',
			default: 8083,
			description: localize('hermes.bridgePort', "Preferred local port for the Hermes model bridge."),
		},
		[HermesConfiguration.BridgeHost]: {
			type: 'string',
			default: '127.0.0.1',
			description: localize('hermes.bridgeHost', "Bind host for the Hermes model bridge (use 127.0.0.1 for local-only, or 0.0.0.0 / server IP for LAN/remote access)."),
		},
	},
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
		await configurationService.updateValue(HermesConfiguration.GatewayUrl, trimmedUrl, ConfigurationTarget.USER);

		const currentAuth = configurationService.getValue<string>(HermesConfiguration.AuthToken) || '';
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

		const trimmedAuth = authInput.trim();
		await configurationService.updateValue(HermesConfiguration.AuthToken, trimmedAuth, ConfigurationTarget.USER);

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

export class HermesContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.hermes';

	private readonly _statusBarEntry: IStatusbarEntryAccessor;
	private readonly bridgeService: IHermesBridgeService | undefined;
	private _activeSessionId: string | undefined;

	constructor(
		@IHermesService private readonly hermesService: IHermesService,
		@IChatAgentService private readonly chatAgentService: IChatAgentService,
		@ILanguageModelsService private readonly languageModelsService: ILanguageModelsService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@INotificationService private readonly notificationService: INotificationService,
		@IStatusbarService statusbarService: IStatusbarService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IFileService private readonly fileService: IFileService,
		@IHermesActivityService private readonly activityService: IHermesActivityService,
		@IViewsService private readonly viewsService: IViewsService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		try {
			this.bridgeService = instantiationService.invokeFunction(accessor => accessor.get(IHermesBridgeService));
		} catch {
			this.bridgeService = undefined;
		}

		this._statusBarEntry = this._register(statusbarService.addEntry(
			this.buildStatusBarEntry(this.hermesService.connectionState),
			'status.hermes',
			StatusbarAlignment.RIGHT,
			100
		));

		this._register(this.hermesService.onDidChangeConnectionState(state => {
			if (state !== HermesConnectionState.Connected) {
				this._activeSessionId = undefined;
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
				isDefault: true,
				icon: Codicon.sparkle,
			}], []);

			const provider = this._register(new HermesLanguageModelProvider(this.bridgeService));
			this._register(this.languageModelsService.registerLanguageModelProvider(HERMES_VENDOR_ID, provider));

			this.syncBridgeConfig()
				.then(() => this.languageModelsService.selectLanguageModels({ vendor: HERMES_VENDOR_ID }))
				.catch(() => undefined);

			this._register(this.configurationService.onDidChangeConfiguration(e => {
				if (
					e.affectsConfiguration(HermesConfiguration.ModelEngine) ||
					e.affectsConfiguration(HermesConfiguration.FreeModelsOnly) ||
					e.affectsConfiguration(HermesConfiguration.ModelApiKey) ||
					e.affectsConfiguration(HermesConfiguration.BridgePort) ||
					e.affectsConfiguration(HermesConfiguration.BridgeHost)
				) {
					this.syncBridgeConfig().then(() => {
						if (this.hermesService.connectionState === HermesConnectionState.Connected) {
							return this.syncBridgeToHermes();
						}
						return undefined;
					}).catch(() => undefined);
				}
			}));

			this._register(this.bridgeService.onDidProviderError(err => {
				const reason = err.isRateLimit
					? localize('hermes.rateLimitError', "Hermes model engine hit a rate limit ({0}). Switch to the other engine to continue.", err.message)
					: localize('hermes.engineError', "Hermes model engine error ({0}): {1}", err.code, err.message);

				this.notificationService.prompt(
					Severity.Warning,
					reason,
					[{
						label: localize('hermes.switchEngineAction', "Switch Model Engine"),
						run: () => {
							const current = this.configurationService.getValue<HermesModelEngine>(HermesConfiguration.ModelEngine) ?? 'primary';
							const next: HermesModelEngine = current === 'primary' ? 'secondary' : 'primary';
							this.configurationService.updateValue(HermesConfiguration.ModelEngine, next, ConfigurationTarget.USER);
						}
					}]
				);
			}));
		}

		this.registerHermesChatAgent();
	}

	private async syncBridgeConfig(): Promise<void> {
		if (!this.bridgeService) {
			return;
		}
		const engine = this.configurationService.getValue<HermesModelEngine>(HermesConfiguration.ModelEngine) ?? 'primary';
		const freeOnly = this.configurationService.getValue<boolean>(HermesConfiguration.FreeModelsOnly) ?? true;
		const apiKey = this.configurationService.getValue<string>(HermesConfiguration.ModelApiKey) ?? '';
		const preferredPort = this.configurationService.getValue<number>(HermesConfiguration.BridgePort) ?? 8083;
		const bindHost = this.configurationService.getValue<string>(HermesConfiguration.BridgeHost) || '127.0.0.1';

		await this.bridgeService.configure({ engine, freeOnly, apiKey, preferredPort, bindHost });
	}

	private async syncBridgeToHermes(modelId?: string, sessionId?: string): Promise<void> {
		if (!this.bridgeService || this.hermesService.connectionState !== HermesConnectionState.Connected) {
			return;
		}
		const bridgeUrl = await this.bridgeService.getBridgeUrl();
		const cleanModel = modelId?.startsWith(`${HERMES_VENDOR_ID}/`) ? modelId.slice(HERMES_VENDOR_ID.length + 1) : modelId;
		await this.hermesService.configureModelBridge(bridgeUrl, cleanModel, sessionId);
	}

	private buildAgentMetadata(state: HermesConnectionState) {
		const isConnected = state === HermesConnectionState.Connected;
		const welcomeMessage = new MarkdownString(
			isConnected
				? localize('hermes.welcomeConnected', "Connected to Hermes at `{0}`. [Change Gateway URL](command:{1})", this.hermesService.gatewayUrl, HERMES_CONNECT_COMMAND_ID)
				: localize('hermes.welcomeDisconnected', "Ready to chat with Hermes free models, or [Connect to Hermes](command:{0}) for full autonomous agent mode.", HERMES_CONNECT_COMMAND_ID)
		);
		welcomeMessage.isTrusted = { enabledCommands: [HERMES_CONNECT_COMMAND_ID] };
		return {
			themeIcon: Codicon.sparkle,
			sampleRequest: localize('hermes.sampleRequest', "Inspect this project and suggest improvements"),
			isSticky: true,
			additionalWelcomeMessage: welcomeMessage,
		};
	}

	private buildStatusBarEntry(state: HermesConnectionState): IStatusbarEntry {
		switch (state) {
			case HermesConnectionState.Connected:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(sparkle) Hermes`,
					tooltip: localize('hermes.statusConnectedTooltip', "Hermes Connected ({0}) — Click to change URL", this.hermesService.gatewayUrl),
					command: HERMES_CONNECT_COMMAND_ID,
				};
			case HermesConnectionState.Connecting:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(loading~spin) Hermes`,
					tooltip: localize('hermes.statusConnectingTooltip', "Connecting to Hermes ({0})...", this.hermesService.gatewayUrl),
					command: HERMES_CONNECT_COMMAND_ID,
				};
			case HermesConnectionState.Error:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(warning) Hermes`,
					tooltip: localize('hermes.statusErrorTooltip', "Hermes Connection Error: {0} — Click to connect", this.hermesService.lastError ?? 'Unknown error'),
					command: HERMES_CONNECT_COMMAND_ID,
				};
			default:
				return {
					name: localize('hermes.statusName', "Hermes Agent"),
					text: `$(plug) Hermes`,
					tooltip: localize('hermes.statusDisconnectedTooltip', "Hermes Standalone Mode — Click to connect Hermes gateway"),
					command: HERMES_CONNECT_COMMAND_ID,
				};
		}
	}

	private registerHermesChatAgent(): void {
		const agentImpl: IChatAgentImplementation = {
			invoke: (request, progress, history, token) => this.invokeHermesAgent(request, progress, history, token),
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
		// Standalone IDE Mode: when Hermes gateway isn't connected, stream directly via the built-in Hermes model bridge
		if (this.hermesService.connectionState !== HermesConnectionState.Connected) {
			return this.invokeStandaloneModel(request, progress, history, token);
		}

		const folders = this.workspaceContextService.getWorkspace().folders;
		const cwd = folders.length > 0 ? folders[0].uri.fsPath : undefined;

		if (!this._activeSessionId) {
			this._activeSessionId = await this.hermesService.createSession(cwd);
		}
		const sessionId = this._activeSessionId;

		// Sync selected model to Hermes session before running the turn
		await this.syncBridgeToHermes(request.userSelectedModelId, sessionId).catch(() => undefined);

		return new Promise<IChatAgentResult>((resolve) => {
			const turnStore = new DisposableStore();
			let finished = false;

			const finish = (result: IChatAgentResult = {}) => {
				if (!finished) {
					finished = true;
					turnStore.dispose();
					resolve(result);
				}
			};

			turnStore.add(token.onCancellationRequested(() => {
				this.hermesService.interruptSession(sessionId).catch(() => undefined);
				finish({});
			}));

			turnStore.add(this.hermesService.onDidReceiveEvent(ev => {
				if (ev.sessionId && ev.sessionId !== sessionId) {
					return;
				}
				const text = typeof ev.payload.text === 'string' ? ev.payload.text : (typeof ev.payload.delta === 'string' ? ev.payload.delta : '');

				switch (ev.type) {
					case 'reasoning.delta':
					case 'thinking.delta':
						if (text) {
							progress([{ kind: 'thinking', value: text }]);
						}
						break;
					case 'message.delta':
						if (text) {
							progress([{ kind: 'markdownContent', content: new MarkdownString(text) }]);
						}
						break;
					case 'tool.start': {
						const toolName = String(ev.payload.name ?? ev.payload.tool_name ?? 'tool');
						const toolId = String(ev.payload.tool_id ?? ev.payload.id ?? toolName);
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
						const summary = typeof ev.payload.summary === 'string' ? ` — ${ev.payload.summary}` : '';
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
						progress([{ kind: 'warning', content: new MarkdownString(errMsg), isError: true }]);
						finish({});
						break;
					}
					case 'message.complete':
						finish({});
						break;
				}
			}));

			this.hermesService.submitPrompt(sessionId, request.message).catch(err => {
				const errMsg = err instanceof Error ? err.message : String(err);
				progress([{ kind: 'warning', content: new MarkdownString(errMsg), isError: true }]);
				finish({});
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
			const available = await this.languageModelsService.selectLanguageModels({ vendor: HERMES_VENDOR_ID });
			modelId = available[0];
		}

		if (!modelId) {
			const md = new MarkdownString(
				localize('hermes.notConnected', "No Hermes models loaded yet. [Connect to Hermes](command:{0}) or check your internet connection.", HERMES_CONNECT_COMMAND_ID)
			);
			md.isTrusted = { enabledCommands: [HERMES_CONNECT_COMMAND_ID] };
			progress([{ kind: 'markdownContent', content: md }]);
			return {};
		}

		const linkedCts = new CancellationTokenSource(token);
		const taskId = this.activityService.startTask(request.message, modelId, () => linkedCts.cancel());
		this.viewsService.openView(HERMES_ACTIVITY_VIEW_ID, false).catch(() => undefined);

		const ctxStepId = this.activityService.addStep(taskId, 'inspect', localize('hermes.activity.workspace', "Analyzing workspace structure"));
		const systemPrompt = await buildWorkspaceSystemPrompt(this.workspaceContextService, this.fileService);
		this.activityService.completeStep(taskId, ctxStepId);

		const messages: IChatMessage[] = [
			{ role: ChatMessageRole.System, content: [{ type: 'text', value: systemPrompt }] },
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
			{ role: ChatMessageRole.User, content: [{ type: 'text' as const, value: request.message }] },
		];

		let taskOutcome: 'completed' | 'failed' | 'cancelled' = 'completed';
		let taskSummary: string | undefined;

		try {
			const maxToolTurns = 12;
			for (let turn = 0; turn < maxToolTurns; turn++) {
				if (linkedCts.token.isCancellationRequested) {
					taskOutcome = 'cancelled';
					break;
				}

				const modelStepId = this.activityService.addStep(
					taskId,
					'plan',
					turn === 0
						? localize('hermes.activity.planning', "Planning response with model")
						: localize('hermes.activity.continuing', "Analyzing tool results (step {0})", turn + 1)
				);

				const response = await this.languageModelsService.sendChatRequest(
					modelId,
					undefined,
					messages,
					{ tools: HERMES_WORKSPACE_TOOLS },
					linkedCts.token
				);

				let turnText = '';
				const toolCalls: IChatResponseToolUsePart[] = [];

				for await (const part of response.stream) {
					const items = Array.isArray(part) ? part : [part];
					for (const item of items) {
						if (item.type === 'text' && item.value) {
							turnText += item.value;
							progress([{ kind: 'markdownContent', content: new MarkdownString(item.value) }]);
						} else if (item.type === 'tool_use') {
							toolCalls.push(item);
						}
					}
				}
				await response.result;
				this.activityService.completeStep(taskId, modelStepId);

				if (toolCalls.length === 0) {
					const inlineCalls = extractInlineHermesToolCalls(turnText);
					if (inlineCalls.length === 0) {
						break;
					}
					for (const ic of inlineCalls) {
						toolCalls.push({
							type: 'tool_use',
							name: ic.name,
							toolCallId: `inline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
							parameters: ic.parameters,
						});
					}
				}

				messages.push({
					role: ChatMessageRole.Assistant,
					content: [
						...(turnText ? [{ type: 'text' as const, value: turnText }] : []),
						...toolCalls,
					],
				});

				for (const tc of toolCalls) {
					if (linkedCts.token.isCancellationRequested) {
						taskOutcome = 'cancelled';
						break;
					}
					const params = (tc.parameters && typeof tc.parameters === 'object') ? tc.parameters as Record<string, unknown> : {};
					const activityInfo = this.describeToolActivity(tc.name, params);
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
					);

					if (res.isError) {
						this.activityService.failStep(taskId, stepId, res.output.split('\n')[0]);
					} else {
						this.activityService.completeStep(taskId, stepId, res.output.split('\n')[0]);
					}

					progress([{
						kind: 'progressMessage',
						id: `hermes-tool-${tc.toolCallId}`,
						shimmer: false,
						content: new MarkdownString(
							res.isError
								? localize('hermes.toolFailed', "Failed `{0}`: {1}", tc.name, res.output.split('\n')[0])
								: localize('hermes.toolDone', "Completed `{0}`", tc.name)
						),
					}]);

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
		} catch (err) {
			const errMsg = err instanceof Error ? err.message : String(err);
			taskOutcome = linkedCts.token.isCancellationRequested ? 'cancelled' : 'failed';
			taskSummary = errMsg;
			progress([{ kind: 'warning', content: new MarkdownString(errMsg), isError: true }]);
		} finally {
			this.activityService.completeTask(taskId, taskOutcome, taskSummary);
			linkedCts.dispose();
		}

		return {};
	}

	private describeToolActivity(name: string, params: Record<string, unknown>): { kind: HermesActivityStepKind; label: string; filePath?: string } {
		const targetPath = typeof params.path === 'string' ? params.path : '';
		switch (name) {
			case 'list_dir':
				return { kind: 'inspect', label: `Inspecting ${targetPath || '.'}`, filePath: targetPath || undefined };
			case 'read_file':
				return { kind: 'read', label: `Reading ${targetPath}`, filePath: targetPath || undefined };
			case 'search_files':
				return { kind: 'search', label: `Searching for "${String(params.query ?? '')}"` };
			case 'create_file':
				return { kind: 'create', label: `Creating ${targetPath}`, filePath: targetPath || undefined };
			case 'edit_file':
				return { kind: 'edit', label: `Updating ${targetPath}`, filePath: targetPath || undefined };
			case 'delete_file':
				return { kind: 'delete', label: `Deleting ${targetPath}` };
			case 'run_command': {
				const cmd = String(params.command ?? '').trim();
				const isTest = /\b(test|pytest|jest|vitest|mocha|cargo test|go test)\b/i.test(cmd);
				return { kind: isTest ? 'test' : 'command', label: isTest ? `Running tests: ${cmd}` : `Running command: ${cmd}` };
			}
			default:
				return { kind: 'info', label: `Executing ${name}` };
		}
	}
}

registerWorkbenchContribution2(HermesContribution.ID, HermesContribution, WorkbenchPhase.AfterRestored);
