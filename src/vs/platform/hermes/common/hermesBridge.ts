/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

export const HERMES_BRIDGE_CHANNEL_NAME = 'hermesBridge';

/**
 * Request header the Hermes-IDE workbench sends to the model bridge so it can enable workbench-only
 * behavior, such as keeping truncation markers on emulated tool calls.
 */
export const HERMES_WORKBENCH_CLIENT_HEADER = 'x-hermes-client';
export const HERMES_WORKBENCH_CLIENT_VALUE = 'hermes-ide-workbench';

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
	readonly timedOut?: boolean;
}

/**
 * A text file that was created, edited or deleted in the workspace since a snapshot was taken.
 */
export interface IHermesCapturedWorkspaceChange {
	/** Path relative to the workspace root, using `/` separators. */
	readonly filePath: string;
	readonly operation: 'create' | 'edit' | 'delete';
	readonly originalContent: string;
	readonly proposedContent: string;
}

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
	/**
	 * Records the text files of a workspace in the main process and returns an id for
	 * {@link diffWorkspaceSnapshot}. File contents never cross the IPC boundary.
	 */
	createWorkspaceSnapshot(cwd: string): Promise<string>;
	/**
	 * Lists the text files created, edited or deleted since the snapshot was taken or last diffed,
	 * and moves the snapshot forward to the current state. With `restoreOriginals` the changes are
	 * undone on disk instead (used by Read-Only Mode).
	 */
	diffWorkspaceSnapshot(snapshotId: string, restoreOriginals: boolean): Promise<readonly IHermesCapturedWorkspaceChange[]>;
	/**
	 * Re-reads the given workspace-relative files into every snapshot of the workspace, so that
	 * changes the IDE makes itself (such as reverting a rejected change) are not reported by
	 * {@link diffWorkspaceSnapshot}.
	 */
	refreshWorkspaceSnapshots(cwd: string, relativePaths: readonly string[]): Promise<void>;
	disposeWorkspaceSnapshot(snapshotId: string): Promise<void>;
	resolveSafeWorkspacePath(workspaceRoot: string, targetPath: string): Promise<IHermesSafePathResult>;

	/**
	 * Connects to the gateway, replacing the current connection. A connect that is still in progress
	 * when `gatewayConnect` or `gatewayDisconnect` is called again closes its socket and fails.
	 */
	gatewayConnect(url: string, authToken?: string): Promise<void>;
	gatewayDisconnect(): Promise<void>;
	/**
	 * Sends a JSON-RPC request. It fails when the gateway does not answer within `timeoutMs`
	 * (60 seconds by default) or when the connection closes first.
	 */
	gatewayRequest(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
	gatewayRespondServerRequest(id: string | number, result?: unknown, error?: { code: number; message: string }): Promise<void>;
	/** Sends an HTTP request to the gateway; it fails after `timeoutMs` (60 seconds by default). */
	gatewayHttpRequest(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<IHermesHttpResponse>;
	deleteLocalSkill(name: string): Promise<IHermesSkillDeleteResult>;
}

