import { describe, expect, it } from 'vitest';
import {
    clampUsageDay,
    clampUsageMonth,
    clampUsageYear,
    computeUsagePeriodRange,
    endOfLocalDay,
    endOfLocalMonth,
    endOfLocalYear,
    formatUsageDayLabel,
    formatUsageMonthLabel,
    formatUsageYearLabel,
    isSameLocalDay,
    isSameLocalMonth,
    isSameLocalYear,
    parseUsageDayTimestamp,
    parseUsageMonthTimestamp,
    shiftLocalDay,
    shiftLocalMonth,
    shiftLocalYear,
    startOfLocalDay,
    startOfLocalMonth,
    startOfLocalYear,
} from './usageDateUtils';

describe('usageDateUtils', () => {
    const now = new Date(2027, 0, 15, 11, 25, 30, 0); // 2027-01-15 11:25:30 local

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
        const tomorrow = new Date(2027, 0, 16, 9, 0, 0);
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
        expect(range7.startTime).toBe(Math.floor(new Date(2027, 0, 9, 0, 0, 0, 0).getTime() / 1000));

        const range30 = computeUsagePeriodRange('30days', undefined, now);
        expect(range30.groupBy).toBe('day');
        expect(range30.startTime).toBe(Math.floor(new Date(2026, 11, 17, 0, 0, 0, 0).getTime() / 1000));
    });

    it('computes current month, previous month, and clamped future month ranges', () => {
        const currentMonthRange = computeUsagePeriodRange('month', undefined, now);
        expect(currentMonthRange.groupBy).toBe('day');
        expect(currentMonthRange.startTime).toBe(Math.floor(new Date(2027, 0, 1, 0, 0, 0, 0).getTime() / 1000));
        expect(currentMonthRange.endTime).toBe(Math.floor(now.getTime() / 1000));

        const lastMonth = new Date(2026, 11, 10);
        const lastMonthRange = computeUsagePeriodRange('month', lastMonth, now);
        expect(lastMonthRange.groupBy).toBe('day');
        expect(lastMonthRange.startTime).toBe(Math.floor(startOfLocalMonth(lastMonth).getTime() / 1000));
        expect(lastMonthRange.endTime).toBe(Math.floor(endOfLocalMonth(lastMonth).getTime() / 1000));

        const futureMonth = new Date(2027, 4, 1);
        expect(isSameLocalMonth(clampUsageMonth(futureMonth, now), now)).toBe(true);
        expect(isSameLocalMonth(shiftLocalMonth(now, 2, now), now)).toBe(true);
        const futureRange = computeUsagePeriodRange('month', futureMonth, now);
        expect(futureRange.startTime).toBe(Math.floor(startOfLocalMonth(now).getTime() / 1000));
        expect(futureRange.endTime).toBe(Math.floor(now.getTime() / 1000));
    });

    it('computes current year, past year, and clamped future year ranges', () => {
        const currentYearRange = computeUsagePeriodRange('year', undefined, now);
        expect(currentYearRange.groupBy).toBe('month');
        expect(currentYearRange.startTime).toBe(Math.floor(new Date(2027, 0, 1, 0, 0, 0, 0).getTime() / 1000));
        expect(currentYearRange.endTime).toBe(Math.floor(now.getTime() / 1000));

        const year2026 = new Date(2026, 5, 1);
        const pastYearRange = computeUsagePeriodRange('year', year2026, now);
        expect(pastYearRange.groupBy).toBe('month');
        expect(pastYearRange.startTime).toBe(Math.floor(startOfLocalYear(year2026).getTime() / 1000));
        expect(pastYearRange.endTime).toBe(Math.floor(endOfLocalYear(year2026).getTime() / 1000));

        const futureYear = new Date(2029, 0, 1);
        expect(isSameLocalYear(clampUsageYear(futureYear, now), now)).toBe(true);
        expect(isSameLocalYear(shiftLocalYear(now, 1, now), now)).toBe(true);
        const futureYearRange = computeUsagePeriodRange('year', futureYear, now);
        expect(futureYearRange.startTime).toBe(Math.floor(startOfLocalYear(now).getTime() / 1000));
        expect(futureYearRange.endTime).toBe(Math.floor(now.getTime() / 1000));
    });

    it('parses day and month timestamps resiliently across ±1h DST drift', () => {
        const targetDay = new Date(2026, 11, 1, 0, 0, 0, 0);
        // Simulate 1-hour backward DST skew (23:00 on previous day) and 1-hour forward skew (01:00)
        const skewedBackSec = Math.floor((targetDay.getTime() - 3_600_000) / 1000);
        const skewedForwardSec = Math.floor((targetDay.getTime() + 3_600_000) / 1000);

        expect(isSameLocalDay(parseUsageDayTimestamp(skewedBackSec), targetDay)).toBe(true);
        expect(isSameLocalDay(parseUsageDayTimestamp(skewedForwardSec), targetDay)).toBe(true);
        expect(isSameLocalMonth(parseUsageMonthTimestamp(skewedBackSec), targetDay)).toBe(true);
        expect(isSameLocalMonth(parseUsageMonthTimestamp(skewedForwardSec), targetDay)).toBe(true);
    });

    it('formats day, month, and year labels cleanly', () => {
        const dayLabels = { today: '今天', yesterday: '昨天' };
        expect(formatUsageDayLabel(new Date(2027, 0, 15), dayLabels, now)).toBe('今天 · 01-15');
        expect(formatUsageDayLabel(new Date(2027, 0, 14), dayLabels, now)).toBe('昨天 · 01-14');
        expect(formatUsageDayLabel(new Date(2027, 0, 13), dayLabels, now)).toBe('2027-01-13');

        const monthLabels = { thisMonth: '本月', lastMonth: '上月' };
        expect(formatUsageMonthLabel(new Date(2027, 0, 1), monthLabels, now)).toBe('本月 · 2027-01');
        expect(formatUsageMonthLabel(new Date(2026, 11, 1), monthLabels, now)).toBe('上月 · 2026-12');
        expect(formatUsageMonthLabel(new Date(2026, 10, 1), monthLabels, now)).toBe('2026-11');

        const yearLabels = { thisYear: '今年', lastYear: '去年' };
        expect(formatUsageYearLabel(new Date(2027, 0, 1), yearLabels, now)).toBe('今年 · 2027');
        expect(formatUsageYearLabel(new Date(2026, 0, 1), yearLabels, now)).toBe('去年 · 2026');
        expect(formatUsageYearLabel(new Date(2025, 0, 1), yearLabels, now)).toBe('2025');
    });
});
