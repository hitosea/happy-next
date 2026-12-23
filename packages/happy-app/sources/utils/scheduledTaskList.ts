import { isScheduledTaskRunActive } from 'happy-wire';
import type {
    DecryptedScheduledTask,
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

export type ScheduledTaskTabsState = Record<ScheduledTaskTab, ScheduledTaskTabState>;

export function createInitialScheduledTaskTabs(): ScheduledTaskTabsState {
    return {
        enabled: { taskIds: [], loaded: false, hasMore: false, nextCursor: null },
        inactive: { taskIds: [], loaded: false, hasMore: false, nextCursor: null },
    };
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
): ScheduledTaskTabsState {
    const targetKey: ScheduledTaskTab = task.enabled ? 'enabled' : 'inactive';
    const otherKey: ScheduledTaskTab = task.enabled ? 'inactive' : 'enabled';

    let nextOther = tabs[otherKey];
    if (nextOther.taskIds.includes(task.id)) {
        nextOther = { ...nextOther, taskIds: nextOther.taskIds.filter((id) => id !== task.id) };
    }

    let nextTarget = tabs[targetKey];
    if (nextTarget.loaded) {
        const alreadyPresent = nextTarget.taskIds.includes(task.id);
        if (!alreadyPresent || prevTask?.updatedAt !== task.updatedAt) {
            const without = alreadyPresent
                ? nextTarget.taskIds.filter((id) => id !== task.id)
                : nextTarget.taskIds;
            nextTarget = { ...nextTarget, taskIds: [task.id, ...without] };
        }
    }

    if (nextTarget === tabs[targetKey] && nextOther === tabs[otherKey]) {
        return tabs;
    }
    return { ...tabs, [targetKey]: nextTarget, [otherKey]: nextOther };
}

export function removeTaskFromScheduledTaskTabs(
    tabs: ScheduledTaskTabsState,
    taskId: string,
): ScheduledTaskTabsState {
    const inEnabled = tabs.enabled.taskIds.includes(taskId);
    const inInactive = tabs.inactive.taskIds.includes(taskId);
    if (!inEnabled && !inInactive) return tabs;
    return {
        enabled: inEnabled
            ? { ...tabs.enabled, taskIds: tabs.enabled.taskIds.filter((id) => id !== taskId) }
            : tabs.enabled,
        inactive: inInactive
            ? { ...tabs.inactive, taskIds: tabs.inactive.taskIds.filter((id) => id !== taskId) }
            : tabs.inactive,
    };
}

/** Fallback summary derivation when connected to an older server without `/v1/scheduled-tasks/summary`. */
export function deriveScheduledTasksSummary(
    tasks: readonly DecryptedScheduledTask[],
    lastViewedByTaskId: Readonly<Record<string, number>> = {},
): ScheduledTasksSummary {
    const enabledTasks: DecryptedScheduledTask[] = [];
    const inactiveTasks: DecryptedScheduledTask[] = [];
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
        }
        if (task.lastRunStatus && isScheduledTaskRunActive(task.lastRunStatus)) {
            hasRunning = true;
        }
    }

    return {
        enabledCount: enabledTasks.length,
        inactiveCount: inactiveTasks.length,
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
