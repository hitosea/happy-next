import { describe, expect, it } from 'vitest';
import { newestFoldStepIcon, newestFoldTodoProgress, newestRowSnapshot, newestRowSnapshotEntry, rowSnapshot, toolSnapshot, ToolHeadline } from './rowSnapshot';
import { Message, ToolCall } from '@/sync/typesMessage';

function tool(name: string, input: unknown, overrides: Partial<ToolCall> = {}): ToolCall {
    return {
        name,
        state: 'running',
        input,
        createdAt: 0,
        startedAt: 0,
        completedAt: null,
        description: null,
        ...overrides,
    };
}

function toolCall(name: string, input: unknown, overrides: Partial<ToolCall> = {}): Message {
    return { kind: 'tool-call', id: 't1', localId: null, createdAt: 0, tool: tool(name, input, overrides), children: [] };
}

/** A title the registry read out of the call — it says what the step is on its own. */
function named(text: string): ToolHeadline {
    return { text, generic: false };
}

/** A title that is only the registry's name for the tool. */
function generic(text: string): ToolHeadline {
    return { text, generic: true };
}

describe('newestRowSnapshot', () => {
    const headlineOf = (call: ToolCall) => named(String((call.input as { file_path: string }).file_path));
    /** A step the registry can read a name out of. */
    const step = (id: string): Message => ({ ...toolCall('Read', { file_path: `/app/${id}.tsx` }), id });
    /** A row with nothing to say: a notice, not a step. */
    const notice = (id: string): Message => ({ kind: 'agent-event', id, createdAt: 0, event: { type: 'ready' } });
    const rows = (...messages: Message[]) => new Map(messages.map((m) => [m.id, m]));

    it('names the newest hidden step', () => {
        expect(newestRowSnapshot({
            hiddenIds: ['t1', 't2'],
            lineRow: step('line'),
            messageById: rows(step('t1'), step('t2'), step('line')),
            headlineOf,
        })).toBe('/app/t2.tsx');
    });

    it('steps over a hidden row that has nothing to say', () => {
        expect(newestRowSnapshot({
            hiddenIds: ['t1', 'e1'],
            lineRow: step('line'),
            messageById: rows(step('t1'), notice('e1'), step('line')),
            headlineOf,
        })).toBe('/app/t1.tsx');
    });

    it('names the row the line is drawn on when that is the only thing hidden', () => {
        // The turn's first step is the row the line stands on, and the one the reader is watching: with
        // the line's own row left out of its candidates, the line said nothing at all.
        expect(newestRowSnapshot({
            hiddenIds: [],
            lineRow: step('line'),
            messageById: rows(step('line')),
            headlineOf,
        })).toBe('/app/line.tsx');
    });

    it('prefers a step hidden below the line over the row it is drawn on', () => {
        expect(newestRowSnapshot({
            hiddenIds: ['t1'],
            lineRow: step('line'),
            messageById: rows(step('t1'), step('line')),
            headlineOf,
        })).toBe('/app/t1.tsx');
    });

    it('stays blank when nothing it hides has anything to say', () => {
        expect(newestRowSnapshot({
            hiddenIds: ['e1'],
            lineRow: null,
            messageById: rows(notice('e1')),
            headlineOf,
        })).toBeUndefined();
    });
});

describe('newestFoldTodoProgress', () => {
    const todo = (id: string, todos: Array<{ content: string; status: string; stepStatus?: string }>): Message => ({
        ...toolCall('TodoWrite', { todos }),
        id,
    });
    const read = (id: string): Message => ({ ...toolCall('Read', { file_path: `/app/${id}.ts` }), id });
    const rows = (...messages: Message[]) => new Map(messages.map((m) => [m.id, m]));

    it('returns progress from the newest TodoWrite hidden by this fold, even when newer tools follow', () => {
        const t1 = todo('t1', [
            { content: 'A', status: 'in_progress' },
            { content: 'B', status: 'pending' },
        ]);
        const t2 = todo('t2', [
            { content: 'A', status: 'completed' },
            { content: 'B', status: 'in_progress' },
        ]);
        const r1 = read('r1');

        expect(newestFoldTodoProgress({
            hiddenIds: ['t2', 'r1'],
            lineRow: t1,
            messageById: rows(t1, t2, r1),
        })).toBe('1/2');
    });

    it('checks lineRow when TodoWrite is the first step of the fold', () => {
        const t1 = todo('t1', [
            { content: 'A', status: 'completed' },
            { content: 'B', status: 'completed' },
            { content: 'C', status: 'in_progress' },
        ]);
        const r1 = read('r1');

        expect(newestFoldTodoProgress({
            hiddenIds: ['r1'],
            lineRow: t1,
            messageById: rows(t1, r1),
        })).toBe('2/3');
    });

    it('returns undefined when this fold contains no TodoWrite or when its newest TodoWrite cleared the list', () => {
        const r1 = read('r1');
        const r2 = read('r2');
        expect(newestFoldTodoProgress({
            hiddenIds: ['r2'],
            lineRow: r1,
            messageById: rows(r1, r2),
        })).toBeUndefined();

        const t1 = todo('t1', [{ content: 'A', status: 'in_progress' }]);
        const cleared = todo('t2', []);
        expect(newestFoldTodoProgress({
            hiddenIds: ['t2'],
            lineRow: t1,
            messageById: rows(t1, cleared),
        })).toBeUndefined();
    });
});

describe('rowSnapshot', () => {
    it('names a step the way its own row is named', () => {
        expect(rowSnapshot(toolCall('Read', { file_path: '/app/LoginButton.tsx' }), named('/app/LoginButton.tsx')))
            .toBe('/app/LoginButton.tsx');
        expect(rowSnapshot(toolCall('Bash', { command: 'yarn deploy' }), named('Deploy to staging')))
            .toBe('Deploy to staging');
    });

    it('lets the call name itself when the title is only the name of the tool', () => {
        // "Terminal" is the tool's name, not a headline: the command names the step better.
        expect(rowSnapshot(toolCall('Bash', { command: 'yarn deploy --env staging' }), generic('Terminal')))
            .toBe('yarn deploy --env staging');
        expect(rowSnapshot(toolCall('view_image', { path: '/tmp/shot.png' }), generic('View Image')))
            .toBe('/tmp/shot.png');
        // A command is several lines; the first says what it is.
        expect(rowSnapshot(toolCall('Bash', { command: 'yarn test\n--watch' }), generic('Terminal')))
            .toBe('yarn test');
        // The name is kept for a call that has nothing else to say.
        expect(rowSnapshot(toolCall('shell', {}), generic('Terminal'))).toBe('Terminal');
        // So is the agent's own note on the call, which names it outright.
        expect(rowSnapshot(toolCall('Bash', { command: 'yarn deploy' }, { description: 'Deploy to staging' }), generic('Terminal')))
            .toBe('Deploy to staging');
        // A title read out of the call already names it and stands alone.
        expect(rowSnapshot(toolCall('Bash', { command: 'yarn deploy' }), named('Deploy to staging')))
            .toBe('Deploy to staging');
        // TodoWrite names its active step (the numeric progress is shown separately on the fold line).
        expect(rowSnapshot(toolCall('TodoWrite', {
            todos: [
                { content: 'Read code', status: 'completed' },
                { content: 'Update header', status: 'in_progress' },
                { content: 'Run tests', status: 'pending' },
            ],
        }), generic('Todo List'))).toBe('Update header');
        // When all todos are finished, falls back to the registry's tool title.
        expect(rowSnapshot(toolCall('TodoWrite', {
            todos: [
                { content: 'Read code', status: 'completed' },
                { content: 'Run tests', status: 'completed' },
            ],
        }), generic('Todo List'))).toBe('Todo List');
    });

    it('has a step to name even when the title runs long', () => {
        const long = toolSnapshot(tool('Bash', { command: 'yarn deploy' }), named(`Run ${'a'.repeat(400)}`))!;
        expect(long.length).toBeLessThanOrEqual(120);
        expect(long.endsWith('…')).toBe(true);
        // Both parts together are clipped too, not just the title.
        const joined = toolSnapshot(tool('Other', { command: 'y'.repeat(400) }), generic('Terminal'))!;
        expect(joined.length).toBeLessThanOrEqual(120);
        expect(joined.endsWith('…')).toBe(true);
    });

    it('falls back to the call\'s own words when there is no title', () => {
        // The description is what the agent wrote about the call.
        expect(rowSnapshot(toolCall('Bash', {}, { description: 'Deploy to staging' })))
            .toBe('Deploy to staging');
        // With nothing said at all, the input still says what it is working on.
        expect(rowSnapshot(toolCall('Read', { file_path: '/app/LoginButton.tsx' })))
            .toBe('Read /app/LoginButton.tsx');
        expect(rowSnapshot(toolCall('Grep', { pattern: 'borderRadius' })))
            .toBe('Grep borderRadius');
        expect(rowSnapshot(toolCall('Bash', {}))).toBe('Bash');
    });

    it('keeps a command to its first line', () => {
        expect(rowSnapshot(toolCall('Bash', { command: 'yarn test login\n--verbose\n--watch' })))
            .toBe('Bash yarn test login');
    });

    it('ignores a subject field that is not a usable string', () => {
        expect(rowSnapshot(toolCall('Edit', { file_path: '   ', path: '/app/a.ts' })))
            .toBe('Edit /app/a.ts');
    });

    it('takes the first line of agent text', () => {
        const message: Message = {
            kind: 'agent-text', id: 'a1', localId: null, createdAt: 0,
            text: '\n\n找到了，圆角写死在样式表里。\n后面还有一段。',
        };
        expect(rowSnapshot(message)).toBe('找到了，圆角写死在样式表里。');
    });

    it('has nothing for a row that is not a step', () => {
        const message: Message = { kind: 'user-text', id: 'u1', localId: null, createdAt: 0, text: 'hi' };
        expect(rowSnapshot(message)).toBeNull();
        expect(rowSnapshot({ kind: 'agent-text', id: 'a1', localId: null, createdAt: 0, text: '   ' })).toBeNull();
    });

    it('keeps a long subject readable rather than cutting it mid-word silently', () => {
        const long = 'x'.repeat(400);
        const snapshot = rowSnapshot(toolCall('Bash', { command: long }))!;
        expect(snapshot.length).toBeLessThanOrEqual(120);
        expect(snapshot.endsWith('…')).toBe(true);
    });
});

describe('newestRowSnapshotEntry and newestFoldStepIcon', () => {
    const headlineOf = (call: ToolCall) => named(String((call.input as { file_path?: string }).file_path ?? call.name));
    const read = (id: string): Message => ({ ...toolCall('Read', { file_path: `/app/${id}.ts` }), id });
    const edit = (id: string): Message => ({ ...toolCall('Edit', { file_path: `/app/${id}.ts` }), id });
    const narration = (id: string, text: string): Message => ({ kind: 'agent-text', id, localId: null, createdAt: 0, text });
    const thinking = (id: string, text: string): Message => ({ kind: 'agent-text', id, localId: null, createdAt: 0, text, isThinking: true });
    const notice = (id: string): Message => ({ kind: 'agent-event', id, createdAt: 0, event: { type: 'ready' } });
    const rows = (...messages: Message[]) => new Map(messages.map((m) => [m.id, m]));

    it('returns the winning tool alongside the snapshot text when the newest row is a tool call', () => {
        const r1 = read('r1');
        const e1 = edit('e1');
        const entry = newestRowSnapshotEntry({
            hiddenIds: ['e1'],
            lineRow: r1,
            messageById: rows(r1, e1),
            headlineOf,
        });
        expect(entry?.text).toBe('/app/e1.ts');
        expect(entry?.tool).toBe(e1.kind === 'tool-call' ? e1.tool : undefined);
    });

    it('marks thinking snapshot entries so they wear the bulb icon, while plain narration omits icon metadata', () => {
        const r1 = read('r1');
        const thought = thinking('th1', '正在分析布局抖动原因');
        const note = narration('n1', '先看一眼组件代码');

        expect(newestRowSnapshotEntry({
            hiddenIds: ['th1'],
            lineRow: r1,
            messageById: rows(r1, thought),
            headlineOf,
        })).toEqual({ text: '正在分析布局抖动原因', thinking: true });

        expect(newestRowSnapshotEntry({
            hiddenIds: ['n1'],
            lineRow: r1,
            messageById: rows(r1, note),
            headlineOf,
        })).toEqual({ text: '先看一眼组件代码' });
    });

    it('picks the newest tool call or thinking step in the fold, stepping over notices and falling back to lineRow', () => {
        const r1 = read('r1');
        const e1 = edit('e1');
        const thought = thinking('th1', '思考中');
        const evt = notice('ev1');

        expect(newestFoldStepIcon({
            hiddenIds: ['e1', 'ev1'],
            lineRow: r1,
            messageById: rows(r1, e1, evt),
        })).toEqual({ tool: e1.kind === 'tool-call' ? e1.tool : undefined, thinking: false });

        expect(newestFoldStepIcon({
            hiddenIds: ['e1', 'th1'],
            lineRow: r1,
            messageById: rows(r1, e1, thought),
        })).toEqual({ thinking: true });

        expect(newestFoldStepIcon({
            hiddenIds: ['ev1'],
            lineRow: thinking('th0', '纯思考'),
            messageById: rows(evt),
        })).toEqual({ thinking: true });

        expect(newestFoldStepIcon({
            hiddenIds: ['ev1'],
            lineRow: notice('ev0'),
            messageById: rows(evt),
        })).toEqual({ thinking: false });
    });
});
