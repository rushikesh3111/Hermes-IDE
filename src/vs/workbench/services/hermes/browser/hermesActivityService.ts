/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export const IHermesActivityService = createDecorator<IHermesActivityService>('hermesActivityService');

/** How many accepted or rejected changes are kept for display. Pending changes are never evicted. */
const MAX_RESOLVED_CHANGES = 50;

export type HermesActivityStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type HermesActivityPhase =
	| 'Idle'
	| 'Thinking'
	| 'Planning'
	| 'Running'
	| 'Tool execution'
	| 'Reading files'
	| 'Creating files'
	| 'Reviewing changes'
	| 'Waiting for approval'
	| 'Completed'
	| 'Failed'
	| 'Cancelled';

export type HermesActivityStepKind =
	| 'inspect'
	| 'read'
	| 'search'
	| 'create'
	| 'edit'
	| 'delete'
	| 'command'
	| 'test'
	| 'plan'
	| 'info';

export interface IHermesActivityStep {
	readonly id: string;
	readonly kind: HermesActivityStepKind;
	label: string;
	detail?: string;
	filePath?: string;
	status: HermesActivityStatus;
	readonly startedAt: number;
	completedAt?: number;
}

export type HermesSkillUsageStatus = 'loading' | 'using' | 'completed' | 'failed';
export type HermesSkillCreationStatus = 'creating' | 'saving' | 'saved' | 'updated' | 'failed';

export interface IHermesSkillUsageEvent {
	readonly id: string;
	readonly skillName: string;
	status: HermesSkillUsageStatus;
	detail?: string;
	readonly startedAt: number;
	updatedAt: number;
}

export interface IHermesSkillCreationEvent {
	readonly id: string;
	readonly skillName: string;
	description?: string;
	category?: string;
	status: HermesSkillCreationStatus;
	path?: string;
	error?: string;
	readonly startedAt: number;
	updatedAt: number;
}

export type HermesPlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'approval_required';

export interface IHermesPlanStep {
	readonly id: string;
	readonly title: string;
	status: HermesPlanStepStatus;
	detail?: string;
}

export interface IHermesActivityTask {
	readonly id: string;
	readonly sessionResource?: string;
	readonly title: string;
	readonly modelId: string;
	status: HermesActivityStatus;
	phase: HermesActivityPhase;
	readonly startedAt: number;
	completedAt?: number;
	summary?: string;
	readonly steps: IHermesActivityStep[];
	planSteps?: IHermesPlanStep[];
	readonly skillUsages: IHermesSkillUsageEvent[];
	readonly skillCreations: IHermesSkillCreationEvent[];
}

export type HermesPendingChangeOp = 'create' | 'edit' | 'delete' | 'rename' | 'command';
export type HermesFileChangeOp = Exclude<HermesPendingChangeOp, 'command'>;
export type HermesPendingChangeStatus = 'pending' | 'approved' | 'rejected';

export interface IDiffLine {
	readonly type: 'context' | 'add' | 'remove';
	readonly oldLine?: number;
	readonly newLine?: number;
	readonly text: string;
}

export interface IHermesPendingChange {
	readonly id: string;
	taskId: string;
	sessionResource?: string;
	filePath: string;
	operation: HermesPendingChangeOp;
	renameTo?: string;
	readonly originalContent: string;
	proposedContent: string;
	diffLines: readonly IDiffLine[];
	addedCount: number;
	removedCount: number;
	status: HermesPendingChangeStatus;
	readonly createdAt: number;
	resolvedAt?: number;
	error?: string;
	resultOutput?: string;
	/**
	 * `true` when the change is already written to the workspace: accepting keeps it and rejecting
	 * reverts it. `false` for changes that only exist in Hermes (staged by earlier versions, or
	 * commands awaiting approval), which accepting applies.
	 */
	readonly appliedToDisk: boolean;
}

/**
 * Callbacks that run when a tracked change is accepted or rejected. They receive the change in
 * its latest state, because successive edits of one file are folded into a single change.
 */
export interface IHermesChangeHandlers {
	/** Runs on Accept. A thrown error keeps the change pending and is shown with it. */
	readonly accept?: (change: IHermesPendingChange) => Promise<string | void>;
	/** Runs on Reject, for example to revert a change that is on disk. A thrown error keeps the change pending and is shown with it. */
	readonly reject?: (change: IHermesPendingChange) => Promise<void>;
}

export type HermesRestorableChange = Pick<IHermesPendingChange, 'id' | 'taskId' | 'sessionResource' | 'filePath' | 'renameTo' | 'originalContent' | 'proposedContent' | 'createdAt' | 'appliedToDisk'> & {
	readonly operation: HermesFileChangeOp;
};

export interface IHermesActivityService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeActivity: Event<void>;

	getTasks(sessionResource?: string): readonly IHermesActivityTask[];
	/** The newest running task, optionally only among the tasks of the given chat session. */
	getActiveTask(sessionResource?: string): IHermesActivityTask | undefined;
	getCurrentPhase(): HermesActivityPhase;
	getPendingChanges(): readonly IHermesPendingChange[];

	startTask(title: string, modelId: string, onCancel?: () => void, sessionResource?: string): string;
	setTaskPhase(taskId: string, phase: HermesActivityPhase): void;
	setTaskPlan(taskId: string, steps: readonly IHermesPlanStep[]): void;
	updatePlanStep(taskId: string, stepId: string, status: HermesPlanStepStatus, detail?: string): void;
	addStep(taskId: string, kind: HermesActivityStepKind, label: string, options?: { detail?: string; filePath?: string }): string;
	completeStep(taskId: string, stepId: string, detail?: string): void;
	failStep(taskId: string, stepId: string, detail?: string): void;
	recordSkillUsage(taskId: string, skillName: string, status: HermesSkillUsageStatus, detail?: string): void;
	recordSkillCreation(taskId: string, skillName: string, status: HermesSkillCreationStatus, options?: { description?: string; category?: string; path?: string; error?: string }): void;
	completeTask(taskId: string, status: Exclude<HermesActivityStatus, 'running'>, summary?: string): void;
	/** Stops the given task if it is still running; does nothing otherwise. */
	cancelTask(taskId: string): void;
	clearHistory(): void;

	/**
	 * Tracks a change that is already written to the workspace so the user can keep (Accept) or
	 * revert (Reject) it. A pending change of the same file is updated instead, keeping its original
	 * content, and dropped when the file is back to that original. Returns the tracked change, or
	 * `undefined` when nothing is left to review.
	 */
	recordAppliedChange(
		taskId: string,
		filePath: string,
		operation: HermesFileChangeOp,
		contentBefore: string,
		contentAfter: string,
		handlers: IHermesChangeHandlers,
		options?: { renameTo?: string }
	): IHermesPendingChange | undefined;
	getPendingFileChanges(taskId?: string, sessionResource?: string): readonly IHermesPendingChange[];
	restorePendingChange(entry: HermesRestorableChange, handlers: IHermesChangeHandlers): IHermesPendingChange;

	addPendingChange(
		taskId: string,
		filePath: string,
		operation: HermesPendingChangeOp,
		originalContent: string,
		proposedContent: string,
		applyFn: () => Promise<string | void>,
		rejectFn?: () => Promise<void> | void
	): IHermesPendingChange;
	approveChange(changeId: string): Promise<void>;
	rejectChange(changeId: string): Promise<void>;
	approveAllPending(sessionResource?: string): Promise<void>;
	rejectAllPending(sessionResource?: string): Promise<void>;
}

/**
 * Computes a line-by-line Git-style diff using LCS (with a line-count cap for huge files).
 */
export function computeLineDiff(original: string, proposed: string): { diffLines: IDiffLine[]; addedCount: number; removedCount: number } {
	const oldLines = original === '' ? [] : original.split(/\r?\n/);
	const newLines = proposed === '' ? [] : proposed.split(/\r?\n/);

	if (oldLines.length === 0) {
		const diffLines: IDiffLine[] = newLines.map((text, i) => ({ type: 'add', newLine: i + 1, text }));
		return { diffLines, addedCount: newLines.length, removedCount: 0 };
	}
	if (newLines.length === 0) {
		const diffLines: IDiffLine[] = oldLines.map((text, i) => ({ type: 'remove', oldLine: i + 1, text }));
		return { diffLines, addedCount: 0, removedCount: oldLines.length };
	}

	const maxLcsLines = 400;
	if (oldLines.length > maxLcsLines || newLines.length > maxLcsLines) {
		const diffLines: IDiffLine[] = [
			...oldLines.slice(0, 200).map((text, i) => ({ type: 'remove' as const, oldLine: i + 1, text })),
			...newLines.slice(0, 200).map((text, i) => ({ type: 'add' as const, newLine: i + 1, text })),
		];
		return { diffLines, addedCount: newLines.length, removedCount: oldLines.length };
	}

	const m = oldLines.length;
	const n = newLines.length;
	const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			dp[i][j] = oldLines[i] === newLines[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}

	const diffLines: IDiffLine[] = [];
	let i = 0;
	let j = 0;
	let addedCount = 0;
	let removedCount = 0;

	while (i < m && j < n) {
		if (oldLines[i] === newLines[j]) {
			diffLines.push({ type: 'context', oldLine: i + 1, newLine: j + 1, text: oldLines[i] });
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			diffLines.push({ type: 'remove', oldLine: i + 1, text: oldLines[i] });
			removedCount++;
			i++;
		} else {
			diffLines.push({ type: 'add', newLine: j + 1, text: newLines[j] });
			addedCount++;
			j++;
		}
	}
	while (i < m) {
		diffLines.push({ type: 'remove', oldLine: i + 1, text: oldLines[i] });
		removedCount++;
		i++;
	}
	while (j < n) {
		diffLines.push({ type: 'add', newLine: j + 1, text: newLines[j] });
		addedCount++;
		j++;
	}

	return { diffLines, addedCount, removedCount };
}

export class HermesActivityService extends Disposable implements IHermesActivityService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangeActivity = this._register(new Emitter<void>());
	readonly onDidChangeActivity: Event<void> = this._onDidChangeActivity.event;

	private readonly _tasks: IHermesActivityTask[] = [];
	private readonly _pendingChanges: IHermesPendingChange[] = [];
	private readonly _changeHandlers = new Map<string, IHermesChangeHandlers>();
	private readonly _busyChangeIds = new Set<string>();
	private readonly _cancelCallbacks = new Map<string, () => void>();
	/** Keeps ids unique across restarts, since changes are restored from storage with their ids. */
	private readonly _idPrefix = generateUuid().slice(0, 8);
	private _seq = 1;

	getTasks(sessionResource?: string): readonly IHermesActivityTask[] {
		return sessionResource ? this._tasks.filter(t => t.sessionResource === sessionResource) : this._tasks;
	}

	getActiveTask(sessionResource?: string): IHermesActivityTask | undefined {
		return this._tasks.find(t => t.status === 'running' && (!sessionResource || t.sessionResource === sessionResource));
	}

	getCurrentPhase(): HermesActivityPhase {
		const active = this.getActiveTask();
		if (active) {
			return active.phase;
		}
		if (this._pendingChanges.some(c => c.status === 'pending')) {
			return 'Waiting for approval';
		}
		return this._tasks[0]?.phase ?? 'Idle';
	}

	getPendingChanges(): readonly IHermesPendingChange[] {
		return this._pendingChanges;
	}

	startTask(title: string, modelId: string, onCancel?: () => void, sessionResource?: string): string {
		const id = `task-${this._idPrefix}-${this._seq++}`;
		const task: IHermesActivityTask = {
			id,
			sessionResource,
			title: title.trim().slice(0, 120) || 'Coding Task',
			modelId,
			status: 'running',
			phase: 'Thinking',
			startedAt: Date.now(),
			steps: [],
			skillUsages: [],
			skillCreations: [],
		};
		this._tasks.unshift(task);
		if (this._tasks.length > 25) {
			const removed = this._tasks.pop();
			if (removed) {
				this._cancelCallbacks.delete(removed.id);
			}
		}
		if (onCancel) {
			this._cancelCallbacks.set(id, onCancel);
		}
		this._onDidChangeActivity.fire();
		return id;
	}

	setTaskPhase(taskId: string, phase: HermesActivityPhase): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (task && task.phase !== phase) {
			task.phase = phase;
			this._onDidChangeActivity.fire();
		}
	}

	setTaskPlan(taskId: string, steps: readonly IHermesPlanStep[]): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (task) {
			task.planSteps = steps.map(s => ({ ...s }));
			this._onDidChangeActivity.fire();
		}
	}

	updatePlanStep(taskId: string, stepId: string, status: HermesPlanStepStatus, detail?: string): void {
		const task = this._tasks.find(t => t.id === taskId);
		const step = task?.planSteps?.find(s => s.id === stepId);
		if (step) {
			step.status = status;
			if (detail !== undefined) {
				step.detail = detail;
			}
			this._onDidChangeActivity.fire();
		}
	}

	addStep(taskId: string, kind: HermesActivityStepKind, label: string, options?: { detail?: string; filePath?: string }): string {
		const task = this._tasks.find(t => t.id === taskId);
		const stepId = `step-${this._seq++}`;
		if (task) {
			task.steps.push({
				id: stepId,
				kind,
				label,
				detail: options?.detail,
				filePath: options?.filePath,
				status: 'running',
				startedAt: Date.now(),
			});
			this._onDidChangeActivity.fire();
		}
		return stepId;
	}

	completeStep(taskId: string, stepId: string, detail?: string): void {
		const step = this._tasks.find(t => t.id === taskId)?.steps.find(s => s.id === stepId);
		if (step) {
			step.status = 'completed';
			step.completedAt = Date.now();
			if (detail !== undefined) {
				step.detail = detail;
			}
			this._onDidChangeActivity.fire();
		}
	}

	failStep(taskId: string, stepId: string, detail?: string): void {
		const step = this._tasks.find(t => t.id === taskId)?.steps.find(s => s.id === stepId);
		if (step) {
			step.status = 'failed';
			step.completedAt = Date.now();
			if (detail !== undefined) {
				step.detail = detail;
			}
			this._onDidChangeActivity.fire();
		}
	}

	recordSkillUsage(taskId: string, skillName: string, status: HermesSkillUsageStatus, detail?: string): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (!task || !skillName) {
			return;
		}
		const now = Date.now();
		const existing = task.skillUsages.find(u => u.skillName === skillName);
		if (existing) {
			existing.status = status;
			if (detail !== undefined) {
				existing.detail = detail;
			}
			existing.updatedAt = now;
		} else {
			task.skillUsages.push({
				id: `skill-use-${this._seq++}`,
				skillName,
				status,
				detail,
				startedAt: now,
				updatedAt: now,
			});
		}
		this._onDidChangeActivity.fire();
	}

	recordSkillCreation(
		taskId: string,
		skillName: string,
		status: HermesSkillCreationStatus,
		options?: { description?: string; category?: string; path?: string; error?: string }
	): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (!task || !skillName) {
			return;
		}
		const now = Date.now();
		const existing = task.skillCreations.find(c => c.skillName === skillName);
		if (existing) {
			existing.status = status;
			if (options?.description !== undefined) { existing.description = options.description; }
			if (options?.category !== undefined) { existing.category = options.category; }
			if (options?.path !== undefined) { existing.path = options.path; }
			if (options?.error !== undefined) { existing.error = options.error; }
			existing.updatedAt = now;
		} else {
			task.skillCreations.push({
				id: `skill-create-${this._seq++}`,
				skillName,
				description: options?.description,
				category: options?.category,
				status,
				path: options?.path,
				error: options?.error,
				startedAt: now,
				updatedAt: now,
			});
		}
		this._onDidChangeActivity.fire();
	}

	completeTask(taskId: string, status: Exclude<HermesActivityStatus, 'running'>, summary?: string): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (task && task.status === 'running') {
			task.status = status;
			const hasPendingForTask = this._pendingChanges.some(c => c.taskId === taskId && c.status === 'pending');
			task.phase = status === 'completed'
				? (hasPendingForTask ? 'Waiting for approval' : 'Completed')
				: status === 'cancelled' ? 'Cancelled' : 'Failed';
			task.completedAt = Date.now();
			if (summary !== undefined) {
				task.summary = summary;
			}
			for (const step of task.steps) {
				if (step.status === 'running') {
					step.status = status === 'completed' ? 'completed' : status;
					step.completedAt = Date.now();
				}
			}
			this._cancelCallbacks.delete(taskId);
			this._onDidChangeActivity.fire();
		}
	}

	cancelTask(taskId: string): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (!task || task.status !== 'running') {
			return;
		}
		// Removed before it runs, so that the callback runs at most once
		const cb = this._cancelCallbacks.get(taskId);
		this._cancelCallbacks.delete(taskId);
		try {
			cb?.();
		} finally {
			this.completeTask(taskId, 'cancelled', 'Stopped by user');
		}
	}

	private normalizePath(filePath: string): string {
		return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
	}

	/**
	 * The path a pending file change currently occupies in the workspace.
	 */
	private currentPathOf(change: IHermesPendingChange): string {
		return change.operation === 'rename' && change.renameTo ? change.renameTo : change.filePath;
	}

	private findPendingFileChange(normalizedPath: string): IHermesPendingChange | undefined {
		return this._pendingChanges.find(c =>
			c.status === 'pending'
			&& c.operation !== 'command'
			&& !this._busyChangeIds.has(c.id)
			&& this.currentPathOf(c) === normalizedPath
		);
	}

	private matchesSession(change: IHermesPendingChange, sessionResource: string | undefined): boolean {
		// Changes without a chat session (such as ones restored from an older version) belong to every session
		return !sessionResource || !change.sessionResource || change.sessionResource === sessionResource;
	}

	getPendingFileChanges(taskId?: string, sessionResource?: string): readonly IHermesPendingChange[] {
		return this._pendingChanges.filter(c =>
			c.status === 'pending'
			&& c.operation !== 'command'
			&& (!taskId || c.taskId === taskId)
			&& this.matchesSession(c, sessionResource)
		);
	}

	recordAppliedChange(
		taskId: string,
		filePath: string,
		operation: HermesFileChangeOp,
		contentBefore: string,
		contentAfter: string,
		handlers: IHermesChangeHandlers,
		options?: { renameTo?: string }
	): IHermesPendingChange | undefined {
		const path = this.normalizePath(filePath);
		const renameTo = options?.renameTo ? this.normalizePath(options.renameTo) : undefined;
		if (operation === 'rename' && (!renameTo || renameTo === path)) {
			return undefined;
		}

		const existing = this.findPendingFileChange(path);
		if (existing?.appliedToDisk) {
			return this.mergeAppliedChange(existing, taskId, operation, contentAfter, handlers, renameTo);
		}
		if (existing) {
			// A change that was only staged by an earlier version is superseded by what is now on disk
			this.removeChange(existing);
		}

		if (operation === 'edit' && contentBefore === contentAfter) {
			return undefined;
		}
		if (operation !== 'rename' && this.isRevertOfRejectedChange(path, contentBefore, contentAfter)) {
			// Reported by a workspace scan after Reject reverted the file; it is not a new change
			return undefined;
		}

		const parentTask = this._tasks.find(t => t.id === taskId);
		const { diffLines, addedCount, removedCount } = computeLineDiff(contentBefore, contentAfter);
		const change: IHermesPendingChange = {
			id: `change-${this._idPrefix}-${this._seq++}`,
			taskId,
			sessionResource: parentTask?.sessionResource,
			filePath: path,
			operation,
			renameTo: operation === 'rename' ? renameTo : undefined,
			originalContent: contentBefore,
			proposedContent: contentAfter,
			diffLines,
			addedCount,
			removedCount,
			status: 'pending',
			createdAt: Date.now(),
			appliedToDisk: true,
		};
		this.insertChange(change, handlers);
		this._onDidChangeActivity.fire();
		return change;
	}

	private mergeAppliedChange(
		change: IHermesPendingChange,
		taskId: string,
		operation: HermesFileChangeOp,
		contentAfter: string,
		handlers: IHermesChangeHandlers,
		renameTo: string | undefined
	): IHermesPendingChange | undefined {
		if (operation === 'rename' && renameTo) {
			if (change.operation === 'create') {
				change.filePath = renameTo; // a new file that moved is still a new file
			} else if (change.operation !== 'delete') {
				change.operation = renameTo === change.filePath ? 'edit' : 'rename';
				change.renameTo = change.operation === 'rename' ? renameTo : undefined;
			}
			change.proposedContent = contentAfter;
		} else if (operation === 'delete') {
			if (change.operation === 'create') {
				// Created and deleted again: nothing is left to review
				this.removeChange(change);
				this._onDidChangeActivity.fire();
				return undefined;
			}
			change.operation = 'delete';
			change.renameTo = undefined;
			change.proposedContent = '';
		} else {
			if (change.operation === 'delete') {
				change.operation = 'edit'; // the deleted file was written again
			}
			change.proposedContent = contentAfter;
		}

		if (change.operation === 'edit' && change.proposedContent === change.originalContent) {
			// The file is back to its original content
			this.removeChange(change);
			this._onDidChangeActivity.fire();
			return undefined;
		}

		change.taskId = taskId;
		change.error = undefined;
		const diff = computeLineDiff(change.originalContent, change.proposedContent);
		change.diffLines = diff.diffLines;
		change.addedCount = diff.addedCount;
		change.removedCount = diff.removedCount;
		this._changeHandlers.set(change.id, handlers);
		this._onDidChangeActivity.fire();
		return change;
	}

	/**
	 * Whether a reported change exactly undoes the latest change of the file, which the user rejected.
	 */
	private isRevertOfRejectedChange(path: string, contentBefore: string, contentAfter: string): boolean {
		const latest = this._pendingChanges.find(c => c.operation !== 'command' && this.currentPathOf(c) === path);
		return !!latest
			&& latest.status === 'rejected'
			&& latest.appliedToDisk
			&& latest.operation !== 'rename'
			&& latest.proposedContent === contentBefore
			&& latest.originalContent === contentAfter;
	}

	private insertChange(change: IHermesPendingChange, handlers: IHermesChangeHandlers): void {
		this._pendingChanges.unshift(change);
		this._changeHandlers.set(change.id, handlers);
		// Only resolved changes are evicted: pending ones stay until the user accepts or rejects them
		let resolvedCount = 0;
		for (let i = 0; i < this._pendingChanges.length; i++) {
			const candidate = this._pendingChanges[i];
			if (candidate.status !== 'pending' && ++resolvedCount > MAX_RESOLVED_CHANGES) {
				this._changeHandlers.delete(candidate.id);
				this._pendingChanges.splice(i, 1);
				i--;
			}
		}
	}

	private removeChange(change: IHermesPendingChange): void {
		const index = this._pendingChanges.indexOf(change);
		if (index >= 0) {
			this._pendingChanges.splice(index, 1);
		}
		this._changeHandlers.delete(change.id);
	}

	restorePendingChange(entry: HermesRestorableChange, handlers: IHermesChangeHandlers): IHermesPendingChange {
		const existing = this._pendingChanges.find(c => c.id === entry.id);
		if (existing) {
			this._changeHandlers.set(existing.id, handlers);
			return existing;
		}
		const { diffLines, addedCount, removedCount } = computeLineDiff(entry.originalContent, entry.proposedContent);
		const change: IHermesPendingChange = {
			id: entry.id,
			taskId: entry.taskId,
			sessionResource: entry.sessionResource,
			filePath: entry.filePath,
			operation: entry.operation,
			renameTo: entry.renameTo,
			originalContent: entry.originalContent,
			proposedContent: entry.proposedContent,
			diffLines,
			addedCount,
			removedCount,
			status: 'pending',
			createdAt: entry.createdAt,
			appliedToDisk: entry.appliedToDisk,
		};
		this._pendingChanges.push(change);
		this._changeHandlers.set(change.id, handlers);
		this._onDidChangeActivity.fire();
		return change;
	}

	addPendingChange(
		taskId: string,
		filePath: string,
		operation: HermesPendingChangeOp,
		originalContent: string,
		proposedContent: string,
		applyFn: () => Promise<string | void>,
		rejectFn?: () => Promise<void> | void
	): IHermesPendingChange {
		const parentTask = this._tasks.find(t => t.id === taskId);
		const { diffLines, addedCount, removedCount } = computeLineDiff(originalContent, proposedContent);
		const change: IHermesPendingChange = {
			id: `change-${this._idPrefix}-${this._seq++}`,
			taskId,
			sessionResource: parentTask?.sessionResource,
			filePath,
			operation,
			originalContent,
			proposedContent,
			diffLines,
			addedCount,
			removedCount,
			status: 'pending',
			createdAt: Date.now(),
			appliedToDisk: false,
		};
		this.insertChange(change, {
			accept: () => applyFn(),
			reject: rejectFn ? async () => { await rejectFn(); } : undefined,
		});
		this._onDidChangeActivity.fire();
		return change;
	}

	approveChange(changeId: string): Promise<void> {
		return this.resolveChange(changeId, 'approved');
	}

	rejectChange(changeId: string): Promise<void> {
		return this.resolveChange(changeId, 'rejected');
	}

	private async resolveChange(changeId: string, status: 'approved' | 'rejected'): Promise<void> {
		const change = this._pendingChanges.find(c => c.id === changeId);
		if (!change || change.status !== 'pending' || this._busyChangeIds.has(changeId)) {
			return;
		}
		this._busyChangeIds.add(changeId);
		try {
			const handlers = this._changeHandlers.get(changeId);
			if (status === 'approved') {
				const output = await handlers?.accept?.(change);
				if (typeof output === 'string' && output) {
					change.resultOutput = output;
				}
			} else {
				await handlers?.reject?.(change);
			}
			change.status = status;
			change.resolvedAt = Date.now();
			change.error = undefined;
			this._changeHandlers.delete(changeId);
			this.syncTaskCompletionPhase(change.taskId);
		} catch (err) {
			change.error = err instanceof Error ? err.message : String(err);
		} finally {
			this._busyChangeIds.delete(changeId);
		}
		this._onDidChangeActivity.fire();
	}

	private syncTaskCompletionPhase(taskId: string): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (task && task.status === 'completed') {
			const stillPending = this._pendingChanges.some(c => c.taskId === taskId && c.status === 'pending');
			task.phase = stillPending ? 'Waiting for approval' : 'Completed';
		}
	}

	async approveAllPending(sessionResource?: string): Promise<void> {
		for (const id of this.getPendingIds(sessionResource)) {
			await this.approveChange(id);
		}
	}

	async rejectAllPending(sessionResource?: string): Promise<void> {
		// Newest first, so that later edits are undone before the earlier ones they build on
		for (const id of this.getPendingIds(sessionResource)) {
			await this.rejectChange(id);
		}
	}

	private getPendingIds(sessionResource: string | undefined): string[] {
		return this._pendingChanges
			.filter(c => c.status === 'pending' && this.matchesSession(c, sessionResource))
			.map(c => c.id);
	}

	clearHistory(): void {
		for (let i = this._tasks.length - 1; i >= 0; i--) {
			if (this._tasks[i].status !== 'running') {
				this._cancelCallbacks.delete(this._tasks[i].id);
				this._tasks.splice(i, 1);
			}
		}
		for (let i = this._pendingChanges.length - 1; i >= 0; i--) {
			if (this._pendingChanges[i].status !== 'pending') {
				this._changeHandlers.delete(this._pendingChanges[i].id);
				this._pendingChanges.splice(i, 1);
			}
		}
		this._onDidChangeActivity.fire();
	}
}

registerSingleton(IHermesActivityService, HermesActivityService, InstantiationType.Delayed);
