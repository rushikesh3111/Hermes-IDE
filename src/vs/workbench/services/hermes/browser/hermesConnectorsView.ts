/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { Extensions as ViewContainerExtensions, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainerLocation, WindowEnablement } from '../../../common/views.js';
import { IHermesConnectorItem, IHermesEcosystemService } from './hermesEcosystemService.js';

export const HERMES_CONNECTORS_CONTAINER_ID = 'workbench.view.hermesConnectors';
export const HERMES_CONNECTORS_VIEW_ID = 'workbench.view.hermesConnectors.list';
const hermesConnectorsIcon = registerIcon('hermes-connectors-view-icon', Codicon.link, localize('hermesConnectorsIcon', "View icon of the Hermes Connectors sidebar."));

type ConnectorFilter = 'all' | 'installed' | 'enabled' | 'available';

export class HermesConnectorsViewPane extends ViewPane {
	private _bodyEl: HTMLElement | undefined;
	private _listEl: HTMLElement | undefined;
	private _searchQuery = '';
	private _filter: ConnectorFilter = 'all';
	private _configuringConnector: IHermesConnectorItem | undefined;
	/** Values typed into the setup form (env var name to value), kept so a re-render does not clear them. */
	private readonly _configValues = new Map<string, string>();
	/** Whether the setup form is what is currently rendered. */
	private _configFormRendered = false;
	private readonly _busy = new Set<string>();

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IHermesEcosystemService private readonly ecosystemService: IHermesEcosystemService,
		@ICommandService private readonly commandService: ICommandService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this._register(this.ecosystemService.onDidChangeConnectors(() => {
			if (this._configFormRendered && this.ecosystemService.isConnected) {
				return; // leave an open setup form alone: a background refresh must not interrupt typing
			}
			this.renderContent();
		}));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const body = dom.append(container, dom.$('div'));
		body.style.cssText = 'display:flex;flex-direction:column;height:100%;overflow:hidden;font-size:12px;';
		this._bodyEl = body;
		this.renderContent();
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		if (this._bodyEl) {
			this._bodyEl.style.height = `${height}px`;
			this._bodyEl.style.width = `${width}px`;
		}
	}

	override setVisible(visible: boolean): void {
		super.setVisible(visible);
		if (visible && this.ecosystemService.isConnected) {
			this.ecosystemService.refreshConnectors(false).catch(() => undefined); // refetches only once the cached list has expired
		}
	}

	private renderContent(): void {
		if (!this._bodyEl) {
			return;
		}
		dom.clearNode(this._bodyEl);
		this._configFormRendered = false;

		if (!this.ecosystemService.isConnected) {
			const box = dom.append(this._bodyEl, dom.$('div'));
			box.style.cssText = 'margin:8px;padding:16px 12px;border:1px solid var(--vscode-panel-border);border-radius:4px;display:flex;flex-direction:column;gap:8px;align-items:flex-start;';
			const title = dom.append(box, dom.$('div'));
			title.style.cssText = 'font-weight:600;color:var(--vscode-foreground);';
			title.textContent = localize('hermes.connectors.disconnectedTitle', "Hermes Backend Disconnected");
			const desc = dom.append(box, dom.$('div'));
			desc.style.cssText = 'color:var(--vscode-descriptionForeground);line-height:1.4;';
			desc.textContent = localize('hermes.connectors.disconnectedDesc', "Connect to a Hermes backend to browse and connect MCP and application integrations.");
			const btn = dom.append(box, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			btn.style.cssText = 'padding:5px 10px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:12px;';
			btn.textContent = localize('hermes.connectors.connectBtn', "Connect Hermes");
			btn.addEventListener('click', () => {
				this.commandService.executeCommand('hermes.connect').catch(() => undefined);
			});
			return;
		}

		if (this._configuringConnector) {
			this.renderConfigForm(this._configuringConnector);
			this._configFormRendered = true;
			return;
		}

		const toolbar = dom.append(this._bodyEl, dom.$('div'));
		toolbar.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:8px;border-bottom:1px solid var(--vscode-panel-border);';

		const searchRow = dom.append(toolbar, dom.$('div'));
		searchRow.style.cssText = 'display:flex;gap:6px;align-items:center;';

		const searchInput = dom.append(searchRow, dom.$('input', {
			type: 'text',
			placeholder: localize('hermes.connectors.search', "Search connectors & MCPs..."),
			value: this._searchQuery,
		})) as HTMLInputElement;
		searchInput.style.cssText = 'flex:1;min-width:0;padding:4px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-size:12px;';
		searchInput.addEventListener('input', () => {
			this._searchQuery = searchInput.value.trim().toLowerCase();
			this.renderList();
		});

		const refreshBtn = dom.append(searchRow, dom.$('button', { type: 'button', title: 'Refresh Connectors' })) as HTMLButtonElement;
		refreshBtn.style.cssText = 'padding:4px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		refreshBtn.textContent = '↻';
		refreshBtn.addEventListener('click', () => { this.ecosystemService.refreshConnectors(true).catch(() => undefined); });

		const filterRow = dom.append(toolbar, dom.$('div'));
		filterRow.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap;';
		const filters: Array<{ id: ConnectorFilter; label: string }> = [
			{ id: 'all', label: 'All' },
			{ id: 'installed', label: 'Installed' },
			{ id: 'enabled', label: 'Enabled' },
			{ id: 'available', label: 'Available' },
		];
		const filterBtns = new Map<ConnectorFilter, HTMLButtonElement>();
		const updateFilterStyles = () => {
			for (const [id, btn] of filterBtns) {
				const active = this._filter === id;
				btn.style.background = active ? 'var(--vscode-button-background)' : 'var(--vscode-button-secondaryBackground)';
				btn.style.color = active ? 'var(--vscode-button-foreground)' : 'var(--vscode-button-secondaryForeground)';
			}
		};
		for (const f of filters) {
			const btn = dom.append(filterRow, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			btn.textContent = f.label;
			btn.style.cssText = 'padding:2px 7px;border-radius:10px;border:none;cursor:pointer;font-size:11px;';
			btn.addEventListener('click', () => {
				this._filter = f.id;
				updateFilterStyles();
				this.renderList();
			});
			filterBtns.set(f.id, btn);
		}
		updateFilterStyles();

		if (!this.ecosystemService.portalConfigured && this.ecosystemService.connectors.length > 0) {
			const note = dom.append(toolbar, dom.$('div'));
			note.style.cssText = 'font-size:10px;color:var(--vscode-descriptionForeground);';
			note.textContent = localize('hermes.connectors.portalNote', "Showing {0} Hermes MCP catalog integrations. Managed Nous Portal connectors require `hermes portal` sign-in on the backend.", this.ecosystemService.connectors.length);
		}

		const listEl = dom.append(this._bodyEl, dom.$('div'));
		listEl.style.cssText = 'flex:1;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:6px;';
		this._listEl = listEl;
		this.renderList();
	}

	private renderList(): void {
		if (!this._listEl) { return; }
		dom.clearNode(this._listEl);

		if (this.ecosystemService.connectorsLoading && this.ecosystemService.connectors.length === 0) {
			const loading = dom.append(this._listEl, dom.$('div'));
			loading.style.cssText = 'padding:16px;text-align:center;color:var(--vscode-descriptionForeground);';
			loading.textContent = localize('hermes.connectors.loading', "Loading connectors from Hermes...");
			return;
		}

		if (this.ecosystemService.connectorsError) {
			const errBox = dom.append(this._listEl, dom.$('div'));
			errBox.style.cssText = 'padding:10px;border-radius:4px;border:1px solid var(--vscode-inputValidation-errorBorder);background:var(--vscode-inputValidation-errorBackground);color:var(--vscode-errorForeground);display:flex;flex-direction:column;gap:6px;';
			const msg = dom.append(errBox, dom.$('div'));
			msg.textContent = this.ecosystemService.connectorsError;
			const retry = dom.append(errBox, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			retry.style.cssText = 'align-self:flex-start;padding:3px 8px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:11px;';
			retry.textContent = 'Retry';
			retry.addEventListener('click', () => { this.ecosystemService.refreshConnectors(true).catch(() => undefined); });
			return;
		}

		const items = this.ecosystemService.connectors.filter(c => {
			if (this._filter === 'installed' && !c.installed) { return false; }
			if (this._filter === 'enabled' && (!c.installed || !c.enabled)) { return false; }
			if (this._filter === 'available' && c.installed) { return false; }
			if (this._searchQuery) {
				const hay = `${c.name} ${c.description} ${c.source} ${c.transport} ${c.keywords.join(' ')}`.toLowerCase();
				if (!hay.includes(this._searchQuery)) { return false; }
			}
			return true;
		});

		if (items.length === 0) {
			const empty = dom.append(this._listEl, dom.$('div'));
			empty.style.cssText = 'padding:16px;text-align:center;color:var(--vscode-descriptionForeground);';
			empty.textContent = localize('hermes.connectors.empty', "No matching connectors found.");
			return;
		}

		for (const conn of items) {
			this.renderConnectorCard(this._listEl, conn);
		}
	}

	private renderConnectorCard(parent: HTMLElement, conn: IHermesConnectorItem): void {
		const card = dom.append(parent, dom.$('div'));
		card.style.cssText = 'padding:8px 10px;border-radius:4px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);display:flex;flex-direction:column;gap:5px;';

		const top = dom.append(card, dom.$('div'));
		top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';

		const leftTitle = dom.append(top, dom.$('div'));
		leftTitle.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;';
		const nLower = conn.name.toLowerCase();
		const connIcon = nLower.includes('github') || nLower.includes('git') ? Codicon.github
			: nLower.includes('sql') || nLower.includes('db') || nLower.includes('postgres') || nLower.includes('clickhouse') ? Codicon.database
				: conn.transport === 'http' || conn.transport === 'sse' ? Codicon.globe
					: Codicon.server;
		const iconBox = dom.append(leftTitle, dom.$('span'));
		iconBox.style.cssText = 'width:22px;height:22px;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;background:rgba(210,153,34,0.16);color:#e3b341;';
		dom.append(iconBox, dom.$(`span.${ThemeIcon.asClassName(connIcon).split(' ').join('.')}`));

		const nameEl = dom.append(leftTitle, dom.$('span'));
		nameEl.style.cssText = 'font-weight:600;color:var(--vscode-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
		nameEl.textContent = conn.name;

		const badge = dom.append(top, dom.$('span'));
		const statusLabel = conn.installed ? (conn.enabled ? 'Connected' : 'Disabled') : 'Available';
		const badgeColor = conn.installed
			? (conn.enabled ? 'background:rgba(46,160,67,0.18);color:#3fb950;' : 'background:rgba(210,153,34,0.18);color:#d29922;')
			: 'background:rgba(56,139,253,0.18);color:#58a6ff;';
		badge.style.cssText = `padding:1px 6px;border-radius:10px;font-size:10px;font-weight:600;flex-shrink:0;${badgeColor}`;
		badge.textContent = statusLabel;

		const meta = dom.append(card, dom.$('div'));
		meta.style.cssText = 'font-size:11px;color:var(--vscode-descriptionForeground);';
		meta.textContent = `${conn.transport.toUpperCase()} · Auth: ${conn.authType} · ${conn.source}`;

		if (conn.description) {
			const desc = dom.append(card, dom.$('div'));
			desc.style.cssText = 'font-size:11px;color:var(--vscode-foreground);opacity:0.88;line-height:1.35;';
			desc.textContent = conn.description;
		}

		const actions = dom.append(card, dom.$('div'));
		actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:2px;';
		const isBusy = this._busy.has(conn.name);

		const run = async (label: string, fn: () => Promise<void>) => {
			if (this._busy.has(conn.name)) { return; }
			this._busy.add(conn.name);
			this.renderList();
			try {
				await fn();
			} catch (err) {
				this.notificationService.error(`${conn.name} (${label}): ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				this._busy.delete(conn.name);
				this.renderList();
			}
		};

		const mkBtn = (label: string, primary: boolean, onClick: () => void) => {
			const b = dom.append(actions, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			b.disabled = isBusy; // a `disabled` attribute disables the button whatever its value
			b.textContent = isBusy ? '...' : label;
			b.style.cssText = `padding:2px 8px;border-radius:3px;border:none;cursor:${isBusy ? 'wait' : 'pointer'};font-size:11px;background:${primary ? 'var(--vscode-button-background)' : 'var(--vscode-button-secondaryBackground)'};color:${primary ? 'var(--vscode-button-foreground)' : 'var(--vscode-button-secondaryForeground)'};`;
			b.addEventListener('click', onClick);
			return b;
		};

		if (!conn.installed) {
			mkBtn(conn.requiredEnv.length > 0 ? 'Configure & Connect' : 'Install', true, () => {
				if (conn.requiredEnv.length > 0) {
					this._configuringConnector = conn;
					this._configValues.clear();
					this.renderContent();
				} else {
					run('install', async () => {
						await this.ecosystemService.installConnector(conn.name);
						this.notificationService.info(`Connector '${conn.name}' installed.`);
					});
				}
			});
		} else {
			mkBtn(conn.enabled ? 'Disable' : 'Enable', !conn.enabled, () => run(conn.enabled ? 'disable' : 'enable', async () => {
				await this.ecosystemService.toggleConnector(conn.name, !conn.enabled);
			}));
			if (conn.authType === 'oauth') {
				mkBtn('Sign In', true, () => run('auth', async () => {
					const authRes = await this.ecosystemService.authenticateConnector(conn.name);
					const authUri = authRes.auth_url ? URI.parse(authRes.auth_url) : undefined;
					if (authUri && (authUri.scheme === Schemas.http || authUri.scheme === Schemas.https)) {
						await this.openerService.open(authUri);
					} else if (authRes.message) {
						this.notificationService.info(authRes.message);
					}
				}));
			}
			mkBtn('Test', false, () => run('test', async () => {
				const res = await this.ecosystemService.testConnector(conn.name);
				if (res.ok) {
					this.notificationService.info(`Connector '${conn.name}' connected (${res.tools_count ?? 0} tools).`);
				} else {
					this.notificationService.error(res.error || res.message || `Test failed for '${conn.name}'.`);
				}
			}));
			mkBtn('Remove', false, () => run('remove', async () => {
				await this.ecosystemService.removeConnector(conn.name);
				this.notificationService.info(`Removed connector '${conn.name}'.`);
			}));
		}
	}

	private renderConfigForm(conn: IHermesConnectorItem): void {
		if (!this._bodyEl) { return; }

		const header = dom.append(this._bodyEl, dom.$('div'));
		header.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--vscode-panel-border);';
		const backBtn = dom.append(header, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		backBtn.style.cssText = 'padding:3px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		backBtn.textContent = '← Cancel';
		backBtn.addEventListener('click', () => {
			this._configuringConnector = undefined;
			this._configValues.clear();
			this.renderContent();
		});
		const title = dom.append(header, dom.$('span'));
		title.style.cssText = 'font-weight:600;';
		title.textContent = `Configure ${conn.name}`;

		const form = dom.append(this._bodyEl, dom.$('div'));
		form.style.cssText = 'flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;';

		const info = dom.append(form, dom.$('div'));
		info.style.cssText = 'font-size:11px;color:var(--vscode-descriptionForeground);line-height:1.4;';
		info.textContent = 'Credentials are sent directly to the connected Hermes backend (.env) and are never stored in browser/local storage.';

		// Typed values live in `_configValues`, so a re-render of the form does not clear them
		for (const spec of conn.requiredEnv) {
			const lbl = dom.append(form, dom.$('label'));
			lbl.style.cssText = 'font-weight:600;font-size:11px;';
			lbl.textContent = `${spec.name}${spec.required ? ' *' : ''}`;
			const inp = dom.append(form, dom.$('input', {
				type: 'password',
				placeholder: spec.prompt,
			})) as HTMLInputElement;
			inp.style.cssText = 'padding:5px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-size:12px;';
			inp.value = this._configValues.get(spec.name) ?? '';
			inp.addEventListener('input', () => { this._configValues.set(spec.name, inp.value); });
		}

		const submitBtn = dom.append(form, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		submitBtn.style.cssText = 'padding:6px 12px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:12px;font-weight:600;';
		// Stays disabled for as long as an install of this connector is in flight, even after a re-render
		const updateSubmitState = () => {
			const installing = this._busy.has(conn.name);
			submitBtn.disabled = installing;
			submitBtn.textContent = installing
				? localize('hermes.connectors.connecting', "Connecting...")
				: localize('hermes.connectors.installAndConnect', "Install & Connect");
		};
		updateSubmitState();
		submitBtn.addEventListener('click', async () => {
			if (this._busy.has(conn.name)) {
				return;
			}
			const env: Record<string, string> = {};
			for (const spec of conn.requiredEnv) {
				const val = this._configValues.get(spec.name)?.trim() ?? '';
				if (spec.required && !val) {
					this.notificationService.error(localize('hermes.connectors.envRequired', "{0} is required.", spec.name));
					return;
				}
				if (val) {
					env[spec.name] = val;
				}
			}
			this._busy.add(conn.name);
			updateSubmitState();
			try {
				await this.ecosystemService.installConnector(conn.name, env);
				if (this._configuringConnector?.name === conn.name) {
					this._configuringConnector = undefined;
					this._configValues.clear();
				}
				this.notificationService.info(localize('hermes.connectors.installedConfigured', "Connector '{0}' installed and configured.", conn.name));
			} catch (err) {
				this.notificationService.error(err instanceof Error ? err.message : String(err));
			} finally {
				this._busy.delete(conn.name);
				const otherFormOpen = this._configFormRendered && this._configuringConnector !== undefined && this._configuringConnector.name !== conn.name;
				if (this._configuringConnector?.name === conn.name && submitBtn.isConnected) {
					updateSubmitState(); // the install failed: keep the form and what was typed
				} else if (!otherFormOpen) {
					this.renderContent();
				}
			}
		});
	}
}

const HERMES_CONNECTORS_CONTAINER = Registry.as<IViewContainersRegistry>(ViewContainerExtensions.ViewContainersRegistry).registerViewContainer({
	id: HERMES_CONNECTORS_CONTAINER_ID,
	title: localize2('hermesConnectors', "Connectors"),
	icon: hermesConnectorsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [HERMES_CONNECTORS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: HERMES_CONNECTORS_CONTAINER_ID,
	hideIfEmpty: false,
	rejectAddedViews: true,
	alwaysUseContainerInfo: true,
	order: 7,
	windowEnablement: WindowEnablement.Both,
}, ViewContainerLocation.Sidebar, { doNotRegisterOpenCommand: false });

Registry.as<IViewsRegistry>(ViewContainerExtensions.ViewsRegistry).registerViews([{
	id: HERMES_CONNECTORS_VIEW_ID,
	name: localize2('hermesConnectorsView', "Hermes Connectors"),
	containerIcon: hermesConnectorsIcon,
	canToggleVisibility: false,
	canMoveView: false,
	ctorDescriptor: new SyncDescriptor(HermesConnectorsViewPane),
	windowEnablement: WindowEnablement.Both,
}], HERMES_CONNECTORS_CONTAINER);

