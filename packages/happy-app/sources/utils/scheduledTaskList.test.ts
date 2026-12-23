import { describe, expect, it } from 'vitest';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import {
    appendScheduledTaskTabPage,
    applyScheduledTaskTabHead,
    clearSummaryUnread,
    createInitialScheduledTaskTabs,
    deriveScheduledTasksSummary,
    mergeScheduledTasksCache,
    removeTaskFromScheduledTaskTabs,
    upsertTaskIntoScheduledTaskTabs,
} from './scheduledTaskList';

function makeTask(id: string, overrides: Partial<DecryptedScheduledTask> = {}): DecryptedScheduledTask {
    return {
        id,
        machineId: 'machine_1',
        enabled: true,
        scheduleKind: 'daily',
        scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
        timezone: 'UTC',
        nextRunAt: '2026-12-24T09:00:00.000Z',
        lastRunAt: null,
        lastRunStatus: null,
        lastViewedAt: null,
        overlapPolicy: 'skip',
        offlinePolicy: 'catch_up',
        offlineGraceSec: 3600,
        timeoutSec: 3600,
        notifyPolicy: 'on_error',
        sessionMode: 'new',
        reuseSessionId: null,
        externalSource: null,
        externalResourceId: null,
        payloadVersion: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        envelope: null,
        ...overrides,
    };
}

describe('scheduledTaskList utilities', () => {
    it('preserves previously loaded older pages when refreshing tab head with preserveOlder', () => {
        const t1 = makeTask('t1', { updatedAt: '2026-12-10T05:00:00.000Z' });
        const t2 = makeTask('t2', { updatedAt: '2026-12-10T04:00:00.000Z' });
        const t3 = makeTask('t3', { updatedAt: '2026-12-10T03:00:00.000Z' });
        const t4 = makeTask('t4', { updatedAt: '2026-12-10T02:00:00.000Z' });
        const tNew = makeTask('t0', { updatedAt: '2026-12-10T06:00:00.000Z' });

        const map = new Map([t1, t2, t3, t4, tNew].map((t) => [t.id, t]));
        const initial = applyScheduledTaskTabHead(
            createInitialScheduledTaskTabs().enabled,
            { tasks: [t1, t2], hasMore: true, nextCursor: `${t2.updatedAt}|${t2.id}` },
            map,
            false,
        );
        const afterPage2 = appendScheduledTaskTabPage(initial, {
            tasks: [t3, t4],
            hasMore: true,
            nextCursor: `${t4.updatedAt}|${t4.id}`,
        });
        expect(afterPage2.taskIds).toEqual(['t1', 't2', 't3', 't4']);

        const refreshed = applyScheduledTaskTabHead(
            afterPage2,
            { tasks: [tNew, t1], hasMore: true, nextCursor: `${t1.updatedAt}|${t1.id}` },
            map,
            true,
        );
        expect(refreshed.taskIds).toEqual(['t0', 't1', 't2', 't3', 't4']);
        expect(refreshed.hasMore).toBe(true);
        expect(refreshed.nextCursor).toBe(`${t4.updatedAt}|${t4.id}`);
    });

    it('moves a task across enabled and inactive tabs when toggled and removes on delete', () => {
        const t1 = makeTask('t1', { enabled: true, updatedAt: '2026-12-10T05:00:00.000Z' });
        const toggled = makeTask('t1', { enabled: false, updatedAt: '2026-12-10T06:00:00.000Z' });

        let tabs = createInitialScheduledTaskTabs();
        tabs.enabled = { taskIds: ['t1'], loaded: true, hasMore: false, nextCursor: null };
        tabs.inactive = { taskIds: ['t2'], loaded: true, hasMore: false, nextCursor: null };

        tabs = upsertTaskIntoScheduledTaskTabs(tabs, toggled, t1);
        expect(tabs.enabled.taskIds).toEqual([]);
        expect(tabs.inactive.taskIds).toEqual(['t1', 't2']);

        tabs = removeTaskFromScheduledTaskTabs(tabs, 't1');
        expect(tabs.inactive.taskIds).toEqual(['t2']);
    });

    it('merges cache without dropping tasks from other tabs', () => {
        const existing = [makeTask('a'), makeTask('b', { enabled: false })];
        const incoming = [makeTask('a', { updatedAt: '2026-12-12T00:00:00.000Z' }), makeTask('c')];
        const merged = mergeScheduledTasksCache(existing, incoming);
        expect(merged.map((t) => t.id)).toEqual(['a', 'b', 'c']);
        expect(merged[0].updatedAt).toBe('2026-12-12T00:00:00.000Z');
    });

    it('derives summary and clears unread dots cleanly while preserving running state', () => {
        const t1 = makeTask('t1', {
            enabled: true,
            reuseSessionId: 'sess_1',
            nextRunAt: '2026-12-25T00:00:00.000Z',
            lastRunAt: '2026-12-20T00:00:00.000Z',
            lastRunStatus: 'running',
        });
        const t2 = makeTask('t2', {
            enabled: false,
            nextRunAt: null,
            lastRunAt: '2026-12-20T00:00:00.000Z',
            lastRunStatus: 'failed',
        });

        const summary = deriveScheduledTasksSummary([t1, t2]);
        expect(summary).toEqual({
            enabledCount: 1,
            inactiveCount: 1,
            inactiveCompletedCount: 0,
            inactivePausedCount: 1,
            unreadCount: 1,
            dot: 'error',
            enabledDot: 'running',
            inactiveDot: 'error',
            hasRunning: true,
            pendingReuseSessionIds: ['sess_1'],
        });

        expect(clearSummaryUnread(summary)).toEqual({
            ...summary,
            unreadCount: 0,
            dot: 'running',
            enabledDot: 'running',
            inactiveDot: 'none',
        });
    });

    it('routes inactive tasks between paused and completed buckets accurately', () => {
        const pastRunAt = new Date(Date.now() - 3_600_000).toISOString();
        const doneTask = makeTask('done_1', {
            enabled: false,
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: pastRunAt },
            updatedAt: '2026-12-10T06:00:00.000Z',
        });
        const pausedTask = makeTask('paused_1', {
            enabled: false,
            scheduleKind: 'daily',
            scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
            updatedAt: '2026-12-10T07:00:00.000Z',
        });

        let tabs = createInitialScheduledTaskTabs();
        tabs.enabled.loaded = true;
        tabs.inactive.loaded = true;
        tabs.inactive_completed.loaded = true;
        tabs.inactive_paused.loaded = true;

        tabs = upsertTaskIntoScheduledTaskTabs(tabs, doneTask, undefined);
        tabs = upsertTaskIntoScheduledTaskTabs(tabs, pausedTask, undefined);

        expect(tabs.inactive.taskIds).toEqual(['paused_1', 'done_1']);
        expect(tabs.inactive_completed.taskIds).toEqual(['done_1']);
        expect(tabs.inactive_paused.taskIds).toEqual(['paused_1']);

        // Resuming pausedTask moves it out of inactive and inactive_paused into enabled
        const resumed = { ...pausedTask, enabled: true, updatedAt: '2026-12-10T08:00:00.000Z' };
        tabs = upsertTaskIntoScheduledTaskTabs(tabs, resumed, pausedTask);
        expect(tabs.enabled.taskIds).toEqual(['paused_1']);
        expect(tabs.inactive.taskIds).toEqual(['done_1']);
        expect(tabs.inactive_paused.taskIds).toEqual([]);
        expect(tabs.inactive_completed.taskIds).toEqual(['done_1']);
    });
});
