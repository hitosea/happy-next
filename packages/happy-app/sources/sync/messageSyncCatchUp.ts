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

/**
 * Clock/batch timestamp tolerance when comparing `session.lastMessageAt` against
 * the newest locally cached message's `createdAt`. Server batch inserts stamp
 * `lastMessageAt = now` while individual rows get `now - count .. now - 1`, so a
 * freshly cached session can legitimately trail `lastMessageAt` by a few ms.
 */
export const STALE_CACHE_TOLERANCE_MS = 1000;

/**
 * Decides whether cold-open `fetchMessagesV3` should hold off rendering the local
 * SQLite/IndexedDB cache until the network catch-up finishes, avoiding a visible
 * two-pass render (stale cached frame -> incremental append or tail-jump wipe).
 *
 * Returns `false` when offline or when local cache is already up-to-date so
 * unchanged and offline sessions still open instantly from cache.
 */
export function shouldDeferLocalBootstrap(params: {
    sessionThinking: boolean;
    sessionLastMessageAt: number | null | undefined;
    cachedMaxCreatedAt: number | null;
    socketStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
}): boolean {
    if (params.socketStatus === 'disconnected' || params.socketStatus === 'error') {
        return false;
    }
    if (params.sessionThinking) {
        return true;
    }
    if (
        typeof params.sessionLastMessageAt === 'number'
        && params.cachedMaxCreatedAt !== null
        && params.sessionLastMessageAt > params.cachedMaxCreatedAt + STALE_CACHE_TOLERANCE_MS
    ) {
        return true;
    }
    return false;
}

/**
 * Merges a base cached page with newer incremental messages into a single
 * deduplicated list (newer entry wins on `id`, ordered ascending by `seq`).
 */
export function mergeUniqueApiMessagesById<T extends { id: string; seq: number }>(
    baseMessages: readonly T[],
    newerMessages: readonly T[],
): T[] {
    if (baseMessages.length === 0) return [...newerMessages];
    if (newerMessages.length === 0) return [...baseMessages];
    const byId = new Map<string, T>();
    for (const msg of baseMessages) {
        byId.set(msg.id, msg);
    }
    for (const msg of newerMessages) {
        byId.set(msg.id, msg);
    }
    return Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
}

export type LiveWebSocketMessageAction = 'apply-dedup' | 'apply-contiguous' | 'defer-to-fetch';

/**
 * Decides whether a live WebSocket `new-message` event for the viewed session
 * should be applied directly or deferred to `fetchMessagesV3`.
 *
 * Pre-bootstrap events (`currentLastSeq === undefined`) and sequence gaps
 * (`incomingSeq > currentLastSeq + 1`) are deferred so an orphan out-of-order
 * message never flashes before the contiguous window lands.
 */
export function classifyLiveWebSocketMessage(params: {
    currentLastSeq: number | undefined;
    incomingSeq: number | undefined;
}): LiveWebSocketMessageAction {
    const { currentLastSeq, incomingSeq } = params;
    if (currentLastSeq === undefined || incomingSeq === undefined) {
        return 'defer-to-fetch';
    }
    if (incomingSeq <= currentLastSeq) {
        return 'apply-dedup';
    }
    if (incomingSeq === currentLastSeq + 1) {
        return 'apply-contiguous';
    }
    return 'defer-to-fetch';
}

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
