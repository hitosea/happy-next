/**
 * Happy Next v2 Pure Deterministic Projection, Coverage Map, Reading Position & Expansion Reducers.
 *
 * Pure TypeScript functions with zero I/O, zero React/RN dependencies.
 */

import {
    AnchorTransaction,
    BottomVisibleBoundary,
    ChangeSeq,
    CoverageRange,
    EphemeralStreamDelta,
    ExpansionState,
    LatestTurnSummary,
    MainSeq,
    MainSeqWatermark,
    ProcessPlacement,
    ReadingMode,
    ReadingPosition,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    compareDecimalSeq,
    isTerminalTurnStatus,
} from './contracts';

// ============================================================================
// 1. Coverage Map Pure Utilities (INV-09)
// ============================================================================

function minDecimalSeq(a: ChangeSeq, b: ChangeSeq): ChangeSeq {
    return compareDecimalSeq(a, b) <= 0 ? a : b;
}

/**
 * Merges a newly fetched contiguous CoverageRange into the sorted, disjoint CoverageRange[].
 *
 * Strictly enforces:
 * - Only overlapping or strictly adjacent ranges (`next.from <= prev.to + 1`) are merged.
 * - Gaps (`next.from > prev.to + 1`) are NEVER bridged (INV-09).
 * - Freshness (`snapshotChangeSeq`) is never falsely promoted when merging an older island
 *   with a newer page (conservative min on merge; exact replacement when same range is refreshed).
 */
export function mergeCoverageRanges(
    existing: readonly CoverageRange[],
    incoming: CoverageRange,
): CoverageRange[] {
    if (incoming.coveredFromSeq === 0 && incoming.coveredToSeq === 0) {
        return [...existing];
    }
    const normalized = existing
        .filter((r) => r.coveredToSeq >= r.coveredFromSeq && r.coveredToSeq > 0)
        .map((r) => ({ ...r }));

    // If incoming completely encloses or matches a single range with a newer snapshot, preserve conservative min
    // for overlapping older portions while advancing ranges strictly contained inside incoming.
    const all: CoverageRange[] = [...normalized, { ...incoming }].sort((a, b) => {
        if (a.coveredFromSeq !== b.coveredFromSeq) return a.coveredFromSeq - b.coveredFromSeq;
        return a.coveredToSeq - b.coveredToSeq;
    });

    const merged: CoverageRange[] = [];
    for (const current of all) {
        const last = merged[merged.length - 1];
        if (!last) {
            merged.push({ ...current });
            continue;
        }
        if (current.coveredFromSeq <= last.coveredToSeq + 1) {
            // Overlapping or adjacent: merge without bridging any gap.
            const exactCoverByCurrent =
                current.coveredFromSeq <= last.coveredFromSeq &&
                current.coveredToSeq >= last.coveredToSeq;
            const exactCoverByLast =
                last.coveredFromSeq <= current.coveredFromSeq &&
                last.coveredToSeq >= current.coveredToSeq;

            let snapshotChangeSeq: ChangeSeq;
            if (exactCoverByCurrent && !exactCoverByLast) {
                snapshotChangeSeq = current.snapshotChangeSeq;
            } else if (exactCoverByLast && !exactCoverByCurrent) {
                snapshotChangeSeq = last.snapshotChangeSeq;
            } else if (exactCoverByCurrent && exactCoverByLast) {
                snapshotChangeSeq =
                    compareDecimalSeq(current.snapshotChangeSeq, last.snapshotChangeSeq) >= 0
                        ? current.snapshotChangeSeq
                        : last.snapshotChangeSeq;
            } else {
                // Partial overlap or adjacent merge: do not falsely promote the older side's freshness.
                snapshotChangeSeq = minDecimalSeq(last.snapshotChangeSeq, current.snapshotChangeSeq);
            }

            last.coveredFromSeq = Math.min(last.coveredFromSeq, current.coveredFromSeq);
            last.coveredToSeq = Math.max(last.coveredToSeq, current.coveredToSeq);
            last.snapshotChangeSeq = snapshotChangeSeq;
        } else {
            merged.push({ ...current });
        }
    }
    return merged;
}

/** Finds the single contiguous CoverageRange covering `seq`, or null if `seq` lies inside a gap. */
export function findCoveringRange(
    ranges: readonly CoverageRange[],
    seq: MainSeq,
): CoverageRange | null {
    for (const range of ranges) {
        if (seq >= range.coveredFromSeq && seq <= range.coveredToSeq) {
            return range;
        }
    }
    return null;
}

/** Returns true iff `[fromSeq, toSeq]` cannot be covered by a single contiguous CoverageRange. */
export function hasCoverageGapBetween(
    ranges: readonly CoverageRange[],
    fromSeq: MainSeq,
    toSeq: MainSeq,
): boolean {
    if (toSeq < fromSeq) return false;
    const range = findCoveringRange(ranges, fromSeq);
    if (!range) return true;
    return toSeq > range.coveredToSeq;
}

/**
 * Selects a strictly contiguous L2 main window around `anchorSeq` bounded by BOTH:
 * 1. The single `CoverageRange` containing `anchorSeq` (NEVER crosses an L1 gap — INV-09), and
 * 2. The L2 row budget (`maxRows`).
 */
export function selectContiguousL2MainWindow(params: {
    allMainRows: readonly SessionMainMessageV2[];
    coverageRanges: readonly CoverageRange[];
    anchorSeq: MainSeq;
    maxRows: number;
}): {
    rows: SessionMainMessageV2[];
    coverageRange: CoverageRange | null;
    fromSeq: MainSeqWatermark;
    toSeq: MainSeqWatermark;
    hasMoreOlderInCache: boolean;
    hasMoreNewerInCache: boolean;
} {
    const { allMainRows, coverageRanges, anchorSeq, maxRows } = params;
    const covering = findCoveringRange(coverageRanges, anchorSeq);
    if (!covering) {
        return {
            rows: [],
            coverageRange: null,
            fromSeq: 0,
            toSeq: 0,
            hasMoreOlderInCache: false,
            hasMoreNewerInCache: false,
        };
    }

    const inRange = allMainRows
        .filter(
            (r) =>
                r.mainSeq >= covering.coveredFromSeq && r.mainSeq <= covering.coveredToSeq,
        )
        .sort((a, b) => a.mainSeq - b.mainSeq);

    if (inRange.length === 0) {
        return {
            rows: [],
            coverageRange: covering,
            fromSeq: 0,
            toSeq: 0,
            hasMoreOlderInCache: false,
            hasMoreNewerInCache: false,
        };
    }

    const budget = Math.max(1, maxRows);
    if (inRange.length <= budget) {
        return {
            rows: inRange,
            coverageRange: covering,
            fromSeq: inRange[0].mainSeq,
            toSeq: inRange[inRange.length - 1].mainSeq,
            hasMoreOlderInCache: false,
            hasMoreNewerInCache: false,
        };
    }

    // Center window around anchorSeq (nearest index if anchorSeq itself is missing).
    let anchorIdx = inRange.findIndex((r) => r.mainSeq >= anchorSeq);
    if (anchorIdx === -1) anchorIdx = inRange.length - 1;

    const halfBefore = Math.floor((budget - 1) / 2);
    let start = Math.max(0, anchorIdx - halfBefore);
    let end = start + budget;
    if (end > inRange.length) {
        end = inRange.length;
        start = Math.max(0, end - budget);
    }

    const slice = inRange.slice(start, end);
    return {
        rows: slice,
        coverageRange: covering,
        fromSeq: slice[0].mainSeq,
        toSeq: slice[slice.length - 1].mainSeq,
        hasMoreOlderInCache: start > 0,
        hasMoreNewerInCache: end < inRange.length,
    };
}

// ============================================================================
// 2. Timeline Projection (INV-01, INV-02, P0-A, P0-F, finalizing_pending_sync)
// ============================================================================

export interface TurnProcessWindowData {
    rows: readonly SessionProcessMessageV2[];
    placements?: readonly ProcessPlacement[];
}

export type ProjectedTimelineItem =
    | {
          kind: 'main';
          key: string;
          mainSeq: MainSeq;
          row: SessionMainMessageV2;
      }
    | {
          kind: 'process';
          key: string;
          turnId: string;
          afterMainSeq: MainSeqWatermark;
          processSeq: number;
          row: SessionProcessMessageV2;
          /** True when FinalizationManifest or promotedToMainId arrived before the authoritative main assistant row. */
          pendingFinalizationReplacement?: boolean;
      }
    | {
          kind: 'process_boundary_placeholder';
          key: string;
          turnId: string;
          missingBeforeMainSeq: MainSeq;
          afterMainSeq: MainSeqWatermark;
          fromProcessSeq: number;
          toProcessSeq: number;
          count: number;
          /** Cumulative readable count through `afterMainSeq` from ProcessPlacement so `v` never drops to 0. */
          readableThroughAtBoundary: number;
      };

export interface ProjectTimelineInput {
    sessionId: string;
    /** L2 contiguous main window rows (need not be pre-sorted; sorted strictly by mainSeq). */
    mainRows: readonly SessionMainMessageV2[];
    /** Set of turnIds currently expanded in the view. */
    expandedTurnIds: ReadonlySet<string>;
    /** Cached process rows & placements per turnId. */
    processByTurn: ReadonlyMap<string, TurnProcessWindowData>;
    /** Whether newer main rows exist beyond the bottom of this L2 window. */
    hasMoreNewerMain?: boolean;
    /** Whether older main rows exist above the top of this L2 window. */
    hasMoreOlderMain?: boolean;
    /** Optional wider L1 lookup for promoted main rows outside the current L2 window. */
    knownMainIdsInL1?: ReadonlySet<string>;
    /** Optional coverage range verification: if provided, rows outside this range are rejected/filtered. */
    l2CoverageRange?: CoverageRange | null;
}

export interface ProjectTimelineResult {
    items: ProjectedTimelineItem[];
    /**
     * Turn IDs currently in localized `finalizing_pending_sync` barrier:
     * their `FinalizationManifest` arrived before a promoted main `assistant` row
     * expected within the current visible frontier (never demands loading distant historical turns).
     */
    pendingSyncTurnIds: string[];
    /** Boundary placeholders emitted because an expanded turn's process rows anchor before L2 windowFromSeq. */
    missingBoundaryPlaceholders: Array<
        Extract<ProjectedTimelineItem, { kind: 'process_boundary_placeholder' }>
    >;
}

function logicalPartKey(sessionId: string, turnId: string, partId: string): string {
    return `${sessionId}::${turnId}::${partId}`;
}

/**
 * Pure deterministic timeline projection satisfying:
 * - INV-01: Filtering out process/placeholder rows leaves the EXACT ascending `mainSeq` sequence.
 * - INV-02: Any logical final part `(sessionId, turnId, partId)` appears at most once regardless of
 *   dual-stream arrival order (main assistant before manifest OR manifest before main assistant).
 * - P0-F: Process rows whose `afterMainSeq` falls before the local L2 main window emit explicit
 *   boundary placeholders instead of guessing insertion across a missing main gap.
 * - Localized `finalizing_pending_sync`: Only checks visibility-frontier promoted parts.
 */
export function projectTimeline(input: ProjectTimelineInput): ProjectTimelineResult {
    const {
        sessionId,
        mainRows,
        expandedTurnIds,
        processByTurn,
        hasMoreNewerMain = false,
        hasMoreOlderMain = false,
        knownMainIdsInL1,
        l2CoverageRange,
    } = input;

    // 1. Filter to L2 coverage range (if specified) and sort strictly by mainSeq (INV-01).
    const filteredMain = l2CoverageRange
        ? mainRows.filter(
              (r) =>
                  r.mainSeq >= l2CoverageRange.coveredFromSeq &&
                  r.mainSeq <= l2CoverageRange.coveredToSeq,
          )
        : mainRows;

    const sortedMain = [...filteredMain].sort((a, b) => a.mainSeq - b.mainSeq);

    if (sortedMain.length === 0) {
        return {
            items: [],
            pendingSyncTurnIds: [],
            missingBoundaryPlaceholders: [],
        };
    }

    const windowFromSeq = sortedMain[0].mainSeq;
    const windowToSeq = sortedMain[sortedMain.length - 1].mainSeq;

    // 2. Build bidirectional arrival deduplication & localized convergence sets (INV-02 / P0-2 / R5).
    const mainIdsInWindow = new Set<string>();
    const mainLogicalPartKeys = new Set<string>();
    const manifestPromotedMainIdByPartKey = new Map<string, string>();
    const promotedMainSeqByPartKey = new Map<string, MainSeq>();
    const pendingSyncTurnIdSet = new Set<string>();
    const capsuleSeqByTurnId = new Map<string, MainSeq>();

    for (const row of sortedMain) {
        mainIdsInWindow.add(row.id);
        if (row.itemType === 'assistant' && row.turnId && row.partId) {
            mainLogicalPartKeys.add(logicalPartKey(row.sessionId, row.turnId, row.partId));
        }
        if (row.itemType === 'turn_process' && row.turnId) {
            capsuleSeqByTurnId.set(row.turnId, row.mainSeq);
            if (row.turnControl?.promotedPartLocations) {
                for (const loc of row.turnControl.promotedPartLocations) {
                    promotedMainSeqByPartKey.set(
                        logicalPartKey(sessionId, row.turnId, loc.partId),
                        loc.mainSeq,
                    );
                }
            }
        }
    }

    const hasLaterTurnInWindow = (turnId: string): boolean => {
        const capSeq = capsuleSeqByTurnId.get(turnId);
        if (capSeq === undefined) return false;
        return sortedMain.some(
            (r) => r.itemType === 'turn_process' && r.turnId !== turnId && r.mainSeq > capSeq,
        );
    };

    const isMaterializedOutsideWindowInL1 = (mainId: string): boolean =>
        Boolean((hasMoreNewerMain || hasMoreOlderMain) && knownMainIdsInL1?.has(mainId));

    /**
     * R5: Proves whether a promoted main assistant row was already committed strictly outside
     * the current contiguous L2 window `[windowFromSeq..windowToSeq]` without loading its ciphertext.
     */
    const isProvenOutsideL2Window = (
        mainId: string,
        promotedMainSeq: MainSeq | null,
    ): boolean => {
        if (isMaterializedOutsideWindowInL1(mainId)) {
            return true;
        }
        if (promotedMainSeq !== null) {
            if (promotedMainSeq > windowToSeq && hasMoreNewerMain) {
                return true;
            }
            if (promotedMainSeq < windowFromSeq && hasMoreOlderMain) {
                return true;
            }
        }
        return false;
    };

    // Check FinalizationManifests present in the visible main window.
    for (const row of sortedMain) {
        if (row.itemType === 'turn_process' && row.turnId && row.turnControl?.finalizationManifest) {
            const manifest = row.turnControl.finalizationManifest;
            const laterTurnExists = hasLaterTurnInWindow(row.turnId);
            for (const part of manifest.promotedParts) {
                const key = logicalPartKey(sessionId, row.turnId, part.partId);
                manifestPromotedMainIdByPartKey.set(key, part.mainId);

                const presentInWindow =
                    mainIdsInWindow.has(part.mainId) || mainLogicalPartKeys.has(key);
                const promotedMainSeq = promotedMainSeqByPartKey.get(key) ?? null;
                const provenOutside = isProvenOutsideL2Window(part.mainId, promotedMainSeq);

                if (presentInWindow || provenOutside) {
                    continue;
                }

                // Localized `finalizing_pending_sync` barrier:
                // Flag when the promoted main row is neither present in window nor proven outside L2,
                // AND either:
                // (a) we are at the frontier (`!hasMoreNewerMain`), OR
                // (b) promotedMainSeq falls inside [windowFromSeq..windowToSeq] (missing inside contiguous window!), OR
                // (c) a subsequent turn already appears in this window.
                const shouldBeInsideWindow =
                    promotedMainSeq !== null &&
                    promotedMainSeq >= windowFromSeq &&
                    promotedMainSeq <= windowToSeq;
                if (!hasMoreNewerMain || shouldBeInsideWindow || laterTurnExists) {
                    pendingSyncTurnIdSet.add(row.turnId);
                }
            }
        }
    }

    // 3. Bucket process rows of expanded turns by `afterMainSeq` (or boundary placeholder).
    const processByAfterMainSeq = new Map<
        MainSeq,
        Array<{ proc: SessionProcessMessageV2; pendingFinalizationReplacement: boolean }>
    >();
    const missingBoundaryPlaceholders: Array<
        Extract<ProjectedTimelineItem, { kind: 'process_boundary_placeholder' }>
    > = [];
    const seenLogicalParts = new Set<string>();

    // Reserve all materialized main assistant logical parts first so main ALWAYS wins over process (INV-02).
    for (const key of mainLogicalPartKeys) {
        seenLogicalParts.add(key);
    }

    // Pre-collect sorted expanded turnIds for deterministic ordering.
    const sortedExpandedTurnIds = [...expandedTurnIds].sort();

    for (const turnId of sortedExpandedTurnIds) {
        const data = processByTurn.get(turnId);
        if (!data || data.rows.length === 0) continue;

        const placementBoundaryReadable = new Map<MainSeqWatermark, number>();
        if (data.placements) {
            for (const pl of data.placements) {
                placementBoundaryReadable.set(pl.afterMainSeq, pl.readableThroughAtBoundary);
            }
        }

        const sortedProc = [...data.rows].sort((a, b) => {
            if (a.afterMainSeq !== b.afterMainSeq) return a.afterMainSeq - b.afterMainSeq;
            return a.processSeq - b.processSeq;
        });

        // Track out-of-window-above segments grouped by afterMainSeq (P0-F).
        const beforeWindowBuckets = new Map<MainSeqWatermark, SessionProcessMessageV2[]>();
        const laterTurnExists = hasLaterTurnInWindow(turnId);

        for (const proc of sortedProc) {
            const pKey = logicalPartKey(proc.sessionId, proc.turnId, proc.partId);

            // Already materialized on main in window or already emitted -> never duplicate (INV-02).
            if (seenLogicalParts.has(pKey)) {
                continue;
            }

            const targetPromotedMainId =
                proc.promotedToMainId ?? manifestPromotedMainIdByPartKey.get(pKey) ?? null;
            const targetPromotedMainSeq =
                proc.promotedToMainSeq ?? promotedMainSeqByPartKey.get(pKey) ?? null;

            let pendingFinalizationReplacement = false;
            if (targetPromotedMainId !== null) {
                const materializedInWindow = mainIdsInWindow.has(targetPromotedMainId);
                const provenOutside = isProvenOutsideL2Window(
                    targetPromotedMainId,
                    targetPromotedMainSeq,
                );
                if (materializedInWindow || provenOutside) {
                    // Authoritative main row is materialized in window OR proven committed strictly outside L2 (R5):
                    // hide the process copy and do NOT raise pendingSync.
                    continue;
                }
                // Authoritative main row has NOT arrived yet (Manifest or promotedToMainId arrived early,
                // or target mainSeq should sit inside this window yet is missing!).
                // Per Rev 2.1 P0-2 / R5: retain candidate process text (still <= 1 visible entity!) and
                // raise localized pending sync barrier until the main assistant row arrives and replaces it.
                pendingFinalizationReplacement = true;
                const shouldBeInsideWindow =
                    targetPromotedMainSeq !== null &&
                    targetPromotedMainSeq >= windowFromSeq &&
                    targetPromotedMainSeq <= windowToSeq;
                if (
                    !hasMoreNewerMain ||
                    shouldBeInsideWindow ||
                    laterTurnExists ||
                    proc.promotedToMainId !== null
                ) {
                    pendingSyncTurnIdSet.add(turnId);
                }
            }

            // Boundary check against current contiguous L2 main window (P0-F).
            if (proc.afterMainSeq < windowFromSeq) {
                const bucket = beforeWindowBuckets.get(proc.afterMainSeq) ?? [];
                bucket.push(proc);
                beforeWindowBuckets.set(proc.afterMainSeq, bucket);
                continue;
            }

            if (proc.afterMainSeq > windowToSeq) {
                // Anchored strictly after the bottom of L2 window; do not project into current slice.
                continue;
            }

            // Find exact anchor mainSeq in the L2 window (or greatest mainSeq <= afterMainSeq within window).
            let anchorMainSeq: MainSeq | null = null;
            for (let i = sortedMain.length - 1; i >= 0; i--) {
                if (sortedMain[i].mainSeq <= proc.afterMainSeq) {
                    anchorMainSeq = sortedMain[i].mainSeq;
                    break;
                }
            }
            if (anchorMainSeq === null) {
                const bucket = beforeWindowBuckets.get(proc.afterMainSeq) ?? [];
                bucket.push(proc);
                beforeWindowBuckets.set(proc.afterMainSeq, bucket);
                continue;
            }

            seenLogicalParts.add(pKey);
            const list = processByAfterMainSeq.get(anchorMainSeq) ?? [];
            list.push({ proc, pendingFinalizationReplacement });
            processByAfterMainSeq.set(anchorMainSeq, list);
        }

        // Emit explicit boundary placeholders for any process segments whose preceding main boundary
        // fell above the L2 window (P0-F: never guess placement across a missing main boundary).
        const sortedBeforeKeys = [...beforeWindowBuckets.keys()].sort((a, b) => a - b);
        for (const afterSeq of sortedBeforeKeys) {
            const rows = beforeWindowBuckets.get(afterSeq)!;
            const firstMain = sortedMain[0];
            const fallbackReadable = firstMain
                ? Math.max(0, firstMain.readableThrough - (firstMain.isReadable ? 1 : 0))
                : 0;
            const readableThroughAtBoundary =
                placementBoundaryReadable.get(afterSeq) ?? fallbackReadable;
            missingBoundaryPlaceholders.push({
                kind: 'process_boundary_placeholder',
                key: `placeholder:${turnId}:after:${afterSeq}:before:${windowFromSeq}`,
                turnId,
                missingBeforeMainSeq: windowFromSeq,
                afterMainSeq: afterSeq,
                fromProcessSeq: rows[0].processSeq,
                toProcessSeq: rows[rows.length - 1].processSeq,
                count: rows.length,
                readableThroughAtBoundary,
            });
        }
    }

    // 4. Assemble final flat timeline strictly preserving ascending `mainSeq` (INV-01).
    const items: ProjectedTimelineItem[] = [];

    for (const placeholder of missingBoundaryPlaceholders) {
        items.push(placeholder);
    }

    const emittedMainLogicalParts = new Set<string>();
    for (const mainRow of sortedMain) {
        // Defensive INV-02 guard even on mainRows if caller passed duplicate logical parts.
        if (mainRow.itemType === 'assistant' && mainRow.turnId && mainRow.partId) {
            const key = logicalPartKey(mainRow.sessionId, mainRow.turnId, mainRow.partId);
            if (emittedMainLogicalParts.has(key)) {
                continue;
            }
            emittedMainLogicalParts.add(key);
        }

        items.push({
            kind: 'main',
            key: `main:${mainRow.id}`,
            mainSeq: mainRow.mainSeq,
            row: mainRow,
        });

        const anchoredProcs = processByAfterMainSeq.get(mainRow.mainSeq);
        if (anchoredProcs && anchoredProcs.length > 0) {
            anchoredProcs.sort((a, b) => {
                if (a.proc.turnId !== b.proc.turnId) {
                    return a.proc.turnId.localeCompare(b.proc.turnId);
                }
                return a.proc.processSeq - b.proc.processSeq;
            });
            for (const { proc, pendingFinalizationReplacement } of anchoredProcs) {
                items.push({
                    kind: 'process',
                    key: `process:${proc.turnId}:${proc.id}`,
                    turnId: proc.turnId,
                    afterMainSeq: proc.afterMainSeq,
                    processSeq: proc.processSeq,
                    row: proc,
                    ...(pendingFinalizationReplacement ? { pendingFinalizationReplacement: true } : {}),
                });
            }
        }
    }

    return {
        items,
        pendingSyncTurnIds: [...pendingSyncTurnIdSet].sort(),
        missingBoundaryPlaceholders,
    };
}

// ============================================================================
// 3. Unread Below Counter `v` (INV-03 & INV-04)
// ============================================================================

/**
 * O(1) unread readable messages strictly below the bottom visible boundary (INV-04).
 * `v = max(0, totalReadable - bottomVisibleBoundary.readableThrough)`.
 */
export function computeUnreadBelowCount(
    totalReadable: number,
    bottomVisibleReadableThrough: number,
): number {
    return Math.max(0, totalReadable - bottomVisibleReadableThrough);
}

/**
 * Resolves `bottomVisibleReadableThrough` for a viewport ending at `bottomVisibleIndex`
 * in a projected timeline. Walking downward through the timeline yields a monotonically
 * non-decreasing `readableThrough`, guaranteeing `v` is monotonically non-increasing (INV-03).
 *
 * When `items[0..bottomVisibleIndex]` contains only `process_boundary_placeholder` rows (no main
 * row yet at or above `bottomVisibleIndex`), returns `readableThroughAtBoundary` instead of 0 (P1-2).
 */
export function resolveBottomVisibleReadableThrough(
    items: readonly ProjectedTimelineItem[],
    bottomVisibleIndex: number,
    fallbackBoundaryReadableThrough = 0,
): number {
    if (items.length === 0 || bottomVisibleIndex < 0) return fallbackBoundaryReadableThrough;
    const clamped = Math.min(bottomVisibleIndex, items.length - 1);
    for (let i = clamped; i >= 0; i--) {
        const item = items[i];
        if (item.kind === 'main') {
            return item.row.readableThrough;
        }
        if (item.kind === 'process_boundary_placeholder') {
            return item.readableThroughAtBoundary;
        }
    }
    return fallbackBoundaryReadableThrough;
}

/** Resolves full `BottomVisibleBoundary` at a given projected timeline index (P1-2). */
export function resolveBottomVisibleBoundary(
    items: readonly ProjectedTimelineItem[],
    bottomVisibleIndex: number,
    fallbackBoundaryReadableThrough = 0,
): BottomVisibleBoundary {
    if (items.length === 0 || bottomVisibleIndex < 0) {
        return { mainId: null, mainSeq: 0, readableThrough: fallbackBoundaryReadableThrough };
    }
    const clamped = Math.min(bottomVisibleIndex, items.length - 1);
    for (let i = clamped; i >= 0; i--) {
        const item = items[i];
        if (item.kind === 'main') {
            return {
                mainId: item.row.id,
                mainSeq: item.row.mainSeq,
                readableThrough: item.row.readableThrough,
            };
        }
        if (item.kind === 'process_boundary_placeholder') {
            return {
                mainId: null,
                mainSeq: item.afterMainSeq,
                readableThrough: item.readableThroughAtBoundary,
            };
        }
    }
    return { mainId: null, mainSeq: 0, readableThrough: fallbackBoundaryReadableThrough };
}

// ============================================================================
// 4. Reading Position & `RestoringFrozen` State Machine (INV-11, Section 3.2)
// ============================================================================

export interface ReadingViewState {
    mode: ReadingMode;
    followLatest: boolean;
    /** Top restore anchor (strictly separated from `bottomVisibleBoundary`, P1-2). */
    anchorMainId: string | null;
    anchorMainSeq: MainSeqWatermark;
    offsetFromVisibleTop: number;
    /** Effective viewport bottom boundary used exclusively for `v` unread-below counting (P1-2). */
    bottomVisibleBoundary: BottomVisibleBoundary;
    pendingRestorePosition: ReadingPosition | null;
    windowEpoch: number;
    activeAnchorTransaction: AnchorTransaction | null;
    unreadBelowCount: number;
    latestKnownMainSeq: MainSeqWatermark;
    totalReadable: number;
}

export interface OpenSessionReadingInput {
    savedPosition: ReadingPosition | null;
    wasClearedCache: boolean;
    localCoverage: readonly CoverageRange[];
    localMainRows: readonly SessionMainMessageV2[];
    isOnline: boolean;
    latestKnownMainSeq: MainSeqWatermark;
    totalReadable: number;
    /** Optional: if savedPosition was inside a collapsed process row, provide its owning turn's capsule. */
    collapsedTurnCapsuleByTurnId?: ReadonlyMap<string, SessionMainMessageV2>;
    savedAnchorTurnIdIfCollapsedProcess?: string | null;
    windowEpoch?: number;
}

/**
 * Deterministic zero-network-wait initial state on opening a session (Rev 2.1 Section 3.2 matrix).
 */
export function resolveReadingPositionOnOpen(input: OpenSessionReadingInput): ReadingViewState {
    const {
        savedPosition,
        wasClearedCache,
        localCoverage,
        localMainRows,
        isOnline,
        latestKnownMainSeq,
        totalReadable,
        collapsedTurnCapsuleByTurnId,
        savedAnchorTurnIdIfCollapsedProcess,
        windowEpoch = 1,
    } = input;

    // Row 1: First visit or explicit Clear Cache -> load latest 1 page, Following.
    if (!savedPosition || wasClearedCache) {
        const latestRow =
            localMainRows.length > 0
                ? [...localMainRows].sort((a, b) => a.mainSeq - b.mainSeq)[localMainRows.length - 1]
                : null;
        return {
            mode: 'Following',
            followLatest: true,
            anchorMainId: latestRow?.id ?? null,
            anchorMainSeq: latestRow?.mainSeq ?? latestKnownMainSeq,
            offsetFromVisibleTop: 0,
            bottomVisibleBoundary: {
                mainId: latestRow?.id ?? null,
                mainSeq: latestRow?.mainSeq ?? latestKnownMainSeq,
                readableThrough: latestRow?.readableThrough ?? totalReadable,
            },
            pendingRestorePosition: null,
            windowEpoch,
            activeAnchorTransaction: null,
            unreadBelowCount: 0,
            latestKnownMainSeq,
            totalReadable,
        };
    }

    // Row 5: Saved anchor was inside a collapsed process row -> degrade to turn_process capsule or adjacent main row.
    let effectiveAnchorId = savedPosition.anchorMainId;
    let effectiveAnchorSeq = savedPosition.anchorMainSeq;
    if (savedAnchorTurnIdIfCollapsedProcess && collapsedTurnCapsuleByTurnId) {
        const capsule = collapsedTurnCapsuleByTurnId.get(savedAnchorTurnIdIfCollapsedProcess);
        if (capsule) {
            effectiveAnchorId = capsule.id;
            effectiveAnchorSeq = capsule.mainSeq;
        }
    }

    const anchorCoveredLocally = findCoveringRange(localCoverage, effectiveAnchorSeq) !== null;
    const anchorRow = localMainRows.find(
        (r) => r.id === effectiveAnchorId || r.mainSeq === effectiveAnchorSeq,
    );

    // Row 4: Anchor missing locally (cache eviction, not explicit clear cache).
    if (!anchorCoveredLocally || !anchorRow) {
        const sorted = [...localMainRows].sort((a, b) => a.mainSeq - b.mainSeq);
        const fallbackRow = sorted[sorted.length - 1] ?? null;
        if (isOnline) {
            // Online: will fetch `around_seq`, hold RestoringFrozen until remote responds.
            return {
                mode: 'RestoringFrozen',
                followLatest: false,
                anchorMainId: effectiveAnchorId,
                anchorMainSeq: effectiveAnchorSeq,
                offsetFromVisibleTop: savedPosition.offsetFromVisibleTop,
                bottomVisibleBoundary: {
                    mainId: null,
                    mainSeq: 0,
                    readableThrough: 0,
                },
                pendingRestorePosition: savedPosition,
                windowEpoch,
                activeAnchorTransaction: {
                    token: `restore:${windowEpoch}:${effectiveAnchorSeq}`,
                    reason: 'restore',
                    itemId: effectiveAnchorId,
                    targetViewportY: savedPosition.offsetFromVisibleTop,
                    windowEpoch,
                },
                unreadBelowCount: 0,
                latestKnownMainSeq,
                totalReadable,
            };
        }
        // Offline: render available local cache while preserving restore intent for when back online.
        return {
            mode: 'ReadingHistory',
            followLatest: false,
            anchorMainId: fallbackRow?.id ?? null,
            anchorMainSeq: fallbackRow?.mainSeq ?? 0,
            offsetFromVisibleTop: 0,
            bottomVisibleBoundary: {
                mainId: fallbackRow?.id ?? null,
                mainSeq: fallbackRow?.mainSeq ?? 0,
                readableThrough: fallbackRow?.readableThrough ?? 0,
            },
            pendingRestorePosition: savedPosition,
            windowEpoch,
            activeAnchorTransaction: null,
            unreadBelowCount: fallbackRow
                ? computeUnreadBelowCount(totalReadable, fallbackRow.readableThrough)
                : 0,
            latestKnownMainSeq,
            totalReadable,
        };
    }

    // Row 2: Saved position had `wasAtBottom = true` -> load 1 page around anchorMainSeq, enter `RestoringFrozen`.
    if (savedPosition.wasAtBottom) {
        return {
            mode: 'RestoringFrozen',
            followLatest: false,
            anchorMainId: anchorRow.id,
            anchorMainSeq: anchorRow.mainSeq,
            offsetFromVisibleTop: savedPosition.offsetFromVisibleTop,
            bottomVisibleBoundary: {
                mainId: anchorRow.id,
                mainSeq: anchorRow.mainSeq,
                readableThrough: anchorRow.readableThrough,
            },
            pendingRestorePosition: savedPosition,
            windowEpoch,
            activeAnchorTransaction: {
                token: `restore:${windowEpoch}:${anchorRow.mainSeq}`,
                reason: 'restore',
                itemId: anchorRow.id,
                targetViewportY: savedPosition.offsetFromVisibleTop,
                windowEpoch,
            },
            unreadBelowCount: computeUnreadBelowCount(totalReadable, anchorRow.readableThrough),
            latestKnownMainSeq,
            totalReadable,
        };
    }

    // Row 3: Saved position had `wasAtBottom = false` -> pin anchor immediately in `ReadingHistory`.
    return {
        mode: 'ReadingHistory',
        followLatest: false,
        anchorMainId: anchorRow.id,
        anchorMainSeq: anchorRow.mainSeq,
        offsetFromVisibleTop: savedPosition.offsetFromVisibleTop,
        bottomVisibleBoundary: {
            mainId: anchorRow.id,
            mainSeq: anchorRow.mainSeq,
            readableThrough: anchorRow.readableThrough,
        },
        pendingRestorePosition: null,
        windowEpoch,
        activeAnchorTransaction: {
            token: `restore:${windowEpoch}:${anchorRow.mainSeq}`,
            reason: 'restore',
            itemId: anchorRow.id,
            targetViewportY: savedPosition.offsetFromVisibleTop,
            windowEpoch,
        },
        unreadBelowCount: computeUnreadBelowCount(totalReadable, anchorRow.readableThrough),
        latestKnownMainSeq,
        totalReadable,
    };
}

/**
 * Reconciles `RestoringFrozen` once remote watermark is confirmed (Rev 2.1 Section 3.2).
 */
export function reconcileRestoringFrozen(
    state: ReadingViewState,
    remote: {
        remoteLatestMainSeq: MainSeqWatermark;
        remoteTotalReadable: number;
        anchorReadableThrough: number;
        bottomVisibleBoundary?: BottomVisibleBoundary;
        anchorFoundOnServer?: boolean;
        latestMainRow?: SessionMainMessageV2 | null;
    },
): ReadingViewState {
    const effectiveBottom = remote.bottomVisibleBoundary ?? {
        mainId: state.anchorMainId,
        mainSeq: state.anchorMainSeq,
        readableThrough: remote.anchorReadableThrough,
    };

    if (state.mode !== 'RestoringFrozen') {
        return applyBackgroundSyncToReadingState(state, {
            remoteLatestMainSeq: remote.remoteLatestMainSeq,
            remoteTotalReadable: remote.remoteTotalReadable,
            bottomVisibleReadableThrough: effectiveBottom.readableThrough,
            bottomVisibleBoundary: effectiveBottom,
            latestMainRow: remote.latestMainRow,
        });
    }

    // If anchor confirmed missing on server -> degrade to bottom (Following).
    if (remote.anchorFoundOnServer === false) {
        return {
            ...state,
            mode: 'Following',
            followLatest: true,
            anchorMainId: remote.latestMainRow?.id ?? null,
            anchorMainSeq: remote.latestMainRow?.mainSeq ?? remote.remoteLatestMainSeq,
            offsetFromVisibleTop: 0,
            bottomVisibleBoundary: {
                mainId: remote.latestMainRow?.id ?? null,
                mainSeq: remote.latestMainRow?.mainSeq ?? remote.remoteLatestMainSeq,
                readableThrough: remote.remoteTotalReadable,
            },
            pendingRestorePosition: null,
            activeAnchorTransaction: null,
            unreadBelowCount: 0,
            latestKnownMainSeq: remote.remoteLatestMainSeq,
            totalReadable: remote.remoteTotalReadable,
        };
    }

    const savedLatest = state.pendingRestorePosition?.latestSeqAtSave ?? state.anchorMainSeq;
    const hasNewRemoteMessages = remote.remoteLatestMainSeq > savedLatest;

    if (!hasNewRemoteMessages && state.pendingRestorePosition?.wasAtBottom) {
        // Remote confirmed NO new messages since leave -> transition to Following.
        return {
            ...state,
            mode: 'Following',
            followLatest: true,
            bottomVisibleBoundary: {
                mainId: remote.latestMainRow?.id ?? state.anchorMainId,
                mainSeq: remote.latestMainRow?.mainSeq ?? remote.remoteLatestMainSeq,
                readableThrough: remote.remoteTotalReadable,
            },
            pendingRestorePosition: null,
            activeAnchorTransaction: null,
            unreadBelowCount: 0,
            latestKnownMainSeq: remote.remoteLatestMainSeq,
            totalReadable: remote.remoteTotalReadable,
        };
    }

    // Remote HAS new messages (or anchor wasn't at bottom) -> keep original anchor pinned in ReadingHistory.
    return {
        ...state,
        mode: 'ReadingHistory',
        followLatest: false,
        bottomVisibleBoundary: effectiveBottom,
        pendingRestorePosition: null,
        unreadBelowCount: computeUnreadBelowCount(
            remote.remoteTotalReadable,
            effectiveBottom.readableThrough,
        ),
        latestKnownMainSeq: remote.remoteLatestMainSeq,
        totalReadable: remote.remoteTotalReadable,
    };
}

/**
 * Applies background sync updates to the reading state (INV-11):
 * - When `mode !== 'Following'` (no active user follow intent), NEVER moves `anchorMainId`,
 *   `anchorMainSeq`, or `offsetFromVisibleTop`. Only updates `totalReadable`, `latestKnownMainSeq`,
 *   and `unreadBelowCount` computed strictly from `bottomVisibleBoundary` (P1-2).
 */
export function applyBackgroundSyncToReadingState(
    state: ReadingViewState,
    update: {
        remoteLatestMainSeq: MainSeqWatermark;
        remoteTotalReadable: number;
        bottomVisibleReadableThrough?: number;
        bottomVisibleBoundary?: BottomVisibleBoundary;
        latestMainRow?: SessionMainMessageV2 | null;
    },
): ReadingViewState {
    if (state.mode === 'Following' && state.followLatest) {
        return {
            ...state,
            anchorMainId: update.latestMainRow?.id ?? state.anchorMainId,
            anchorMainSeq: update.latestMainRow?.mainSeq ?? update.remoteLatestMainSeq,
            bottomVisibleBoundary: {
                mainId: update.latestMainRow?.id ?? state.anchorMainId,
                mainSeq: update.latestMainRow?.mainSeq ?? update.remoteLatestMainSeq,
                readableThrough: update.remoteTotalReadable,
            },
            unreadBelowCount: 0,
            latestKnownMainSeq: update.remoteLatestMainSeq,
            totalReadable: update.remoteTotalReadable,
        };
    }

    const nextBottom = update.bottomVisibleBoundary ?? {
        ...state.bottomVisibleBoundary,
        readableThrough:
            update.bottomVisibleReadableThrough ?? state.bottomVisibleBoundary.readableThrough,
    };

    // INV-11: Never move current reading anchor during background catch-up!
    return {
        ...state,
        bottomVisibleBoundary: nextBottom,
        unreadBelowCount: computeUnreadBelowCount(
            update.remoteTotalReadable,
            nextBottom.readableThrough,
        ),
        latestKnownMainSeq: update.remoteLatestMainSeq,
        totalReadable: update.remoteTotalReadable,
    };
}

/** Updates effective viewport bottom boundary independently of the top restore anchor (P1-2). */
export function updateBottomVisibleBoundary(
    state: ReadingViewState,
    boundary: BottomVisibleBoundary,
): ReadingViewState {
    return {
        ...state,
        bottomVisibleBoundary: { ...boundary },
        unreadBelowCount:
            state.mode === 'Following' && state.followLatest
                ? 0
                : computeUnreadBelowCount(state.totalReadable, boundary.readableThrough),
    };
}

/**
 * Handles user scrolling to bottom or tapping the `v` button (Rev 2.1 Section 3.2 row 6).
 * Enters `Following` ONLY when `hasMoreNewer === false && coversLatestMainSeq && isAtBottom`.
 */
export function transitionOnUserJumpOrBottomReach(
    state: ReadingViewState,
    params: {
        hasMoreNewer: boolean;
        coversLatestMainSeq: boolean;
        isAtBottom: boolean;
        latestMainRow?: SessionMainMessageV2 | null;
        isJumpToLatestAction?: boolean;
    },
): ReadingViewState {
    if (params.isJumpToLatestAction) {
        const nextEpoch = state.windowEpoch + 1;
        return {
            ...state,
            mode: 'Following',
            followLatest: true,
            anchorMainId: params.latestMainRow?.id ?? state.anchorMainId,
            anchorMainSeq: params.latestMainRow?.mainSeq ?? state.latestKnownMainSeq,
            offsetFromVisibleTop: 0,
            pendingRestorePosition: null,
            windowEpoch: nextEpoch,
            activeAnchorTransaction: params.latestMainRow
                ? {
                      token: `jump:${nextEpoch}:${params.latestMainRow.mainSeq}`,
                      reason: 'jump',
                      itemId: params.latestMainRow.id,
                      targetViewportY: 0,
                      windowEpoch: nextEpoch,
                  }
                : null,
            unreadBelowCount: 0,
        };
    }

    if (!params.hasMoreNewer && params.coversLatestMainSeq && params.isAtBottom) {
        return {
            ...state,
            mode: 'Following',
            followLatest: true,
            anchorMainId: params.latestMainRow?.id ?? state.anchorMainId,
            anchorMainSeq: params.latestMainRow?.mainSeq ?? state.latestKnownMainSeq,
            pendingRestorePosition: null,
            unreadBelowCount: 0,
        };
    }

    return state;
}

// ============================================================================
// 5. Three-Set + Retained-Set Auto-Expand Lifecycle Reducer (Section 3.3)
// ============================================================================

export function createInitialExpansionState(visitEpoch = 1): ExpansionState {
    return {
        visitEpoch,
        manualExpandedTurnIds: [],
        autoExpandedTurnId: null,
        retainedAutoExpandedTurnIds: [],
        suppressedAutoExpandTurnIds: [],
    };
}

export function getEffectiveExpandedTurnIds(state: ExpansionState): ReadonlySet<string> {
    const result = new Set<string>(state.manualExpandedTurnIds);
    if (state.autoExpandedTurnId) {
        result.add(state.autoExpandedTurnId);
    }
    for (const id of state.retainedAutoExpandedTurnIds) {
        result.add(id);
    }
    return result;
}

export type ExpansionAction =
    | {
          type: 'latest_turn_observed';
          latestTurn: LatestTurnSummary | null;
      }
    | {
          type: 'manual_toggle';
          turnId: string;
          expanded: boolean;
      }
    | {
          type: 'user_sent_message';
      }
    | {
          type: 'session_lifecycle';
          event: 'navigate_away' | 'file_preview' | 'approval_modal' | 'app_background';
      };

function addUnique(list: readonly string[], id: string): string[] {
    return list.includes(id) ? [...list] : [...list, id];
}

function removeItem(list: readonly string[], id: string): string[] {
    return list.filter((x) => x !== id);
}

/**
 * Pure reducer implementing Rev 2.1 Section 3.3 expansion lifecycle:
 * - Only `latestTurn` with `status ∈ {'running', 'waiting_input', 'finalizing'}` triggers auto-expand.
 * - Finished auto-expanded turns move to `retainedAutoExpandedTurnIds` (kept expanded, not clobbered by a new background turn).
 * - Sending next user message clears `autoExpandedTurnId` and `retainedAutoExpandedTurnIds` AND adds them
 *   to `suppressedAutoExpandTurnIds`, without touching `manualExpandedTurnIds`.
 * - Leaving session clears expansion ONLY on `navigate_away`, ignoring sub-states (`file_preview`, `approval_modal`, `app_background`).
 */
export function reduceExpansionState(
    state: ExpansionState,
    action: ExpansionAction,
): ExpansionState {
    switch (action.type) {
        case 'latest_turn_observed': {
            const { latestTurn } = action;
            if (!latestTurn) return state;

            const isAutoExpandCandidate =
                latestTurn.status === 'running' ||
                latestTurn.status === 'waiting_input' ||
                latestTurn.status === 'finalizing';

            if (isTerminalTurnStatus(latestTurn.status)) {
                if (state.autoExpandedTurnId === latestTurn.turnId) {
                    return {
                        ...state,
                        autoExpandedTurnId: null,
                        retainedAutoExpandedTurnIds: addUnique(
                            state.retainedAutoExpandedTurnIds,
                            latestTurn.turnId,
                        ),
                    };
                }
                return state;
            }

            if (!isAutoExpandCandidate) {
                return state;
            }

            if (state.suppressedAutoExpandTurnIds.includes(latestTurn.turnId)) {
                return state;
            }

            if (state.autoExpandedTurnId === latestTurn.turnId) {
                return state;
            }

            // If another turn was auto-expanded previously (e.g. finished in background before we saw terminal),
            // retain it in `retainedAutoExpandedTurnIds` so the new background turn does NOT implicitly collapse it.
            let nextRetained = state.retainedAutoExpandedTurnIds;
            if (state.autoExpandedTurnId && state.autoExpandedTurnId !== latestTurn.turnId) {
                nextRetained = addUnique(nextRetained, state.autoExpandedTurnId);
            }

            return {
                ...state,
                autoExpandedTurnId: latestTurn.turnId,
                retainedAutoExpandedTurnIds: nextRetained,
            };
        }

        case 'manual_toggle': {
            const { turnId, expanded } = action;
            if (expanded) {
                return {
                    ...state,
                    manualExpandedTurnIds: addUnique(state.manualExpandedTurnIds, turnId),
                    suppressedAutoExpandTurnIds: removeItem(
                        state.suppressedAutoExpandTurnIds,
                        turnId,
                    ),
                };
            }
            return {
                ...state,
                manualExpandedTurnIds: removeItem(state.manualExpandedTurnIds, turnId),
                autoExpandedTurnId:
                    state.autoExpandedTurnId === turnId ? null : state.autoExpandedTurnId,
                retainedAutoExpandedTurnIds: removeItem(
                    state.retainedAutoExpandedTurnIds,
                    turnId,
                ),
                suppressedAutoExpandTurnIds: addUnique(state.suppressedAutoExpandTurnIds, turnId),
            };
        }

        case 'user_sent_message': {
            let nextSuppressed = [...state.suppressedAutoExpandTurnIds];
            if (state.autoExpandedTurnId) {
                nextSuppressed = addUnique(nextSuppressed, state.autoExpandedTurnId);
            }
            for (const retainedId of state.retainedAutoExpandedTurnIds) {
                nextSuppressed = addUnique(nextSuppressed, retainedId);
            }
            return {
                ...state,
                autoExpandedTurnId: null,
                retainedAutoExpandedTurnIds: [],
                suppressedAutoExpandTurnIds: nextSuppressed,
                // Never touches `manualExpandedTurnIds`!
            };
        }

        case 'session_lifecycle': {
            if (action.event !== 'navigate_away') {
                return state;
            }
            return createInitialExpansionState(state.visitEpoch + 1);
        }
    }
}

// ============================================================================
// 6. Ephemeral Streaming Triplet Pure State Machine (P1-5 & R9)
// ============================================================================

export interface EphemeralStreamSlotState {
    streamEpoch: number;
    /** Tombstone watermark: any frame with `streamEpoch <= closedThroughStreamEpoch` is rejected (R9). */
    closedThroughStreamEpoch: number;
    /** True once the owning turn reached a terminal status; forbids ANY epoch from reviving streaming (R9). */
    turnTerminated: boolean;
    lastAppliedDeltaSeq: number;
    snapshotThroughDeltaSeq: number;
    status: 'streaming' | 'awaiting_checkpoint' | 'cleared';
    /**
     * Mock-level assembled payload string.
     * NOTE (R9): Phase 0A pure TS reference model concatenates mock `deltaCiphertext` placeholders directly;
     * production Phase 5 decrypts & AEAD-authenticates every frame before assembling plaintext.
     */
    assembledPayload: string;
    /** Buffered out-of-order deltas awaiting either missing preceding deltas or a checkpoint snapshot. */
    bufferedDeltas: Record<number, string>;
}

export function createInitialEphemeralStreamState(
    streamEpoch = 1,
    closedThroughStreamEpoch = 0,
): EphemeralStreamSlotState {
    return {
        streamEpoch,
        closedThroughStreamEpoch,
        turnTerminated: false,
        lastAppliedDeltaSeq: 0,
        snapshotThroughDeltaSeq: 0,
        status: 'streaming',
        assembledPayload: '',
        bufferedDeltas: {},
    };
}

/**
 * Pure deterministic reducer for the independent ephemeral streaming triplet
 * `(streamEpoch, deltaSeq, snapshotThroughDeltaSeq)` (Rev 2.1 §2.1, P1-5 & R9):
 * - Rejects ALL late frames once `turnTerminated === true` (R9).
 * - Rejects same or older `streamEpoch <= closedThroughStreamEpoch` after clear/close (R9).
 * - Drops stale/lower `streamEpoch` frames after takeover.
 * - Strictly higher `streamEpoch` (when turn is not terminated) cleanly resets the slot.
 * - Detects `deltaSeq` gaps -> buffers out-of-order deltas & transitions to `awaiting_checkpoint`.
 * - Checkpoint snapshot atomically replaces `assembledPayload` up to `snapshotThroughDeltaSeq`
 *   and drains any contiguous buffered deltas after `snapshotThroughDeltaSeq`.
 */
export function reduceEphemeralStreamState(
    current: EphemeralStreamSlotState | undefined,
    frame: EphemeralStreamDelta,
): EphemeralStreamSlotState {
    const { streamEpoch, deltaSeq, snapshotThroughDeltaSeq } = frame.triplet;

    let state: EphemeralStreamSlotState;
    if (!current) {
        state = createInitialEphemeralStreamState(streamEpoch, 0);
    } else if (current.turnTerminated) {
        // R9: Terminal turn tombstone — late frames of ANY epoch cannot revive streaming.
        return current;
    } else if (streamEpoch <= current.closedThroughStreamEpoch) {
        // R9: Closed/cleared streamEpoch tombstone — late same-epoch or older frames cannot revive streaming.
        return current;
    } else if (current.status === 'cleared') {
        // Strictly higher streamEpoch (> closedThroughStreamEpoch) on an active turn opens a fresh stream.
        state = createInitialEphemeralStreamState(streamEpoch, current.closedThroughStreamEpoch);
    } else if (streamEpoch < current.streamEpoch) {
        // Ignore stale epoch frame after higher epoch takeover.
        return current;
    } else if (streamEpoch > current.streamEpoch) {
        // New stream epoch cleanly supersedes previous epoch.
        state = createInitialEphemeralStreamState(streamEpoch, current.closedThroughStreamEpoch);
    } else {
        state = {
            ...current,
            bufferedDeltas: { ...current.bufferedDeltas },
        };
    }

    // 1. Apply checkpoint snapshot if provided and covers at least up to current applied deltaSeq.
    if (
        frame.checkpointCiphertext !== undefined &&
        snapshotThroughDeltaSeq >= state.lastAppliedDeltaSeq
    ) {
        state.assembledPayload = frame.checkpointCiphertext;
        state.lastAppliedDeltaSeq = snapshotThroughDeltaSeq;
        state.snapshotThroughDeltaSeq = Math.max(
            state.snapshotThroughDeltaSeq,
            snapshotThroughDeltaSeq,
        );
        // Prune buffered deltas already covered by the checkpoint.
        for (const seqKey of Object.keys(state.bufferedDeltas)) {
            if (Number(seqKey) <= state.lastAppliedDeltaSeq) {
                delete state.bufferedDeltas[Number(seqKey)];
            }
        }
    }

    // 2. Apply incremental delta if provided and strictly newer than applied deltaSeq.
    if (frame.deltaCiphertext !== undefined && deltaSeq > state.lastAppliedDeltaSeq) {
        if (deltaSeq === state.lastAppliedDeltaSeq + 1) {
            state.assembledPayload = state.assembledPayload
                ? `${state.assembledPayload}${frame.deltaCiphertext}`
                : frame.deltaCiphertext;
            state.lastAppliedDeltaSeq = deltaSeq;
        } else {
            // Gap detected: buffer without corrupting assembledPayload; await checkpoint or missing delta.
            state.bufferedDeltas[deltaSeq] = frame.deltaCiphertext;
            state.status = 'awaiting_checkpoint';
            return state;
        }
    }

    // 3. Drain any contiguous buffered deltas immediately following `lastAppliedDeltaSeq`.
    while (state.bufferedDeltas[state.lastAppliedDeltaSeq + 1] !== undefined) {
        const nextSeq = state.lastAppliedDeltaSeq + 1;
        const piece = state.bufferedDeltas[nextSeq];
        delete state.bufferedDeltas[nextSeq];
        state.assembledPayload = state.assembledPayload
            ? `${state.assembledPayload}${piece}`
            : piece;
        state.lastAppliedDeltaSeq = nextSeq;
    }

    state.status =
        Object.keys(state.bufferedDeltas).length > 0 ? 'awaiting_checkpoint' : 'streaming';
    return state;
}

export function clearEphemeralStreamState(
    current: EphemeralStreamSlotState,
    options?: { turnTerminated?: boolean },
): EphemeralStreamSlotState {
    return {
        streamEpoch: current.streamEpoch,
        closedThroughStreamEpoch: Math.max(current.closedThroughStreamEpoch, current.streamEpoch),
        turnTerminated: options?.turnTerminated ?? current.turnTerminated,
        lastAppliedDeltaSeq: current.lastAppliedDeltaSeq,
        snapshotThroughDeltaSeq: current.snapshotThroughDeltaSeq,
        status: 'cleared',
        assembledPayload: '',
        bufferedDeltas: {},
    };
}
