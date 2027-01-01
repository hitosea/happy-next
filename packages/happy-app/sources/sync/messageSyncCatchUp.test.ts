import { describe, expect, it, vi } from 'vitest';
import { buildCoverageStatePatch } from './messagesStore/common';
import type { ApiMessage } from './apiTypes';
import {
    buildReplacedSessionMessagesState,
    classifyLiveWebSocketMessage,
    fetchIncrementalMessagesBounded,
    INCREMENTAL_CATCH_UP_PAGE_LIMIT,
    MAX_INCREMENTAL_CATCH_UP_PAGES,
    mergeUniqueApiMessagesById,
    resolveTailJumpCursor,
    shouldDeferLocalBootstrap,
    STALE_CACHE_TOLERANCE_MS,
} from './messageSyncCatchUp';
import type { NormalizedMessage } from './typesRaw';

function makeApiMsg(seq: number): ApiMessage {
    return {
        id: `msg-${seq}`,
        seq,
        localId: null,
        content: { t: 'encrypted', c: `cipher-${seq}` },
        createdAt: 1_700_000_000_000 + seq * 1000,
        updatedAt: 1_700_000_000_000 + seq * 1000,
    };
}

function makeNormalizedUserMessage(seq: number, createdAt?: number): NormalizedMessage {
    return {
        id: `msg-${seq}`,
        localId: null,
        seq,
        createdAt: createdAt ?? (1_700_000_000_000 + seq * 1000),
        role: 'user',
        isSidechain: false,
        content: {
            type: 'text',
            text: `message ${seq}`,
        },
    };
}

describe('fetchIncrementalMessagesBounded', () => {
    it('completes in 1 request when there are no new messages', async () => {
        const fetchPage = vi.fn(async () => ({ messages: [], hasMore: false }));

        const result = await fetchIncrementalMessagesBounded({
            afterSeq: 100,
            fetchPage,
            isCurrent: () => true,
        });

        expect(fetchPage).toHaveBeenCalledTimes(1);
        expect(fetchPage).toHaveBeenCalledWith(100, INCREMENTAL_CATCH_UP_PAGE_LIMIT);
        expect(result).toEqual({
            kind: 'incremental',
            messages: [],
            nextLastSeq: 100,
            pagesFetched: 1,
        });
    });

    it('merges up to MAX_INCREMENTAL_CATCH_UP_PAGES (2 pages / 200 messages) incrementally', async () => {
        const page1 = Array.from({ length: 100 }, (_, i) => ({ seq: 101 + i }));
        const page2 = Array.from({ length: 100 }, (_, i) => ({ seq: 201 + i }));
        const fetchPage = vi.fn()
            .mockResolvedValueOnce({ messages: page1, hasMore: true })
            .mockResolvedValueOnce({ messages: page2, hasMore: false });

        const result = await fetchIncrementalMessagesBounded({
            afterSeq: 100,
            fetchPage,
            isCurrent: () => true,
        });

        expect(fetchPage).toHaveBeenCalledTimes(2);
        expect(fetchPage).toHaveBeenNthCalledWith(1, 100, 100);
        expect(fetchPage).toHaveBeenNthCalledWith(2, 200, 100);
        expect(result.kind).toBe('incremental');
        if (result.kind === 'incremental') {
            expect(result.messages).toHaveLength(200);
            expect(result.nextLastSeq).toBe(300);
            expect(result.pagesFetched).toBe(2);
        }
    });

    it('switches to tail-jump immediately when more than 2 pages remain instead of crawling thousands of messages', async () => {
        const page1 = Array.from({ length: 100 }, (_, i) => ({ seq: 101 + i }));
        const page2 = Array.from({ length: 100 }, (_, i) => ({ seq: 201 + i }));
        const fetchPage = vi.fn()
            .mockResolvedValueOnce({ messages: page1, hasMore: true })
            .mockResolvedValueOnce({ messages: page2, hasMore: true })
            .mockResolvedValueOnce({ messages: [{ seq: 301 }], hasMore: true });

        const result = await fetchIncrementalMessagesBounded({
            afterSeq: 100,
            fetchPage,
            isCurrent: () => true,
        });

        expect(fetchPage).toHaveBeenCalledTimes(MAX_INCREMENTAL_CATCH_UP_PAGES);
        expect(result).toEqual({
            kind: 'tail-jump',
            pagesFetched: MAX_INCREMENTAL_CATCH_UP_PAGES,
        });
    });

    it('does not falsely tail-jump on sparse seq gaps with few actual messages', async () => {
        const fetchPage = vi.fn(async () => ({
            messages: [{ seq: 105 }, { seq: 1800 }, { seq: 5200 }],
            hasMore: false,
        }));

        const result = await fetchIncrementalMessagesBounded({
            afterSeq: 100,
            fetchPage,
            isCurrent: () => true,
        });

        expect(fetchPage).toHaveBeenCalledTimes(1);
        expect(result).toEqual({
            kind: 'incremental',
            messages: [{ seq: 105 }, { seq: 1800 }, { seq: 5200 }],
            nextLastSeq: 5200,
            pagesFetched: 1,
        });
    });

    it('terminates safely without tail-jumping if server returns empty page with hasMore=true', async () => {
        const fetchPage = vi.fn(async () => ({ messages: [], hasMore: true }));

        const result = await fetchIncrementalMessagesBounded({
            afterSeq: 100,
            fetchPage,
            isCurrent: () => true,
        });

        expect(fetchPage).toHaveBeenCalledTimes(1);
        expect(result).toEqual({
            kind: 'incremental',
            messages: [],
            nextLastSeq: 100,
            pagesFetched: 1,
        });
    });

    it('aborts cleanly if generation is superseded mid-loop', async () => {
        let current = true;
        const fetchPage = vi.fn(async () => {
            current = false;
            return { messages: [{ seq: 101 }], hasMore: true };
        });

        const result = await fetchIncrementalMessagesBounded({
            afterSeq: 100,
            fetchPage,
            isCurrent: () => current,
        });

        expect(fetchPage).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ kind: 'aborted' });
    });

    it('propagates fetch errors so offline/failed requests preserve existing cached history', async () => {
        const fetchPage = vi.fn(async () => {
            throw new Error('Network offline');
        });

        await expect(
            fetchIncrementalMessagesBounded({
                afterSeq: 100,
                fetchPage,
                isCurrent: () => true,
            }),
        ).rejects.toThrow('Network offline');
    });
});

describe('resolveTailJumpCursor', () => {
    it('advances cursor cleanly when jumping forward from an old cursor', () => {
        expect(resolveTailJumpCursor(100, 3100)).toEqual({
            nextCursor: 3100,
            needsFollowUpSync: false,
        });
    });

    it('flags a follow-up sync when a concurrent send/event already pushed cursor past the jumped window', () => {
        expect(resolveTailJumpCursor(3101, 3100)).toEqual({
            nextCursor: 3100,
            needsFollowUpSync: true,
        });
    });

    it('handles empty latest window safely', () => {
        expect(resolveTailJumpCursor(100, null)).toEqual({
            nextCursor: 0,
            needsFollowUpSync: true,
        });
        expect(resolveTailJumpCursor(undefined, null)).toEqual({
            nextCursor: 0,
            needsFollowUpSync: false,
        });
    });
});

describe('buildReplacedSessionMessagesState', () => {
    it('atomically replaces stale messages, moves oldestSeq forward, sorts newest-first, and bumps fetchVersion', () => {
        const sameTimestamp = 1_700_000_500_000;
        const result = buildReplacedSessionMessagesState({
            normalizedMessages: [
                makeNormalizedUserMessage(3001, sameTimestamp),
                makeNormalizedUserMessage(3002, sameTimestamp),
                makeNormalizedUserMessage(3003, sameTimestamp + 1000),
            ],
            oldestSeq: 3001,
            hasMore: true,
            previousFetchVersion: 4,
            previousWindowGeneration: 2,
        });

        expect(result.isLoaded).toBe(true);
        expect(result.oldestSeq).toBe(3001);
        expect(result.hasMore).toBe(true);
        expect(result.fetchVersion).toBe(5);
        expect(result.windowGeneration).toBe(3);
        expect(result.messages.map((m) => m.seq)).toEqual([3003, 3002, 3001]);
        expect(Object.keys(result.messagesMap)).toHaveLength(3);
    });

    it('preserves pending permission prompts from agentState on replacement', () => {
        const result = buildReplacedSessionMessagesState({
            normalizedMessages: [makeNormalizedUserMessage(3100)],
            agentState: {
                requests: {
                    'perm-1': {
                        tool: 'Bash',
                        arguments: { command: 'ls' },
                        createdAt: 1_700_000_999_000,
                    },
                },
            },
            oldestSeq: 3001,
            hasMore: true,
            previousFetchVersion: 1,
        });

        expect(result.messages.some((m) => m.kind === 'tool-call')).toBe(true);
        expect(result.messages.some((m) => m.seq === 3100)).toBe(true);
    });
});

describe('tail-jump SQLite coverage lifecycle', () => {
    it('produces clean contiguous coverage after tail-jump that seamlessly supports scroll-up and live messages', () => {
        const latestWindow = Array.from({ length: 100 }, (_, i) => makeApiMsg(3100 - i));

        // 1. Tail-jump builds coverage from cleared (null) state
        const tailJumpPatch = buildCoverageStatePatch(null, {
            direction: 'latest',
            messages: latestWindow,
            hasMoreOlder: true,
            remoteOldestSeq: 1,
        });
        expect(tailJumpPatch).toEqual({
            forwardMaxSeq: 3100,
            oldestLoadedSeq: 3001,
            contiguousMinSeq: 3001,
            contiguousMaxSeq: 3100,
            remoteOldestSeq: 1,
            hasMoreOlder: true,
        });

        const stateAfterJump = {
            sessionId: 's1',
            forwardMaxSeq: tailJumpPatch!.forwardMaxSeq!,
            oldestLoadedSeq: tailJumpPatch!.oldestLoadedSeq!,
            contiguousMinSeq: tailJumpPatch!.contiguousMinSeq!,
            contiguousMaxSeq: tailJumpPatch!.contiguousMaxSeq!,
            remoteOldestSeq: tailJumpPatch!.remoteOldestSeq!,
            hasMoreOlder: tailJumpPatch!.hasMoreOlder!,
            invalidatedAt: null,
            updatedAt: 1,
        };

        // 2. User scrolls up -> fetchOlderMessages(before_seq=3001) returns 2901..3000
        const olderPage = Array.from({ length: 100 }, (_, i) => makeApiMsg(3000 - i));
        const olderPatch = buildCoverageStatePatch(stateAfterJump, {
            direction: 'older',
            messages: olderPage,
            cursorSeq: 3001,
            hasMoreOlder: true,
            remoteOldestSeq: 1,
        });
        expect(olderPatch).toMatchObject({
            contiguousMinSeq: 2901,
            contiguousMaxSeq: 3100,
            oldestLoadedSeq: 2901,
            forwardMaxSeq: 3100,
            hasMoreOlder: true,
        });

        // 3. New live message arrives (seq=3101)
        const newerPatch = buildCoverageStatePatch(
            {
                ...stateAfterJump,
                contiguousMinSeq: 2901,
                oldestLoadedSeq: 2901,
            },
            {
                direction: 'newer',
                messages: [makeApiMsg(3101)],
                cursorSeq: 3100,
            },
        );
        expect(newerPatch).toMatchObject({
            contiguousMinSeq: 2901,
            contiguousMaxSeq: 3101,
            forwardMaxSeq: 3101,
        });
    });
});

describe('shouldDeferLocalBootstrap', () => {
    it('renders immediately from cache when session is idle and lastMessageAt matches cache within tolerance', () => {
        expect(shouldDeferLocalBootstrap({
            sessionThinking: false,
            sessionLastMessageAt: 1_700_000_000_005,
            cachedMaxCreatedAt: 1_700_000_000_000,
            socketStatus: 'connected',
        })).toBe(false);

        expect(shouldDeferLocalBootstrap({
            sessionThinking: false,
            sessionLastMessageAt: 1_700_000_000_000 + STALE_CACHE_TOLERANCE_MS,
            cachedMaxCreatedAt: 1_700_000_000_000,
            socketStatus: 'connected',
        })).toBe(false);
    });

    it('defers stale local cache when newer messages arrived while away', () => {
        expect(shouldDeferLocalBootstrap({
            sessionThinking: false,
            sessionLastMessageAt: 1_700_000_000_000 + STALE_CACHE_TOLERANCE_MS + 1,
            cachedMaxCreatedAt: 1_700_000_000_000,
            socketStatus: 'connected',
        })).toBe(true);
    });

    it('defers local cache when the session is actively thinking', () => {
        expect(shouldDeferLocalBootstrap({
            sessionThinking: true,
            sessionLastMessageAt: 1_700_000_000_000,
            cachedMaxCreatedAt: 1_700_000_000_000,
            socketStatus: 'connected',
        })).toBe(true);
    });

    it('never defers when offline (disconnected or error) so local history renders immediately', () => {
        expect(shouldDeferLocalBootstrap({
            sessionThinking: true,
            sessionLastMessageAt: 1_700_000_100_000,
            cachedMaxCreatedAt: 1_700_000_000_000,
            socketStatus: 'disconnected',
        })).toBe(false);

        expect(shouldDeferLocalBootstrap({
            sessionThinking: false,
            sessionLastMessageAt: 1_700_000_100_000,
            cachedMaxCreatedAt: 1_700_000_000_000,
            socketStatus: 'error',
        })).toBe(false);
    });

    it('renders immediately when lastMessageAt is unknown', () => {
        expect(shouldDeferLocalBootstrap({
            sessionThinking: false,
            sessionLastMessageAt: null,
            cachedMaxCreatedAt: 1_700_000_000_000,
            socketStatus: 'connected',
        })).toBe(false);
    });
});

describe('mergeUniqueApiMessagesById', () => {
    it('merges cached base and newer incremental messages in ascending seq order with newer winning on id', () => {
        const base = [
            { id: 'm1', seq: 1, label: 'old-1' },
            { id: 'm2', seq: 2, label: 'old-2' },
        ];
        const newer = [
            { id: 'm2', seq: 2, label: 'new-2' },
            { id: 'm3', seq: 3, label: 'new-3' },
        ];
        expect(mergeUniqueApiMessagesById(base, newer)).toEqual([
            { id: 'm1', seq: 1, label: 'old-1' },
            { id: 'm2', seq: 2, label: 'new-2' },
            { id: 'm3', seq: 3, label: 'new-3' },
        ]);
    });
});

describe('classifyLiveWebSocketMessage', () => {
    it('defers pre-bootstrap messages when cursor is unset', () => {
        expect(classifyLiveWebSocketMessage({ currentLastSeq: undefined, incomingSeq: 1 })).toBe('defer-to-fetch');
        expect(classifyLiveWebSocketMessage({ currentLastSeq: 10, incomingSeq: undefined })).toBe('defer-to-fetch');
    });

    it('applies contiguous and duplicate messages directly, and defers seq gaps to fetch', () => {
        expect(classifyLiveWebSocketMessage({ currentLastSeq: 10, incomingSeq: 10 })).toBe('apply-dedup');
        expect(classifyLiveWebSocketMessage({ currentLastSeq: 10, incomingSeq: 8 })).toBe('apply-dedup');
        expect(classifyLiveWebSocketMessage({ currentLastSeq: 10, incomingSeq: 11 })).toBe('apply-contiguous');
        expect(classifyLiveWebSocketMessage({ currentLastSeq: 10, incomingSeq: 12 })).toBe('defer-to-fetch');
        expect(classifyLiveWebSocketMessage({ currentLastSeq: 10, incomingSeq: 50 })).toBe('defer-to-fetch');
    });
});
