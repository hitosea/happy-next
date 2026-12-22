import { describe, expect, it } from 'vitest';
import {
    getAggregatedScheduledTaskDot,
    getScheduledTaskDot,
    getScheduledTaskDotColor,
    getUnreadScheduledTasks,
    isScheduledTaskUnread,
} from './scheduledTaskDot';

const T1 = '2026-12-01T10:00:00.000Z';
const T1_MS = Date.parse(T1);

describe('getScheduledTaskDot', () => {
    it('returns running for active statuses regardless of lastViewedAt', () => {
        expect(getScheduledTaskDot({ lastRunStatus: 'running', lastRunAt: T1 }, T1_MS + 60_000)).toBe('running');
        expect(getScheduledTaskDot({ lastRunStatus: 'dispatching', lastRunAt: null }, T1_MS)).toBe('running');
        expect(getScheduledTaskDot({ lastRunStatus: 'queued', lastRunAt: T1 }, T1_MS)).toBe('running');
    });

    it('returns completed (static blue) for unread succeeded runs and clears once viewed', () => {
        expect(getScheduledTaskDot({ lastRunStatus: 'succeeded', lastRunAt: T1 }, 0)).toBe('completed');
        expect(getScheduledTaskDot({ lastRunStatus: 'succeeded', lastRunAt: T1 }, T1_MS - 1)).toBe('completed');
        expect(getScheduledTaskDot({ lastRunStatus: 'succeeded', lastRunAt: T1 }, T1_MS)).toBe('none');
        expect(getScheduledTaskDot({ lastRunStatus: 'succeeded', lastRunAt: T1 }, T1_MS + 1000)).toBe('none');
    });

    it('clears the dot using synced server lastViewedAt even when local lastViewedAt is 0', () => {
        const t2 = '2026-12-01T10:05:00.000Z';
        expect(getScheduledTaskDot({ lastRunStatus: 'succeeded', lastRunAt: T1, lastViewedAt: T1 }, 0)).toBe('none');
        expect(getScheduledTaskDot({ lastRunStatus: 'failed', lastRunAt: T1, lastViewedAt: t2 }, 0)).toBe('none');
        expect(getScheduledTaskDot({ lastRunStatus: 'succeeded', lastRunAt: t2, lastViewedAt: T1 }, 0)).toBe('completed');
        // Local viewed timestamp still wins when newer than stale server lastViewedAt
        expect(getScheduledTaskDot({ lastRunStatus: 'succeeded', lastRunAt: t2, lastViewedAt: T1 }, Date.parse(t2))).toBe('none');
    });

    it('returns error for failed/timed_out and warning for skipped_offline/skipped_overlap', () => {
        expect(getScheduledTaskDot({ lastRunStatus: 'failed', lastRunAt: T1 }, 0)).toBe('error');
        expect(getScheduledTaskDot({ lastRunStatus: 'timed_out', lastRunAt: T1 }, 0)).toBe('error');
        expect(getScheduledTaskDot({ lastRunStatus: 'skipped_offline', lastRunAt: T1 }, 0)).toBe('warning');
        expect(getScheduledTaskDot({ lastRunStatus: 'skipped_overlap', lastRunAt: T1 }, 0)).toBe('warning');
    });

    it('returns none for null, cancelled, or skipped_completed runs', () => {
        expect(getScheduledTaskDot({ lastRunStatus: null, lastRunAt: null }, 0)).toBe('none');
        expect(getScheduledTaskDot({ lastRunStatus: 'cancelled', lastRunAt: T1 }, 0)).toBe('none');
        expect(getScheduledTaskDot({ lastRunStatus: 'skipped_completed', lastRunAt: T1 }, 0)).toBe('none');
    });
});

describe('getAggregatedScheduledTaskDot', () => {
    it('returns none when no task in the list has a dot', () => {
        expect(getAggregatedScheduledTaskDot([], {})).toBe('none');
        expect(
            getAggregatedScheduledTaskDot(
                [{ id: 'a', lastRunStatus: 'succeeded', lastRunAt: T1 }],
                { a: T1_MS },
            ),
        ).toBe('none');
    });

    it('picks the highest-severity dot recursively across tasks: error > warning > running > completed', () => {
        expect(
            getAggregatedScheduledTaskDot(
                [
                    { id: '1', lastRunStatus: 'succeeded', lastRunAt: T1 },
                    { id: '2', lastRunStatus: 'running', lastRunAt: T1 },
                ],
                {},
            ),
        ).toBe('running');

        expect(
            getAggregatedScheduledTaskDot(
                [
                    { id: '1', lastRunStatus: 'succeeded', lastRunAt: T1 },
                    { id: '2', lastRunStatus: 'running', lastRunAt: T1 },
                    { id: '3', lastRunStatus: 'skipped_offline', lastRunAt: T1 },
                ],
                {},
            ),
        ).toBe('warning');

        expect(
            getAggregatedScheduledTaskDot(
                [
                    { id: '1', lastRunStatus: 'succeeded', lastRunAt: T1 },
                    { id: '2', lastRunStatus: 'running', lastRunAt: T1 },
                    { id: '3', lastRunStatus: 'skipped_offline', lastRunAt: T1 },
                    { id: '4', lastRunStatus: 'failed', lastRunAt: T1 },
                ],
                {},
            ),
        ).toBe('error');

        // Once the error task is viewed, severity falls back to the next highest unread dot
        expect(
            getAggregatedScheduledTaskDot(
                [
                    { id: '1', lastRunStatus: 'succeeded', lastRunAt: T1 },
                    { id: '4', lastRunStatus: 'failed', lastRunAt: T1 },
                ],
                { '4': T1_MS },
            ),
        ).toBe('completed');

        // Server-synced lastViewedAt also clears the aggregated dot across devices
        expect(
            getAggregatedScheduledTaskDot(
                [
                    { id: '1', lastRunStatus: 'succeeded', lastRunAt: T1, lastViewedAt: T1 },
                    { id: '4', lastRunStatus: 'failed', lastRunAt: T1, lastViewedAt: T1 },
                ],
                {},
            ),
        ).toBe('none');
    });
});

describe('getScheduledTaskDotColor', () => {
    it('uses blue for both running and completed (matching normal sessions)', () => {
        expect(getScheduledTaskDotColor('running')).toBe('#007AFF');
        expect(getScheduledTaskDotColor('completed')).toBe('#007AFF');
        expect(getScheduledTaskDotColor('warning')).toBe('#FF9500');
        expect(getScheduledTaskDotColor('error')).toBe('#FF3B30');
    });
});

describe('isScheduledTaskUnread / getUnreadScheduledTasks', () => {
    it('returns true for completed, warning, and error dots, and false for running or viewed tasks', () => {
        expect(isScheduledTaskUnread({ lastRunStatus: 'succeeded', lastRunAt: T1 }, 0)).toBe(true);
        expect(isScheduledTaskUnread({ lastRunStatus: 'failed', lastRunAt: T1 }, 0)).toBe(true);
        expect(isScheduledTaskUnread({ lastRunStatus: 'skipped_offline', lastRunAt: T1 }, 0)).toBe(true);
        expect(isScheduledTaskUnread({ lastRunStatus: 'running', lastRunAt: T1 }, 0)).toBe(false);
        expect(isScheduledTaskUnread({ lastRunStatus: 'succeeded', lastRunAt: T1 }, T1_MS)).toBe(false);
        expect(isScheduledTaskUnread({ lastRunStatus: 'succeeded', lastRunAt: T1, lastViewedAt: T1 }, 0)).toBe(false);
    });

    it('filters only unread dismissible tasks', () => {
        const unread = getUnreadScheduledTasks(
            [
                { id: '1', lastRunStatus: 'succeeded', lastRunAt: T1 },
                { id: '2', lastRunStatus: 'running', lastRunAt: T1 },
                { id: '3', lastRunStatus: 'failed', lastRunAt: T1 },
                { id: '4', lastRunStatus: 'succeeded', lastRunAt: T1 },
            ],
            { '4': T1_MS },
        );
        expect(unread.map((t) => t.id)).toEqual(['1', '3']);
    });
});
