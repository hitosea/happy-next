import { classifyInactiveScheduledTask, isScheduledTaskRunActive } from 'happy-wire';
import type {
    DecryptedScheduledTask,
    ScheduledTaskInactiveFilter,
    ScheduledTaskInactiveKind,
    ScheduledTaskListBucket,
    ScheduledTaskTab,
    ScheduledTasksPage,
    ScheduledTasksSummary,
} from '@/sync/apiScheduledTasks';
import {
    getAggregatedScheduledTaskDot,
    getUnreadScheduledTasks,
} from '@/utils/scheduledTaskDot';

export interface ScheduledTaskTabState {
    taskIds: string[];
    loaded: boolean;
    hasMore: boolean;
    nextCursor: string | null;
}

export type ScheduledTaskTabsState = Record<ScheduledTaskListBucket, ScheduledTaskTabState>;

export const ALL_SCHEDULED_TASK_BUCKETS: readonly ScheduledTaskListBucket[] = [
    'enabled',
    'inactive',
    'inactive_completed',
    'inactive_paused',
];

function createEmptyBucket(): ScheduledTaskTabState {
    return { taskIds: [], loaded: false, hasMore: false, nextCursor: null };
}

export function createInitialScheduledTaskTabs(): ScheduledTaskTabsState {
    return {
        enabled: createEmptyBucket(),
        inactive: createEmptyBucket(),
        inactive_completed: createEmptyBucket(),
        inactive_paused: createEmptyBucket(),
    };
}

export const getScheduledTaskInactiveKind = classifyInactiveScheduledTask;

export function isScheduledTaskResumable(
    task: Pick<DecryptedScheduledTask, 'enabled' | 'scheduleKind' | 'scheduleSpec'>,
    nowMs: number = Date.now(),
): boolean {
    return !task.enabled && getScheduledTaskInactiveKind(task, nowMs) === 'paused';
}

export function getScheduledTaskListBucket(
    tab: ScheduledTaskTab,
    inactiveFilter: ScheduledTaskInactiveFilter = 'all',
): ScheduledTaskListBucket {
    if (tab === 'enabled') return 'enabled';
    if (inactiveFilter === 'completed') return 'inactive_completed';
    if (inactiveFilter === 'paused') return 'inactive_paused';
    return 'inactive';
}

export function getScheduledTaskBucketQuery(
    bucket: ScheduledTaskListBucket,
): { enabled: boolean; inactiveKind?: ScheduledTaskInactiveKind } {
    switch (bucket) {
        case 'enabled':
            return { enabled: true };
        case 'inactive':
            return { enabled: false };
        case 'inactive_completed':
            return { enabled: false, inactiveKind: 'completed' };
        case 'inactive_paused':
            return { enabled: false, inactiveKind: 'paused' };
    }
}

export function taskMatchesScheduledTaskBucket(
    task: Pick<DecryptedScheduledTask, 'enabled' | 'scheduleKind' | 'scheduleSpec'>,
    bucket: ScheduledTaskListBucket,
    nowMs: number = Date.now(),
): boolean {
    switch (bucket) {
        case 'enabled':
            return task.enabled;
        case 'inactive':
            return !task.enabled;
        case 'inactive_completed':
            return !task.enabled && getScheduledTaskInactiveKind(task, nowMs) === 'completed';
        case 'inactive_paused':
            return !task.enabled && getScheduledTaskInactiveKind(task, nowMs) === 'paused';
    }
}

function compareScheduledTasksDesc(
    a: Pick<DecryptedScheduledTask, 'updatedAt' | 'id'>,
    b: Pick<DecryptedScheduledTask, 'updatedAt' | 'id'>,
): number {
    if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt < b.updatedAt ? 1 : -1;
    }
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
}

export function mergeScheduledTasksCache(
    existing: readonly DecryptedScheduledTask[],
    incoming: readonly DecryptedScheduledTask[],
): DecryptedScheduledTask[] {
    if (incoming.length === 0) return existing as DecryptedScheduledTask[];
    const incomingById = new Map(incoming.map((t) => [t.id, t]));
    const seen = new Set<string>();
    const result = existing.map((task) => {
        seen.add(task.id);
        return incomingById.get(task.id) ?? task;
    });
    for (const task of incoming) {
        if (!seen.has(task.id)) result.push(task);
    }
    return result;
}

export function applyScheduledTaskTabHead(
    existingTab: ScheduledTaskTabState,
    incomingPage: ScheduledTasksPage,
    tasksById: ReadonlyMap<string, DecryptedScheduledTask>,
    preserveOlder: boolean,
): ScheduledTaskTabState {
    const incomingIds = incomingPage.tasks.map((t) => t.id);
    const headTail = incomingPage.tasks[incomingPage.tasks.length - 1];

    if (!preserveOlder || !existingTab.loaded || !headTail) {
        return {
            taskIds: incomingIds,
            loaded: true,
            hasMore: incomingPage.hasMore,
            nextCursor: incomingPage.hasMore ? incomingPage.nextCursor : null,
        };
    }

    const incomingIdSet = new Set(incomingIds);
    const preservedOlder = existingTab.taskIds.filter((id) => {
        if (incomingIdSet.has(id)) return false;
        const cached = tasksById.get(id);
        return Boolean(cached && compareScheduledTasksDesc(cached, headTail) > 0);
    });

    if (preservedOlder.length === 0) {
        return {
            taskIds: incomingIds,
            loaded: true,
            hasMore: incomingPage.hasMore,
            nextCursor: incomingPage.hasMore ? incomingPage.nextCursor : null,
        };
    }

    const mergedIds = [...incomingIds, ...preservedOlder];
    const tailTask = tasksById.get(mergedIds[mergedIds.length - 1]);
    return {
        taskIds: mergedIds,
        loaded: true,
        hasMore: existingTab.hasMore,
        nextCursor: existingTab.hasMore
            ? (existingTab.nextCursor ?? (tailTask ? `${tailTask.updatedAt}|${tailTask.id}` : null))
            : null,
    };
}

export function appendScheduledTaskTabPage(
    existingTab: ScheduledTaskTabState,
    incomingPage: ScheduledTasksPage,
): ScheduledTaskTabState {
    const existingSet = new Set(existingTab.taskIds);
    const additions = incomingPage.tasks
        .map((t) => t.id)
        .filter((id) => !existingSet.has(id));
    return {
        taskIds: additions.length > 0 ? [...existingTab.taskIds, ...additions] : existingTab.taskIds,
        loaded: true,
        hasMore: incomingPage.hasMore,
        nextCursor: incomingPage.hasMore ? incomingPage.nextCursor : null,
    };
}

export function upsertTaskIntoScheduledTaskTabs(
    tabs: ScheduledTaskTabsState,
    task: DecryptedScheduledTask,
    prevTask: DecryptedScheduledTask | undefined,
    nowMs: number = Date.now(),
): ScheduledTaskTabsState {
    let changed = false;
    const nextTabs: ScheduledTaskTabsState = { ...tabs };

    for (const bucket of ALL_SCHEDULED_TASK_BUCKETS) {
        const current = tabs[bucket];
        const belongs = taskMatchesScheduledTaskBucket(task, bucket, nowMs);
        const alreadyPresent = current.taskIds.includes(task.id);

        if (!belongs) {
            if (alreadyPresent) {
                nextTabs[bucket] = {
                    ...current,
                    taskIds: current.taskIds.filter((id) => id !== task.id),
                };
                changed = true;
            }
            continue;
        }

        if (current.loaded && (!alreadyPresent || prevTask?.updatedAt !== task.updatedAt)) {
            const without = alreadyPresent
                ? current.taskIds.filter((id) => id !== task.id)
                : current.taskIds;
            nextTabs[bucket] = {
                ...current,
                taskIds: [task.id, ...without],
            };
            changed = true;
        }
    }

    return changed ? nextTabs : tabs;
}

export function removeTaskFromScheduledTaskTabs(
    tabs: ScheduledTaskTabsState,
    taskId: string,
): ScheduledTaskTabsState {
    let changed = false;
    const nextTabs: ScheduledTaskTabsState = { ...tabs };
    for (const bucket of ALL_SCHEDULED_TASK_BUCKETS) {
        const current = tabs[bucket];
        if (current.taskIds.includes(taskId)) {
            nextTabs[bucket] = {
                ...current,
                taskIds: current.taskIds.filter((id) => id !== taskId),
            };
            changed = true;
        }
    }
    return changed ? nextTabs : tabs;
}

/** Fallback summary derivation when connected to an older server without `/v1/scheduled-tasks/summary`. */
export function deriveScheduledTasksSummary(
    tasks: readonly DecryptedScheduledTask[],
    lastViewedByTaskId: Readonly<Record<string, number>> = {},
    nowMs: number = Date.now(),
): ScheduledTasksSummary {
    const enabledTasks: DecryptedScheduledTask[] = [];
    const inactiveTasks: DecryptedScheduledTask[] = [];
    let inactiveCompletedCount = 0;
    let inactivePausedCount = 0;
    const pendingReuseSessionIdSet = new Set<string>();
    let hasRunning = false;

    for (const task of tasks) {
        if (task.enabled) {
            enabledTasks.push(task);
            if (task.reuseSessionId && task.nextRunAt !== null) {
                pendingReuseSessionIdSet.add(task.reuseSessionId);
            }
        } else {
            inactiveTasks.push(task);
            if (getScheduledTaskInactiveKind(task, nowMs) === 'completed') {
                inactiveCompletedCount += 1;
            } else {
                inactivePausedCount += 1;
            }
        }
        if (task.lastRunStatus && isScheduledTaskRunActive(task.lastRunStatus)) {
            hasRunning = true;
        }
    }

    return {
        enabledCount: enabledTasks.length,
        inactiveCount: inactiveTasks.length,
        inactiveCompletedCount,
        inactivePausedCount,
        unreadCount: getUnreadScheduledTasks(tasks, lastViewedByTaskId).length,
        dot: getAggregatedScheduledTaskDot(tasks, lastViewedByTaskId),
        enabledDot: getAggregatedScheduledTaskDot(enabledTasks, lastViewedByTaskId),
        inactiveDot: getAggregatedScheduledTaskDot(inactiveTasks, lastViewedByTaskId),
        hasRunning,
        pendingReuseSessionIds: Array.from(pendingReuseSessionIdSet),
    };
}

/** Immediate local clear for "mark all read" so dots disappear with zero latency. */
export function clearSummaryUnread(summary: ScheduledTasksSummary | null): ScheduledTasksSummary | null {
    if (!summary) return null;
    return {
        ...summary,
        unreadCount: 0,
        dot: summary.hasRunning ? 'running' : 'none',
        enabledDot: summary.enabledDot === 'running' ? 'running' : 'none',
        inactiveDot: summary.inactiveDot === 'running' ? 'running' : 'none',
    };
}
