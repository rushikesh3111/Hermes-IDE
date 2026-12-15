/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { joinPath } from '../../../../base/common/resources.js';
import { getHermesIconBrowserUri } from './hermesBranding.js';
import { localize, localize2 } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { Extensions as ViewContainerExtensions, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainerLocation, WindowEnablement } from '../../../common/views.js';
import { IEditorService } from '../../editor/common/editorService.js';
import { IDiffLine, IHermesActivityService, IHermesActivityStep, IHermesActivityTask, IHermesPendingChange } from './hermesActivityService.js';
import { IHermesEcosystemService } from './hermesEcosystemService.js';
import { buildStagedDiffUri } from './hermesWorkflowService.js';

export const HERMES_ACTIVITY_VIEW_ID = 'workbench.view.hermesActivity';
const hermesActivityIcon = registerIcon('hermes-activity-view-icon', Codicon.sparkle, localize('hermesActivityIcon', "View icon of the Hermes Activity panel."));

function formatTime(ts: number): string {
	return new Date(ts).toTimeString().slice(0, 8);
}

export class HermesActivityViewPane extends ViewPane {
	private _listContainer: HTMLElement | undefined;
	private _phaseBadge: HTMLElement | undefined;
	private _stopButton: HTMLButtonElement | undefined;
	/** The task that Stop cancels: the newest task, shown first, while it runs. */
	private _stopTaskId: string | undefined;
	/** Listeners of the rendered list, which is rebuilt on every render. */
	private readonly _renderDisposables = this._register(new DisposableStore());
	private readonly _scheduledRender = this._register(new MutableDisposable());
	private readonly _collapsedCards = new Set<string>();
	private readonly _sideBySideCards = new Set<string>();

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
		@IHermesActivityService private readonly activityService: IHermesActivityService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IEditorService private readonly editorService: IEditorService,
		@IHermesEcosystemService private readonly ecosystemService: IHermesEcosystemService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this._register(this.activityService.onDidChangeActivity(() => this.scheduleRender()));
		this._register(this.onDidChangeBodyVisibility(visible => {
			if (visible) {
				this.scheduleRender();
			}
		}));
	}

	/**
	 * Renders at the next animation frame, so that a burst of activity updates renders once.
	 * Nothing is rendered while the view is hidden; it renders when it is shown again.
	 */
	private scheduleRender(): void {
		if (!this._listContainer || !this.isBodyVisible() || this._scheduledRender.value) {
			return;
		}
		this._scheduledRender.value = dom.scheduleAtNextAnimationFrame(dom.getWindow(this._listContainer), () => this.renderActivity());
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		const root = dom.append(container, dom.$('.hermes-activity-root'));
		root.style.display = 'flex';
		root.style.flexDirection = 'column';
		root.style.height = '100%';
		root.style.overflow = 'auto';
		root.style.padding = '10px 14px';
		root.style.gap = '10px';
		root.style.fontSize = '12px';

		const toolbar = dom.append(root, dom.$('.hermes-activity-toolbar'));
		toolbar.style.display = 'flex';
		toolbar.style.alignItems = 'center';
		toolbar.style.justifyContent = 'space-between';
		toolbar.style.gap = '8px';

		const leftHeader = dom.append(toolbar, dom.$('div'));
		leftHeader.style.display = 'flex';
		leftHeader.style.alignItems = 'center';
		leftHeader.style.gap = '8px';

		const logoImg = dom.append(leftHeader, dom.$('img')) as HTMLImageElement;
		logoImg.src = getHermesIconBrowserUri().toString(true);
		logoImg.alt = 'Hermes IDE';
		logoImg.style.width = '18px';
		logoImg.style.height = '18px';
		logoImg.style.objectFit = 'contain';

		const titleEl = dom.append(leftHeader, dom.$('span'));
		titleEl.textContent = localize('hermesActivityHeader', "Hermes Agent Review & Live Activity");
		titleEl.style.fontWeight = '600';

		this._phaseBadge = dom.append(leftHeader, dom.$('span'));
		this._phaseBadge.style.fontSize = '11px';
		this._phaseBadge.style.fontWeight = '600';
		this._phaseBadge.style.padding = '1px 7px';
		this._phaseBadge.style.borderRadius = '10px';
		this._phaseBadge.style.background = 'rgba(56,139,253,0.18)';
		this._phaseBadge.style.color = 'var(--vscode-textLink-foreground, #3794ff)';

		const buttons = dom.append(toolbar, dom.$('div'));
		buttons.style.display = 'flex';
		buttons.style.gap = '6px';

		this._stopButton = this.makeButton(buttons, localize('hermesActivityStop', "Stop Task"));
		this._register(dom.addDisposableListener(this._stopButton, dom.EventType.CLICK, () => {
			// Only the task shown when the button was rendered is stopped, and only once
			const taskId = this._stopTaskId;
			this._stopTaskId = undefined;
			if (taskId) {
				this.activityService.cancelTask(taskId);
			}
		}));

		const clearBtn = this.makeButton(buttons, localize('hermesActivityClear', "Clear History"));
		this._register(dom.addDisposableListener(clearBtn, dom.EventType.CLICK, () => {
			this.activityService.clearHistory();
		}));

		this._listContainer = dom.append(root, dom.$('.hermes-activity-list'));
		this._listContainer.style.display = 'flex';
		this._listContainer.style.flexDirection = 'column';
		this._listContainer.style.gap = '10px';

		this.renderActivity();
	}

	private makeButton(parent: HTMLElement, label: string, variant: 'default' | 'approve' | 'reject' = 'default'): HTMLButtonElement {
		const btn = dom.append(parent, dom.$('button')) as HTMLButtonElement;
		btn.textContent = label;
		btn.style.padding = '3px 9px';
		btn.style.cursor = 'pointer';
		btn.style.borderRadius = '3px';
		btn.style.fontSize = '11px';
		btn.style.fontWeight = '600';
		btn.style.border = '1px solid var(--vscode-button-border, transparent)';
		if (variant === 'approve') {
			btn.style.background = '#2ea043';
			btn.style.color = '#ffffff';
		} else if (variant === 'reject') {
			btn.style.background = '#da3633';
			btn.style.color = '#ffffff';
		} else {
			btn.style.background = 'var(--vscode-button-secondaryBackground, #3a3d41)';
			btn.style.color = 'var(--vscode-button-secondaryForeground, #fff)';
		}
		return btn;
	}

	private renderActivity(): void {
		this._scheduledRender.clear();
		this._renderDisposables.clear();

		const changes = this.activityService.getPendingChanges();
		const tasks = this.activityService.getTasks();

		// Tasks are listed newest first; Stop applies to the one at the top
		this._stopTaskId = tasks[0]?.status === 'running' ? tasks[0].id : undefined;
		if (this._stopButton) {
			this._stopButton.disabled = !this._stopTaskId;
			this._stopButton.style.opacity = this._stopTaskId ? '' : '0.5';
			this._stopButton.style.cursor = this._stopTaskId ? 'pointer' : 'default';
		}

		if (this._phaseBadge) {
			const phase = this.activityService.getCurrentPhase();
			this._phaseBadge.textContent = phase;
			if (phase === 'Completed') {
				this._phaseBadge.style.background = 'rgba(46,160,67,0.22)';
				this._phaseBadge.style.color = '#73c991';
			} else if (phase === 'Failed' || phase === 'Cancelled') {
				this._phaseBadge.style.background = 'rgba(248,81,73,0.22)';
				this._phaseBadge.style.color = '#f14c4c';
			} else if (phase === 'Waiting for approval') {
				this._phaseBadge.style.background = 'rgba(210,153,34,0.22)';
				this._phaseBadge.style.color = '#e3b341';
			} else {
				this._phaseBadge.style.background = 'rgba(56,139,253,0.18)';
				this._phaseBadge.style.color = 'var(--vscode-textLink-foreground, #3794ff)';
			}
		}

		if (!this._listContainer) {
			return;
		}
		dom.clearNode(this._listContainer);

		if (changes.length === 0 && tasks.length === 0) {
			const empty = dom.append(this._listContainer, dom.$('div'));
			empty.textContent = localize('hermesActivityEmpty', "Status: Idle. Submit a coding instruction in Hermes Chat to watch live file inspection, review proposed diffs, and approve/reject changes here.");
			empty.style.opacity = '0.75';
			return;
		}

		if (changes.length > 0) {
			this.renderPendingChangesSection(this._listContainer, changes);
		}

		for (const task of tasks) {
			this.renderTask(this._listContainer, task);
		}
	}

	private renderPendingChangesSection(parent: HTMLElement, changes: readonly IHermesPendingChange[]): void {
		const section = dom.append(parent, dom.$('.hermes-review-section'));
		section.style.display = 'flex';
		section.style.flexDirection = 'column';
		section.style.gap = '8px';

		const pendingCount = changes.filter(c => c.status === 'pending').length;
		const headerRow = dom.append(section, dom.$('div'));
		headerRow.style.display = 'flex';
		headerRow.style.alignItems = 'center';
		headerRow.style.justifyContent = 'space-between';

		const heading = dom.append(headerRow, dom.$('span'));
		heading.textContent = pendingCount > 0
			? localize('hermesReviewPending', "File Changes ({0} awaiting review)", pendingCount)
			: localize('hermesReviewDone', "Reviewed Changes ({0})", changes.length);
		heading.style.fontWeight = '600';

		if (pendingCount > 1) {
			const bulkBtns = dom.append(headerRow, dom.$('div'));
			bulkBtns.style.display = 'flex';
			bulkBtns.style.gap = '6px';

			const approveAll = this.makeButton(bulkBtns, localize('hermesApproveAll', "✓ Approve All"), 'approve');
			this._renderDisposables.add(dom.addDisposableListener(approveAll, dom.EventType.CLICK, () => {
				this.activityService.approveAllPending().catch(() => undefined);
			}));

			const rejectAll = this.makeButton(bulkBtns, localize('hermesRejectAll', "✕ Reject All"), 'reject');
			this._renderDisposables.add(dom.addDisposableListener(rejectAll, dom.EventType.CLICK, () => {
				void this.activityService.rejectAllPending();
			}));
		}

		for (const change of changes) {
			this.renderChangeCard(section, change);
		}
	}

	private renderChangeCard(parent: HTMLElement, change: IHermesPendingChange): void {
		const isCollapsed = this._collapsedCards.has(change.id);
		const isSideBySide = this._sideBySideCards.has(change.id);

		const card = dom.append(parent, dom.$('.hermes-diff-card'));
		card.style.border = change.status === 'pending'
			? '1px solid var(--vscode-focusBorder, #007fd4)'
			: '1px solid var(--vscode-panel-border, rgba(128,128,128,0.25))';
		card.style.borderRadius = '4px';
		card.style.overflow = 'hidden';

		const topBar = dom.append(card, dom.$('div'));
		topBar.style.display = 'flex';
		topBar.style.alignItems = 'center';
		topBar.style.justifyContent = 'space-between';
		topBar.style.padding = '6px 10px';
		topBar.style.gap = '8px';
		topBar.style.background = 'var(--vscode-editorGroupHeader-tabsBackground, rgba(128,128,128,0.1))';

		const left = dom.append(topBar, dom.$('div'));
		left.style.display = 'flex';
		left.style.alignItems = 'center';
		left.style.gap = '8px';
		left.style.minWidth = '0';

		const collapseBtn = this.makeButton(left, isCollapsed ? '▸' : '▾');
		collapseBtn.style.padding = '1px 5px';
		this._renderDisposables.add(dom.addDisposableListener(collapseBtn, dom.EventType.CLICK, () => {
			if (this._collapsedCards.has(change.id)) {
				this._collapsedCards.delete(change.id);
			} else {
				this._collapsedCards.add(change.id);
			}
			this.renderActivity();
		}));

		const opBadge = dom.append(left, dom.$('span'));
		opBadge.textContent = change.operation.toUpperCase();
		opBadge.style.fontSize = '10px';
		opBadge.style.fontWeight = '700';
		opBadge.style.padding = '1px 5px';
		opBadge.style.borderRadius = '3px';
		opBadge.style.background = change.operation === 'create' ? 'rgba(46,160,67,0.25)'
			: change.operation === 'delete' ? 'rgba(248,81,73,0.25)'
				: change.operation === 'command' ? 'rgba(210,153,34,0.25)'
					: 'rgba(56,139,253,0.25)';

		if (change.operation === 'command') {
			const cmdText = dom.append(left, dom.$('code'));
			cmdText.textContent = change.filePath;
			cmdText.style.fontWeight = '600';
		} else {
			const displayPath = change.operation === 'rename' && change.renameTo
				? `${change.filePath} -> ${change.renameTo}`
				: change.filePath;
			const fileLink = dom.append(left, dom.$('a')) as HTMLAnchorElement;
			fileLink.textContent = displayPath;
			fileLink.style.fontWeight = '600';
			fileLink.style.cursor = 'pointer';
			fileLink.style.color = 'var(--vscode-textLink-foreground, #3794ff)';
			fileLink.style.textDecoration = 'none';
			this._renderDisposables.add(dom.addDisposableListener(fileLink, dom.EventType.CLICK, () => {
				if (change.status === 'pending') {
					this.editorService.openEditor({
						original: { resource: buildStagedDiffUri(change.id, 'original', change.filePath) },
						modified: { resource: buildStagedDiffUri(change.id, 'modified', change.renameTo || change.filePath) },
						label: localize('hermesChangeDiffLabel', "{0} (Hermes Change)", displayPath),
					}).catch(() => undefined);
				} else {
					this.openWorkspaceFile(change.renameTo || change.filePath);
				}
			}));

			const stats = dom.append(left, dom.$('span'));
			stats.style.fontFamily = 'var(--monaco-monospace-font)';
			stats.style.fontSize = '11px';
			const addSpan = dom.append(stats, dom.$('span'));
			addSpan.textContent = `+${change.addedCount} `;
			addSpan.style.color = '#73c991';
			const remSpan = dom.append(stats, dom.$('span'));
			remSpan.textContent = `-${change.removedCount}`;
			remSpan.style.color = '#f14c4c';
		}

		const right = dom.append(topBar, dom.$('div'));
		right.style.display = 'flex';
		right.style.alignItems = 'center';
		right.style.gap = '6px';

		if (change.operation !== 'command') {
			const diffEditorBtn = this.makeButton(right, localize('hermesOpenNativeDiff', "Open Diff"));
			this._renderDisposables.add(dom.addDisposableListener(diffEditorBtn, dom.EventType.CLICK, () => {
				this.editorService.openEditor({
					original: { resource: buildStagedDiffUri(change.id, 'original', change.filePath) },
					modified: { resource: buildStagedDiffUri(change.id, 'modified', change.renameTo || change.filePath) },
					label: localize('hermesChangeDiffLabel', "{0} (Hermes Change)", change.renameTo || change.filePath),
				}).catch(() => undefined);
			}));
		}

		if (change.operation !== 'command' && !isCollapsed) {
			const modeBtn = this.makeButton(right, isSideBySide ? 'Inline' : 'Side-by-Side');
			this._renderDisposables.add(dom.addDisposableListener(modeBtn, dom.EventType.CLICK, () => {
				if (this._sideBySideCards.has(change.id)) {
					this._sideBySideCards.delete(change.id);
				} else {
					this._sideBySideCards.add(change.id);
				}
				this.renderActivity();
			}));
		}

		if (change.status === 'pending') {
			const approveLabel = change.operation === 'command'
				? localize('hermesApproveRun', "✓ Approve & Run")
				: change.appliedToDisk
					? localize('hermesKeep', "✓ Keep")
					: localize('hermesApprove', "✓ Approve");
			const approveBtn = this.makeButton(right, approveLabel, 'approve');
			this._renderDisposables.add(dom.addDisposableListener(approveBtn, dom.EventType.CLICK, () => {
				this.activityService.approveChange(change.id).catch(() => undefined);
			}));

			const rejectBtn = this.makeButton(right, change.appliedToDisk ? localize('hermesRevert', "✕ Revert") : localize('hermesReject', "✕ Reject"), 'reject');
			this._renderDisposables.add(dom.addDisposableListener(rejectBtn, dom.EventType.CLICK, () => {
				void this.activityService.rejectChange(change.id);
			}));
		} else {
			const statusBadge = dom.append(right, dom.$('span'));
			statusBadge.textContent = change.status === 'approved'
				? (change.operation === 'command'
					? localize('hermesExecuted', "✓ Executed")
					: change.appliedToDisk ? localize('hermesKept', "✓ Kept") : localize('hermesApplied', "✓ Approved & Applied"))
				: (change.appliedToDisk ? localize('hermesReverted', "✕ Reverted") : localize('hermesRejected', "✕ Rejected"));
			statusBadge.style.fontWeight = '600';
			statusBadge.style.fontSize = '11px';
			statusBadge.style.color = change.status === 'approved' ? '#73c991' : '#f14c4c';
		}

		if (change.error) {
			const errEl = dom.append(card, dom.$('div'));
			errEl.textContent = `Conflict / Error: ${change.error}`;
			errEl.style.color = '#f14c4c';
			errEl.style.padding = '5px 10px';
			errEl.style.background = 'rgba(248, 81, 73, 0.12)';
		}

		if (change.resultOutput) {
			const outEl = dom.append(card, dom.$('pre'));
			outEl.textContent = change.resultOutput;
			outEl.style.margin = '0';
			outEl.style.padding = '6px 10px';
			outEl.style.fontSize = '11px';
			outEl.style.maxHeight = '140px';
			outEl.style.overflow = 'auto';
			outEl.style.background = 'var(--vscode-editor-background, #1e1e1e)';
		}

		if (!isCollapsed && change.operation !== 'command') {
			const diffBox = dom.append(card, dom.$('div'));
			diffBox.style.fontFamily = 'var(--monaco-monospace-font)';
			diffBox.style.fontSize = '12px';
			diffBox.style.lineHeight = '18px';
			diffBox.style.maxHeight = '280px';
			diffBox.style.overflow = 'auto';
			diffBox.style.background = 'var(--vscode-editor-background, #1e1e1e)';

			if (isSideBySide) {
				this.renderSideBySideDiff(diffBox, change.diffLines);
			} else {
				this.renderInlineDiff(diffBox, change.diffLines);
			}
		}
	}

	private renderInlineDiff(parent: HTMLElement, lines: readonly IDiffLine[]): void {
		const showLine = new Array<boolean>(lines.length).fill(false);
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].type !== 'context') {
				for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) {
					showLine[k] = true;
				}
			}
		}

		let lastShown = -1;
		for (let i = 0; i < lines.length; i++) {
			if (!showLine[i]) {
				continue;
			}
			if (lastShown !== -1 && i > lastShown + 1) {
				const sep = dom.append(parent, dom.$('div'));
				sep.textContent = '···';
				sep.style.padding = '0 10px';
				sep.style.opacity = '0.45';
			}
			lastShown = i;

			const line = lines[i];
			const row = dom.append(parent, dom.$('div'));
			row.style.display = 'flex';
			row.style.whiteSpace = 'pre';
			row.style.padding = '0 8px';
			if (line.type === 'add') {
				row.style.background = 'rgba(46, 160, 67, 0.22)';
			} else if (line.type === 'remove') {
				row.style.background = 'rgba(248, 81, 73, 0.22)';
			}

			const oldNum = dom.append(row, dom.$('span'));
			oldNum.textContent = line.oldLine !== undefined ? String(line.oldLine).padStart(4, ' ') : '    ';
			oldNum.style.opacity = '0.5';
			oldNum.style.userSelect = 'none';
			oldNum.style.marginRight = '6px';

			const newNum = dom.append(row, dom.$('span'));
			newNum.textContent = line.newLine !== undefined ? String(line.newLine).padStart(4, ' ') : '    ';
			newNum.style.opacity = '0.5';
			newNum.style.userSelect = 'none';
			newNum.style.marginRight = '8px';

			const sign = dom.append(row, dom.$('span'));
			sign.textContent = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
			sign.style.fontWeight = '700';
			sign.style.marginRight = '8px';
			sign.style.color = line.type === 'add' ? '#73c991' : line.type === 'remove' ? '#f14c4c' : 'inherit';

			const code = dom.append(row, dom.$('span'));
			code.textContent = line.text;
		}
	}

	private renderSideBySideDiff(parent: HTMLElement, lines: readonly IDiffLine[]): void {
		const grid = dom.append(parent, dom.$('div'));
		grid.style.display = 'grid';
		grid.style.gridTemplateColumns = '1fr 1fr';

		const leftHeader = dom.append(grid, dom.$('div'));
		leftHeader.textContent = 'Original';
		leftHeader.style.padding = '2px 8px';
		leftHeader.style.fontWeight = '600';
		leftHeader.style.fontSize = '11px';
		leftHeader.style.opacity = '0.75';
		leftHeader.style.borderBottom = '1px solid rgba(128,128,128,0.2)';
		leftHeader.style.borderRight = '1px solid rgba(128,128,128,0.2)';

		const rightHeader = dom.append(grid, dom.$('div'));
		rightHeader.textContent = 'Proposed';
		rightHeader.style.padding = '2px 8px';
		rightHeader.style.fontWeight = '600';
		rightHeader.style.fontSize = '11px';
		rightHeader.style.opacity = '0.75';
		rightHeader.style.borderBottom = '1px solid rgba(128,128,128,0.2)';

		for (const line of lines) {
			const leftCell = dom.append(grid, dom.$('div'));
			leftCell.style.whiteSpace = 'pre';
			leftCell.style.overflow = 'hidden';
			leftCell.style.textOverflow = 'ellipsis';
			leftCell.style.padding = '0 8px';
			leftCell.style.borderRight = '1px solid rgba(128,128,128,0.2)';
			if (line.type === 'remove') {
				leftCell.style.background = 'rgba(248, 81, 73, 0.22)';
				leftCell.textContent = `${String(line.oldLine ?? '').padStart(3, ' ')} - ${line.text}`;
			} else if (line.type === 'context') {
				leftCell.textContent = `${String(line.oldLine ?? '').padStart(3, ' ')}   ${line.text}`;
			}

			const rightCell = dom.append(grid, dom.$('div'));
			rightCell.style.whiteSpace = 'pre';
			rightCell.style.overflow = 'hidden';
			rightCell.style.textOverflow = 'ellipsis';
			rightCell.style.padding = '0 8px';
			if (line.type === 'add') {
				rightCell.style.background = 'rgba(46, 160, 67, 0.22)';
				rightCell.textContent = `${String(line.newLine ?? '').padStart(3, ' ')} + ${line.text}`;
			} else if (line.type === 'context') {
				rightCell.textContent = `${String(line.newLine ?? '').padStart(3, ' ')}   ${line.text}`;
			}
		}
	}

	private renderTask(parent: HTMLElement, task: IHermesActivityTask): void {
		const card = dom.append(parent, dom.$('.hermes-activity-task'));
		card.style.border = '1px solid var(--vscode-panel-border, rgba(128,128,128,0.25))';
		card.style.borderRadius = '4px';
		card.style.padding = '8px 10px';
		card.style.display = 'flex';
		card.style.flexDirection = 'column';
		card.style.gap = '6px';

		const header = dom.append(card, dom.$('div'));
		header.style.display = 'flex';
		header.style.alignItems = 'center';
		header.style.justifyContent = 'space-between';
		header.style.gap = '8px';

		const taskTitle = dom.append(header, dom.$('span'));
		taskTitle.textContent = `Task: ${task.title}`;
		taskTitle.style.fontWeight = '600';

		const meta = dom.append(header, dom.$('span'));
		meta.textContent = `${task.phase} · ${formatTime(task.startedAt)}`;
		meta.style.opacity = '0.85';
		if (task.status === 'completed' && task.phase === 'Completed') {
			meta.style.color = 'var(--vscode-testing-iconPassed, #73c991)';
		} else if (task.status === 'failed' || task.status === 'cancelled') {
			meta.style.color = 'var(--vscode-testing-iconFailed, #f14c4c)';
		} else if (task.phase === 'Waiting for approval') {
			meta.style.color = '#e3b341';
		} else {
			meta.style.color = 'var(--vscode-textLink-foreground, #3794ff)';
		}

		const stepsEl = dom.append(card, dom.$('div'));
		stepsEl.style.display = 'flex';
		stepsEl.style.flexDirection = 'column';
		stepsEl.style.gap = '3px';
		stepsEl.style.paddingLeft = '6px';

		for (const step of task.steps) {
			this.renderStep(stepsEl, step);
		}

		if (task.skillUsages.length > 0) {
			const skillsBox = dom.append(card, dom.$('div'));
			skillsBox.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:2px;';
			const lbl = dom.append(skillsBox, dom.$('span'));
			lbl.style.cssText = 'font-size:11px;opacity:0.75;';
			lbl.textContent = localize('hermes.activity.skillsUsed', "Skills:");
			for (const u of task.skillUsages) {
				const pill = dom.append(skillsBox, dom.$('button', { type: 'button' })) as HTMLButtonElement;
				const statusLabel = u.status === 'loading' ? 'Loading'
					: u.status === 'using' ? 'Using'
						: u.status === 'completed' ? 'Completed'
							: 'Failed';
				const color = u.status === 'completed' ? '#73c991'
					: u.status === 'failed' ? '#f14c4c'
						: '#3794ff';
				pill.style.cssText = `padding:2px 7px;border-radius:10px;border:1px solid ${color};background:transparent;color:${color};cursor:pointer;font-size:11px;`;
				pill.textContent = `${u.skillName} (${statusLabel})`;
				pill.title = u.detail || `Inspect skill ${u.skillName}`;
				this._renderDisposables.add(dom.addDisposableListener(pill, dom.EventType.CLICK, () => {
					this.ecosystemService.requestOpenSkill(u.skillName);
				}));
			}
		}

		if (task.skillCreations.length > 0) {
			for (const c of task.skillCreations) {
				const learnCard = dom.append(card, dom.$('div'));
				learnCard.style.cssText = 'padding:6px 8px;border-radius:4px;border:1px solid rgba(163,113,247,0.45);background:rgba(163,113,247,0.08);display:flex;flex-direction:column;gap:3px;font-size:11px;';
				const top = dom.append(learnCard, dom.$('div'));
				top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
				const title = dom.append(top, dom.$('strong'));
				title.textContent = c.status === 'saved' || c.status === 'updated'
					? `Skill Learned: ${c.skillName}`
					: `Hermes is learning a new skill: ${c.skillName}`;
				const statusSpan = dom.append(top, dom.$('span'));
				statusSpan.style.fontWeight = '600';
				statusSpan.style.color = c.status === 'saved' || c.status === 'updated'
					? '#73c991'
					: c.status === 'failed' ? '#f14c4c' : '#bc8cff';
				statusSpan.textContent = c.status === 'creating' ? 'Creating'
					: c.status === 'saving' ? 'Saving'
						: c.status === 'saved' ? 'Saved Successfully'
							: c.status === 'updated' ? 'Updated Successfully'
								: 'Failed';

				if (c.description) {
					const desc = dom.append(learnCard, dom.$('div'));
					desc.style.opacity = '0.85';
					desc.textContent = c.description;
				}
				if (c.error) {
					const err = dom.append(learnCard, dom.$('div'));
					err.style.color = '#f14c4c';
					err.textContent = c.error;
				}
				if (c.status === 'saved' || c.status === 'updated') {
					const openBtn = this.makeButton(learnCard, localize('hermes.activity.openSkill', "Open Skill"));
					openBtn.style.alignSelf = 'flex-start';
					this._renderDisposables.add(dom.addDisposableListener(openBtn, dom.EventType.CLICK, () => {
						this.ecosystemService.requestOpenSkill(c.skillName);
					}));
				}
			}
		}

		if (task.summary) {
			const summaryEl = dom.append(card, dom.$('div'));
			summaryEl.textContent = task.summary;
			summaryEl.style.opacity = '0.8';
			summaryEl.style.fontSize = '11px';
		}
	}

	private renderStep(parent: HTMLElement, step: IHermesActivityStep): void {
		const row = dom.append(parent, dom.$('div'));
		row.style.display = 'flex';
		row.style.alignItems = 'center';
		row.style.gap = '6px';

		const icon = dom.append(row, dom.$('span'));
		if (step.status === 'completed') {
			icon.textContent = '✓';
			icon.style.color = 'var(--vscode-testing-iconPassed, #73c991)';
		} else if (step.status === 'failed') {
			icon.textContent = '✗';
			icon.style.color = 'var(--vscode-testing-iconFailed, #f14c4c)';
		} else if (step.status === 'cancelled') {
			icon.textContent = '■';
			icon.style.opacity = '0.7';
		} else {
			icon.textContent = '●';
			icon.style.color = 'var(--vscode-textLink-foreground, #3794ff)';
		}

		const timeEl = dom.append(row, dom.$('span'));
		timeEl.textContent = formatTime(step.startedAt);
		timeEl.style.opacity = '0.6';
		timeEl.style.fontFamily = 'var(--monaco-monospace-font)';
		timeEl.style.fontSize = '11px';

		if (step.filePath) {
			const link = dom.append(row, dom.$('a')) as HTMLAnchorElement;
			link.textContent = step.label;
			link.style.cursor = 'pointer';
			link.style.color = 'var(--vscode-textLink-foreground, #3794ff)';
			link.style.textDecoration = 'none';
			this._renderDisposables.add(dom.addDisposableListener(link, dom.EventType.CLICK, () => {
				this.openWorkspaceFile(step.filePath!);
			}));
		} else {
			const labelEl = dom.append(row, dom.$('span'));
			labelEl.textContent = step.label;
		}

		if (step.detail) {
			const detailEl = dom.append(row, dom.$('span'));
			detailEl.textContent = `— ${step.detail}`;
			detailEl.style.opacity = '0.7';
			detailEl.style.overflow = 'hidden';
			detailEl.style.textOverflow = 'ellipsis';
			detailEl.style.whiteSpace = 'nowrap';
		}
	}

	private openWorkspaceFile(relOrAbsPath: string): void {
		const folders = this.workspaceContextService.getWorkspace().folders;
		if (folders.length === 0) {
			return;
		}
		const normalized = relOrAbsPath.replace(/\\/g, '/').replace(/^\/+/, '');
		const uri = joinPath(folders[0].uri, ...normalized.split('/').filter(Boolean));
		this.editorService.openEditor({ resource: uri }).catch(() => undefined);
	}
}

const HERMES_ACTIVITY_CONTAINER = Registry.as<IViewContainersRegistry>(ViewContainerExtensions.ViewContainersRegistry).registerViewContainer({
	id: HERMES_ACTIVITY_VIEW_ID,
	title: localize2('hermesActivity', "Hermes Activity"),
	icon: hermesActivityIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [HERMES_ACTIVITY_VIEW_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: HERMES_ACTIVITY_VIEW_ID,
	hideIfEmpty: false,
	order: 5,
	windowEnablement: WindowEnablement.Both,
}, ViewContainerLocation.Panel, { doNotRegisterOpenCommand: false });

Registry.as<IViewsRegistry>(ViewContainerExtensions.ViewsRegistry).registerViews([{
	id: HERMES_ACTIVITY_VIEW_ID,
	name: localize2('hermesActivity', "Hermes Activity"),
	containerIcon: hermesActivityIcon,
	canToggleVisibility: true,
	canMoveView: true,
	ctorDescriptor: new SyncDescriptor(HermesActivityViewPane),
	windowEnablement: WindowEnablement.Both,
}], HERMES_ACTIVITY_CONTAINER);
