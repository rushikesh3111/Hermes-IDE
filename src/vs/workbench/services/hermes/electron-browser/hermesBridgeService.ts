/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { HERMES_BRIDGE_CHANNEL_NAME, IHermesBridgeService } from '../../../../platform/hermes/common/hermesBridge.js';
import { registerMainProcessRemoteService } from '../../../../platform/ipc/electron-browser/services.js';

registerMainProcessRemoteService(IHermesBridgeService, HERMES_BRIDGE_CHANNEL_NAME);

