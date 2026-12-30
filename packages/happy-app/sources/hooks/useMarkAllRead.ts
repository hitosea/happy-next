import * as React from 'react';
import { storage } from '@/sync/storage';
import { sessionLastViewedAt, sync } from '@/sync/sync';
import { t } from '@/text';
import { hapticsLight } from '@/components/haptics';
import { showToast } from '@/components/Toast';
import { hasUnreadChangelogSnapshot, markChangelogAsRead } from '@/hooks/useChangelog';
import type { SessionListScope } from '@/hooks/useSessionListScope';
import type { SessionListSelection } from '@/components/sessionListScope';
import { isUnreadNotice } from '@/utils/inboxFeed';
import { collectUnreadSessionIds, getSessionsForSelection } from '@/utils/markAllRead';
import { getUnreadScheduledTasks } from '@/utils/scheduledTaskDot';

/**
 * Whether any inbox notification (unread notice or unread changelog entry) can be marked as read.
 */
export function hasUnreadInboxItems(): boolean {
    if (hasUnreadChangelogSnapshot()) return true;
    return storage.getState().feedItems.some(isUnreadNotice);
}

/**
 * Marks all unread inbox notices (local immediate + server batch sync) and any unread changelog
 * entry as read, displaying toast feedback when at least one item was dismissed.
 */
export function markAllInboxReadWithFeedback(): number {
    const noticeCount = sync.markAllNoticesRead();
    const changelogMarked = markChangelogAsRead();
    const count = noticeCount + (changelogMarked ? 1 : 0);
    if (count > 0) {
        hapticsLight();
        showToast(t('inbox.markedAllRead', { count }));
    }
    return count;
}

/**
 * Whether any scheduled task currently has a dismissible unread indicator.
 */
export function hasUnreadScheduledTasks(): boolean {
    const state = storage.getState();
    if ((state.scheduledTasksSummary?.unreadCount ?? 0) > 0) {
        return true;
    }
    return getUnreadScheduledTasks(state.scheduledTasks, state.scheduledTaskLastViewedAt).length > 0;
}

/**
 * Marks all unread scheduled tasks as viewed (local immediate + server batch sync)
 * and displays a toast feedback when at least one task was dismissed.
 */
export function markAllScheduledTasksReadWithFeedback(): number {
    const count = sync.markAllScheduledTasksViewed();
    if (count > 0) {
        hapticsLight();
        showToast(t('scheduledTasks.markedAllRead', { count }));
    }
    return count;
}

function getSelectionLabel(scope: SessionListScope, selection: SessionListSelection): string | null {
    if (selection === 'all') return null;
    if (selection === 'shared') return t('session.sharing.sharedWithMeSessions');
    if (selection === 'sharedByMe') return t('session.sharing.sharedByMeSessions');
    const group = scope.groups.find((item) => !item.unknown && item.id === selection);
    return group?.name ?? null;
}

/**
 * Collects unread session IDs (including unread descendant subsessions) for a given scope selection.
 */
export function getUnreadSessionIdsForSelection(
    scope: SessionListScope,
    selection: SessionListSelection,
): string[] {
    const sessions = getSessionsForSelection(scope, selection);
    return collectUnreadSessionIds(
        sessions,
        storage.getState().sessions,
        (id) => sessionLastViewedAt.get(id) ?? 0,
    );
}

/**
 * Marks all unread sessions in `selection` as read and shows toast feedback when at least one was marked.
 */
export function markScopeReadWithFeedback(
    scope: SessionListScope,
    selection: SessionListSelection,
): number {
    const unreadIds = getUnreadSessionIdsForSelection(scope, selection);
    if (unreadIds.length === 0) return 0;

    sync.markSessionsRead(unreadIds);
    hapticsLight();

    const scopeName = getSelectionLabel(scope, selection);
    showToast(
        scopeName
            ? t('sessionScope.markedScopeSessionsRead', { name: scopeName, count: unreadIds.length })
            : t('sessionScope.markedAllSessionsRead', { count: unreadIds.length }),
    );
    return unreadIds.length;
}

/**
 * Reactive unread session count and mark-read handler for the currently selected session list scope.
 */
export function useCurrentScopeMarkRead(scope: SessionListScope) {
    const scopeSessions = React.useMemo(
        () => getSessionsForSelection(scope, scope.selection),
        [scope],
    );
    const unreadCount = storage((state) =>
        collectUnreadSessionIds(
            scopeSessions,
            state.sessions,
            (id) => sessionLastViewedAt.get(id) ?? 0,
        ).length,
    );

    const scopeRef = React.useRef(scope);
    scopeRef.current = scope;

    const markCurrentScopeRead = React.useCallback(() => {
        markScopeReadWithFeedback(scopeRef.current, scopeRef.current.selection);
    }, []);

    return {
        unreadCount,
        markCurrentScopeRead,
    };
}
