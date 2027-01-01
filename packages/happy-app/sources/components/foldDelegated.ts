import type { FoldDelegatedTask, FoldDelegatedTaskKind } from 'happy-wire';
import type { Message } from '@/sync/typesMessage';
import { extractOrchestratorSubmitKind, extractOrchestratorSubmitRunId, extractOrchestratorSubmitTitle } from './tools/orchestratorRunId';
import { extractSubsessionToolIds, extractSubsessionToolTitle } from './tools/happyCliToolAdapter';

/** The delegated tasks a folded line hides that are still running. */
export type FoldDelegated = {
    /** What the newest of them was asked to do, or null when its call carried no title. */
    title: string | null;
    /** How many runs/subsessions are going. */
    count: number;
    /** Tool kind of the newest active delegated task, for matching its row icon. */
    kind?: FoldDelegatedTaskKind;
};

/**
 * Extracts all delegated runs and first-class subsessions spawned by `rows` (in the order given,
 * oldest first), preserving the newest non-null title and tool kind for each id.
 */
export function collectFoldDelegatedTasks(rows: readonly (Message | undefined)[]): FoldDelegatedTask[] {
    const byId = new Map<string, { title: string | null; kind?: FoldDelegatedTaskKind }>();
    for (const row of rows) {
        if (!row || row.kind !== 'tool-call') continue;
        const subIds = extractSubsessionToolIds(row.tool);
        if (subIds.length > 0) {
            const title = extractSubsessionToolTitle(row.tool);
            for (const id of subIds) {
                const prev = byId.get(id);
                byId.set(id, { title: title ?? prev?.title ?? null, kind: 'subsession' });
            }
            continue;
        }
        const runId = extractOrchestratorSubmitRunId(row.tool);
        if (runId !== null) {
            const title = extractOrchestratorSubmitTitle(row.tool);
            const prev = byId.get(runId);
            byId.set(runId, {
                title: title ?? prev?.title ?? null,
                kind: extractOrchestratorSubmitKind(row.tool) ?? prev?.kind,
            });
        }
    }
    return Array.from(byId.entries()).map(([id, entry]) => (
        entry.kind !== undefined
            ? { id, title: entry.title, kind: entry.kind }
            : { id, title: entry.title }
    ));
}

/**
 * Intersects a list of pre-extracted delegated tasks (from an encrypted fold summary) with
 * currently active run/subsession IDs.
 */
export function foldHidesRunningDelegatedSummary(
    tasks: readonly FoldDelegatedTask[] | undefined,
    activeRunIds: readonly string[],
): FoldDelegated | null {
    if (!tasks || tasks.length === 0 || activeRunIds.length === 0) return null;
    const activeSet = new Set(activeRunIds);
    let count = 0;
    let title: string | null = null;
    let kind: FoldDelegatedTaskKind | undefined;
    for (const task of tasks) {
        if (!activeSet.has(task.id)) continue;
        count += 1;
        if (task.title !== null) title = task.title;
        if (task.kind !== undefined) kind = task.kind;
    }
    if (count === 0) return null;
    return kind !== undefined ? { title, count, kind } : { title, count };
}

/**
 * Which delegated tasks or first-class subsessions a folded line stands for are still running,
 * or null when none is.
 */
export function foldHidesRunningDelegatedTask(params: {
    /** Ids of the rows the fold hides, oldest first. */
    hiddenIds: readonly string[];
    lineRow: Message | null;
    messageById: ReadonlyMap<string, Message>;
    /** Active run IDs and/or busy subsession IDs belonging to this session. */
    activeRunIds: readonly string[];
}): FoldDelegated | null {
    const { hiddenIds, lineRow, messageById, activeRunIds } = params;
    if (activeRunIds.length === 0) return null;
    const rows: Array<Message | undefined> = [lineRow ?? undefined];
    for (const id of hiddenIds) rows.push(messageById.get(id));
    return foldHidesRunningDelegatedSummary(collectFoldDelegatedTasks(rows), activeRunIds);
}

/**
 * What a folded line's far end says of those tasks: undefined when none is running, null when there is
 * nothing to put into words (the line shows a spinner), otherwise the title — with how many more are
 * going when it is not the only one.
 */
export function delegatedLabel(
    delegated: FoldDelegated | null,
    /** Words for "this one and the others"; handed in so this stays free of the text module. */
    several: (title: string, count: number) => string,
): string | null | undefined {
    if (delegated === null) return undefined;
    if (delegated.title === null) return null;
    return delegated.count > 1 ? several(delegated.title, delegated.count) : delegated.title;
}
