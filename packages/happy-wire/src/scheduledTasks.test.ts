import { describe, expect, it } from 'vitest';
import {
    computeNextRunAt,
    computeUpcomingRuns,
    isValidTimezone,
    matchesScheduledSlot,
    parseCronExpression,
    ScheduleSpecSchema,
    ScheduledTaskEnvelopeSchema,
} from './scheduledTasks';

describe('scheduledTasks schedule calculator', () => {
    it('validates IANA timezones', () => {
        expect(isValidTimezone('UTC')).toBe(true);
        expect(isValidTimezone('Asia/Shanghai')).toBe(true);
        expect(isValidTimezone('America/New_York')).toBe(true);
        expect(isValidTimezone('Not/A_Zone')).toBe(false);
    });

    it('computes once schedule', () => {
        const after = new Date('2026-12-01T00:00:00Z');
        const future = computeNextRunAt({ kind: 'once', runAt: '2026-12-01T01:30:00.000Z' }, 'UTC', after);
        expect(future?.toISOString()).toBe('2026-12-01T01:30:00.000Z');

        const past = computeNextRunAt({ kind: 'once', runAt: '2026-11-30T23:00:00.000Z' }, 'UTC', after);
        expect(past).toBeNull();
    });

    it('computes interval schedule aligned to minute boundary', () => {
        const after = new Date('2026-12-01T01:14:37.500Z');
        const next = computeNextRunAt({ kind: 'interval', everyMinutes: 30 }, 'UTC', after);
        expect(next?.toISOString()).toBe('2026-12-01T01:44:00.000Z');
        expect(matchesScheduledSlot({ kind: 'interval', everyMinutes: 30 }, 'UTC', next!)).toBe(true);
    });

    it('computes daily schedule in Asia/Shanghai and skips weekends when weekdaysOnly', () => {
        // 2026-12-04 is Friday. 09:30 Shanghai = 01:30 UTC (past 09:00)
        const after = new Date('2026-12-04T01:30:00.000Z');
        const spec = { kind: 'daily' as const, hour: 9, minute: 0, weekdaysOnly: true };
        const next = computeNextRunAt(spec, 'Asia/Shanghai', after);
        // Should jump to Monday 2026-12-07 09:00 Asia/Shanghai = 2026-12-07T01:00:00.000Z
        expect(next?.toISOString()).toBe('2026-12-07T01:00:00.000Z');
        expect(matchesScheduledSlot(spec, 'Asia/Shanghai', next!)).toBe(true);
        // Saturday 09:00 Shanghai should NOT match weekdaysOnly
        expect(matchesScheduledSlot(spec, 'Asia/Shanghai', new Date('2026-12-05T01:00:00.000Z'))).toBe(false);
    });

    it('computes weekly schedule across multiple days', () => {
        // 2026-12-01 is Tuesday
        const after = new Date('2026-12-01T02:00:00.000Z'); // 10:00 Shanghai
        const spec = { kind: 'weekly' as const, daysOfWeek: [1, 3, 5], hour: 9, minute: 30 };
        const runs = computeUpcomingRuns(spec, 'Asia/Shanghai', 3, after);
        expect(runs.map((d) => d.toISOString())).toEqual([
            '2026-12-02T01:30:00.000Z', // Wed
            '2026-12-04T01:30:00.000Z', // Fri
            '2026-12-07T01:30:00.000Z', // Mon
        ]);
    });

    it('clamps monthly dayOfMonth=31 on shorter months', () => {
        const after = new Date('2026-01-31T10:00:00.000Z');
        const spec = { kind: 'monthly' as const, dayOfMonth: 31, hour: 9, minute: 0 };
        const runs = computeUpcomingRuns(spec, 'UTC', 3, after);
        expect(runs.map((d) => d.toISOString())).toEqual([
            '2026-02-28T09:00:00.000Z',
            '2026-03-31T09:00:00.000Z',
            '2026-04-30T09:00:00.000Z',
        ]);
        expect(matchesScheduledSlot(spec, 'UTC', runs[0])).toBe(true);
    });

    it('parses and evaluates 5-field cron expressions including steps, ranges, and Sunday=7', () => {
        const parsed = parseCronExpression('*/15 9-11 * * 7');
        expect(parsed.minutes.has(0)).toBe(true);
        expect(parsed.minutes.has(45)).toBe(true);
        expect(parsed.daysOfWeek.has(0)).toBe(true);

        const after = new Date('2026-12-05T10:00:00.000Z'); // Saturday
        const next = computeNextRunAt({ kind: 'cron', expression: '*/15 9-11 * * 7' }, 'UTC', after);
        expect(next?.toISOString()).toBe('2026-12-06T09:00:00.000Z'); // Sunday
        expect(matchesScheduledSlot({ kind: 'cron', expression: '*/15 9-11 * * 7' }, 'UTC', next!)).toBe(true);
    });

    it('rejects malformed cron expressions', () => {
        expect(() => parseCronExpression('0 9 * *')).toThrow();
        expect(() => parseCronExpression('60 9 * * *')).toThrow();
        expect(() => parseCronExpression('0 9 * * 1/0')).toThrow();
    });

    it('validates ScheduleSpec and ScheduledTaskEnvelope schemas', () => {
        const spec = ScheduleSpecSchema.parse({ kind: 'daily', hour: 9, minute: 0, weekdaysOnly: true });
        const env = ScheduledTaskEnvelopeSchema.parse({
            kind: 'scheduled-task',
            version: 1,
            taskId: 'st_1',
            machineId: 'm_1',
            schedule: spec,
            timezone: 'Asia/Shanghai',
            title: 'Daily log check',
            prompt: 'Check server errors',
            directory: '/repo',
            agent: 'claude',
            permissionMode: 'auto',
        });
        expect(env.useWorktree).toBe(false);
        expect(env.sessionMode).toBe('new');
        expect(env.hideFromMainList).toBe(true);
        expect(env.timeoutSec).toBe(3600);

        const reuseEnv = ScheduledTaskEnvelopeSchema.parse({ ...env, hideFromMainList: undefined, sessionMode: 'reuse' });
        expect(reuseEnv.hideFromMainList).toBe(false);
        const explicitEnv = ScheduledTaskEnvelopeSchema.parse({ ...env, hideFromMainList: false });
        expect(explicitEnv.hideFromMainList).toBe(false);
    });
});
