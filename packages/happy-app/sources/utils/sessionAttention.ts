import type { Session } from '@/sync/storageTypes';
import { isSessionArchived } from '@/utils/sessionLifecycle';

const COMPLETION_ATTENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A completion the unread dot could still speak for, before anyone's dismissal is considered: a
 * finished task on a session that is still active, recent enough to be worth surfacing.
 */
export function hasLiveCompletion(session: Session, now: number = Date.now()): boolean {
    const taskCompleted = session.agentState?.taskCompleted;
    if (!taskCompleted || !session.active || isSessionArchived(session)) {
        return false;
    }
    return now - taskCompleted <= COMPLETION_ATTENTION_MAX_AGE_MS;
}

export function hasUnreadCompletionSince(
    session: Session,
    localLastViewedAt: number,
    now: number = Date.now(),
): boolean {
    if (!hasLiveCompletion(session, now)) {
        return false;
    }

    const taskCompleted = session.agentState?.taskCompleted ?? 0;
    const syncedDismissedAt = session.metadata?.completionDismissedAt ?? 0;
    return taskCompleted > Math.max(localLastViewedAt, syncedDismissedAt);
}

/**
 * Whether a session row currently displays an unread completion dot.
 * Mirrors `useSessionStatus`: when online and actively pulsing (syncing, waiting for permission,
 * thinking, or optimistically awaiting a response), the pulsing status takes precedence over the
 * unread dot.
 */
export function hasVisibleUnreadCompletionSince(
    session: Session,
    localLastViewedAt: number,
    now: number = Date.now(),
    awaitingResponseMaxMs: number = 120_000,
): boolean {
    if (!hasUnreadCompletionSince(session, localLastViewedAt, now)) {
        return false;
    }

    const isOnline = session.presence === 'online';
    if (!isOnline) {
        return true;
    }
    if (session.messageSyncing === true) return false;
    if (session.agentState?.requests && Object.keys(session.agentState.requests).length > 0) return false;
    if (session.thinking === true) return false;
    if (session.awaitingResponseSince != null && now - session.awaitingResponseSince < awaitingResponseMaxMs) {
        return false;
    }
    return true;
}
