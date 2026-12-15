/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { IHermesGatewayRequestCancel, IHermesGatewayServerRequest } from '../../../../platform/hermes/common/hermesBridge.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export const IHermesService = createDecorator<IHermesService>('hermesService');

export type HermesExecutionMode = 'review' | 'autoApply' | 'readOnly';

export enum HermesConfiguration {
	GatewayUrl = 'hermes.gatewayUrl',
	AuthToken = 'hermes.authToken',
	AutoConnect = 'hermes.autoConnect',
	ModelEngine = 'hermes.modelEngine',
	FreeModelsOnly = 'hermes.freeModelsOnly',
	ModelApiKey = 'hermes.modelApiKey',
	BridgePort = 'hermes.bridgePort',
	BridgeHost = 'hermes.bridgeHost',
	ExecutionMode = 'hermes.executionMode',
}

export enum HermesConnectionState {
	Disconnected = 'disconnected',
	Connecting = 'connecting',
	Connected = 'connected',
	Error = 'error',
}

export interface IHermesGatewayEvent {
	readonly type: string;
	readonly sessionId: string;
	readonly payload: Record<string, unknown>;
}

export interface IHermesService {
	readonly _serviceBrand: undefined;

	readonly connectionState: HermesConnectionState;
	readonly gatewayUrl: string;
	readonly lastError: string | undefined;

	readonly onDidChangeConnectionState: Event<HermesConnectionState>;
	readonly onDidReceiveEvent: Event<IHermesGatewayEvent>;
	readonly onDidReceiveServerRequest: Event<IHermesGatewayServerRequest>;
	readonly onDidReceiveRequestCancel: Event<IHermesGatewayRequestCancel>;

	connect(url?: string, authToken?: string): Promise<void>;
	disconnect(): void;

	createSession(cwd?: string): Promise<string>;
	submitPrompt(sessionId: string, text: string): Promise<void>;
	interruptSession(sessionId: string): Promise<void>;
	respondServerRequest(id: string | number, result?: unknown, error?: { code: number; message: string }): Promise<void>;
	configureModelBridge(baseUrl: string, modelId?: string, sessionId?: string): Promise<void>;
	/**
	 * Sends an HTTP request to the gateway. It fails after `timeoutMs`; by default 60 seconds for
	 * reads (GET, HEAD) and 5 minutes for other methods.
	 */
	gatewayHttpRequest<T = unknown>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
	deleteLocalSkill(name: string): Promise<{ success: boolean; message?: string; error?: string }>;
}

