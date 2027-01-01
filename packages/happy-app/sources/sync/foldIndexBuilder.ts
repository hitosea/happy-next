import {
    FOLD_INDEX_SCHEMA_VERSION,
    foldIndexEntryId,
    normalizeVisibleSeqs,
    type FoldSummaryPayload,
    type PutFoldIndexEntry,
} from 'happy-wire';
import type { Message } from './typesMessage';
import { analyzeTurns, collectTurns } from '@/components/messageTurnTiming';
import {
    foldMustKeepMessage,
    isPendingPermissionRow,
    shouldHideMessageInChatList,
} from '@/components/chatListVisibility';
import { foldedLineKeepsRow } from '@/components/turnFold';
import { collectFoldDelegatedTasks } from '@/components/foldDelegated';

export type FoldIndexCandidate = {
    id: string;
    fromSeq: number;
    toSeq: number;
    anchorSeq: number;
    visibleSeqs: number[];
    summary: FoldSummaryPayload;
};

/**
 * Derives settled turn fold index candidates from loaded messages using the exact same
 * `collectTurns` + `analyzeTurns` + `foldedLineKeepsRow` rules the UI renders with.
 *
 * Safety invariants:
 * - Never indexes an in-flight turn or a turn with a pending permission request.
 * - Never indexes a turn whose seq span falls outside the locally known full coverage range.
 * - Never indexes a truncated leading turn (no opening prompt and not reaching `remoteOldestSeq`).
 * - Always keeps both call `seq` and paired `resultSeq` for visible `tool-call` cards.
 */
export function buildSettledFoldIndexCandidates(params: {
    allMessages: readonly Message[];
    turnInFlight: boolean;
    fullCoverageMinSeq: number | null;
    fullCoverageMaxSeq: number | null;
    remoteOldestSeq: number | null;
    existingFoldIds?: ReadonlySet<string>;
}): FoldIndexCandidate[] {
    const {
        allMessages,
        turnInFlight,
        fullCoverageMinSeq,
        fullCoverageMaxSeq,
        remoteOldestSeq,
        existingFoldIds,
    } = params;

    if (allMessages.length === 0 || fullCoverageMinSeq === null || fullCoverageMaxSeq === null) {
        return [];
    }

    const visibleMessages = allMessages.filter((msg) => !shouldHideMessageInChatList(msg, false));
    if (visibleMessages.length === 0) return [];

    const analysis = analyzeTurns({
        visibleMessages,
        turnInFlight,
        turnEnds: new Map(),
        includeFold: true,
    });
    const turns = collectTurns(visibleMessages, true);
    const candidates: FoldIndexCandidate[] = [];

    for (let i = 0; i < turns.length; i++) {
        const turn = turns[i];
        const isNewest = i === turns.length - 1;
        if (isNewest && turnInFlight) continue;
        if (turn.headerId === null || turn.rows.length === 0) continue;

        const headerStatus = analysis.headerById.get(turn.headerId);
        const process = analysis.foldById.get(turn.headerId);
        if (!headerStatus || headerStatus.state !== 'done' || !process || process.steps <= 0) {
            continue;
        }

        // Never seal a turn that still has an unanswered permission request.
        if (turn.rows.some((row) => isPendingPermissionRow(row))) {
            continue;
        }

        const headerRow = turn.rows.find((row) => row.id === turn.headerId);
        if (!headerRow) continue;

        // Collect physical seq bounds from the turn's visible rows and paired tool results.
        let fromSeq = Number.POSITIVE_INFINITY;
        let toSeq = Number.NEGATIVE_INFINITY;
        let anchorCreatedAt = Number.POSITIVE_INFINITY;
        for (const row of turn.rows) {
            if (typeof row.seq === 'number' && Number.isInteger(row.seq)) {
                fromSeq = Math.min(fromSeq, row.seq);
                toSeq = Math.max(toSeq, row.seq);
            }
            if (row.kind === 'tool-call' && typeof row.resultSeq === 'number' && Number.isInteger(row.resultSeq)) {
                fromSeq = Math.min(fromSeq, row.resultSeq);
                toSeq = Math.max(toSeq, row.resultSeq);
            }
            if (typeof row.createdAt === 'number' && Number.isFinite(row.createdAt)) {
                anchorCreatedAt = Math.min(anchorCreatedAt, row.createdAt);
            }
        }
        if (!Number.isFinite(fromSeq) || !Number.isFinite(toSeq) || fromSeq > toSeq) {
            continue;
        }

        // Extend `fromSeq` backward only to cover hidden thinking rows that sit strictly after
        // this turn's prompt (and after the previous turn's last row) before `fromSeq`, so
        // leading thinking blocks are skipped too without swallowing rows from adjacent turns.
        const promptSeq = typeof turn.prompt?.seq === 'number' ? turn.prompt.seq : null;
        const prevTurn = i > 0 ? turns[i - 1] : null;
        const prevTurnMaxSeq = prevTurn
            ? Math.max(
                -1,
                ...prevTurn.rows.flatMap((row) => [
                    typeof row.seq === 'number' ? row.seq : -1,
                    row.kind === 'tool-call' && typeof row.resultSeq === 'number' ? row.resultSeq : -1,
                ]),
            )
            : -1;
        const lowerExclusive = Math.max(promptSeq ?? -1, prevTurnMaxSeq);
        for (const msg of allMessages) {
            if (msg.kind !== 'agent-text' || !msg.isThinking) continue;
            if (typeof msg.seq !== 'number' || !Number.isInteger(msg.seq)) continue;
            if (msg.seq > lowerExclusive && msg.seq < fromSeq) {
                fromSeq = msg.seq;
                if (typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt)) {
                    anchorCreatedAt = Math.min(anchorCreatedAt, msg.createdAt);
                }
            }
        }

        // Must be completely inside full contiguous coverage to guarantee no missing rows.
        if (fromSeq < fullCoverageMinSeq || toSeq > fullCoverageMaxSeq) {
            continue;
        }

        // A leading turn without an opening prompt may be truncated at the top unless it reaches the session start.
        if (turn.prompt === null && (remoteOldestSeq === null || fromSeq > remoteOldestSeq)) {
            continue;
        }

        const id = foldIndexEntryId(fromSeq, toSeq);
        if (existingFoldIds?.has(id)) {
            continue;
        }

        const hiddenSet = new Set(process.hiddenIds);
        const headerKeepsRow = foldedLineKeepsRow({
            folded: true,
            answer: process.answerId === headerRow.id || process.headerConcludes,
            mustKeep: foldMustKeepMessage(headerRow),
        });

        const rawVisibleSeqs: number[] = [];
        const hiddenRowsForDelegated: Message[] = [];
        for (const row of turn.rows) {
            const isHidden = hiddenSet.has(row.id) || (row.id === headerRow.id && !headerKeepsRow);
            if (isHidden) {
                hiddenRowsForDelegated.push(row);
                continue;
            }
            if (typeof row.seq === 'number' && Number.isInteger(row.seq)) {
                rawVisibleSeqs.push(row.seq);
            }
            if (row.kind === 'tool-call' && typeof row.resultSeq === 'number' && Number.isInteger(row.resultSeq)) {
                rawVisibleSeqs.push(row.resultSeq);
            }
        }

        const visibleSeqs = normalizeVisibleSeqs(fromSeq, toSeq, rawVisibleSeqs);
        if (visibleSeqs.length >= toSeq - fromSeq + 1) {
            continue;
        }

        const delegatedTasks = collectFoldDelegatedTasks(hiddenRowsForDelegated);
        const summary: FoldSummaryPayload = {
            v: FOLD_INDEX_SCHEMA_VERSION,
            steps: process.steps,
            startedAt: Math.max(0, Math.round(headerStatus.startedAt)),
            completedAt: Math.max(0, Math.round(headerStatus.completedAt)),
            anchorCreatedAt: Math.max(0, Math.round(Number.isFinite(anchorCreatedAt) ? anchorCreatedAt : headerStatus.startedAt)),
            hasAnswer: process.answerId !== null || process.headerConcludes,
            hasVisibleRows: visibleSeqs.length > 0,
            ...(delegatedTasks.length > 0 ? { delegatedTasks } : {}),
        };

        candidates.push({
            id,
            fromSeq,
            toSeq,
            anchorSeq: fromSeq,
            visibleSeqs,
            summary,
        });
    }

    return candidates;
}

export async function encryptFoldIndexCandidates(
    candidates: readonly FoldIndexCandidate[],
    encryptRaw: (data: FoldSummaryPayload) => Promise<string>,
): Promise<PutFoldIndexEntry[]> {
    const entries: PutFoldIndexEntry[] = [];
    for (const candidate of candidates) {
        const summaryCiphertext = await encryptRaw(candidate.summary);
        entries.push({
            fromSeq: candidate.fromSeq,
            toSeq: candidate.toSeq,
            anchorSeq: candidate.anchorSeq,
            visibleSeqs: candidate.visibleSeqs,
            schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
            summaryCiphertext,
        });
    }
    return entries;
}
