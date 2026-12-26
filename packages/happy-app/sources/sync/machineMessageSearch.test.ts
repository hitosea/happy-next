import { describe, expect, it, vi } from 'vitest';
import type { CachedMessageSearchMatch } from './messagesStore/cachedMessageSearch';

vi.mock('./apiSocket', () => ({ apiSocket: { machineRPC: vi.fn() } }));

import { apiSocket } from './apiSocket';
import { mergeMessageSearchMatches, searchMachineSessionMessages } from './machineMessageSearch';

function match(sessionId: string, seq: number): CachedMessageSearchMatch {
    return { sessionId, snippet: `${sessionId}-${seq}`, messageId: `${sessionId}-m${seq}`, role: 'user', seq, createdAt: seq };
}

describe('mergeMessageSearchMatches', () => {
    it('keeps each message once, newest first, sessions in the given order', () => {
        const local = [match('a', 3), match('b', 1)];
        const machine = [match('b', 7), match('a', 3), match('a', 9)];
        expect(mergeMessageSearchMatches([local, machine], ['b', 'a']).map((hit) => hit.messageId))
            .toEqual(['b-m7', 'b-m1', 'a-m9', 'a-m3']);
    });

    it('drops sessions the app does not know and applies both limits', () => {
        const machine = [match('a', 1), match('a', 2), match('a', 3), match('gone', 5), match('b', 4)];
        expect(mergeMessageSearchMatches([machine], ['a', 'b'], 3, 2).map((hit) => hit.messageId))
            .toEqual(['a-m3', 'a-m2', 'b-m4']);
    });
});

describe('searchMachineSessionMessages', () => {
    it('sends a session-scoped substring RPC and filters out stray hits from older CLIs', async () => {
        const rpc = vi.mocked(apiSocket.machineRPC);
        rpc.mockResolvedValueOnce({
            hits: [
                { sessionId: 'target', id: 'm1', seq: 4, localId: 'loc-1', role: 'agent', snippet: 'hit', createdAt: 100, matchCount: 3 },
                { sessionId: 'other', id: 'm2', seq: 9, localId: null, role: 'user', snippet: 'stray', createdAt: 200 },
            ],
        });

        const results = await searchMachineSessionMessages('mach-1', 'target', 'authToken', { caseSensitive: true });
        expect(rpc).toHaveBeenCalledWith(
            'mach-1',
            'search-messages',
            {
                query: 'authToken',
                sessionId: 'target',
                matchMode: 'substring',
                caseSensitive: true,
                limit: 500,
                perSessionLimit: 500,
            },
            expect.any(Number),
        );
        expect(results).toEqual([
            {
                sessionId: 'target',
                messageId: 'm1',
                localId: 'loc-1',
                role: 'agent',
                seq: 4,
                snippet: 'hit',
                createdAt: 100,
                matchCount: 3,
            },
        ]);
    });
});
