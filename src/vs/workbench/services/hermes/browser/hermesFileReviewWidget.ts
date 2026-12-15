/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IEditorService } from '../../editor/common/editorService.js';
import { HermesConfiguration, HermesExecutionMode } from '../common/hermesService.js';
import { IHermesActivityService, IHermesPendingChange } from './hermesActivityService.js';
import { buildStagedDiffUri } from './hermesWorkflowService.js';

export class HermesFileReviewWidget extends Disposable {
	readonly domNode: HTMLElement;

	private readonly _renderStore = this._register(new DisposableStore());
	private _collapsed = false;

	constructor(
		private readonly activityService: IHermesActivityService,
		private readonly editorService: IEditorService,
		private readonly commandService: ICommandService,
		private readonly configurationService: IConfigurationService,
		private readonly onVisibilityChange?: (visible: boolean) => void,
		private readonly getSessionResource?: () => string | undefined,
	) {
		super();

		this.domNode = dom.$('.hermes-file-review-widget');
		this.domNode.style.display = 'none';
		this.domNode.style.flexDirection = 'column';
		this.domNode.style.margin = '4px 12px 6px 12px';
		this.domNode.style.borderRadius = '6px';
		this.domNode.style.border = '1px solid var(--vscode-widget-border, rgba(128,128,128,0.35))';
		this.domNode.style.background = 'var(--vscode-editorWidget-background, var(--vscode-sideBar-background))';
		this.domNode.style.fontSize = '12px';
		this.domNode.style.overflow = 'hidden';

		this._register(this.activityService.onDidChangeActivity(() => this.render()));
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(HermesConfiguration.ExecutionMode)) {
				this.render();
			}
		}));
		this.render();
	}

	refresh(): void {
		this.render();
	}

	private getExecutionMode(): HermesExecutionMode {
		const val = this.configurationService.getValue<string>(HermesConfiguration.ExecutionMode);
		return val === 'autoApply' || val === 'readOnly' ? val : 'review';
	}

	private render(): void {
		this._renderStore.clear();
		dom.clearNode(this.domNode);

		const sessionResource = this.getSessionResource?.();
		const pendingFiles = this.activityService.getPendingFileChanges(undefined, sessionResource);
		// Only this chat's own task can be stopped from here
		const activeTask = sessionResource ? this.activityService.getActiveTask(sessionResource) : undefined;
		const shouldShow = pendingFiles.length > 0;

		this.domNode.style.display = shouldShow ? 'flex' : 'none';
		this.onVisibilityChange?.(shouldShow);

		if (!shouldShow) {
			return;
		}

		const totalAdded = pendingFiles.reduce((s, c) => s + c.addedCount, 0);
		const totalRemoved = pendingFiles.reduce((s, c) => s + c.removedCount, 0);

		// Header
		const header = dom.append(this.domNode, dom.$('.hermes-review-header'));
		header.style.display = 'flex';
		header.style.alignItems = 'center';
		header.style.justifyContent = 'space-between';
		header.style.padding = '6px 10px';
		header.style.borderBottom = this._collapsed ? 'none' : '1px solid var(--vscode-widget-border, rgba(128,128,128,0.22))';
		header.style.background = 'var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.08))';

		const titleLeft = dom.append(header, dom.$('div'));
		titleLeft.style.display = 'flex';
		titleLeft.style.alignItems = 'center';
		titleLeft.style.gap = '6px';
		titleLeft.style.cursor = 'pointer';

		const chevron = dom.append(titleLeft, dom.$('span'));
		chevron.classList.add(...ThemeIcon.asClassNameArray(this._collapsed ? Codicon.chevronRight : Codicon.chevronDown));

		const titleSpan = dom.append(titleLeft, dom.$('span'));
		titleSpan.textContent = localize('hermes.filesWithChangesTitle', "Files with changes");
		titleSpan.style.fontWeight = '600';
		titleLeft.title = localize('hermes.filesWithChangesTooltip', "Hermes saved these changes in the workspace. Accept keeps a change, Reject reverts it.");

		this._renderStore.add(dom.addDisposableListener(titleLeft, dom.EventType.CLICK, () => {
			this._collapsed = !this._collapsed;
			this.render();
		}));

		const headerRight = dom.append(header, dom.$('div'));
		headerRight.style.display = 'flex';
		headerRight.style.alignItems = 'center';
		headerRight.style.gap = '8px';

		const mode = this.getExecutionMode();
		const modeBtn = dom.append(headerRight, dom.$('button')) as HTMLButtonElement;
		modeBtn.type = 'button';
		modeBtn.textContent = mode === 'autoApply' ? 'Auto-Apply' : mode === 'readOnly' ? 'Read-Only' : 'Review Mode';
		modeBtn.title = localize('hermes.switchExecutionMode', "Click to change Hermes execution mode");
		modeBtn.style.fontSize = '10px';
		modeBtn.style.padding = '1px 6px';
		modeBtn.style.borderRadius = '10px';
		modeBtn.style.cursor = 'pointer';
		modeBtn.style.border = '1px solid var(--vscode-widget-border, rgba(128,128,128,0.35))';
		modeBtn.style.background = 'transparent';
		modeBtn.style.color = 'var(--vscode-descriptionForeground, #999)';
		this._renderStore.add(dom.addDisposableListener(modeBtn, dom.EventType.CLICK, () => {
			this.commandService.executeCommand('hermes.selectExecutionMode').catch(() => undefined);
		}));

		if (activeTask) {
			const taskId = activeTask.id;
			const stopBtn = dom.append(headerRight, dom.$('button')) as HTMLButtonElement;
			stopBtn.type = 'button';
			stopBtn.textContent = localize('hermes.stopTaskBtn', "Stop");
			stopBtn.style.fontSize = '10px';
			stopBtn.style.padding = '1px 6px';
			stopBtn.style.borderRadius = '3px';
			stopBtn.style.cursor = 'pointer';
			stopBtn.style.border = '1px solid rgba(248,81,73,0.45)';
			stopBtn.style.background = 'rgba(248,81,73,0.16)';
			stopBtn.style.color = 'var(--vscode-errorForeground, #f14c4c)';
			this._renderStore.add(dom.addDisposableListener(stopBtn, dom.EventType.CLICK, () => {
				this.activityService.cancelTask(taskId);
			}));
		}

		const countSpan = dom.append(headerRight, dom.$('span'));
		countSpan.textContent = pendingFiles.length === 1
			? localize('hermes.oneFileCount', "1 file")
			: localize('hermes.manyFileCount', "{0} files", pendingFiles.length);
		countSpan.style.fontSize = '11px';
		countSpan.style.color = 'var(--vscode-descriptionForeground, #999)';

		if (!this._collapsed) {
			const listEl = dom.append(this.domNode, dom.$('.hermes-review-list'));
			listEl.style.display = 'flex';
			listEl.style.flexDirection = 'column';
			listEl.style.maxHeight = '155px';
			listEl.style.overflowY = 'auto';

			for (const ch of pendingFiles) {
				this.renderFileRow(listEl, ch);
			}
		}

		// Footer
		const footer = dom.append(this.domNode, dom.$('.hermes-review-footer'));
		footer.style.display = 'flex';
		footer.style.alignItems = 'center';
		footer.style.justifyContent = 'space-between';
		footer.style.flexWrap = 'wrap';
		footer.style.gap = '8px';
		footer.style.padding = '6px 10px';
		footer.style.borderTop = '1px solid var(--vscode-widget-border, rgba(128,128,128,0.22))';

		const footerLeft = dom.append(footer, dom.$('div'));
		footerLeft.style.display = 'flex';
		footerLeft.style.alignItems = 'center';
		footerLeft.style.gap = '6px';
		footerLeft.style.fontSize = '11px';

		const summaryText = dom.append(footerLeft, dom.$('span'));
		summaryText.textContent = pendingFiles.length === 1
			? localize('hermes.oneFileSummary', "1 file with changes")
			: localize('hermes.manyFileSummary', "{0} files with changes", pendingFiles.length);
		summaryText.style.color = 'var(--vscode-descriptionForeground, #aaa)';

		const totalAddSpan = dom.append(footerLeft, dom.$('span'));
		totalAddSpan.textContent = `+${totalAdded}`;
		totalAddSpan.style.color = 'var(--vscode-gitDecoration-addedResourceForeground, #73c991)';
		totalAddSpan.style.fontFamily = 'var(--monaco-monospace-font)';

		const totalDelSpan = dom.append(footerLeft, dom.$('span'));
		totalDelSpan.textContent = `-${totalRemoved}`;
		totalDelSpan.style.color = 'var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c)';
		totalDelSpan.style.fontFamily = 'var(--monaco-monospace-font)';

		const footerBtns = dom.append(footer, dom.$('div'));
		footerBtns.style.display = 'flex';
		footerBtns.style.alignItems = 'center';
		footerBtns.style.gap = '6px';

		const reviewBtn = this.makeButton(footerBtns, localize('hermes.reviewBtn', "Review"), 'secondary');
		this._renderStore.add(dom.addDisposableListener(reviewBtn, dom.EventType.CLICK, () => {
			this.commandService.executeCommand('hermes.reviewChanges').catch(() => undefined);
		}));

		const rejectAllBtn = this.makeButton(footerBtns, localize('hermes.rejectAllBtn', "Reject All"), 'secondary');
		rejectAllBtn.title = localize('hermes.rejectAllTooltip', "Revert all listed changes");
		this._renderStore.add(dom.addDisposableListener(rejectAllBtn, dom.EventType.CLICK, () => {
			void this.activityService.rejectAllPending(sessionResource);
		}));

		const acceptAllBtn = this.makeButton(footerBtns, localize('hermes.acceptAllBtn', "Accept All"), 'primary');
		acceptAllBtn.title = localize('hermes.acceptAllTooltip', "Keep all listed changes");
		this._renderStore.add(dom.addDisposableListener(acceptAllBtn, dom.EventType.CLICK, () => {
			this.activityService.approveAllPending(sessionResource).catch(() => undefined);
		}));
	}

	private renderFileRow(parent: HTMLElement, ch: IHermesPendingChange): void {
		const row = dom.append(parent, dom.$('.hermes-review-row'));
		row.style.display = 'flex';
		row.style.alignItems = 'center';
		row.style.justifyContent = 'space-between';
		row.style.gap = '8px';
		row.style.padding = '4px 10px';

		const left = dom.append(row, dom.$('div'));
		left.style.display = 'flex';
		left.style.alignItems = 'center';
		left.style.gap = '6px';
		left.style.minWidth = '0';
		left.style.flex = '1';
		left.style.cursor = 'pointer';
		left.title = ch.renameTo ? `${ch.filePath} -> ${ch.renameTo}` : ch.filePath;

		const icon = dom.append(left, dom.$('span'));
		const codicon = ch.operation === 'create' ? Codicon.newFile : ch.operation === 'delete' ? Codicon.trash : Codicon.fileCode;
		icon.classList.add(...ThemeIcon.asClassNameArray(codicon));
		icon.style.flexShrink = '0';

		const displayPath = ch.renameTo ? `${ch.filePath} -> ${ch.renameTo}` : ch.filePath;
		const baseName = displayPath.split('/').pop() || displayPath;
		const nameSpan = dom.append(left, dom.$('span'));
		nameSpan.textContent = baseName;
		nameSpan.style.fontWeight = '500';
		nameSpan.style.whiteSpace = 'nowrap';
		nameSpan.style.overflow = 'hidden';
		nameSpan.style.textOverflow = 'ellipsis';

		if (displayPath !== baseName) {
			const dirSpan = dom.append(left, dom.$('span'));
			dirSpan.textContent = displayPath;
			dirSpan.style.fontSize = '11px';
			dirSpan.style.color = 'var(--vscode-descriptionForeground, #888)';
			dirSpan.style.whiteSpace = 'nowrap';
			dirSpan.style.overflow = 'hidden';
			dirSpan.style.textOverflow = 'ellipsis';
		}

		this._renderStore.add(dom.addDisposableListener(left, dom.EventType.CLICK, () => {
			this.editorService.openEditor({
				original: { resource: buildStagedDiffUri(ch.id, 'original', ch.filePath) },
				modified: { resource: buildStagedDiffUri(ch.id, 'modified', ch.renameTo || ch.filePath) },
				label: localize('hermes.reviewDiffLabel', "{0} (Hermes Change)", displayPath),
			}).catch(() => undefined);
		}));

		const right = dom.append(row, dom.$('div'));
		right.style.display = 'flex';
		right.style.alignItems = 'center';
		right.style.gap = '6px';
		right.style.flexShrink = '0';

		const addEl = dom.append(right, dom.$('span'));
		addEl.textContent = `+${ch.addedCount}`;
		addEl.style.color = 'var(--vscode-gitDecoration-addedResourceForeground, #73c991)';
		addEl.style.fontFamily = 'var(--monaco-monospace-font)';
		addEl.style.fontSize = '11px';

		const delEl = dom.append(right, dom.$('span'));
		delEl.textContent = `-${ch.removedCount}`;
		delEl.style.color = 'var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c)';
		delEl.style.fontFamily = 'var(--monaco-monospace-font)';
		delEl.style.fontSize = '11px';

		const acceptBtn = dom.append(right, dom.$('button')) as HTMLButtonElement;
		acceptBtn.type = 'button';
		acceptBtn.title = ch.appliedToDisk
			? localize('hermes.keepSingleFile', "Keep the change to {0}", ch.renameTo || ch.filePath)
			: localize('hermes.acceptSingleFile', "Accept {0}", ch.filePath);
		acceptBtn.classList.add(...ThemeIcon.asClassNameArray(Codicon.check));
		acceptBtn.style.border = 'none';
		acceptBtn.style.background = 'transparent';
		acceptBtn.style.color = 'var(--vscode-gitDecoration-addedResourceForeground, #73c991)';
		acceptBtn.style.cursor = 'pointer';
		acceptBtn.style.padding = '2px';
		this._renderStore.add(dom.addDisposableListener(acceptBtn, dom.EventType.CLICK, () => {
			this.activityService.approveChange(ch.id).catch(() => undefined);
		}));

		const rejectBtn = dom.append(right, dom.$('button')) as HTMLButtonElement;
		rejectBtn.type = 'button';
		rejectBtn.title = ch.appliedToDisk
			? localize('hermes.revertSingleFile', "Revert {0} to its original state", ch.filePath)
			: localize('hermes.rejectSingleFile', "Reject {0}", ch.filePath);
		rejectBtn.classList.add(...ThemeIcon.asClassNameArray(Codicon.close));
		rejectBtn.style.border = 'none';
		rejectBtn.style.background = 'transparent';
		rejectBtn.style.color = 'var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c)';
		rejectBtn.style.cursor = 'pointer';
		rejectBtn.style.padding = '2px';
		this._renderStore.add(dom.addDisposableListener(rejectBtn, dom.EventType.CLICK, () => {
			void this.activityService.rejectChange(ch.id);
		}));

		if (ch.error) {
			const errRow = dom.append(parent, dom.$('div'));
			errRow.textContent = ch.error;
			errRow.style.padding = '2px 10px 4px 28px';
			errRow.style.fontSize = '11px';
			errRow.style.color = 'var(--vscode-errorForeground, #f14c4c)';
		}
	}

	private makeButton(parent: HTMLElement, label: string, variant: 'primary' | 'secondary'): HTMLButtonElement {
		const btn = dom.append(parent, dom.$('button')) as HTMLButtonElement;
		btn.type = 'button';
		btn.textContent = label;
		btn.style.padding = '3px 10px';
		btn.style.borderRadius = '4px';
		btn.style.fontSize = '11px';
		btn.style.fontWeight = '600';
		btn.style.cursor = 'pointer';
		btn.style.border = variant === 'primary'
			? '1px solid transparent'
			: '1px solid var(--vscode-button-border, rgba(128,128,128,0.35))';
		if (variant === 'primary') {
			btn.style.background = 'var(--vscode-button-background, #0078d4)';
			btn.style.color = 'var(--vscode-button-foreground, #ffffff)';
		} else {
			btn.style.background = 'var(--vscode-button-secondaryBackground, rgba(128,128,128,0.18))';
			btn.style.color = 'var(--vscode-button-secondaryForeground, inherit)';
		}
		return btn;
	}
}

