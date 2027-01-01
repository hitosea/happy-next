import { describe, expect, it } from 'vitest';
import { mergeFoldPlaceholdersIntoMessages } from './chatListFoldEntries';
import type { DecryptedSessionFold, Message } from '@/sync/typesMessage';

function makeFold(fromSeq: number, toSeq: number, opts?: { loadStatus?: DecryptedSessionFold['loadStatus']; visibleSeqs?: number[] }): DecryptedSessionFold {
    return {
        id: `${fromSeq}-${toSeq}`,
        fromSeq,
        toSeq,
        anchorSeq: fromSeq,
        visibleSeqs: opts?.visibleSeqs ?? [toSeq],
        schemaVersion: 1,
        summary: {
            v: 1,
            steps: 4,
            startedAt: fromSeq * 1000,
            completedAt: toSeq * 1000,
            anchorCreatedAt: fromSeq * 1000,
            hasAnswer: (opts?.visibleSeqs ?? [toSeq]).length > 0,
            hasVisibleRows: (opts?.visibleSeqs ?? [toSeq]).length > 0,
        },
        loadStatus: opts?.loadStatus ?? 'idle',
    };
}

function user(id: string, seq: number): Message {
    return { kind: 'user-text', id, localId: null, seq, createdAt: seq * 1000, text: id };
}

function agent(id: string, seq: number): Message {
    return { kind: 'agent-text', id, localId: null, seq, createdAt: seq * 1000, text: id };
}

describe('mergeFoldPlaceholdersIntoMessages', () => {
    it('places each unloaded fold placeholder directly above (older than) its visible rows and below its prompt', () => {
        // Newest-first visible messages:
        // Turn 2: prompt u2 (11), folded [12..20] keeping answer a2 (20)
        // Turn 1: prompt u1 (1), folded [2..10] keeping card q1 (6) and answer a1 (10)
        const visible: Message[] = [
            agent('a2', 20),
            user('u2', 11),
            agent('a1', 10),
            agent('q1', 6),
            user('u1', 1),
        ];

        const folds: Record<string, DecryptedSessionFold> = {
            '12-20': makeFold(12, 20, { visibleSeqs: [20] }),
            '2-10': makeFold(2, 10, { visibleSeqs: [6, 10] }),
        };

        const { entries, coveredByPlaceholderIds } = mergeFoldPlaceholdersIntoMessages(visible, folds);

        // Newest-first order: a2, fold:12-20, u2, a1, q1, fold:2-10, u1
        // Rendered oldest-first (top to bottom): u1 -> fold:2-10 -> q1 -> a1 -> u2 -> fold:12-20 -> a2
        expect(entries.map((e) => e.id)).toEqual([
            'a2',
            'fold:12-20',
            'u2',
            'a1',
            'q1',
            'fold:2-10',
            'u1',
        ]);
        expect([...coveredByPlaceholderIds].sort()).toEqual(['a1', 'a2', 'q1']);
    });

    it('places tool-only turns (no visible rows) accurately and skips loaded folds', () => {
        const visible: Message[] = [
            user('u2', 20),
            user('u1', 1),
        ];
        const folds: Record<string, DecryptedSessionFold> = {
            '2-10': makeFold(2, 10, { visibleSeqs: [] }),
            '21-30': makeFold(21, 30, { loadStatus: 'loaded' }),
        };

        const { entries, coveredByPlaceholderIds } = mergeFoldPlaceholdersIntoMessages(visible, folds);
        expect(entries.map((e) => e.id)).toEqual(['u2', 'fold:2-10', 'u1']);
        expect(coveredByPlaceholderIds.size).toBe(0);
    });
});
