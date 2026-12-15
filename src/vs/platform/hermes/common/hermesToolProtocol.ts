/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Text based ("emulated") tool calling shared by the Electron main process model bridge and the
 * workbench agent loop.
 *
 * Models that cannot use native OpenAI function calling write their tool calls as `<hermes_tool>`
 * blocks inside the reply text. Parameter values use an XML-like layout so large file contents never
 * need JSON escaping, which is what made large documents fail to save: a document full of newlines
 * and quotes almost never survives as a hand-written JSON string. JSON bodies and the
 * `<tool_call>{"name": ..., "arguments": ...}</tool_call>` format used by Hermes/Qwen style models are
 * accepted as well, with a lenient JSON repair pass.
 */

/**
 * Parameter key used to carry an argument parsing problem from the model provider to the tool executor.
 */
export const HERMES_TOOL_ARGUMENTS_ERROR_KEY = '__hermesArgumentsError';

/**
 * Parameter key set when a tool call was cut off by the model output limit and its arguments were
 * salvaged up to the cut. Only tools that can safely use a prefix of their content (creating or
 * appending to a file) accept such a call.
 */
export const HERMES_TOOL_TRUNCATED_KEY = '__hermesTruncated';

/**
 * JSON Schema like description of a tool parameter.
 */
export interface IHermesToolParameterSchema {
	readonly type?: string | readonly string[];
	readonly description?: string;
}

/**
 * Minimal description of a tool, compatible with the `function` member of an OpenAI tool definition.
 */
export interface IHermesToolSchema {
	readonly name: string;
	readonly description?: string;
	readonly parameters?: {
		readonly properties?: Readonly<Record<string, IHermesToolParameterSchema>>;
		readonly required?: readonly string[];
	};
}

/**
 * A tool call recovered from reply text.
 */
export interface IHermesTextToolCall {
	readonly name: string;
	readonly arguments: Record<string, unknown>;
}

/**
 * Result of scanning reply text for tool blocks.
 */
export interface IHermesTextToolParseResult {
	/** Tool calls in order of appearance. */
	readonly calls: IHermesTextToolCall[];
	/** Problems with tool blocks that could not be used, phrased for the model. */
	readonly errors: string[];
	/** The reply text with all tool blocks removed. */
	readonly text: string;
}

const HERMES_TOOL_OPEN_PATTERN = /<hermes_tool\s+name\s*=\s*["']?(?<name>[\w.-]+)["']?\s*>/g;
const HERMES_TOOL_CLOSE = '</hermes_tool>';
const TOOL_CALL_OPEN = '<tool_call>';
const TOOL_CALL_CLOSE = '</tool_call>';

const SINGLE_LINE_PARAMETER_NAMES = new Set(['path', 'oldPath', 'newPath', 'query', 'command', 'file_path', 'name', 'pattern']);

/**
 * Reads the tool schemas out of an OpenAI `tools` request array.
 */
export function toHermesToolSchemas(tools: unknown): IHermesToolSchema[] {
	if (!Array.isArray(tools)) {
		return [];
	}
	const result: IHermesToolSchema[] = [];
	for (const tool of tools) {
		const fn = isPlainObject(tool) && isPlainObject(tool.function) ? tool.function : undefined;
		if (fn && typeof fn.name === 'string' && fn.name) {
			result.push({
				name: fn.name,
				description: typeof fn.description === 'string' ? fn.description : undefined,
				parameters: isPlainObject(fn.parameters) ? fn.parameters as IHermesToolSchema['parameters'] : undefined,
			});
		}
	}
	return result;
}

/**
 * Builds the system prompt section that teaches a model without native function calling how to call tools.
 */
export function buildHermesTextToolInstructions(tools: readonly IHermesToolSchema[]): string {
	if (tools.length === 0) {
		return '';
	}
	const lines: string[] = [
		'# Tool calling',
		'You can act on the user\'s workspace by calling tools. To call a tool, write a tool block in your reply using exactly this format:',
		'',
		'<hermes_tool name="TOOL_NAME">',
		'<PARAMETER_NAME>value</PARAMETER_NAME>',
		'</hermes_tool>',
		'',
		...buildExampleLines(tools),
		'Rules:',
		'- Parameter values are used literally. Do not escape quotes, angle brackets or newlines, and never wrap tool blocks in code fences.',
		'- Write text values directly between the tags. For array or object parameters, write JSON between the tags.',
		'- You may write several tool blocks in one reply. After your tool blocks, stop: the results are sent back to you in the next message.',
		'- Never claim that a file was created or changed until a tool result confirms it.',
		'',
		'Available tools:',
	];
	for (const tool of tools) {
		lines.push(`- ${tool.name}: ${(tool.description ?? '').trim() || 'No description.'}`);
		const properties = tool.parameters?.properties ?? {};
		const required = new Set(tool.parameters?.required ?? []);
		const params = Object.entries(properties).map(([name, schema]) => {
			const type = Array.isArray(schema.type) ? schema.type.join('|') : (schema.type ?? 'string');
			const description = schema.description ? ` - ${schema.description.trim()}` : '';
			return `${name} (${type}${required.has(name) ? ', required' : ''})${description}`;
		});
		if (params.length > 0) {
			lines.push(`  Parameters: ${params.join('; ')}`);
		}
	}
	return lines.join('\n');
}

function buildExampleLines(tools: readonly IHermesToolSchema[]): string[] {
	const writer = tools.find(t => {
		const props = t.parameters?.properties ?? {};
		return props.path !== undefined && props.content !== undefined;
	});
	if (writer) {
		return [
			'Example (writes a file):',
			`<hermes_tool name="${writer.name}">`,
			'<path>docs/notes.md</path>',
			'<content>',
			'# Notes',
			'Any text, code or markup, written exactly as it should appear in the file.',
			'</content>',
			'</hermes_tool>',
			'',
		];
	}
	const first = tools[0];
	const firstParam = Object.keys(first.parameters?.properties ?? {})[0];
	return [
		'Example:',
		`<hermes_tool name="${first.name}">`,
		...(firstParam ? [`<${firstParam}>value</${firstParam}>`] : []),
		'</hermes_tool>',
		'',
	];
}

/**
 * Formats a tool call as a `<hermes_tool>` block, for replaying conversation history to text-only models.
 */
export function formatHermesTextToolCall(name: string, args: Record<string, unknown>): string {
	const lines = [`<hermes_tool name="${name}">`];
	for (const [key, value] of Object.entries(args)) {
		const text = typeof value === 'string' ? value : JSON.stringify(value);
		lines.push(text.includes('\n') ? `<${key}>\n${text}\n</${key}>` : `<${key}>${text}</${key}>`);
	}
	lines.push(HERMES_TOOL_CLOSE);
	return lines.join('\n');
}

/**
 * Finds tool blocks in reply text and parses their arguments.
 * A block that is cut off at the end of the text is treated as truncated output: its arguments are
 * salvaged and marked with {@link HERMES_TOOL_TRUNCATED_KEY}.
 */
export function parseHermesTextToolCalls(text: string, tools?: readonly IHermesToolSchema[]): IHermesTextToolParseResult {
	const calls: IHermesTextToolCall[] = [];
	const errors: string[] = [];
	const kept: string[] = [];
	const schemaByName = new Map((tools ?? []).map(t => [t.name, t]));
	let pos = 0;

	while (pos < text.length) {
		HERMES_TOOL_OPEN_PATTERN.lastIndex = pos;
		const hermesMatch = HERMES_TOOL_OPEN_PATTERN.exec(text);
		const toolCallIndex = text.indexOf(TOOL_CALL_OPEN, pos);
		const hermesIndex = hermesMatch ? hermesMatch.index : -1;
		if (hermesIndex === -1 && toolCallIndex === -1) {
			break;
		}

		if (hermesMatch && (toolCallIndex === -1 || hermesIndex < toolCallIndex)) {
			kept.push(text.slice(pos, hermesIndex));
			const name = hermesMatch.groups?.name ?? '';
			const bodyStart = hermesIndex + hermesMatch[0].length;
			const closeIndex = text.indexOf(HERMES_TOOL_CLOSE, bodyStart);
			const unterminated = closeIndex === -1;
			const body = unterminated ? text.slice(bodyStart) : text.slice(bodyStart, closeIndex);
			pos = unterminated ? text.length : closeIndex + HERMES_TOOL_CLOSE.length;

			const parsed = parseToolBody(body, schemaByName.get(name), unterminated);
			if (parsed.args) {
				calls.push({ name, arguments: parsed.cutOff ? { ...parsed.args, [HERMES_TOOL_TRUNCATED_KEY]: true } : parsed.args });
			} else {
				errors.push(unterminated
					? `The "${name}" tool block was cut off before </hermes_tool>, so it was not executed. Write large content in smaller parts (for example create the file with the first part, then append the rest).`
					: `The arguments of the "${name}" tool block could not be read (${parsed.error}). Use one tag per parameter, for example <path>file.md</path>, with values written literally.`);
			}
			continue;
		}

		kept.push(text.slice(pos, toolCallIndex));
		const bodyStart = toolCallIndex + TOOL_CALL_OPEN.length;
		const closeIndex = text.indexOf(TOOL_CALL_CLOSE, bodyStart);
		const truncated = closeIndex === -1;
		const body = truncated ? text.slice(bodyStart) : text.slice(bodyStart, closeIndex);
		pos = truncated ? text.length : closeIndex + TOOL_CALL_CLOSE.length;
		const call = parseToolCallJson(body, truncated);
		if (call) {
			calls.push(call);
		} else {
			errors.push(truncated
				? 'A <tool_call> block was cut off before </tool_call>, so it was not executed. Write large content in smaller parts.'
				: 'A <tool_call> block could not be read. Use {"name": "...", "arguments": {...}} with valid JSON.');
		}
	}
	kept.push(text.slice(pos));

	return { calls, errors, text: cleanupRemainingText(kept.join('')) };
}

function cleanupRemainingText(text: string): string {
	return text
		// Code fences that only wrapped a tool block are left empty once the block is removed.
		.replace(/```[\w-]*\s*```/g, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/**
 * Parses the body of a `<hermes_tool>` block. `unterminated` means the block had no closing tag;
 * `cutOff` in the result means the arguments themselves were incomplete (output limit reached).
 */
function parseToolBody(body: string, schema: IHermesToolSchema | undefined, unterminated: boolean): { args?: Record<string, unknown>; error?: string; cutOff?: boolean } {
	const trimmed = stripCodeFence(body.trim());
	if (!trimmed) {
		return unterminated ? { error: 'empty' } : { args: {} };
	}
	if (trimmed.startsWith('{')) {
		const complete = parseLenientJson(trimmed);
		if (isPlainObject(complete)) {
			return { args: complete };
		}
		const args = parseToolCallArgumentsText(trimmed, unterminated, schema);
		if (args[HERMES_TOOL_ARGUMENTS_ERROR_KEY] === undefined) {
			const cutOff = args[HERMES_TOOL_TRUNCATED_KEY] === true;
			delete args[HERMES_TOOL_TRUNCATED_KEY];
			return { args, cutOff };
		}
	}
	const xml = parseXmlStyleParameters(trimmed, schema, unterminated);
	if (xml) {
		return { args: xml.args, cutOff: xml.cutOff };
	}
	return { error: trimmed.startsWith('{') ? 'invalid JSON' : 'no parameter tags found' };
}

function parseToolCallJson(body: string, truncated: boolean): IHermesTextToolCall | undefined {
	const trimmed = stripCodeFence(body.trim());
	const value = parseLenientJson(trimmed);
	if (isPlainObject(value) && typeof value.name === 'string' && value.name) {
		let args: unknown = value.arguments ?? value.parameters ?? {};
		if (typeof args === 'string') {
			args = parseLenientJson(args) ?? {};
		}
		return isPlainObject(args) ? { name: value.name, arguments: args } : undefined;
	}
	const nameMatch = /"name"\s*:\s*"(?<name>[^"]+)"/.exec(trimmed);
	const argsMatch = /"(?:arguments|parameters)"\s*:\s*/.exec(trimmed);
	if (!nameMatch?.groups || !argsMatch) {
		return undefined;
	}
	let argsText = trimmed.slice(argsMatch.index + argsMatch[0].length).trim();
	if (!truncated && argsText.endsWith('}')) {
		// Drop the closing brace of the outer {"name": ..., "arguments": {...}} object.
		argsText = argsText.slice(0, -1).trim();
	}
	const args = parseToolCallArgumentsText(argsText, truncated);
	return args[HERMES_TOOL_ARGUMENTS_ERROR_KEY] !== undefined ? undefined : { name: nameMatch.groups.name, arguments: args };
}

/**
 * Parses `<name>value</name>` parameter tags. For each parameter the closing tag is the first one that
 * is followed by another parameter tag or by the end of the block, so values may contain their own
 * closing tag text (for example HTML or XML documents).
 */
function parseXmlStyleParameters(body: string, schema: IHermesToolSchema | undefined, unterminated: boolean): { args: Record<string, unknown>; cutOff: boolean } | undefined {
	const knownNames = schema?.parameters?.properties ? new Set(Object.keys(schema.parameters.properties)) : undefined;
	const result: Record<string, unknown> = {};
	const openPattern = /<(?<name>[A-Za-z_][\w-]*)>/y;
	let pos = 0;
	let found = false;

	const startsWithParameterTag = (rest: string): boolean => {
		const match = /^\s*<(?<name>[A-Za-z_][\w-]*)>/.exec(rest);
		return !!match?.groups && (!knownNames || knownNames.has(match.groups.name));
	};

	while (pos < body.length) {
		while (pos < body.length && /\s/.test(body[pos])) {
			pos++;
		}
		if (pos >= body.length) {
			break;
		}
		openPattern.lastIndex = pos;
		const open = openPattern.exec(body);
		if (!open?.groups) {
			return found ? { args: result, cutOff: false } : undefined;
		}
		const name = open.groups.name;
		const valueStart = pos + open[0].length;
		const closeTag = `</${name}>`;
		let close = -1;
		let lastCandidate = -1;
		for (let idx = body.indexOf(closeTag, valueStart); idx !== -1; idx = body.indexOf(closeTag, idx + closeTag.length)) {
			lastCandidate = idx;
			const rest = body.slice(idx + closeTag.length);
			if (!rest.trim() || startsWithParameterTag(rest)) {
				close = idx;
				break;
			}
		}
		if (close === -1) {
			close = lastCandidate;
		}
		if (close === -1) {
			if (!unterminated) {
				return undefined;
			}
			// The output limit cut this parameter: keep what was written so far.
			result[name] = normalizeParameterValue(name, body.slice(valueStart), schema);
			return { args: result, cutOff: true };
		}
		result[name] = normalizeParameterValue(name, body.slice(valueStart, close), schema);
		found = true;
		pos = close + closeTag.length;
	}
	return found ? { args: result, cutOff: false } : undefined;
}

function normalizeParameterValue(name: string, raw: string, schema: IHermesToolSchema | undefined): unknown {
	let value = raw;
	const cdata = /^\s*<!\[CDATA\[(?<inner>[\s\S]*)\]\]>\s*$/.exec(value);
	if (cdata?.groups) {
		value = cdata.groups.inner;
	}
	const declaredType = schema?.parameters?.properties?.[name]?.type;
	const types = Array.isArray(declaredType) ? declaredType : (declaredType ? [declaredType] : []);
	if (types.some(t => t === 'array' || t === 'object' || t === 'number' || t === 'integer' || t === 'boolean')) {
		const parsed = parseLenientJson(value.trim());
		if (parsed !== undefined) {
			return parsed;
		}
	}
	if (SINGLE_LINE_PARAMETER_NAMES.has(name) || !value.includes('\n')) {
		return SINGLE_LINE_PARAMETER_NAMES.has(name) ? value.trim() : value;
	}
	// Block values are written on their own lines: drop the line break that follows the opening tag.
	return value.replace(/^\r?\n/, '');
}

function stripCodeFence(text: string): string {
	const fenced = /^```[\w-]*\r?\n(?<inner>[\s\S]*?)\r?\n?```$/.exec(text);
	return fenced?.groups ? fenced.groups.inner.trim() : text;
}

/**
 * Parses tool call arguments from a provider. Invalid JSON is repaired where possible (raw control
 * characters and invalid escapes inside strings, trailing commas). If that fails, string values are
 * salvaged key by key. When the call was cut off by the output limit the salvaged arguments are marked
 * with {@link HERMES_TOOL_TRUNCATED_KEY}; when nothing can be recovered the result carries
 * {@link HERMES_TOOL_ARGUMENTS_ERROR_KEY}.
 */
export function parseToolCallArgumentsText(text: string, truncated: boolean, schema?: IHermesToolSchema): Record<string, unknown> {
	if (!text.trim()) {
		return truncated
			? { [HERMES_TOOL_ARGUMENTS_ERROR_KEY]: 'The tool call was cut off by the model output limit before any arguments were written.' }
			: {};
	}
	if (!truncated) {
		const value = parseLenientJson(text);
		if (isPlainObject(value)) {
			return value;
		}
	}
	const salvaged = salvageJsonObject(text, truncated, schema);
	if (salvaged && Object.keys(salvaged).length > 0) {
		return truncated ? { ...salvaged, [HERMES_TOOL_TRUNCATED_KEY]: true } : salvaged;
	}
	return {
		[HERMES_TOOL_ARGUMENTS_ERROR_KEY]: truncated
			? 'The tool call was cut off by the model output limit, so its arguments are incomplete.'
			: 'The tool call arguments are not valid JSON.',
	};
}

/**
 * Parses JSON, repairing the mistakes models commonly make when they write JSON by hand.
 * Returns `undefined` when the text cannot be parsed.
 */
export function parseLenientJson(text: string): unknown {
	const trimmed = stripCodeFence(text.trim());
	if (!trimmed) {
		return undefined;
	}
	try {
		return JSON.parse(trimmed);
	} catch {
		// fall through to the repair pass
	}
	try {
		return JSON.parse(repairJson(trimmed));
	} catch {
		return undefined;
	}
}

/**
 * Escapes raw control characters and invalid escape sequences inside strings and removes trailing commas.
 */
function repairJson(text: string): string {
	let out = '';
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === '\\') {
				const next = text[i + 1];
				if (next !== undefined && '"\\/bfnrtu'.includes(next)) {
					out += ch + next;
					i++;
				} else {
					out += '\\\\';
				}
			} else if (ch === '"') {
				inString = false;
				out += ch;
			} else if (ch === '\n') {
				out += '\\n';
			} else if (ch === '\r') {
				out += '\\r';
			} else if (ch === '\t') {
				out += '\\t';
			} else if (ch.charCodeAt(0) < 0x20) {
				out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
			} else {
				out += ch;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === ',') {
			const rest = text.slice(i + 1).trimStart();
			if (!rest.startsWith('}') && !rest.startsWith(']')) {
				out += ch;
			}
		} else {
			out += ch;
		}
	}
	return out;
}

/**
 * Recovers the top-level string, number and boolean members of a broken JSON object, for example one
 * whose content contains unescaped quotes or that was cut off mid-string. A string value extends to the
 * next `", "key":` boundary of a known key, or to the end of the object for the last key.
 */
function salvageJsonObject(text: string, truncated: boolean, schema?: IHermesToolSchema): Record<string, unknown> | undefined {
	const body = text.trim().replace(/^\{/, '');
	const knownKeys = schema?.parameters?.properties ? Object.keys(schema.parameters.properties) : undefined;
	const keyPattern = /"(?<key>[A-Za-z_][\w-]*)"\s*:\s*/g;
	const members: Array<{ key: string; valueStart: number; keyStart: number }> = [];
	for (let match = keyPattern.exec(body); match; match = keyPattern.exec(body)) {
		const key = match.groups?.key ?? '';
		const isKnown = knownKeys ? knownKeys.includes(key) : true;
		const preceding = body.slice(0, match.index).trimEnd();
		const atBoundary = members.length === 0 ? preceding === '' : preceding.endsWith(',');
		if (isKnown && atBoundary) {
			members.push({ key, keyStart: match.index, valueStart: match.index + match[0].length });
		}
	}
	if (members.length === 0) {
		return undefined;
	}
	const result: Record<string, unknown> = {};
	for (let i = 0; i < members.length; i++) {
		const member = members[i];
		const isLast = i === members.length - 1;
		let raw = body.slice(member.valueStart, isLast ? body.length : members[i + 1].keyStart).trim();
		if (!isLast) {
			raw = raw.replace(/,\s*$/, '');
		} else if (!truncated) {
			raw = raw.replace(/\}\s*$/, '').trimEnd();
		}
		if (raw.startsWith('"')) {
			let inner = raw.slice(1);
			if (!(isLast && truncated) && inner.endsWith('"')) {
				inner = inner.slice(0, -1);
			}
			result[member.key] = unescapeJsonString(inner);
		} else {
			const primitive = parseLenientJson(raw);
			if (primitive !== undefined) {
				result[member.key] = primitive;
			} else if (!(isLast && truncated)) {
				return undefined;
			}
		}
	}
	return result;
}

function unescapeJsonString(value: string): string {
	let out = '';
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (ch !== '\\') {
			out += ch;
			continue;
		}
		const next = value[i + 1];
		if (next === undefined) {
			break; // dangling escape at a truncation point
		}
		i++;
		switch (next) {
			case 'n': out += '\n'; break;
			case 'r': out += '\r'; break;
			case 't': out += '\t'; break;
			case 'b': out += '\b'; break;
			case 'f': out += '\f'; break;
			case 'u': {
				const hex = value.slice(i + 1, i + 5);
				if (/^[0-9a-fA-F]{4}$/.test(hex)) {
					out += String.fromCharCode(parseInt(hex, 16));
					i += 4;
				} else if (i + 1 >= value.length - 3) {
					i = value.length; // incomplete \u escape at a truncation point
				} else {
					out += '\\u';
				}
				break;
			}
			default: out += next; break;
		}
	}
	return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Hides tool blocks from streamed reply text so the chat shows prose instead of raw tool markup.
 * Text that might be the beginning of a tool block is held back until it can be classified.
 */
export class HermesToolBlockStreamFilter {
	private _buffer = '';
	private _closeTag: string | undefined;

	/**
	 * Adds a chunk of streamed text and returns the part that is safe to display.
	 */
	push(chunk: string): string {
		this._buffer += chunk;
		let out = '';
		while (this._buffer) {
			if (this._closeTag) {
				const closeIndex = this._buffer.indexOf(this._closeTag);
				if (closeIndex === -1) {
					return out;
				}
				this._buffer = this._buffer.slice(closeIndex + this._closeTag.length);
				this._closeTag = undefined;
				continue;
			}
			HERMES_TOOL_OPEN_PATTERN.lastIndex = 0;
			const hermesMatch = HERMES_TOOL_OPEN_PATTERN.exec(this._buffer);
			const toolCallIndex = this._buffer.indexOf(TOOL_CALL_OPEN);
			const hermesIndex = hermesMatch ? hermesMatch.index : -1;
			if (hermesIndex === -1 && toolCallIndex === -1) {
				const holdFrom = this.findPossibleTagStart();
				out += this._buffer.slice(0, holdFrom);
				this._buffer = this._buffer.slice(holdFrom);
				return out;
			}
			const useHermes = hermesIndex !== -1 && (toolCallIndex === -1 || hermesIndex < toolCallIndex);
			const start = useHermes ? hermesIndex : toolCallIndex;
			out += this._buffer.slice(0, start);
			this._buffer = this._buffer.slice(start);
			this._closeTag = useHermes ? HERMES_TOOL_CLOSE : TOOL_CALL_CLOSE;
		}
		return out;
	}

	/**
	 * Returns any held back text at the end of the stream. An unterminated tool block is dropped.
	 */
	flush(): string {
		const rest = this._closeTag ? '' : this._buffer;
		this._buffer = '';
		this._closeTag = undefined;
		return rest;
	}

	private findPossibleTagStart(): number {
		const lastOpen = this._buffer.lastIndexOf('<');
		if (lastOpen === -1) {
			return this._buffer.length;
		}
		const tail = this._buffer.slice(lastOpen);
		if (tail.includes('>')) {
			return this._buffer.length;
		}
		const couldStartTag = '<hermes_tool'.startsWith(tail) || tail.startsWith('<hermes_tool') || TOOL_CALL_OPEN.startsWith(tail);
		return couldStartTag ? lastOpen : this._buffer.length;
	}
}
