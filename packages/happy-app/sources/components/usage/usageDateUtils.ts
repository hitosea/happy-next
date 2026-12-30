export type UsageTimePeriod = 'today' | '7days' | '30days';

export interface UsagePeriodRange {
    startTime: number;
    endTime: number;
    groupBy: 'hour' | 'day';
}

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

/**
 * Computes local-calendar-aligned Unix timestamp bounds (seconds) and grouping
 * for the requested period, supporting arbitrary historical single-day queries.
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
