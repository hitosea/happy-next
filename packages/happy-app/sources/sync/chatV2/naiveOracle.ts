/**
 * Completely Independent Naive Reference Oracle for Happy Next v2 (Rev 2.1 Section 5.1).
 *
 * STRICT RULE: This module MUST NOT import or reuse ANY production logic from
 * `projection.ts` or `referenceEngine.ts` (no `readableThrough` arithmetic, no production
 * deduplication, no coverage math). It computes ground truth solely by naive sequential
 * scanning over a flat logical event list.
 */

import type { CardState, MainItemType, ProcessPartKind, TurnStatus } from './contracts';

// ============================================================================
// Independent Logical Event Types
// ============================================================================

export type OracleEvent =
    | {
          kind: 'user_message';
          id: string;
          turnId?: string | null;
          contentCiphertext?: string;
      }
    | {
          kind: 'background_event';
          id: string;
          contentCiphertext?: string;
      }
    | {
          kind: 'turn_begin';
          turnId: string;
          capsuleId: string;
          contentCiphertext?: string;
      }
    | {
          kind: 'process_step';
          id: string;
          turnId: string;
          partId: string;
          partKind: ProcessPartKind;
          contentCiphertext?: string;
      }
    | {
          kind: 'process_update';
          turnId: string;
          partId: string;
          partKind?: ProcessPartKind;
          contentCiphertext?: string;
      }
    | {
          kind: 'assistant_early';
          mainId: string;
          turnId: string;
          partId: string;
          contentCiphertext?: string;
      }
    | {
          kind: 'card_upsert';
          id: string;
          cardId: string;
          turnId: string | null;
          cardState: CardState;
          mutationKind?: 'state_transition' | 'content_update';
          blocksTurnForInput?: boolean;
          contentCiphertext?: string;
      }
    | {
          kind: 'card_respond';
          cardId: string;
          expectedDecisionVersion?: number;
          nextState: 'resolved' | 'rejected';
          responseCiphertext?: string;
          answerMainId?: string;
          answerCiphertext?: string;
      }
    | {
          kind: 'turn_finalize';
          turnId: string;
          terminalStatus: Extract<TurnStatus, 'completed' | 'aborted' | 'failed' | 'interrupted'>;
          finalParts: Array<{ mainId: string; partId: string; contentCiphertext?: string }>;
          unresolvedCardTerminalState?: 'cancelled' | 'expired' | 'failed';
      }
    | {
          kind: 'turn_terminate';
          turnId: string;
          terminalStatus: Extract<TurnStatus, 'aborted' | 'failed' | 'interrupted'>;
          unresolvedCardTerminalState?: 'cancelled' | 'expired' | 'failed';
      }
    | {
          kind: 'main_redact';
          id: string;
          redactedCiphertext?: string;
      };

// ============================================================================
// Independent Naive State Structures
// ============================================================================

export interface OracleMainRow {
    id: string;
    mainSeq: number;
    itemType: MainItemType;
    turnId: string | null;
    partId: string | null;
    cardId: string | null;
    cardState: CardState | null;
    blocksTurnForInput: boolean;
    decisionVersion: number | null;
    rowRevision: number;
    contentCiphertext: string | null;
    redacted: boolean;
}

export interface OracleProcessRow {
    id: string;
    turnId: string;
    partId: string;
    processSeq: number;
    afterMainSeq: number;
    partKind: ProcessPartKind;
    rowRevision: number;
    contentCiphertext: string | null;
    promotedToMainId: string | null;
    /** Independent logical arrival order (does not copy production's comparator). */
    creationOrder: number;
}

export type OracleTimelineEntry =
    | {
          kind: 'main';
          id: string;
          mainSeq: number;
          itemType: MainItemType;
          turnId: string | null;
          partId: string | null;
          cardState: CardState | null;
          contentCiphertext: string | null;
          redacted: boolean;
      }
    | {
          kind: 'process';
          id: string;
          turnId: string;
          partId: string;
          partKind: ProcessPartKind;
          processSeq: number;
          afterMainSeq: number;
          contentCiphertext: string | null;
      };

export interface OracleNormalizedBusinessState {
    totalReadable: number;
    latestMainSeq: number;
    turnStatuses: Record<string, TurnStatus>;
    cardStates: Record<string, { state: CardState; decisionVersion: number }>;
    mainRows: Array<{
        id: string;
        mainSeq: number;
        itemType: MainItemType;
        cardState: CardState | null;
        redacted: boolean;
        contentCiphertext: string | null;
    }>;
    expandedTimeline: OracleTimelineEntry[];
}

export interface NaiveOracleResult {
    readonly mainRows: readonly OracleMainRow[];
    readonly processRows: readonly OracleProcessRow[];
    readonly turnStatuses: ReadonlyMap<string, TurnStatus>;
    /** Ground-truth collapsed main ID sequence (strictly ascending mainSeq). */
    getCollapsedMainIds(): string[];
    /** Ground-truth expanded timeline entries for a given set of expanded turnIds. */
    getExpandedTimeline(expandedTurnIds: ReadonlySet<string>): OracleTimelineEntry[];
    /**
     * Naive O(N) unread readable count strictly below `bottomVisibleMainSeq`.
     * Deliberately enumerates every main row — NEVER uses `readableThrough` or subtraction!
     */
    countUnreadBelowMainSeq(bottomVisibleMainSeq: number): number;
    /**
     * Naive O(N) unread readable count at a viewport ending at `bottomVisibleIndex`
     * within the expanded timeline for `expandedTurnIds`.
     */
    countUnreadAtExpandedIndex(
        expandedTurnIds: ReadonlySet<string>,
        bottomVisibleIndex: number,
    ): number;
    /** Ground-truth final card states keyed by cardId. */
    getFinalCardStates(): Map<string, CardState>;
    /** Counts how many times each logical `(turnId, partId)` appears in expanded projection. */
    countVisibleLogicalParts(expandedTurnIds: ReadonlySet<string>): Map<string, number>;
    /** Full normalized business state (content, card states, decision versions, counts, turn statuses). */
    getNormalizedBusinessState(expandedTurnIds: ReadonlySet<string>): OracleNormalizedBusinessState;
}

function naiveIsReadable(itemType: MainItemType): boolean {
    if (itemType === 'user') return true;
    if (itemType === 'assistant') return true;
    if (itemType === 'card') return true;
    return false;
}

function naiveIsTerminalCard(state: CardState | null): boolean {
    return (
        state === 'resolved' ||
        state === 'rejected' ||
        state === 'cancelled' ||
        state === 'expired' ||
        state === 'failed'
    );
}

/**
 * Evaluates a flat logical event stream via naive linear traversal to establish
 * an independent ground-truth Oracle.
 */
export function evaluateNaiveOracle(events: readonly OracleEvent[]): NaiveOracleResult {
    const mainRows: OracleMainRow[] = [];
    const processRows: OracleProcessRow[] = [];
    const turnStatuses = new Map<string, TurnStatus>();
    const turnLatestMainSeq = new Map<string, number>();
    const turnLastProcessSeq = new Map<string, number>();

    let nextMainSeq = 0;
    let procCreationCounter = 0;

    for (const ev of events) {
        switch (ev.kind) {
            case 'user_message': {
                nextMainSeq += 1;
                mainRows.push({
                    id: ev.id,
                    mainSeq: nextMainSeq,
                    itemType: 'user',
                    turnId: ev.turnId ?? null,
                    partId: null,
                    cardId: null,
                    cardState: null,
                    blocksTurnForInput: false,
                    decisionVersion: null,
                    rowRevision: 1,
                    contentCiphertext: ev.contentCiphertext ?? null,
                    redacted: false,
                });
                if (ev.turnId) {
                    turnLatestMainSeq.set(ev.turnId, nextMainSeq);
                }
                break;
            }

            case 'background_event': {
                nextMainSeq += 1;
                mainRows.push({
                    id: ev.id,
                    mainSeq: nextMainSeq,
                    itemType: 'event',
                    turnId: null,
                    partId: null,
                    cardId: null,
                    cardState: null,
                    blocksTurnForInput: false,
                    decisionVersion: null,
                    rowRevision: 1,
                    contentCiphertext: ev.contentCiphertext ?? null,
                    redacted: false,
                });
                break;
            }

            case 'turn_begin': {
                nextMainSeq += 1;
                mainRows.push({
                    id: ev.capsuleId,
                    mainSeq: nextMainSeq,
                    itemType: 'turn_process',
                    turnId: ev.turnId,
                    partId: null,
                    cardId: null,
                    cardState: null,
                    blocksTurnForInput: false,
                    decisionVersion: null,
                    rowRevision: 1,
                    contentCiphertext: ev.contentCiphertext ?? null,
                    redacted: false,
                });
                turnStatuses.set(ev.turnId, 'created');
                turnLatestMainSeq.set(ev.turnId, nextMainSeq);
                turnLastProcessSeq.set(ev.turnId, 0);
                break;
            }

            case 'process_step': {
                if (turnStatuses.get(ev.turnId) === 'created') {
                    turnStatuses.set(ev.turnId, 'running');
                }
                const existing = processRows.find(
                    (p) => p.turnId === ev.turnId && p.partId === ev.partId,
                );
                if (!existing) {
                    const pSeq = (turnLastProcessSeq.get(ev.turnId) ?? 0) + 1;
                    turnLastProcessSeq.set(ev.turnId, pSeq);
                    const afterMainSeq = turnLatestMainSeq.get(ev.turnId) ?? 0;
                    procCreationCounter += 1;
                    processRows.push({
                        id: ev.id,
                        turnId: ev.turnId,
                        partId: ev.partId,
                        processSeq: pSeq,
                        afterMainSeq,
                        partKind: ev.partKind,
                        rowRevision: 1,
                        contentCiphertext: ev.contentCiphertext ?? null,
                        promotedToMainId: null,
                        creationOrder: procCreationCounter,
                    });
                } else {
                    existing.partKind = ev.partKind;
                    if (ev.contentCiphertext !== undefined) {
                        existing.contentCiphertext = ev.contentCiphertext;
                    }
                    existing.rowRevision += 1;
                }
                break;
            }

            case 'process_update': {
                // P1-7: Real content & partKind mutation tracking (no longer a no-op!).
                const existing = processRows.find(
                    (p) => p.turnId === ev.turnId && p.partId === ev.partId,
                );
                if (existing) {
                    if (ev.partKind !== undefined) {
                        existing.partKind = ev.partKind;
                    }
                    if (ev.contentCiphertext !== undefined) {
                        existing.contentCiphertext = ev.contentCiphertext;
                    }
                    existing.rowRevision += 1;
                }
                break;
            }

            case 'assistant_early': {
                if (turnStatuses.get(ev.turnId) === 'created') {
                    turnStatuses.set(ev.turnId, 'running');
                }
                const existing = mainRows.find(
                    (m) =>
                        m.itemType === 'assistant' &&
                        m.turnId === ev.turnId &&
                        m.partId === ev.partId,
                );
                if (existing) {
                    if (ev.contentCiphertext !== undefined) {
                        existing.contentCiphertext = ev.contentCiphertext;
                    }
                    existing.rowRevision += 1;
                } else {
                    nextMainSeq += 1;
                    mainRows.push({
                        id: ev.mainId,
                        mainSeq: nextMainSeq,
                        itemType: 'assistant',
                        turnId: ev.turnId,
                        partId: ev.partId,
                        cardId: null,
                        cardState: null,
                        blocksTurnForInput: false,
                        decisionVersion: null,
                        rowRevision: 1,
                        contentCiphertext: ev.contentCiphertext ?? null,
                        redacted: false,
                    });
                    turnLatestMainSeq.set(ev.turnId, nextMainSeq);
                }
                for (const proc of processRows) {
                    if (proc.turnId === ev.turnId && proc.partId === ev.partId) {
                        proc.promotedToMainId = ev.mainId;
                    }
                }
                break;
            }

            case 'card_upsert': {
                const existing = mainRows.find((m) => m.cardId === ev.cardId);
                if (existing) {
                    const stateChanged = existing.cardState !== ev.cardState;
                    // R8: Oracle independently enforces card decision & content_update invariants!
                    if (ev.mutationKind === 'content_update' && stateChanged) {
                        throw new Error(
                            `ORACLE_VIOLATION: content_update cannot change cardState (${existing.cardState} -> ${ev.cardState})`,
                        );
                    }
                    // T3: `blocksTurnForInput` is frozen at card creation; mutating it on an existing card is forbidden!
                    if (
                        ev.blocksTurnForInput !== undefined &&
                        ev.blocksTurnForInput !== existing.blocksTurnForInput
                    ) {
                        throw new Error(
                            `ORACLE_VIOLATION: cannot mutate blocksTurnForInput on existing card "${ev.cardId}" (${existing.blocksTurnForInput} -> ${ev.blocksTurnForInput})`,
                        );
                    }
                    if (
                        existing.cardState === 'pending' &&
                        (ev.cardState === 'resolved' || ev.cardState === 'rejected')
                    ) {
                        throw new Error(
                            `ORACLE_VIOLATION: pending approval card "${ev.cardId}" must be decided via card_respond CAS`,
                        );
                    }
                    if (naiveIsTerminalCard(existing.cardState) && stateChanged) {
                        throw new Error(
                            `ORACLE_VIOLATION: terminal card "${ev.cardId}" (${existing.cardState}) cannot transition to ${ev.cardState}`,
                        );
                    }
                    existing.cardState = ev.cardState;
                    if (ev.mutationKind !== 'content_update' && stateChanged) {
                        existing.decisionVersion = (existing.decisionVersion ?? 0) + 1;
                    }
                    if (ev.contentCiphertext !== undefined) {
                        existing.contentCiphertext = ev.contentCiphertext;
                    }
                    existing.rowRevision += 1;
                } else {
                    nextMainSeq += 1;
                    mainRows.push({
                        id: ev.id,
                        mainSeq: nextMainSeq,
                        itemType: 'card',
                        turnId: ev.turnId,
                        partId: null,
                        cardId: ev.cardId,
                        cardState: ev.cardState,
                        blocksTurnForInput: ev.blocksTurnForInput ?? false,
                        decisionVersion: 0,
                        rowRevision: 1,
                        contentCiphertext: ev.contentCiphertext ?? null,
                        redacted: false,
                    });
                    if (ev.turnId) {
                        turnLatestMainSeq.set(ev.turnId, nextMainSeq);
                    }
                }
                if (ev.turnId) {
                    if (turnStatuses.get(ev.turnId) === 'created') {
                        turnStatuses.set(ev.turnId, 'running');
                    }
                    if (ev.blocksTurnForInput && ev.cardState === 'pending') {
                        turnStatuses.set(ev.turnId, 'waiting_input');
                    } else if (turnStatuses.get(ev.turnId) === 'waiting_input') {
                        // S5: Resume running iff ZERO blocking pending cards remain for this turn!
                        const hasOtherBlockingPending = mainRows.some(
                            (r) =>
                                r.itemType === 'card' &&
                                r.turnId === ev.turnId &&
                                r.cardState === 'pending' &&
                                r.blocksTurnForInput === true,
                        );
                        if (!hasOtherBlockingPending) {
                            turnStatuses.set(ev.turnId, 'running');
                        }
                    }
                }
                break;
            }

            case 'card_respond': {
                const existing = mainRows.find((m) => m.cardId === ev.cardId);
                if (existing) {
                    // R8: Independent Oracle CAS & terminal card guards
                    if (naiveIsTerminalCard(existing.cardState)) {
                        throw new Error(
                            `ORACLE_VIOLATION: cannot respond to terminal card "${ev.cardId}" (${existing.cardState})`,
                        );
                    }
                    if (
                        ev.expectedDecisionVersion !== undefined &&
                        existing.decisionVersion !== ev.expectedDecisionVersion
                    ) {
                        throw new Error(
                            `ORACLE_VIOLATION: stale decisionVersion for "${ev.cardId}" (expected ${ev.expectedDecisionVersion}, got ${existing.decisionVersion})`,
                        );
                    }
                    existing.cardState = ev.nextState;
                    existing.decisionVersion = (existing.decisionVersion ?? 0) + 1;
                    existing.rowRevision += 1;
                    if (ev.responseCiphertext !== undefined) {
                        existing.contentCiphertext = ev.responseCiphertext;
                    }
                    if (ev.answerMainId) {
                        nextMainSeq += 1;
                        mainRows.push({
                            id: ev.answerMainId,
                            mainSeq: nextMainSeq,
                            itemType: 'user',
                            turnId: existing.turnId,
                            partId: null,
                            cardId: null,
                            cardState: null,
                            blocksTurnForInput: false,
                            decisionVersion: null,
                            rowRevision: 1,
                            contentCiphertext: ev.answerCiphertext ?? null,
                            redacted: false,
                        });
                        if (existing.turnId) {
                            turnLatestMainSeq.set(existing.turnId, nextMainSeq);
                        }
                    }
                    // R8 & S5: Recalculate remaining BLOCKING pending cards on owning turn!
                    if (existing.turnId && turnStatuses.get(existing.turnId) === 'waiting_input') {
                        const hasOtherBlockingPending = mainRows.some(
                            (r) =>
                                r.itemType === 'card' &&
                                r.turnId === existing.turnId &&
                                r.cardState === 'pending' &&
                                r.blocksTurnForInput === true,
                        );
                        if (!hasOtherBlockingPending) {
                            turnStatuses.set(existing.turnId, 'running');
                        }
                    }
                }
                break;
            }

            case 'turn_finalize': {
                for (const fp of ev.finalParts) {
                    const existingAssistant = mainRows.find(
                        (m) =>
                            m.itemType === 'assistant' &&
                            m.turnId === ev.turnId &&
                            m.partId === fp.partId,
                    );
                    let targetMainId = fp.mainId;
                    if (!existingAssistant) {
                        nextMainSeq += 1;
                        mainRows.push({
                            id: fp.mainId,
                            mainSeq: nextMainSeq,
                            itemType: 'assistant',
                            turnId: ev.turnId,
                            partId: fp.partId,
                            cardId: null,
                            cardState: null,
                            blocksTurnForInput: false,
                            decisionVersion: null,
                            rowRevision: 1,
                            contentCiphertext: fp.contentCiphertext ?? null,
                            redacted: false,
                        });
                        turnLatestMainSeq.set(ev.turnId, nextMainSeq);
                    } else {
                        targetMainId = existingAssistant.id;
                        if (fp.contentCiphertext !== undefined) {
                            existingAssistant.contentCiphertext = fp.contentCiphertext;
                            existingAssistant.rowRevision += 1;
                        }
                    }

                    for (const proc of processRows) {
                        if (proc.turnId === ev.turnId && proc.partId === fp.partId) {
                            proc.promotedToMainId = targetMainId;
                        }
                    }
                }

                // Reconcile any lingering non-terminal cards of this turn.
                const fallbackState = ev.unresolvedCardTerminalState ?? 'cancelled';
                for (const row of mainRows) {
                    if (
                        row.itemType === 'card' &&
                        row.turnId === ev.turnId &&
                        !naiveIsTerminalCard(row.cardState)
                    ) {
                        row.cardState = fallbackState;
                        row.decisionVersion = (row.decisionVersion ?? 0) + 1;
                        row.rowRevision += 1;
                    }
                }

                turnStatuses.set(ev.turnId, ev.terminalStatus);
                break;
            }

            case 'turn_terminate': {
                const fallbackState =
                    ev.unresolvedCardTerminalState ??
                    (ev.terminalStatus === 'interrupted' ? 'expired' : 'cancelled');
                for (const row of mainRows) {
                    if (
                        row.itemType === 'card' &&
                        row.turnId === ev.turnId &&
                        !naiveIsTerminalCard(row.cardState)
                    ) {
                        row.cardState = fallbackState;
                        row.decisionVersion = (row.decisionVersion ?? 0) + 1;
                        row.rowRevision += 1;
                    }
                }
                turnStatuses.set(ev.turnId, ev.terminalStatus);
                break;
            }

            case 'main_redact': {
                // P1-7: Real redaction state tracking (preserves mainSeq & readable slot, mutates content & revision!).
                const target = mainRows.find((m) => m.id === ev.id);
                if (target) {
                    target.redacted = true;
                    target.contentCiphertext = ev.redactedCiphertext ?? 'cipher([redacted])';
                    target.rowRevision += 1;
                }
                break;
            }
        }
    }

    function getCollapsedMainIds(): string[] {
        return mainRows.map((m) => m.id);
    }

    function getExpandedTimeline(expandedTurnIds: ReadonlySet<string>): OracleTimelineEntry[] {
        const result: OracleTimelineEntry[] = [];
        for (const main of mainRows) {
            result.push({
                kind: 'main',
                id: main.id,
                mainSeq: main.mainSeq,
                itemType: main.itemType,
                turnId: main.turnId,
                partId: main.partId,
                cardState: main.cardState,
                contentCiphertext: main.contentCiphertext,
                redacted: main.redacted,
            });

            // Independent naive scan in logical arrival order (`creationOrder`), NOT production's comparator.
            const matchingProcs: OracleProcessRow[] = [];
            for (const proc of processRows) {
                if (!expandedTurnIds.has(proc.turnId)) continue;
                if (proc.afterMainSeq !== main.mainSeq) continue;
                if (proc.promotedToMainId !== null) continue;
                const promotedByMain = mainRows.some(
                    (m) =>
                        m.itemType === 'assistant' &&
                        m.turnId === proc.turnId &&
                        m.partId === proc.partId,
                );
                if (promotedByMain) continue;
                matchingProcs.push(proc);
            }

            matchingProcs.sort((a, b) => a.creationOrder - b.creationOrder);

            for (const proc of matchingProcs) {
                result.push({
                    kind: 'process',
                    id: proc.id,
                    turnId: proc.turnId,
                    partId: proc.partId,
                    partKind: proc.partKind,
                    processSeq: proc.processSeq,
                    afterMainSeq: proc.afterMainSeq,
                    contentCiphertext: proc.contentCiphertext,
                });
            }
        }
        return result;
    }

    function countUnreadBelowMainSeq(bottomVisibleMainSeq: number): number {
        let count = 0;
        for (const main of mainRows) {
            if (main.mainSeq > bottomVisibleMainSeq && naiveIsReadable(main.itemType)) {
                count += 1;
            }
        }
        return count;
    }

    function countUnreadAtExpandedIndex(
        expandedTurnIds: ReadonlySet<string>,
        bottomVisibleIndex: number,
    ): number {
        const timeline = getExpandedTimeline(expandedTurnIds);
        if (timeline.length === 0 || bottomVisibleIndex < 0) {
            return countUnreadBelowMainSeq(0);
        }
        const clamped = Math.min(bottomVisibleIndex, timeline.length - 1);
        let lastMainSeq = 0;
        for (let i = 0; i <= clamped; i++) {
            const entry = timeline[i];
            if (entry.kind === 'main') {
                lastMainSeq = entry.mainSeq;
            }
        }
        return countUnreadBelowMainSeq(lastMainSeq);
    }

    function getFinalCardStates(): Map<string, CardState> {
        const states = new Map<string, CardState>();
        for (const main of mainRows) {
            if (main.itemType === 'card' && main.cardId && main.cardState) {
                states.set(main.cardId, main.cardState);
            }
        }
        return states;
    }

    function countVisibleLogicalParts(expandedTurnIds: ReadonlySet<string>): Map<string, number> {
        const counts = new Map<string, number>();
        const timeline = getExpandedTimeline(expandedTurnIds);
        for (const entry of timeline) {
            if (entry.kind === 'main' && entry.itemType === 'assistant' && entry.turnId && entry.partId) {
                const key = `${entry.turnId}::${entry.partId}`;
                counts.set(key, (counts.get(key) ?? 0) + 1);
            } else if (entry.kind === 'process') {
                const key = `${entry.turnId}::${entry.partId}`;
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
        }
        return counts;
    }

    function getNormalizedBusinessState(
        expandedTurnIds: ReadonlySet<string>,
    ): OracleNormalizedBusinessState {
        const totalReadable = countUnreadBelowMainSeq(0);
        const statuses: Record<string, TurnStatus> = {};
        for (const [k, v] of [...turnStatuses.entries()].sort()) {
            statuses[k] = v;
        }
        const cardStates: Record<string, { state: CardState; decisionVersion: number }> = {};
        for (const row of mainRows) {
            if (row.itemType === 'card' && row.cardId && row.cardState) {
                cardStates[row.cardId] = {
                    state: row.cardState,
                    decisionVersion: row.decisionVersion ?? 0,
                };
            }
        }
        return {
            totalReadable,
            latestMainSeq: nextMainSeq,
            turnStatuses: statuses,
            cardStates,
            mainRows: mainRows.map((m) => ({
                id: m.id,
                mainSeq: m.mainSeq,
                itemType: m.itemType,
                cardState: m.cardState,
                redacted: m.redacted,
                contentCiphertext: m.contentCiphertext,
            })),
            expandedTimeline: getExpandedTimeline(expandedTurnIds),
        };
    }

    return {
        mainRows,
        processRows,
        turnStatuses,
        getCollapsedMainIds,
        getExpandedTimeline,
        countUnreadBelowMainSeq,
        countUnreadAtExpandedIndex,
        getFinalCardStates,
        countVisibleLogicalParts,
        getNormalizedBusinessState,
    };
}
