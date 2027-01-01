import type { UsageGroupBy } from 'happy-wire';

export type UsageTimePeriod = 'today' | '7days' | '30days' | 'month' | 'year';

export interface UsagePeriodRange {
    startTime: number;
    endTime: number;
    groupBy: UsageGroupBy;
}

const HALF_DAY_MS = 12 * 3_600_000;

function pad2(value: number): string {
    return String(value).padStart(2, '0');
}

export function startOfLocalDay(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

export function endOfLocalDay(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

export function isSameLocalDay(a: Date, b: Date): boolean {
    return (
        a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate()
    );
}

export function clampUsageDay(date: Date, now: Date = new Date()): Date {
    const day = startOfLocalDay(date);
    const today = startOfLocalDay(now);
    return day.getTime() > today.getTime() ? today : day;
}

export function shiftLocalDay(date: Date, deltaDays: number, maxDate?: Date): Date {
    const shifted = startOfLocalDay(date);
    shifted.setDate(shifted.getDate() + deltaDays);
    if (maxDate) {
        const cap = startOfLocalDay(maxDate);
        if (shifted.getTime() > cap.getTime()) {
            return cap;
        }
    }
    return shifted;
}

export function startOfLocalMonth(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), 1, 0, 0, 0, 0);
}

export function endOfLocalMonth(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999);
}

export function isSameLocalMonth(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}

export function clampUsageMonth(date: Date, now: Date = new Date()): Date {
    const month = startOfLocalMonth(date);
    const currentMonth = startOfLocalMonth(now);
    return month.getTime() > currentMonth.getTime() ? currentMonth : month;
}

export function shiftLocalMonth(date: Date, deltaMonths: number, maxDate?: Date): Date {
    const shifted = new Date(date.getFullYear(), date.getMonth() + deltaMonths, 1, 0, 0, 0, 0);
    if (maxDate) {
        const cap = startOfLocalMonth(maxDate);
        if (shifted.getTime() > cap.getTime()) {
            return cap;
        }
    }
    return shifted;
}

export function startOfLocalYear(date: Date): Date {
    return new Date(date.getFullYear(), 0, 1, 0, 0, 0, 0);
}

export function endOfLocalYear(date: Date): Date {
    return new Date(date.getFullYear(), 11, 31, 23, 59, 59, 999);
}

export function isSameLocalYear(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear();
}

export function clampUsageYear(date: Date, now: Date = new Date()): Date {
    const year = startOfLocalYear(date);
    const currentYear = startOfLocalYear(now);
    return year.getTime() > currentYear.getTime() ? currentYear : year;
}

export function shiftLocalYear(date: Date, deltaYears: number, maxDate?: Date): Date {
    const shifted = new Date(date.getFullYear() + deltaYears, 0, 1, 0, 0, 0, 0);
    if (maxDate) {
        const cap = startOfLocalYear(maxDate);
        if (shifted.getTime() > cap.getTime()) {
            return cap;
        }
    }
    return shifted;
}

/**
 * Parses a server-returned local-day bucket timestamp (seconds) into a local-midnight `Date`.
 * Shifting by +12h before snapping prevents ±1h/±2h DST offset differences between the query
 * date and historical buckets from pushing a day onto 23:00 of the previous day.
 */
export function parseUsageDayTimestamp(timestampSeconds: number): Date {
    return startOfLocalDay(new Date(timestampSeconds * 1000 + HALF_DAY_MS));
}

/**
 * Parses a server-returned local-month bucket timestamp (seconds) into a local 1st-of-month `Date`,
 * resilient to DST transitions across winter/summer months.
 */
export function parseUsageMonthTimestamp(timestampSeconds: number): Date {
    return startOfLocalMonth(new Date(timestampSeconds * 1000 + HALF_DAY_MS));
}

/**
 * Computes local-calendar-aligned Unix timestamp bounds (seconds) and grouping
 * for the requested period, supporting arbitrary historical day, month, and year queries.
 */
export function computeUsagePeriodRange(
    period: UsageTimePeriod,
    selectedDate?: Date,
    now: Date = new Date(),
): UsagePeriodRange {
    const nowSeconds = Math.floor(now.getTime() / 1000);

    switch (period) {
        case 'today': {
            const targetDay = clampUsageDay(selectedDate ?? now, now);
            const startTime = Math.floor(targetDay.getTime() / 1000);
            const endTime = isSameLocalDay(targetDay, now)
                ? nowSeconds
                : Math.floor(endOfLocalDay(targetDay).getTime() / 1000);
            return {
                startTime,
                endTime,
                groupBy: 'hour',
            };
        }
        case '7days': {
            const startDay = shiftLocalDay(now, -6);
            return {
                startTime: Math.floor(startDay.getTime() / 1000),
                endTime: nowSeconds,
                groupBy: 'day',
            };
        }
        case '30days': {
            const startDay = shiftLocalDay(now, -29);
            return {
                startTime: Math.floor(startDay.getTime() / 1000),
                endTime: nowSeconds,
                groupBy: 'day',
            };
        }
        case 'month': {
            const targetMonth = clampUsageMonth(selectedDate ?? now, now);
            const startTime = Math.floor(targetMonth.getTime() / 1000);
            const endTime = isSameLocalMonth(targetMonth, now)
                ? nowSeconds
                : Math.floor(endOfLocalMonth(targetMonth).getTime() / 1000);
            return {
                startTime,
                endTime,
                groupBy: 'day',
            };
        }
        case 'year': {
            const targetYear = clampUsageYear(selectedDate ?? now, now);
            const startTime = Math.floor(targetYear.getTime() / 1000);
            const endTime = isSameLocalYear(targetYear, now)
                ? nowSeconds
                : Math.floor(endOfLocalYear(targetYear).getTime() / 1000);
            return {
                startTime,
                endTime,
                groupBy: 'month',
            };
        }
    }
}

export function formatUsageDayLabel(
    date: Date,
    labels: { today: string; yesterday: string },
    now: Date = new Date(),
): string {
    const today = startOfLocalDay(now);
    const yesterday = shiftLocalDay(today, -1);
    const monthDay = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

    if (isSameLocalDay(date, today)) {
        return `${labels.today} · ${monthDay}`;
    }
    if (isSameLocalDay(date, yesterday)) {
        return `${labels.yesterday} · ${monthDay}`;
    }
    return `${date.getFullYear()}-${monthDay}`;
}

export function formatUsageMonthLabel(
    date: Date,
    labels: { thisMonth: string; lastMonth: string },
    now: Date = new Date(),
): string {
    const currentMonth = startOfLocalMonth(now);
    const previousMonth = shiftLocalMonth(currentMonth, -1);
    const yearMonth = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;

    if (isSameLocalMonth(date, currentMonth)) {
        return `${labels.thisMonth} · ${yearMonth}`;
    }
    if (isSameLocalMonth(date, previousMonth)) {
        return `${labels.lastMonth} · ${yearMonth}`;
    }
    return yearMonth;
}

export function formatUsageYearLabel(
    date: Date,
    labels: { thisYear: string; lastYear: string },
    now: Date = new Date(),
): string {
    const currentYear = startOfLocalYear(now);
    const previousYear = shiftLocalYear(currentYear, -1);
    const yearStr = String(date.getFullYear());

    if (isSameLocalYear(date, currentYear)) {
        return `${labels.thisYear} · ${yearStr}`;
    }
    if (isSameLocalYear(date, previousYear)) {
        return `${labels.lastYear} · ${yearStr}`;
    }
    return yearStr;
}
