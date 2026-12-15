/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { joinPath, relativePath } from '../../../../base/common/resources.js';
import { isObject } from '../../../../base/common/types.js';
import { URI } from '../../../../base/common/uri.js';
import { ByteSize, FileSystemProviderCapabilities, IFileService } from '../../../../platform/files/common/files.js';
import { IHermesBridgeService } from '../../../../platform/hermes/common/hermesBridge.js';
import { HERMES_TOOL_ARGUMENTS_ERROR_KEY, HERMES_TOOL_TRUNCATED_KEY, IHermesToolSchema, parseLenientJson, toHermesToolSchemas } from '../../../../platform/hermes/common/hermesToolProtocol.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { HermesExecutionMode } from '../common/hermesService.js';
import { HermesFileChangeOp, IHermesActivityService, IHermesChangeHandlers, IHermesPendingChange } from './hermesActivityService.js';
import { extractCommandRule, ISerializedStagedChange } from './hermesWorkflowService.js';

export interface IOpenAIToolDefinition {
	readonly type: 'function';
	readonly function: {
		readonly name: string;
		readonly description: string;
		readonly parameters: Record<string, unknown>;
	};
}

const PATH_PARAMETER = { type: 'string', description: 'Path relative to the workspace root, for example docs/notes.md.' };

export const HERMES_WORKSPACE_TOOLS: readonly IOpenAIToolDefinition[] = [
	{
		type: 'function',
		function: {
			name: 'list_dir',
			description: 'List the files and folders in a workspace folder.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Folder path relative to the workspace root. Use "." for the root.' },
				},
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'read_file',
			description: 'Read a text file from the workspace. Returns up to 400 lines per call, each prefixed with its line number and ": " (the prefix is not part of the file). Use startLine and endLine to read further.',
			parameters: {
				type: 'object',
				properties: {
					path: PATH_PARAMETER,
					startLine: { type: 'number', description: 'Optional 1-based first line to read.' },
					endLine: { type: 'number', description: 'Optional 1-based last line to read.' },
				},
				required: ['path'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'create_file',
			description: 'Create a file, or replace the whole content of an existing file. Parent folders are created automatically and the file is saved to the workspace immediately. For long content (more than about 300 lines or 20 KB), write the first part with create_file and the rest with append_file, so that no single call is cut off by the output limit.',
			parameters: {
				type: 'object',
				properties: {
					path: PATH_PARAMETER,
					content: { type: 'string', description: 'The complete text of the file.' },
				},
				required: ['path', 'content'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'append_file',
			description: 'Append text to the end of a file, creating the file if it does not exist. Use it to write long files in several parts. The text is appended exactly as given, so end each part with a newline when the next part starts on a new line.',
			parameters: {
				type: 'object',
				properties: {
					path: PATH_PARAMETER,
					content: { type: 'string', description: 'The text to append.' },
				},
				required: ['path', 'content'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'edit_file',
			description: 'Replace text in an existing file. target must match the current file text exactly (copy it from read_file without the line-number prefixes) and must occur once, unless replaceAll is true.',
			parameters: {
				type: 'object',
				properties: {
					path: PATH_PARAMETER,
					target: { type: 'string', description: 'The exact text to replace.' },
					replacement: { type: 'string', description: 'The text to put in its place.' },
					replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of exactly one.' },
				},
				required: ['path', 'target', 'replacement'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'patch_file',
			description: 'Apply several replacements to one file, in order. Each target must match the file text exactly; if any edit fails, the file is left unchanged.',
			parameters: {
				type: 'object',
				properties: {
					path: PATH_PARAMETER,
					edits: {
						type: 'array',
						description: 'List of {"target": "...", "replacement": "..."} objects.',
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
	{
		type: 'function',
		function: {
			name: 'delete_file',
			description: 'Delete a file or folder in the workspace. The user is asked to confirm.',
			parameters: {
				type: 'object',
				properties: {
					path: PATH_PARAMETER,
				},
				required: ['path'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'rename_file',
			description: 'Rename or move a file or folder within the workspace.',
			parameters: {
				type: 'object',
				properties: {
					oldPath: { type: 'string', description: 'Current path relative to the workspace root.' },
					newPath: { type: 'string', description: 'New path relative to the workspace root.' },
				},
				required: ['oldPath', 'newPath'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'search_files',
			description: 'Search workspace files for text (case-insensitive). Also lists files whose name contains the query.',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'Text to search for.' },
					path: { type: 'string', description: 'Optional folder or file to search in, relative to the workspace root.' },
				},
				required: ['query'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'run_command',
			description: 'Run a shell command in the workspace root. The user is asked to confirm. Commands are stopped after 3 minutes, so do not start servers or watchers that keep running.',
			parameters: {
				type: 'object',
				properties: {
					command: { type: 'string', description: 'The shell command to run.' },
				},
				required: ['command'],
			},
		},
	},
];

/**
 * The workspace tools in the form used by text based tool calling.
 */
export const HERMES_WORKSPACE_TOOL_SCHEMAS: readonly IHermesToolSchema[] = toHermesToolSchemas(HERMES_WORKSPACE_TOOLS);

const WORKSPACE_TOOL_NAMES = new Set(HERMES_WORKSPACE_TOOLS.map(t => t.function.name));
const READ_TOOL_NAMES = new Set(['list_dir', 'read_file', 'search_files']);

/** The tools that only read the workspace, offered in Ask mode. */
export const HERMES_WORKSPACE_READ_TOOLS: readonly IOpenAIToolDefinition[] = HERMES_WORKSPACE_TOOLS.filter(t => READ_TOOL_NAMES.has(t.function.name));
export const HERMES_WORKSPACE_READ_TOOL_SCHEMAS: readonly IHermesToolSchema[] = toHermesToolSchemas(HERMES_WORKSPACE_READ_TOOLS);
const WRITE_TOOL_NAMES = new Set(['create_file', 'append_file', 'edit_file', 'patch_file', 'delete_file', 'rename_file']);

/**
 * Names that models trained on other agents use for the workspace tools.
 */
const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
	write_file: 'create_file',
	write: 'create_file',
	create: 'create_file',
	save_file: 'create_file',
	write_to_file: 'create_file',
	append: 'append_file',
	append_to_file: 'append_file',
	read: 'read_file',
	view: 'read_file',
	view_file: 'read_file',
	open_file: 'read_file',
	cat: 'read_file',
	ls: 'list_dir',
	list: 'list_dir',
	list_directory: 'list_dir',
	list_files: 'list_dir',
	edit: 'edit_file',
	replace_in_file: 'edit_file',
	str_replace: 'edit_file',
	str_replace_editor: 'edit_file',
	multi_edit: 'patch_file',
	apply_edits: 'patch_file',
	remove_file: 'delete_file',
	delete: 'delete_file',
	rm: 'delete_file',
	move_file: 'rename_file',
	rename: 'rename_file',
	move: 'rename_file',
	mv: 'rename_file',
	grep: 'search_files',
	search: 'search_files',
	find_in_files: 'search_files',
	run: 'run_command',
	terminal: 'run_command',
	shell: 'run_command',
	bash: 'run_command',
	execute_command: 'run_command',
	run_terminal_command: 'run_command',
};

/**
 * Other names models use for the tool parameters. Only aliases of a parameter the tool has are applied.
 */
const ARGUMENT_ALIASES: Readonly<Record<string, readonly string[]>> = {
	path: ['file_path', 'filePath', 'filepath', 'file', 'filename', 'fileName', 'target_file', 'targetFile', 'relative_path', 'dir', 'dir_path', 'directory', 'folder'],
	content: ['contents', 'text', 'file_text', 'file_content', 'fileContent', 'data', 'body', 'code'],
	target: ['old_string', 'oldString', 'old_str', 'old_text', 'oldText', 'search', 'find', 'original'],
	replacement: ['new_string', 'newString', 'new_str', 'new_text', 'newText', 'replace', 'replace_with'],
	replaceAll: ['replace_all'],
	edits: ['changes', 'replacements', 'patches'],
	oldPath: ['old_path', 'source', 'source_path', 'src', 'from'],
	newPath: ['new_path', 'destination', 'destination_path', 'dest', 'to'],
	query: ['pattern', 'search_query', 'regex', 'text', 'keyword'],
	command: ['cmd', 'script', 'shell_command'],
	startLine: ['start_line', 'line_start', 'from_line', 'offset'],
	endLine: ['end_line', 'line_end', 'to_line'],
};

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.build', '.next', '__pycache__', '.venv', 'venv', 'target', '.cache']);
const WINDOWS_ABSOLUTE_PATH = /^[a-zA-Z]:[\\/]/;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_TRACKED_CHARS = 2 * 1024 * 1024;
const DEFAULT_READ_LINES = 400;
const MAX_READ_OUTPUT_CHARS = 60_000;
const MAX_SEARCH_MATCHES = 100;
const MAX_SEARCH_FILES = 4000;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_COMMAND_STDOUT_CHARS = 12_000;
const MAX_COMMAND_STDERR_CHARS = 6_000;

function getWorkspaceRoot(workspaceService: IWorkspaceContextService): URI | undefined {
	const folders = workspaceService.getWorkspace().folders;
	return folders.length > 0 ? folders[0].uri : undefined;
}

/**
 * Maps a tool name, including names other agents use, to a workspace tool name.
 * Returns the name unchanged when it is not a workspace tool.
 */
export function normalizeWorkspaceToolName(name: string): string {
	const trimmed = name.trim();
	if (WORKSPACE_TOOL_NAMES.has(trimmed)) {
		return trimmed;
	}
	const snake = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s.-]+/g, '_').toLowerCase();
	if (WORKSPACE_TOOL_NAMES.has(snake)) {
		return snake;
	}
	return TOOL_NAME_ALIASES[snake] ?? trimmed;
}

function normalizeToolArguments(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
	const definition = HERMES_WORKSPACE_TOOLS.find(t => t.function.name === toolName);
	const properties = asRecord(definition?.function.parameters.properties) ?? {};
	const result: Record<string, unknown> = { ...args };
	for (const name of Object.keys(properties)) {
		if (result[name] !== undefined) {
			continue;
		}
		const alias = (ARGUMENT_ALIASES[name] ?? []).find(a => args[a] !== undefined);
		if (alias) {
			result[name] = args[alias];
		}
	}
	return result;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isObject(value) ? value as Record<string, unknown> : undefined;
}

function asString(value: unknown): string {
	if (typeof value === 'string') {
		return value;
	}
	return value === undefined || value === null ? '' : String(value);
}

function asBoolean(value: unknown): boolean {
	return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

function asPositiveInteger(value: unknown): number | undefined {
	const parsed = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() ? Number(value) : NaN);
	return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined;
}

/**
 * Reads the text a create or append call should write. Structured values (a model sending a JSON
 * object for a .json file) are written as formatted JSON.
 */
function asFileContent(value: unknown): string | undefined {
	if (typeof value === 'string') {
		return value;
	}
	if (value === undefined || value === null) {
		return undefined;
	}
	return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

function countLines(text: string): number {
	if (!text) {
		return 0;
	}
	const lines = text.split('\n').length;
	return text.endsWith('\n') ? lines - 1 : lines;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function clipText(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	// Keep the start and, mostly, the end: errors and summaries tend to be printed last
	const head = Math.floor(maxChars * 0.3);
	const tail = maxChars - head;
	return `${text.slice(0, head)}\n… [${text.length - maxChars} characters omitted] …\n${text.slice(text.length - tail)}`;
}

interface IResolvedToolPath {
	/** Location under the workspace root as it is opened (symbolic links in the root are kept). */
	readonly uri: URI;
	/** Path relative to the workspace root with `/` separators; empty for the root itself. */
	readonly relPath: string;
	/** Explains to the model how an unusual path was interpreted. */
	readonly note?: string;
}

/**
 * Resolves a path given by the model to a location inside the workspace. Relative paths, absolute
 * paths inside the workspace (also through a symbolic link to the workspace) and `file://` URIs are
 * accepted. A path like `/docs/notes.md`, whose first folder does not exist at the file system root,
 * is taken relative to the workspace root, since that is what models mean by it. Anything that leads
 * outside the workspace, also through symbolic links, is refused.
 */
async function resolveToolPath(rawValue: unknown, root: URI, fileService: IFileService, bridgeService: IHermesBridgeService | undefined): Promise<IResolvedToolPath> {
	let raw = asString(rawValue).trim();
	const quoted = /^(?<quote>["'`])(?<inner>[\s\S]*)\k<quote>$/.exec(raw);
	if (quoted?.groups) {
		raw = quoted.groups.inner.trim();
	}
	if (/^file:\/\//i.test(raw)) {
		raw = URI.parse(raw).fsPath;
	}
	if (raw.startsWith('~')) {
		throw new Error(`"${raw}" is outside the opened workspace (${root.fsPath}). Use a path relative to the workspace root, for example docs/notes.md.`);
	}

	let relPath: string | undefined;
	let note: string | undefined;
	if (raw.startsWith('/') || raw.startsWith('\\') || WINDOWS_ABSOLUTE_PATH.test(raw)) {
		const lexical = relativePath(root, URI.file(raw));
		if (lexical !== undefined && lexical !== '..' && !lexical.startsWith('../')) {
			relPath = lexical;
		} else if (bridgeService) {
			// The workspace may be opened through a symbolic link, so compare canonical paths as well
			const safe = await bridgeService.resolveSafeWorkspacePath(root.fsPath, raw).catch(() => undefined);
			if (safe) {
				relPath = safe.relativePath === '.' ? '' : safe.relativePath;
			}
		}
		if (relPath === undefined) {
			const firstSegment = raw.split(/[\\/]+/).filter(Boolean)[0];
			const isRealLocation = WINDOWS_ABSOLUTE_PATH.test(raw) || !firstSegment || await fileService.exists(URI.file(`/${firstSegment}`));
			if (isRealLocation) {
				throw new Error(`Access denied: "${raw}" is outside the opened workspace (${root.fsPath}). Use a path relative to the workspace root, for example docs/notes.md.`);
			}
			relPath = raw.replace(/^[\\/]+/, '');
			note = `"${raw}" is not inside the workspace, so it was taken relative to the workspace root: ${relPath}`;
		}
	} else {
		relPath = raw;
	}

	const segments: string[] = [];
	for (const segment of relPath.replace(/\\/g, '/').split('/')) {
		if (!segment || segment === '.') {
			continue;
		}
		if (segment === '..') {
			if (segments.length === 0) {
				throw new Error(`Access denied: "${raw}" leads outside the opened workspace.`);
			}
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	const normalized = segments.join('/');
	if (normalized && bridgeService) {
		// Refuses paths that leave the workspace through a symbolic link
		await bridgeService.resolveSafeWorkspacePath(root.fsPath, normalized);
	}
	return {
		uri: segments.length > 0 ? joinPath(root, ...segments) : root,
		relPath: normalized,
		note,
	};
}

function withNote(output: string, ...paths: IResolvedToolPath[]): string {
	const notes = paths.map(p => p.note).filter((n): n is string => !!n);
	return notes.length > 0 ? `${output}\nNote: ${notes.join(' ')}` : output;
}

function isBinaryBuffer(buffer: VSBuffer): boolean {
	const length = Math.min(buffer.byteLength, 8000);
	for (let i = 0; i < length; i++) {
		if (buffer.buffer[i] === 0) {
			return true;
		}
	}
	return false;
}

interface IFileState {
	readonly kind: 'missing' | 'directory' | 'file';
	readonly size: number;
	/** Text content; `undefined` for binary files and files over the size limit. */
	readonly text: string | undefined;
}

async function readFileState(fileService: IFileService, uri: URI, maxBytes = MAX_READ_BYTES): Promise<IFileState> {
	if (!(await fileService.exists(uri))) {
		return { kind: 'missing', size: 0, text: undefined };
	}
	const stat = await fileService.stat(uri);
	if (stat.isDirectory) {
		return { kind: 'directory', size: 0, text: undefined };
	}
	if (stat.size > maxBytes) {
		return { kind: 'file', size: stat.size, text: undefined };
	}
	const buffer = (await fileService.readFile(uri)).value;
	return { kind: 'file', size: stat.size, text: isBinaryBuffer(buffer) ? undefined : buffer.toString() };
}

async function writeTextFile(fileService: IFileService, uri: URI, text: string): Promise<number> {
	const buffer = VSBuffer.fromString(text);
	// Parent folders are created by the file service
	await fileService.writeFile(uri, buffer);
	return buffer.byteLength;
}

async function deleteResource(fileService: IFileService, uri: URI, recursive: boolean): Promise<boolean> {
	if (fileService.hasCapability(uri, FileSystemProviderCapabilities.Trash)) {
		try {
			await fileService.del(uri, { recursive, useTrash: true });
			return true;
		} catch {
			// No usable trash on this system: delete permanently
		}
	}
	await fileService.del(uri, { recursive, useTrash: false });
	return false;
}

/**
 * Returns the handlers of a change that is already on disk: Accept keeps it, Reject reverts it.
 */
export function createAppliedChangeHandlers(root: URI, fileService: IFileService, bridgeService: IHermesBridgeService | undefined): IHermesChangeHandlers {
	return {
		reject: change => revertAppliedChange(change, root, fileService, bridgeService),
	};
}

/**
 * Puts a file back the way it was before a tracked change. Refuses when the file was modified after
 * the change, so the user's own edits are never overwritten.
 */
async function revertAppliedChange(change: IHermesPendingChange, root: URI, fileService: IFileService, bridgeService: IHermesBridgeService | undefined): Promise<void> {
	const conflict = (detail: string) => new Error(`Cannot revert ${change.filePath}: ${detail} Accept the change to keep the file as it is, or change it manually.`);
	const file = await resolveToolPath(change.filePath, root, fileService, bridgeService);
	switch (change.operation) {
		case 'create': {
			const state = await readFileState(fileService, file.uri);
			if (state.kind === 'directory') {
				throw conflict('a folder with that name exists now.');
			}
			if (state.kind === 'file') {
				if (state.text !== change.proposedContent) {
					throw conflict('it was modified after Hermes created it.');
				}
				await deleteResource(fileService, file.uri, false);
			}
			break;
		}
		case 'edit': {
			const state = await readFileState(fileService, file.uri);
			if (state.kind !== 'file') {
				throw conflict('it no longer exists.');
			}
			if (state.text !== change.proposedContent) {
				throw conflict('it was modified after Hermes changed it.');
			}
			await writeTextFile(fileService, file.uri, change.originalContent);
			break;
		}
		case 'delete': {
			const state = await readFileState(fileService, file.uri);
			if (state.kind === 'file' && state.text === change.originalContent) {
				break; // already restored
			}
			if (state.kind !== 'missing') {
				throw conflict('a file or folder with that name exists again.');
			}
			await writeTextFile(fileService, file.uri, change.originalContent);
			break;
		}
		case 'rename': {
			if (!change.renameTo) {
				break;
			}
			const moved = await resolveToolPath(change.renameTo, root, fileService, bridgeService);
			const movedState = await readFileState(fileService, moved.uri);
			if (movedState.kind === 'missing') {
				throw conflict(`${change.renameTo} no longer exists.`);
			}
			if (movedState.kind === 'file' && movedState.text !== change.proposedContent) {
				throw conflict(`${change.renameTo} was modified after Hermes moved it.`);
			}
			if (await fileService.exists(file.uri)) {
				throw conflict('a file or folder with the original name exists again.');
			}
			await fileService.move(moved.uri, file.uri, false);
			if (movedState.kind === 'file' && change.originalContent !== change.proposedContent) {
				await writeTextFile(fileService, file.uri, change.originalContent);
			}
			break;
		}
	}
	// Workspace scans that detect agent changes must not report this revert as one
	await bridgeService?.refreshWorkspaceSnapshots(root.fsPath, change.renameTo ? [change.filePath, change.renameTo] : [change.filePath]).catch(() => undefined);
}

/**
 * Returns the Accept action of a change staged by an earlier version of Hermes, whose content was
 * never written to disk.
 */
export function buildApplyFnForStagedChange(
	entry: Pick<ISerializedStagedChange, 'filePath' | 'operation' | 'renameTo' | 'originalContent' | 'proposedContent'>,
	root: URI,
	fileService: IFileService,
	bridgeService: IHermesBridgeService | undefined,
): () => Promise<string | void> {
	return async () => {
		const file = await resolveToolPath(entry.filePath, root, fileService, bridgeService);
		const state = await readFileState(fileService, file.uri);

		if (entry.operation === 'create') {
			if (state.kind !== 'missing') {
				if (state.text === entry.proposedContent) {
					return; // already there
				}
				throw new Error(`Conflict: "${entry.filePath}" already exists on disk. The existing file was kept.`);
			}
			await writeTextFile(fileService, file.uri, entry.proposedContent);
			return;
		}

		if (entry.operation === 'delete') {
			if (state.kind === 'missing') {
				return; // already gone
			}
			if (state.kind === 'file' && state.text !== entry.originalContent) {
				throw new Error(`Conflict: "${entry.filePath}" was modified after the change was proposed. The file was kept.`);
			}
			await deleteResource(fileService, file.uri, true);
			return;
		}

		if (entry.operation === 'rename' && entry.renameTo) {
			if (state.kind === 'missing') {
				throw new Error(`Conflict: "${entry.filePath}" no longer exists on disk.`);
			}
			const destination = await resolveToolPath(entry.renameTo, root, fileService, bridgeService);
			if (await fileService.exists(destination.uri)) {
				throw new Error(`Conflict: "${entry.renameTo}" already exists on disk.`);
			}
			await fileService.move(file.uri, destination.uri, false);
			return;
		}

		if (state.kind !== 'file') {
			throw new Error(`Conflict: "${entry.filePath}" no longer exists on disk.`);
		}
		if (state.text !== entry.originalContent) {
			throw new Error(`Conflict: "${entry.filePath}" was modified after the change was proposed. The file was kept.`);
		}
		await writeTextFile(fileService, file.uri, entry.proposedContent);
	};
}

export async function buildWorkspaceSystemPrompt(
	workspaceService: IWorkspaceContextService,
	fileService: IFileService,
	executionMode: HermesExecutionMode = 'review',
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

	const modeLine = executionMode === 'readOnly'
		? '- Read-Only Mode is on: you can inspect the workspace and run commands, but file changes are blocked or undone. Describe the changes you would make instead.'
		: executionMode === 'autoApply'
			? '- File changes are saved to the workspace as soon as a tool runs.'
			: '- File changes are saved to the workspace as soon as a tool runs, so you can read and build on your own changes right away. The user reviews them afterwards: Accept keeps a change, Reject reverts it.';

	return [
		'You are Hermes, the AI coding agent built into Hermes-IDE.',
		`Currently opened workspace folder: ${root.fsPath}`,
		'Top-level workspace contents:',
		topLevel,
		'',
		'IMPORTANT INSTRUCTIONS:',
		'- You have direct access to the user\'s workspace through tools: list_dir, read_file, create_file, append_file, edit_file, patch_file, delete_file, rename_file, search_files, run_command. Use them whenever the user asks to create, read, change or delete files, or to run commands. Never ask the user to do it manually and never say you cannot access the files.',
		'- Use paths relative to the workspace root, for example docs/notes.md.',
		modeLine,
		'- Write long files in parts: create_file with the first part (up to about 300 lines), then append_file for each following part, so that every tool call stays within the output limit.',
		'- Only say that a file was saved after a tool result confirms it. When a tool fails, read the error, correct the call and try again.',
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
	readonly executionMode?: HermesExecutionMode;
	/** Ask mode: only the tools that read the workspace may run (no file changes, no commands). */
	readonly readToolsOnly?: boolean;
	readonly requestApproval?: (req: IHermesToolApprovalRequest) => Promise<{ approved: boolean; feedback?: string }>;
}

export interface IWorkspaceToolResult {
	readonly output: string;
	readonly isError?: boolean;
	/** Changes the call made that are tracked for review. */
	readonly changes?: readonly IHermesPendingChange[];
}

interface IToolEnvironment {
	readonly root: URI;
	readonly fileService: IFileService;
	readonly bridgeService: IHermesBridgeService | undefined;
	readonly mode: HermesExecutionMode;
	readonly context: IHermesToolExecutionContext | undefined;
}

/**
 * Tracks a change that is on disk for review (Review Mode only).
 */
function trackChange(env: IToolEnvironment, relPath: string, operation: HermesFileChangeOp, before: string, after: string, renameTo?: string): IHermesPendingChange[] {
	if (env.mode !== 'review' || !env.context || before.length > MAX_TRACKED_CHARS || after.length > MAX_TRACKED_CHARS) {
		return [];
	}
	const change = env.context.activityService.recordAppliedChange(
		env.context.taskId,
		relPath,
		operation,
		before,
		after,
		createAppliedChangeHandlers(env.root, env.fileService, env.bridgeService),
		{ renameTo },
	);
	return change ? [change] : [];
}

function errorResult(output: string): IWorkspaceToolResult {
	return { output, isError: true };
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
		return errorResult('No workspace folder is currently opened in Hermes-IDE. Please open a folder first.');
	}

	const toolName = normalizeWorkspaceToolName(name);
	if (!WORKSPACE_TOOL_NAMES.has(toolName)) {
		return errorResult(`Unknown tool "${name}". Available tools: ${[...WORKSPACE_TOOL_NAMES].join(', ')}.`);
	}

	const argumentsError = args[HERMES_TOOL_ARGUMENTS_ERROR_KEY];
	if (typeof argumentsError === 'string' && argumentsError) {
		return errorResult(`${toolName} was not run: ${argumentsError} Send the call again with complete arguments. For long file content, write the file in parts: create_file with the first part, then append_file for the rest.`);
	}

	const params = normalizeToolArguments(toolName, args);
	const truncated = params[HERMES_TOOL_TRUNCATED_KEY] === true;
	if (truncated && toolName !== 'create_file' && toolName !== 'append_file') {
		return errorResult(`${toolName} was not run because the call was cut off by the model output limit before it was complete. Send it again with less text.`);
	}

	const mode: HermesExecutionMode = reviewContext?.executionMode ?? 'review';
	if (reviewContext?.readToolsOnly && !READ_TOOL_NAMES.has(toolName)) {
		return errorResult(`Ask mode is active: "${toolName}" is not available. Only list_dir, read_file and search_files can be used. Answer the question, and tell the user to switch to Agent mode if files must be changed or commands run.`);
	}
	if (mode === 'readOnly' && WRITE_TOOL_NAMES.has(toolName)) {
		return errorResult(`Read-Only Mode is active: "${toolName}" is blocked from modifying workspace files.`);
	}
	const env: IToolEnvironment = { root, fileService, bridgeService, mode, context: reviewContext };

	try {
		switch (toolName) {
			case 'list_dir':
				return await listDirectory(env, params);
			case 'read_file':
				return await readFile(env, params);
			case 'create_file':
			case 'append_file':
				return await writeFile(env, params, toolName === 'append_file', truncated);
			case 'edit_file':
				return await editFile(env, params);
			case 'patch_file':
				return await patchFile(env, params);
			case 'delete_file':
				return await deleteFile(env, params);
			case 'rename_file':
				return await renameFile(env, params);
			case 'search_files':
				return await searchFiles(env, params);
			case 'run_command':
				return await runCommand(env, params);
			default:
				return errorResult(`Unknown tool "${name}".`);
		}
	} catch (err) {
		return errorResult(err instanceof Error ? err.message : String(err));
	}
}

async function listDirectory(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	const target = await resolveToolPath(params.path ?? '.', env.root, env.fileService, env.bridgeService);
	const display = target.relPath || '.';
	if (!(await env.fileService.exists(target.uri))) {
		return errorResult(withNote(`Folder not found: ${display}`, target));
	}
	const stat = await env.fileService.resolve(target.uri, { resolveMetadata: true });
	if (!stat.isDirectory) {
		return errorResult(withNote(`${display} is a file, not a folder. Use read_file to read it.`, target));
	}
	const children = [...(stat.children ?? [])].sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
	const maxEntries = 300;
	const lines = children.slice(0, maxEntries).map(c => c.isDirectory ? `[DIR] ${c.name}/` : `[FILE] ${c.name} (${ByteSize.formatSize(c.size)})`);
	if (children.length > maxEntries) {
		lines.push(`… and ${children.length - maxEntries} more entries`);
	}
	const output = children.length > 0
		? `Contents of ${display} (${plural(children.length, 'entry', 'entries')}):\n${lines.join('\n')}`
		: `${display} is an empty folder.`;
	return { output: withNote(output, target) };
}

async function readFile(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	const target = await resolveToolPath(params.path, env.root, env.fileService, env.bridgeService);
	if (!target.relPath) {
		return errorResult('read_file needs the path of a file. Use list_dir to see the workspace root.');
	}
	if (!(await env.fileService.exists(target.uri))) {
		return errorResult(withNote(`File not found: ${target.relPath}. Use list_dir or search_files to find the right path.`, target));
	}
	const stat = await env.fileService.stat(target.uri);
	if (stat.isDirectory) {
		return errorResult(withNote(`${target.relPath} is a folder. Use list_dir to see its contents.`, target));
	}
	if (stat.size > MAX_READ_BYTES) {
		return errorResult(`${target.relPath} is too large to read (${ByteSize.formatSize(stat.size)}). Use search_files, or run_command with tools such as head or grep, to look at parts of it.`);
	}
	const buffer = (await env.fileService.readFile(target.uri)).value;
	if (isBinaryBuffer(buffer)) {
		return errorResult(`${target.relPath} is a binary file and cannot be read as text.`);
	}
	const text = buffer.toString();
	if (!text) {
		return { output: withNote(`${target.relPath} is empty.`, target) };
	}

	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines[lines.length - 1] === '') {
		lines.pop(); // the file ends with a newline
	}
	const total = lines.length;
	const start = asPositiveInteger(params.startLine) ?? 1;
	if (start > total) {
		return errorResult(`${target.relPath} has ${plural(total, 'line')}; startLine ${start} is past the end of the file.`);
	}
	let end = asPositiveInteger(params.endLine);
	const limit = asPositiveInteger(params.limit);
	if (end === undefined && limit !== undefined) {
		end = start + limit - 1;
	}
	end = Math.min(total, end !== undefined && end >= start ? end : start + DEFAULT_READ_LINES - 1);

	// Stay within an output budget: long lines can make even a few hundred lines huge
	const out: string[] = [];
	let chars = 0;
	let last = start - 1;
	for (let lineNumber = start; lineNumber <= end; lineNumber++) {
		let line = `${lineNumber}: ${lines[lineNumber - 1]}`;
		if (out.length > 0 && chars + line.length > MAX_READ_OUTPUT_CHARS) {
			break;
		}
		if (line.length > MAX_READ_OUTPUT_CHARS) {
			line = `${line.slice(0, MAX_READ_OUTPUT_CHARS)} … [line cut off]`;
		}
		out.push(line);
		chars += line.length + 1;
		last = lineNumber;
	}
	const range = last < total
		? `Showing lines ${start}-${last}; call read_file with startLine=${last + 1} to read on.`
		: `Showing lines ${start}-${last} (end of file).`;
	const header = `File: ${target.relPath} (${plural(total, 'line')}, ${ByteSize.formatSize(stat.size)}). ${range} The "N: " line-number prefixes are not part of the file.`;
	return { output: withNote(`${header}\n${out.join('\n')}`, target) };
}

async function writeFile(env: IToolEnvironment, params: Record<string, unknown>, append: boolean, truncated: boolean): Promise<IWorkspaceToolResult> {
	const toolName = append ? 'append_file' : 'create_file';
	const target = await resolveToolPath(params.path, env.root, env.fileService, env.bridgeService);
	if (!target.relPath) {
		return errorResult(`${toolName} needs a file path, for example docs/notes.md.`);
	}
	const content = asFileContent(params.content);
	if (content === undefined) {
		return errorResult(truncated
			? `${toolName} was not run because the call was cut off before any content was received. Send the content in smaller parts.`
			: `${toolName} needs a content parameter with the text to write.`);
	}

	const state = await readFileState(env.fileService, target.uri);
	if (state.kind === 'directory') {
		return errorResult(`${target.relPath} is a folder. Choose a file path.`);
	}
	if (append && state.kind === 'file' && state.text === undefined) {
		return errorResult(`Cannot append to ${target.relPath}: it is a binary file or larger than ${ByteSize.formatSize(MAX_READ_BYTES)}.`);
	}

	const before = state.text ?? '';
	const after = append ? before + content : content;
	const bytes = await writeTextFile(env.fileService, target.uri, after);
	// A file whose previous content is unknown (binary or very large) cannot be reverted, so it is not tracked
	const changes = state.kind === 'missing' || state.text !== undefined
		? trackChange(env, target.relPath, state.kind === 'missing' ? 'create' : 'edit', before, after)
		: [];

	const size = `${plural(countLines(after), 'line')}, ${ByteSize.formatSize(bytes)}`;
	let output = append
		? (state.kind === 'missing'
			? `Created ${target.relPath} with the appended text (${size}).`
			: `Appended ${plural(countLines(content), 'line')} to ${target.relPath}; it now has ${size}.`)
		: (state.kind === 'missing'
			? `Created ${target.relPath} (${size}).`
			: `Replaced the content of ${target.relPath} (${size}).`);
	if (truncated) {
		const tail = after.split('\n').slice(-5).join('\n');
		output += `\nWARNING: the tool call was cut off by the model output limit, so only part of the content arrived. That part was saved. Continue the file with append_file, starting exactly after this text:\n---\n${tail}\n---`;
	}
	return { output: withNote(output, target), changes };
}

interface IReplacement {
	readonly text: string;
	readonly count: number;
}

/**
 * Replaces exact text without `String.replace` pattern semantics (`$&`, `$1`, ...), tolerating line
 * ending differences, line-number prefixes copied from read_file output, and a trailing newline.
 * Returns an error message for the model when the target is missing or ambiguous.
 */
function replaceExactText(text: string, target: string, replacement: string, replaceAll: boolean, label: string): IReplacement | string {
	if (!target) {
		return `${label}: the target text is empty. Give the exact text to replace, or use create_file to rewrite the whole file.`;
	}
	for (const [find, replace] of replacementCandidates(text, target, replacement)) {
		const count = countOccurrences(text, find);
		if (count === 0) {
			continue;
		}
		if (count > 1 && !replaceAll) {
			return `${label}: the target text occurs ${count} times. Include more surrounding lines so that it matches exactly once, or set replaceAll to true.`;
		}
		if (replaceAll) {
			return { text: text.split(find).join(replace), count };
		}
		const index = text.indexOf(find);
		return { text: text.slice(0, index) + replace + text.slice(index + find.length), count: 1 };
	}
	return `${label}: the target text was not found. Read the file again and copy the exact current text, without the "N: " line-number prefixes.`;
}

function replacementCandidates(text: string, target: string, replacement: string): Array<[string, string]> {
	const candidates: Array<[string, string]> = [[target, replacement]];
	if (text.includes('\r\n') && /(?<!\r)\n/.test(target)) {
		candidates.push([target.replace(/\r?\n/g, '\r\n'), replacement.replace(/\r?\n/g, '\r\n')]);
	}
	const lineNumberPrefix = /^\s*\d+: /;
	const targetLines = target.split('\n');
	if (targetLines.some(l => l.trim()) && targetLines.every(l => !l.trim() || lineNumberPrefix.test(l))) {
		const strip = (value: string) => value.split('\n').map(l => l.replace(lineNumberPrefix, '')).join('\n');
		const replacementLines = replacement.split('\n');
		const replacementHasPrefixes = replacementLines.some(l => l.trim()) && replacementLines.every(l => !l.trim() || lineNumberPrefix.test(l));
		candidates.push([strip(target), replacementHasPrefixes ? strip(replacement) : replacement]);
	}
	if (/\r?\n$/.test(target) && /\r?\n$/.test(replacement)) {
		candidates.push([target.replace(/\r?\n$/, ''), replacement.replace(/\r?\n$/, '')]);
	}
	return candidates;
}

function countOccurrences(text: string, find: string): number {
	let count = 0;
	for (let index = text.indexOf(find); index !== -1; index = text.indexOf(find, index + find.length)) {
		count++;
	}
	return count;
}

async function readEditableFile(env: IToolEnvironment, rawPath: unknown, toolName: string): Promise<{ readonly target: IResolvedToolPath; readonly text: string; readonly error?: undefined } | { readonly error: IWorkspaceToolResult }> {
	const target = await resolveToolPath(rawPath, env.root, env.fileService, env.bridgeService);
	if (!target.relPath) {
		return { error: errorResult(`${toolName} needs the path of a file.`) };
	}
	const state = await readFileState(env.fileService, target.uri);
	if (state.kind === 'missing') {
		return { error: errorResult(withNote(`File not found: ${target.relPath}. Use create_file to create a new file.`, target)) };
	}
	if (state.kind === 'directory') {
		return { error: errorResult(`${target.relPath} is a folder, not a file.`) };
	}
	if (state.text === undefined) {
		return { error: errorResult(`Cannot edit ${target.relPath}: it is a binary file or larger than ${ByteSize.formatSize(MAX_READ_BYTES)}.`) };
	}
	return { target, text: state.text };
}

async function saveEditedFile(env: IToolEnvironment, target: IResolvedToolPath, before: string, after: string, summary: string): Promise<IWorkspaceToolResult> {
	if (after === before) {
		return { output: withNote(`No change: ${target.relPath} already has this content.`, target) };
	}
	await writeTextFile(env.fileService, target.uri, after);
	const changes = trackChange(env, target.relPath, 'edit', before, after);
	return { output: withNote(`${summary}; the file now has ${plural(countLines(after), 'line')}.`, target), changes };
}

async function editFile(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	const file = await readEditableFile(env, params.path, 'edit_file');
	if (file.error) {
		return file.error;
	}
	const result = replaceExactText(file.text, asString(params.target), asString(params.replacement), asBoolean(params.replaceAll), `edit_file on ${file.target.relPath}`);
	if (typeof result === 'string') {
		return errorResult(result);
	}
	return saveEditedFile(env, file.target, file.text, result.text, `Edited ${file.target.relPath} (${plural(result.count, 'replacement')})`);
}

async function patchFile(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	let edits = params.edits;
	if (typeof edits === 'string') {
		edits = parseLenientJson(edits);
	}
	if (asRecord(edits)) {
		edits = [edits];
	}
	if (!Array.isArray(edits) || edits.length === 0) {
		return errorResult('patch_file needs edits: a non-empty JSON array of {"target": "...", "replacement": "..."} objects.');
	}
	const file = await readEditableFile(env, params.path, 'patch_file');
	if (file.error) {
		return file.error;
	}
	let text = file.text;
	for (let i = 0; i < edits.length; i++) {
		const edit = asRecord(edits[i]) ?? {};
		const pick = (name: string) => edit[name] ?? (ARGUMENT_ALIASES[name] ?? []).map(alias => edit[alias]).find(value => value !== undefined);
		const result = replaceExactText(text, asString(pick('target')), asString(pick('replacement')), asBoolean(pick('replaceAll')), `Edit ${i + 1} of ${edits.length}`);
		if (typeof result === 'string') {
			return errorResult(`${result} No edits were applied to ${file.target.relPath}.`);
		}
		text = result.text;
	}
	return saveEditedFile(env, file.target, file.text, text, `Applied ${plural(edits.length, 'edit')} to ${file.target.relPath}`);
}

async function deleteFile(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	const target = await resolveToolPath(params.path, env.root, env.fileService, env.bridgeService);
	if (!target.relPath) {
		return errorResult('Cannot delete the workspace root folder.');
	}
	if (!(await env.fileService.exists(target.uri))) {
		return errorResult(withNote(`Not found: ${target.relPath}`, target));
	}

	if (env.context?.requestApproval) {
		const decision = await env.context.requestApproval({
			category: 'delete',
			title: `Delete ${target.relPath}`,
			commandOrOperation: `delete_file: ${target.relPath}`,
			reason: `Agent wants to delete "${target.relPath}".`,
			cwd: env.root.fsPath,
			ruleKey: `delete:${target.relPath}`,
		});
		if (!decision.approved) {
			return errorResult(decision.feedback
				? `Deletion of "${target.relPath}" was rejected by the user. User instruction: ${decision.feedback}`
				: `Deletion of "${target.relPath}" was rejected by the user. Find another approach or ask the user what to do.`);
		}
	}

	const state = await readFileState(env.fileService, target.uri);
	const movedToTrash = await deleteResource(env.fileService, target.uri, state.kind === 'directory');
	const where = movedToTrash ? ' (moved to the trash)' : '';
	if (state.kind === 'directory') {
		return { output: `Deleted the folder ${target.relPath}${where}.` };
	}
	const changes = state.text !== undefined ? trackChange(env, target.relPath, 'delete', state.text, '') : [];
	return { output: withNote(`Deleted ${target.relPath}${where}.`, target), changes };
}

async function renameFile(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	const source = await resolveToolPath(params.oldPath, env.root, env.fileService, env.bridgeService);
	const destination = await resolveToolPath(params.newPath, env.root, env.fileService, env.bridgeService);
	if (!source.relPath || !destination.relPath) {
		return errorResult('rename_file needs oldPath and newPath, both relative to the workspace root.');
	}
	if (!(await env.fileService.exists(source.uri))) {
		return errorResult(withNote(`Source not found: ${source.relPath}`, source));
	}
	if (await env.fileService.exists(destination.uri)) {
		return errorResult(`Destination already exists: ${destination.relPath}. Choose another name or delete it first.`);
	}
	const state = await readFileState(env.fileService, source.uri);
	await env.fileService.move(source.uri, destination.uri, false);
	const changes = state.kind === 'directory' || state.text !== undefined
		? trackChange(env, source.relPath, 'rename', state.text ?? '', state.text ?? '', destination.relPath)
		: [];
	return { output: withNote(`Moved ${source.relPath} to ${destination.relPath}.`, source, destination), changes };
}

async function searchFiles(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	const query = asString(params.query).trim();
	if (!query) {
		return errorResult('search_files needs a query.');
	}
	const start = await resolveToolPath(params.path ?? '.', env.root, env.fileService, env.bridgeService);
	if (!(await env.fileService.exists(start.uri))) {
		return errorResult(withNote(`Not found: ${start.relPath || '.'}`, start));
	}
	const needle = query.toLowerCase();
	const matches: string[] = [];
	const nameMatches: string[] = [];
	let scannedFiles = 0;

	const searchFile = async (resource: URI, name: string, size: number) => {
		const rel = relativePath(env.root, resource) ?? name;
		if (name.toLowerCase().includes(needle) && nameMatches.length < 50) {
			nameMatches.push(rel);
		}
		if (size > MAX_SEARCH_FILE_BYTES) {
			return;
		}
		scannedFiles++;
		try {
			const buffer = (await env.fileService.readFile(resource)).value;
			if (isBinaryBuffer(buffer)) {
				return;
			}
			const lines = buffer.toString().split(/\r?\n/);
			for (let i = 0; i < lines.length && matches.length < MAX_SEARCH_MATCHES; i++) {
				if (lines[i].toLowerCase().includes(needle)) {
					matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
				}
			}
		} catch {
			// unreadable file
		}
	};

	const walk = async (dir: URI, depth: number): Promise<void> => {
		if (depth > 8 || matches.length >= MAX_SEARCH_MATCHES || scannedFiles >= MAX_SEARCH_FILES) {
			return;
		}
		const resolved = await env.fileService.resolve(dir, { resolveMetadata: true }).catch(() => undefined);
		for (const child of resolved?.children ?? []) {
			if (matches.length >= MAX_SEARCH_MATCHES || scannedFiles >= MAX_SEARCH_FILES) {
				return;
			}
			if (child.isSymbolicLink) {
				continue; // may lead outside the workspace
			}
			if (child.isDirectory) {
				if (!IGNORED_DIRS.has(child.name)) {
					await walk(child.resource, depth + 1);
				}
			} else {
				await searchFile(child.resource, child.name, child.size);
			}
		}
	};

	const startStat = await env.fileService.stat(start.uri);
	if (startStat.isDirectory) {
		await walk(start.uri, 0);
	} else {
		await searchFile(start.uri, startStat.name, startStat.size);
	}

	const sections: string[] = [];
	if (nameMatches.length > 0) {
		sections.push(`Files whose name contains "${query}":\n${nameMatches.join('\n')}`);
	}
	if (matches.length > 0) {
		const more = matches.length >= MAX_SEARCH_MATCHES ? ` (first ${MAX_SEARCH_MATCHES} shown)` : '';
		sections.push(`Lines containing "${query}"${more}:\n${matches.join('\n')}`);
	}
	return { output: withNote(sections.length > 0 ? sections.join('\n\n') : `No matches found for "${query}".`, start) };
}

async function runCommand(env: IToolEnvironment, params: Record<string, unknown>): Promise<IWorkspaceToolResult> {
	const command = asString(params.command).trim();
	if (!command) {
		return errorResult('run_command needs a command.');
	}
	const bridgeService = env.bridgeService;
	if (!bridgeService) {
		return errorResult('Command execution is not available in this window.');
	}

	if (env.context?.requestApproval) {
		const rule = extractCommandRule(command);
		const decision = await env.context.requestApproval({
			category: 'command',
			title: rule,
			commandOrOperation: command,
			reason: 'Agent requested terminal command execution in the workspace.',
			cwd: env.root.fsPath,
			ruleKey: rule,
		});
		if (!decision.approved) {
			return errorResult(decision.feedback
				? `Command "${command}" was rejected by the user. User instruction: ${decision.feedback}`
				: `Command "${command}" was rejected by the user. Find another approach or ask the user what to do.`);
		}
	}

	// Commands run in the real workspace. Files they change are tracked for review, or undone in Read-Only Mode.
	const snapshotId = env.mode !== 'autoApply'
		? await bridgeService.createWorkspaceSnapshot(env.root.fsPath).catch(() => undefined)
		: undefined;
	const result = await bridgeService.runCommand(env.root.fsPath, command);

	const parts = [`Exit code: ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}`];
	if (result.stdout.trim()) {
		parts.push(`STDOUT:\n${clipText(result.stdout, MAX_COMMAND_STDOUT_CHARS)}`);
	}
	if (result.stderr.trim()) {
		parts.push(`STDERR:\n${clipText(result.stderr, MAX_COMMAND_STDERR_CHARS)}`);
	}

	const changes: IHermesPendingChange[] = [];
	if (snapshotId) {
		try {
			const captured = await bridgeService.diffWorkspaceSnapshot(snapshotId, env.mode === 'readOnly');
			if (captured.length > 0) {
				const list = captured.map(c => `${c.filePath} (${c.operation})`).join(', ');
				if (env.mode === 'readOnly') {
					parts.push(`Read-Only Mode: the command changed ${plural(captured.length, 'file')} and those changes were undone: ${list}`);
				} else {
					for (const change of captured) {
						changes.push(...trackChange(env, change.filePath, change.operation, change.originalContent, change.proposedContent));
					}
					parts.push(`Files changed by the command: ${list}`);
				}
			}
		} finally {
			bridgeService.disposeWorkspaceSnapshot(snapshotId).catch(() => undefined);
		}
	}
	return { output: parts.join('\n\n'), isError: result.exitCode !== 0, changes };
}
