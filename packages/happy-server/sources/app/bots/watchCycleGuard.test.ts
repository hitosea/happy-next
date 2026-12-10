import { describe, expect, it, vi } from 'vitest';
import {
    assertNoWatchCycle,
    detectWatchCycle,
    WatchCycleError,
    type BotGraphNode,
    type BotWatchGraphEdge,
} from './watchCycleGuard';

describe('watchCycleGuard', () => {
    it('allows watching regular (non-bot) sessions', () => {
        const bots: BotGraphNode[] = [
            { id: 'bot-a', homeSessionId: 'sess-home-a' },
            { id: 'bot-b', homeSessionId: 'sess-home-b' },
        ];
        const watches: BotWatchGraphEdge[] = [
            { botId: 'bot-a', sessionId: 'sess-work-1' },
        ];

        const res = detectWatchCycle({
            bots,
            watches,
            proposed: { botId: 'bot-b', sessionId: 'sess-work-1' },
        });
        expect(res).toEqual({ ok: true });
    });

    it('forbids a bot from watching its own home session', () => {
        const bots: BotGraphNode[] = [
            { id: 'bot-a', homeSessionId: 'sess-home-a' },
        ];
        const res = detectWatchCycle({
            bots,
            watches: [],
            proposed: { botId: 'bot-a', sessionId: 'sess-home-a' },
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.code).toBe('SELF_WATCH_FORBIDDEN');
        }
    });

    it('detects direct 2-bot cycle (A -> B -> A)', () => {
        const bots: BotGraphNode[] = [
            { id: 'bot-a', homeSessionId: 'sess-home-a' },
            { id: 'bot-b', homeSessionId: 'sess-home-b' },
        ];
        const watches: BotWatchGraphEdge[] = [
            { botId: 'bot-a', sessionId: 'sess-home-b' },
        ];

        const res = detectWatchCycle({
            bots,
            watches,
            proposed: { botId: 'bot-b', sessionId: 'sess-home-a' },
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.code).toBe('WATCH_CYCLE_DETECTED');
            expect(res.cyclePath).toEqual(['bot-b', 'bot-a', 'bot-b']);
        }
    });

    it('detects transitive 3-bot cycle (A -> B -> C -> A)', () => {
        const bots: BotGraphNode[] = [
            { id: 'bot-a', homeSessionId: 'home-a' },
            { id: 'bot-b', homeSessionId: 'home-b' },
            { id: 'bot-c', homeSessionId: 'home-c' },
        ];
        const watches: BotWatchGraphEdge[] = [
            { botId: 'bot-a', sessionId: 'home-b' },
            { botId: 'bot-b', sessionId: 'home-c' },
        ];

        const res = detectWatchCycle({
            bots,
            watches,
            proposed: { botId: 'bot-c', sessionId: 'home-a' },
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.code).toBe('WATCH_CYCLE_DETECTED');
            expect(res.cyclePath).toEqual(['bot-c', 'bot-a', 'bot-b', 'bot-c']);
        }
    });

    it('allows acyclic multi-bot DAG (A -> B, A -> C, B -> C)', () => {
        const bots: BotGraphNode[] = [
            { id: 'bot-a', homeSessionId: 'home-a' },
            { id: 'bot-b', homeSessionId: 'home-b' },
            { id: 'bot-c', homeSessionId: 'home-c' },
        ];
        const watches: BotWatchGraphEdge[] = [
            { botId: 'bot-a', sessionId: 'home-b' },
            { botId: 'bot-b', sessionId: 'home-c' },
        ];

        const res = detectWatchCycle({
            bots,
            watches,
            proposed: { botId: 'bot-a', sessionId: 'home-c' },
        });
        expect(res).toEqual({ ok: true });
    });

    it('assertNoWatchCycle queries db client and throws WatchCycleError on cycle', async () => {
        const fakeTx = {
            bot: {
                findMany: vi.fn().mockResolvedValue([
                    { id: 'bot-a', homeSessionId: 'home-a' },
                    { id: 'bot-b', homeSessionId: 'home-b' },
                ]),
            },
            botSessionWatch: {
                findMany: vi.fn().mockResolvedValue([
                    { botId: 'bot-a', sessionId: 'home-b' },
                ]),
            },
        };

        await expect(
            assertNoWatchCycle(fakeTx as any, {
                accountId: 'acc-1',
                botId: 'bot-b',
                sessionId: 'home-a',
            }),
        ).rejects.toThrow(WatchCycleError);
    });
});
