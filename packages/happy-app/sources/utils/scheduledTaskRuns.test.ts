import { describe, expect, it } from 'vitest';
import type { DecryptedScheduledTaskRun } from '@/sync/apiScheduledTasks';
import {
    appendScheduledTaskRunsPage,
    formatScheduledTaskRunsCount,
    mergeScheduledTaskRunsHead,
    prependScheduledTaskRun,
    type ScheduledTaskRunsPagination,
} from './scheduledTaskRuns';

function makeRun(id: string, createdAtIso: string, status: DecryptedScheduledTaskRun['status'] = 'succeeded'): DecryptedScheduledTaskRun {
    return {
        id,
        taskId: 'task_1',
        machineId: 'machine_1',
        triggerType: 'scheduled',
        scheduledFor: createdAtIso,
        status,
        sessionId: null,
        startedAt: createdAtIso,
        finishedAt: createdAtIso,
        errorCode: null,
        outputSummary: null,
        errorMessage: null,
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
    };
}

describe('scheduledTaskRuns pagination helpers', () => {
    it('preserves already-loaded older pages when a live head refresh arrives', () => {
        const existingRuns = [
            makeRun('run_05', '2026-12-02T05:00:00.000Z', 'running'),
            makeRun('run_04', '2026-12-02T04:00:00.000Z'),
            makeRun('run_03', '2026-12-02T03:00:00.000Z'),
            makeRun('run_02', '2026-12-02T02:00:00.000Z'),
        ];
        const existingMeta: ScheduledTaskRunsPagination = {
            hasMore: true,
            nextCursor: 'run_02',
            totalCount: 10,
        };

        // Live refresh returns newest 2 runs (a new run_06 and updated run_05)
        const incomingHead = [
            makeRun('run_06', '2026-12-02T06:00:00.000Z', 'running'),
            makeRun('run_05', '2026-12-02T05:00:00.000Z', 'succeeded'),
        ];
        const incomingMeta: ScheduledTaskRunsPagination = {
            hasMore: true,
            nextCursor: 'run_05',
            totalCount: 11,
        };

        const merged = mergeScheduledTaskRunsHead(existingRuns, existingMeta, incomingHead, incomingMeta);
        expect(merged.runs.map((r) => `${r.id}:${r.status}`)).toEqual([
            'run_06:running',
            'run_05:succeeded',
            'run_04:succeeded',
            'run_03:succeeded',
            'run_02:succeeded',
        ]);
        expect(merged.meta).toEqual({
            hasMore: true,
            nextCursor: 'run_02',
            totalCount: 11,
        });
    });

    it('keeps hasMore=false when all older runs were already loaded before a live head refresh', () => {
        const existingRuns = [
            makeRun('run_03', '2026-12-02T03:00:00.000Z'),
            makeRun('run_02', '2026-12-02T02:00:00.000Z'),
            makeRun('run_01', '2026-12-02T01:00:00.000Z'),
        ];
        const existingMeta: ScheduledTaskRunsPagination = {
            hasMore: false,
            nextCursor: null,
            totalCount: 3,
        };

        const incomingHead = [
            makeRun('run_04', '2026-12-02T04:00:00.000Z', 'running'),
            makeRun('run_03', '2026-12-02T03:00:00.000Z'),
        ];
        const incomingMeta: ScheduledTaskRunsPagination = {
            hasMore: true,
            nextCursor: 'run_03',
            totalCount: 4,
        };

        const merged = mergeScheduledTaskRunsHead(existingRuns, existingMeta, incomingHead, incomingMeta);
        expect(merged.runs.map((r) => r.id)).toEqual(['run_04', 'run_03', 'run_02', 'run_01']);
        expect(merged.meta).toEqual({
            hasMore: false,
            nextCursor: null,
            totalCount: 4,
        });
    });

    it('appends an older page with deduplication and updates cursor metadata', () => {
        const existingRuns = [
            makeRun('run_04', '2026-12-02T04:00:00.000Z'),
            makeRun('run_03', '2026-12-02T03:00:00.000Z'),
        ];
        const existingMeta: ScheduledTaskRunsPagination = {
            hasMore: true,
            nextCursor: 'run_03',
            totalCount: 4,
        };

        const appended = appendScheduledTaskRunsPage(existingRuns, existingMeta, {
            runs: [
                makeRun('run_03', '2026-12-02T03:00:00.000Z'),
                makeRun('run_02', '2026-12-02T02:00:00.000Z'),
                makeRun('run_01', '2026-12-02T01:00:00.000Z'),
            ],
            hasMore: false,
            nextCursor: null,
        });

        expect(appended.runs.map((r) => r.id)).toEqual(['run_04', 'run_03', 'run_02', 'run_01']);
        expect(appended.meta).toEqual({
            hasMore: false,
            nextCursor: null,
            totalCount: 4,
        });
    });

    it('prepends a newly triggered run and increments totalCount without resetting pagination cursor', () => {
        const existingRuns = [
            makeRun('run_03', '2026-12-02T03:00:00.000Z'),
            makeRun('run_02', '2026-12-02T02:00:00.000Z'),
        ];
        const existingMeta: ScheduledTaskRunsPagination = {
            hasMore: true,
            nextCursor: 'run_02',
            totalCount: 5,
        };

        const result = prependScheduledTaskRun(
            existingRuns,
            existingMeta,
            makeRun('run_04', '2026-12-02T04:00:00.000Z', 'dispatching'),
        );

        expect(result.runs.map((r) => r.id)).toEqual(['run_04', 'run_03', 'run_02']);
        expect(result.meta).toEqual({
            hasMore: true,
            nextCursor: 'run_02',
            totalCount: 6,
        });
    });

    it('formats run section counts across loaded/total, fully loaded, and legacy fallback states', () => {
        expect(formatScheduledTaskRunsCount(20, { hasMore: true, nextCursor: 'r20', totalCount: 85 })).toBe('20 / 85');
        expect(formatScheduledTaskRunsCount(40, { hasMore: true, nextCursor: 'r40', totalCount: 85 })).toBe('40 / 85');
        expect(formatScheduledTaskRunsCount(85, { hasMore: false, nextCursor: null, totalCount: 85 })).toBe('85');
        expect(formatScheduledTaskRunsCount(12, { hasMore: false, nextCursor: null, totalCount: 12 })).toBe('12');
        expect(formatScheduledTaskRunsCount(20, { hasMore: true, nextCursor: 'r20', totalCount: null })).toBe('20+');
        expect(formatScheduledTaskRunsCount(20, { hasMore: true, nextCursor: 'r20', totalCount: 20 })).toBe('20+');
        expect(formatScheduledTaskRunsCount(25, { hasMore: false, nextCursor: null, totalCount: null })).toBe('25');
        expect(formatScheduledTaskRunsCount(0, { hasMore: false, nextCursor: null, totalCount: 0 })).toBe('0');
    });
});
