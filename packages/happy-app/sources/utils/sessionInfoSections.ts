import { isScheduledTaskRunActive } from 'happy-wire';
import type { Session } from '@/sync/storageTypes';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import { isSessionArchived } from '@/utils/sessionLifecycle';

export interface PartitionedSubsessions {
    visibleSubsessions: Session[];
    archivedCount: number;
    hasArchived: boolean;
    allHidden: boolean;
}

/**
 * Splits a session's direct child subsessions into unarchived and archived groups.
 * When `showArchived` is false, archived subsessions are hidden; when true, active
 * subsessions stay first followed by archived subsessions.
 */
export function partitionSessionSubsessions(
    subsessions: readonly Session[],
    showArchived: boolean,
): PartitionedSubsessions {
    const activeSubsessions: Session[] = [];
    const archivedSubsessions: Session[] = [];

    for (const child of subsessions) {
        if (isSessionArchived(child)) {
            archivedSubsessions.push(child);
        } else {
            activeSubsessions.push(child);
        }
    }

    const archivedCount = archivedSubsessions.length;
    const visibleSubsessions = showArchived
        ? [...activeSubsessions, ...archivedSubsessions]
        : activeSubsessions;

    return {
        visibleSubsessions,
        archivedCount,
        hasArchived: archivedCount > 0,
        allHidden: !showArchived && activeSubsessions.length === 0 && archivedCount > 0,
    };
}

/**
 * A scheduled task is inactive when it is paused or has no upcoming run (e.g. a completed
 * one-time task), unless a run is currently in flight.
 */
export function isScheduledTaskInactive(
    task: Pick<DecryptedScheduledTask, 'enabled' | 'nextRunAt' | 'lastRunStatus'>,
): boolean {
    if (task.lastRunStatus && isScheduledTaskRunActive(task.lastRunStatus)) return false;
    return !task.enabled || task.nextRunAt === null;
}

/**
 * Distinguishes a completed one-time scheduled task from a manually paused one.
 */
export function isScheduledTaskCompleted(
    task: Pick<DecryptedScheduledTask, 'enabled' | 'scheduleKind' | 'nextRunAt' | 'lastRunAt' | 'lastRunStatus'>,
): boolean {
    return isScheduledTaskInactive(task)
        && task.scheduleKind === 'once'
        && task.lastRunAt !== null;
}

export interface PartitionedScheduledTasks {
    visibleTasks: DecryptedScheduledTask[];
    showMissingOriginTask: boolean;
    inactiveCount: number;
    hasInactive: boolean;
    allHidden: boolean;
}

/**
 * Splits linked scheduled tasks into active (enabled with upcoming run, or actively running)
 * and inactive (paused, completed, or deleted originating task once loaded).
 */
export function partitionSessionScheduledTasks(
    tasks: readonly DecryptedScheduledTask[],
    showInactive: boolean,
    options?: {
        missingOriginTask?: boolean;
        scheduledTasksLoaded?: boolean;
    },
): PartitionedScheduledTasks {
    const activeTasks: DecryptedScheduledTask[] = [];
    const inactiveTasks: DecryptedScheduledTask[] = [];

    for (const task of tasks) {
        if (isScheduledTaskInactive(task)) {
            inactiveTasks.push(task);
        } else {
            activeTasks.push(task);
        }
    }

    const missingOriginTask = Boolean(options?.missingOriginTask);
    const scheduledTasksLoaded = Boolean(options?.scheduledTasksLoaded);
    const missingOriginIsInactive = missingOriginTask && scheduledTasksLoaded;
    const showMissingOriginTask = missingOriginTask && (!missingOriginIsInactive || showInactive);

    const inactiveCount = inactiveTasks.length + (missingOriginIsInactive ? 1 : 0);
    const visibleTasks = showInactive
        ? [...activeTasks, ...inactiveTasks]
        : activeTasks;

    const totalVisibleRows = visibleTasks.length + (showMissingOriginTask ? 1 : 0);

    return {
        visibleTasks,
        showMissingOriginTask,
        inactiveCount,
        hasInactive: inactiveCount > 0,
        allHidden: !showInactive && totalVisibleRows === 0 && inactiveCount > 0,
    };
}
