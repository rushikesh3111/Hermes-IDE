/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { getHermesIconBrowserUri } from './hermesBranding.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { EditorExtensions, IEditorOpenContext } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IEditorGroup } from '../../editor/common/editorGroupsService.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { HermesCustomProviderType } from '../../../../platform/hermes/common/hermesBridge.js';
import {
	HERMES_CUSTOM_PROVIDER_PRESETS,
	IHermesCustomProviderService,
	IStoredCustomProvider,
} from './hermesCustomProviderService.js';

export const HERMES_PROVIDERS_EDITOR_ID = 'workbench.editor.hermesProviders';

export class HermesProvidersEditorInput extends EditorInput {
	static readonly ID = HERMES_PROVIDERS_EDITOR_ID;
	readonly resource = URI.from({ scheme: 'hermes-providers', path: '/connect' });

	override get typeId(): string {
		return HermesProvidersEditorInput.ID;
	}

	override getName(): string {
		return localize('hermesProvidersEditorTitle', "Connect LLM Provider");
	}

	override matches(otherInput: unknown): boolean {
		return otherInput instanceof HermesProvidersEditorInput;
	}
}

export class HermesProvidersEditor extends EditorPane {
	static readonly ID = HERMES_PROVIDERS_EDITOR_ID;

	private _root: HTMLElement | undefined;
	private readonly _renderStore = this._register(new DisposableStore());
	private _presetGrid: HTMLElement | undefined;
	private readonly _presetGridStore = this._register(new DisposableStore());
	private _providersSection: HTMLElement | undefined;
	private readonly _providersStore = this._register(new DisposableStore());

	private _selectedType: HermesCustomProviderType = 'openai';
	private _editingId: string | undefined;
	private _nameValue = 'OpenAI';
	private _apiKeyValue = '';
	private _showApiKey = false;
	private _baseUrlValue = 'https://api.openai.com/v1';
	private _customEndpointValue = '';
	private _manualModelsValue = '';
	private _azureDeploymentValue = '';
	private _azureApiVersionValue = '2024-10-21';
	private _statusMessage: { ok: boolean; text: string } | undefined;
	private _busy = false;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IHermesCustomProviderService private readonly customProviderService: IHermesCustomProviderService,
		@IDialogService private readonly dialogService: IDialogService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super(HermesProvidersEditor.ID, group, telemetryService, themeService, storageService);
		this._register(this.customProviderService.onDidChangeProviders(() => this.onDidChangeProviders()));
	}

	/**
	 * Re-renders only the parts that show providers, so that the form keeps focus and input.
	 */
	private onDidChangeProviders(): void {
		if (this._editingId && !this.customProviderService.getProviders().some(p => p.id === this._editingId)) {
			// The provider being edited was removed: close the edit form so saving cannot recreate it
			this.selectPreset(this._selectedType);
			return;
		}
		this.renderPresetGrid();
		this.renderProviders();
	}

	protected createEditor(parent: HTMLElement): void {
		this._root = dom.append(parent, dom.$('.hermes-providers-editor'));
		this._root.style.height = '100%';
		this._root.style.overflow = 'auto';
		this._root.style.padding = '20px 28px';
		this._root.style.boxSizing = 'border-box';
		this._root.style.fontSize = '13px';
		this.renderContent();
	}

	override async setInput(input: HermesProvidersEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		this.renderContent();
	}

	override layout(dimension: dom.Dimension): void {
		if (this._root) {
			this._root.style.width = `${dimension.width}px`;
			this._root.style.height = `${dimension.height}px`;
		}
	}

	private selectPreset(type: HermesCustomProviderType): void {
		const preset = HERMES_CUSTOM_PROVIDER_PRESETS.find(p => p.type === type)!;
		this._selectedType = type;
		this._editingId = undefined;
		this._nameValue = preset.label;
		this._baseUrlValue = preset.defaultBaseUrl;
		this._apiKeyValue = '';
		this._customEndpointValue = '';
		this._manualModelsValue = '';
		this._azureDeploymentValue = '';
		this._statusMessage = undefined;
		this.renderContent();
	}

	private startEdit(p: IStoredCustomProvider): void {
		this._selectedType = p.type;
		this._editingId = p.id;
		this._nameValue = p.name;
		this._baseUrlValue = p.baseUrl;
		this._apiKeyValue = '';
		this._customEndpointValue = p.customEndpoint || '';
		this._manualModelsValue = p.manualModelIds.join(', ');
		this._azureDeploymentValue = p.azureDeployment || '';
		this._azureApiVersionValue = p.azureApiVersion || '2024-10-21';
		this._statusMessage = undefined;
		this.renderContent();
	}

	private buildInputPayload() {
		return {
			id: this._editingId,
			type: this._selectedType,
			name: this._nameValue,
			baseUrl: this._baseUrlValue,
			customEndpoint: this._customEndpointValue || undefined,
			apiKey: this._apiKeyValue || undefined,
			manualModelIds: this._manualModelsValue.split(',').map(s => s.trim()).filter(Boolean),
			azureDeployment: this._azureDeploymentValue || undefined,
			azureApiVersion: this._azureApiVersionValue || undefined,
		};
	}

	private renderContent(): void {
		if (!this._root) {
			return;
		}
		this._renderStore.clear();
		dom.clearNode(this._root);

		const container = dom.append(this._root, dom.$('.hermes-providers-wrap'));
		container.style.maxWidth = '860px';
		container.style.margin = '0 auto';
		container.style.display = 'flex';
		container.style.flexDirection = 'column';
		container.style.gap = '18px';

		// Header
		const header = dom.append(container, dom.$('div'));
		const titleRow = dom.append(header, dom.$('div'));
		titleRow.style.display = 'flex';
		titleRow.style.alignItems = 'center';
		titleRow.style.gap = '8px';
		titleRow.style.fontSize = '18px';
		titleRow.style.fontWeight = '600';

		const logoImg = dom.append(titleRow, dom.$('img')) as HTMLImageElement;
		logoImg.src = getHermesIconBrowserUri().toString(true);
		logoImg.alt = 'Hermes IDE';
		logoImg.style.width = '22px';
		logoImg.style.height = '22px';
		logoImg.style.objectFit = 'contain';
		const titleTxt = dom.append(titleRow, dom.$('span'));
		titleTxt.textContent = localize('hermes.connectLlmTitle', "Connect LLM Provider");

		const sub = dom.append(header, dom.$('div'));
		sub.textContent = localize('hermes.connectLlmSubtitle', "Connect your own AI providers to use alongside Hermes IDE's 26 built-in models. API keys are stored securely in OS/IDE secret storage.");
		sub.style.color = 'var(--vscode-descriptionForeground, #999)';
		sub.style.marginTop = '4px';

		// Provider Grid
		this._presetGrid = dom.append(container, dom.$('div'));
		this._presetGrid.style.display = 'grid';
		this._presetGrid.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
		this._presetGrid.style.gap = '8px';
		this.renderPresetGrid();

		this.renderForm(container);

		// Connected Providers Management Section
		this._providersSection = dom.append(container, dom.$('div'));
		this._providersSection.style.display = 'flex';
		this._providersSection.style.flexDirection = 'column';
		this._providersSection.style.gap = '18px';
		this.renderProviders();
	}

	private renderPresetGrid(): void {
		const grid = this._presetGrid;
		if (!grid) {
			return;
		}
		this._presetGridStore.clear();
		dom.clearNode(grid);

		for (const preset of HERMES_CUSTOM_PROVIDER_PRESETS) {
			const card = dom.append(grid, dom.$('button')) as HTMLButtonElement;
			card.type = 'button';
			const isSelected = this._selectedType === preset.type;
			card.style.display = 'flex';
			card.style.alignItems = 'center';
			card.style.justifyContent = 'space-between';
			card.style.padding = '10px 12px';
			card.style.borderRadius = '6px';
			card.style.cursor = 'pointer';
			card.style.textAlign = 'left';
			card.style.background = isSelected
				? 'var(--vscode-list-activeSelectionBackground, rgba(56,139,253,0.18))'
				: 'var(--vscode-editorWidget-background, rgba(128,128,128,0.08))';
			card.style.border = isSelected
				? '1px solid var(--vscode-focusBorder, #3794ff)'
				: '1px solid var(--vscode-widget-border, rgba(128,128,128,0.28))';
			card.style.color = 'inherit';

			const left = dom.append(card, dom.$('div'));
			left.style.display = 'flex';
			left.style.alignItems = 'center';
			left.style.gap = '8px';
			const icon = dom.append(left, dom.$('span'));
			icon.classList.add(...ThemeIcon.asClassNameArray(Codicon.serverEnvironment));
			const label = dom.append(left, dom.$('span'));
			label.textContent = preset.label;
			label.style.fontWeight = '600';

			const connectedCount = this.customProviderService.getProviders().filter(p => p.type === preset.type && p.connected).length;
			if (connectedCount > 0) {
				const badge = dom.append(card, dom.$('span'));
				badge.textContent = `${connectedCount} connected`;
				badge.style.fontSize = '11px';
				badge.style.color = 'var(--vscode-gitDecoration-addedResourceForeground, #73c991)';
			}

			this._presetGridStore.add(dom.addDisposableListener(card, dom.EventType.CLICK, () => {
				this.selectPreset(preset.type);
			}));
		}
	}

	private renderForm(container: HTMLElement): void {
		// Configuration Form
		const preset = HERMES_CUSTOM_PROVIDER_PRESETS.find(p => p.type === this._selectedType)!;
		const formCard = dom.append(container, dom.$('div'));
		formCard.style.padding = '16px';
		formCard.style.borderRadius = '6px';
		formCard.style.border = '1px solid var(--vscode-widget-border, rgba(128,128,128,0.3))';
		formCard.style.background = 'var(--vscode-editorWidget-background, rgba(128,128,128,0.06))';
		formCard.style.display = 'flex';
		formCard.style.flexDirection = 'column';
		formCard.style.gap = '12px';

		const formHeader = dom.append(formCard, dom.$('div'));
		formHeader.textContent = this._editingId
			? localize('hermes.editProviderHdr', "Edit Provider: {0}", this._nameValue)
			: localize('hermes.configureProviderHdr', "Configure {0}", preset.label);
		formHeader.style.fontWeight = '600';
		formHeader.style.fontSize = '14px';

		this.addTextField(formCard, localize('hermes.fieldName', "Provider Name"), this._nameValue, v => { this._nameValue = v; });

		// API Key row
		const keyWrap = dom.append(formCard, dom.$('div'));
		keyWrap.style.display = 'flex';
		keyWrap.style.flexDirection = 'column';
		keyWrap.style.gap = '4px';
		const keyLabel = dom.append(keyWrap, dom.$('label'));
		keyLabel.textContent = this._editingId
			? localize('hermes.fieldApiKeyEdit', "API Key / Token (leave blank to keep saved secret)")
			: localize('hermes.fieldApiKey', "API Key / Token");
		keyLabel.style.fontSize = '12px';
		keyLabel.style.fontWeight = '500';

		const keyRow = dom.append(keyWrap, dom.$('div'));
		keyRow.style.display = 'flex';
		keyRow.style.gap = '6px';
		const keyInput = dom.append(keyRow, dom.$('input')) as HTMLInputElement;
		keyInput.type = this._showApiKey ? 'text' : 'password';
		keyInput.value = this._apiKeyValue;
		keyInput.placeholder = preset.apiKeyPlaceholder;
		this.styleInput(keyInput);
		keyInput.style.flex = '1';
		this._renderStore.add(dom.addDisposableListener(keyInput, 'input', () => { this._apiKeyValue = keyInput.value; }));

		const toggleVisBtn = this.makeBtn(keyRow, this._showApiKey ? 'Hide' : 'Show', 'secondary');
		this._renderStore.add(dom.addDisposableListener(toggleVisBtn, dom.EventType.CLICK, () => {
			this._showApiKey = !this._showApiKey;
			this.renderContent();
		}));

		if (this._selectedType === 'copilot') {
			const ghBtn = this.makeBtn(keyRow, localize('hermes.signInGithubBtn', "Sign in with GitHub"), 'secondary');
			this._renderStore.add(dom.addDisposableListener(ghBtn, dom.EventType.CLICK, async () => {
				try {
					const token = await this.customProviderService.signInGitHubForCopilot();
					if (token) {
						this._apiKeyValue = token;
						this._statusMessage = { ok: true, text: localize('hermes.ghSignedIn', "GitHub session acquired. Click Test Connection or Connect Provider.") };
						this.renderContent();
					}
				} catch (err) {
					this._statusMessage = { ok: false, text: err instanceof Error ? err.message : String(err) };
					this.renderContent();
				}
			}));
		}

		this.addTextField(formCard, localize('hermes.fieldBaseUrl', "Base URL"), this._baseUrlValue, v => { this._baseUrlValue = v; }, preset.defaultBaseUrl);

		if (this._selectedType === 'azure') {
			this.addTextField(formCard, localize('hermes.fieldAzureDeployment', "Azure Deployment Name"), this._azureDeploymentValue, v => { this._azureDeploymentValue = v; }, 'gpt-4o');
			this.addTextField(formCard, localize('hermes.fieldAzureApiVer', "Azure API Version"), this._azureApiVersionValue, v => { this._azureApiVersionValue = v; }, '2024-10-21');
		}

		this.addTextField(formCard, localize('hermes.fieldCustomEndpoint', "Custom Chat Completions Endpoint (Optional)"), this._customEndpointValue, v => { this._customEndpointValue = v; }, 'Leave empty to use Base URL');
		this.addTextField(formCard, localize('hermes.fieldManualModels', "Manual Model IDs (Optional, comma-separated)"), this._manualModelsValue, v => { this._manualModelsValue = v; }, 'e.g. gpt-4o, llama3.2');

		if (this._statusMessage) {
			const statusBox = dom.append(formCard, dom.$('div'));
			statusBox.textContent = this._statusMessage.text;
			statusBox.style.padding = '8px 10px';
			statusBox.style.borderRadius = '4px';
			statusBox.style.fontSize = '12px';
			statusBox.style.background = this._statusMessage.ok ? 'rgba(46, 160, 67, 0.16)' : 'rgba(248, 81, 73, 0.16)';
			statusBox.style.color = this._statusMessage.ok
				? 'var(--vscode-gitDecoration-addedResourceForeground, #73c991)'
				: 'var(--vscode-errorForeground, #f14c4c)';
		}

		const btnRow = dom.append(formCard, dom.$('div'));
		btnRow.style.display = 'flex';
		btnRow.style.justifyContent = 'flex-end';
		btnRow.style.gap = '8px';

		if (this._editingId) {
			const cancelEditBtn = this.makeBtn(btnRow, localize('hermes.cancelEdit', "Cancel Edit"), 'secondary');
			this._renderStore.add(dom.addDisposableListener(cancelEditBtn, dom.EventType.CLICK, () => {
				this.selectPreset(this._selectedType);
			}));
		}

		const testBtn = this.makeBtn(btnRow, this._busy ? localize('hermes.testing', "Testing...") : localize('hermes.testConnection', "Test Connection"), 'secondary');
		testBtn.disabled = this._busy;
		this._renderStore.add(dom.addDisposableListener(testBtn, dom.EventType.CLICK, async () => {
			this._busy = true;
			this._statusMessage = undefined;
			this.renderContent();
			try {
				const res = await this.customProviderService.testProvider(this.buildInputPayload());
				this._statusMessage = { ok: res.ok, text: `${res.message} (${res.latencyMs}ms)` };
			} catch (err) {
				this._statusMessage = { ok: false, text: err instanceof Error ? err.message : String(err) };
			} finally {
				this._busy = false;
				this.renderContent();
			}
		}));

		const connectBtn = this.makeBtn(
			btnRow,
			this._busy
				? localize('hermes.connecting', "Connecting...")
				: this._editingId
					? localize('hermes.saveProvider', "Save & Reconnect")
					: localize('hermes.connectProvider', "Connect Provider"),
			'primary'
		);
		connectBtn.disabled = this._busy;
		this._renderStore.add(dom.addDisposableListener(connectBtn, dom.EventType.CLICK, async () => {
			this._busy = true;
			this._statusMessage = undefined;
			this.renderContent();
			try {
				const saved = this._editingId
					? await this.customProviderService.updateProvider(this._editingId, this.buildInputPayload())
					: await this.customProviderService.connectProvider(this.buildInputPayload());
				this._editingId = undefined;
				this._apiKeyValue = '';
				this._statusMessage = {
					ok: true,
					text: localize('hermes.providerConnectedSuccess', "Connected {0} ({1} models added to Chat model picker).", saved.name, saved.models.length),
				};
			} catch (err) {
				this._statusMessage = { ok: false, text: err instanceof Error ? err.message : String(err) };
			} finally {
				this._busy = false;
				this.renderContent();
			}
		}));
	}

	private renderProviders(): void {
		const container = this._providersSection;
		if (!container) {
			return;
		}
		this._providersStore.clear();
		dom.clearNode(container);

		const providers = this.customProviderService.getProviders();
		const mgmtHeader = dom.append(container, dom.$('div'));
		mgmtHeader.textContent = localize('hermes.configuredProvidersHdr', "Configured Custom Providers ({0})", providers.length);
		mgmtHeader.style.fontWeight = '600';
		mgmtHeader.style.fontSize = '15px';

		if (providers.length === 0) {
			const empty = dom.append(container, dom.$('div'));
			empty.textContent = localize('hermes.noCustomProviders', "No custom LLM providers connected yet. Hermes IDE's 26 built-in models remain active.");
			empty.style.color = 'var(--vscode-descriptionForeground, #888)';
		} else {
			for (const p of providers) {
				this.renderProviderCard(container, p);
			}
		}
	}

	private renderProviderCard(parent: HTMLElement, p: IStoredCustomProvider): void {
		const card = dom.append(parent, dom.$('div'));
		card.style.padding = '12px 14px';
		card.style.borderRadius = '6px';
		card.style.border = '1px solid var(--vscode-widget-border, rgba(128,128,128,0.28))';
		card.style.background = 'var(--vscode-editorWidget-background, rgba(128,128,128,0.05))';
		card.style.display = 'flex';
		card.style.flexDirection = 'column';
		card.style.gap = '8px';

		const top = dom.append(card, dom.$('div'));
		top.style.display = 'flex';
		top.style.justifyContent = 'space-between';
		top.style.alignItems = 'center';
		top.style.flexWrap = 'wrap';
		top.style.gap = '8px';

		const left = dom.append(top, dom.$('div'));
		left.style.display = 'flex';
		left.style.alignItems = 'center';
		left.style.gap = '8px';

		const nameEl = dom.append(left, dom.$('span'));
		nameEl.textContent = p.name;
		nameEl.style.fontWeight = '600';

		const badge = dom.append(left, dom.$('span'));
		badge.textContent = !p.enabled ? 'Disabled' : p.status === 'connected' ? 'Connected' : p.status === 'error' ? 'Error' : 'Disconnected';
		badge.style.fontSize = '11px';
		badge.style.padding = '1px 7px';
		badge.style.borderRadius = '10px';
		badge.style.background = p.enabled && p.status === 'connected' ? 'rgba(46,160,67,0.2)' : 'rgba(248,81,73,0.18)';
		badge.style.color = p.enabled && p.status === 'connected'
			? 'var(--vscode-gitDecoration-addedResourceForeground, #73c991)'
			: 'var(--vscode-errorForeground, #f14c4c)';

		const urlEl = dom.append(left, dom.$('span'));
		urlEl.textContent = `${p.baseUrl} · ${p.models.length} models`;
		urlEl.style.fontSize = '11px';
		urlEl.style.color = 'var(--vscode-descriptionForeground, #888)';

		const actions = dom.append(top, dom.$('div'));
		actions.style.display = 'flex';
		actions.style.gap = '6px';

		// Refreshing does not reconnect: a disconnected provider is reconnected through Edit
		if (p.connected) {
			const refreshBtn = this.makeBtn(actions, localize('hermes.refreshModelsBtn', "Refresh Models"), 'secondary');
			this._providersStore.add(dom.addDisposableListener(refreshBtn, dom.EventType.CLICK, async () => {
				try {
					await this.customProviderService.refreshProviderModels(p.id);
				} catch (err) {
					this._statusMessage = { ok: false, text: err instanceof Error ? err.message : String(err) };
					this.renderContent();
				}
			}));
		}

		const editBtn = this.makeBtn(actions, localize('hermes.editBtn', "Edit"), 'secondary');
		this._providersStore.add(dom.addDisposableListener(editBtn, dom.EventType.CLICK, () => {
			this.startEdit(p);
		}));

		const toggleBtn = this.makeBtn(actions, p.enabled ? localize('hermes.disableBtn', "Disable") : localize('hermes.enableBtn', "Enable"), 'secondary');
		this._providersStore.add(dom.addDisposableListener(toggleBtn, dom.EventType.CLICK, () => {
			this.customProviderService.setProviderEnabled(p.id, !p.enabled).catch(() => undefined);
		}));

		if (p.connected) {
			const discBtn = this.makeBtn(actions, localize('hermes.disconnectBtn', "Disconnect"), 'secondary');
			this._providersStore.add(dom.addDisposableListener(discBtn, dom.EventType.CLICK, () => {
				this.customProviderService.disconnectProvider(p.id).catch(() => undefined);
			}));
		}

		const remBtn = this.makeBtn(actions, localize('hermes.removeBtn', "Remove"), 'secondary');
		remBtn.style.color = 'var(--vscode-errorForeground, #f14c4c)';
		this._providersStore.add(dom.addDisposableListener(remBtn, dom.EventType.CLICK, async () => {
			const { confirmed } = await this.dialogService.confirm({
				type: 'warning',
				message: localize('hermes.removeProviderConfirm', "Are you sure you want to remove the provider '{0}'?", p.name),
				detail: localize('hermes.removeProviderConfirmDetail', "Its saved API key will be deleted and its models will be removed from the Chat model picker."),
				primaryButton: localize({ key: 'hermes.removeProviderConfirmButton', comment: ['&& denotes a mnemonic'] }, "&&Remove"),
			});
			if (!confirmed) {
				return;
			}
			try {
				await this.customProviderService.removeProvider(p.id);
			} catch (err) {
				this.notificationService.error(localize('hermes.removeProviderFailed', "Failed to remove provider '{0}': {1}", p.name, err instanceof Error ? err.message : String(err)));
			}
		}));

		if (p.lastError) {
			const errEl = dom.append(card, dom.$('div'));
			errEl.textContent = p.lastError;
			errEl.style.fontSize = '11px';
			errEl.style.color = 'var(--vscode-errorForeground, #f14c4c)';
		}

		if (p.models.length > 0) {
			const preferred = this.customProviderService.getPreferredDefaultModel();
			const modelsRow = dom.append(card, dom.$('div'));
			modelsRow.style.display = 'flex';
			modelsRow.style.flexWrap = 'wrap';
			modelsRow.style.gap = '6px';

			for (const m of p.models.slice(0, 12)) {
				const fullId = `hermes-custom-${p.id}/${m.id}`;
				const isDef = preferred === fullId;
				const chip = dom.append(modelsRow, dom.$('button')) as HTMLButtonElement;
				chip.type = 'button';
				chip.textContent = `${isDef ? '★ ' : ''}${m.name} (${Math.round(m.contextLength / 1000)}k)`;
				chip.title = localize('hermes.setDefaultChip', "Click to set as preferred default model");
				chip.style.fontSize = '11px';
				chip.style.padding = '2px 8px';
				chip.style.borderRadius = '10px';
				chip.style.cursor = 'pointer';
				chip.style.border = isDef
					? '1px solid var(--vscode-focusBorder, #3794ff)'
					: '1px solid var(--vscode-widget-border, rgba(128,128,128,0.28))';
				chip.style.background = isDef ? 'rgba(56,139,253,0.18)' : 'transparent';
				chip.style.color = 'inherit';
				this._providersStore.add(dom.addDisposableListener(chip, dom.EventType.CLICK, () => {
					this.customProviderService.setPreferredDefaultModel(isDef ? undefined : fullId);
				}));
			}
			if (p.models.length > 12) {
				const more = dom.append(modelsRow, dom.$('span'));
				more.textContent = `+${p.models.length - 12} more`;
				more.style.fontSize = '11px';
				more.style.color = 'var(--vscode-descriptionForeground, #888)';
			}
		}
	}

	private addTextField(parent: HTMLElement, labelText: string, value: string, onChange: (v: string) => void, placeholder = ''): void {
		const wrap = dom.append(parent, dom.$('div'));
		wrap.style.display = 'flex';
		wrap.style.flexDirection = 'column';
		wrap.style.gap = '4px';
		const label = dom.append(wrap, dom.$('label'));
		label.textContent = labelText;
		label.style.fontSize = '12px';
		label.style.fontWeight = '500';
		const input = dom.append(wrap, dom.$('input')) as HTMLInputElement;
		input.type = 'text';
		input.value = value;
		input.placeholder = placeholder;
		this.styleInput(input);
		this._renderStore.add(dom.addDisposableListener(input, 'input', () => onChange(input.value)));
	}

	private styleInput(input: HTMLInputElement): void {
		input.style.padding = '6px 9px';
		input.style.borderRadius = '4px';
		input.style.border = '1px solid var(--vscode-input-border, rgba(128,128,128,0.4))';
		input.style.background = 'var(--vscode-input-background, #1e1e1e)';
		input.style.color = 'var(--vscode-input-foreground, inherit)';
		input.style.fontSize = '12px';
		input.style.boxSizing = 'border-box';
	}

	private makeBtn(parent: HTMLElement, label: string, variant: 'primary' | 'secondary'): HTMLButtonElement {
		const btn = dom.append(parent, dom.$('button')) as HTMLButtonElement;
		btn.type = 'button';
		btn.textContent = label;
		btn.style.padding = '5px 12px';
		btn.style.borderRadius = '4px';
		btn.style.fontSize = '12px';
		btn.style.fontWeight = '600';
		btn.style.cursor = 'pointer';
		btn.style.border = variant === 'primary'
			? '1px solid transparent'
			: '1px solid var(--vscode-button-border, rgba(128,128,128,0.35))';
		btn.style.background = variant === 'primary'
			? 'var(--vscode-button-background, #0078d4)'
			: 'var(--vscode-button-secondaryBackground, rgba(128,128,128,0.18))';
		btn.style.color = variant === 'primary'
			? 'var(--vscode-button-foreground, #fff)'
			: 'var(--vscode-button-secondaryForeground, inherit)';
		return btn;
	}
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(HermesProvidersEditor, HermesProvidersEditor.ID, localize('hermesProvidersEditorTitle', "Connect LLM Provider")),
	[new SyncDescriptor(HermesProvidersEditorInput)]
);

export function openHermesProvidersEditor(editorService: { openEditor(input: EditorInput): Promise<unknown> }, instantiationService: IInstantiationService): Promise<unknown> {
	const input = instantiationService.createInstance(HermesProvidersEditorInput);
	return editorService.openEditor(input);
}
