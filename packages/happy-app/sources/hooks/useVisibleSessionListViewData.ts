import * as React from 'react';
import { SessionListViewItem, storage, useSessionListViewData, useSharedSessions, useOwnSessionsSharedByMe } from '@/sync/storage';
import { Session } from '@/sync/storageTypes';
import { compareSessionsByLastMessage, sessionLastMessageAt } from '@/utils/sessionLastMessageAt';

// Module-level 1-entry caches so the 5+ mounted components calling `useSessionListScope`
// (`SidebarView`, `SidebarSearchRow`, `SessionsListWrapper`, `SessionsList`, `MainView`) share
// a single derivation per store update instead of running the same O(N log N) work 5x.
let visibleDataCache: { data: SessionListViewItem[] | null; result: SessionListViewItem[] | null } | null = null;

// Returns only active sessions for the main "Active" tab
export function useVisibleSessionListViewData(): SessionListViewItem[] | null {
    const data = useSessionListViewData();

    return React.useMemo(() => {
        if (!data) {
            return data;
        }
        if (visibleDataCache && visibleDataCache.data === data) {
            return visibleDataCache.result;
        }

        const filtered: SessionListViewItem[] = [];
        let pendingProjectGroup: SessionListViewItem | null = null;
        let inSharedSection = false;
        let pendingSharedHeader: SessionListViewItem | null = null;

        for (const item of data) {
            // Keep shared section, but still filter inactive sessions within it
            if (item.type === 'header' && item.title === 'Shared with me') {
                inSharedSection = true;
                pendingSharedHeader = item;
                continue;
            }
            if (inSharedSection) {
                if (item.type === 'session' && item.session.active) {
                    if (pendingSharedHeader) {
                        filtered.push(pendingSharedHeader);
                        pendingSharedHeader = null;
                    }
                    filtered.push(item);
                }
                continue;
            }

            if (item.type === 'project-group') {
                pendingProjectGroup = item;
                continue;
            }

            if (item.type === 'session') {
                if (item.session.active) {
                    if (pendingProjectGroup) {
                        filtered.push(pendingProjectGroup);
                        pendingProjectGroup = null;
                    }
                    filtered.push(item);
                }
                continue;
            }

            pendingProjectGroup = null;

            if (item.type === 'active-sessions') {
                filtered.push(item);
            }
        }

        visibleDataCache = { data, result: filtered };
        return filtered;
    }, [data]);
}

// Returns only inactive sessions for the "Inactive" tab, grouped by date
export function useInactiveSessionListViewData(): SessionListViewItem[] | null {
    const data = useSessionListViewData();

    return React.useMemo(() => {
        if (!data) {
            return null;
        }

        // Collect all inactive sessions from the main list (excluding shared section)
        const inactiveSessions: Session[] = [];
        let inSharedSection = false;

        for (const item of data) {
            if (item.type === 'header' && item.title === 'Shared with me') {
                inSharedSection = true;
                continue;
            }
            if (inSharedSection) {
                continue;
            }
            if (item.type === 'session' && !item.session.active) {
                inactiveSessions.push(item.session);
            }
        }

        if (inactiveSessions.length === 0) {
            return [];
        }

        inactiveSessions.sort(compareSessionsByLastMessage);

        return groupSessionsByDate(inactiveSessions);
    }, [data]);
}

// Groups sessions by date with headers (Today, Yesterday, X days ago)
function groupSessionsByDate(sessions: Session[]): SessionListViewItem[] {
    const listData: SessionListViewItem[] = [];
    const now = new Date();
    const todayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterdayMs = todayMs - 24 * 60 * 60 * 1000;

    let currentDateGroup: Session[] = [];
    let currentDayKey = -1;

    const flushGroup = () => {
        if (currentDateGroup.length === 0 || currentDayKey < 0) return;

        let headerTitle: string;
        if (currentDayKey === todayMs) {
            headerTitle = 'Today';
        } else if (currentDayKey === yesterdayMs) {
            headerTitle = 'Yesterday';
        } else {
            const diffDays = Math.floor((todayMs - currentDayKey) / (1000 * 60 * 60 * 24));
            headerTitle = `${diffDays} days ago`;
        }

        listData.push({ type: 'header', title: headerTitle });
        for (const sess of currentDateGroup) {
            listData.push({ type: 'session', session: sess });
        }
    };

    for (const session of sessions) {
        const sessionDate = new Date(sessionLastMessageAt(session));
        const dayKey = new Date(sessionDate.getFullYear(), sessionDate.getMonth(), sessionDate.getDate()).getTime();

        if (currentDayKey !== dayKey) {
            flushGroup();
            currentDayKey = dayKey;
            currentDateGroup = [session];
        } else {
            currentDateGroup.push(session);
        }
    }
    flushGroup();

    return listData;
}

let sharedViewDataCache: { sessions: Session[]; result: SessionListViewItem[] } | null = null;

export function useSharedSessionListViewData(): SessionListViewItem[] | null {
    const sessions = useSharedSessions();
    const isReady = storage((state) => state.sessionListViewData !== null);

    return React.useMemo(() => {
        if (!isReady) {
            return null;
        }

        if (sharedViewDataCache && sharedViewDataCache.sessions === sessions) {
            return sharedViewDataCache.result;
        }

        if (sessions.length === 0) {
            const empty: SessionListViewItem[] = [];
            sharedViewDataCache = { sessions, result: empty };
            return empty;
        }

        const activeSessions: Session[] = [];
        const inactiveSessions: Session[] = [];

        for (const session of sessions) {
            if (session.active) {
                activeSessions.push(session);
            } else {
                inactiveSessions.push(session);
            }
        }

        activeSessions.sort(compareSessionsByLastMessage);
        inactiveSessions.sort(compareSessionsByLastMessage);

        const listData: SessionListViewItem[] = [];

        if (activeSessions.length > 0) {
            listData.push({ type: 'active-sessions', sessions: activeSessions });
        }

        listData.push(...groupSessionsByDate(inactiveSessions));

        sharedViewDataCache = { sessions, result: listData };
        return listData;
    }, [sessions, isReady]);
}

let sharedByMeViewDataCache: { sessions: Session[]; result: SessionListViewItem[] } | null = null;

// Returns list view data for sessions the current user has shared with others (isShared === true)
export function useSharedByMeSessionListViewData(): SessionListViewItem[] | null {
    const sharedByMe = useOwnSessionsSharedByMe();
    const isReady = storage((state) => state.sessionListViewData !== null);

    return React.useMemo(() => {
        if (!isReady) {
            return null;
        }

        if (sharedByMeViewDataCache && sharedByMeViewDataCache.sessions === sharedByMe) {
            return sharedByMeViewDataCache.result;
        }

        if (sharedByMe.length === 0) {
            const empty: SessionListViewItem[] = [];
            sharedByMeViewDataCache = { sessions: sharedByMe, result: empty };
            return empty;
        }

        const activeSessions: Session[] = [];
        const inactiveSessions: Session[] = [];

        for (const session of sharedByMe) {
            if (session.active) {
                activeSessions.push(session);
            } else {
                inactiveSessions.push(session);
            }
        }

        activeSessions.sort(compareSessionsByLastMessage);
        inactiveSessions.sort(compareSessionsByLastMessage);

        const listData: SessionListViewItem[] = [];

        if (activeSessions.length > 0) {
            listData.push({ type: 'active-sessions', sessions: activeSessions });
        }

        listData.push(...groupSessionsByDate(inactiveSessions));

        sharedByMeViewDataCache = { sessions: sharedByMe, result: listData };
        return listData;
    }, [sharedByMe, isReady]);
}
