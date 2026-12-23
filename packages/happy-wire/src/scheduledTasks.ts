import * as z from 'zod';

/**
 * Shared protocol schemas, envelope shapes, and timezone-aware schedule math for
 * Happy Next Scheduled Tasks (used across happy-app, happy-server, and happy-cli).
 */

export const SEALED_ENVELOPE_PATTERN = /^e2e1:[A-Za-z0-9+/]+={0,2}$/;

export const ScheduledTaskAgentSchema = z.enum([
    'claude',
    'codex',
    'gemini',
    'antigravity',
    'deepseek',
    'qoder',
]);
export type ScheduledTaskAgent = z.infer<typeof ScheduledTaskAgentSchema>;

export const ScheduledTaskQoderBuildSchema = z.enum(['intl', 'cn']);
export type ScheduledTaskQoderBuild = z.infer<typeof ScheduledTaskQoderBuildSchema>;

export const ScheduledTaskTypeSchema = z.enum(['agent', 'shell']);
export type ScheduledTaskType = z.infer<typeof ScheduledTaskTypeSchema>;

export const ScheduledTaskOverlapPolicySchema = z.enum(['skip', 'queue']);
export type ScheduledTaskOverlapPolicy = z.infer<typeof ScheduledTaskOverlapPolicySchema>;

export const ScheduledTaskOfflinePolicySchema = z.enum(['skip', 'catch_up']);
export type ScheduledTaskOfflinePolicy = z.infer<typeof ScheduledTaskOfflinePolicySchema>;

export const ScheduledTaskNotifyPolicySchema = z.enum(['always', 'on_error', 'never']);
export type ScheduledTaskNotifyPolicy = z.infer<typeof ScheduledTaskNotifyPolicySchema>;

export const ScheduledTaskSessionModeSchema = z.enum(['new', 'new_archive', 'reuse']);
export type ScheduledTaskSessionMode = z.infer<typeof ScheduledTaskSessionModeSchema>;

export const ScheduledTaskTriggerTypeSchema = z.enum(['scheduled', 'manual', 'catch_up']);
export type ScheduledTaskTriggerType = z.infer<typeof ScheduledTaskTriggerTypeSchema>;

export const ScheduledTaskRunStatusSchema = z.enum([
    'queued',
    'dispatching',
    'running',
    'succeeded',
    'failed',
    'timed_out',
    'skipped_offline',
    'skipped_overlap',
    'skipped_completed',
    'cancelled',
]);
export type ScheduledTaskRunStatus = z.infer<typeof ScheduledTaskRunStatusSchema>;

export const SCHEDULED_TASK_ACTIVE_RUN_STATUSES: readonly ScheduledTaskRunStatus[] = [
    'queued',
    'dispatching',
    'running',
];

export const SCHEDULED_TASK_TERMINAL_RUN_STATUSES: readonly ScheduledTaskRunStatus[] = [
    'succeeded',
    'failed',
    'timed_out',
    'skipped_offline',
    'skipped_overlap',
    'skipped_completed',
    'cancelled',
];

export function isScheduledTaskRunTerminal(status: string): boolean {
    return (SCHEDULED_TASK_TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

export function isScheduledTaskRunActive(status: string): boolean {
    return (SCHEDULED_TASK_ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
}

export const ScheduleSpecSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('once'),
        runAt: z.string().datetime(),
    }),
    z.object({
        kind: z.literal('interval'),
        everyMinutes: z.number().int().min(5).max(43_200),
    }),
    z.object({
        kind: z.literal('daily'),
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59),
        weekdaysOnly: z.boolean().optional(),
    }),
    z.object({
        kind: z.literal('weekly'),
        daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59),
    }),
    z.object({
        kind: z.literal('monthly'),
        dayOfMonth: z.number().int().min(1).max(31),
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59),
    }),
    z.object({
        kind: z.literal('cron'),
        expression: z.string().min(9).max(128),
    }),
]);
export type ScheduleSpec = z.infer<typeof ScheduleSpecSchema>;

export const ScheduledTaskExternalContextSchema = z.object({
    source: z.enum(['dootask', 'github']),
    sourceUrl: z.string().optional(),
    resourceType: z.enum(['task', 'project', 'issue', 'pr']),
    resourceId: z.string().min(1),
    title: z.string(),
    deepLink: z.string().optional(),
    extra: z.record(z.unknown()).optional(),
});
export type ScheduledTaskExternalContext = z.infer<typeof ScheduledTaskExternalContextSchema>;

export const ScheduledTaskDooTaskActionsSchema = z.object({
    enableMcp: z.boolean(),
    postSummaryToChat: z.boolean().optional(),
    createTaskOnIssue: z.object({
        projectId: z.number().int().positive(),
        columnId: z.number().int().positive().optional(),
        ownerIds: z.array(z.number().int().positive()).optional(),
    }).optional(),
    autoPauseWhenCompleted: z.boolean().optional(),
});
export type ScheduledTaskDooTaskActions = z.infer<typeof ScheduledTaskDooTaskActionsSchema>;

/**
 * End-to-end encrypted scheduled task configuration stored in `ScheduledTask.sealedPayload`.
 * The server cannot read or forge this envelope; the target machine's daemon decrypts and
 * enforces it locally.
 */
export const ScheduledTaskEnvelopeSchema = z.object({
    kind: z.literal('scheduled-task'),
    version: z.number().int().min(1),
    taskId: z.string().min(1),
    machineId: z.string().min(1),
    schedule: ScheduleSpecSchema,
    timezone: z.string().min(1),
    offlinePolicy: ScheduledTaskOfflinePolicySchema.default('skip'),
    offlineGraceSec: z.number().int().min(60).max(86_400).default(3600),
    title: z.string().max(200),
    taskType: ScheduledTaskTypeSchema.default('agent'),
    prompt: z.string().min(1).max(65_536),
    directory: z.string().min(1).max(4096),
    useWorktree: z.boolean().default(false),
    agent: ScheduledTaskAgentSchema.default('claude'),
    qoderBuild: ScheduledTaskQoderBuildSchema.optional(),
    modelMode: z.string().max(128).optional(),
    permissionMode: z.string().max(64).default('auto'),
    sessionMode: ScheduledTaskSessionModeSchema.default('new'),
    timeoutSec: z.number().int().min(60).max(86_400).default(3600),
    externalContext: ScheduledTaskExternalContextSchema.optional(),
    dootaskActions: ScheduledTaskDooTaskActionsSchema.optional(),
});
export type ScheduledTaskEnvelope = z.infer<typeof ScheduledTaskEnvelopeSchema>;

/**
 * Short-lived, single-use seal created by the client when the user clicks "Run now".
 */
export const ManualTriggerEnvelopeSchema = z.object({
    kind: z.literal('scheduled-task-manual'),
    sealId: z.string().min(1),
    taskId: z.string().min(1),
    machineId: z.string().min(1),
    createdAt: z.number().int().positive(),
});
export type ManualTriggerEnvelope = z.infer<typeof ManualTriggerEnvelopeSchema>;

/**
 * Sealed execution summary returned by the daemon / session runner when a run finishes.
 */
export const ScheduledRunResultEnvelopeSchema = z.object({
    kind: z.literal('scheduled-run-result'),
    taskId: z.string().min(1),
    runId: z.string().min(1),
    outputSummary: z.string().max(4000).nullable().optional(),
    errorMessage: z.string().max(4000).nullable().optional(),
});
export type ScheduledRunResultEnvelope = z.infer<typeof ScheduledRunResultEnvelopeSchema>;

/**
 * Metadata marker attached to Happy Sessions spawned by a scheduled task.
 */
export const SessionScheduledTaskMetadataSchema = z.object({
    taskId: z.string().min(1),
    runId: z.string().min(1),
    taskTitle: z.string().max(200).optional(),
    permissionMode: z.string().max(64).optional(),
    modelMode: z.string().max(128).optional(),
});
export type SessionScheduledTaskMetadata = z.infer<typeof SessionScheduledTaskMetadataSchema>;

/**
 * RPC payload sent from happy-server to the target machine daemon.
 */
export const ScheduledTaskDispatchPayloadSchema = z.object({
    runId: z.string().min(1),
    taskId: z.string().min(1),
    dispatchToken: z.string().min(1),
    triggerType: ScheduledTaskTriggerTypeSchema,
    scheduledFor: z.string().datetime(),
    sealedPayload: z.string().regex(SEALED_ENVELOPE_PATTERN),
    manualTriggerSeal: z.string().regex(SEALED_ENVELOPE_PATTERN).optional(),
    reuseSessionId: z.string().min(1).nullable().optional(),
    timeoutSec: z.number().int().min(60).max(86_400),
    notifyPolicy: ScheduledTaskNotifyPolicySchema.optional(),
});
export type ScheduledTaskDispatchPayload = z.infer<typeof ScheduledTaskDispatchPayloadSchema>;

export const ScheduledTaskCancelPayloadSchema = z.object({
    runId: z.string().min(1),
    taskId: z.string().min(1),
    dispatchToken: z.string().min(1),
});
export type ScheduledTaskCancelPayload = z.infer<typeof ScheduledTaskCancelPayloadSchema>;

// ============================================================================
// Timezone-aware Schedule & 5-Field Cron Calculator (zero external deps)
// ============================================================================

export interface ParsedCron {
    minutes: Set<number>;
    hours: Set<number>;
    daysOfMonth: Set<number>;
    months: Set<number>;
    daysOfWeek: Set<number>;
    dayOfMonthWildcard: boolean;
    dayOfWeekWildcard: boolean;
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(timezone: string): Intl.DateTimeFormat {
    let fmt = tzFormatterCache.get(timezone);
    if (!fmt) {
        fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            weekday: 'short',
            hourCycle: 'h23',
        });
        tzFormatterCache.set(timezone, fmt);
    }
    return fmt;
}

export function isValidTimezone(timezone: string): boolean {
    if (!timezone || typeof timezone !== 'string') return false;
    try {
        getTzFormatter(timezone);
        return true;
    } catch {
        return false;
    }
}

const WEEKDAY_MAP: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
};

interface ZonedParts {
    year: number;
    month: number; // 1-12
    day: number; // 1-31
    hour: number; // 0-23
    minute: number; // 0-59
    dayOfWeek: number; // 0-6 (Sun=0)
}

function getZonedParts(date: Date, timezone: string): ZonedParts {
    const parts = getTzFormatter(timezone).formatToParts(date);
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let minute = 0;
    let dayOfWeek = 0;
    for (const part of parts) {
        switch (part.type) {
            case 'year':
                year = Number(part.value);
                break;
            case 'month':
                month = Number(part.value);
                break;
            case 'day':
                day = Number(part.value);
                break;
            case 'hour':
                hour = Number(part.value) % 24;
                break;
            case 'minute':
                minute = Number(part.value);
                break;
            case 'weekday':
                dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
                break;
        }
    }
    return { year, month, day, hour, minute, dayOfWeek };
}

function daysInMonth(year: number, month: number): number {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Convert a wall-clock date/time in `timezone` into a UTC `Date`.
 * Uses iterative offset refinement (converges in 1-2 iterations including across DST).
 */
function zonedWallClockToUtc(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    timezone: string,
): Date {
    const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    let guessMs = targetUtcMs;
    for (let i = 0; i < 3; i++) {
        const p = getZonedParts(new Date(guessMs), timezone);
        const representedUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
        const diffMs = targetUtcMs - representedUtcMs;
        if (diffMs === 0) break;
        guessMs += diffMs;
    }
    return new Date(guessMs);
}

function parseCronField(field: string, min: number, max: number, normalizeSevenToZero = false): Set<number> {
    const result = new Set<number>();
    const trimmed = field.trim();
    if (!trimmed) {
        throw new Error('Empty cron field');
    }

    for (const part of trimmed.split(',')) {
        const segment = part.trim();
        if (!segment) throw new Error(`Invalid cron segment in "${field}"`);

        let rangePart = segment;
        let step = 1;
        if (segment.includes('/')) {
            const pieces = segment.split('/');
            if (pieces.length !== 2) throw new Error(`Invalid step in cron field "${field}"`);
            rangePart = pieces[0];
            if (!/^\d+$/.test(pieces[1])) throw new Error(`Invalid step value "${pieces[1]}"`);
            step = Number(pieces[1]);
            if (step < 1) throw new Error(`Cron step must be >= 1 in "${field}"`);
        }

        let start: number;
        let end: number;
        if (rangePart === '*') {
            start = min;
            end = max;
        } else if (rangePart.includes('-')) {
            const bounds = rangePart.split('-');
            if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
                throw new Error(`Invalid range "${rangePart}" in cron field "${field}"`);
            }
            start = Number(bounds[0]);
            end = Number(bounds[1]);
            if (start > end) throw new Error(`Cron range start > end in "${field}"`);
        } else {
            if (!/^\d+$/.test(rangePart)) {
                throw new Error(`Invalid number "${rangePart}" in cron field "${field}"`);
            }
            start = Number(rangePart);
            end = segment.includes('/') ? max : start;
        }

        const upperBound = normalizeSevenToZero ? max + 1 : max;
        if (start < min || end > upperBound) {
            throw new Error(`Cron value out of range [${min}, ${upperBound}] in "${field}"`);
        }

        for (let v = start; v <= end; v += step) {
            result.add(normalizeSevenToZero && v === 7 ? 0 : v);
        }
    }

    if (result.size === 0) {
        throw new Error(`Cron field "${field}" matched no values`);
    }
    return result;
}

export function parseCronExpression(expression: string): ParsedCron {
    const parts = expression.trim().split(/\s+/);
    if (parts.length !== 5) {
        throw new Error('Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week)');
    }
    const [minField, hourField, domField, monthField, dowField] = parts;
    return {
        minutes: parseCronField(minField, 0, 59),
        hours: parseCronField(hourField, 0, 23),
        daysOfMonth: parseCronField(domField, 1, 31),
        months: parseCronField(monthField, 1, 12),
        daysOfWeek: parseCronField(dowField, 0, 6, true),
        dayOfMonthWildcard: domField.trim() === '*',
        dayOfWeekWildcard: dowField.trim() === '*',
    };
}

function matchesCronParts(cron: ParsedCron, parts: ZonedParts): boolean {
    if (!cron.months.has(parts.month)) return false;
    if (!cron.hours.has(parts.hour)) return false;
    if (!cron.minutes.has(parts.minute)) return false;

    const domMatch = cron.daysOfMonth.has(parts.day);
    const dowMatch = cron.daysOfWeek.has(parts.dayOfWeek);
    if (cron.dayOfMonthWildcard && cron.dayOfWeekWildcard) return true;
    if (cron.dayOfMonthWildcard) return dowMatch;
    if (cron.dayOfWeekWildcard) return domMatch;
    // Standard Vixie cron semantics: when both DOM and DOW are restricted, either matches.
    return domMatch || dowMatch;
}

function nextFromSortedSet(set: Set<number>, minValue: number): number | null {
    let best: number | null = null;
    for (const v of set) {
        if (v >= minValue && (best === null || v < best)) {
            best = v;
        }
    }
    return best;
}

function minOfSet(set: Set<number>): number {
    let best = Infinity;
    for (const v of set) {
        if (v < best) best = v;
    }
    return best;
}

function computeNextCronRun(expression: string, timezone: string, after: Date): Date | null {
    const cron = parseCronExpression(expression);
    const afterMs = after.getTime();
    // Start searching at the next whole minute strictly after `after`
    const startUtc = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000);
    const initial = getZonedParts(startUtc, timezone);

    let year = initial.year;
    let month = initial.month;
    let day = initial.day;
    let hour = initial.hour;
    let minute = initial.minute;

    const maxYear = year + 5;
    const minMonth = minOfSet(cron.months);
    const minHour = minOfSet(cron.hours);
    const minMinute = minOfSet(cron.minutes);

    // Bounded calendar jump search (fast even for sparse expressions like Feb 29)
    for (let iter = 0; iter < 5000 && year <= maxYear; iter++) {
        const nextMonth = nextFromSortedSet(cron.months, month);
        if (nextMonth === null) {
            year += 1;
            month = minMonth;
            day = 1;
            hour = minHour;
            minute = minMinute;
            continue;
        }
        if (nextMonth !== month) {
            month = nextMonth;
            day = 1;
            hour = minHour;
            minute = minMinute;
        }

        const maxDay = daysInMonth(year, month);
        if (day > maxDay) {
            month += 1;
            if (month > 12) {
                year += 1;
                month = 1;
            }
            day = 1;
            hour = minHour;
            minute = minMinute;
            continue;
        }

        // Check day-of-month / day-of-week match
        const probeDate = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
        const dow = probeDate.getUTCDay();
        const domMatch = cron.daysOfMonth.has(day);
        const dowMatch = cron.daysOfWeek.has(dow);
        const dayMatches =
            (cron.dayOfMonthWildcard && cron.dayOfWeekWildcard) ||
            (cron.dayOfMonthWildcard && dowMatch) ||
            (cron.dayOfWeekWildcard && domMatch) ||
            (!cron.dayOfMonthWildcard && !cron.dayOfWeekWildcard && (domMatch || dowMatch));

        if (!dayMatches) {
            day += 1;
            hour = minHour;
            minute = minMinute;
            continue;
        }

        const nextHour = nextFromSortedSet(cron.hours, hour);
        if (nextHour === null) {
            day += 1;
            hour = minHour;
            minute = minMinute;
            continue;
        }
        if (nextHour !== hour) {
            hour = nextHour;
            minute = minMinute;
        }

        const nextMinute = nextFromSortedSet(cron.minutes, minute);
        if (nextMinute === null) {
            hour += 1;
            minute = minMinute;
            continue;
        }
        minute = nextMinute;

        const candidate = zonedWallClockToUtc(year, month, day, hour, minute, timezone);
        if (candidate.getTime() > afterMs) {
            const verify = getZonedParts(candidate, timezone);
            if (matchesCronParts(cron, verify)) {
                return candidate;
            }
        }
        // Advance one minute if candidate fell behind `after` (e.g. DST fall-back or spring-forward gap)
        minute += 1;
        if (minute >= 60) {
            minute = 0;
            hour += 1;
        }
        if (hour >= 24) {
            hour = 0;
            day += 1;
        }
    }

    return null;
}

/**
 * Computes the next trigger timestamp strictly after `after` (default: now).
 * Returns `null` if a `once` schedule is already in the past or a cron never matches within 5 years.
 */
export function computeNextRunAt(spec: ScheduleSpec, timezone: string, after: Date = new Date()): Date | null {
    if (!isValidTimezone(timezone)) {
        throw new Error(`Invalid IANA timezone: ${timezone}`);
    }

    switch (spec.kind) {
        case 'once': {
            const target = new Date(spec.runAt);
            if (Number.isNaN(target.getTime())) {
                throw new Error(`Invalid once runAt timestamp: ${spec.runAt}`);
            }
            return target.getTime() > after.getTime() ? target : null;
        }

        case 'interval': {
            const stepMs = spec.everyMinutes * 60_000;
            // Align to clean minute boundaries so slots are predictable and dedupable
            const baseMs = Math.floor(after.getTime() / 60_000) * 60_000;
            return new Date(baseMs + stepMs);
        }

        case 'daily': {
            const cronExpr = spec.weekdaysOnly
                ? `${spec.minute} ${spec.hour} * * 1-5`
                : `${spec.minute} ${spec.hour} * * *`;
            return computeNextCronRun(cronExpr, timezone, after);
        }

        case 'weekly': {
            const days = [...new Set(spec.daysOfWeek)].sort((a, b) => a - b).join(',');
            return computeNextCronRun(`${spec.minute} ${spec.hour} * * ${days}`, timezone, after);
        }

        case 'monthly': {
            // Clamp dayOfMonth to the last day of shorter months (e.g., 31 -> Feb 28/29)
            const initial = getZonedParts(after, timezone);
            let year = initial.year;
            let month = initial.month;
            for (let i = 0; i < 60; i++) {
                const clampedDay = Math.min(spec.dayOfMonth, daysInMonth(year, month));
                const candidate = zonedWallClockToUtc(year, month, clampedDay, spec.hour, spec.minute, timezone);
                if (candidate.getTime() > after.getTime()) {
                    return candidate;
                }
                month += 1;
                if (month > 12) {
                    month = 1;
                    year += 1;
                }
            }
            return null;
        }

        case 'cron': {
            return computeNextCronRun(spec.expression, timezone, after);
        }
    }
}

/**
 * Returns up to `count` upcoming run timestamps strictly after `after`.
 */
export function computeUpcomingRuns(
    spec: ScheduleSpec,
    timezone: string,
    count = 3,
    after: Date = new Date(),
): Date[] {
    const runs: Date[] = [];
    let cursor = after;
    for (let i = 0; i < count; i++) {
        const next = computeNextRunAt(spec, timezone, cursor);
        if (!next) break;
        runs.push(next);
        if (spec.kind === 'once') break;
        cursor = next;
    }
    return runs;
}

/**
 * Validates that a claimed `scheduledFor` timestamp genuinely matches the sealed `spec`
 * in `timezone`. Used by the CLI daemon as part of local replay/forgery protection.
 */
export function matchesScheduledSlot(spec: ScheduleSpec, timezone: string, scheduledFor: Date): boolean {
    if (!isValidTimezone(timezone) || Number.isNaN(scheduledFor.getTime())) {
        return false;
    }
    switch (spec.kind) {
        case 'once': {
            const target = new Date(spec.runAt);
            return Math.abs(target.getTime() - scheduledFor.getTime()) < 60_000;
        }
        case 'interval': {
            // Interval runs are minute-aligned; rate-limiting is enforced by seen-slot spacing
            return scheduledFor.getUTCSeconds() === 0 && scheduledFor.getUTCMilliseconds() === 0;
        }
        case 'daily': {
            const p = getZonedParts(scheduledFor, timezone);
            if (p.hour !== spec.hour || p.minute !== spec.minute) return false;
            if (spec.weekdaysOnly && (p.dayOfWeek === 0 || p.dayOfWeek === 6)) return false;
            return true;
        }
        case 'weekly': {
            const p = getZonedParts(scheduledFor, timezone);
            return p.hour === spec.hour && p.minute === spec.minute && spec.daysOfWeek.includes(p.dayOfWeek);
        }
        case 'monthly': {
            const p = getZonedParts(scheduledFor, timezone);
            const expectedDay = Math.min(spec.dayOfMonth, daysInMonth(p.year, p.month));
            return p.day === expectedDay && p.hour === spec.hour && p.minute === spec.minute;
        }
        case 'cron': {
            try {
                const cron = parseCronExpression(spec.expression);
                const p = getZonedParts(scheduledFor, timezone);
                return matchesCronParts(cron, p);
            } catch {
                return false;
            }
        }
    }
}

export const ScheduledTaskInactiveKindSchema = z.enum(['completed', 'paused']);
export type ScheduledTaskInactiveKind = z.infer<typeof ScheduledTaskInactiveKindSchema>;

/**
 * Classifies a disabled task as either `completed` (a one-time task whose trigger time has passed
 * and can no longer be re-enabled) or `paused` (a recurring task or a future one-time task that
 * can be resumed directly).
 */
export function classifyInactiveScheduledTask(
    task: { scheduleKind: string; scheduleSpec: unknown },
    nowMs: number = Date.now(),
): ScheduledTaskInactiveKind {
    if (task.scheduleKind !== 'once') {
        return 'paused';
    }
    const spec = task.scheduleSpec as { runAt?: unknown } | null;
    const runAtMs = typeof spec?.runAt === 'string' ? Date.parse(spec.runAt) : Number.NaN;
    if (Number.isFinite(runAtMs) && runAtMs > nowMs) {
        return 'paused';
    }
    return 'completed';
}
