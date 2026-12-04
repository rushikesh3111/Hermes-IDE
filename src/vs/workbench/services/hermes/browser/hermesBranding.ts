/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { FileAccess } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';

/**
 * Centralized branding asset paths relative to the compiled `out/` root.
 * Keep in sync with `build/next/resources.ts` so every desktop and packaged
 * build (Windows, Linux, macOS) bundles these assets.
 */
export const HERMES_ICON_RESOURCE = 'vs/workbench/browser/media/hermes-icon.png';
export const HERMES_WATERMARK_RESOURCE = 'vs/workbench/browser/parts/editor/media/hermes-watermark.png';
export const HERMES_WELCOME_LOGO_RESOURCE = 'vs/workbench/contrib/welcomeGettingStarted/browser/media/hermes-welcome-logo.png';

export function getHermesIconBrowserUri(): URI {
	return FileAccess.asBrowserUri(HERMES_ICON_RESOURCE);
}

export function getHermesIconFileUri(): URI {
	return FileAccess.asFileUri(HERMES_ICON_RESOURCE);
}

export function getHermesWelcomeLogoBrowserUri(): URI {
	return FileAccess.asBrowserUri(HERMES_WELCOME_LOGO_RESOURCE);
}

