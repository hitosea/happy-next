import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    trimAcpToolResultOutput,
    trimEditPermissionOptions,
    trimToolResultContent,
    trimToolUseInput,
    trimToolUseResult,
} from './trimToolUseResult';

// Mock diffStore to avoid file I/O
vi.mock('../modules/common/diffStore', () => ({
    saveDiffRecords: vi.fn(),
}));
import { saveDiffRecords } from '../modules/common/diffStore';

vi.mock('../modules/common/toolOutputStore', () => ({
    saveToolOutputRecord: vi.fn(),
}));
import { saveToolOutputRecord } from '../modules/common/toolOutputStore';

describe('trimToolUseResult', () => {
    const mockSaveToolOutput = saveToolOutputRecord as ReturnType<typeof vi.fn>;

    beforeEach(() => {
        mockSaveToolOutput.mockClear();
    });

    it('returns null/undefined unchanged', () => {
        expect(trimToolUseResult('Read', null)).toBeNull();
        expect(trimToolUseResult('Read', undefined)).toBeUndefined();
    });

    describe('Edit/MultiEdit/Write — removes originalFile', () => {
        const editResult = {
            filePath: '/src/app.ts',
            oldString: 'const a = 1',
            newString: 'const a = 2',
            originalFile: 'x'.repeat(100_000),
            structuredPatch: [{ oldStart: 1, newStart: 1 }],
            userModified: false,
            replaceAll: false,
        };

        for (const tool of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']) {
            it(`${tool}: removes originalFile, keeps other fields`, () => {
                const trimmed = trimToolUseResult(tool, editResult) as any;
                expect(trimmed.originalFile).toBeUndefined();
                expect(trimmed.filePath).toBe('/src/app.ts');
                expect(trimmed.oldString).toBe('const a = 1');
                expect(trimmed.newString).toBe('const a = 2');
                expect(trimmed.structuredPatch).toEqual([{ oldStart: 1, newStart: 1 }]);
            });
        }
    });

    describe('Read — strips file content, keeps metadata', () => {
        it('object with file.content', () => {
            const result = {
                type: 'text',
                file: {
                    filePath: '/src/app.ts',
                    content: 'x'.repeat(50_000),
                    numLines: 200,
                    startLine: 1,
                    totalLines: 200,
                },
            };
            const trimmed = trimToolUseResult('Read', result) as any;
            expect(trimmed.type).toBe('text');
            expect(trimmed.file.filePath).toBe('/src/app.ts');
            expect(trimmed.file.numLines).toBe(200);
            expect(trimmed.file.totalLines).toBe(200);
            expect(trimmed.file.content).toBeUndefined();
        });

        it('stores full result and tags trimmed output when session metadata is provided', () => {
            const result = {
                type: 'text',
                file: {
                    filePath: '/src/app.ts',
                    content: 'x'.repeat(50_000),
                    numLines: 200,
                    startLine: 1,
                    totalLines: 200,
                },
            };
            const trimmed = trimToolUseResult('Read', result, 'session-1', 'call-read') as any;

            expect(trimmed).toEqual({
                type: 'text',
                file: {
                    filePath: '/src/app.ts',
                    numLines: 200,
                    startLine: 1,
                    totalLines: 200,
                },
                _outputTrimmed: true,
                _callId: 'call-read',
                _toolResultKind: 'text',
            });
            expect(mockSaveToolOutput).toHaveBeenCalledOnce();
        });

        it('object without file field', () => {
            const result = { type: 'image' };
            const trimmed = trimToolUseResult('Read', result) as any;
            expect(trimmed).toEqual({ type: 'image' });
        });
    });

    describe('Grep — removes content, keeps metadata', () => {
        it('removes match content', () => {
            const result = {
                content: 'line1\nline2\nline3',
                filenames: ['a.ts', 'b.ts'],
                numFiles: 2,
                numLines: 3,
                mode: 'content',
            };
            const trimmed = trimToolUseResult('Grep', result) as any;
            expect(trimmed.content).toBeUndefined();
            expect(trimmed.filenames).toEqual(['a.ts', 'b.ts']);
            expect(trimmed.numFiles).toBe(2);
            expect(trimmed.numLines).toBe(3);
        });

        it('stores full result and tags trimmed output when session metadata is provided', () => {
            const result = {
                content: 'line1\nline2\nline3',
                filenames: ['a.ts', 'b.ts'],
                numFiles: 2,
                numLines: 3,
                mode: 'content',
            };
            const trimmed = trimToolUseResult('Grep', result, 'session-1', 'call-grep') as any;

            expect(trimmed).toEqual({
                filenames: ['a.ts', 'b.ts'],
                numFiles: 2,
                numLines: 3,
                mode: 'content',
                _outputTrimmed: true,
                _callId: 'call-grep',
                _toolResultKind: 'text',
            });
            expect(mockSaveToolOutput).toHaveBeenCalledOnce();
        });
    });

    describe('Glob — removes filenames, keeps numFiles', () => {
        it('computes numFiles from filenames array', () => {
            const result = {
                filenames: ['a.ts', 'b.ts', 'c.ts'],
                truncated: false,
                durationMs: 12,
            };
            const trimmed = trimToolUseResult('Glob', result) as any;
            expect(trimmed.filenames).toBeUndefined();
            expect(trimmed.numFiles).toBe(3);
            expect(trimmed.truncated).toBe(false);
        });
    });

    describe('LS — fully trimmed (string and object)', () => {
        it('trims string toolUseResult', () => {
            const listing = '/src\n  app.ts\n  index.ts\n';
            expect(trimToolUseResult('LS', listing)).toEqual({});
        });

        it('trims object toolUseResult', () => {
            expect(trimToolUseResult('LS', { files: ['a', 'b'] })).toEqual({});
        });

        it('stores full result and returns a loadable marker when session metadata is provided', () => {
            const trimmed = trimToolUseResult('LS', '/src\n  app.ts\n', 'session-1', 'call-ls');

            expect(trimmed).toEqual({
                _outputTrimmed: true,
                _callId: 'call-ls',
                _toolResultKind: 'text',
            });
            expect(mockSaveToolOutput).toHaveBeenCalledOnce();
        });
    });

    describe('Task / Agent — removes content and prompt', () => {
        it('trims Agent (the newer name of Task) the same way', () => {
            const trimmed = trimToolUseResult('Agent', { content: 'x'.repeat(50_000), prompt: 'Do something', status: 'completed' }) as any;
            expect(trimmed).toEqual({ status: 'completed' });
        });

        it('keeps metadata', () => {
            const result = {
                content: 'x'.repeat(50_000),
                prompt: 'Do something',
                status: 'completed',
                usage: { input: 100, output: 200 },
                agentId: 'abc123',
                totalDurationMs: 5000,
            };
            const trimmed = trimToolUseResult('Task', result) as any;
            expect(trimmed.content).toBeUndefined();
            expect(trimmed.prompt).toBeUndefined();
            expect(trimmed.status).toBe('completed');
            expect(trimmed.usage).toEqual({ input: 100, output: 200 });
            expect(trimmed.agentId).toBe('abc123');
        });
    });

    describe('Fully trimmable tools (string and object)', () => {
        for (const tool of ['WebFetch', 'ToolSearch', 'Skill', 'EnterPlanMode', 'enter_plan_mode']) {
            it(`${tool}: trims string to {}`, () => {
                expect(trimToolUseResult(tool, 'some long string result')).toEqual({});
            });
            it(`${tool}: trims object to {}`, () => {
                expect(trimToolUseResult(tool, { data: 'x' })).toEqual({});
            });
        }
    });

    describe('WebSearch — keeps query only', () => {
        it('trims object', () => {
            const result = { query: 'test', results: [{ url: 'x' }] };
            expect(trimToolUseResult('WebSearch', result)).toEqual({ query: 'test' });
        });

        it('stores full result and tags trimmed output when session metadata is provided', () => {
            const result = { query: 'test', results: [{ url: 'x' }] };
            const trimmed = trimToolUseResult('WebSearch', result, 'session-1', 'call-web-search');

            expect(trimmed).toEqual({
                query: 'test',
                _outputTrimmed: true,
                _callId: 'call-web-search',
                _toolResultKind: 'structured',
            });
            expect(mockSaveToolOutput).toHaveBeenCalledOnce();
        });
    });

    describe('Bash/TodoWrite — kept as-is', () => {
        it('Bash object unchanged', () => {
            const result = { stdout: 'hello', stderr: '', interrupted: false };
            expect(trimToolUseResult('Bash', result)).toBe(result);
        });

        it('Bash string unchanged', () => {
            expect(trimToolUseResult('Bash', 'error output')).toBe('error output');
        });

        it('TodoWrite unchanged', () => {
            const result = { newTodos: [{ content: 'a', status: 'pending' }] };
            expect(trimToolUseResult('TodoWrite', result)).toBe(result);
        });
    });

    describe('Unknown/MCP tools — kept as-is', () => {
        it('passes through unknown tool', () => {
            const result = { data: 'some mcp result' };
            expect(trimToolUseResult('mcp__slack__send', result)).toBe(result);
        });

        it('does not store output for excluded tools', () => {
            const result = { stdout: 'hello', stderr: '' };
            const trimmed = trimToolUseResult('Bash', result, 'session-1', 'call-bash');

            expect(trimmed).toBe(result);
            expect(mockSaveToolOutput).not.toHaveBeenCalled();
        });
    });
});

describe('trimToolResultContent', () => {
    it('passes through non-trimmable tools', () => {
        const long = 'x'.repeat(1000);
        expect(trimToolResultContent('Bash', long)).toBe(long);
        expect(trimToolResultContent('Edit', long)).toBe(long);
        expect(trimToolResultContent('TodoWrite', long)).toBe(long);
    });

    it('trims long string for trimmable tools', () => {
        const long = 'x'.repeat(1000);
        expect(trimToolResultContent('Read', long)).toBe('[trimmed]');
        expect(trimToolResultContent('Grep', long)).toBe('[trimmed]');
        expect(trimToolResultContent('Glob', long)).toBe('[trimmed]');
        expect(trimToolResultContent('LS', long)).toBe('[trimmed]');
        expect(trimToolResultContent('Task', long)).toBe('[trimmed]');
    });

    it('keeps short string even for trimmable tools', () => {
        expect(trimToolResultContent('Read', 'short')).toBe('short');
    });

    it('trims image blocks for trimmable tools', () => {
        const arr = [{ type: 'image', source: { type: 'base64', data: 'iVBOR', media_type: 'image/png' } }];
        expect(trimToolResultContent('Read', arr)).toBe('[trimmed]');
        expect(trimToolResultContent('mcp__playwright__browser_take_screenshot', arr)).toBe(arr);
    });

    it('trims PDF document blocks for trimmable tools', () => {
        const arr = [
            { type: 'text', text: 'PDF file read: /tmp/a.pdf (385 bytes)' },
            { type: 'document', source: { type: 'base64', data: 'JVBER', media_type: 'application/pdf' } },
        ];
        expect(trimToolResultContent('Read', arr)).toBe('[trimmed]');
    });

    it('trims array content with large total text', () => {
        const arr = [
            { type: 'text', text: 'x'.repeat(300) },
            { type: 'text', text: 'y'.repeat(300) },
        ];
        expect(trimToolResultContent('Read', arr)).toBe('[trimmed]');
    });

    it('keeps array content with small total text', () => {
        const arr = [{ type: 'text', text: 'hello' }];
        expect(trimToolResultContent('Read', arr)).toBe(arr);
    });

    it('keeps non-string/non-array content', () => {
        expect(trimToolResultContent('Read', 42)).toBe(42);
        expect(trimToolResultContent('Read', { foo: 'bar' })).toEqual({ foo: 'bar' });
    });
});

describe('trimToolUseInput', () => {
    const mockSave = saveDiffRecords as ReturnType<typeof vi.fn>;

    beforeEach(() => {
        mockSave.mockClear();
    });

    describe('edit (ACP)', () => {
        const trim = (input: unknown) => trimToolUseInput({ type: 'tool_use', id: 'call-1', name: 'edit', input }, 'session-1');

        it('trims Qoder\'s edit, keeping its note on the call', () => {
            const result = trim({ file_path: '/src/a.ts', old_string: 'a', new_string: 'b', description: 'Edit /src/a.ts', locations: [{ path: '/src/a.ts' }] });
            expect(result).toEqual({ type: 'tool_use', id: 'call-1', name: 'edit', input: { file_path: '/src/a.ts', _trimmed: true, callId: 'call-1', additions: 1, deletions: 1, description: 'Edit /src/a.ts' } });
            expect(JSON.parse(mockSave.mock.calls[0][1][0].diff)).toEqual({ oldString: 'a', newString: 'b' });
        });

        it('reads a new file\'s content and Gemini\'s nested fields', () => {
            expect(trim({ file_path: '/src/new.ts', content: 'x\ny\n' }).input).toMatchObject({ file_path: '/src/new.ts', additions: 2, deletions: 0 });
            expect(trim({ toolCall: { content: [{ path: '/src/g.ts', oldText: 'a', newText: 'b' }] } }).input).toMatchObject({ file_path: '/src/g.ts', _trimmed: true });
            expect(trim({ input: [{ path: '/src/h.ts', oldText: '', newText: 'c' }] }).input).toMatchObject({ file_path: '/src/h.ts', additions: 1 });
        });

        it('leaves an edit without its text as it is', () => {
            const input = { description: 'Edit /src/a.ts', locations: [{ path: '/src/a.ts' }] };
            expect(trim(input).input).toBe(input);
            expect(mockSave).not.toHaveBeenCalled();
        });
    });

    describe('Edit', () => {
        it('trims input and saves to diffStore', () => {
            const block = {
                type: 'tool_use',
                id: 'call-123',
                name: 'Edit',
                input: {
                    file_path: '/src/app.ts',
                    old_string: 'const a = 1',
                    new_string: 'const a = 2',
                    replace_all: false,
                },
            };
            const result = trimToolUseInput(block, 'session-1');
            expect(result.input).toEqual({
                file_path: '/src/app.ts',
                _trimmed: true,
                callId: 'call-123',
                additions: 1,
                deletions: 1,
            });
            expect(result.input.old_string).toBeUndefined();
            expect(result.input.new_string).toBeUndefined();
            expect(mockSave).toHaveBeenCalledOnce();
            const records = mockSave.mock.calls[0][1];
            expect(records).toHaveLength(1);
            expect(records[0].callId).toBe('call-123');
            expect(records[0].agent).toBe('claude');
            expect(records[0].filePath).toBe('/src/app.ts');
            expect(JSON.parse(records[0].diff)).toEqual({
                oldString: 'const a = 1',
                newString: 'const a = 2',
            });
        });

        it('computes accurate additions/deletions via LCS diff', () => {
            const block = {
                type: 'tool_use',
                id: 'call-lcs',
                name: 'Edit',
                input: {
                    file_path: '/src/app.ts',
                    // 3 lines, only middle line changed
                    old_string: 'a\nb\nc',
                    new_string: 'a\nx\nc',
                },
            };
            const result = trimToolUseInput(block, 'session-lcs');
            // LCS = 2 (a, c unchanged), so additions=1, deletions=1
            expect(result.input.additions).toBe(1);
            expect(result.input.deletions).toBe(1);
        });

        it('handles trailing newline without off-by-one', () => {
            const block = {
                type: 'tool_use',
                id: 'call-trail',
                name: 'Edit',
                input: {
                    file_path: '/src/app.ts',
                    old_string: 'a\nb\n',
                    new_string: 'a\nx\n',
                },
            };
            const result = trimToolUseInput(block, 'session-trail');
            expect(result.input.additions).toBe(1);
            expect(result.input.deletions).toBe(1);
        });

        it('returns block unchanged if no file_path', () => {
            const block = {
                type: 'tool_use',
                id: 'call-123',
                name: 'Edit',
                input: { old_string: 'x', new_string: 'y' },
            };
            expect(trimToolUseInput(block, 'session-1')).toBe(block);
            expect(mockSave).not.toHaveBeenCalled();
        });
    });

    describe('Write', () => {
        it('trims input and saves content as newString', () => {
            const block = {
                type: 'tool_use',
                id: 'call-456',
                name: 'Write',
                input: {
                    file_path: '/src/new.ts',
                    content: 'export const x = 1;',
                },
            };
            const result = trimToolUseInput(block, 'session-2');
            expect(result.input).toEqual({
                file_path: '/src/new.ts',
                _trimmed: true,
                callId: 'call-456',
                additions: 1,
                deletions: 0,
            });
            expect(result.input.content).toBeUndefined();
            const records = mockSave.mock.calls[0][1];
            expect(JSON.parse(records[0].diff)).toEqual({
                oldString: '',
                newString: 'export const x = 1;',
            });
        });

        it('handles trailing newline without off-by-one', () => {
            const block = {
                type: 'tool_use',
                id: 'call-write-trail',
                name: 'Write',
                input: {
                    file_path: '/src/new.ts',
                    content: 'line1\nline2\n',
                },
            };
            const result = trimToolUseInput(block, 'session-write-trail');
            // "line1\nline2\n" → strip trailing \n → "line1\nline2" → 2 lines
            expect(result.input.additions).toBe(2);
            expect(result.input.deletions).toBe(0);
        });
    });

    describe('MultiEdit', () => {
        it('trims input and saves each edit as separate record', () => {
            const block = {
                type: 'tool_use',
                id: 'call-789',
                name: 'MultiEdit',
                input: {
                    file_path: '/src/app.ts',
                    edits: [
                        { old_string: 'a', new_string: 'b' },
                        { old_string: 'c', new_string: 'd' },
                    ],
                },
            };
            const result = trimToolUseInput(block, 'session-3');
            expect(result.input).toEqual({
                file_path: '/src/app.ts',
                _trimmed: true,
                callId: 'call-789',
                editCount: 2,
                additions: 2,
                deletions: 2,
            });
            expect(result.input.edits).toBeUndefined();
            const records = mockSave.mock.calls[0][1];
            expect(records).toHaveLength(2);
            expect(records[0].filePath).toBe('/src/app.ts#edit-0');
            expect(records[1].filePath).toBe('/src/app.ts#edit-1');
            expect(JSON.parse(records[0].diff)).toEqual({ oldString: 'a', newString: 'b' });
            expect(JSON.parse(records[1].diff)).toEqual({ oldString: 'c', newString: 'd' });
        });

        it('returns block unchanged if edits array is empty', () => {
            const block = {
                type: 'tool_use',
                id: 'call-789',
                name: 'MultiEdit',
                input: { file_path: '/src/app.ts', edits: [] },
            };
            expect(trimToolUseInput(block, 'session-3')).toBe(block);
        });
    });

    describe('other tools', () => {
        it('returns block unchanged for Bash', () => {
            const block = {
                type: 'tool_use',
                id: 'call-000',
                name: 'Bash',
                input: { command: 'ls' },
            };
            expect(trimToolUseInput(block, 'session-1')).toBe(block);
            expect(mockSave).not.toHaveBeenCalled();
        });

        it('returns block unchanged for Read', () => {
            const block = {
                type: 'tool_use',
                id: 'call-001',
                name: 'Read',
                input: { file_path: '/src/app.ts' },
            };
            expect(trimToolUseInput(block, 'session-1')).toBe(block);
        });
    });
});

describe('trimEditPermissionOptions', () => {
    const mockSave = vi.mocked(saveDiffRecords);

    beforeEach(() => {
        mockSave.mockClear();
    });

    it('trims Edit permission options, strips duplicated toolCall payload, and saves diff', () => {
        const options = {
            permissionId: 'call-1',
            toolCallId: 'call-1',
            toolName: 'Edit',
            options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
            toolCall: {
                toolCallId: 'call-1',
                kind: 'edit',
                content: [{ type: 'diff', path: '/src/a.ts', oldText: 'old', newText: 'new' }],
                rawInput: { Path: '/src/a.ts', Target: 'old', Replacement: 'new' },
            },
            input: { file_path: '/src/a.ts', old_string: 'old', new_string: 'new' },
        };

        const trimmed = trimEditPermissionOptions('Edit', 'call-1', options, 'session-1') as Record<string, unknown>;
        expect(trimmed).not.toHaveProperty('toolCall');
        expect(trimmed.input).toEqual({
            file_path: '/src/a.ts',
            _trimmed: true,
            callId: 'call-1',
            additions: 1,
            deletions: 1,
        });
        expect(mockSave).toHaveBeenCalledTimes(1);
    });

    it('extracts nested Gemini toolCall.content diff when options.input is empty', () => {
        const options = {
            permissionId: 'call-2',
            toolName: 'edit',
            input: {},
            toolCall: {
                content: [{ path: '/src/g.ts', oldText: 'a\nb', newText: 'a\nc' }],
            },
        };

        const trimmed = trimEditPermissionOptions('edit', 'call-2', options, 'session-1') as Record<string, unknown>;
        expect(trimmed).not.toHaveProperty('toolCall');
        expect(trimmed.input).toEqual({
            file_path: '/src/g.ts',
            _trimmed: true,
            callId: 'call-2',
            additions: 1,
            deletions: 1,
        });
        expect(mockSave).toHaveBeenCalledTimes(1);
    });

    it('leaves non-edit permission options untouched', () => {
        const options = { input: { command: 'git status' }, toolCall: { kind: 'execute' } };
        expect(trimEditPermissionOptions('Bash', 'call-3', options, 'session-1')).toBe(options);
        expect(mockSave).not.toHaveBeenCalled();
    });
});

describe('trimAcpToolResultOutput', () => {
    it('strips ACP full-file diff array for Edit/Write/edit results', () => {
        const output = [
            {
                type: 'diff',
                path: '/src/a.ts',
                oldText: 'full old file content...',
                newText: 'full new file content...',
            },
        ];
        expect(trimAcpToolResultOutput('Edit', output)).toEqual({});
        expect(trimAcpToolResultOutput('Write', output)).toEqual({});
        expect(trimAcpToolResultOutput('edit', output)).toEqual({});
    });

    it('preserves error payloads and non-edit tool results', () => {
        const err = { error: 'Target not found', status: 'failed' };
        expect(trimAcpToolResultOutput('Edit', err)).toBe(err);
        const diffArr = [{ type: 'diff', path: '/src/a.ts', oldText: 'a', newText: 'b' }];
        expect(trimAcpToolResultOutput('Edit', diffArr, true)).toBe(diffArr);
        expect(trimAcpToolResultOutput('Bash', diffArr)).toBe(diffArr);
    });
});
