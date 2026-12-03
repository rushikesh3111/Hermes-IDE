/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableMap, IDisposable } from '../../../../base/common/lifecycle.js';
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
		return provider.models.map((m, idx) => {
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
					isDefaultForLocation: isDefault ? { [ChatAgentLocation.Chat]: true } : (idx === 0 && !preferred ? undefined : undefined),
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
}

export class HermesCustomProviderService extends Disposable implements IHermesCustomProviderService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangeProviders = this._register(new Emitter<void>());
	readonly onDidChangeProviders: Event<void> = this._onDidChangeProviders.event;

	private _providers: IStoredCustomProvider[] = [];
	private readonly _registrations = this._register(new DisposableMap<string, IDisposable & { provider: CustomVendorLanguageModelProvider; vendorId: string }>());
	private _preferredDefaultModel: string | undefined;
	private readonly bridgeService: IHermesBridgeService | undefined;

	constructor(
		@IStorageService private readonly storageService: IStorageService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@ILanguageModelsService private readonly languageModelsService: ILanguageModelsService,
		@ILogService private readonly logService: ILogService,
		@IAuthenticationService private readonly authenticationService: IAuthenticationService,
		@IInstantiationService instantiationService?: IInstantiationService,
		overrideBridgeService?: IHermesBridgeService,
	) {
		super();
		if (overrideBridgeService) {
			this.bridgeService = overrideBridgeService;
		} else if (instantiationService) {
			try {
				this.bridgeService = instantiationService.invokeFunction(a => a.get(IHermesBridgeService));
			} catch {
				this.bridgeService = undefined;
			}
		}
		this.loadFromStorage();
		void this.syncAllToBridgeAndLanguageModels();
	}

	private loadFromStorage(): void {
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
		this.storageService.store(PROVIDERS_STORAGE_KEY, JSON.stringify(this._providers), StorageScope.PROFILE, StorageTarget.USER);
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
			this.storageService.store(DEFAULT_MODEL_STORAGE_KEY, fullModelIdentifier, StorageScope.PROFILE, StorageTarget.USER);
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

	private async syncAllToBridgeAndLanguageModels(): Promise<void> {
		const configs: IHermesCustomProviderConfig[] = [];
		for (const p of this._providers) {
			const key = p.hasApiKey ? (await this.secretStorageService.get(`${SECRET_PREFIX}${p.id}`)) || undefined : undefined;
			configs.push(this.toBridgeConfig(p, key));
			this.syncLanguageModelRegistration(p);
		}
		if (this.bridgeService) {
			await this.bridgeService.syncCustomProviders(configs).catch(err => {
				this.logService.warn('[hermes-custom-providers] Failed to sync providers to bridge:', err);
			});
		}
	}

	private syncLanguageModelRegistration(provider: IStoredCustomProvider): void {
		const vendorId = `hermes-custom-${provider.id}`;
		const active = provider.enabled && provider.connected && provider.models.length > 0;
		const existing = this._registrations.get(provider.id);

		if (!active) {
			if (existing) {
				this._registrations.deleteAndDispose(provider.id);
				this.languageModelsService.deltaLanguageModelChatProviderDescriptors([], [{
					vendor: vendorId,
					displayName: provider.name,
					isDefault: false,
					icon: Codicon.plug,
				}]);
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
			isDefault: false,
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
		if (!provider || !this.bridgeService) {
			return [];
		}
		const apiKey = provider.hasApiKey ? (await this.secretStorageService.get(`${SECRET_PREFIX}${id}`)) || undefined : undefined;
		try {
			const models = await this.bridgeService.discoverCustomProviderModels(this.toBridgeConfig(provider, apiKey));
			provider.models = [...models];
			provider.status = 'connected';
			provider.connected = true;
			provider.lastError = undefined;
			this.saveToStorage();
			this.syncLanguageModelRegistration(provider);
			this._onDidChangeProviders.fire();
			return models;
		} catch (err) {
			provider.status = 'error';
			provider.lastError = err instanceof Error ? err.message : String(err);
			this.saveToStorage();
			this._onDidChangeProviders.fire();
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
		provider.enabled = enabled;
		if (enabled && !provider.connected) {
			provider.connected = true;
			provider.status = 'connected';
		}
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
		if (this._preferredDefaultModel?.startsWith(`hermes-custom-${removed.id}/`)) {
			this.setPreferredDefaultModel(undefined);
		}
		await this.secretStorageService.delete(`${SECRET_PREFIX}${id}`);
		this._registrations.deleteAndDispose(id);
		this.languageModelsService.deltaLanguageModelChatProviderDescriptors([], [{
			vendor: `hermes-custom-${removed.id}`,
			displayName: removed.name,
			isDefault: false,
			icon: Codicon.plug,
		}]);
		this.saveToStorage();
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
