/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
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
import { IPaneCompositePartService } from '../../../services/panecomposite/browser/panecomposite.js';
import { buildSkillMarkdown, IHermesEcosystemService, IHermesSkillDetail, IHermesSkillItem, parseSkillFrontmatter } from './hermesEcosystemService.js';

export const HERMES_SKILLS_CONTAINER_ID = 'workbench.view.hermesSkills';
export const HERMES_SKILLS_VIEW_ID = 'workbench.view.hermesSkills.list';
const hermesSkillsIcon = registerIcon('hermes-skills-view-icon', Codicon.book, localize('hermesSkillsIcon', "View icon of the Hermes Skills sidebar."));

type SkillFilter = 'all' | 'custom' | 'bundled' | 'hub' | 'enabled' | 'disabled';
type SkillViewMode = 'list' | 'detail' | 'create' | 'edit' | 'import';

export class HermesSkillsViewPane extends ViewPane {
	private _bodyEl: HTMLElement | undefined;
	private _listEl: HTMLElement | undefined;
	private _searchQuery = '';
	private _filter: SkillFilter = 'all';
	private _mode: SkillViewMode = 'list';
	private _selectedSkill: IHermesSkillItem | undefined;
	private _selectedDetail: IHermesSkillDetail | undefined;
	private _detailLoading = false;
	private _detailError: string | undefined;
	private _confirmDelete = false;
	private _busy = false;
	private _formError: string | undefined;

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
		@IPaneCompositePartService private readonly paneCompositeService: IPaneCompositePartService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this._register(this.ecosystemService.onDidChangeSkills(() => {
			if (this._mode === 'list' && this._listEl && this.ecosystemService.isConnected) {
				this.renderSkillCards(this._listEl);
			} else {
				this.renderContent();
			}
		}));
		this._register(this.ecosystemService.onDidRequestOpenSkill(name => {
			this.paneCompositeService.openPaneComposite(HERMES_SKILLS_CONTAINER_ID, ViewContainerLocation.Sidebar, true)
				.then(() => this.openSkillByName(name))
				.catch(() => undefined);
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
		if (visible && this.ecosystemService.isConnected && this.ecosystemService.skills.length === 0 && !this.ecosystemService.skillsLoading) {
			this.ecosystemService.refreshSkills(false).catch(() => undefined);
		}
	}

	private async openSkillByName(name: string): Promise<void> {
		let skill = this.ecosystemService.skills.find(s => s.name === name);
		if (!skill) {
			await this.ecosystemService.refreshSkills(true);
			skill = this.ecosystemService.skills.find(s => s.name === name);
		}
		if (skill) {
			await this.openDetail(skill);
		}
	}

	private async openDetail(skill: IHermesSkillItem): Promise<void> {
		this._selectedSkill = skill;
		this._selectedDetail = undefined;
		this._detailError = undefined;
		this._detailLoading = true;
		this._confirmDelete = false;
		this._mode = 'detail';
		this.renderContent();

		try {
			this._selectedDetail = await this.ecosystemService.getSkillContent(skill.name);
		} catch (err) {
			this._detailError = err instanceof Error ? err.message : String(err);
		} finally {
			this._detailLoading = false;
			this.renderContent();
		}
	}

	private renderContent(): void {
		if (!this._bodyEl) {
			return;
		}
		dom.clearNode(this._bodyEl);

		if (!this.ecosystemService.isConnected) {
			this._listEl = undefined;
			const box = dom.append(this._bodyEl, dom.$('div'));
			box.style.cssText = 'margin:8px;padding:16px 12px;border:1px solid var(--vscode-panel-border);border-radius:4px;display:flex;flex-direction:column;gap:8px;align-items:flex-start;';
			const title = dom.append(box, dom.$('div'));
			title.style.cssText = 'font-weight:600;color:var(--vscode-foreground);';
			title.textContent = localize('hermes.skills.disconnectedTitle', "Hermes Backend Disconnected");
			const desc = dom.append(box, dom.$('div'));
			desc.style.cssText = 'color:var(--vscode-descriptionForeground);line-height:1.4;';
			desc.textContent = localize('hermes.skills.disconnectedDesc', "Connect to a Hermes backend to browse, inspect, toggle, and create Hermes skills.");
			const btn = dom.append(box, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			btn.style.cssText = 'padding:5px 10px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:12px;';
			btn.textContent = localize('hermes.skills.connectBtn', "Connect Hermes");
			btn.addEventListener('click', () => {
				this.commandService.executeCommand('hermes.connect').catch(() => undefined);
			});
			return;
		}

		if (this._mode === 'create' || this._mode === 'edit') {
			this.renderSkillForm(this._mode === 'edit');
			return;
		}
		if (this._mode === 'import') {
			this.renderImportForm();
			return;
		}
		if (this._mode === 'detail' && this._selectedSkill) {
			this.renderDetailView(this._selectedSkill);
			return;
		}

		this.renderListView();
	}

	private renderListView(): void {
		if (!this._bodyEl) { return; }

		const toolbar = dom.append(this._bodyEl, dom.$('div'));
		toolbar.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:8px;border-bottom:1px solid var(--vscode-panel-border);';

		const actionRow = dom.append(toolbar, dom.$('div'));
		actionRow.style.cssText = 'display:flex;gap:6px;align-items:center;';

		const addBtn = dom.append(actionRow, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		addBtn.style.cssText = 'flex:1;padding:4px 8px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:11px;font-weight:600;';
		addBtn.textContent = localize('hermes.skills.addCustom', "+ Add Custom Skill");
		addBtn.addEventListener('click', () => {
			this._formError = undefined;
			this._mode = 'create';
			this.renderContent();
		});

		const importBtn = dom.append(actionRow, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		importBtn.style.cssText = 'padding:4px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		importBtn.textContent = localize('hermes.skills.import', "Import");
		importBtn.addEventListener('click', () => {
			this._formError = undefined;
			this._mode = 'import';
			this.renderContent();
		});

		const refreshBtn = dom.append(actionRow, dom.$('button', { type: 'button', title: 'Refresh Skills' })) as HTMLButtonElement;
		refreshBtn.style.cssText = 'padding:4px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		refreshBtn.textContent = '↻';
		refreshBtn.addEventListener('click', () => { this.ecosystemService.refreshSkills(true).catch(() => undefined); });

		const searchInput = dom.append(toolbar, dom.$('input', {
			type: 'text',
			placeholder: localize('hermes.skills.search', "Search Hermes skills..."),
			value: this._searchQuery,
		})) as HTMLInputElement;
		searchInput.style.cssText = 'padding:4px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-size:12px;';
		searchInput.addEventListener('input', () => {
			this._searchQuery = searchInput.value.trim().toLowerCase();
			this.renderSkillCards(listEl);
		});

		const filterRow = dom.append(toolbar, dom.$('div'));
		filterRow.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap;';
		const filters: Array<{ id: SkillFilter; label: string }> = [
			{ id: 'all', label: 'All' },
			{ id: 'custom', label: 'Custom' },
			{ id: 'bundled', label: 'Built-in' },
			{ id: 'hub', label: 'Hub' },
			{ id: 'enabled', label: 'Enabled' },
			{ id: 'disabled', label: 'Disabled' },
		];
		const filterBtns = new Map<SkillFilter, HTMLButtonElement>();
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
				this.renderSkillCards(listEl);
			});
			filterBtns.set(f.id, btn);
		}
		updateFilterStyles();

		const listEl = dom.append(this._bodyEl, dom.$('div'));
		listEl.style.cssText = 'flex:1;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:6px;';
		this._listEl = listEl;
		this.renderSkillCards(listEl);
	}

	private renderSkillCards(listEl: HTMLElement): void {
		dom.clearNode(listEl);

		if (this.ecosystemService.skillsLoading && this.ecosystemService.skills.length === 0) {
			const loading = dom.append(listEl, dom.$('div'));
			loading.style.cssText = 'padding:16px;text-align:center;color:var(--vscode-descriptionForeground);';
			loading.textContent = localize('hermes.skills.loading', "Loading skills from Hermes...");
			return;
		}

		if (this.ecosystemService.skillsError) {
			const errBox = dom.append(listEl, dom.$('div'));
			errBox.style.cssText = 'padding:10px;border-radius:4px;border:1px solid var(--vscode-inputValidation-errorBorder);background:var(--vscode-inputValidation-errorBackground);color:var(--vscode-errorForeground);display:flex;flex-direction:column;gap:6px;';
			const msg = dom.append(errBox, dom.$('div'));
			msg.textContent = this.ecosystemService.skillsError;
			const retry = dom.append(errBox, dom.$('button', { type: 'button' })) as HTMLButtonElement;
			retry.style.cssText = 'align-self:flex-start;padding:3px 8px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:11px;';
			retry.textContent = 'Retry';
			retry.addEventListener('click', () => { this.ecosystemService.refreshSkills(true).catch(() => undefined); });
			return;
		}

		const filtered = this.ecosystemService.skills.filter(s => {
			if (this._filter === 'custom' && !s.isCustom) { return false; }
			if (this._filter === 'bundled' && s.provenance !== 'bundled') { return false; }
			if (this._filter === 'hub' && s.provenance !== 'hub') { return false; }
			if (this._filter === 'enabled' && !s.enabled) { return false; }
			if (this._filter === 'disabled' && s.enabled) { return false; }
			if (this._searchQuery) {
				const hay = `${s.name} ${s.description} ${s.category} ${s.provenance}`.toLowerCase();
				if (!hay.includes(this._searchQuery)) { return false; }
			}
			return true;
		});

		if (filtered.length === 0) {
			const empty = dom.append(listEl, dom.$('div'));
			empty.style.cssText = 'padding:16px;text-align:center;color:var(--vscode-descriptionForeground);';
			empty.textContent = localize('hermes.skills.empty', "No matching Hermes skills found.");
			return;
		}

		const frag = document.createDocumentFragment();
		for (const skill of filtered) {
			const card = document.createElement('div');
			frag.appendChild(card);
			card.style.cssText = 'padding:8px 10px;border-radius:4px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);display:flex;flex-direction:column;gap:4px;cursor:pointer;';
			card.addEventListener('click', () => { this.openDetail(skill).catch(() => undefined); });

			const top = dom.append(card, dom.$('div'));
			top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';

			const leftTitle = dom.append(top, dom.$('div'));
			leftTitle.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;';
			const catLower = skill.category.toLowerCase();
			const skillIcon = catLower.includes('devops') || catLower.includes('cloud') ? Codicon.cloud
				: catLower.includes('software') || catLower.includes('dev') ? Codicon.code
					: catLower.includes('research') || catLower.includes('web') ? Codicon.globe
						: catLower.includes('media') || catLower.includes('creative') ? Codicon.sparkle
							: Codicon.book;
			const iconBox = dom.append(leftTitle, dom.$('span'));
			iconBox.style.cssText = `width:22px;height:22px;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;${skill.isCustom ? 'background:rgba(163,113,247,0.16);color:#bc8cff;' : 'background:rgba(46,160,67,0.14);color:#3fb950;'}`;
			dom.append(iconBox, dom.$(`span.${ThemeIcon.asClassName(skillIcon).split(' ').join('.')}`));

			const nameEl = dom.append(leftTitle, dom.$('span'));
			nameEl.style.cssText = 'font-weight:600;color:var(--vscode-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
			nameEl.textContent = skill.name;

			const badges = dom.append(top, dom.$('div'));
			badges.style.cssText = 'display:flex;gap:4px;flex-shrink:0;';

			const provBadge = dom.append(badges, dom.$('span'));
			const provLabel = skill.isCustom ? 'Custom' : (skill.provenance === 'hub' ? 'Hub' : 'Built-in');
			const provColor = skill.isCustom ? 'background:rgba(163,113,247,0.2);color:#bc8cff;' : 'background:rgba(139,148,158,0.18);color:#8b949e;';
			provBadge.style.cssText = `padding:1px 6px;border-radius:10px;font-size:10px;font-weight:600;${provColor}`;
			provBadge.textContent = provLabel;

			const stateBadge = dom.append(badges, dom.$('span'));
			stateBadge.style.cssText = `padding:1px 6px;border-radius:10px;font-size:10px;font-weight:600;${skill.enabled ? 'background:rgba(46,160,67,0.18);color:#3fb950;' : 'background:rgba(210,153,34,0.18);color:#d29922;'}`;
			stateBadge.textContent = skill.enabled ? 'Enabled' : 'Disabled';

			const meta = dom.append(card, dom.$('div'));
			meta.style.cssText = 'font-size:11px;color:var(--vscode-descriptionForeground);';
			meta.textContent = skill.usage > 0 ? `${skill.category} · used ${skill.usage}x` : skill.category;

			if (skill.description) {
				const desc = dom.append(card, dom.$('div'));
				desc.style.cssText = 'font-size:11px;color:var(--vscode-foreground);opacity:0.88;line-height:1.35;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;';
				desc.textContent = skill.description;
			}
		}
		listEl.appendChild(frag);
	}

	private renderDetailView(skill: IHermesSkillItem): void {
		if (!this._bodyEl) { return; }

		const header = dom.append(this._bodyEl, dom.$('div'));
		header.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--vscode-panel-border);';

		const backBtn = dom.append(header, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		backBtn.style.cssText = 'padding:3px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		backBtn.textContent = '← Back';
		backBtn.addEventListener('click', () => {
			this._mode = 'list';
			this._confirmDelete = false;
			this.renderContent();
		});

		const titleEl = dom.append(header, dom.$('span'));
		titleEl.style.cssText = 'font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
		titleEl.textContent = skill.name;

		const content = dom.append(this._bodyEl, dom.$('div'));
		content.style.cssText = 'flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;';

		const metaBox = dom.append(content, dom.$('div'));
		metaBox.style.cssText = 'padding:8px;border-radius:4px;border:1px solid var(--vscode-panel-border);display:flex;flex-direction:column;gap:4px;font-size:11px;';
		const row = (k: string, v: string) => {
			const r = dom.append(metaBox, dom.$('div'));
			r.style.cssText = 'word-break:break-word;';
			const kl = dom.append(r, dom.$('strong'));
			kl.textContent = `${k}: `;
			dom.append(r, document.createTextNode(v));
		};
		row('Category', skill.category);
		row('Source', skill.isCustom ? 'Custom (User / Agent)' : (skill.provenance === 'hub' ? 'Skills Hub' : 'Built-in'));
		row('Status', skill.enabled ? 'Enabled' : 'Disabled');
		if (this._selectedDetail?.path) {
			row('Path', this._selectedDetail.path);
		}
		if (skill.description) {
			row('Description', skill.description);
		}

		const actions = dom.append(content, dom.$('div'));
		actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';

		const toggleBtn = dom.append(actions, dom.$('button', { type: 'button', disabled: this._busy })) as HTMLButtonElement;
		toggleBtn.style.cssText = 'padding:4px 10px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		toggleBtn.textContent = skill.enabled ? 'Disable' : 'Enable';
		toggleBtn.addEventListener('click', async () => {
			this._busy = true;
			this.renderContent();
			try {
				await this.ecosystemService.toggleSkill(skill.name, !skill.enabled);
				this._selectedSkill = this.ecosystemService.skills.find(s => s.name === skill.name) ?? { ...skill, enabled: !skill.enabled };
				this.notificationService.info(`Skill '${skill.name}' ${!skill.enabled ? 'enabled' : 'disabled'}.`);
			} catch (err) {
				this.notificationService.error(err instanceof Error ? err.message : String(err));
			} finally {
				this._busy = false;
				this.renderContent();
			}
		});

		if (skill.isCustom) {
			const editBtn = dom.append(actions, dom.$('button', { type: 'button', disabled: this._busy || !this._selectedDetail })) as HTMLButtonElement;
			editBtn.style.cssText = 'padding:4px 10px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:11px;';
			editBtn.textContent = 'Edit';
			editBtn.addEventListener('click', () => {
				this._formError = undefined;
				this._mode = 'edit';
				this.renderContent();
			});

			if (!this._confirmDelete) {
				const delBtn = dom.append(actions, dom.$('button', { type: 'button', disabled: this._busy })) as HTMLButtonElement;
				delBtn.style.cssText = 'padding:4px 10px;border-radius:3px;border:none;background:rgba(248,81,73,0.2);color:#f85149;cursor:pointer;font-size:11px;';
				delBtn.textContent = 'Delete';
				delBtn.addEventListener('click', () => {
					this._confirmDelete = true;
					this.renderContent();
				});
			} else {
				const confirmBtn = dom.append(actions, dom.$('button', { type: 'button', disabled: this._busy })) as HTMLButtonElement;
				confirmBtn.style.cssText = 'padding:4px 10px;border-radius:3px;border:none;background:#da3633;color:#fff;cursor:pointer;font-size:11px;font-weight:600;';
				confirmBtn.textContent = 'Confirm Delete';
				confirmBtn.addEventListener('click', async () => {
					this._busy = true;
					this.renderContent();
					try {
						await this.ecosystemService.deleteSkill(skill.name);
						this.notificationService.info(`Deleted custom skill '${skill.name}'.`);
						this._mode = 'list';
						this._selectedSkill = undefined;
					} catch (err) {
						this.notificationService.error(err instanceof Error ? err.message : String(err));
					} finally {
						this._busy = false;
						this._confirmDelete = false;
						this.renderContent();
					}
				});

				const cancelDelBtn = dom.append(actions, dom.$('button', { type: 'button' })) as HTMLButtonElement;
				cancelDelBtn.style.cssText = 'padding:4px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
				cancelDelBtn.textContent = 'Cancel';
				cancelDelBtn.addEventListener('click', () => {
					this._confirmDelete = false;
					this.renderContent();
				});
			}
		}

		const instLabel = dom.append(content, dom.$('div'));
		instLabel.style.cssText = 'font-weight:600;margin-top:4px;';
		instLabel.textContent = 'Skill Instructions (SKILL.md)';

		if (this._detailLoading) {
			const l = dom.append(content, dom.$('div'));
			l.style.cssText = 'color:var(--vscode-descriptionForeground);';
			l.textContent = 'Loading skill instructions...';
		} else if (this._detailError) {
			const e = dom.append(content, dom.$('div'));
			e.style.cssText = 'color:var(--vscode-errorForeground);';
			e.textContent = this._detailError;
		} else if (this._selectedDetail) {
			const pre = dom.append(content, dom.$('pre'));
			pre.style.cssText = 'margin:0;padding:8px;border-radius:4px;border:1px solid var(--vscode-panel-border);background:var(--vscode-textCodeBlock-background);color:var(--vscode-foreground);font-family:var(--vscode-editor-font-family);font-size:11px;white-space:pre-wrap;word-break:break-word;line-height:1.45;';
			pre.textContent = this._selectedDetail.content;
		}
	}

	private renderSkillForm(isEdit: boolean): void {
		if (!this._bodyEl) { return; }

		const parsedExisting = isEdit && this._selectedDetail
			? parseSkillFrontmatter(this._selectedDetail.content)
			: undefined;

		const header = dom.append(this._bodyEl, dom.$('div'));
		header.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--vscode-panel-border);';
		const backBtn = dom.append(header, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		backBtn.style.cssText = 'padding:3px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		backBtn.textContent = '← Cancel';
		backBtn.addEventListener('click', () => {
			this._mode = isEdit ? 'detail' : 'list';
			this.renderContent();
		});
		const title = dom.append(header, dom.$('span'));
		title.style.cssText = 'font-weight:600;';
		title.textContent = isEdit ? `Edit Skill: ${this._selectedSkill?.name ?? ''}` : 'Add Custom Skill';

		const form = dom.append(this._bodyEl, dom.$('div'));
		form.style.cssText = 'flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;';

		if (this._formError) {
			const err = dom.append(form, dom.$('div'));
			err.style.cssText = 'padding:6px 8px;border-radius:3px;border:1px solid var(--vscode-inputValidation-errorBorder);background:var(--vscode-inputValidation-errorBackground);color:var(--vscode-errorForeground);font-size:11px;';
			err.textContent = this._formError;
		}

		const mkInput = (label: string, placeholder: string, value: string, disabled = false): HTMLInputElement => {
			const lbl = dom.append(form, dom.$('label'));
			lbl.style.cssText = 'font-weight:600;font-size:11px;';
			lbl.textContent = label;
			const inp = dom.append(form, dom.$('input', { type: 'text', placeholder, value, disabled })) as HTMLInputElement;
			inp.style.cssText = 'padding:5px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-size:12px;';
			return inp;
		};

		const nameInput = mkInput('Skill Name (kebab-case)', 'e.g. kubernetes-troubleshooting', isEdit ? (this._selectedSkill?.name ?? '') : '', isEdit);
		const catInput = mkInput('Category', 'e.g. devops, custom, python', isEdit ? (this._selectedSkill?.category ?? 'custom') : 'custom', isEdit);
		const descInput = mkInput('Description', 'Short description of when Hermes should use this skill', isEdit ? (parsedExisting?.description ?? this._selectedSkill?.description ?? '') : '');

		const instLbl = dom.append(form, dom.$('label'));
		instLbl.style.cssText = 'font-weight:600;font-size:11px;';
		instLbl.textContent = 'Skill Instructions (Markdown)';

		const instArea = dom.append(form, dom.$('textarea', {
			placeholder: '## Workflow\n1. Step one...\n2. Step two...',
		})) as HTMLTextAreaElement;
		instArea.value = isEdit ? (parsedExisting?.body ?? '') : '';
		instArea.style.cssText = 'min-height:180px;flex:1;padding:6px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-family:var(--vscode-editor-font-family);font-size:12px;resize:vertical;';

		const saveBtn = dom.append(form, dom.$('button', { type: 'button', disabled: this._busy })) as HTMLButtonElement;
		saveBtn.style.cssText = 'padding:6px 12px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:12px;font-weight:600;';
		saveBtn.textContent = this._busy ? 'Saving...' : (isEdit ? 'Save Changes' : 'Create Skill');
		saveBtn.addEventListener('click', async () => {
			this._formError = undefined;
			this._busy = true;
			this.renderContent();
			try {
				if (isEdit && this._selectedSkill) {
					const md = buildSkillMarkdown(this._selectedSkill.name, descInput.value, instArea.value);
					await this.ecosystemService.updateSkill(this._selectedSkill.name, md);
					this.notificationService.info(`Updated custom skill '${this._selectedSkill.name}'.`);
					await this.openSkillByName(this._selectedSkill.name);
				} else {
					const createdName = nameInput.value.trim();
					await this.ecosystemService.createSkill(createdName, descInput.value, catInput.value, instArea.value);
					this.notificationService.info(`Created custom skill '${createdName}'.`);
					await this.openSkillByName(createdName);
				}
			} catch (err) {
				this._formError = err instanceof Error ? err.message : String(err);
			} finally {
				this._busy = false;
				this.renderContent();
			}
		});
	}

	private renderImportForm(): void {
		if (!this._bodyEl) { return; }

		const header = dom.append(this._bodyEl, dom.$('div'));
		header.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--vscode-panel-border);';
		const backBtn = dom.append(header, dom.$('button', { type: 'button' })) as HTMLButtonElement;
		backBtn.style.cssText = 'padding:3px 8px;border-radius:3px;border:none;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;font-size:11px;';
		backBtn.textContent = '← Cancel';
		backBtn.addEventListener('click', () => {
			this._mode = 'list';
			this.renderContent();
		});
		const title = dom.append(header, dom.$('span'));
		title.style.cssText = 'font-weight:600;';
		title.textContent = 'Import Skill (SKILL.md)';

		const form = dom.append(this._bodyEl, dom.$('div'));
		form.style.cssText = 'flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;';

		if (this._formError) {
			const err = dom.append(form, dom.$('div'));
			err.style.cssText = 'padding:6px 8px;border-radius:3px;border:1px solid var(--vscode-inputValidation-errorBorder);background:var(--vscode-inputValidation-errorBackground);color:var(--vscode-errorForeground);font-size:11px;';
			err.textContent = this._formError;
		}

		const fileInput = dom.append(form, dom.$('input', { type: 'file', accept: '.md,.txt' })) as HTMLInputElement;
		const nameInput = dom.append(form, dom.$('input', { type: 'text', placeholder: 'Fallback skill name (if not in frontmatter)' })) as HTMLInputElement;
		nameInput.style.cssText = 'padding:5px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-size:12px;';

		const rawArea = dom.append(form, dom.$('textarea', { placeholder: 'Paste SKILL.md contents here...' })) as HTMLTextAreaElement;
		rawArea.style.cssText = 'min-height:180px;flex:1;padding:6px 8px;border-radius:3px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-family:var(--vscode-editor-font-family);font-size:12px;';

		fileInput.addEventListener('change', () => {
			const file = fileInput.files?.[0];
			if (!file) { return; }
			if (!nameInput.value.trim()) {
				nameInput.value = file.name.replace(/\.(md|txt)$/i, '');
			}
			file.text().then(txt => { rawArea.value = txt; }).catch(() => undefined);
		});

		const importBtn = dom.append(form, dom.$('button', { type: 'button', disabled: this._busy })) as HTMLButtonElement;
		importBtn.style.cssText = 'padding:6px 12px;border-radius:3px;border:none;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer;font-size:12px;font-weight:600;';
		importBtn.textContent = this._busy ? 'Importing...' : 'Import Skill';
		importBtn.addEventListener('click', async () => {
			this._formError = undefined;
			this._busy = true;
			this.renderContent();
			try {
				const importedName = await this.ecosystemService.importSkill(rawArea.value, nameInput.value, 'custom');
				this.notificationService.info(`Imported skill '${importedName}'.`);
				await this.openSkillByName(importedName);
			} catch (err) {
				this._formError = err instanceof Error ? err.message : String(err);
			} finally {
				this._busy = false;
				this.renderContent();
			}
		});
	}
}

const HERMES_SKILLS_CONTAINER = Registry.as<IViewContainersRegistry>(ViewContainerExtensions.ViewContainersRegistry).registerViewContainer({
	id: HERMES_SKILLS_CONTAINER_ID,
	title: localize2('hermesSkills', "Skills"),
	icon: hermesSkillsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [HERMES_SKILLS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: HERMES_SKILLS_CONTAINER_ID,
	hideIfEmpty: false,
	rejectAddedViews: true,
	alwaysUseContainerInfo: true,
	order: 6,
	windowEnablement: WindowEnablement.Both,
}, ViewContainerLocation.Sidebar, { doNotRegisterOpenCommand: false });

Registry.as<IViewsRegistry>(ViewContainerExtensions.ViewsRegistry).registerViews([{
	id: HERMES_SKILLS_VIEW_ID,
	name: localize2('hermesSkillsView', "Hermes Skills"),
	containerIcon: hermesSkillsIcon,
	canToggleVisibility: false,
	canMoveView: false,
	ctorDescriptor: new SyncDescriptor(HermesSkillsViewPane),
	windowEnablement: WindowEnablement.Both,
}], HERMES_SKILLS_CONTAINER);

