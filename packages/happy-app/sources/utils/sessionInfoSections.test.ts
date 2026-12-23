import { describe, expect, it } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import {
    isScheduledTaskCompleted,
    isScheduledTaskInactive,
    partitionSessionScheduledTasks,
    partitionSessionSubsessions,
} from './sessionInfoSections';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
    return {
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: null,
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

function makeTask(
    overrides: Partial<DecryptedScheduledTask> & { id: string },
): DecryptedScheduledTask {
    return {
        machineId: 'm1',
        enabled: true,
        scheduleKind: 'daily',
        scheduleSpec: { kind: 'daily', hour: 9, minute: 0, weekdaysOnly: false },
        timezone: 'UTC',
        nextRunAt: '2026-12-24T09:00:00.000Z',
        lastRunAt: null,
        lastRunStatus: null,
        overlapPolicy: 'skip',
        offlinePolicy: 'skip',
        offlineGraceSec: 3600,
        timeoutSec: 3600,
        notifyPolicy: 'always',
        sessionMode: 'reuse',
        reuseSessionId: 's1',
        externalSource: null,
        externalResourceId: null,
        payloadVersion: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        envelope: null,
        ...overrides,
    };
}

describe('partitionSessionSubsessions', () => {
    it('hides archived subsessions by default and shows them after active ones when toggled on', () => {
        const activeOnline = makeSession({ id: 'a1', active: true });
        const activeOffline = makeSession({ id: 'a2', active: false, presence: 1000 });
        const archivedMeta = makeSession({
            id: 'z1',
            active: false,
            metadata: { path: '/p', host: 'h', lifecycleState: 'archived' },
        });
        const archivedStatus = makeSession({
            id: 'z2',
            active: false,
            subsessionStatus: 'archived',
        });

        const hidden = partitionSessionSubsessions(
            [activeOnline, archivedMeta, activeOffline, archivedStatus],
            false,
        );
        expect(hidden.visibleSubsessions.map((s) => s.id)).toEqual(['a1', 'a2']);
        expect(hidden.archivedCount).toBe(2);
        expect(hidden.hasArchived).toBe(true);
        expect(hidden.allHidden).toBe(false);

        const shown = partitionSessionSubsessions(
            [activeOnline, archivedMeta, activeOffline, archivedStatus],
            true,
        );
        expect(shown.visibleSubsessions.map((s) => s.id)).toEqual(['a1', 'a2', 'z1', 'z2']);
        expect(shown.allHidden).toBe(false);
    });

    it('marks allHidden when every subsession is archived and showArchived is false', () => {
        const archivedOnly = [
            makeSession({ id: 'z1', active: false, subsessionStatus: 'archived' }),
            makeSession({ id: 'z2', active: false, metadata: { path: '/p', host: 'h', lifecycleState: 'archived' } }),
        ];

        const hidden = partitionSessionSubsessions(archivedOnly, false);
        expect(hidden.visibleSubsessions).toEqual([]);
        expect(hidden.archivedCount).toBe(2);
        expect(hidden.hasArchived).toBe(true);
        expect(hidden.allHidden).toBe(true);

        const shown = partitionSessionSubsessions(archivedOnly, true);
        expect(shown.visibleSubsessions.map((s) => s.id)).toEqual(['z1', 'z2']);
        expect(shown.allHidden).toBe(false);
    });

    it('reports hasArchived=false when no subsession is archived', () => {
        const result = partitionSessionSubsessions([makeSession({ id: 'a1' })], false);
        expect(result.hasArchived).toBe(false);
        expect(result.archivedCount).toBe(0);
        expect(result.allHidden).toBe(false);
    });
});

describe('scheduled task helpers and partitionSessionScheduledTasks', () => {
    it('classifies running, paused, and completed one-time tasks accurately', () => {
        const activeDaily = makeTask({ id: 't1', enabled: true, nextRunAt: '2026-12-24T09:00:00.000Z' });
        const pausedDaily = makeTask({ id: 't2', enabled: false, nextRunAt: null });
        const completedOnce = makeTask({
            id: 't3',
            enabled: false,
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: '2026-12-20T09:00:00.000Z' },
            nextRunAt: null,
            lastRunAt: '2026-12-20T09:00:02.000Z',
            lastRunStatus: 'succeeded',
        });
        const runningOnce = makeTask({
            id: 't4',
            enabled: false,
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: '2026-12-23T03:00:00.000Z' },
            nextRunAt: null,
            lastRunAt: '2026-12-23T03:00:01.000Z',
            lastRunStatus: 'running',
        });
        const enabledNoNext = makeTask({ id: 't5', enabled: true, nextRunAt: null });

        expect(isScheduledTaskInactive(activeDaily)).toBe(false);
        expect(isScheduledTaskCompleted(activeDaily)).toBe(false);

        expect(isScheduledTaskInactive(pausedDaily)).toBe(true);
        expect(isScheduledTaskCompleted(pausedDaily)).toBe(false);

        expect(isScheduledTaskInactive(completedOnce)).toBe(true);
        expect(isScheduledTaskCompleted(completedOnce)).toBe(true);

        expect(isScheduledTaskInactive(runningOnce)).toBe(false);
        expect(isScheduledTaskCompleted(runningOnce)).toBe(false);

        expect(isScheduledTaskInactive(enabledNoNext)).toBe(true);
    });

    it('hides paused/completed tasks by default and reveals them when toggled on', () => {
        const active = makeTask({ id: 'active', enabled: true });
        const paused = makeTask({ id: 'paused', enabled: false, nextRunAt: null });
        const completed = makeTask({
            id: 'completed',
            enabled: false,
            scheduleKind: 'once',
            nextRunAt: null,
            lastRunAt: '2026-12-22T09:00:00.000Z',
            lastRunStatus: 'succeeded',
        });

        const hidden = partitionSessionScheduledTasks([active, paused, completed], false);
        expect(hidden.visibleTasks.map((t) => t.id)).toEqual(['active']);
        expect(hidden.inactiveCount).toBe(2);
        expect(hidden.hasInactive).toBe(true);
        expect(hidden.allHidden).toBe(false);

        const shown = partitionSessionScheduledTasks([active, paused, completed], true);
        expect(shown.visibleTasks.map((t) => t.id)).toEqual(['active', 'paused', 'completed']);
        expect(shown.allHidden).toBe(false);
    });

    it('treats a deleted originating task as inactive only after scheduledTasksLoaded is true', () => {
        const loading = partitionSessionScheduledTasks([], false, {
            missingOriginTask: true,
            scheduledTasksLoaded: false,
        });
        expect(loading.showMissingOriginTask).toBe(true);
        expect(loading.hasInactive).toBe(false);
        expect(loading.allHidden).toBe(false);

        const loadedHidden = partitionSessionScheduledTasks([], false, {
            missingOriginTask: true,
            scheduledTasksLoaded: true,
        });
        expect(loadedHidden.showMissingOriginTask).toBe(false);
        expect(loadedHidden.inactiveCount).toBe(1);
        expect(loadedHidden.hasInactive).toBe(true);
        expect(loadedHidden.allHidden).toBe(true);

        const loadedShown = partitionSessionScheduledTasks([], true, {
            missingOriginTask: true,
            scheduledTasksLoaded: true,
        });
        expect(loadedShown.showMissingOriginTask).toBe(true);
        expect(loadedShown.allHidden).toBe(false);
    });
});
