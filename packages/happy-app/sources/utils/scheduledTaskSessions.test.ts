import { describe, expect, it } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import { getArchivableReuseSession, getArchivableScheduledTaskSessions } from './scheduledTaskSessions';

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
