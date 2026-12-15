/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableMap, IDisposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import {
	HermesCustomProviderType,
	IHermesBridgeModel,
	IHermesBridgeService,
	IHermesCustomProviderConfig,
	IHermesCustomProviderTestResult,
} from '../../../../platform/hermes/common/hermesBridge.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ChatAgentLocation } from '../../../contrib/chat/common/constants.js';
import {
	IChatMessage,
	ILanguageModelChatInfoOptions,
	ILanguageModelChatMetadataAndIdentifier,
	ILanguageModelChatProvider,
	ILanguageModelChatRequestOptions,
	ILanguageModelChatResponse,
	ILanguageModelsService,
} from '../../../contrib/chat/common/languageModels.js';
import { IAuthenticationService } from '../../authentication/common/authentication.js';
import { HermesLanguageModelProvider } from './hermesLanguageModelProvider.js';

export const IHermesCustomProviderService = createDecorator<IHermesCustomProviderService>('hermesCustomProviderService');

const PROVIDERS_STORAGE_KEY = 'hermes.customProviders.v1';
const DEFAULT_MODEL_STORAGE_KEY = 'hermes.customDefaultModel.v1';
const SECRET_PREFIX = 'hermes.customProvider.secret.';
const EXTENSION_ID = new ExtensionIdentifier('hermes.hermes-agent');

export interface IProviderPreset {
	readonly type: HermesCustomProviderType;
	readonly label: string;
	readonly defaultBaseUrl: string;
	readonly requiresApiKey: boolean;
	readonly apiKeyPlaceholder: string;
	readonly supportsDiscovery: boolean;
	readonly description: string;
}

export const HERMES_CUSTOM_PROVIDER_PRESETS: readonly IProviderPreset[] = [
	{ type: 'openai', label: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', requiresApiKey: true, apiKeyPlaceholder: 'sk-...', supportsDiscovery: true, description: 'GPT models via OpenAI API' },
	{ type: 'anthropic', label: 'Anthropic', defaultBaseUrl: 'https://api.anthropic.com/v1', requiresApiKey: true, apiKeyPlaceholder: 'sk-ant-...', supportsDiscovery: true, description: 'Claude models via Anthropic Messages API' },
	{ type: 'gemini', label: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', requiresApiKey: true, apiKeyPlaceholder: 'AIza...', supportsDiscovery: true, description: 'Gemini models via Google AI API' },
	{ type: 'copilot', label: 'GitHub Copilot', defaultBaseUrl: 'https://api.githubcopilot.com', requiresApiKey: true, apiKeyPlaceholder: 'ghp_... or sign in with GitHub', supportsDiscovery: true, description: 'GitHub Copilot models' },
	{ type: 'openrouter', label: 'OpenRouter', defaultBaseUrl: 'https://openrouter.ai/api/v1', requiresApiKey: true, apiKeyPlaceholder: 'sk-or-...', supportsDiscovery: true, description: 'Multi-provider models via OpenRouter' },
	{ type: 'deepseek', label: 'DeepSeek', defaultBaseUrl: 'https://api.deepseek.com/v1', requiresApiKey: true, apiKeyPlaceholder: 'sk-...', supportsDiscovery: true, description: 'DeepSeek reasoning & coding models' },
	{ type: 'groq', label: 'Groq', defaultBaseUrl: 'https://api.groq.com/openai/v1', requiresApiKey: true, apiKeyPlaceholder: 'gsk_...', supportsDiscovery: true, description: 'Fast inference via Groq API' },
	{ type: 'ollama', label: 'Ollama', defaultBaseUrl: 'http://localhost:11434/v1', requiresApiKey: false, apiKeyPlaceholder: '(optional for local Ollama)', supportsDiscovery: true, description: 'Local open-source models via Ollama' },
	{ type: 'azure', label: 'Azure OpenAI', defaultBaseUrl: 'https://YOUR-RESOURCE.openai.azure.com', requiresApiKey: true, apiKeyPlaceholder: 'Azure API key', supportsDiscovery: true, description: 'Azure OpenAI deployments' },
	{ type: 'custom', label: 'Custom Provider', defaultBaseUrl: 'https://api.example.com/v1', requiresApiKey: false, apiKeyPlaceholder: 'Optional API key', supportsDiscovery: true, description: 'Any OpenAI-compatible endpoint' },
];

export type CustomProviderConnectionStatus = 'connected' | 'disconnected' | 'error';

export interface IStoredCustomProvider {
	readonly id: string;
	readonly type: HermesCustomProviderType;
	name: string;
	baseUrl: string;
	customEndpoint?: string;
	manualModelIds: string[];
	azureDeployment?: string;
	azureApiVersion?: string;
	enabled: boolean;
	connected: boolean;
	status: CustomProviderConnectionStatus;
	lastError?: string;
	models: IHermesBridgeModel[];
	hasApiKey: boolean;
}

export interface ICustomProviderInput {
	readonly id?: string;
	readonly type: HermesCustomProviderType;
	readonly name: string;
	readonly baseUrl: string;
	readonly customEndpoint?: string;
	readonly apiKey?: string;
	readonly manualModelIds?: readonly string[];
	readonly azureDeployment?: string;
	readonly azureApiVersion?: string;
}

export interface IHermesCustomProviderService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeProviders: Event<void>;

	getProviders(): readonly IStoredCustomProvider[];
	getPreferredDefaultModel(): string | undefined;
	setPreferredDefaultModel(fullModelIdentifier: string | undefined): void;
	isCustomModelIdentifier(identifier: string | undefined): boolean;
	toBridgeModelId(identifier: string): string;
	getCapabilitiesForIdentifier(identifier: string): { supportsTools: boolean; providerName: string } | undefined;

	testProvider(input: ICustomProviderInput): Promise<IHermesCustomProviderTestResult>;
	connectProvider(input: ICustomProviderInput): Promise<IStoredCustomProvider>;
	updateProvider(id: string, input: ICustomProviderInput): Promise<IStoredCustomProvider>;
	refreshProviderModels(id: string): Promise<readonly IHermesBridgeModel[]>;
	disconnectProvider(id: string): Promise<void>;
	setProviderEnabled(id: string, enabled: boolean): Promise<void>;
	removeProvider(id: string): Promise<void>;
	signInGitHubForCopilot(): Promise<string | undefined>;
}

class CustomVendorLanguageModelProvider extends Disposable implements ILanguageModelChatProvider {
	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private readonly _delegate: HermesLanguageModelProvider;

	constructor(
		private readonly vendorId: string,
		private getProvider: () => IStoredCustomProvider | undefined,
		private getPreferredModel: () => string | undefined,
		bridgeService: IHermesBridgeService,
	) {
		super();
		this._delegate = this._register(new HermesLanguageModelProvider(bridgeService));
	}

	fireChanged(): void {
		this._onDidChange.fire();
	}

	async provideLanguageModelChatInfo(_options: ILanguageModelChatInfoOptions, _token: CancellationToken): Promise<ILanguageModelChatMetadataAndIdentifier[]> {
		const provider = this.getProvider();
		if (!provider || !provider.enabled || !provider.connected) {
			return [];
		}
		const preferred = this.getPreferredModel();
		return provider.models.map(m => {
			const identifier = `${this.vendorId}/${m.id}`;
			const isDefault = preferred ? preferred === identifier : false;
			return {
				identifier,
				metadata: {
					id: m.id,
					name: m.name,
					vendor: this.vendorId,
					version: '1.0',
					family: provider.type,
					extension: EXTENSION_ID,
					maxInputTokens: Math.max(4096, m.contextLength - 8192),
					maxOutputTokens: 8192,
					maxContextWindowTokens: m.contextLength,
					isUserSelectable: true,
					isDefaultForLocation: isDefault ? { [ChatAgentLocation.Chat]: true } : {},
					detail: `${provider.name}${m.isFree ? ' · Free' : ''}`,
					multiplierNumeric: m.isFree ? 0 : undefined,
					capabilities: {
						agentMode: true,
						toolCalling: m.supportsTools,
					},
				},
			};
		});
	}

	async sendChatRequest(
		modelId: string,
		messages: IChatMessage[],
		from: ExtensionIdentifier | undefined,
		options: ILanguageModelChatRequestOptions,
		token: CancellationToken
	): Promise<ILanguageModelChatResponse> {
		const provider = this.getProvider();
		if (!provider) {
			throw new Error('Custom provider not found.');
		}
		const cleanModel = modelId.startsWith(`${this.vendorId}/`) ? modelId.slice(this.vendorId.length + 1) : modelId;
		const bridgeModelId = `custom/${provider.id}/${cleanModel}`;
		return this._delegate.sendChatRequest(bridgeModelId, messages, from, options, token);
	}

	/**
	 * Estimates the token count of a message (about four characters per token).
	 */
	async provideTokenCount(_modelId: string, message: string | IChatMessage, _token: CancellationToken): Promise<number> {
		const text = typeof message === 'string'
			? message
			: message.content.map(part => part.type === 'text' ? part.value : '').join('');
		return Math.ceil(text.length / 4);
	}
}

export class HermesCustomProviderService extends Disposable implements IHermesCustomProviderService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangeProviders = this._register(new Emitter<void>());
	readonly onDidChangeProviders: Event<void> = this._onDidChangeProviders.event;

	private _providers: IStoredCustomProvider[] = [];
	private readonly _registrations = this._register(new DisposableMap<string, IDisposable & { provider: CustomVendorLanguageModelProvider; vendorId: string }>());
	private _preferredDefaultModel: string | undefined;
	private readonly bridgeService: IHermesBridgeService | undefined;
	private readonly _syncSequencer = new Sequencer();

	constructor(
		@IStorageService private readonly storageService: IStorageService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@ILanguageModelsService private readonly languageModelsService: ILanguageModelsService,
		@ILogService private readonly logService: ILogService,
		@IAuthenticationService private readonly authenticationService: IAuthenticationService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		// The bridge service only exists in the desktop app
		try {
			this.bridgeService = instantiationService.invokeFunction(a => a.get(IHermesBridgeService));
		} catch {
			this.bridgeService = undefined;
		}
		this.loadFromStorage();

		// Providers are machine specific because their API keys live in machine-local secret
		// storage. Re-store values written by older versions (target USER) so that Settings
		// Sync stops copying them to other machines. Scope and key are unchanged.
		if (this._providers.length > 0) {
			this.saveToStorage();
		}
		if (this._preferredDefaultModel) {
			this.storageService.store(DEFAULT_MODEL_STORAGE_KEY, this._preferredDefaultModel, StorageScope.PROFILE, StorageTarget.MACHINE);
		}

		// Another window (or a profile switch) changed the providers: reload them. Our own
		// writes are not `external`, so they do not trigger a reload.
		this._register(this.storageService.onDidChangeValue(StorageScope.PROFILE, PROVIDERS_STORAGE_KEY, this._store)(e => {
			if (e.external) {
				void this.reloadFromStorage();
			}
		}));
		this._register(this.storageService.onDidChangeValue(StorageScope.PROFILE, DEFAULT_MODEL_STORAGE_KEY, this._store)(e => {
			if (e.external) {
				void this.reloadFromStorage();
			}
		}));

		void this.syncAllToBridgeAndLanguageModels(true);
	}

	private loadFromStorage(): void {
		this._providers = [];
		try {
			this._preferredDefaultModel = this.storageService.get(DEFAULT_MODEL_STORAGE_KEY, StorageScope.PROFILE) || undefined;
			const raw = this.storageService.get(PROVIDERS_STORAGE_KEY, StorageScope.PROFILE);
			if (!raw) {
				return;
			}
			const parsed = JSON.parse(raw) as IStoredCustomProvider[];
			if (Array.isArray(parsed)) {
				this._providers = parsed.filter(p => p && typeof p.id === 'string' && typeof p.type === 'string');
			}
		} catch {
			this._providers = [];
		}
	}

	private saveToStorage(): void {
		this.storageService.store(PROVIDERS_STORAGE_KEY, JSON.stringify(this._providers), StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	/**
	 * Replaces the in-memory providers with the stored ones after another window changed them,
	 * so that a later save from this window does not overwrite that window's changes.
	 */
	private async reloadFromStorage(): Promise<void> {
		const previous = this._providers;
		this.loadFromStorage();
		for (const p of previous) {
			if (!this._providers.some(current => current.id === p.id)) {
				this.unregisterLanguageModels(p);
			}
		}
		await this.syncAllToBridgeAndLanguageModels();
		this._onDidChangeProviders.fire();
	}

	getProviders(): readonly IStoredCustomProvider[] {
		return this._providers;
	}

	getPreferredDefaultModel(): string | undefined {
		return this._preferredDefaultModel;
	}

	setPreferredDefaultModel(fullModelIdentifier: string | undefined): void {
		this._preferredDefaultModel = fullModelIdentifier;
		if (fullModelIdentifier) {
			this.storageService.store(DEFAULT_MODEL_STORAGE_KEY, fullModelIdentifier, StorageScope.PROFILE, StorageTarget.MACHINE);
		} else {
			this.storageService.remove(DEFAULT_MODEL_STORAGE_KEY, StorageScope.PROFILE);
		}
		for (const reg of this._registrations.values()) {
			reg.provider.fireChanged();
		}
		this._onDidChangeProviders.fire();
	}

	isCustomModelIdentifier(identifier: string | undefined): boolean {
		return Boolean(identifier && identifier.startsWith('hermes-custom-'));
	}

	toBridgeModelId(identifier: string): string {
		if (!identifier.startsWith('hermes-custom-')) {
			return identifier;
		}
		const slashIdx = identifier.indexOf('/');
		if (slashIdx <= 0) {
			return identifier;
		}
		const vendorId = identifier.slice(0, slashIdx);
		const modelId = identifier.slice(slashIdx + 1);
		const providerId = vendorId.replace(/^hermes-custom-/, '');
		return `custom/${providerId}/${modelId}`;
	}

	getCapabilitiesForIdentifier(identifier: string): { supportsTools: boolean; providerName: string } | undefined {
		if (!this.isCustomModelIdentifier(identifier)) {
			return undefined;
		}
		const slashIdx = identifier.indexOf('/');
		if (slashIdx <= 0) {
			return undefined;
		}
		const providerId = identifier.slice(0, slashIdx).replace(/^hermes-custom-/, '');
		const modelId = identifier.slice(slashIdx + 1);
		const provider = this._providers.find(p => p.id === providerId);
		if (!provider) {
			return undefined;
		}
		const model = provider.models.find(m => m.id === modelId);
		return {
			supportsTools: model?.supportsTools ?? true,
			providerName: provider.name,
		};
	}

	private async resolveApiKeyForInput(input: ICustomProviderInput): Promise<string | undefined> {
		if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
			return input.apiKey.trim();
		}
		if (input.id) {
			return (await this.secretStorageService.get(`${SECRET_PREFIX}${input.id}`)) || undefined;
		}
		return undefined;
	}

	private toBridgeConfig(p: IStoredCustomProvider, apiKey: string | undefined): IHermesCustomProviderConfig {
		return {
			id: p.id,
			type: p.type,
			name: p.name,
			baseUrl: p.baseUrl,
			customEndpoint: p.customEndpoint,
			apiKey,
			manualModelIds: p.manualModelIds,
			azureDeployment: p.azureDeployment,
			azureApiVersion: p.azureApiVersion,
			enabled: p.enabled && p.connected,
		};
	}

	/**
	 * Pushes the current providers to the bridge and the Chat model picker. Runs are queued so
	 * that the last run always reflects the latest provider list.
	 *
	 * @param disconnectProvidersWithoutApiKey mark providers whose API key is missing from secret
	 * storage (for example a provider list copied from another machine) as disconnected.
	 */
	private syncAllToBridgeAndLanguageModels(disconnectProvidersWithoutApiKey = false): Promise<void> {
		return this._syncSequencer.queue(async () => {
			const configs: IHermesCustomProviderConfig[] = [];
			let changed = false;
			for (const p of this._providers) {
				const key = p.hasApiKey ? (await this.secretStorageService.get(`${SECRET_PREFIX}${p.id}`)) || undefined : undefined;
				if (disconnectProvidersWithoutApiKey && p.hasApiKey && !key && p.connected) {
					p.connected = false;
					p.status = 'disconnected';
					p.lastError = localize('hermes.customProviderMissingApiKey', "The API key for this provider was not found on this machine. Edit the provider and enter the API key to reconnect.");
					changed = true;
				}
				configs.push(this.toBridgeConfig(p, key));
				// Skip providers replaced or removed while awaiting secrets, a queued run handles the new list
				if (this._providers.includes(p)) {
					this.syncLanguageModelRegistration(p);
				}
			}
			if (changed) {
				this.saveToStorage();
			}
			if (this.bridgeService) {
				await this.bridgeService.syncCustomProviders(configs).catch(err => {
					this.logService.warn('[hermes-custom-providers] Failed to sync providers to bridge:', err);
				});
			}
			if (changed) {
				this._onDidChangeProviders.fire();
			}
		});
	}

	private unregisterLanguageModels(provider: IStoredCustomProvider): void {
		this._registrations.deleteAndDispose(provider.id);
		this.languageModelsService.deltaLanguageModelChatProviderDescriptors([], [{
			vendor: `hermes-custom-${provider.id}`,
			displayName: provider.name,
			configuration: undefined,
			managementCommand: undefined,
			when: undefined,
			icon: Codicon.plug,
		}]);
	}

	private syncLanguageModelRegistration(provider: IStoredCustomProvider): void {
		const vendorId = `hermes-custom-${provider.id}`;
		const active = provider.enabled && provider.connected && provider.models.length > 0;
		const existing = this._registrations.get(provider.id);

		if (!active) {
			if (existing) {
				this.unregisterLanguageModels(provider);
			}
			return;
		}

		if (existing) {
			existing.provider.fireChanged();
			return;
		}

		if (!this.bridgeService) {
			return;
		}

		this.languageModelsService.deltaLanguageModelChatProviderDescriptors([{
			vendor: vendorId,
			displayName: provider.name,
			configuration: undefined,
			managementCommand: undefined,
			when: undefined,
			icon: Codicon.plug,
		}], []);

		const lmProvider = new CustomVendorLanguageModelProvider(
			vendorId,
			() => this._providers.find(p => p.id === provider.id),
			() => this._preferredDefaultModel,
			this.bridgeService,
		);
		const regDisposable = this.languageModelsService.registerLanguageModelProvider(vendorId, lmProvider);
		this._registrations.set(provider.id, {
			vendorId,
			provider: lmProvider,
			dispose: () => {
				regDisposable.dispose();
				lmProvider.dispose();
			},
		});
	}

	async testProvider(input: ICustomProviderInput): Promise<IHermesCustomProviderTestResult> {
		if (!this.bridgeService) {
			return { ok: false, status: 503, message: 'Hermes bridge service is unavailable.', models: [], latencyMs: 0 };
		}
		const apiKey = await this.resolveApiKeyForInput(input);
		return this.bridgeService.testCustomProvider({
			id: input.id || `test-${Date.now()}`,
			type: input.type,
			name: input.name.trim() || input.type,
			baseUrl: input.baseUrl.trim(),
			customEndpoint: input.customEndpoint?.trim() || undefined,
			apiKey,
			manualModelIds: (input.manualModelIds ?? []).map(s => s.trim()).filter(Boolean),
			azureDeployment: input.azureDeployment?.trim() || undefined,
			azureApiVersion: input.azureApiVersion?.trim() || undefined,
			enabled: true,
		});
	}

	async connectProvider(input: ICustomProviderInput): Promise<IStoredCustomProvider> {
		const id = input.id || `${input.type}-${Date.now().toString(36)}`;
		const apiKey = await this.resolveApiKeyForInput({ ...input, id });
		const testRes = await this.testProvider({ ...input, id, apiKey });
		if (!testRes.ok) {
			throw new Error(testRes.message);
		}

		if (apiKey) {
			await this.secretStorageService.set(`${SECRET_PREFIX}${id}`, apiKey);
		} else {
			await this.secretStorageService.delete(`${SECRET_PREFIX}${id}`);
		}

		const stored: IStoredCustomProvider = {
			id,
			type: input.type,
			name: input.name.trim() || input.type,
			baseUrl: input.baseUrl.trim(),
			customEndpoint: input.customEndpoint?.trim() || undefined,
			manualModelIds: (input.manualModelIds ?? []).map(s => s.trim()).filter(Boolean),
			azureDeployment: input.azureDeployment?.trim() || undefined,
			azureApiVersion: input.azureApiVersion?.trim() || undefined,
			enabled: true,
			connected: true,
			status: 'connected',
			models: [...testRes.models],
			hasApiKey: Boolean(apiKey),
		};

		const idx = this._providers.findIndex(p => p.id === id);
		if (idx >= 0) {
			this._providers[idx] = stored;
		} else {
			this._providers.push(stored);
		}
		this.saveToStorage();
		await this.syncAllToBridgeAndLanguageModels();
		this._onDidChangeProviders.fire();
		return stored;
	}

	async updateProvider(id: string, input: ICustomProviderInput): Promise<IStoredCustomProvider> {
		return this.connectProvider({ ...input, id });
	}

	async refreshProviderModels(id: string): Promise<readonly IHermesBridgeModel[]> {
		const provider = this._providers.find(p => p.id === id);
		// Refreshing never connects a provider: only connectProvider tests it and syncs the bridge.
		if (!provider || !provider.connected || !this.bridgeService) {
			return [];
		}
		const apiKey = provider.hasApiKey ? (await this.secretStorageService.get(`${SECRET_PREFIX}${id}`)) || undefined : undefined;
		try {
			const models = await this.bridgeService.discoverCustomProviderModels(this.toBridgeConfig(provider, apiKey));
			// The provider may have been disconnected, removed or reloaded while discovering
			const current = this._providers.find(p => p.id === id);
			if (!current?.connected) {
				return models;
			}
			current.models = [...models];
			current.status = 'connected';
			current.lastError = undefined;
			this.saveToStorage();
			this.syncLanguageModelRegistration(current);
			this._onDidChangeProviders.fire();
			return models;
		} catch (err) {
			const current = this._providers.find(p => p.id === id);
			if (current) {
				current.status = 'error';
				current.lastError = err instanceof Error ? err.message : String(err);
				this.saveToStorage();
				this._onDidChangeProviders.fire();
			}
			throw err;
		}
	}

	async disconnectProvider(id: string): Promise<void> {
		const provider = this._providers.find(p => p.id === id);
		if (!provider) {
			return;
		}
		provider.connected = false;
		provider.status = 'disconnected';
		this.saveToStorage();
		await this.syncAllToBridgeAndLanguageModels();
		this._onDidChangeProviders.fire();
	}

	async setProviderEnabled(id: string, enabled: boolean): Promise<void> {
		const provider = this._providers.find(p => p.id === id);
		if (!provider) {
			return;
		}
		// Enabling keeps the connection state: a disconnected provider stays disconnected until
		// it is reconnected (and tested) through connectProvider.
		provider.enabled = enabled;
		this.saveToStorage();
		await this.syncAllToBridgeAndLanguageModels();
		this._onDidChangeProviders.fire();
	}

	async removeProvider(id: string): Promise<void> {
		const idx = this._providers.findIndex(p => p.id === id);
		if (idx < 0) {
			return;
		}
		const [removed] = this._providers.splice(idx, 1);
		// Save before awaiting so that a reload triggered by another window cannot bring it back
		this.saveToStorage();
		if (this._preferredDefaultModel?.startsWith(`hermes-custom-${removed.id}/`)) {
			this.setPreferredDefaultModel(undefined);
		}
		this.unregisterLanguageModels(removed);
		await this.secretStorageService.delete(`${SECRET_PREFIX}${id}`);
		await this.syncAllToBridgeAndLanguageModels();
		this._onDidChangeProviders.fire();
	}

	async signInGitHubForCopilot(): Promise<string | undefined> {
		const sessions = await this.authenticationService.getSessions('github', ['read:user']);
		if (sessions.length > 0) {
			return sessions[0].accessToken;
		}
		const created = await this.authenticationService.createSession('github', ['read:user']);
		return created.accessToken;
	}
}

registerSingleton(IHermesCustomProviderService, HermesCustomProviderService, InstantiationType.Delayed);
