/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { joinPath } from '../../../../base/common/resources.js';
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
import { IHermesActivityService, IHermesActivityStep, IHermesActivityTask } from './hermesActivityService.js';

export const HERMES_ACTIVITY_VIEW_ID = 'workbench.view.hermesActivity';
const hermesActivityIcon = registerIcon('hermes-activity-view-icon', Codicon.sparkle, localize('hermesActivityIcon', "View icon of the Hermes Activity panel."));

function formatTime(ts: number): string {
	return new Date(ts).toTimeString().slice(0, 8);
}

export class HermesActivityViewPane extends ViewPane {
	private _listContainer: HTMLElement | undefined;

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
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this._register(this.activityService.onDidChangeActivity(() => this.renderActivity()));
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

		const titleEl = dom.append(toolbar, dom.$('span'));
		titleEl.textContent = localize('hermesActivityHeader', "Hermes Live Execution Activity");
		titleEl.style.fontWeight = '600';

		const buttons = dom.append(toolbar, dom.$('div'));
		buttons.style.display = 'flex';
		buttons.style.gap = '6px';

		const stopBtn = dom.append(buttons, dom.$('button')) as HTMLButtonElement;
		stopBtn.textContent = localize('hermesActivityStop', "Stop Task");
		stopBtn.style.padding = '2px 8px';
		stopBtn.style.cursor = 'pointer';
		stopBtn.style.borderRadius = '3px';
		stopBtn.style.border = '1px solid var(--vscode-button-border, transparent)';
		stopBtn.style.background = 'var(--vscode-button-secondaryBackground, #3a3d41)';
		stopBtn.style.color = 'var(--vscode-button-secondaryForeground, #fff)';
		this._register(dom.addDisposableListener(stopBtn, dom.EventType.CLICK, () => {
			this.activityService.cancelActiveTask();
		}));

		const clearBtn = dom.append(buttons, dom.$('button')) as HTMLButtonElement;
		clearBtn.textContent = localize('hermesActivityClear', "Clear History");
		clearBtn.style.padding = '2px 8px';
		clearBtn.style.cursor = 'pointer';
		clearBtn.style.borderRadius = '3px';
		clearBtn.style.border = '1px solid var(--vscode-button-border, transparent)';
		clearBtn.style.background = 'var(--vscode-button-secondaryBackground, #3a3d41)';
		clearBtn.style.color = 'var(--vscode-button-secondaryForeground, #fff)';
		this._register(dom.addDisposableListener(clearBtn, dom.EventType.CLICK, () => {
			this.activityService.clearHistory();
		}));

		this._listContainer = dom.append(root, dom.$('.hermes-activity-list'));
		this._listContainer.style.display = 'flex';
		this._listContainer.style.flexDirection = 'column';
		this._listContainer.style.gap = '10px';

		this.renderActivity();
	}

	private renderActivity(): void {
		if (!this._listContainer) {
			return;
		}
		dom.clearNode(this._listContainer);

		const tasks = this.activityService.getTasks();
		if (tasks.length === 0) {
			const empty = dom.append(this._listContainer, dom.$('div'));
			empty.textContent = localize('hermesActivityEmpty', "No coding activity yet. Submit a coding instruction in Hermes Chat to watch live file inspection, edits, and command execution here.");
			empty.style.opacity = '0.75';
			return;
		}

		for (const task of tasks) {
			this.renderTask(this._listContainer, task);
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
		const statusLabel = task.status === 'running' ? '● Running'
			: task.status === 'completed' ? '✓ Completed'
				: task.status === 'cancelled' ? '■ Stopped'
					: '✗ Failed';
		meta.textContent = `${statusLabel} · ${formatTime(task.startedAt)}`;
		meta.style.opacity = '0.85';
		if (task.status === 'completed') {
			meta.style.color = 'var(--vscode-testing-iconPassed, #73c991)';
		} else if (task.status === 'failed') {
			meta.style.color = 'var(--vscode-testing-iconFailed, #f14c4c)';
		} else if (task.status === 'running') {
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
			this._register(dom.addDisposableListener(link, dom.EventType.CLICK, () => {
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
