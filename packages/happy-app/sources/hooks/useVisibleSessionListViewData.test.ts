import { describe, expect, it } from 'vitest';
import { shouldHideScheduledSessionFromMainList } from '@/utils/scheduledSessionVisibility';
import type { Session } from '@/sync/storageTypes';

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess_1',
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: {
            path: '/repo',
            host: 'dev',
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

describe('shouldHideScheduledSessionFromMainList', () => {
    it('never hides normal sessions', () => {
        expect(shouldHideScheduledSessionFromMainList(makeSession())).toBe(false);
    });

    it('hides idle scheduled sessions when hideFromMainList is enabled', () => {
        const s = makeSession({
            metadata: {
                path: '/repo',
                host: 'dev',
                scheduledTask: { taskId: 'st_1', runId: 'run_1', hideFromMainList: true },
            },
        });
        expect(shouldHideScheduledSessionFromMainList(s)).toBe(true);
    });

    it('surfaces scheduled sessions while thinking or awaiting permission approval', () => {
        const thinking = makeSession({
            thinking: true,
            metadata: {
                path: '/repo',
                host: 'dev',
                scheduledTask: { taskId: 'st_1', runId: 'run_1', hideFromMainList: true },
            },
        });
        expect(shouldHideScheduledSessionFromMainList(thinking)).toBe(false);

        const awaitingApproval = makeSession({
            thinking: false,
            agentState: {
                requests: {
                    req_1: { tool: 'Bash', arguments: {}, createdAt: 1000 },
                },
            },
            metadata: {
                path: '/repo',
                host: 'dev',
                scheduledTask: { taskId: 'st_1', runId: 'run_1', hideFromMainList: true },
            },
        });
        expect(shouldHideScheduledSessionFromMainList(awaitingApproval)).toBe(false);
    });
});
