import type { Message, MessageJumpTarget } from './typesMessage';

// A request that outlives this window was for a session the user never got to; drop it instead of
// jumping the next time that session happens to be opened.
const PENDING_JUMP_TTL_MS = 15_000;

const pending = new Map<string, { target: MessageJumpTarget; requestedAt: number }>();
const listeners = new Map<string, Set<() => void>>();

/** Asks the session view to scroll to `target` once it is showing `sessionId` (now, if it already is). */
export function requestSessionMessageJump(sessionId: string, target: MessageJumpTarget): void {
    pending.set(sessionId, { target, requestedAt: Date.now() });
    listeners.get(sessionId)?.forEach((listener) => listener());
}

/** Hands the pending target over exactly once. */
export function takeSessionMessageJump(sessionId: string): MessageJumpTarget | null {
    const entry = pending.get(sessionId);
    if (!entry) return null;
    pending.delete(sessionId);
    return Date.now() - entry.requestedAt <= PENDING_JUMP_TTL_MS ? entry.target : null;
}

export function subscribeSessionMessageJump(sessionId: string, listener: () => void): () => void {
    let set = listeners.get(sessionId);
    if (!set) {
        set = new Set();
        listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(sessionId);
    };
}

/**
 * Checks whether a loaded message corresponds to `target` (whose `id` may come from an external
 * cache/archive or throwaway reducer and therefore match via `seq` or `localId`).
 */
export function messageMatchesTarget(
    message: Pick<Message, 'id' | 'seq'> & { localId?: string | null },
    target: MessageJumpTarget,
): boolean {
    if (target.seq != null && message.seq === target.seq) return true;
    if (target.localId && message.localId === target.localId) return true;
    return message.id === target.id;
}

/**
 * Finds the best matching message for `target`, preferring exact `id` match first (since multiple
 * reducer rows can share one server `seq`) before falling back to `seq`/`localId`.
 */
export function findMatchingMessage<T extends Pick<Message, 'id' | 'seq'> & { localId?: string | null }>(
    messages: readonly T[],
    target: MessageJumpTarget,
): T | undefined {
    return messages.find((m) => m.id === target.id)
        ?? messages.find((m) => messageMatchesTarget(m, target));
}

/**
 * Extracts a session message jump target from a feed notice's `meta` object, if present.
 * Supports any combination of `messageId`, `messageSeq`, and `messageLocalId`.
 */
export function extractNoticeMessageJumpTarget(
    meta: Record<string, unknown> | null | undefined,
): MessageJumpTarget | null {
    if (!meta || typeof meta !== 'object') return null;

    const rawId = typeof meta.messageId === 'string' ? meta.messageId.trim() : '';
    const rawLocalId = typeof meta.messageLocalId === 'string' ? meta.messageLocalId.trim() : '';
    const rawSeq = typeof meta.messageSeq === 'number'
        && Number.isInteger(meta.messageSeq)
        && meta.messageSeq >= 0
        ? meta.messageSeq
        : undefined;

    if (!rawId && !rawLocalId && rawSeq === undefined) {
        return null;
    }

    return {
        id: rawId || rawLocalId || `seq:${rawSeq}`,
        ...(rawSeq !== undefined ? { seq: rawSeq } : {}),
        ...(rawLocalId ? { localId: rawLocalId } : {}),
    };
}

/**
 * Fallback matcher when an exact target `id`/`seq`/`localId` does not correspond to a rendered
 * row (for instance, a tool-result or bookkeeping record merged into an adjacent row). Picks the
 * message with the closest `seq` to `targetSeq`.
 */
export function findNearestMessageBySeq<T extends { seq?: number | null }>(
    messages: readonly T[],
    targetSeq: number,
): T | null {
    let best: T | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestSeq = Number.NEGATIVE_INFINITY;

    for (const message of messages) {
        const seq = message.seq;
        if (typeof seq !== 'number' || !Number.isFinite(seq)) continue;
        const distance = Math.abs(seq - targetSeq);
        if (
            distance < bestDistance
            || (distance === bestDistance && seq >= targetSeq && bestSeq < targetSeq)
        ) {
            best = message;
            bestDistance = distance;
            bestSeq = seq;
        }
    }

    return best;
}
