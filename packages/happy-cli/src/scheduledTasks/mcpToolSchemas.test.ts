import { describe, expect, it } from 'vitest';
import { buildScheduleSpecFromMcpArgs } from './mcpToolSchemas';

describe('buildScheduleSpecFromMcpArgs', () => {
    it('builds daily, weekdays, weekly, monthly, interval, cron, and once specs', () => {
        expect(buildScheduleSpecFromMcpArgs({
            scheduleKind: 'daily',
            hour: 9,
            minute: 30,
            weekdaysOnly: true,
        })).toEqual({
            kind: 'daily',
            hour: 9,
            minute: 30,
            weekdaysOnly: true,
        });

        expect(buildScheduleSpecFromMcpArgs({
            scheduleKind: 'weekly',
            daysOfWeek: [1, 3, 5],
            hour: 10,
        })).toEqual({
            kind: 'weekly',
            daysOfWeek: [1, 3, 5],
            hour: 10,
            minute: 0,
        });

        expect(buildScheduleSpecFromMcpArgs({
            scheduleKind: 'monthly',
            dayOfMonth: 15,
            hour: 8,
            minute: 15,
        })).toEqual({
            kind: 'monthly',
            dayOfMonth: 15,
            hour: 8,
            minute: 15,
        });

        expect(buildScheduleSpecFromMcpArgs({
            scheduleKind: 'interval',
            everyMinutes: 60,
        })).toEqual({
            kind: 'interval',
            everyMinutes: 60,
        });

        expect(buildScheduleSpecFromMcpArgs({
            scheduleKind: 'cron',
            cronExpression: '0 9 * * 1-5',
        })).toEqual({
            kind: 'cron',
            expression: '0 9 * * 1-5',
        });

        expect(buildScheduleSpecFromMcpArgs({
            scheduleKind: 'once',
            runAt: '2026-12-10T09:00:00+08:00',
        })).toEqual({
            kind: 'once',
            runAt: '2026-12-10T01:00:00.000Z',
        });
    });

    it('rejects missing required fields and invalid cron or timestamps', () => {
        expect(() => buildScheduleSpecFromMcpArgs({ scheduleKind: 'daily' })).toThrow(/hour/);
        expect(() => buildScheduleSpecFromMcpArgs({ scheduleKind: 'weekly', hour: 9 })).toThrow(/daysOfWeek/);
        expect(() => buildScheduleSpecFromMcpArgs({ scheduleKind: 'interval' })).toThrow(/everyMinutes/);
        expect(() => buildScheduleSpecFromMcpArgs({ scheduleKind: 'cron', cronExpression: 'bad cron' })).toThrow();
        expect(() => buildScheduleSpecFromMcpArgs({ scheduleKind: 'once', runAt: 'not-a-date' })).toThrow(/Invalid ISO-8601/);
    });
});
