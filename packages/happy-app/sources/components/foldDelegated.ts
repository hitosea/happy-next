import type { Message } from '@/sync/typesMessage';
import { extractOrchestratorSubmitRunId, extractOrchestratorSubmitTitle } from './tools/orchestratorRunId';
import { extractSubsessionToolIds, extractSubsessionToolTitle } from './tools/happyCliToolAdapter';

/** The delegated tasks a folded line hides that are still running. */
export type FoldDelegated = {
    /** What the newest of them was asked to do, or null when its call carried no title. */
    title: string | null;
    /** How many runs/subsessions are going. */
    count: number;
};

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
    const activeSet = new Set(activeRunIds);
    const matchedIds = new Set<string>();
    let title: string | null = null;
    const visit = (row: Message | undefined) => {
        if (!row || row.kind !== 'tool-call') return;
        const subIds = extractSubsessionToolIds(row.tool).filter((id) => activeSet.has(id));
        if (subIds.length > 0) {
            for (const id of subIds) matchedIds.add(id);
            title = extractSubsessionToolTitle(row.tool) ?? title;
            return;
        }
        const runId = extractOrchestratorSubmitRunId(row.tool);
        if (runId === null || !activeSet.has(runId)) return;
        matchedIds.add(runId);
        // The newest wins, but a call with no title does not blank one a later call lacks.
        title = extractOrchestratorSubmitTitle(row.tool) ?? title;
    };
    visit(lineRow ?? undefined);
    for (const id of hiddenIds) visit(messageById.get(id));
    return matchedIds.size === 0 ? null : { title, count: matchedIds.size };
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
