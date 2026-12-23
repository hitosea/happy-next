import { describe, expect, it } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import {
    getArchivableReuseSession,
    getArchivableScheduledTaskSessions,
    getEnabledReuseScheduledTasksForSession,
    getSessionLinkedScheduledTasks,
    hasPendingScheduledTaskForSession,
} from './scheduledTaskSessions';

const NOW = 1_700_000_000_000;

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        seq: 1,
        createdAt: NOW - 10_000,
        updatedAt: NOW - 5_000,
        active: true,
        activeAt: NOW - 1_000,
        metadata: {
            path: '/repo',
            host: 'mac',
            machineId: 'm1',
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

describe('getArchivableScheduledTaskSessions', () => {
    it('matches active sessions tagged with metadata.scheduledTask.taskId', () => {
        const matching = makeSession({
            id: 's1',
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                scheduledTask: { taskId: 'task-1', runId: 'run-1' },
            },
        });
        const otherTask = makeSession({
            id: 's2',
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                scheduledTask: { taskId: 'task-2', runId: 'run-2' },
            },
        });

        const result = getArchivableScheduledTaskSessions(
            { id: 'task-1', reuseSessionId: null },
            { s1: matching, s2: otherTask },
            [],
            NOW,
        );

        expect(result.map((s) => s.id)).toEqual(['s1']);
    });

    it('includes reuseSessionId and run.sessionId without duplicates', () => {
        const s1 = makeSession({
            id: 's1',
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                scheduledTask: { taskId: 'task-1', runId: 'run-1' },
            },
        });
        const sReuse = makeSession({ id: 's-reuse' });
        const sRun = makeSession({ id: 's-run' });

        const result = getArchivableScheduledTaskSessions(
            { id: 'task-1', reuseSessionId: 's-reuse' },
            { s1, 's-reuse': sReuse, 's-run': sRun },
            [{ sessionId: 's1' }, { sessionId: 's-run' }],
            NOW,
        );

        expect(result.map((s) => s.id)).toEqual(['s1', 's-reuse', 's-run']);
    });

    it('includes recently disconnected non-archived sessions and excludes archived or shared sessions', () => {
        const disconnected = makeSession({
            id: 's-disconnected',
            active: false,
            activeAt: NOW - 60_000,
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                scheduledTask: { taskId: 'task-1', runId: 'run-1' },
            },
        });
        const archived = makeSession({
            id: 's-archived',
            active: false,
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                lifecycleState: 'archived',
                scheduledTask: { taskId: 'task-1', runId: 'run-2' },
            },
        });
        const shared = makeSession({
            id: 's-shared',
            active: true,
            accessLevel: 'view',
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                scheduledTask: { taskId: 'task-1', runId: 'run-3' },
            },
        });

        const result = getArchivableScheduledTaskSessions(
            { id: 'task-1', reuseSessionId: null },
            {
                's-disconnected': disconnected,
                's-archived': archived,
                's-shared': shared,
            },
            [],
            NOW,
        );

        expect(result.map((s) => s.id)).toEqual(['s-disconnected']);
    });
});

describe('getArchivableReuseSession', () => {
    it('returns the bound session while it is still running', () => {
        const bound = makeSession({ id: 'bound' });
        expect(getArchivableReuseSession({ reuseSessionId: 'bound' }, { bound }, NOW)).toBe(bound);
    });

    it('returns null when nothing is bound, or the bound session is archived or shared', () => {
        const archived = makeSession({
            id: 'archived',
            metadata: { path: '/repo', host: 'mac', machineId: 'm1', lifecycleState: 'archived' },
        });
        const shared = makeSession({ id: 'shared', accessLevel: 'edit' });
        const sessions = { archived, shared };
        expect(getArchivableReuseSession({ reuseSessionId: null }, sessions, NOW)).toBeNull();
        expect(getArchivableReuseSession({ reuseSessionId: 'missing' }, sessions, NOW)).toBeNull();
        expect(getArchivableReuseSession({ reuseSessionId: 'archived' }, sessions, NOW)).toBeNull();
        expect(getArchivableReuseSession({ reuseSessionId: 'shared' }, sessions, NOW)).toBeNull();
    });
});

function makeTask(overrides: Partial<DecryptedScheduledTask> & { id: string }): DecryptedScheduledTask {
    return {
        machineId: 'm1',
        enabled: true,
        scheduleKind: 'daily',
        scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
        timezone: 'UTC',
        nextRunAt: '2026-12-03T09:00:00.000Z',
        lastRunAt: null,
        lastRunStatus: null,
        overlapPolicy: 'skip',
        offlinePolicy: 'catch_up',
        offlineGraceSec: 3600,
        timeoutSec: 3600,
        notifyPolicy: 'on_error',
        sessionMode: 'reuse',
        reuseSessionId: null,
        externalSource: null,
        externalResourceId: null,
        payloadVersion: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        envelope: null,
        ...overrides,
    };
}

describe('getSessionLinkedScheduledTasks', () => {
    it('collects all tasks bound to reuse the session plus metadata origin without duplicates', () => {
        const session = makeSession({
            id: 's1',
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                scheduledTask: { taskId: 'task-origin', runId: 'run-1' },
            },
        });
        const tasks: DecryptedScheduledTask[] = [
            makeTask({ id: 'task-paused', enabled: false, reuseSessionId: 's1', updatedAt: '2026-12-02T12:00:00.000Z' }),
            makeTask({ id: 'task-other', reuseSessionId: 's2' }),
            makeTask({ id: 'task-active-old', enabled: true, reuseSessionId: 's1', updatedAt: '2026-12-02T08:00:00.000Z' }),
            makeTask({ id: 'task-active-new', enabled: true, reuseSessionId: 's1', updatedAt: '2026-12-02T10:00:00.000Z' }),
            makeTask({ id: 'task-origin', sessionMode: 'new', reuseSessionId: null }),
        ];

        const linked = getSessionLinkedScheduledTasks(session, tasks);
        expect(linked.map((t) => t.id)).toEqual([
            'task-active-new',
            'task-active-old',
            'task-paused',
            'task-origin',
        ]);
    });

    it('deduplicates when the originating task is also bound to reuse the session', () => {
        const session = makeSession({
            id: 's1',
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'm1',
                scheduledTask: { taskId: 'task-1', runId: 'run-1' },
            },
        });
        const tasks: DecryptedScheduledTask[] = [
            makeTask({ id: 'task-1', reuseSessionId: 's1' }),
        ];

        const linked = getSessionLinkedScheduledTasks(session, tasks);
        expect(linked.map((t) => t.id)).toEqual(['task-1']);
    });
});

describe('hasPendingScheduledTaskForSession', () => {
    it('returns true when a bound task is enabled with an upcoming nextRunAt', () => {
        const tasks = [
            makeTask({ id: 't1', reuseSessionId: 's1', enabled: true, nextRunAt: '2026-12-23T09:00:00.000Z' }),
        ];
        expect(hasPendingScheduledTaskForSession('s1', tasks)).toBe(true);
    });

    it('returns false when bound tasks are paused or completed', () => {
        const tasks = [
            makeTask({ id: 'paused', reuseSessionId: 's1', enabled: false, nextRunAt: null }),
            makeTask({ id: 'paused-with-next', reuseSessionId: 's1', enabled: false, nextRunAt: '2026-12-23T09:00:00.000Z' }),
            makeTask({ id: 'completed-once', reuseSessionId: 's1', enabled: false, scheduleKind: 'once', nextRunAt: null }),
            makeTask({ id: 'enabled-no-next', reuseSessionId: 's1', enabled: true, nextRunAt: null }),
        ];
        expect(hasPendingScheduledTaskForSession('s1', tasks)).toBe(false);
    });

    it('returns false for unbound tasks or tasks bound to other sessions', () => {
        const tasks = [
            makeTask({ id: 'new-mode', sessionMode: 'new', reuseSessionId: null, enabled: true, nextRunAt: '2026-12-23T09:00:00.000Z' }),
            makeTask({ id: 'other-session', reuseSessionId: 's2', enabled: true, nextRunAt: '2026-12-23T09:00:00.000Z' }),
        ];
        expect(hasPendingScheduledTaskForSession('s1', tasks)).toBe(false);
    });

    it('returns true if at least one bound task is still pending alongside inactive tasks', () => {
        const tasks = [
            makeTask({ id: 'paused', reuseSessionId: 's1', enabled: false, nextRunAt: null }),
            makeTask({ id: 'active', reuseSessionId: 's1', enabled: true, nextRunAt: '2026-12-23T09:00:00.000Z' }),
        ];
        expect(hasPendingScheduledTaskForSession('s1', tasks)).toBe(true);
    });
});

describe('getEnabledReuseScheduledTasksForSession', () => {
    it('returns only enabled reuse-mode tasks bound directly to the target session', () => {
        const tasks = [
            makeTask({ id: 'active-reuse-1', sessionMode: 'reuse', reuseSessionId: 's1', enabled: true }),
            makeTask({ id: 'active-reuse-2', sessionMode: 'reuse', reuseSessionId: 's1', enabled: true, nextRunAt: null }),
            makeTask({ id: 'paused-reuse', sessionMode: 'reuse', reuseSessionId: 's1', enabled: false }),
            makeTask({ id: 'new-mode', sessionMode: 'new', reuseSessionId: 's1', enabled: true }),
            makeTask({ id: 'other-session', sessionMode: 'reuse', reuseSessionId: 's2', enabled: true }),
        ];
        expect(getEnabledReuseScheduledTasksForSession('s1', tasks).map((t) => t.id)).toEqual([
            'active-reuse-1',
            'active-reuse-2',
        ]);
    });
});
