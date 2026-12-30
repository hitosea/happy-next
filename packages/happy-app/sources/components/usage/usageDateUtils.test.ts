import { describe, expect, it } from 'vitest';
import {
    clampUsageDay,
    computeUsagePeriodRange,
    endOfLocalDay,
    formatUsageDayLabel,
    isSameLocalDay,
    shiftLocalDay,
    startOfLocalDay,
} from './usageDateUtils';

describe('usageDateUtils', () => {
    const now = new Date(2026, 11, 30, 11, 25, 30, 0); // 2026-12-30 11:25:30 local

    it('computes today range from local midnight to now when viewing today', () => {
        const range = computeUsagePeriodRange('today', undefined, now);
        expect(range.groupBy).toBe('hour');
        expect(range.startTime).toBe(Math.floor(startOfLocalDay(now).getTime() / 1000));
        expect(range.endTime).toBe(Math.floor(now.getTime() / 1000));
    });

    it('computes full 00:00:00-23:59:59 local day range when viewing a past day', () => {
        const dec15 = new Date(2026, 11, 15, 14, 0, 0);
        const range = computeUsagePeriodRange('today', dec15, now);
        expect(range.groupBy).toBe('hour');
        expect(range.startTime).toBe(Math.floor(startOfLocalDay(dec15).getTime() / 1000));
        expect(range.endTime).toBe(Math.floor(endOfLocalDay(dec15).getTime() / 1000));
    });

    it('clamps future dates to today', () => {
        const tomorrow = new Date(2026, 11, 31, 9, 0, 0);
        expect(isSameLocalDay(clampUsageDay(tomorrow, now), now)).toBe(true);
        const shifted = shiftLocalDay(now, 1, now);
        expect(isSameLocalDay(shifted, now)).toBe(true);

        const range = computeUsagePeriodRange('today', tomorrow, now);
        expect(range.startTime).toBe(Math.floor(startOfLocalDay(now).getTime() / 1000));
        expect(range.endTime).toBe(Math.floor(now.getTime() / 1000));
    });

    it('computes 7-day and 30-day calendar boundaries accurately', () => {
        const range7 = computeUsagePeriodRange('7days', undefined, now);
        expect(range7.groupBy).toBe('day');
        expect(range7.startTime).toBe(Math.floor(new Date(2026, 11, 24, 0, 0, 0, 0).getTime() / 1000));

        const range30 = computeUsagePeriodRange('30days', undefined, now);
        expect(range30.groupBy).toBe('day');
        expect(range30.startTime).toBe(Math.floor(new Date(2026, 11, 1, 0, 0, 0, 0).getTime() / 1000));
    });

    it('formats today, yesterday, and older dates cleanly', () => {
        const labels = { today: '今天', yesterday: '昨天' };
        expect(formatUsageDayLabel(new Date(2026, 11, 30), labels, now)).toBe('今天 · 12-30');
        expect(formatUsageDayLabel(new Date(2026, 11, 29), labels, now)).toBe('昨天 · 12-29');
        expect(formatUsageDayLabel(new Date(2026, 11, 28), labels, now)).toBe('2026-12-28');
    });
});
