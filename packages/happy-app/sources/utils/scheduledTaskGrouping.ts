import { isScheduledTaskRunActive } from 'happy-wire';
import type {
    DecryptedScheduledTask,
    ScheduledTaskInactiveFilter,
} from '@/sync/apiScheduledTasks';
import { getScheduledTaskInactiveKind } from '@/utils/scheduledTaskList';

export type ScheduledTaskSectionKey =
    | 'flat'
    | 'today'
    | 'recurring'
    | 'upcoming'
    | 'paused'
    | 'completed';

export interface ScheduledTaskSection {
    key: ScheduledTaskSectionKey;
    tasks: DecryptedScheduledTask[];
}

export interface ScheduledTaskListRow {
    type: 'section';
    key: string;
    sectionKey: Exclude<ScheduledTaskSectionKey, 'flat'>;
    count: number;
}

export interface ScheduledTaskItemRow {
    type: 'task';
    key: string;
    task: DecryptedScheduledTask;
    sectionKey: ScheduledTaskSectionKey;
    isFirst: boolean;
    isLast: boolean;
}

export type ScheduledTaskFlatRow = ScheduledTaskListRow | ScheduledTaskItemRow;

/** Minimum task count before splitting enabled tasks into timeline sections (keeps sparse lists clean). */
export const ENABLED_GROUPING_MIN_TASKS = 5;

/** Minimum task count before splitting inactive tasks into paused/completed sections in "all" view. */
export const INACTIVE_GROUPING_MIN_TASKS = 4;

export function isSameLocalCalendarDay(a: Date, b: Date): boolean {
    return (
        a.getFullYear() === b.getFullYear()
        && a.getMonth() === b.getMonth()
        && a.getDate() === b.getDate()
    );
}

export function isTaskScheduledToday(
    task: Pick<DecryptedScheduledTask, 'nextRunAt' | 'lastRunStatus'>,
    now: Date = new Date(),
): boolean {
    if (task.lastRunStatus && isScheduledTaskRunActive(task.lastRunStatus)) {
        return true;
    }
    if (!task.nextRunAt) return false;
    const nextDate = new Date(task.nextRunAt);
    if (Number.isNaN(nextDate.getTime())) return false;
    return isSameLocalCalendarDay(nextDate, now);
}

function compareEnabledTasks(a: DecryptedScheduledTask, b: DecryptedScheduledTask): number {
    const aRunning = Boolean(a.lastRunStatus && isScheduledTaskRunActive(a.lastRunStatus));
    const bRunning = Boolean(b.lastRunStatus && isScheduledTaskRunActive(b.lastRunStatus));
    if (aRunning !== bRunning) return aRunning ? -1 : 1;

    const aNext = a.nextRunAt ? Date.parse(a.nextRunAt) : Number.POSITIVE_INFINITY;
    const bNext = b.nextRunAt ? Date.parse(b.nextRunAt) : Number.POSITIVE_INFINITY;
    const aValid = Number.isFinite(aNext) ? aNext : Number.POSITIVE_INFINITY;
    const bValid = Number.isFinite(bNext) ? bNext : Number.POSITIVE_INFINITY;
    if (aValid !== bValid) return aValid - bValid;

    if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt < b.updatedAt ? 1 : -1;
    }
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * Groups enabled scheduled tasks into adaptive timeline sections:
 * - Sparse lists (< 5 tasks) or single-bucket lists collapse into a single flat card with no section header.
 * - Larger mixed lists split cleanly into Today (running + due today), Recurring, and Upcoming one-time tasks.
 */
export function buildEnabledTaskSections(
    tasks: readonly DecryptedScheduledTask[],
    now: Date = new Date(),
): ScheduledTaskSection[] {
    if (tasks.length === 0) return [];

    const today: DecryptedScheduledTask[] = [];
    const recurring: DecryptedScheduledTask[] = [];
    const upcoming: DecryptedScheduledTask[] = [];

    for (const task of tasks) {
        if (isTaskScheduledToday(task, now)) {
            today.push(task);
        } else if (task.scheduleKind !== 'once') {
            recurring.push(task);
        } else {
            upcoming.push(task);
        }
    }

    const nonEmpty: ScheduledTaskSection[] = [];
    if (today.length > 0) nonEmpty.push({ key: 'today', tasks: today.sort(compareEnabledTasks) });
    if (recurring.length > 0) nonEmpty.push({ key: 'recurring', tasks: recurring.sort(compareEnabledTasks) });
    if (upcoming.length > 0) nonEmpty.push({ key: 'upcoming', tasks: upcoming.sort(compareEnabledTasks) });

    if (tasks.length < ENABLED_GROUPING_MIN_TASKS || nonEmpty.length <= 1) {
        return [{ key: 'flat', tasks: [...tasks].sort(compareEnabledTasks) }];
    }

    return nonEmpty;
}

/**
 * Groups inactive scheduled tasks adaptively:
 * - Filtered views (`completed` / `paused`) always render a single flat card without redundant headers.
 * - `all` view splits into Paused (resumable) and Completed only when both exist and there are at least 4 tasks.
 */
export function buildInactiveTaskSections(
    tasks: readonly DecryptedScheduledTask[],
    filter: ScheduledTaskInactiveFilter,
    nowMs: number = Date.now(),
): ScheduledTaskSection[] {
    if (tasks.length === 0) return [];
    if (filter !== 'all') {
        return [{ key: 'flat', tasks: [...tasks] }];
    }

    const paused: DecryptedScheduledTask[] = [];
    const completed: DecryptedScheduledTask[] = [];
    for (const task of tasks) {
        if (getScheduledTaskInactiveKind(task, nowMs) === 'paused') {
            paused.push(task);
        } else {
            completed.push(task);
        }
    }

    if (
        paused.length > 0
        && completed.length > 0
        && tasks.length >= INACTIVE_GROUPING_MIN_TASKS
    ) {
        return [
            { key: 'paused', tasks: paused },
            { key: 'completed', tasks: completed },
        ];
    }

    return [{ key: 'flat', tasks: [...tasks] }];
}

export function shouldShowInactiveFilterChips(options: {
    completedCount: number;
    pausedCount: number;
    activeFilter: ScheduledTaskInactiveFilter;
}): boolean {
    if (options.activeFilter !== 'all') return true;
    return options.completedCount > 0 && options.pausedCount > 0;
}

export function flattenScheduledTaskSections(
    sections: readonly ScheduledTaskSection[],
): ScheduledTaskFlatRow[] {
    const rows: ScheduledTaskFlatRow[] = [];
    for (const section of sections) {
        if (section.tasks.length === 0) continue;
        if (section.key !== 'flat') {
            rows.push({
                type: 'section',
                key: `sec_${section.key}`,
                sectionKey: section.key,
                count: section.tasks.length,
            });
        }
        section.tasks.forEach((task, idx) => {
            rows.push({
                type: 'task',
                key: task.id,
                task,
                sectionKey: section.key,
                isFirst: idx === 0,
                isLast: idx === section.tasks.length - 1,
            });
        });
    }
    return rows;
}
