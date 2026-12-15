/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { HERMES_TOOL_ARGUMENTS_ERROR_KEY, HERMES_TOOL_TRUNCATED_KEY, HermesToolBlockStreamFilter, IHermesToolSchema, parseHermesTextToolCalls, parseLenientJson, parseToolCallArgumentsText } from '../../common/hermesToolProtocol.js';

const TOOLS: IHermesToolSchema[] = [
	{ name: 'create_file', parameters: { properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
	{ name: 'patch_file', parameters: { properties: { path: { type: 'string' }, edits: { type: 'array' } }, required: ['path', 'edits'] } },
];

suite('Hermes tool protocol', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('reads XML style parameters literally, including markup that looks like a closing tag', () => {
		const html = '<p class="a">Say "hi" & </content> stays</p>\n';
		const text = `Saving it.\n<hermes_tool name="create_file">\n<path>docs/index.html</path>\n<content>\n${html}</content>\n</hermes_tool>\nDone.`;
		const result = parseHermesTextToolCalls(text, TOOLS);
		assert.deepStrictEqual(result, {
			calls: [{ name: 'create_file', arguments: { path: 'docs/index.html', content: html } }],
			errors: [],
			text: 'Saving it.\n\nDone.',
		});
	});

	test('marks a block cut off by the output limit as truncated', () => {
		const text = '<hermes_tool name="create_file">\n<path>big.md</path>\n<content>\n# Title\nline one\nline t';
		const result = parseHermesTextToolCalls(text, TOOLS);
		assert.deepStrictEqual(result.calls, [{
			name: 'create_file',
			arguments: { path: 'big.md', content: '# Title\nline one\nline t', [HERMES_TOOL_TRUNCATED_KEY]: true },
		}]);
	});

	test('parses <tool_call> JSON blocks and JSON array parameters', () => {
		const text = '<tool_call>{"name": "patch_file", "arguments": {"path": "a.ts", "edits": [{"target": "x", "replacement": "y"}]}}</tool_call>';
		assert.deepStrictEqual(parseHermesTextToolCalls(text, TOOLS).calls, [{
			name: 'patch_file',
			arguments: { path: 'a.ts', edits: [{ target: 'x', replacement: 'y' }] },
		}]);
	});

	test('repairs hand-written JSON with raw newlines, invalid escapes and trailing commas', () => {
		assert.deepStrictEqual(parseLenientJson('{"path": "a.sh", "content": "echo \\$HOME\nline 2",}'), { path: 'a.sh', content: 'echo \\$HOME\nline 2' });
	});

	test('salvages truncated native tool arguments and reports unusable ones', () => {
		assert.deepStrictEqual({
			truncated: parseToolCallArgumentsText('{"path": "doc.md", "content": "# Doc\\nfirst part', true, TOOLS[0]),
			empty: parseToolCallArgumentsText('', true),
		}, {
			truncated: { path: 'doc.md', content: '# Doc\nfirst part', [HERMES_TOOL_TRUNCATED_KEY]: true },
			empty: { [HERMES_TOOL_ARGUMENTS_ERROR_KEY]: 'The tool call was cut off by the model output limit before any arguments were written.' },
		});
	});

	test('stream filter hides tool blocks split across chunks', () => {
		const filter = new HermesToolBlockStreamFilter();
		const chunks = ['Writing <b>bold</b> now <hermes_', 'tool name="create_file"><path>a</path>', '<content>x</content></hermes_tool> finished'];
		const shown = chunks.map(c => filter.push(c)).join('') + filter.flush();
		assert.strictEqual(shown, 'Writing <b>bold</b> now  finished');
	});
});
