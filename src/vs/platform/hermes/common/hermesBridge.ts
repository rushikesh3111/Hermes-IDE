/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

export const HERMES_BRIDGE_CHANNEL_NAME = 'hermesBridge';

export const IHermesBridgeService = createDecorator<IHermesBridgeService>('hermesBridgeService');

/**
 * Neutral engine identifier exposed to the UI; upstream provider details remain internal.
 */
export type HermesModelEngine = 'primary' | 'secondary';

export interface IHermesBridgeModel {
	readonly id: string;
	readonly name: string;
	readonly contextLength: number;
	readonly isFree: boolean;
	readonly supportsTools: boolean;
}

export type HermesProviderErrorType = 'rate_limit' | 'auth_required' | 'transient' | 'other';

export interface IHermesBridgeError {
	readonly engine: HermesModelEngine;
	readonly code: number;
	readonly message: string;
	readonly isRateLimit: boolean;
	readonly isAuthRequired?: boolean;
	readonly errorType?: HermesProviderErrorType;
	readonly retryAfterSeconds?: number;
}

export interface IHermesBridgeConfig {
	readonly engine?: HermesModelEngine;
	readonly apiKey?: string;
	readonly preferredPort?: number;
	readonly bindHost?: string;
	readonly freeOnly?: boolean;
}

export interface IHermesGatewayEventMsg {
	readonly type: string;
	readonly sessionId: string;
	readonly payload: Record<string, unknown>;
}

export interface IHermesGatewayServerRequest {
	readonly id: string | number;
	readonly method: string;
	readonly sessionId: string;
	readonly params: Record<string, unknown>;
}

export interface IHermesGatewayRequestCancel {
	readonly id: string | number;
	readonly method?: string;
	readonly reason?: string;
}

export interface IHermesSafePathResult {
	readonly resolvedPath: string;
	readonly relativePath: string;
}

export interface IHermesCommandResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

export interface IHermesStagedCommandFile {
	readonly filePath: string;
	readonly operation: 'create' | 'edit' | 'delete' | 'rename';
	readonly content: string;
	readonly renameTo?: string;
}

export interface IHermesCapturedWorkspaceChange {
	readonly filePath: string;
	readonly operation: 'create' | 'edit' | 'delete';
	readonly originalContent: string;
	readonly proposedContent: string;
}

export type HermesWorkspaceSnapshot = Record<string, { readonly mtimeMs: number; readonly size: number; readonly content?: string }>;

export interface IHermesHttpResponse<T = unknown> {
	readonly status: number;
	readonly ok: boolean;
	readonly data: T;
	readonly error?: string;
}

export interface IHermesSkillDeleteResult {
	readonly success: boolean;
	readonly message?: string;
	readonly error?: string;
}

export type HermesCustomProviderType =
	| 'openai'
	| 'anthropic'
	| 'gemini'
	| 'copilot'
	| 'openrouter'
	| 'deepseek'
	| 'groq'
	| 'ollama'
	| 'azure'
	| 'custom';

export interface IHermesCustomProviderConfig {
	readonly id: string;
	readonly type: HermesCustomProviderType;
	readonly name: string;
	readonly baseUrl: string;
	readonly customEndpoint?: string;
	readonly apiKey?: string;
	readonly manualModelIds?: readonly string[];
	readonly azureDeployment?: string;
	readonly azureApiVersion?: string;
	readonly enabled: boolean;
}

export interface IHermesCustomProviderTestResult {
	readonly ok: boolean;
	readonly status: number;
	readonly message: string;
	readonly models: readonly IHermesBridgeModel[];
	readonly latencyMs: number;
}

export interface IHermesBridgeService {
	readonly _serviceBrand: undefined;

	readonly onDidModelsChange: Event<readonly IHermesBridgeModel[]>;
	readonly onDidProviderError: Event<IHermesBridgeError>;
	readonly onDidGatewayEvent: Event<IHermesGatewayEventMsg>;
	readonly onDidGatewayServerRequest: Event<IHermesGatewayServerRequest>;
	readonly onDidGatewayRequestCancel: Event<IHermesGatewayRequestCancel>;
	readonly onDidGatewayClose: Event<string | undefined>;

	getBridgeUrl(): Promise<string>;
	getBridgeToken(): Promise<string>;
	getEngine(): Promise<HermesModelEngine>;
	listModels(forceRefresh?: boolean): Promise<readonly IHermesBridgeModel[]>;
	configure(config: IHermesBridgeConfig): Promise<void>;
	syncCustomProviders(providers: readonly IHermesCustomProviderConfig[]): Promise<void>;
	testCustomProvider(config: IHermesCustomProviderConfig): Promise<IHermesCustomProviderTestResult>;
	discoverCustomProviderModels(config: IHermesCustomProviderConfig): Promise<readonly IHermesBridgeModel[]>;
	runCommand(cwd: string, command: string): Promise<IHermesCommandResult>;
	runCommandInStagedOverlay(cwd: string, command: string, stagedFiles: readonly IHermesStagedCommandFile[]): Promise<IHermesCommandResult>;
	snapshotWorkspaceFiles(cwd: string): Promise<HermesWorkspaceSnapshot>;
	captureAndRestoreWorkspaceChanges(cwd: string, baseline: HermesWorkspaceSnapshot, restoreOriginals: boolean): Promise<readonly IHermesCapturedWorkspaceChange[]>;
	resolveSafeWorkspacePath(workspaceRoot: string, targetPath: string): Promise<IHermesSafePathResult>;

	gatewayConnect(url: string, authToken?: string): Promise<void>;
	gatewayDisconnect(): Promise<void>;
	gatewayRequest(method: string, params?: Record<string, unknown>): Promise<unknown>;
	gatewayRespondServerRequest(id: string | number, result?: unknown, error?: { code: number; message: string }): Promise<void>;
	gatewayHttpRequest(method: string, path: string, body?: unknown): Promise<IHermesHttpResponse>;
	deleteLocalSkill(name: string): Promise<IHermesSkillDeleteResult>;
}

