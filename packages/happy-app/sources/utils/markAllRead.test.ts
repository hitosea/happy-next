import { describe, expect, it } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import { collectUnreadSessionIds, getSessionsForSelection } from './markAllRead';

const NOW = 1_700_000_000_000;

function makeSession(overrides: Partial<Session> & { id: string }): Session {
    return {
        seq: 1,
        createdAt: NOW - 10_000,
        updatedAt: NOW - 1_000,
        active: true,
        activeAt: NOW - 1_000,
        metadata: { path: '/repo', host: 'mac', machineId: 'm1' },
        metadataVersion: 1,
        agentState: { taskCompleted: NOW - 500 },
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

describe('getSessionsForSelection', () => {
    const s1 = makeSession({ id: 's1' });
    const s2 = makeSession({ id: 's2', metadata: { path: '/repo', host: 'linux', machineId: 'm2' } });
    const shared = makeSession({ id: 'shared1', accessLevel: 'view' });
    const sharedByMe = makeSession({ id: 's1' });

    const source = {
        activeSessions: [s1, s2],
        disconnectedSessions: [],
        groups: [
            { id: 'm1', name: 'Mac', online: true, unknown: false, sessions: [s1], dot: 'completed' as const },
            { id: 'm2', name: 'Linux', online: true, unknown: false, sessions: [s2], dot: 'completed' as const },
        ],
        sharedSessions: [shared],
        sharedByMeSessions: [sharedByMe],
    };

    it('returns deduplicated sessions across all buckets for "all"', () => {
        expect(getSessionsForSelection(source, 'all').map((s) => s.id)).toEqual(['s1', 's2', 'shared1']);
    });

    it('returns only sessions for the selected machine or sharing bucket', () => {
        expect(getSessionsForSelection(source, 'm1').map((s) => s.id)).toEqual(['s1']);
        expect(getSessionsForSelection(source, 'm2').map((s) => s.id)).toEqual(['s2']);
        expect(getSessionsForSelection(source, 'shared').map((s) => s.id)).toEqual(['shared1']);
        expect(getSessionsForSelection(source, 'sharedByMe').map((s) => s.id)).toEqual(['s1']);
        expect(getSessionsForSelection(source, 'missing')).toEqual([]);
    });
});

describe('collectUnreadSessionIds', () => {
    it('collects visible unread sessions and their unread descendant subsessions, skipping pulsing/read ones', () => {
        const unreadParent = makeSession({ id: 'p1' });
        const readParent = makeSession({
            id: 'p2',
            metadata: { path: '/repo', host: 'mac', machineId: 'm1', completionDismissedAt: NOW },
        });
        const unreadChildOfReadParent = makeSession({
            id: 'c1',
            parentSessionId: 'p2',
        });
        const thinkingSession = makeSession({
            id: 'p3',
            thinking: true,
        });
        const permissionSession = makeSession({
            id: 'p4',
            agentState: {
                taskCompleted: NOW - 500,
                requests: { req1: { tool: 'Bash', arguments: {} } },
            },
        });

        const allSessions: Record<string, Session> = {
            p1: unreadParent,
            p2: readParent,
            c1: unreadChildOfReadParent,
            p3: thinkingSession,
            p4: permissionSession,
        };

        const ids = collectUnreadSessionIds(
            [unreadParent, readParent, thinkingSession, permissionSession],
            allSessions,
            () => 0,
            NOW,
        );
        expect(ids).toEqual(['p1', 'c1']);
    });

    it('respects local lastViewedAt timestamps', () => {
        const s1 = makeSession({ id: 's1' });
        const s2 = makeSession({ id: 's2' });
        const ids = collectUnreadSessionIds(
            [s1, s2],
            { s1, s2 },
            (id) => (id === 's1' ? NOW : 0),
            NOW,
        );
        expect(ids).toEqual(['s2']);
    });
});
