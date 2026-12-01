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

/**
 * Enforce the workspace boundary after filesystem symlinks have been resolved.
 * Lexical URI checks alone are insufficient when a directory inside the workspace
 * points to a location outside it. Resolve the nearest existing ancestor so new
 * files are also checked through symlinked parent directories.
 */
async function assertWorkspacePath(fileService: IFileService, root: URI, target: URI): Promise<void> {
	if (root.scheme !== 'file') {
		return;
	}

	const realRoot = await fileService.realpath(root);
	if (!realRoot) {
		throw new Error('Access denied: Hermes-IDE could not verify the real workspace path.');
	}

	let existing = target;
	const missingSegments: string[] = [];
	while (!(await fileService.exists(existing))) {
		const parent = dirname(existing);
		if (parent.toString() === existing.toString()) {
			throw new Error('Access denied: could not resolve a safe parent directory for this workspace path.');
		}
		const segment = existing.path.slice(parent.path.length).replace(/^\\/+/, '');
		if (!segment) {
			throw new Error('Access denied: could not resolve a safe parent directory for this workspace path.');
		}
		missingSegments.unshift(segment);
		existing = parent;
	}

	const realExisting = await fileService.realpath(existing);
	if (!realExisting) {
		throw new Error('Access denied: Hermes-IDE could not verify this path against filesystem symlinks.');
	}

	const realTarget = missingSegments.reduce((base, segment) => joinPath(base, segment), realExisting);
	const relative = relativePath(realRoot, realTarget);
	if (relative === undefined || relative === '..' || relative.startsWith('../') || relative.startsWith('..\\\\')) {
		throw new Error(`Access denied: "${target.fsPath}" resolves outside the opened workspace through a symbolic link.`);
	}
}

async function resolveWorkspaceUriWithinWorkspace(rawPath: string | undefined, root: URI, fileService: IFileService): Promise<URI> {
	const target = resolveWorkspaceUri(rawPath, root);
	await assertWorkspacePath(fileService, root, target);
	return target;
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
		'- You HAVE direct access to the user\'s local workspace filesystem and terminal via tools: list_dir, read_file, create_file, edit_file, delete_file, search_files, run_command.',
		'- Whenever the user asks to create, read, edit, update, delete files/folders, or run commands, ALWAYS execute the appropriate tool directly.',
		'- File modifications (create_file, edit_file, delete_file) are staged as proposed diffs for user Approve/Reject review before being written to disk.',
		'- NEVER say you cannot access the local filesystem, and NEVER ask the user to manually run commands for file creation or editing.',
		'- If your model runtime does not support native function calling, emit a tool tag on its own line: <hermes_tool name="create_file">{"path":"...","content":"..."}</hermes_tool>',
	].join('\n');
}

export interface IWorkspaceToolResult {
	readonly output: string;
	readonly isError?: boolean;
	readonly pendingChange?: IHermesPendingChange;
}

export async function executeWorkspaceTool(
	name: string,
	args: Record<string, unknown>,
	workspaceService: IWorkspaceContextService,
	fileService: IFileService,
	bridgeService: IHermesBridgeService | undefined,
	reviewContext?: { activityService: IHermesActivityService; taskId: string },
): Promise<IWorkspaceToolResult> {
	const root = getWorkspaceRoot(workspaceService);
	if (!root) {
		return { output: 'No workspace folder is currently opened in Hermes-IDE. Please open a folder first.', isError: true };
	}

	try {
		switch (name) {
			case 'list_dir': {
				const target = await resolveWorkspaceUriWithinWorkspace(typeof args.path === 'string' ? args.path : '.', root, fileService);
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
				const target = await resolveWorkspaceUriWithinWorkspace(rawPath, root, fileService);
				const content = await fileService.readFile(target);
				const lines = content.value.toString().split(/\r?\n/);
				const start = typeof args.startLine === 'number' && args.startLine > 0 ? Math.floor(args.startLine) : 1;
				const end = typeof args.endLine === 'number' && args.endLine >= start ? Math.floor(args.endLine) : Math.min(lines.length, start + 399);
				const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`);
				return { output: slice.join('\n') };
			}

			case 'create_file': {
				const rawPath = String(args.path ?? '');
				const content = String(args.content ?? '');
				const target = await resolveWorkspaceUriWithinWorkspace(rawPath, root, fileService);
				const relPath = relativePath(root, target) ?? target.fsPath;

				if (reviewContext) {
					const existsNow = await fileService.exists(target);
					const op: 'create' | 'edit' = existsNow ? 'edit' : 'create';
					const originalContent = existsNow ? (await fileService.readFile(target)).value.toString() : '';

					const applyWrite = async () => {
						await assertWorkspacePath(fileService, root, target);
						const stillExists = await fileService.exists(target);
						if (!existsNow && stillExists) {
							throw new Error(`Conflict: "${relPath}" was created externally while awaiting approval. Original file preserved.`);
						}
						if (existsNow) {
							if (!stillExists) {
								throw new Error(`Conflict: "${relPath}" was deleted externally while awaiting approval.`);
							}
							const currentContent = (await fileService.readFile(target)).value.toString();
							if (currentContent !== originalContent) {
								throw new Error(`Conflict: "${relPath}" was modified externally while awaiting approval. Original file preserved.`);
							}
						}
						const parent = dirname(target);
						if (!(await fileService.exists(parent))) {
							await fileService.createFolder(parent);
						}
						await assertWorkspacePath(fileService, root, target);
						await fileService.writeFile(target, VSBuffer.fromString(content));
					};

					const pendingChange = reviewContext.activityService.addPendingChange(
						reviewContext.taskId,
						relPath,
						op,
						originalContent,
						content,
						applyWrite
					);
					return {
						output: `Proposed ${op} for ${relPath} (+${pendingChange.addedCount} / -${pendingChange.removedCount} lines) — awaiting user approval in Hermes Activity panel.`,
						pendingChange,
					};
				}

				const parent = dirname(target);
				if (!(await fileService.exists(parent))) {
					await fileService.createFolder(parent);
				}
				await assertWorkspacePath(fileService, root, target);
				await fileService.writeFile(target, VSBuffer.fromString(content));
				return { output: `Created/updated file: ${relPath} (${content.length} bytes)` };
			}

			case 'edit_file': {
				const rawPath = String(args.path ?? '');
				const targetText = String(args.target ?? '');
				const replacement = String(args.replacement ?? '');
				const target = await resolveWorkspaceUriWithinWorkspace(rawPath, root, fileService);
				const relPath = relativePath(root, target) ?? target.fsPath;
				const existing = (await fileService.readFile(target)).value.toString();
				if (!targetText || !existing.includes(targetText)) {
					return { output: `Target text not found in ${rawPath}. Read the file first to get exact text.`, isError: true };
				}
				const updated = existing.replace(targetText, replacement);

				if (reviewContext) {
					const applyEdit = async () => {
						await assertWorkspacePath(fileService, root, target);
						if (!(await fileService.exists(target))) {
							throw new Error(`Conflict: "${relPath}" was deleted externally while awaiting approval.`);
						}
						const currentContent = (await fileService.readFile(target)).value.toString();
						if (currentContent !== existing) {
							throw new Error(`Conflict: "${relPath}" was modified externally while awaiting approval. Original file preserved.`);
						}
						await assertWorkspacePath(fileService, root, target);
						await fileService.writeFile(target, VSBuffer.fromString(updated));
					};
					const pendingChange = reviewContext.activityService.addPendingChange(
						reviewContext.taskId,
						relPath,
						'edit',
						existing,
						updated,
						applyEdit
					);
					return {
						output: `Proposed edit for ${relPath} (+${pendingChange.addedCount} / -${pendingChange.removedCount} lines) — awaiting user approval in Hermes Activity panel.`,
						pendingChange,
					};
				}

				await assertWorkspacePath(fileService, root, target);
				await fileService.writeFile(target, VSBuffer.fromString(updated));
				return { output: `Edited file: ${relPath}` };
			}

			case 'delete_file': {
				const rawPath = String(args.path ?? '');
				const target = await resolveWorkspaceUriWithinWorkspace(rawPath, root, fileService);
				const relPath = relativePath(root, target) ?? target.fsPath;
				if (target.toString() === root.toString()) {
					return { output: 'Cannot delete the workspace root directory.', isError: true };
				}

				if (reviewContext) {
					let originalContent = '';
					let isDirectory = false;
					try {
						const stat = await fileService.stat(target);
						isDirectory = stat.isDirectory;
						if (!isDirectory) {
							originalContent = (await fileService.readFile(target)).value.toString();
						}
					} catch {
						// ignore
					}
					const applyDelete = async () => {
						await assertWorkspacePath(fileService, root, target);
						if (!(await fileService.exists(target))) {
							throw new Error(`Conflict: "${relPath}" no longer exists on disk.`);
						}
						if (!isDirectory) {
							const currentContent = (await fileService.readFile(target)).value.toString();
							if (currentContent !== originalContent) {
								throw new Error(`Conflict: "${relPath}" was modified externally while awaiting approval. Original file preserved.`);
							}
						}
						await assertWorkspacePath(fileService, root, target);
						await fileService.del(target, { recursive: true });
					};
					const pendingChange = reviewContext.activityService.addPendingChange(
						reviewContext.taskId,
						relPath,
						'delete',
						originalContent,
						'',
						applyDelete
					);
					return {
						output: `Proposed deletion of ${relPath} (-${pendingChange.removedCount} lines) — awaiting user approval in Hermes Activity panel.`,
						pendingChange,
					};
				}

				await assertWorkspacePath(fileService, root, target);
				await fileService.del(target, { recursive: true });
				return { output: `Deleted: ${relPath}` };
			}

			case 'search_files': {
				const query = String(args.query ?? '').toLowerCase();
				if (!query) {
					return { output: 'Search query cannot be empty.', isError: true };
				}
				const startDir = await resolveWorkspaceUriWithinWorkspace(typeof args.path === 'string' ? args.path : '.', root, fileService);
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
								try {
									await assertWorkspacePath(fileService, root, child.resource);
									await walk(child.resource, depth + 1);
								} catch {
									// Never traverse a symlink that escapes the opened workspace.
								}
							}
						} else {
							try {
								await assertWorkspacePath(fileService, root, child.resource);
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
				const runCmd = async () => {
					const res = await bridgeService.runCommand(root.fsPath, command);
					const parts = [`Exit code: ${res.exitCode}`];
					if (res.stdout.trim()) {
						parts.push(`STDOUT:\n${res.stdout.slice(0, 8000)}`);
					}
					if (res.stderr.trim()) {
						parts.push(`STDERR:\n${res.stderr.slice(0, 4000)}`);
					}
					return parts.join('\n\n');
				};

				if (reviewContext) {
					const pendingChange = reviewContext.activityService.addPendingChange(
						reviewContext.taskId,
						command,
						'command',
						'',
						`$ ${command}`,
						runCmd
					);
					return {
						output: `Proposed terminal command "${command}" — awaiting user approval in Hermes Activity panel before execution.`,
						pendingChange,
					};
				}

				const out = await runCmd();
				return { output: out, isError: !out.startsWith('Exit code: 0') };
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

