/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { HermesConfiguration } from '../common/hermesService.js';

/**
 * Hermes credentials kept in the OS secret store instead of settings.json.
 *
 * Older versions stored them in plain-text settings. When the secret store is
 * persisted (OS keyring / safeStorage available), a value found in settings is
 * moved into the secret store and removed from settings. When the secret store
 * is in-memory only (no keyring), the setting keeps being used so the value is
 * not lost on restart.
 */
export const enum HermesSecretKey {
	GatewayAuthToken = 'hermes.secret.gatewayAuthToken',
	ModelApiKey = 'hermes.secret.modelApiKey',
}

function settingFor(key: HermesSecretKey): string {
	return key === HermesSecretKey.GatewayAuthToken ? HermesConfiguration.AuthToken : HermesConfiguration.ModelApiKey;
}

async function isSecretStorePersisted(secretStorageService: ISecretStorageService): Promise<boolean> {
	if (secretStorageService.type === 'unknown') {
		// The type is decided on first use
		await secretStorageService.get('hermes.secret.probe').catch(() => undefined);
	}
	return secretStorageService.type === 'persisted';
}

/**
 * Where the last settings.json value that was moved is kept (in the secret store, as it is a credential).
 * A value still in settings.json after it was moved (settings.json could not be written, or Settings Sync
 * brought it back) is then known to be old, and does not replace a newer stored credential.
 */
function movedValueKey(key: HermesSecretKey): string {
	return `${key}.movedFromSettings`;
}

/** Removes the plain-text value from settings.json. Fails quietly: it is tried again on the next read. */
async function removeLegacySetting(key: HermesSecretKey, configurationService: IConfigurationService, logService?: ILogService): Promise<void> {
	try {
		await configurationService.updateValue(settingFor(key), undefined, {}, ConfigurationTarget.USER, { donotNotifyError: true });
	} catch (err) {
		logService?.warn(`[hermes] Could not remove ${settingFor(key)} from settings.json:`, err instanceof Error ? err.message : String(err));
	}
}

function legacySettingValue(configurationService: IConfigurationService, key: HermesSecretKey): string {
	const value = configurationService.getValue<unknown>(settingFor(key));
	return typeof value === 'string' ? value.trim() : '';
}

/**
 * Returns the stored credential ('' when none). Moves a plain-text value from
 * settings.json into the secret store on first read.
 */
export async function readHermesSecret(
	key: HermesSecretKey,
	secretStorageService: ISecretStorageService,
	configurationService: IConfigurationService,
	logService?: ILogService,
): Promise<string> {
	const legacy = legacySettingValue(configurationService, key);
	if (!await isSecretStorePersisted(secretStorageService)) {
		return legacy;
	}
	if (legacy) {
		try {
			const moved = (await secretStorageService.get(movedValueKey(key)))?.trim();
			if (moved !== legacy) {
				// A value put in settings.json since the last move: it becomes the stored credential. Stored only
				// when it differs, as every store fires a change (and the change handlers read it again).
				if (((await secretStorageService.get(key))?.trim() ?? '') !== legacy) {
					await secretStorageService.set(key, legacy);
				}
				await secretStorageService.set(movedValueKey(key), legacy);
				logService?.info(`[hermes] Moved ${settingFor(key)} from settings.json to the secret store`);
			}
		} catch (err) {
			logService?.warn(`[hermes] Could not move ${settingFor(key)} to the secret store:`, err instanceof Error ? err.message : String(err));
			return legacy;
		}
		await removeLegacySetting(key, configurationService, logService);
	}
	return (await secretStorageService.get(key))?.trim() ?? '';
}

/** Stores a credential (empty value deletes it). */
export async function writeHermesSecret(
	key: HermesSecretKey,
	value: string,
	secretStorageService: ISecretStorageService,
	configurationService: IConfigurationService,
): Promise<void> {
	const trimmed = value.trim();
	if (!await isSecretStorePersisted(secretStorageService)) {
		await configurationService.updateValue(settingFor(key), trimmed || undefined, ConfigurationTarget.USER);
		return;
	}
	if (trimmed) {
		await secretStorageService.set(key, trimmed);
	} else {
		await secretStorageService.delete(key);
	}
	const legacy = legacySettingValue(configurationService, key);
	if (legacy) {
		// Marked as moved first: if settings.json cannot be written, the old value there must not replace this one
		await secretStorageService.set(movedValueKey(key), legacy);
		await configurationService.updateValue(settingFor(key), undefined, ConfigurationTarget.USER);
	}
}

/** Fires when the credential changes, in the secret store or in settings. */
export function onDidChangeHermesSecret(
	key: HermesSecretKey,
	secretStorageService: ISecretStorageService,
	configurationService: IConfigurationService,
): Event<void> {
	return Event.any(
		Event.map(Event.filter(secretStorageService.onDidChangeSecret, changed => changed === key), () => undefined),
		Event.map(Event.filter(configurationService.onDidChangeConfiguration, e => e.affectsConfiguration(settingFor(key))), () => undefined),
	);
}
