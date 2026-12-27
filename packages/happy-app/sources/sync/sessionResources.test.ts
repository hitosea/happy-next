import { describe, expect, it } from 'vitest';
import type { NormalizedMessage } from './typesRaw';
import { messageResources, peekSessionResources, subscribeSessionResources, type ResourcePageRow, type ResourcePageSource, type SeqRange, type SessionResourcesState } from './sessionResources';

const image = { path: '/tmp/a.png', name: 'a.png', size: 10, image: { width: 1, height: 1 }, thumbnail: true, version: 'v1' };
const zip = { path: '/tmp/b.zip', name: 'b.zip', size: 10, version: 'v1' };

function agent(id: string, content: any[], extra: Partial<NormalizedMessage> = {}): NormalizedMessage {
    return { id, localId: null, createdAt: 1, isSidechain: false, role: 'agent', content, ...extra } as NormalizedMessage;
}

describe('messageResources', () => {
    it('sorts what an agent message carries into its kinds', () => {
        const message = agent('m1', [
            { type: 'tool-call', id: 'c1', name: 'mcp__happy__send_file', input: { _files: [image, zip] } },
            { type: 'tool-call', id: 'c2', name: 'mcp__happy__preview_html', input: { html: '<p/>', title: 'Report' } },
            { type: 'tool-call', id: 'c3', name: 'Read', input: { file_path: '/tmp/c.png' } },
            { type: 'tool-call', id: 'c4', name: 'Read', input: { file_path: '/tmp/c.ts' } },
        ], { meta: { sharedImages: [{ ...image, src: '/tmp/a.png' }] } } as any);
        expect(messageResources(message, 5).map((r) => [r.kind, r.key])).toEqual([
            ['image', 'm1:embed:/tmp/a.png'],
            ['image', 'm1:send:c1:/tmp/a.png'],
            ['file', 'm1:send:c1:/tmp/b.zip'],
            ['preview', 'm1:preview:c2'],
            ['read', 'read:c3'],
        ]);
    });

    it('lists a user message\'s uploads and attachments, and nothing from a sidechain', () => {
        const user = {
            id: 'u1', localId: 'l1', createdAt: 1, isSidechain: false, role: 'user',
            content: { type: 'mixed', text: '', images: [{ url: 'https://x/y.png', width: 1, height: 1, mimeType: 'image/png' }] },
            meta: { attachments: [{ name: 'n.txt', path: '/n.txt', size: 1 }] },
        } as NormalizedMessage;
        expect(messageResources(user, 1).map((r) => r.kind)).toEqual(['image', 'file']);
        expect(messageResources(agent('s', [{ type: 'tool-call', id: 'x', name: 'Read', input: { file_path: '/a.png' } }], { isSidechain: true }), 1)).toEqual([]);
    });
});

const read = (id: string, seq: number): ResourcePageRow => ({ message: agent(id, [{ type: 'tool-call', id: `c-${id}`, name: 'Read', input: { file_path: `/${id}.png` } }]), seq });
const text = (id: string, seq: number): ResourcePageRow => ({ message: agent(id, [{ type: 'text', text: 'hi' }]), seq });

/** A server over `rows` that keeps a marked range as the real one does and logs every call. */
function fakeServer(rows: ResourcePageRow[], range: SeqRange | null, pageSize = 2) {
    const calls: string[] = [];
    const marks = new Set<number>();
    const page = (picked: ResourcePageRow[]) => {
        const slice = picked.slice(0, pageSize);
        return { rows: slice, seqs: slice.map((row) => row.seq), hasMore: picked.length > pageSize };
    };
    const source: ResourcePageSource = {
        readMarkedRange: async () => { calls.push('range'); return range && { ...range }; },
        readOlder: async (_id, before, marked) => {
            calls.push(`older ${before} ${marked ? 'marked' : 'all'}`);
            return page(rows
                .filter((row) => (before === null || row.seq < before) && (!marked || marks.has(row.seq)))
                .sort((a, b) => b.seq - a.seq));
        },
        readNewer: async (_id, after) => {
            calls.push(`newer ${after}`);
            return page(rows.filter((row) => row.seq > after).sort((a, b) => a.seq - b.seq));
        },
        writeMarks: async (_id, next, seqs) => {
            calls.push(`mark ${next.fromSeq}-${next.toSeq} [${seqs.join(',')}]`);
            for (const seq of seqs) marks.add(seq);
            range = range ? { fromSeq: Math.min(range.fromSeq, next.fromSeq), toSeq: Math.max(range.toSeq, next.toSeq) } : next;
        },
    };
    return { source, calls, marks, get range() { return range; } };
}

function settle(sessionId: string, source: ResourcePageSource) {
    return new Promise<SessionResourcesState>((resolve) => {
        const stop = subscribeSessionResources(sessionId, source, (next) => {
            if (!next.loading) { stop(); resolve(next); }
        });
    });
}

describe('subscribeSessionResources', () => {
    it('reads an unmarked session in full, marks it, and then only reads what is new', async () => {
        const rows = [read('a', 1), text('t', 2), read('b', 3), { message: agent('r', [{ type: 'tool-result', tool_use_id: 'c-b', content: 'no', is_error: true }]), seq: 4 }];
        const server = fakeServer(rows, null);
        const first = await settle('s-full', server.source);
        expect(first.resources.map((r) => r.key)).toEqual(['read:c-a']);
        expect(first.partial).toBe(false);
        expect(server.range).toEqual({ fromSeq: 0, toSeq: 4 });
        expect([...server.marks].sort()).toEqual([1, 3, 4]);

        rows.push(read('c', 5));
        server.calls.length = 0;
        const second = await settle('s-full', server.source);
        expect(server.calls).toEqual(['range', 'newer 4', 'mark 5-5 [5]']);
        expect(second.resources.map((r) => r.key)).toEqual(['read:c-c', 'read:c-a']);
    });

    it('reads a marked range by its landmarks alone and the older rest in full', async () => {
        const rows = [read('a', 1), text('t', 2), read('b', 3), text('u', 4), read('c', 5)];
        const server = fakeServer(rows, { fromSeq: 3, toSeq: 5 });
        server.marks.add(3).add(5);
        const state = await settle('s-marked', server.source);
        expect(server.calls).toEqual([
            'range', 'older 6 marked', 'newer 5', 'older 3 all', 'mark 0-2 [1]',
        ]);
        expect(state.resources.map((r) => r.key)).toEqual(['read:c-c', 'read:c-b', 'read:c-a']);
        expect(server.range).toEqual({ fromSeq: 0, toSeq: 5 });
    });

    it('keeps what it read when the server refuses the marks', async () => {
        const server = fakeServer([read('a', 1), read('b', 2)], null);
        server.source.writeMarks = async () => { throw new Error('403'); };
        const state = await settle('s-viewer', server.source);
        expect(state.resources.map((r) => r.key)).toEqual(['read:c-b', 'read:c-a']);
        expect(state.partial).toBe(false);
    });

    it('keeps loaded=true across subsequent visits even when a session has zero resources', async () => {
        expect(peekSessionResources('s-empty').loaded).toBe(false);
        const server = fakeServer([text('t1', 1)], null);
        const first = await settle('s-empty', server.source);
        expect(first.resources).toEqual([]);
        expect(first.loaded).toBe(true);
        expect(peekSessionResources('s-empty').loaded).toBe(true);

        const emissions: SessionResourcesState[] = [];
        await new Promise<void>((resolve) => {
            const stop = subscribeSessionResources('s-empty', server.source, (next) => {
                emissions.push(next);
                if (!next.loading) {
                    stop();
                    resolve();
                }
            });
        });
        expect(emissions.length).toBeGreaterThanOrEqual(2);
        expect(emissions.every((s) => s.loaded)).toBe(true);
    });
});
