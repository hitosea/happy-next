import { createReducer, reducer, type ReducerState } from './reducer/reducer';
import type { AgentState } from './storageTypes';
import type { Message } from './typesMessage';
import type { NormalizedMessage } from './typesRaw';

/**
 * Page size for forward incremental catch-up requests (`after_seq`).
 * Matches the existing v3 messages default so older servers never reject the limit.
 */
export const INCREMENTAL_CATCH_UP_PAGE_LIMIT = 100;

/**
 * Maximum number of forward incremental pages to pull before switching to a
 * latest-page tail-jump. Up to 200 new messages merge seamlessly in place;
 * larger gaps jump straight to the latest page and let scroll-up load history
 * on demand instead of serially crawling thousands of intermediate records.
 */
export const MAX_INCREMENTAL_CATCH_UP_PAGES = 2;

export interface IncrementalPageResponse<T> {
    messages?: T[];
    hasMore?: boolean;
}

export type IncrementalCatchUpResult<T> =
    | {
        kind: 'incremental';
        messages: T[];
        nextLastSeq: number;
        pagesFetched: number;
    }
    | {
        kind: 'tail-jump';
        pagesFetched: number;
    }
    | {
        kind: 'aborted';
    };

export async function fetchIncrementalMessagesBounded<T extends { seq: number }>(params: {
    afterSeq: number;
    fetchPage: (afterSeq: number, limit: number) => Promise<IncrementalPageResponse<T>>;
    isCurrent: () => boolean;
    maxPages?: number;
    pageLimit?: number;
}): Promise<IncrementalCatchUpResult<T>> {
    const maxPages = Math.max(1, params.maxPages ?? MAX_INCREMENTAL_CATCH_UP_PAGES);
    const pageLimit = Math.max(1, params.pageLimit ?? INCREMENTAL_CATCH_UP_PAGE_LIMIT);

    let cursor = params.afterSeq;
    let nextLastSeq = params.afterSeq;
    let hasMore = true;
    let pagesFetched = 0;
    const pendingMessages: T[] = [];

    while (hasMore) {
        const data = await params.fetchPage(cursor, pageLimit);
        if (!params.isCurrent()) {
            return { kind: 'aborted' };
        }

        const messages = data.messages ?? [];
        hasMore = Boolean(data.hasMore);
        pagesFetched += 1;

        if (messages.length > 0) {
            pendingMessages.push(...messages);
            const maxSeq = Math.max(...messages.map((m) => m.seq));
            nextLastSeq = Math.max(nextLastSeq, maxSeq);
            cursor = maxSeq;
        } else {
            hasMore = false;
        }

        if (hasMore && pagesFetched >= maxPages) {
            return { kind: 'tail-jump', pagesFetched };
        }
    }

    return {
        kind: 'incremental',
        messages: pendingMessages,
        nextLastSeq,
        pagesFetched,
    };
}

/**
 * Computes the next `sessionLastSeq` cursor after a tail-jump replaces the
 * visible window with the latest page.
 *
 * Unlike incremental merges (which take `Math.max`), a tail-jump MUST align the
 * cursor with the exact tip of the replaced window (`windowMaxSeq`): if a
 * concurrent send or live update advanced `previousCursor` above `windowMaxSeq`
 * while the latest page was in flight, keeping the higher cursor would skip
 * re-fetching that newer message after replacing memory. Setting `nextCursor`
 * to `windowMaxSeq` and flagging `needsFollowUpSync` guarantees those newer
 * messages are immediately caught up.
 */
export function resolveTailJumpCursor(
    previousCursor: number | undefined,
    windowMaxSeq: number | null,
): { nextCursor: number; needsFollowUpSync: boolean } {
    const nextCursor = windowMaxSeq ?? 0;
    const needsFollowUpSync = previousCursor !== undefined && previousCursor > nextCursor;
    return { nextCursor, needsFollowUpSync };
}

export interface ReplacedSessionMessagesState {
    messages: Message[];
    messagesMap: Record<string, Message>;
    reducerState: ReducerState;
    isLoaded: true;
    oldestSeq: number | null;
    hasMore: boolean;
    fetchVersion: number;
    windowGeneration: number;
    latestUsage: ReducerState['latestUsage'];
}

/**
 * Builds a clean replacement `SessionMessages` slice for an atomic tail-jump
 * window swap so the UI never flashes an empty frame and `oldestSeq` moves
 * cleanly forward to the floor of the latest page.
 */
export function buildReplacedSessionMessagesState(params: {
    normalizedMessages: NormalizedMessage[];
    agentState?: AgentState | null;
    oldestSeq: number | null;
    hasMore: boolean;
    previousFetchVersion?: number;
    previousWindowGeneration?: number;
}): ReplacedSessionMessagesState {
    const reducerState = createReducer();
    const reducerResult = reducer(reducerState, params.normalizedMessages, params.agentState ?? undefined);

    const messagesMap: Record<string, Message> = {};
    for (const message of reducerResult.messages) {
        messagesMap[message.id] = message;
    }

    const messages = Object.values(messagesMap)
        .sort((a, b) => b.createdAt - a.createdAt || (b.seq ?? 0) - (a.seq ?? 0));

    return {
        messages,
        messagesMap,
        reducerState,
        isLoaded: true,
        oldestSeq: params.oldestSeq,
        hasMore: params.hasMore,
        fetchVersion: (params.previousFetchVersion ?? 0) + 1,
        windowGeneration: (params.previousWindowGeneration ?? 0) + 1,
        latestUsage: reducerState.latestUsage ? { ...reducerState.latestUsage } : undefined,
    };
}
