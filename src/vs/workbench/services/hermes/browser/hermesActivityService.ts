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

export interface IHermesActivityTask {
	readonly id: string;
	readonly title: string;
	readonly modelId: string;
	status: HermesActivityStatus;
	readonly startedAt: number;
	completedAt?: number;
	summary?: string;
	readonly steps: IHermesActivityStep[];
}

export interface IHermesActivityService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeActivity: Event<void>;

	getTasks(): readonly IHermesActivityTask[];
	getActiveTask(): IHermesActivityTask | undefined;

	startTask(title: string, modelId: string, onCancel?: () => void): string;
	addStep(taskId: string, kind: HermesActivityStepKind, label: string, options?: { detail?: string; filePath?: string }): string;
	completeStep(taskId: string, stepId: string, detail?: string): void;
	failStep(taskId: string, stepId: string, detail?: string): void;
	completeTask(taskId: string, status: Exclude<HermesActivityStatus, 'running'>, summary?: string): void;
	cancelActiveTask(): void;
	clearHistory(): void;
}

export class HermesActivityService extends Disposable implements IHermesActivityService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangeActivity = this._register(new Emitter<void>());
	readonly onDidChangeActivity: Event<void> = this._onDidChangeActivity.event;

	private readonly _tasks: IHermesActivityTask[] = [];
	private readonly _cancelCallbacks = new Map<string, () => void>();
	private _seq = 1;

	getTasks(): readonly IHermesActivityTask[] {
		return this._tasks;
	}

	getActiveTask(): IHermesActivityTask | undefined {
		return this._tasks.find(t => t.status === 'running');
	}

	startTask(title: string, modelId: string, onCancel?: () => void): string {
		const id = `task-${this._seq++}`;
		const task: IHermesActivityTask = {
			id,
			title: title.trim().slice(0, 120) || 'Coding Task',
			modelId,
			status: 'running',
			startedAt: Date.now(),
			steps: [],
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

	completeTask(taskId: string, status: Exclude<HermesActivityStatus, 'running'>, summary?: string): void {
		const task = this._tasks.find(t => t.id === taskId);
		if (task && task.status === 'running') {
			task.status = status;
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

	clearHistory(): void {
		for (let i = this._tasks.length - 1; i >= 0; i--) {
			if (this._tasks[i].status !== 'running') {
				this._cancelCallbacks.delete(this._tasks[i].id);
				this._tasks.splice(i, 1);
			}
		}
		this._onDidChangeActivity.fire();
	}
}

registerSingleton(IHermesActivityService, HermesActivityService, InstantiationType.Delayed);

