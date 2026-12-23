import { describe, expect, it } from 'vitest';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import {
    buildEnabledTaskSections,
    buildInactiveTaskSections,
    flattenScheduledTaskSections,
    shouldShowInactiveFilterChips,
} from './scheduledTaskGrouping';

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

describe('scheduledTaskGrouping', () => {
    const now = new Date(2026, 11, 23, 7, 0, 0); // local 2026-12-23 07:00
    const todayIso = (hour: number, minute = 0) => new Date(2026, 11, 23, hour, minute, 0).toISOString();
    const tomorrowIso = (hour: number, minute = 0) => new Date(2026, 11, 24, hour, minute, 0).toISOString();
    const yesterdayIso = (hour: number, minute = 0) => new Date(2026, 11, 22, hour, minute, 0).toISOString();

    it('collapses sparse enabled lists (< 5 tasks) into a single flat section sorted by running then nextRunAt', () => {
        const tUpcoming = makeTask('upcoming', {
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: tomorrowIso(10) },
            nextRunAt: tomorrowIso(10),
        });
        const tToday = makeTask('today', {
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: todayIso(9) },
            nextRunAt: todayIso(9),
        });
        const tRunning = makeTask('running', {
            lastRunStatus: 'running',
            nextRunAt: tomorrowIso(18),
        });

        const sections = buildEnabledTaskSections([tUpcoming, tToday, tRunning], now);
        expect(sections).toHaveLength(1);
        expect(sections[0].key).toBe('flat');
        expect(sections[0].tasks.map((t) => t.id)).toEqual(['running', 'today', 'upcoming']);
    });

    it('splits rich enabled lists (>= 5 tasks across multiple buckets) into today, recurring, and upcoming', () => {
        const tasks = [
            makeTask('u1', {
                scheduleKind: 'once',
                scheduleSpec: { kind: 'once', runAt: tomorrowIso(11) },
                nextRunAt: tomorrowIso(11),
            }),
            makeTask('r1', {
                scheduleKind: 'weekly',
                scheduleSpec: { kind: 'weekly', daysOfWeek: [5], hour: 18, minute: 30 },
                nextRunAt: tomorrowIso(18, 30),
            }),
            makeTask('t2', {
                scheduleKind: 'daily',
                scheduleSpec: { kind: 'daily', hour: 10, minute: 0 },
                nextRunAt: todayIso(10),
            }),
            makeTask('t1', {
                scheduleKind: 'once',
                scheduleSpec: { kind: 'once', runAt: todayIso(8, 30) },
                nextRunAt: todayIso(8, 30),
            }),
            makeTask('r2', {
                scheduleKind: 'daily',
                scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
                nextRunAt: tomorrowIso(9),
            }),
        ];

        const sections = buildEnabledTaskSections(tasks, now);
        expect(sections.map((s) => s.key)).toEqual(['today', 'recurring', 'upcoming']);
        expect(sections[0].tasks.map((t) => t.id)).toEqual(['t1', 't2']);
        expect(sections[1].tasks.map((t) => t.id)).toEqual(['r2', 'r1']);
        expect(sections[2].tasks.map((t) => t.id)).toEqual(['u1']);

        const flat = flattenScheduledTaskSections(sections);
        expect(flat.map((r) => r.key)).toEqual([
            'sec_today', 't1', 't2',
            'sec_recurring', 'r2', 'r1',
            'sec_upcoming', 'u1',
        ]);
    });

    it('collapses single-bucket enabled lists even when >= 5 tasks', () => {
        const tasks = Array.from({ length: 6 }, (_, i) => makeTask(`t${i}`, {
            nextRunAt: todayIso(8 + i),
        }));
        const sections = buildEnabledTaskSections(tasks, now);
        expect(sections).toHaveLength(1);
        expect(sections[0].key).toBe('flat');
    });

    it('handles inactive sections adaptively and hides filter chips when only one kind exists', () => {
        const nowMs = now.getTime();
        const done1 = makeTask('d1', {
            enabled: false,
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: yesterdayIso(10) },
        });
        const done2 = makeTask('d2', {
            enabled: false,
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: yesterdayIso(12) },
        });
        const done3 = makeTask('d3', {
            enabled: false,
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: yesterdayIso(14) },
        });
        const paused1 = makeTask('p1', {
            enabled: false,
            scheduleKind: 'daily',
            scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
        });

        // Sparse mixed list (3 items) stays flat
        expect(buildInactiveTaskSections([done1, done2, paused1], 'all', nowMs).map((s) => s.key)).toEqual(['flat']);

        // Larger mixed list (>= 4 items) splits paused above completed
        const mixed = buildInactiveTaskSections([done1, done2, done3, paused1], 'all', nowMs);
        expect(mixed.map((s) => s.key)).toEqual(['paused', 'completed']);
        expect(mixed[0].tasks.map((t) => t.id)).toEqual(['p1']);
        expect(mixed[1].tasks.map((t) => t.id)).toEqual(['d1', 'd2', 'd3']);

        // Filtered view stays flat (no redundant header)
        expect(buildInactiveTaskSections([done1, done2, done3, paused1], 'completed', nowMs).map((s) => s.key)).toEqual(['flat']);

        // Filter chip visibility
        expect(shouldShowInactiveFilterChips({ completedCount: 5, pausedCount: 0, activeFilter: 'all' })).toBe(false);
        expect(shouldShowInactiveFilterChips({ completedCount: 0, pausedCount: 3, activeFilter: 'all' })).toBe(false);
        expect(shouldShowInactiveFilterChips({ completedCount: 5, pausedCount: 2, activeFilter: 'all' })).toBe(true);
        expect(shouldShowInactiveFilterChips({ completedCount: 5, pausedCount: 0, activeFilter: 'paused' })).toBe(true);
    });
});
