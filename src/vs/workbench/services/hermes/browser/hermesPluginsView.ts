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
import { IHermesEcosystemService, IHermesPluginItem } from './hermesEcosystemService.js';

export const HERMES_PLUGINS_CONTAINER_ID = 'workbench.view.hermesPlugins';
export const HERMES_PLUGINS_VIEW_ID = 'workbench.view.hermesPlugins.list';
const hermesPluginsIcon = registerIcon('hermes-plugins-view-icon', Codicon.plug, localize('hermesPluginsIcon', "View icon of the Hermes Plugins sidebar."));

type PluginFilter = 'all' | 'installed' | 'enabled' | 'disabled' | 'available';

export class HermesPluginsViewPane extends ViewPane {
	private _root: HTMLElement | undefined;
	private _listEl: HTMLElement | undefined;
	private _searchQuery = '';
	private _filter: PluginFilter = 'all';
	private readonly _busyPlugins = new Set<string>();
	private readonly _expandedDetails = new Set<string>();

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
		this._register(this.ecosystemService.onDidChangePlugins(() => this.renderList()));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const root = dom.append(container, dom.$('div'));
		root.style.cssText = 'display:flex;flex-direction:column;height:100%;overflow:hidden;font-size:12px;';
		this._root = root;

		// Toolbar: Search + Filter + Refresh
		const toolbar = dom.append(root, dom.$('div'));
		toolbar.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:8px;border-bottom:1px solid var(--vscode-panel-border);';

		const searchRow = dom.append(toolbar, dom.$('div'));
		searchRow.style.cssText = 'display:flex;gap:6px;align-items:center;';

		const searchInput = dom.append(searchRow, dom.$('input', {
			type: 'text',
			placeholder: localize('hermes.plugins.search', "Search Hermes plugins..."),
		})) as HTMLInputElement;
		searchInput.style.cssText = 'flex:1;min-width:0;padding:4px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-size:12px;';
		searchInput.addEventListener('input', () => {
			this._searchQuery = searchInput.value.trim().toLowerCase();
			this.renderList();
		});

		const refreshBtn = dom.append(searchRow, dom.$('button', {
			type: 'button',
			title: localize('hermes.plugins.refresh', "Refresh Plugins"),
		})) as HTMLButtonElement;
		refreshBtn.style.cssText = 'padding:4px 8px;border-radius:3px;border:1px solid var(--vscode-button-border,transparent);background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		refreshBtn.textContent = '↻';
		refreshBtn.addEventListener('click', () => {
			this.ecosystemService.refreshPlugins(true).catch(() => undefined);
		});

		const filterRow = dom.append(toolbar, dom.$('div'));
		filterRow.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap;';
		const filters: Array<{ id: PluginFilter; label: string }> = [
			{ id: 'all', label: 'All' },
			{ id: 'installed', label: 'Installed' },
			{ id: 'enabled', label: 'Enabled' },
			{ id: 'disabled', label: 'Disabled' },
			{ id: 'available', label: 'Available' },
		];
		const filterBtns = new Map<PluginFilter, HTMLButtonElement>();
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

		const listEl = dom.append(root, dom.$('div'));
		listEl.style.cssText = 'flex:1;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:8px;';
		this._listEl = listEl;

		this.renderList();
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		if (this._root) {
			this._root.style.height = `${height}px`;
			this._root.style.width = `${width}px`;
		}
	}

	override setVisible(visible: boolean): void {
		super.setVisible(visible);
		if (visible && this.ecosystemService.isConnected) {
			this.ecosystemService.refreshPlugins(false).catch(() => undefined); // refetches only once the cached list has expired
		}
	}

	private renderList(): void {
		if (!this._listEl || !this._root) {
			return;
		}
		dom.clearNode(this._listEl);

		if (!this.ecosystemService.isConnected) {
			const box = dom.append(this._listEl, dom.$('div'));
			box.style.cssText = 'padding:16px 12px;border:1px solid var(--vscode-panel-border);border-radius:4px;display:flex;flex-direction:column;gap:8px;align-items:flex-start;';
			const title = dom.append(box, dom.$('div'));
			title.style.cssText = 'font-weight:600;color:var(--vscode-foreground);';
			title.textContent = localize('hermes.plugins.disconnectedTitle', "Hermes Backend Disconnected");
			const desc = dom.append(box, dom.$('div'));
			desc.style.cssText = 'color:var(--vscode-descriptionForeground);line-height:1.4;';
			desc.textContent = localize('hermes.plugins.disconnectedDesc', "Connect to a Hermes backend to browse, install, enable, and manage Hermes plugins.");
			const btn = dom.append(box, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			btn.style.cssText = 'padding:5px 10px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:12px;';
			btn.textContent = localize('hermes.plugins.connectBtn', "Connect Hermes");
			btn.addEventListener('click', () => {
				this.commandService.executeCommand('hermes.connect').catch(() => undefined);
			});
			return;
		}

		if (this.ecosystemService.pluginsLoading && this.ecosystemService.plugins.length === 0) {
			const loading = dom.append(this._listEl, dom.$('div'));
			loading.style.cssText = 'padding:16px;text-align:center;color:var(--vscode-descriptionForeground);';
			loading.textContent = localize('hermes.plugins.loading', "Loading plugins from Hermes...");
			return;
		}

		if (this.ecosystemService.pluginsError) {
			const errBox = dom.append(this._listEl, dom.$('div'));
			errBox.style.cssText = 'padding:10px;border-radius:4px;border:1px solid var(--vscode-inputValidation-errorBorder);background:var(--vscode-inputValidation-errorBackground);color:var(--vscode-errorForeground);display:flex;flex-direction:column;gap:6px;';
			const msg = dom.append(errBox, dom.$('div'));
			msg.textContent = this.ecosystemService.pluginsError;
			const retry = dom.append(errBox, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			retry.style.cssText = 'align-self:flex-start;padding:3px 8px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:11px;';
			retry.textContent = localize('hermes.plugins.retry', "Retry");
			retry.addEventListener('click', () => { this.ecosystemService.refreshPlugins(true).catch(() => undefined); });
			return;
		}

		const items = this.ecosystemService.plugins.filter(p => {
			if (this._filter === 'installed' && !p.installed) { return false; }
			if (this._filter === 'enabled' && p.status !== 'enabled') { return false; }
			if (this._filter === 'disabled' && p.status !== 'disabled') { return false; }
			if (this._filter === 'available' && p.installed) { return false; }
			if (this._searchQuery) {
				const hay = `${p.name} ${p.description} ${p.category} ${p.publisher}`.toLowerCase();
				if (!hay.includes(this._searchQuery)) { return false; }
			}
			return true;
		});

		if (items.length === 0) {
			const empty = dom.append(this._listEl, dom.$('div'));
			empty.style.cssText = 'padding:16px;text-align:center;color:var(--vscode-descriptionForeground);';
			empty.textContent = localize('hermes.plugins.empty', "No matching Hermes plugins found.");
			return;
		}

		for (const plugin of items) {
			this.renderPluginCard(this._listEl, plugin);
		}
	}

	private renderPluginCard(parent: HTMLElement, plugin: IHermesPluginItem): void {
		const card = dom.append(parent, dom.$('div'));
		card.style.cssText = 'padding:8px 10px;border-radius:4px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);display:flex;flex-direction:column;gap:5px;';

		const header = dom.append(card, dom.$('div'));
		header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';

		const titleWrap = dom.append(header, dom.$('div'));
		titleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;';

		const iconBox = dom.append(titleWrap, dom.$('span'));
		iconBox.style.cssText = 'width:22px;height:22px;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;background:rgba(56,139,253,0.14);color:#58a6ff;';
		const pluginIcon = plugin.providesHooks.length > 0 ? Codicon.zap
			: plugin.providesTools.length > 0 ? Codicon.tools
				: Codicon.plug;
		dom.append(iconBox, dom.$(`span.${ThemeIcon.asClassName(pluginIcon).split(' ').join('.')}`));

		const nameEl = dom.append(titleWrap, dom.$('span'));
		nameEl.style.cssText = 'font-weight:600;color:var(--vscode-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
		nameEl.textContent = plugin.name;

		if (plugin.version && plugin.version !== 'catalog') {
			const ver = dom.append(titleWrap, dom.$('span'));
			ver.style.cssText = 'font-size:10px;color:var(--vscode-descriptionForeground);';
			ver.textContent = `v${plugin.version}`;
		}

		const statusBadge = dom.append(header, dom.$('span'));
		const badgeColors: Record<string, string> = {
			enabled: 'background:rgba(46,160,67,0.18);color:#3fb950;',
			disabled: 'background:rgba(210,153,34,0.18);color:#d29922;',
			inactive: 'background:rgba(139,148,158,0.18);color:#8b949e;',
			available: 'background:rgba(56,139,253,0.18);color:#58a6ff;',
		};
		statusBadge.style.cssText = `padding:1px 6px;border-radius:10px;font-size:10px;font-weight:600;text-transform:capitalize;flex-shrink:0;${badgeColors[plugin.status] ?? ''}`;
		statusBadge.textContent = plugin.status;

		const meta = dom.append(card, dom.$('div'));
		meta.style.cssText = 'font-size:11px;color:var(--vscode-descriptionForeground);display:flex;gap:8px;flex-wrap:wrap;';
		meta.textContent = `${plugin.publisher} · ${plugin.category}`;

		if (plugin.description) {
			const desc = dom.append(card, dom.$('div'));
			desc.style.cssText = 'font-size:11px;color:var(--vscode-foreground);opacity:0.9;line-height:1.35;';
			desc.textContent = plugin.description;
		}

		const actions = dom.append(card, dom.$('div'));
		actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:2px;';
		const isBusy = this._busyPlugins.has(plugin.name);

		const runAction = async (label: string, fn: () => Promise<void>) => {
			if (this._busyPlugins.has(plugin.name)) { return; }
			this._busyPlugins.add(plugin.name);
			this.renderList();
			try {
				await fn();
				this.notificationService.info(localize('hermes.plugins.actionOk', "Plugin '{0}': {1} succeeded.", plugin.name, label));
			} catch (err) {
				this.notificationService.error(err instanceof Error ? err.message : String(err));
			} finally {
				this._busyPlugins.delete(plugin.name);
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

		if (!plugin.installed) {
			mkBtn('Install', true, () => runAction('install', () => this.ecosystemService.installPlugin(plugin.repo || plugin.name, plugin.name)));
		} else {
			if (plugin.status === 'disabled') {
				mkBtn('Enable', true, () => runAction('enable', () => this.ecosystemService.enablePlugin(plugin.name)));
			} else if (plugin.status === 'enabled') {
				mkBtn('Disable', false, () => runAction('disable', () => this.ecosystemService.disablePlugin(plugin.name)));
			}
			if (plugin.canUpdateGit || plugin.updateAvailable) {
				mkBtn('Update', false, () => runAction('update', () => this.ecosystemService.updatePlugin(plugin.name)));
			}
			if (plugin.canRemove) {
				mkBtn('Uninstall', false, () => runAction('uninstall', () => this.ecosystemService.uninstallPlugin(plugin.name)));
			}
		}

		const detailsBtn = dom.append(actions, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		const expanded = this._expandedDetails.has(plugin.name);
		detailsBtn.textContent = expanded ? 'Hide Details' : 'Details';
		detailsBtn.style.cssText = 'margin-left:auto;padding:2px 6px;border-radius:3px;border:none;background:transparent;color:var(--vscode-textLink-foreground);cursor:pointer;font-size:11px;';
		detailsBtn.addEventListener('click', () => {
			if (this._expandedDetails.has(plugin.name)) {
				this._expandedDetails.delete(plugin.name);
			} else {
				this._expandedDetails.add(plugin.name);
			}
			this.renderList();
		});

		if (expanded) {
			const det = dom.append(card, dom.$('div'));
			det.style.cssText = 'margin-top:4px;padding-top:6px;border-top:1px solid var(--vscode-panel-border);font-size:11px;color:var(--vscode-descriptionForeground);display:flex;flex-direction:column;gap:3px;';
			if (plugin.capabilitySummary) {
				const s = dom.append(det, dom.$('div'));
				s.textContent = `Capabilities: ${plugin.capabilitySummary}`;
			}
			if (plugin.providesTools.length > 0) {
				const t = dom.append(det, dom.$('div'));
				t.textContent = `Tools: ${plugin.providesTools.join(', ')}`;
			}
			if (plugin.providesHooks.length > 0) {
				const h = dom.append(det, dom.$('div'));
				h.textContent = `Hooks: ${plugin.providesHooks.join(', ')}`;
			}
			if (plugin.path) {
				const p = dom.append(det, dom.$('div'));
				p.style.cssText = 'word-break:break-all;';
				p.textContent = `Path: ${plugin.path}`;
			}
			// Catalog data is not trusted: only web links are opened
			const docsUri = plugin.docsUrl ? URI.parse(plugin.docsUrl) : undefined;
			if (docsUri && (docsUri.scheme === Schemas.http || docsUri.scheme === Schemas.https)) {
				const link = dom.append(det, dom.$('a', { href: docsUri.toString(true) })) as HTMLAnchorElement;
				link.style.cssText = 'color:var(--vscode-textLink-foreground);cursor:pointer;';
				link.textContent = 'Documentation ↗';
				link.addEventListener('click', e => {
					e.preventDefault();
					this.openerService.open(docsUri).catch(() => undefined);
				});
			}
		}
	}
}

const HERMES_PLUGINS_CONTAINER = Registry.as<IViewContainersRegistry>(ViewContainerExtensions.ViewContainersRegistry).registerViewContainer({
	id: HERMES_PLUGINS_CONTAINER_ID,
	title: localize2('hermesPlugins', "Plugins"),
	icon: hermesPluginsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [HERMES_PLUGINS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: HERMES_PLUGINS_CONTAINER_ID,
	hideIfEmpty: false,
	rejectAddedViews: true,
	alwaysUseContainerInfo: true,
	order: 5,
	windowEnablement: WindowEnablement.Both,
}, ViewContainerLocation.Sidebar, { doNotRegisterOpenCommand: false });

Registry.as<IViewsRegistry>(ViewContainerExtensions.ViewsRegistry).registerViews([{
	id: HERMES_PLUGINS_VIEW_ID,
	name: localize2('hermesPluginsView', "Hermes Plugins"),
	containerIcon: hermesPluginsIcon,
	canToggleVisibility: false,
	canMoveView: false,
	ctorDescriptor: new SyncDescriptor(HermesPluginsViewPane),
	windowEnablement: WindowEnablement.Both,
}], HERMES_PLUGINS_CONTAINER);

