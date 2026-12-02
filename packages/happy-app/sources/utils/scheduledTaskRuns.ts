import type { DecryptedScheduledTaskRun, ScheduledTaskRunsPage } from '@/sync/apiScheduledTasks';

export interface ScheduledTaskRunsPagination {
    hasMore: boolean;
    nextCursor: string | null;
    totalCount: number | null;
}

export const EMPTY_SCHEDULED_TASK_RUNS_PAGINATION: ScheduledTaskRunsPagination = {
    hasMore: false,
    nextCursor: null,
    totalCount: null,
};

function compareRunsDesc(a: DecryptedScheduledTaskRun, b: DecryptedScheduledTaskRun): number {
    const aMs = Date.parse(a.createdAt);
    const bMs = Date.parse(b.createdAt);
    if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
        return bMs - aMs;
    }
    if (a.createdAt !== b.createdAt) {
        return a.createdAt < b.createdAt ? 1 : -1;
    }
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
}

/**
 * Merges a freshly fetched first page of runs with previously loaded older pages,
 * so live `scheduled-task-run-updated` refreshes do not discard older pages the user
 * already paginated into.
 */
export function mergeScheduledTaskRunsHead(
    existingRuns: readonly DecryptedScheduledTaskRun[],
    existingMeta: ScheduledTaskRunsPagination | undefined,
    incomingHeadRuns: readonly DecryptedScheduledTaskRun[],
    incomingMeta: ScheduledTaskRunsPagination,
): { runs: DecryptedScheduledTaskRun[]; meta: ScheduledTaskRunsPagination } {
    if (existingRuns.length === 0) {
        return {
            runs: [...incomingHeadRuns],
            meta: incomingMeta,
        };
    }

    const incomingIds = new Set(incomingHeadRuns.map((r) => r.id));
    const headTail = incomingHeadRuns[incomingHeadRuns.length - 1];

    // Keep previously loaded runs that are strictly older than the incoming head window.
    // Runs inside or newer than the head window that disappeared were pruned or replaced.
    const preservedOlder = headTail
        ? existingRuns.filter((run) => !incomingIds.has(run.id) && compareRunsDesc(run, headTail) > 0)
        : [];

    if (preservedOlder.length === 0) {
        const mergedRuns = [...incomingHeadRuns];
        return {
            runs: mergedRuns,
            meta: {
                hasMore: incomingMeta.hasMore,
                nextCursor: incomingMeta.hasMore
                    ? (incomingMeta.nextCursor ?? mergedRuns[mergedRuns.length - 1]?.id ?? null)
                    : null,
                totalCount: incomingMeta.totalCount !== null
                    ? Math.max(incomingMeta.totalCount, mergedRuns.length)
                    : existingMeta?.totalCount ?? null,
            },
        };
    }

    const mergedRuns = [...incomingHeadRuns, ...preservedOlder];
    const hasMore = existingMeta ? existingMeta.hasMore : incomingMeta.hasMore;
    const totalCount = incomingMeta.totalCount !== null
        ? Math.max(incomingMeta.totalCount, mergedRuns.length)
        : existingMeta?.totalCount !== null && existingMeta?.totalCount !== undefined
            ? Math.max(existingMeta.totalCount, mergedRuns.length)
            : null;

    return {
        runs: mergedRuns,
        meta: {
            hasMore,
            nextCursor: hasMore ? (mergedRuns[mergedRuns.length - 1]?.id ?? null) : null,
            totalCount,
        },
    };
}

/**
 * Appends a paginated older page of runs while deduplicating any overlap.
 */
export function appendScheduledTaskRunsPage(
    existingRuns: readonly DecryptedScheduledTaskRun[],
    existingMeta: ScheduledTaskRunsPagination | undefined,
    page: ScheduledTaskRunsPage,
): { runs: DecryptedScheduledTaskRun[]; meta: ScheduledTaskRunsPagination } {
    const existingIds = new Set(existingRuns.map((r) => r.id));
    const additions = page.runs.filter((r) => !existingIds.has(r.id));
    const runs = additions.length > 0 ? [...existingRuns, ...additions] : [...existingRuns];
    const hasMore = page.hasMore;
    const nextCursor = hasMore ? (page.nextCursor ?? runs[runs.length - 1]?.id ?? null) : null;
    const prevTotal = existingMeta?.totalCount ?? null;
    const totalCount = prevTotal !== null ? Math.max(prevTotal, runs.length) : null;

    return {
        runs,
        meta: {
            hasMore,
            nextCursor,
            totalCount,
        },
    };
}

/**
 * Inserts or updates a single run at the top (e.g. after manual trigger).
 */
export function prependScheduledTaskRun(
    existingRuns: readonly DecryptedScheduledTaskRun[],
    existingMeta: ScheduledTaskRunsPagination | undefined,
    run: DecryptedScheduledTaskRun,
): { runs: DecryptedScheduledTaskRun[]; meta: ScheduledTaskRunsPagination } {
    const existed = existingRuns.some((r) => r.id === run.id);
    const runs = [run, ...existingRuns.filter((r) => r.id !== run.id)];
    const prevMeta = existingMeta ?? EMPTY_SCHEDULED_TASK_RUNS_PAGINATION;
    const totalCount = prevMeta.totalCount !== null
        ? prevMeta.totalCount + (existed ? 0 : 1)
        : null;
    return {
        runs,
        meta: {
            hasMore: prevMeta.hasMore,
            nextCursor: prevMeta.hasMore ? (prevMeta.nextCursor ?? runs[runs.length - 1]?.id ?? null) : null,
            totalCount,
        },
    };
}

/**
 * Formats the run-history section count label:
 * - When more pages exist and the server provided a total: `"20 / 85"`
 * - When more pages exist without a known higher total (older servers): `"20+"`
 * - When all runs are loaded: `"85"`
 */
export function formatScheduledTaskRunsCount(
    loadedCount: number,
    meta: ScheduledTaskRunsPagination,
): string {
    if (meta.hasMore) {
        if (meta.totalCount !== null && meta.totalCount > loadedCount) {
            return `${loadedCount} / ${meta.totalCount}`;
        }
        return `${loadedCount}+`;
    }
    return String(loadedCount);
}
