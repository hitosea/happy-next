import { t } from '@/text';
import { computeNextRunAt, parseCronExpression, type ScheduleSpec } from 'happy-wire';

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

const WEEKDAY_KEYS = [
    'scheduledTasks.weekdays.sun',
    'scheduledTasks.weekdays.mon',
    'scheduledTasks.weekdays.tue',
    'scheduledTasks.weekdays.wed',
    'scheduledTasks.weekdays.thu',
    'scheduledTasks.weekdays.fri',
    'scheduledTasks.weekdays.sat',
] as const;

export function getDeviceTimezone(): string {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
}

export function formatScheduleSummary(spec: ScheduleSpec): string {
    switch (spec.kind) {
        case 'once': {
            const d = new Date(spec.runAt);
            if (Number.isNaN(d.getTime())) return t('scheduledTasks.modeOnce');
            return `${t('scheduledTasks.modeOnce')} ${formatShortDateTime(d)}`;
        }
        case 'interval': {
            if (spec.everyMinutes >= 60 && spec.everyMinutes % 60 === 0) {
                return t('scheduledTasks.everyHours', { count: spec.everyMinutes / 60 });
            }
            return t('scheduledTasks.everyMinutes', { count: spec.everyMinutes });
        }
        case 'daily': {
            const time = `${pad2(spec.hour)}:${pad2(spec.minute)}`;
            return spec.weekdaysOnly
                ? `${t('scheduledTasks.modeWeekdays')} ${time}`
                : `${t('scheduledTasks.modeDaily')} ${time}`;
        }
        case 'weekly': {
            const time = `${pad2(spec.hour)}:${pad2(spec.minute)}`;
            const days = [...spec.daysOfWeek]
                .sort((a, b) => a - b)
                .map((d) => t(WEEKDAY_KEYS[d] ?? WEEKDAY_KEYS[1]))
                .join(' ');
            return `${days} ${time}`;
        }
        case 'monthly': {
            const time = `${pad2(spec.hour)}:${pad2(spec.minute)}`;
            return t('scheduledTasks.monthlyAt', { day: spec.dayOfMonth, time });
        }
        case 'cron':
            return `Cron ${spec.expression}`;
    }
}

export function formatCompactScheduleSummary(spec: ScheduleSpec): string {
    switch (spec.kind) {
        case 'once':
            return t('scheduledTasks.modeOnce');
        case 'cron':
            return formatCompactCronSummary(spec.expression);
        default:
            return formatScheduleSummary(spec);
    }
}

function detectUniformStep(values: readonly number[], maxCount: number): number | null {
    if (values.length < 2 || values[0] !== 0) return null;
    const step = values[1] - values[0];
    if (step <= 0 || maxCount % step !== 0 || values.length !== maxCount / step) return null;
    for (let i = 1; i < values.length; i++) {
        if (values[i] - values[i - 1] !== step) return null;
    }
    return step;
}

function isWeekdaysSet(daysOfWeek: ReadonlySet<number>): boolean {
    return (
        daysOfWeek.size === 5
        && daysOfWeek.has(1)
        && daysOfWeek.has(2)
        && daysOfWeek.has(3)
        && daysOfWeek.has(4)
        && daysOfWeek.has(5)
    );
}

function formatCompactCronSummary(expression: string): string {
    let parsed: ReturnType<typeof parseCronExpression>;
    try {
        parsed = parseCronExpression(expression);
    } catch {
        return `Cron ${expression}`;
    }

    if (parsed.dayOfMonthWildcard && parsed.months.size === 12) {
        const minutes = Array.from(parsed.minutes).sort((a, b) => a - b);
        const hours = Array.from(parsed.hours).sort((a, b) => a - b);

        if (parsed.dayOfWeekWildcard) {
            if (hours.length === 24 && minutes.length > 1 && minutes.length < 60) {
                const minStep = detectUniformStep(minutes, 60);
                if (minStep !== null) {
                    return t('scheduledTasks.everyMinutes', { count: minStep });
                }
            }
            if (minutes.length === 1 && hours.length > 1 && hours.length < 24) {
                if (minutes[0] === 0) {
                    const hourStep = detectUniformStep(hours, 24);
                    if (hourStep !== null) {
                        return t('scheduledTasks.everyHours', { count: hourStep });
                    }
                }
                return t('scheduledTasks.timesPerDay', { count: hours.length });
            }
            if (minutes.length === 1 && hours.length === 1) {
                return `${t('scheduledTasks.modeDaily')} ${pad2(hours[0])}:${pad2(minutes[0])}`;
            }
        } else if (minutes.length === 1) {
            const weekdays = isWeekdaysSet(parsed.daysOfWeek);
            if (weekdays && hours.length > 1 && hours.length < 24) {
                return t('scheduledTasks.timesPerWeekday', { count: hours.length });
            }
            if (hours.length === 1) {
                const time = `${pad2(hours[0])}:${pad2(minutes[0])}`;
                if (weekdays) {
                    return `${t('scheduledTasks.modeWeekdays')} ${time}`;
                }
                const days = Array.from(parsed.daysOfWeek)
                    .sort((a, b) => a - b)
                    .map((d) => t(WEEKDAY_KEYS[d] ?? WEEKDAY_KEYS[1]))
                    .join(' ');
                return `${days} ${time}`;
            }
        }
    }

    return `Cron ${expression}`;
}

export function formatShortDateTime(date: Date): string {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

    if (date.toDateString() === now.toDateString()) {
        return `${t('scheduleMessage.today')} ${time}`;
    }
    if (date.toDateString() === yesterday.toDateString()) {
        return `${t('sessionHistory.yesterday')} ${time}`;
    }
    if (date.toDateString() === tomorrow.toDateString()) {
        return `${t('scheduleMessage.tomorrow')} ${time}`;
    }
    return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${time}`;
}

export function formatCompactTimeAnchor(iso: string | null, options?: { omitTodayPrefix?: boolean }): string {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    if (options?.omitTodayPrefix && date.toDateString() === now.toDateString()) {
        return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    }
    return formatShortDateTime(date);
}

export function formatNextRunPreview(spec: ScheduleSpec, timezone: string): string {
    try {
        const next = computeNextRunAt(spec, timezone, new Date());
        if (!next) return t('scheduledTasks.noUpcomingRun');
        return formatShortDateTime(next);
    } catch {
        return t('scheduledTasks.invalidSchedule');
    }
}

export function formatNextRunFromIso(nextRunAt: string | null, enabled: boolean): string {
    if (!enabled) return t('scheduledTasks.paused');
    if (!nextRunAt) return t('scheduledTasks.noUpcomingRun');
    const date = new Date(nextRunAt);
    if (Number.isNaN(date.getTime())) return t('scheduledTasks.noUpcomingRun');
    return formatShortDateTime(date);
}

export function getRunStatusDisplay(status: string): {
    label: string;
    tone: 'success' | 'running' | 'warning' | 'error' | 'muted';
} {
    switch (status) {
        case 'succeeded':
            return { label: t('scheduledTasks.status.succeeded'), tone: 'success' };
        case 'running':
        case 'dispatching':
        case 'queued':
            return { label: t('scheduledTasks.status.running'), tone: 'running' };
        case 'failed':
            return { label: t('scheduledTasks.status.failed'), tone: 'error' };
        case 'timed_out':
            return { label: t('scheduledTasks.status.timedOut'), tone: 'error' };
        case 'skipped_offline':
            return { label: t('scheduledTasks.status.skippedOffline'), tone: 'warning' };
        case 'skipped_overlap':
            return { label: t('scheduledTasks.status.skippedOverlap'), tone: 'warning' };
        case 'skipped_completed':
            return { label: t('scheduledTasks.status.skippedCompleted'), tone: 'muted' };
        case 'cancelled':
            return { label: t('scheduledTasks.status.cancelled'), tone: 'muted' };
        default:
            return { label: status, tone: 'muted' };
    }
}
