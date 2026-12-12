import { describe, expect, it } from 'vitest';
import { buildScheduleSpecFromArgs } from './actionSchemas';

describe('buildScheduleSpecFromArgs', () => {
    it('builds daily, weekdays, weekly, monthly, interval, cron, and once specs', () => {
        expect(buildScheduleSpecFromArgs({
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

        expect(buildScheduleSpecFromArgs({
            scheduleKind: 'weekly',
            daysOfWeek: [1, 3, 5],
            hour: 10,
        })).toEqual({
            kind: 'weekly',
            daysOfWeek: [1, 3, 5],
            hour: 10,
            minute: 0,
        });

        expect(buildScheduleSpecFromArgs({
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

        expect(buildScheduleSpecFromArgs({
            scheduleKind: 'interval',
            everyMinutes: 60,
        })).toEqual({
            kind: 'interval',
            everyMinutes: 60,
        });

        expect(buildScheduleSpecFromArgs({
            scheduleKind: 'cron',
            cronExpression: '0 9 * * 1-5',
        })).toEqual({
            kind: 'cron',
            expression: '0 9 * * 1-5',
        });

        expect(buildScheduleSpecFromArgs({
            scheduleKind: 'once',
            runAt: '2026-12-10T09:00:00+08:00',
        })).toEqual({
            kind: 'once',
            runAt: '2026-12-10T01:00:00.000Z',
        });
    });

    it('rejects missing required fields and invalid cron or timestamps', () => {
        expect(() => buildScheduleSpecFromArgs({ scheduleKind: 'daily' })).toThrow(/hour/);
        expect(() => buildScheduleSpecFromArgs({ scheduleKind: 'weekly', hour: 9 })).toThrow(/daysOfWeek/);
        expect(() => buildScheduleSpecFromArgs({ scheduleKind: 'interval' })).toThrow(/everyMinutes/);
        expect(() => buildScheduleSpecFromArgs({ scheduleKind: 'cron', cronExpression: 'bad cron' })).toThrow();
        expect(() => buildScheduleSpecFromArgs({ scheduleKind: 'once', runAt: 'not-a-date' })).toThrow(/Invalid ISO-8601/);
    });
});
