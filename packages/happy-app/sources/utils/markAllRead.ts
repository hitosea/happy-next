import type { Session } from '@/sync/storageTypes';
import type { SessionListSelection, SessionMachineGroup } from '@/components/sessionListScope';
import { collectUnreadDescendantSubsessions } from '@/components/subsessionTree';
import { hasVisibleUnreadCompletionSince } from '@/utils/sessionAttention';

/** Minimum number of unread items before surfacing the batch "mark all read" button. */
export const MARK_ALL_READ_MIN_COUNT = 2;

export type SessionReadScopeSource = {
    activeSessions: readonly Session[];
    disconnectedSessions: readonly Session[];
    groups: readonly SessionMachineGroup[];
    sharedSessions: readonly Session[];
    sharedByMeSessions: readonly Session[];
};

/**
 * Returns the deduplicated list of sessions belonging to a list selection
 * (`'all'`, `'shared'`, `'sharedByMe'`, or a specific machine ID).
 */
export function getSessionsForSelection(
    source: SessionReadScopeSource,
    selection: SessionListSelection,
): Session[] {
    if (selection === 'shared') {
        return [...source.sharedSessions];
    }
    if (selection === 'sharedByMe') {
        return [...source.sharedByMeSessions];
    }
    if (selection === 'all') {
        const seen = new Set<string>();
        const combined: Session[] = [];
        for (const list of [
            source.activeSessions,
            source.disconnectedSessions,
            source.sharedSessions,
            source.sharedByMeSessions,
        ]) {
            for (const session of list) {
                if (seen.has(session.id)) continue;
                seen.add(session.id);
                combined.push(session);
            }
        }
        return combined;
    }
    const group = source.groups.find((item) => !item.unknown && item.id === selection);
    return group ? [...group.sessions] : [];
}

/**
 * Collects all session IDs in `sessions` that currently show an unread completion dot,
 * including any unread descendant subsessions in `allSessions`, deduplicated.
 */
export function collectUnreadSessionIds(
    sessions: readonly Session[],
    allSessions: Readonly<Record<string, Session>>,
    getLocalLastViewedAt: (sessionId: string) => number,
    now: number = Date.now(),
): string[] {
    const ids = new Set<string>();
    for (const session of sessions) {
        if (hasVisibleUnreadCompletionSince(session, getLocalLastViewedAt(session.id), now)) {
            ids.add(session.id);
        }
        const unreadDescendants = collectUnreadDescendantSubsessions(
            session.id,
            allSessions,
            getLocalLastViewedAt,
            now,
        );
        for (const child of unreadDescendants) {
            ids.add(child.id);
        }
    }
    return Array.from(ids);
}
