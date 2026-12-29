import type { Session } from './storageTypes';

export interface ThinkingStateValue {
    thinking: boolean;
    thinkingAt: number;
}

/**
 * Merges incoming session thinking state with an existing in-memory session.
 *
 * Invariants:
 * 1. Offline or hibernated sessions can never be thinking.
 * 2. Among live sessions, keep whichever state has the higher thinkingAt timestamp
 *    so a stale HTTP fetch cannot clobber a fresher ephemeral activity heartbeat.
 */
export function mergeThinkingState(
    existing: ThinkingStateValue | null | undefined,
    incoming: Partial<ThinkingStateValue>,
    canBeThinking: boolean = true,
): ThinkingStateValue {
    if (!canBeThinking) {
        return { thinking: false, thinkingAt: 0 };
    }
    const incomingThinkingAt = incoming.thinkingAt ?? 0;
    const useExisting = existing != null && existing.thinkingAt > incomingThinkingAt;
    return {
        thinking: useExisting ? existing.thinking : (incoming.thinking ?? false),
        thinkingAt: useExisting ? existing.thinkingAt : incomingThinkingAt,
    };
}

/**
 * Resolves the thinking state for a session row coming from an HTTP snapshot
 * (`/v1/sessions`, `/v1/sessions/diff`, `/v1/sessions/shared`).
 *
 * - Offline or hibernated rows always resolve to idle.
 * - If a live WebSocket signal arrived after this HTTP request started, preserve it.
 * - If the server supplied an authoritative `thinking` boolean, adopt it.
 * - Otherwise (older servers), preserve existing state.
 */
export function resolveSessionRowThinking(params: {
    active: boolean;
    activeAt: number;
    hibernated?: boolean;
    serverThinking?: boolean;
    existing?: ThinkingStateValue | null;
    hasNewerLiveSignal: boolean;
    now?: number;
}): ThinkingStateValue {
    if (!params.active || params.hibernated) {
        return { thinking: false, thinkingAt: 0 };
    }
    if (params.hasNewerLiveSignal) {
        return {
            thinking: params.existing?.thinking ?? false,
            thinkingAt: params.existing?.thinkingAt ?? 0,
        };
    }
    if (typeof params.serverThinking === 'boolean') {
        if (!params.serverThinking) {
            return { thinking: false, thinkingAt: 0 };
        }
        const existingAt = params.existing?.thinking ? params.existing.thinkingAt : 0;
        return {
            thinking: true,
            thinkingAt: existingAt || params.activeAt || (params.now ?? Date.now()),
        };
    }
    return {
        thinking: params.existing?.thinking ?? false,
        thinkingAt: params.existing?.thinkingAt ?? 0,
    };
}

/**
 * Reconciles all in-memory sessions against the server's authoritative list of
 * currently-thinking session IDs. Sessions that received a live WebSocket signal
 * after the HTTP snapshot request began are skipped so fresh pushes are not clobbered.
 */
export function reconcileThinkingStatesSnapshot(
    sessions: Record<string, Session>,
    thinkingSessionIds: ReadonlySet<string>,
    options?: { skipSessionIds?: ReadonlySet<string>; now?: number },
): { changed: boolean; sessions: Record<string, Session> } {
    const skip = options?.skipSessionIds;
    const now = options?.now ?? Date.now();
    let changed = false;
    let nextSessions: Record<string, Session> | null = null;

    for (const [id, session] of Object.entries(sessions)) {
        if (skip?.has(id)) {
            continue;
        }
        const nextThinking = session.active && !session.hibernated && thinkingSessionIds.has(id);
        if (session.thinking === nextThinking) {
            continue;
        }
        if (!nextSessions) {
            nextSessions = { ...sessions };
        }
        nextSessions[id] = {
            ...session,
            thinking: nextThinking,
            thinkingAt: nextThinking ? (session.thinkingAt || session.activeAt || now) : 0,
            ...(nextThinking ? { awaitingResponseSince: null } : {}),
        };
        changed = true;
    }

    return {
        changed,
        sessions: nextSessions ?? sessions,
    };
}
