/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';

export const IHermesActivityService = createDecorator<IHermesActivityService>('hermesActivityService');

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
}

export interface IHermesStagedOverlayEntry {
	readonly id: string;
	readonly filePath: string;
	readonly operation: 'create' | 'edit' | 'delete' | 'rename';
	readonly originalContent: string;
	readonly proposedContent: string;
	readonly renameTo?: string;
}

export interface IHermesActivityService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeActivity: Event<void>;

	getTasks(sessionResource?: string): readonly IHermesActivityTask[];
	getActiveTask(): IHermesActivityTask | undefined;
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
	cancelActiveTask(): void;
	clearHistory(): void;

	stageFileChange(
		taskId: string,
		filePath: string,
		operation: 'create' | 'edit' | 'delete' | 'rename',
		originalContent: string,
		proposedContent: string,
		applyFn: () => Promise<string | void>,
		options?: { renameTo?: string; rejectFn?: () => Promise<void> | void }
	): IHermesPendingChange;
	getStagedFile(filePath: string): IHermesPendingChange | undefined;
	getPendingFileChanges(taskId?: string, sessionResource?: string): readonly IHermesPendingChange[];
	getStagedOverlaySnapshot(): readonly IHermesStagedOverlayEntry[];
	restorePendingChange(
		entry: Pick<IHermesPendingChange, 'id' | 'taskId' | 'filePath' | 'operation' | 'renameTo' | 'originalContent' | 'proposedContent' | 'createdAt'>,
		applyFn: () => Promise<string | void>
	): IHermesPendingChange;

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
	rejectChange(changeId: string): void;
	approveAllPending(sessionResource?: string): Promise<void>;
	rejectAllPending(sessionResource?: string): void;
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
	private readonly _applyCallbacks = new Map<string, () => Promise<string | void>>();
	private readonly _rejectCallbacks = new Map<string, () => Promise<void> | void>();
	private readonly _approvingIds = new Set<string>();
	private readonly _cancelCallbacks = new Map<string, () => void>();
	private _seq = 1;

	getTasks(sessionResource?: string): readonly IHermesActivityTask[] {
		return sessionResource ? this._tasks.filter(t => t.sessionResource === sessionResource) : this._tasks;
	}

	getActiveTask(): IHermesActivityTask | undefined {
		return this._tasks.find(t => t.status === 'running');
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
		const id = `task-${this._seq++}`;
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

	cancelActiveTask(): void {
		const active = this.getActiveTask();
		if (!active) {
			return;
		}
		const cb = this._cancelCallbacks.get(active.id);
		cb?.();
		this.completeTask(active.id, 'cancelled', 'Stopped by user');
	}

	private normalizeStagedPath(filePath: string): string {
		return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
	}

	getStagedFile(filePath: string): IHermesPendingChange | undefined {
		const norm = this.normalizeStagedPath(filePath);
		return this._pendingChanges.find(c =>
			c.status === 'pending'
			&& c.operation !== 'command'
			&& (this.normalizeStagedPath(c.filePath) === norm || (c.renameTo && this.normalizeStagedPath(c.renameTo) === norm))
		);
	}

	getPendingFileChanges(taskId?: string, sessionResource?: string): readonly IHermesPendingChange[] {
		return this._pendingChanges.filter(c =>
			c.status === 'pending'
			&& c.operation !== 'command'
			&& (!taskId || c.taskId === taskId)
			&& (!sessionResource || c.sessionResource === sessionResource)
		);
	}

	getStagedOverlaySnapshot(): readonly IHermesStagedOverlayEntry[] {
		return this._pendingChanges
			.filter((c): c is IHermesPendingChange & { operation: 'create' | 'edit' | 'delete' | 'rename' } =>
				c.status === 'pending' && c.operation !== 'command'
			)
			.map(c => ({
				id: c.id,
				filePath: c.filePath,
				operation: c.operation,
				originalContent: c.originalContent,
				proposedContent: c.proposedContent,
				renameTo: c.renameTo,
			}));
	}

	stageFileChange(
		taskId: string,
		filePath: string,
		operation: 'create' | 'edit' | 'delete' | 'rename',
		originalContent: string,
		proposedContent: string,
		applyFn: () => Promise<string | void>,
		options?: { renameTo?: string; rejectFn?: () => Promise<void> | void }
	): IHermesPendingChange {
		const norm = this.normalizeStagedPath(filePath);
		const existing = this._pendingChanges.find(c =>
			c.status === 'pending'
			&& c.operation !== 'command'
			&& (this.normalizeStagedPath(c.filePath) === norm || (c.renameTo && this.normalizeStagedPath(c.renameTo) === norm))
		);

		if (existing) {
			// Accumulate multiple modifications onto the same staged entry against its original baseline
			if (existing.operation === 'create' && operation === 'delete') {
				// Creating then deleting a new file in the same staging session cancels out
				this._pendingChanges.splice(this._pendingChanges.indexOf(existing), 1);
				this._applyCallbacks.delete(existing.id);
				this._rejectCallbacks.delete(existing.id);
				this._onDidChangeActivity.fire();
				return existing;
			}
			if (existing.operation !== 'create') {
				existing.operation = operation;
			}
			existing.taskId = taskId;
			if (options?.renameTo) {
				existing.renameTo = options.renameTo;
			}
			existing.proposedContent = proposedContent;
			const diff = computeLineDiff(existing.originalContent, proposedContent);
			existing.diffLines = diff.diffLines;
			existing.addedCount = diff.addedCount;
			existing.removedCount = diff.removedCount;
			this._applyCallbacks.set(existing.id, applyFn);
			if (options?.rejectFn) {
				this._rejectCallbacks.set(existing.id, options.rejectFn);
			}
			this._onDidChangeActivity.fire();
			return existing;
		}

		const id = `change-${this._seq++}`;
		const parentTask = this._tasks.find(t => t.id === taskId);
		const { diffLines, addedCount, removedCount } = computeLineDiff(originalContent, proposedContent);
		const change: IHermesPendingChange = {
			id,
			taskId,
			sessionResource: parentTask?.sessionResource,
			filePath: norm,
			operation,
			renameTo: options?.renameTo ? this.normalizeStagedPath(options.renameTo) : undefined,
			originalContent,
			proposedContent,
			diffLines,
			addedCount,
			removedCount,
			status: 'pending',
			createdAt: Date.now(),
		};
		this._pendingChanges.unshift(change);
		if (this._pendingChanges.length > 50) {
			const removed = this._pendingChanges.pop();
			if (removed) {
				this._applyCallbacks.delete(removed.id);
				this._rejectCallbacks.delete(removed.id);
			}
		}
		this._applyCallbacks.set(id, applyFn);
		if (options?.rejectFn) {
			this._rejectCallbacks.set(id, options.rejectFn);
		}
		this._onDidChangeActivity.fire();
		return change;
	}

	restorePendingChange(
		entry: Pick<IHermesPendingChange, 'id' | 'taskId' | 'filePath' | 'operation' | 'renameTo' | 'originalContent' | 'proposedContent' | 'createdAt'>,
		applyFn: () => Promise<string | void>
	): IHermesPendingChange {
		const existing = this._pendingChanges.find(c => c.id === entry.id);
		if (existing) {
			this._applyCallbacks.set(existing.id, applyFn);
			return existing;
		}
		const { diffLines, addedCount, removedCount } = computeLineDiff(entry.originalContent, entry.proposedContent);
		const change: IHermesPendingChange = {
			id: entry.id,
			taskId: entry.taskId,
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
		};
		this._pendingChanges.push(change);
		this._applyCallbacks.set(change.id, applyFn);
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
		const id = `change-${this._seq++}`;
		const parentTask = this._tasks.find(t => t.id === taskId);
		const { diffLines, addedCount, removedCount } = computeLineDiff(originalContent, proposedContent);
		const change: IHermesPendingChange = {
			id,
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
		};
		this._pendingChanges.unshift(change);
		if (this._pendingChanges.length > 50) {
			const removed = this._pendingChanges.pop();
			if (removed) {
				this._applyCallbacks.delete(removed.id);
				this._rejectCallbacks.delete(removed.id);
			}
		}
		this._applyCallbacks.set(id, applyFn);
		if (rejectFn) {
			this._rejectCallbacks.set(id, rejectFn);
		}
		this._onDidChangeActivity.fire();
		return change;
	}

	async approveChange(changeId: string): Promise<void> {
		if (this._approvingIds.has(changeId)) {
			return;
		}
		const change = this._pendingChanges.find(c => c.id === changeId);
		const applyFn = this._applyCallbacks.get(changeId);
		if (!change || change.status !== 'pending' || !applyFn) {
			return;
		}
		this._approvingIds.add(changeId);
		try {
			const resultOut = await applyFn();
			change.status = 'approved';
			change.resolvedAt = Date.now();
			change.error = undefined;
			if (typeof resultOut === 'string' && resultOut) {
				change.resultOutput = resultOut;
			}
			this._applyCallbacks.delete(changeId);
			this._rejectCallbacks.delete(changeId);
			this.syncTaskCompletionPhase(change.taskId);
		} catch (err) {
			change.error = err instanceof Error ? err.message : String(err);
		} finally {
			this._approvingIds.delete(changeId);
		}
		this._onDidChangeActivity.fire();
	}

	rejectChange(changeId: string): void {
		if (this._approvingIds.has(changeId)) {
			return;
		}
		const change = this._pendingChanges.find(c => c.id === changeId);
		if (!change || change.status !== 'pending') {
			return;
		}
		change.status = 'rejected';
		change.resolvedAt = Date.now();
		this._applyCallbacks.delete(changeId);
		const rejectFn = this._rejectCallbacks.get(changeId);
		this._rejectCallbacks.delete(changeId);
		if (rejectFn) {
			Promise.resolve(rejectFn()).catch(() => undefined);
		}
		this.syncTaskCompletionPhase(change.taskId);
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
		const pending = this._pendingChanges
			.filter(c => c.status === 'pending' && (!sessionResource || c.sessionResource === sessionResource))
			.map(c => c.id);
		for (const id of pending) {
			await this.approveChange(id);
		}
	}

	rejectAllPending(sessionResource?: string): void {
		const pending = this._pendingChanges
			.filter(c => c.status === 'pending' && (!sessionResource || c.sessionResource === sessionResource))
			.map(c => c.id);
		for (const id of pending) {
			this.rejectChange(id);
		}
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
				this._applyCallbacks.delete(this._pendingChanges[i].id);
				this._pendingChanges.splice(i, 1);
			}
		}
		this._onDidChangeActivity.fire();
	}
}

registerSingleton(IHermesActivityService, HermesActivityService, InstantiationType.Delayed);
