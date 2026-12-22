import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';

/**
 * Status dot for a scheduled task or aggregated entry point.
 *
 * Severity order (highest wins when aggregating up to parent entry points):
 *   error (red: failed / timed_out)
 *   > warning (amber: skipped_offline / skipped_overlap)
 *   > running (blue pulse: running / dispatching / queued)
 *   > completed (static blue: succeeded, unread — matches normal sessions)
 *   > none
 */
export type ScheduledTaskDot = 'none' | 'completed' | 'running' | 'warning' | 'error';

const DOT_SEVERITY: Record<ScheduledTaskDot, number> = {
    none: 0,
    completed: 1,
    running: 2,
    warning: 3,
    error: 4,
};

function parseIsoTimestampMs(iso: string | null | undefined): number {
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? 0 : ms;
}

export function getScheduledTaskDot(
    task: Pick<DecryptedScheduledTask, 'lastRunStatus' | 'lastRunAt' | 'lastViewedAt'>,
    lastViewedAt: number = 0,
): ScheduledTaskDot {
    const status = task.lastRunStatus;
    if (!status) return 'none';

    if (status === 'running' || status === 'dispatching' || status === 'queued') {
        return 'running';
    }

    if (!task.lastRunAt) return 'none';
    const lastRunMs = Date.parse(task.lastRunAt);
    const effectiveViewedAt = Math.max(lastViewedAt, parseIsoTimestampMs(task.lastViewedAt));
    if (Number.isNaN(lastRunMs) || lastRunMs <= effectiveViewedAt) {
        return 'none';
    }

    switch (status) {
        case 'failed':
        case 'timed_out':
            return 'error';
        case 'skipped_offline':
        case 'skipped_overlap':
            return 'warning';
        case 'succeeded':
            return 'completed';
        default:
            return 'none';
    }
}

export function pickStrongerScheduledTaskDot(
    a: ScheduledTaskDot,
    b: ScheduledTaskDot,
): ScheduledTaskDot {
    return DOT_SEVERITY[b] > DOT_SEVERITY[a] ? b : a;
}

export function getAggregatedScheduledTaskDot(
    tasks: ReadonlyArray<Pick<DecryptedScheduledTask, 'id' | 'lastRunStatus' | 'lastRunAt' | 'lastViewedAt'>>,
    lastViewedByTaskId: Readonly<Record<string, number>> = {},
): ScheduledTaskDot {
    let best: ScheduledTaskDot = 'none';
    for (const task of tasks) {
        const dot = getScheduledTaskDot(task, lastViewedByTaskId[task.id] ?? 0);
        best = pickStrongerScheduledTaskDot(best, dot);
        if (best === 'error') break;
    }
    return best;
}

export function getScheduledTaskDotColor(dot: Exclude<ScheduledTaskDot, 'none'>): string {
    switch (dot) {
        case 'error':
            return '#FF3B30';
        case 'warning':
            return '#FF9500';
        case 'running':
        case 'completed':
            return '#007AFF';
    }
}

/**
 * Whether a scheduled task currently has a dismissible unread dot (completed, warning, or error).
 * Active/running tasks are excluded because marking read does not dismiss an in-progress run.
 */
export function isScheduledTaskUnread(
    task: Pick<DecryptedScheduledTask, 'lastRunStatus' | 'lastRunAt' | 'lastViewedAt'>,
    lastViewedAt: number = 0,
): boolean {
    const dot = getScheduledTaskDot(task, lastViewedAt);
    return dot === 'completed' || dot === 'warning' || dot === 'error';
}

export function getUnreadScheduledTasks<
    T extends Pick<DecryptedScheduledTask, 'id' | 'lastRunStatus' | 'lastRunAt' | 'lastViewedAt'>,
>(
    tasks: ReadonlyArray<T>,
    lastViewedByTaskId: Readonly<Record<string, number>> = {},
): T[] {
    return tasks.filter((task) => isScheduledTaskUnread(task, lastViewedByTaskId[task.id] ?? 0));
}
