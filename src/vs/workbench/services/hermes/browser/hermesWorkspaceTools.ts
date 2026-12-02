/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { dirname, joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IHermesBridgeService } from '../../../../platform/hermes/common/hermesBridge.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IHermesActivityService, IHermesPendingChange } from './hermesActivityService.js';
import { extractCommandRule, ISerializedStagedChange } from './hermesWorkflowService.js';

export interface IOpenAIToolDefinition {
	readonly type: 'function';
	readonly function: {
		readonly name: string;
		readonly description: string;
		readonly parameters: Record<string, unknown>;
	};
}

export const HERMES_WORKSPACE_TOOLS: readonly IOpenAIToolDefinition[] = [
	{
		type: 'function',
		function: {
			name: 'list_dir',
			description: 'List files and folders inside the currently opened workspace directory.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative path inside the workspace (use "." or "" for the workspace root).' },
				},
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'read_file',
			description: 'Read the contents of a file in the opened workspace.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path to the file.' },
					startLine: { type: 'number', description: 'Optional 1-based start line.' },
					endLine: { type: 'number', description: 'Optional 1-based end line.' },
				},
				required: ['path'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'create_file',
			description: 'Create a new file or overwrite an existing file in the opened workspace. Parent folders are created automatically.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path of the file to create or overwrite.' },
					content: { type: 'string', description: 'Full text content to write to the file.' },
				},
				required: ['path', 'content'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'edit_file',
			description: 'Edit an existing file by replacing an exact target string with replacement text.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path to the file.' },
					target: { type: 'string', description: 'Exact existing text to replace.' },
					replacement: { type: 'string', description: 'Replacement text.' },
				},
				required: ['path', 'target', 'replacement'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'delete_file',
			description: 'Delete a file or directory inside the opened workspace.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path to delete.' },
				},
				required: ['path'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'search_files',
			description: 'Search for a text query across files in the opened workspace.',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'Text or substring to search for.' },
					path: { type: 'string', description: 'Optional relative subfolder to search within.' },
				},
				required: ['query'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'run_command',
			description: 'Execute a shell command inside the opened workspace root directory.',
			parameters: {
				type: 'object',
				properties: {
					command: { type: 'string', description: 'Shell command to execute.' },
				},
				required: ['command'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'rename_file',
			description: 'Rename or move a file or directory inside the opened workspace.',
			parameters: {
				type: 'object',
				properties: {
					oldPath: { type: 'string', description: 'Current relative or absolute path.' },
					newPath: { type: 'string', description: 'Destination relative or absolute path.' },
				},
				required: ['oldPath', 'newPath'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'patch_file',
			description: 'Apply multiple targeted target->replacement edits to a single file inside the opened workspace.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path to the file.' },
					edits: {
						type: 'array',
						items: {
							type: 'object',
							properties: {
								target: { type: 'string' },
								replacement: { type: 'string' },
							},
							required: ['target', 'replacement'],
						},
					},
				},
				required: ['path', 'edits'],
			},
		},
	},
];

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.build', '.next', '__pycache__']);

function getWorkspaceRoot(workspaceService: IWorkspaceContextService): URI | undefined {
	const folders = workspaceService.getWorkspace().folders;
	return folders.length > 0 ? folders[0].uri : undefined;
}

function resolveWorkspaceUri(rawPath: string | undefined, root: URI): URI {
	const cleaned = (rawPath ?? '.').trim();
	if (!cleaned || cleaned === '.' || cleaned === './' || cleaned === '/') {
		return root;
	}
	// Handle absolute paths if they are inside the workspace root
	if (/^([a-zA-Z]:[\\/]|\/)/.test(cleaned)) {
		const absUri = URI.file(cleaned);
		const rel = relativePath(root, absUri);
		if (rel !== undefined && !rel.startsWith('..')) {
			return absUri;
		}
		throw new Error(`Access denied: "${cleaned}" is outside the opened workspace (${root.fsPath}).`);
	}
	const normalized = cleaned.replace(/\\/g, '/').replace(/^\/+/, '');
	const target = joinPath(root, ...normalized.split('/').filter(Boolean));
	const rel = relativePath(root, target);
	if (rel === undefined || rel.startsWith('..')) {
		throw new Error(`Access denied: "${cleaned}" escapes the opened workspace.`);
	}
	return target;
}

async function resolveSafeWorkspaceUri(
	rawPath: string,
	root: URI,
	bridgeService: IHermesBridgeService | undefined,
): Promise<URI> {
	const lexical = resolveWorkspaceUri(rawPath, root);
	if (bridgeService) {
		const safe = await bridgeService.resolveSafeWorkspacePath(root.fsPath, rawPath || '.');
		return URI.file(safe.resolvedPath);
	}
	return lexical;
}

export async function buildWorkspaceSystemPrompt(
	workspaceService: IWorkspaceContextService,
	fileService: IFileService,
): Promise<string> {
	const root = getWorkspaceRoot(workspaceService);
	if (!root) {
		return [
			'You are Hermes, the AI coding assistant built into Hermes-IDE.',
			'No workspace folder is currently opened. If the user asks to create or edit project files, ask them to open a folder first (File > Open Folder).',
		].join('\n');
	}

	let topLevel = '';
	try {
		const stat = await fileService.resolve(root);
		const entries = (stat.children ?? [])
			.slice(0, 40)
			.map(c => `${c.isDirectory ? '[DIR]' : '[FILE]'} ${c.name}`);
		topLevel = entries.length > 0 ? entries.join('\n') : '(empty folder)';
	} catch {
		topLevel = '(unable to list)';
	}

	return [
		'You are Hermes, the AI coding agent built into Hermes-IDE.',
		`Currently opened workspace folder: ${root.fsPath}`,
		'Top-level workspace contents:',
		topLevel,
		'',
		'IMPORTANT INSTRUCTIONS:',
		'- You HAVE direct access to the user\'s local workspace filesystem and terminal via tools: list_dir, read_file, create_file, edit_file, patch_file, delete_file, rename_file, search_files, run_command.',
		'- Whenever the user asks to create, read, edit, update, delete files/folders, or run commands, ALWAYS execute the appropriate tool directly.',
		'- File modifications (create_file, edit_file, delete_file) are staged as proposed diffs for user Approve/Reject review before being written to disk.',
		'- NEVER say you cannot access the local filesystem, and NEVER ask the user to manually run commands for file creation or editing.',
		'- If your model runtime does not support native function calling, emit a tool tag on its own line: <hermes_tool name="create_file">{"path":"...","content":"..."}</hermes_tool>',
	].join('\n');
}

export interface IHermesToolApprovalRequest {
	readonly category: 'command' | 'delete' | 'external';
	readonly title: string;
	readonly commandOrOperation: string;
	readonly reason: string;
	readonly cwd: string;
	readonly ruleKey: string;
}

export interface IHermesToolExecutionContext {
	readonly activityService: IHermesActivityService;
	readonly taskId: string;
	readonly executionMode?: 'review' | 'autoApply' | 'readOnly';
	readonly requestApproval?: (req: IHermesToolApprovalRequest) => Promise<{ approved: boolean; feedback?: string }>;
}

export interface IWorkspaceToolResult {
	readonly output: string;
	readonly isError?: boolean;
	readonly pendingChange?: IHermesPendingChange;
}

export function buildApplyFnForStagedChange(
	entry: Pick<ISerializedStagedChange, 'filePath' | 'operation' | 'renameTo' | 'originalContent' | 'proposedContent'>,
	root: URI,
	fileService: IFileService,
	bridgeService: IHermesBridgeService | undefined,
): () => Promise<string | void> {
	return async () => {
		const revalidated = await resolveSafeWorkspaceUri(entry.filePath, root, bridgeService);
		const stillExists = await fileService.exists(revalidated);

		if (entry.operation === 'create') {
			if (stillExists) {
				throw new Error(`Conflict: "${entry.filePath}" was created externally while awaiting approval. Original file preserved.`);
			}
			const parent = dirname(revalidated);
			if (!(await fileService.exists(parent))) {
				await fileService.createFolder(parent);
			}
			await fileService.writeFile(revalidated, VSBuffer.fromString(entry.proposedContent));
			return;
		}

		if (entry.operation === 'delete') {
			if (!stillExists) {
				throw new Error(`Conflict: "${entry.filePath}" no longer exists on disk.`);
			}
			const stat = await fileService.stat(revalidated);
			if (!stat.isDirectory) {
				const currentContent = (await fileService.readFile(revalidated)).value.toString();
				if (currentContent !== entry.originalContent) {
					throw new Error(`Conflict: "${entry.filePath}" was modified externally while awaiting approval. Original file preserved.`);
				}
			}
			await fileService.del(revalidated, { recursive: true });
			return;
		}

		if (entry.operation === 'rename' && entry.renameTo) {
			if (!stillExists) {
				throw new Error(`Conflict: "${entry.filePath}" no longer exists on disk.`);
			}
			const dest = await resolveSafeWorkspaceUri(entry.renameTo, root, bridgeService);
			if (await fileService.exists(dest)) {
				throw new Error(`Conflict: "${entry.renameTo}" already exists on disk.`);
			}
			const parent = dirname(dest);
			if (!(await fileService.exists(parent))) {
				await fileService.createFolder(parent);
			}
			await fileService.move(revalidated, dest, false);
			return;
		}

		// edit
		if (!stillExists) {
			throw new Error(`Conflict: "${entry.filePath}" was deleted externally while awaiting approval.`);
		}
		const currentContent = (await fileService.readFile(revalidated)).value.toString();
		if (currentContent !== entry.originalContent) {
			throw new Error(`Conflict: "${entry.filePath}" was modified externally while awaiting approval. Original file preserved.`);
		}
		await fileService.writeFile(revalidated, VSBuffer.fromString(entry.proposedContent));
	};
}

export async function executeWorkspaceTool(
	name: string,
	args: Record<string, unknown>,
	workspaceService: IWorkspaceContextService,
	fileService: IFileService,
	bridgeService: IHermesBridgeService | undefined,
	reviewContext?: IHermesToolExecutionContext,
): Promise<IWorkspaceToolResult> {
	const root = getWorkspaceRoot(workspaceService);
	if (!root) {
		return { output: 'No workspace folder is currently opened in Hermes-IDE. Please open a folder first.', isError: true };
	}

	const executionMode = reviewContext?.executionMode ?? 'review';
	const isWriteTool = name === 'create_file' || name === 'edit_file' || name === 'patch_file' || name === 'delete_file' || name === 'rename_file';
	if (executionMode === 'readOnly' && isWriteTool) {
		return { output: `Read-Only Mode is active: "${name}" is blocked from modifying workspace files.`, isError: true };
	}
	const effectiveReviewContext = executionMode === 'autoApply' ? undefined : reviewContext;

	try {
		switch (name) {
			case 'list_dir': {
				const target = await resolveSafeWorkspaceUri(typeof args.path === 'string' ? args.path : '.', root, bridgeService);
				const stat = await fileService.resolve(target);
				if (!stat.isDirectory) {
					return { output: `${target.fsPath} is a file, not a directory.`, isError: true };
				}
				const items = (stat.children ?? [])
					.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
					.slice(0, 200)
					.map(c => `${c.isDirectory ? '[DIR]' : '[FILE]'} ${c.name}`);
				return { output: items.length > 0 ? items.join('\n') : '(empty directory)' };
			}

			case 'read_file': {
				const rawPath = String(args.path ?? '');
				const target = await resolveSafeWorkspaceUri(rawPath, root, bridgeService);
				const relPath = relativePath(root, target) ?? target.fsPath;
				const staged = reviewContext?.activityService.getStagedFile(relPath);
				if (staged?.operation === 'delete') {
					return { output: `File "${relPath}" is currently staged for deletion.`, isError: true };
				}
				const rawText = staged
					? staged.proposedContent
					: (await fileService.readFile(target)).value.toString();
				const lines = rawText.split(/\r?\n/);
				const start = typeof args.startLine === 'number' && args.startLine > 0 ? Math.floor(args.startLine) : 1;
				const end = typeof args.endLine === 'number' && args.endLine >= start ? Math.floor(args.endLine) : Math.min(lines.length, start + 399);
				const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`);
				return { output: slice.join('\n') };
			}

			case 'create_file': {
				const rawPath = String(args.path ?? '');
				const content = String(args.content ?? '');
				const target = await resolveSafeWorkspaceUri(rawPath, root, bridgeService);
				const relPath = relativePath(root, target) ?? target.fsPath;

				if (effectiveReviewContext) {
					const existingStaged = reviewContext.activityService.getStagedFile(relPath);
					const existsNow = await fileService.exists(target);
					const op: 'create' | 'edit' = existingStaged
						? (existingStaged.operation === 'create' ? 'create' : 'edit')
						: (existsNow ? 'edit' : 'create');
					const originalContent = existingStaged
						? existingStaged.originalContent
						: (existsNow ? (await fileService.readFile(target)).value.toString() : '');

					const applyWrite = buildApplyFnForStagedChange(
						{ filePath: relPath, operation: op, originalContent, proposedContent: content },
						root,
						fileService,
						bridgeService,
					);

					const pendingChange = reviewContext.activityService.stageFileChange(
						reviewContext.taskId,
						relPath,
						op,
						originalContent,
						content,
						applyWrite
					);
					return {
						output: `Staged ${op} for ${relPath} (+${pendingChange.addedCount} / -${pendingChange.removedCount} lines). Original workspace file is unchanged until user approval.`,
						pendingChange,
					};
				}

				const parent = dirname(target);
				if (!(await fileService.exists(parent))) {
					await fileService.createFolder(parent);
				}
				await fileService.writeFile(target, VSBuffer.fromString(content));
				return { output: `Created/updated file: ${relPath} (${content.length} bytes)` };
			}

			case 'edit_file': {
				const rawPath = String(args.path ?? '');
				const targetText = String(args.target ?? '');
				const replacement = String(args.replacement ?? '');
				const target = await resolveSafeWorkspaceUri(rawPath, root, bridgeService);
				const relPath = relativePath(root, target) ?? target.fsPath;
				const existingStaged = reviewContext?.activityService.getStagedFile(relPath);
				if (existingStaged?.operation === 'delete') {
					return { output: `Cannot edit "${relPath}" because it is staged for deletion.`, isError: true };
				}
				const currentEffective = existingStaged
					? existingStaged.proposedContent
					: (await fileService.readFile(target)).value.toString();
				const diskBaseline = existingStaged ? existingStaged.originalContent : currentEffective;
				if (!targetText || !currentEffective.includes(targetText)) {
					return { output: `Target text not found in ${rawPath}. Read the file first to get exact text.`, isError: true };
				}
				const updated = currentEffective.replace(targetText, replacement);

				if (effectiveReviewContext) {
					const op: 'create' | 'edit' = existingStaged?.operation === 'create' ? 'create' : 'edit';
					const applyEdit = buildApplyFnForStagedChange(
						{ filePath: relPath, operation: op, originalContent: diskBaseline, proposedContent: updated },
						root,
						fileService,
						bridgeService,
					);
					const pendingChange = reviewContext.activityService.stageFileChange(
						reviewContext.taskId,
						relPath,
						op,
						diskBaseline,
						updated,
						applyEdit
					);
					return {
						output: `Staged edit for ${relPath} (+${pendingChange.addedCount} / -${pendingChange.removedCount} lines). Original workspace file is unchanged until user approval.`,
						pendingChange,
					};
				}

				await fileService.writeFile(target, VSBuffer.fromString(updated));
				return { output: `Edited file: ${relPath}` };
			}

			case 'delete_file': {
				const rawPath = String(args.path ?? '');
				const target = await resolveSafeWorkspaceUri(rawPath, root, bridgeService);
				const relPath = relativePath(root, target) ?? target.fsPath;
				if (target.toString() === root.toString()) {
					return { output: 'Cannot delete the workspace root directory.', isError: true };
				}

				if (reviewContext?.requestApproval) {
					const decision = await reviewContext.requestApproval({
						category: 'delete',
						title: `Delete ${relPath}`,
						commandOrOperation: `delete_file: ${relPath}`,
						reason: `Agent wants to stage deletion of "${relPath}".`,
						cwd: root.fsPath,
						ruleKey: `delete:${relPath}`,
					});
					if (!decision.approved) {
						return {
							output: decision.feedback
								? `Deletion of "${relPath}" was rejected by user. User instruction: ${decision.feedback}`
								: `Deletion of "${relPath}" was rejected by user. Find an alternative approach or ask for instructions.`,
							isError: true,
						};
					}
				}

				if (effectiveReviewContext) {
					const existingStaged = reviewContext.activityService.getStagedFile(relPath);
					let originalContent = existingStaged ? existingStaged.originalContent : '';
					if (!existingStaged) {
						try {
							const stat = await fileService.stat(target);
							if (!stat.isDirectory) {
								originalContent = (await fileService.readFile(target)).value.toString();
							}
						} catch {
							// ignore
						}
					}
					const applyDelete = buildApplyFnForStagedChange(
						{ filePath: relPath, operation: 'delete', originalContent, proposedContent: '' },
						root,
						fileService,
						bridgeService,
					);
					const pendingChange = reviewContext.activityService.stageFileChange(
						reviewContext.taskId,
						relPath,
						'delete',
						originalContent,
						'',
						applyDelete
					);
					return {
						output: `Staged deletion of ${relPath} (-${pendingChange.removedCount} lines). Original file remains on disk until user approval.`,
						pendingChange,
					};
				}

				await fileService.del(target, { recursive: true });
				return { output: `Deleted: ${relPath}` };
			}

			case 'search_files': {
				const query = String(args.query ?? '').toLowerCase();
				if (!query) {
					return { output: 'Search query cannot be empty.', isError: true };
				}
				const startDir = await resolveSafeWorkspaceUri(typeof args.path === 'string' ? args.path : '.', root, bridgeService);
				const matches: string[] = [];
				const walk = async (dir: URI, depth: number) => {
					if (depth > 6 || matches.length >= 50) {
						return;
					}
					const resolved = await fileService.resolve(dir).catch(() => undefined);
					for (const child of resolved?.children ?? []) {
						if (matches.length >= 50) {
							break;
						}
						if (child.isDirectory) {
							if (!IGNORED_DIRS.has(child.name)) {
								await walk(child.resource, depth + 1);
							}
						} else {
							try {
								const stat = await fileService.stat(child.resource);
								if (stat.size > 512 * 1024) {
									continue;
								}
								const text = (await fileService.readFile(child.resource)).value.toString();
								const lines = text.split(/\r?\n/);
								for (let i = 0; i < lines.length; i++) {
									if (lines[i].toLowerCase().includes(query)) {
										matches.push(`${relativePath(root, child.resource)}:${i + 1}: ${lines[i].trim().slice(0, 140)}`);
										if (matches.length >= 50) {
											break;
										}
									}
								}
							} catch {
								// ignore unreadable/binary file
							}
						}
					}
				};
				await walk(startDir, 0);
				return { output: matches.length > 0 ? matches.join('\n') : `No matches found for "${args.query}".` };
			}

			case 'run_command': {
				const command = String(args.command ?? '').trim();
				if (!command) {
					return { output: 'Command cannot be empty.', isError: true };
				}
				if (!bridgeService) {
					return { output: 'Command execution service is unavailable.', isError: true };
				}

				if (reviewContext?.requestApproval) {
					const decision = await reviewContext.requestApproval({
						category: 'command',
						title: extractCommandRule(command),
						commandOrOperation: command,
						reason: 'Agent requested terminal command execution in the workspace.',
						cwd: root.fsPath,
						ruleKey: extractCommandRule(command),
					});
					if (!decision.approved) {
						return {
							output: decision.feedback
								? `Command "${command}" was rejected by user. User instruction: ${decision.feedback}`
								: `Command "${command}" was rejected by user. Find an alternative approach or ask the user for instructions.`,
							isError: true,
						};
					}
				}

				const stagedSnapshot = reviewContext?.activityService.getStagedOverlaySnapshot() ?? [];
				const res = stagedSnapshot.length > 0
					? await bridgeService.runCommandInStagedOverlay(
						root.fsPath,
						command,
						stagedSnapshot.map(s => ({
							filePath: s.filePath,
							operation: s.operation,
							content: s.proposedContent,
							renameTo: s.renameTo,
						}))
					)
					: await bridgeService.runCommand(root.fsPath, command);

				const parts = [`Exit code: ${res.exitCode}`];
				if (stagedSnapshot.length > 0) {
					parts.push(`[Executed against isolated staged overlay (${stagedSnapshot.length} staged file(s)); original workspace files remain untouched]`);
				}
				if (res.stdout.trim()) {
					parts.push(`STDOUT:\n${res.stdout.slice(0, 8000)}`);
				}
				if (res.stderr.trim()) {
					parts.push(`STDERR:\n${res.stderr.slice(0, 4000)}`);
				}
				const out = parts.join('\n\n');
				return { output: out, isError: res.exitCode !== 0 };
			}

			case 'rename_file': {
				const rawOld = String(args.oldPath ?? '');
				const rawNew = String(args.newPath ?? '');
				const oldTarget = await resolveSafeWorkspaceUri(rawOld, root, bridgeService);
				const newTarget = await resolveSafeWorkspaceUri(rawNew, root, bridgeService);
				const oldRel = relativePath(root, oldTarget) ?? oldTarget.fsPath;
				const newRel = relativePath(root, newTarget) ?? newTarget.fsPath;
				const existingStaged = reviewContext?.activityService.getStagedFile(oldRel);
				if (!existingStaged && !(await fileService.exists(oldTarget))) {
					return { output: `Source path does not exist: ${oldRel}`, isError: true };
				}
				if (await fileService.exists(newTarget)) {
					return { output: `Destination already exists: ${newRel}`, isError: true };
				}
				if (effectiveReviewContext) {
					let contentSnapshot = existingStaged?.proposedContent ?? '';
					if (!existingStaged) {
						try {
							const stat = await fileService.stat(oldTarget);
							if (!stat.isDirectory) {
								contentSnapshot = (await fileService.readFile(oldTarget)).value.toString();
							}
						} catch {
							// ignore
						}
					}
					const applyRename = buildApplyFnForStagedChange(
						{ filePath: oldRel, operation: 'rename', renameTo: newRel, originalContent: contentSnapshot, proposedContent: contentSnapshot },
						root,
						fileService,
						bridgeService,
					);
					const pendingChange = reviewContext.activityService.stageFileChange(
						reviewContext.taskId,
						oldRel,
						'rename',
						contentSnapshot,
						contentSnapshot,
						applyRename,
						{ renameTo: newRel }
					);
					return {
						output: `Staged rename ${oldRel} -> ${newRel}. Original workspace file is unchanged until user approval.`,
						pendingChange,
					};
				}
				const parent = dirname(newTarget);
				if (!(await fileService.exists(parent))) {
					await fileService.createFolder(parent);
				}
				await fileService.move(oldTarget, newTarget, false);
				return { output: `Renamed ${oldRel} -> ${newRel}` };
			}

			case 'patch_file': {
				const rawPath = String(args.path ?? '');
				const edits = Array.isArray(args.edits) ? args.edits as Array<{ target?: unknown; replacement?: unknown }> : [];
				if (edits.length === 0) {
					return { output: 'patch_file requires a non-empty edits array.', isError: true };
				}
				const target = await resolveSafeWorkspaceUri(rawPath, root, bridgeService);
				const relPath = relativePath(root, target) ?? target.fsPath;
				const existingStaged = reviewContext?.activityService.getStagedFile(relPath);
				if (existingStaged?.operation === 'delete') {
					return { output: `Cannot patch "${relPath}" because it is staged for deletion.`, isError: true };
				}
				const currentEffective = existingStaged
					? existingStaged.proposedContent
					: (await fileService.readFile(target)).value.toString();
				const diskBaseline = existingStaged ? existingStaged.originalContent : currentEffective;
				let updated = currentEffective;
				for (const edit of edits) {
					const t = String(edit.target ?? '');
					const r = String(edit.replacement ?? '');
					if (!t || !updated.includes(t)) {
						return { output: `Patch target text not found in ${relPath}.`, isError: true };
					}
					updated = updated.replace(t, r);
				}
				if (effectiveReviewContext) {
					const op: 'create' | 'edit' = existingStaged?.operation === 'create' ? 'create' : 'edit';
					const applyPatch = buildApplyFnForStagedChange(
						{ filePath: relPath, operation: op, originalContent: diskBaseline, proposedContent: updated },
						root,
						fileService,
						bridgeService,
					);
					const pendingChange = reviewContext.activityService.stageFileChange(
						reviewContext.taskId,
						relPath,
						op,
						diskBaseline,
						updated,
						applyPatch
					);
					return {
						output: `Staged patch for ${relPath} (+${pendingChange.addedCount} / -${pendingChange.removedCount} lines). Original workspace file is unchanged until user approval.`,
						pendingChange,
					};
				}
				await fileService.writeFile(target, VSBuffer.fromString(updated));
				return { output: `Patched file: ${relPath}` };
			}

			default:
				return { output: `Unknown tool: ${name}`, isError: true };
		}
	} catch (err) {
		return { output: err instanceof Error ? err.message : String(err), isError: true };
	}
}

export function extractInlineHermesToolCalls(text: string): Array<{ name: string; parameters: Record<string, unknown> }> {
	const results: Array<{ name: string; parameters: Record<string, unknown> }> = [];
	const regex = /<hermes_tool\s+name="([^"]+)">([\s\S]*?)<\/hermes_tool>/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(text)) !== null) {
		try {
			const params = JSON.parse(match[2].trim()) as Record<string, unknown>;
			results.push({ name: match[1], parameters: params });
		} catch {
			// ignore malformed inline tool tag
		}
	}
	return results;
}

