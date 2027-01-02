/**
 * Happy Next v2 Local Persistence Repository Contracts & Shared Arbitration Helpers (Phase 1, Rev 2.1).
 *
 * Strictly isolated from v1 `messagesStore` tables/databases.
 * Implemented identically across Native SQLite (`v2Repository.native.ts`),
 * Web IndexedDB (`v2Repository.ts`), and Memory (`v2Repository.memory.ts`).
 */

import {
    BottomVisibleBoundary,
    CacheEpoch,
    CachePlatform,
    ChangeSeq,
    CoverageRange,
    LandmarkItemV2,
    LatestTurnSummary,
    MainSeq,
    MainSeqWatermark,
    ProcessCoverageRange,
    ProcessPlacement,
    ProcessSeq,
    ProcessSeqWatermark,
    ReadingPosition,
    RowHeightCacheKey,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    compareDecimalSeq,
    formatRowHeightCacheKey,
    maxDecimalSeq,
} from '../contracts';
import { findCoveringRange, mergeCoverageRanges } from '../projection';

export type V2AccountKey = string;

export type V2ResetState = 'ready' | 'recovering' | 'recovery_failed';

export type V2RepositoryStorageMode = 'sqlite' | 'indexeddb' | 'memory' | 'memory_only';

export class CacheEpochStaleError extends Error {
    readonly expectedEpoch: CacheEpoch;
    readonly currentEpoch: CacheEpoch;

    constructor(expectedEpoch: CacheEpoch, currentEpoch: CacheEpoch) {
        super(
            `Stale v2 cacheEpoch: expected ${expectedEpoch}, current persisted epoch is ${currentEpoch}`,
        );
        this.name = 'CacheEpochStaleError';
        this.expectedEpoch = expectedEpoch;
        this.currentEpoch = currentEpoch;
    }
}

export type EpochGuardedWriteFailureReason =
    | 'stale_cache_epoch'
    | 'stale_snapshot'
    | 'reset_state_mismatch'
    | 'state_version_conflict';

export type EpochGuardedWriteResult<T, W = never> =
    | {
          committed: true;
          cacheEpoch: CacheEpoch;
          value: T;
          /** Actual winning persisted rows after in-transaction version arbitration (P0-1 / P0-5). */
          winningRows?: W[];
      }
    | {
          committed: false;
          reason: EpochGuardedWriteFailureReason;
          currentEpoch: CacheEpoch;
          currentResetState?: V2ResetState;
          currentAppliedCursor?: ChangeSeq;
      };

/**
 * Backward-compatible extension of frozen `ReadingPosition` adding persisted bottom boundary (P0-3 / R6).
 */
export interface V2PersistedReadingPosition extends ReadingPosition {
    lastBottomVisibleBoundary?: BottomVisibleBoundary | null;
}

/**
 * Persisted landmark cache state with separated historical pagination vs incremental change cursors (P1-3 / R15).
 */
export interface V2LandmarksCacheState {
    items: LandmarkItemV2[];
    appliedChangeCursor: ChangeSeq;
    observedWatermark: ChangeSeq;
    historyNextBeforeSeq: MainSeq | null;
    hasMoreOlder: boolean;
    updatedAt: number;
}

export interface V2SessionCacheState {
    accountKey: V2AccountKey;
    sessionId: string;
    stateVersion: number;
    mainCoverageRanges: CoverageRange[];
    appliedChangeCursor: ChangeSeq;
    observedHighWatermark: ChangeSeq;
    sessionWatermarkChangeSeq: ChangeSeq;
    latestMainSeq: MainSeqWatermark;
    oldestMainSeq: MainSeqWatermark;
    totalReadable: number;
    latestTurn: LatestTurnSummary | null;
    hasInitializedMainCursor: boolean;
    needsMainCatchUp: boolean;
    resetState: V2ResetState;
    landmarksState?: V2LandmarksCacheState | null;
    updatedAt: number;
}

export interface V2SessionStatePatch {
    mainCoverageRanges?: CoverageRange[];
    incomingCoverage?: CoverageRange | null;
    appliedChangeCursor?: ChangeSeq;
    observedHighWatermark?: ChangeSeq;
    sessionWatermarkChangeSeq?: ChangeSeq;
    latestMainSeq?: MainSeqWatermark;
    oldestMainSeq?: MainSeqWatermark;
    totalReadable?: number;
    latestTurn?: LatestTurnSummary | null;
    hasInitializedMainCursor?: boolean;
    needsMainCatchUp?: boolean;
    resetState?: V2ResetState;
    landmarksState?: V2LandmarksCacheState | null;
}

export interface V2TurnProcessCacheState {
    accountKey: V2AccountKey;
    sessionId: string;
    turnId: string;
    stateVersion: number;
    coverageRanges: ProcessCoverageRange[];
    placements: ProcessPlacement[];
    appliedChangeCursor: ChangeSeq;
    observedHighWatermark: ChangeSeq;
    latestProcessSeq: ProcessSeqWatermark;
    oldestProcessSeq: ProcessSeqWatermark;
    hasInitializedCursor: boolean;
    needsCatchUp: boolean;
    resetState: V2ResetState;
    updatedAt: number;
}

export interface V2TurnProcessStatePatch {
    coverageRanges?: ProcessCoverageRange[];
    incomingCoverage?: ProcessCoverageRange | null;
    placements?: ProcessPlacement[];
    appliedChangeCursor?: ChangeSeq;
    observedHighWatermark?: ChangeSeq;
    latestProcessSeq?: ProcessSeqWatermark;
    oldestProcessSeq?: ProcessSeqWatermark;
    hasInitializedCursor?: boolean;
    needsCatchUp?: boolean;
    resetState?: V2ResetState;
}

export interface V2RowHeightLayoutFilter {
    effectiveWidth: number;
    fontScale: number;
    rendererVersion: string;
    layoutMode: string;
    platform: CachePlatform;
}

export interface V2RowHeightWriteEntry {
    key: RowHeightCacheKey;
    height: number;
    measuredAt?: number;
}

export interface UpsertMainRowsParams {
    accountKey: V2AccountKey;
    sessionId: string;
    expectedCacheEpoch: CacheEpoch;
    rows: readonly SessionMainMessageV2[];
    statePatch?: V2SessionStatePatch;
    /** When true (e.g. snapshot reset), replaces rows even if revision matches or differs. */
    forceOverwrite?: boolean;
    /** Optional guard: reject ordinary writes if persisted resetState !== expectedResetState (P0-1). */
    expectedResetState?: V2ResetState;
    /**
     * Optional snapshot freshness guard (P0-1 / R1 / R2):
     * When set, if persisted `appliedChangeCursor > sourceSnapshotChangeSeq`, reject the stale snapshot
     * so pre-redaction / pre-reset HTTP pages can NEVER resurrect evicted or redacted content.
     */
    sourceSnapshotChangeSeq?: ChangeSeq;
}

export interface EvictMainRowsParams {
    accountKey: V2AccountKey;
    sessionId: string;
    expectedCacheEpoch: CacheEpoch;
    /** Inclusive range of mainSeq to delete & subtract from coverage. */
    evictFromSeq: MainSeq;
    evictToSeq: MainSeq;
    /** Optional optimistic CAS guard on stateVersion (P0-6). */
    expectedStateVersion?: number;
}

export interface ResetSessionMainCacheParams {
    accountKey: V2AccountKey;
    sessionId: string;
    expectedCacheEpoch: CacheEpoch;
    resetState: V2ResetState;
    /** Optional fresh snapshot rows to install atomically in the same transaction. */
    snapshotRows?: readonly SessionMainMessageV2[];
    statePatch?: V2SessionStatePatch;
    /** Optional optimistic CAS guard on stateVersion (P0-6). */
    expectedStateVersion?: number;
}

export interface UpdateSessionStateParams {
    accountKey: V2AccountKey;
    sessionId: string;
    expectedCacheEpoch: CacheEpoch;
    patch: V2SessionStatePatch;
    expectedResetState?: V2ResetState;
}

export interface UpsertProcessRowsParams {
    accountKey: V2AccountKey;
    sessionId: string;
    turnId: string;
    expectedCacheEpoch: CacheEpoch;
    rows: readonly SessionProcessMessageV2[];
    statePatch?: V2TurnProcessStatePatch;
    forceOverwrite?: boolean;
    expectedResetState?: V2ResetState;
    sourceSnapshotChangeSeq?: ChangeSeq;
}

export interface EvictProcessRowsParams {
    accountKey: V2AccountKey;
    sessionId: string;
    turnId: string;
    expectedCacheEpoch: CacheEpoch;
    evictFromProcessSeq: ProcessSeq;
    evictToProcessSeq: ProcessSeq;
    expectedStateVersion?: number;
}

export interface ResetTurnProcessCacheParams {
    accountKey: V2AccountKey;
    sessionId: string;
    turnId: string;
    expectedCacheEpoch: CacheEpoch;
    resetState: V2ResetState;
    snapshotRows?: readonly SessionProcessMessageV2[];
    statePatch?: V2TurnProcessStatePatch;
    expectedStateVersion?: number;
}

export interface LocalMainWindowPage {
    rows: SessionMainMessageV2[];
    coverageRange: CoverageRange | null;
    hasMoreOlderInCoverage: boolean;
    hasMoreNewerInCoverage: boolean;
}

export interface LocalProcessWindowPage {
    rows: SessionProcessMessageV2[];
    hasMoreOlderInCache: boolean;
    hasMoreNewerInCache: boolean;
}

export interface ChatV2Repository {
    /** Reports physical storage mode (`memory_only` when IndexedDB degraded under restricted browser). */
    getStorageMode?(): V2RepositoryStorageMode;

    // --- Persistent account-level cacheEpoch & clear barrier (INV-12) ---
    getCacheEpoch(accountKey: V2AccountKey): Promise<CacheEpoch>;
    clearAllWithEpochBarrier(accountKey: V2AccountKey): Promise<CacheEpoch>;
    subscribeCacheEpoch(
        accountKey: V2AccountKey,
        listener: (newEpoch: CacheEpoch) => void,
    ): () => void;
    clearSession(
        accountKey: V2AccountKey,
        sessionId: string,
        expectedCacheEpoch?: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<void>>;

    // --- Main stream rows + CoverageRange[] + Session watermarks (atomic) ---
    upsertMainRowsAtomic(
        params: UpsertMainRowsParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>>;
    evictMainRowsAtomic(
        params: EvictMainRowsParams,
    ): Promise<EpochGuardedWriteResult<{ evictedCount: number; state: V2SessionCacheState | null }>>;
    resetSessionMainCacheAtomic(
        params: ResetSessionMainCacheParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>>;
    getSessionState(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2SessionCacheState | null>;
    updateSessionStateAtomic(
        params: UpdateSessionStateParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState>>;
    getMainRowsInRange(
        accountKey: V2AccountKey,
        sessionId: string,
        fromSeq: MainSeq,
        toSeq: MainSeq,
    ): Promise<SessionMainMessageV2[]>;
    getAllMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<SessionMainMessageV2[]>;
    getMainRowsAroundSeq(
        accountKey: V2AccountKey,
        sessionId: string,
        anchorSeq: MainSeq,
        limit: number,
    ): Promise<LocalMainWindowPage>;
    getLatestMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
        limit: number,
    ): Promise<LocalMainWindowPage>;
    getMainRowById(
        accountKey: V2AccountKey,
        sessionId: string,
        id: string,
    ): Promise<SessionMainMessageV2 | null>;
    getKnownMainIds(accountKey: V2AccountKey, sessionId: string): Promise<string[]>;

    // --- Process stream rows + ProcessCoverageRange[] + Turn state (symmetric & atomic) ---
    upsertProcessRowsAtomic(
        params: UpsertProcessRowsParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>>;
    evictProcessRowsAtomic(
        params: EvictProcessRowsParams,
    ): Promise<
        EpochGuardedWriteResult<{ evictedCount: number; state: V2TurnProcessCacheState | null }>
    >;
    resetTurnProcessCacheAtomic(
        params: ResetTurnProcessCacheParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>>;
    getTurnProcessState(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
    ): Promise<V2TurnProcessCacheState | null>;
    getAllSessionTurnProcessStates(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2TurnProcessCacheState[]>;
    getProcessRows(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        range?: { fromProcessSeq: ProcessSeq; toProcessSeq: ProcessSeq },
    ): Promise<SessionProcessMessageV2[]>;
    /** Bounded indexed read of process rows (P1-1 / P1-2). */
    getProcessRowsWindow?(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        options: { mode: 'latest' | 'before_seq' | 'after_seq'; seq?: ProcessSeq; limit: number },
    ): Promise<LocalProcessWindowPage>;

    // --- Reading position (`v2_reading_position`, backward-compatible with ReadingPosition) ---
    getReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2PersistedReadingPosition | null>;
    saveReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        position: V2PersistedReadingPosition,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<V2PersistedReadingPosition>>;
    clearReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        expectedCacheEpoch?: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<void>>;

    // --- Row heights (`v2_row_heights` with full layout signature) ---
    getRowHeights(keys: readonly RowHeightCacheKey[]): Promise<Map<string, number>>;
    getSessionRowHeights(
        accountKey: V2AccountKey,
        sessionId: string,
        layoutFilter: V2RowHeightLayoutFilter,
    ): Promise<Map<string, number>>;
    upsertRowHeights(
        records: readonly V2RowHeightWriteEntry[],
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<number>>;
    pruneRowHeightsForSession(
        accountKey: V2AccountKey,
        sessionId: string,
        maxEntries: number,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<number>>;

    /** Optional teardown for cross-tab listeners (Web BroadcastChannel / storage). */
    dispose?(): void;
}

// ============================================================================
// Pure Shared Helpers (Guarantee 100% Identical Semantics Across All 3 Backends)
// ============================================================================

export function deepCloneV2<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

export function createDefaultSessionCacheState(
    accountKey: V2AccountKey,
    sessionId: string,
    now = Date.now(),
): V2SessionCacheState {
    return {
        accountKey,
        sessionId,
        stateVersion: 0,
        mainCoverageRanges: [],
        appliedChangeCursor: '0',
        observedHighWatermark: '0',
        sessionWatermarkChangeSeq: '0',
        latestMainSeq: 0,
        oldestMainSeq: 0,
        totalReadable: 0,
        latestTurn: null,
        hasInitializedMainCursor: false,
        needsMainCatchUp: false,
        resetState: 'ready',
        landmarksState: null,
        updatedAt: now,
    };
}

export function createDefaultTurnProcessCacheState(
    accountKey: V2AccountKey,
    sessionId: string,
    turnId: string,
    now = Date.now(),
): V2TurnProcessCacheState {
    return {
        accountKey,
        sessionId,
        turnId,
        stateVersion: 0,
        coverageRanges: [],
        placements: [],
        appliedChangeCursor: '0',
        observedHighWatermark: '0',
        latestProcessSeq: 0,
        oldestProcessSeq: 0,
        hasInitializedCursor: false,
        needsCatchUp: false,
        resetState: 'ready',
        updatedAt: now,
    };
}

export function mergeProcessCoverageRanges(
    existing: readonly ProcessCoverageRange[],
    incoming: ProcessCoverageRange,
): ProcessCoverageRange[] {
    if (incoming.coveredFromProcessSeq === 0 && incoming.coveredToProcessSeq === 0) {
        return existing.map((r) => ({ ...r }));
    }
    const asMain: CoverageRange[] = existing.map((r) => ({
        coveredFromSeq: r.coveredFromProcessSeq,
        coveredToSeq: r.coveredToProcessSeq,
        snapshotChangeSeq: r.snapshotProcessChangeSeq,
    }));
    const merged = mergeCoverageRanges(asMain, {
        coveredFromSeq: incoming.coveredFromProcessSeq,
        coveredToSeq: incoming.coveredToProcessSeq,
        snapshotChangeSeq: incoming.snapshotProcessChangeSeq,
    });
    return merged.map((r) => ({
        coveredFromProcessSeq: r.coveredFromSeq,
        coveredToProcessSeq: r.coveredToSeq,
        snapshotProcessChangeSeq: r.snapshotChangeSeq,
    }));
}

export function subtractMainCoverageRange(
    existing: readonly CoverageRange[],
    evictFrom: MainSeq,
    evictTo: MainSeq,
): CoverageRange[] {
    if (evictTo < evictFrom) return existing.map((r) => ({ ...r }));
    const next: CoverageRange[] = [];
    for (const r of existing) {
        if (r.coveredToSeq < evictFrom || r.coveredFromSeq > evictTo) {
            next.push({ ...r });
            continue;
        }
        if (r.coveredFromSeq < evictFrom) {
            next.push({
                coveredFromSeq: r.coveredFromSeq,
                coveredToSeq: evictFrom - 1,
                snapshotChangeSeq: r.snapshotChangeSeq,
            });
        }
        if (r.coveredToSeq > evictTo) {
            next.push({
                coveredFromSeq: evictTo + 1,
                coveredToSeq: r.coveredToSeq,
                snapshotChangeSeq: r.snapshotChangeSeq,
            });
        }
    }
    return next;
}

export function subtractProcessCoverageRange(
    existing: readonly ProcessCoverageRange[],
    evictFrom: ProcessSeq,
    evictTo: ProcessSeq,
): ProcessCoverageRange[] {
    if (evictTo < evictFrom) return existing.map((r) => ({ ...r }));
    const next: ProcessCoverageRange[] = [];
    for (const r of existing) {
        if (r.coveredToProcessSeq < evictFrom || r.coveredFromProcessSeq > evictTo) {
            next.push({ ...r });
            continue;
        }
        if (r.coveredFromProcessSeq < evictFrom) {
            next.push({
                coveredFromProcessSeq: r.coveredFromProcessSeq,
                coveredToProcessSeq: evictFrom - 1,
                snapshotProcessChangeSeq: r.snapshotProcessChangeSeq,
            });
        }
        if (r.coveredToProcessSeq > evictTo) {
            next.push({
                coveredFromProcessSeq: evictTo + 1,
                coveredToProcessSeq: r.coveredToProcessSeq,
                snapshotProcessChangeSeq: r.snapshotProcessChangeSeq,
            });
        }
    }
    return next;
}

function arbitrateLatestTurn(
    existing: LatestTurnSummary | null,
    incoming: LatestTurnSummary | null,
): LatestTurnSummary | null {
    if (!incoming) return existing;
    if (!existing) return deepCloneV2(incoming);
    if (incoming.capsuleMainSeq > existing.capsuleMainSeq) {
        return deepCloneV2(incoming);
    }
    if (incoming.capsuleMainSeq < existing.capsuleMainSeq) {
        return existing;
    }
    if (
        incoming.turnId === existing.turnId &&
        compareDecimalSeq(incoming.visibleChangeSeq, existing.visibleChangeSeq) >= 0
    ) {
        return deepCloneV2(incoming);
    }
    return existing;
}

/**
 * In-transaction monotonic arbitration for `V2SessionCacheState` (P0-6 / R11):
 * - For ordinary patches (`allowStateReplacement !== true`):
 *   - NEVER regresses `appliedChangeCursor`, `observedHighWatermark`, `sessionWatermarkChangeSeq`,
 *     `latestMainSeq`, `totalReadable`, or `latestTurn` when a stale same-epoch instance writes!
 *   - NEVER replaces/shrinks `mainCoverageRanges` — merges incoming ranges conservatively.
 * - For explicit reset/eviction (`allowStateReplacement === true`):
 *   - Allows replacing `mainCoverageRanges`, `resetState`, and resetting cursors cleanly.
 */
export function applySessionStatePatch(
    existing: V2SessionCacheState | null,
    accountKey: V2AccountKey,
    sessionId: string,
    patch?: V2SessionStatePatch,
    now = Date.now(),
    options?: { allowStateReplacement?: boolean },
): V2SessionCacheState {
    const allowReplace = options?.allowStateReplacement === true;
    const base = existing
        ? {
              ...deepCloneV2(existing),
              stateVersion: existing.stateVersion ?? 0,
          }
        : createDefaultSessionCacheState(accountKey, sessionId, now);

    base.stateVersion += 1;
    if (!patch) {
        base.updatedAt = now;
        return base;
    }

    if (allowReplace) {
        if (patch.mainCoverageRanges !== undefined) {
            base.mainCoverageRanges = patch.mainCoverageRanges.map((r) => ({ ...r }));
        }
        if (patch.incomingCoverage) {
            base.mainCoverageRanges = mergeCoverageRanges(
                base.mainCoverageRanges,
                patch.incomingCoverage,
            );
        }
        if (patch.appliedChangeCursor !== undefined) {
            base.appliedChangeCursor = patch.appliedChangeCursor;
        }
        if (patch.observedHighWatermark !== undefined) {
            base.observedHighWatermark = maxDecimalSeq(
                base.observedHighWatermark,
                patch.observedHighWatermark,
            );
        }
        if (patch.sessionWatermarkChangeSeq !== undefined) {
            base.sessionWatermarkChangeSeq = maxDecimalSeq(
                base.sessionWatermarkChangeSeq,
                patch.sessionWatermarkChangeSeq,
            );
        }
        if (patch.latestMainSeq !== undefined) {
            base.latestMainSeq = Math.max(base.latestMainSeq, patch.latestMainSeq);
        }
        if (patch.oldestMainSeq !== undefined) {
            base.oldestMainSeq = patch.oldestMainSeq;
        }
        if (patch.totalReadable !== undefined) {
            base.totalReadable = Math.max(base.totalReadable, patch.totalReadable);
        }
        if (patch.latestTurn !== undefined) {
            base.latestTurn = patch.latestTurn
                ? arbitrateLatestTurn(base.latestTurn, patch.latestTurn)
                : null;
        }
        if (patch.hasInitializedMainCursor !== undefined) {
            base.hasInitializedMainCursor = patch.hasInitializedMainCursor;
        }
        if (patch.needsMainCatchUp !== undefined) {
            base.needsMainCatchUp = patch.needsMainCatchUp;
        }
        if (patch.resetState !== undefined) {
            base.resetState = patch.resetState;
        }
        if (patch.landmarksState !== undefined) {
            base.landmarksState = patch.landmarksState ? deepCloneV2(patch.landmarksState) : null;
        }
        base.updatedAt = now;
        return base;
    }

    // Ordinary same-epoch monotonic arbitration (R11)
    if (patch.mainCoverageRanges !== undefined) {
        for (const r of patch.mainCoverageRanges) {
            base.mainCoverageRanges = mergeCoverageRanges(base.mainCoverageRanges, r);
        }
    }
    if (patch.incomingCoverage) {
        base.mainCoverageRanges = mergeCoverageRanges(
            base.mainCoverageRanges,
            patch.incomingCoverage,
        );
    }

    if (patch.appliedChangeCursor !== undefined) {
        base.appliedChangeCursor = maxDecimalSeq(
            base.appliedChangeCursor,
            patch.appliedChangeCursor,
        );
    }
    if (patch.observedHighWatermark !== undefined) {
        base.observedHighWatermark = maxDecimalSeq(
            base.observedHighWatermark,
            patch.observedHighWatermark,
        );
    }

    const incomingWatermark =
        patch.sessionWatermarkChangeSeq ??
        patch.observedHighWatermark ??
        patch.appliedChangeCursor;
    const isStaleWatermark =
        incomingWatermark !== undefined &&
        base.sessionWatermarkChangeSeq !== '0' &&
        compareDecimalSeq(incomingWatermark, base.sessionWatermarkChangeSeq) < 0;

    if (!isStaleWatermark) {
        if (patch.sessionWatermarkChangeSeq !== undefined) {
            base.sessionWatermarkChangeSeq = maxDecimalSeq(
                base.sessionWatermarkChangeSeq,
                patch.sessionWatermarkChangeSeq,
            );
        }
        if (patch.latestMainSeq !== undefined) {
            base.latestMainSeq = Math.max(base.latestMainSeq, patch.latestMainSeq);
        }
        if (patch.oldestMainSeq !== undefined && patch.oldestMainSeq > 0) {
            base.oldestMainSeq =
                base.oldestMainSeq === 0
                    ? patch.oldestMainSeq
                    : Math.min(base.oldestMainSeq, patch.oldestMainSeq);
        }
        if (patch.totalReadable !== undefined) {
            base.totalReadable = Math.max(base.totalReadable, patch.totalReadable);
        }
        if (patch.latestTurn !== undefined && patch.latestTurn !== null) {
            base.latestTurn = arbitrateLatestTurn(base.latestTurn, patch.latestTurn);
        }
    }

    if (patch.hasInitializedMainCursor === true) {
        base.hasInitializedMainCursor = true;
    }
    if (patch.needsMainCatchUp !== undefined) {
        // Never silently clear needsMainCatchUp if observedHighWatermark is still strictly ahead of appliedChangeCursor!
        const stillBehind =
            compareDecimalSeq(base.observedHighWatermark, base.appliedChangeCursor) > 0;
        base.needsMainCatchUp = patch.needsMainCatchUp || stillBehind;
    }
    if (patch.resetState !== undefined && base.resetState === 'ready') {
        base.resetState = patch.resetState;
    }
    if (patch.landmarksState !== undefined && patch.landmarksState !== null) {
        const prevLm = base.landmarksState;
        if (
            !prevLm ||
            compareDecimalSeq(
                patch.landmarksState.appliedChangeCursor,
                prevLm.appliedChangeCursor,
            ) >= 0
        ) {
            base.landmarksState = deepCloneV2(patch.landmarksState);
        }
    }

    base.updatedAt = now;
    return base;
}

/**
 * Symmetric in-transaction monotonic arbitration for `V2TurnProcessCacheState` (P0-6 / R11).
 */
export function applyTurnProcessStatePatch(
    existing: V2TurnProcessCacheState | null,
    accountKey: V2AccountKey,
    sessionId: string,
    turnId: string,
    patch?: V2TurnProcessStatePatch,
    now = Date.now(),
    options?: { allowStateReplacement?: boolean },
): V2TurnProcessCacheState {
    const allowReplace = options?.allowStateReplacement === true;
    const base = existing
        ? {
              ...deepCloneV2(existing),
              stateVersion: existing.stateVersion ?? 0,
          }
        : createDefaultTurnProcessCacheState(accountKey, sessionId, turnId, now);

    base.stateVersion += 1;
    if (!patch) {
        base.updatedAt = now;
        return base;
    }

    if (allowReplace) {
        if (patch.coverageRanges !== undefined) {
            base.coverageRanges = patch.coverageRanges.map((r) => ({ ...r }));
        }
        if (patch.incomingCoverage) {
            base.coverageRanges = mergeProcessCoverageRanges(
                base.coverageRanges,
                patch.incomingCoverage,
            );
        }
        if (patch.placements !== undefined) {
            base.placements = deepCloneV2(patch.placements);
        }
        if (patch.appliedChangeCursor !== undefined) {
            base.appliedChangeCursor = patch.appliedChangeCursor;
        }
        if (patch.observedHighWatermark !== undefined) {
            base.observedHighWatermark = maxDecimalSeq(
                base.observedHighWatermark,
                patch.observedHighWatermark,
            );
        }
        if (patch.latestProcessSeq !== undefined) {
            base.latestProcessSeq = Math.max(base.latestProcessSeq, patch.latestProcessSeq);
        }
        if (patch.oldestProcessSeq !== undefined) {
            base.oldestProcessSeq = patch.oldestProcessSeq;
        }
        if (patch.hasInitializedCursor !== undefined) {
            base.hasInitializedCursor = patch.hasInitializedCursor;
        }
        if (patch.needsCatchUp !== undefined) {
            base.needsCatchUp = patch.needsCatchUp;
        }
        if (patch.resetState !== undefined) {
            base.resetState = patch.resetState;
        }
        base.updatedAt = now;
        return base;
    }

    // Ordinary monotonic arbitration (R11)
    if (patch.coverageRanges !== undefined) {
        for (const r of patch.coverageRanges) {
            base.coverageRanges = mergeProcessCoverageRanges(base.coverageRanges, r);
        }
    }
    if (patch.incomingCoverage) {
        base.coverageRanges = mergeProcessCoverageRanges(
            base.coverageRanges,
            patch.incomingCoverage,
        );
    }
    if (patch.placements !== undefined && patch.placements.length > 0) {
        const byKey = new Map<string, ProcessPlacement>();
        for (const p of base.placements) {
            byKey.set(`${p.afterMainSeq}:${p.fromProcessSeq}:${p.toProcessSeq}`, p);
        }
        for (const p of patch.placements) {
            byKey.set(`${p.afterMainSeq}:${p.fromProcessSeq}:${p.toProcessSeq}`, deepCloneV2(p));
        }
        base.placements = [...byKey.values()].sort(
            (a, b) => a.fromProcessSeq - b.fromProcessSeq,
        );
    }
    if (patch.appliedChangeCursor !== undefined) {
        base.appliedChangeCursor = maxDecimalSeq(
            base.appliedChangeCursor,
            patch.appliedChangeCursor,
        );
    }
    if (patch.observedHighWatermark !== undefined) {
        base.observedHighWatermark = maxDecimalSeq(
            base.observedHighWatermark,
            patch.observedHighWatermark,
        );
    }
    if (patch.latestProcessSeq !== undefined) {
        base.latestProcessSeq = Math.max(base.latestProcessSeq, patch.latestProcessSeq);
    }
    if (patch.oldestProcessSeq !== undefined && patch.oldestProcessSeq > 0) {
        base.oldestProcessSeq =
            base.oldestProcessSeq === 0
                ? patch.oldestProcessSeq
                : Math.min(base.oldestProcessSeq, patch.oldestProcessSeq);
    }
    if (patch.hasInitializedCursor === true) {
        base.hasInitializedCursor = true;
    }
    if (patch.needsCatchUp !== undefined) {
        const stillBehind =
            compareDecimalSeq(base.observedHighWatermark, base.appliedChangeCursor) > 0;
        base.needsCatchUp = patch.needsCatchUp || stillBehind;
    }
    if (patch.resetState !== undefined && base.resetState === 'ready') {
        base.resetState = patch.resetState;
    }
    base.updatedAt = now;
    return base;
}

/** Checks whether an incoming row should overwrite an existing row (respecting monotonic revision/changeSeq). */
export function shouldOverwriteCachedRow(
    existing: { rowRevision: number; changeSeq: ChangeSeq } | undefined,
    incoming: { rowRevision: number; changeSeq: ChangeSeq },
    forceOverwrite = false,
): boolean {
    if (forceOverwrite || !existing) return true;
    if (existing.rowRevision > incoming.rowRevision) {
        return false;
    }
    if (
        existing.rowRevision === incoming.rowRevision &&
        compareDecimalSeq(existing.changeSeq, incoming.changeSeq) > 0
    ) {
        return false;
    }
    return true;
}

/** Slices rows around `anchorSeq` strictly inside a single `CoverageRange` (INV-09). */
export function buildLocalMainWindowAroundSeq(
    allRowsInCoverage: readonly SessionMainMessageV2[],
    coverageRange: CoverageRange | null,
    anchorSeq: MainSeq,
    limit: number,
): LocalMainWindowPage {
    if (!coverageRange || allRowsInCoverage.length === 0) {
        return {
            rows: [],
            coverageRange,
            hasMoreOlderInCoverage: false,
            hasMoreNewerInCoverage: false,
        };
    }
    const sorted = [...allRowsInCoverage].sort((a, b) => a.mainSeq - b.mainSeq);
    const budget = Math.max(1, limit);
    if (sorted.length <= budget) {
        return {
            rows: sorted.map(deepCloneV2),
            coverageRange: { ...coverageRange },
            hasMoreOlderInCoverage: sorted[0].mainSeq > coverageRange.coveredFromSeq,
            hasMoreNewerInCoverage: sorted[sorted.length - 1].mainSeq < coverageRange.coveredToSeq,
        };
    }
    let anchorIdx = sorted.findIndex((r) => r.mainSeq >= anchorSeq);
    if (anchorIdx === -1) anchorIdx = sorted.length - 1;
    const halfBefore = Math.floor((budget - 1) / 2);
    let start = Math.max(0, anchorIdx - halfBefore);
    let end = start + budget;
    if (end > sorted.length) {
        end = sorted.length;
        start = Math.max(0, end - budget);
    }
    const slice = sorted.slice(start, end);
    return {
        rows: slice.map(deepCloneV2),
        coverageRange: { ...coverageRange },
        hasMoreOlderInCoverage: start > 0 || slice[0].mainSeq > coverageRange.coveredFromSeq,
        hasMoreNewerInCoverage:
            end < sorted.length || slice[slice.length - 1].mainSeq < coverageRange.coveredToSeq,
    };
}

/** Slices latest rows strictly inside the highest contiguous `CoverageRange` (INV-09). */
export function buildLocalLatestMainWindow(
    allRowsInCoverage: readonly SessionMainMessageV2[],
    coverageRange: CoverageRange | null,
    limit: number,
): LocalMainWindowPage {
    if (!coverageRange || allRowsInCoverage.length === 0) {
        return {
            rows: [],
            coverageRange,
            hasMoreOlderInCoverage: false,
            hasMoreNewerInCoverage: false,
        };
    }
    const sorted = [...allRowsInCoverage].sort((a, b) => a.mainSeq - b.mainSeq);
    const budget = Math.max(1, limit);
    const start = Math.max(0, sorted.length - budget);
    const slice = sorted.slice(start);
    return {
        rows: slice.map(deepCloneV2),
        coverageRange: { ...coverageRange },
        hasMoreOlderInCoverage: start > 0 || slice[0].mainSeq > coverageRange.coveredFromSeq,
        hasMoreNewerInCoverage: false,
    };
}

export function resolveCoveringRangeForAnchor(
    ranges: readonly CoverageRange[],
    anchorSeq: MainSeq,
): CoverageRange | null {
    return findCoveringRange(ranges, anchorSeq);
}

export function formatLayoutSignature(filter: V2RowHeightLayoutFilter): string {
    return `w${filter.effectiveWidth}:fs${filter.fontScale}:rv${filter.rendererVersion}:lm${filter.layoutMode}:p${filter.platform}`;
}

export function formatHeightKey(key: RowHeightCacheKey): string {
    return formatRowHeightCacheKey(key);
}
