/**
 * In-Memory Implementation of `ChatV2Repository` (100% Semantic Parity with SQLite & IndexedDB).
 *
 * Uses strict Copy-on-Write (CoW) atomic staging so ANY mid-write exception rolls back
 * completely with zero partial mutation (P0-6 / R10), and enforces monotonic same-epoch
 * version arbitration (P0-6 / R11) + snapshot freshness / resetState guards (P0-1).
 */

import {
    CacheEpoch,
    MainSeq,
    ProcessSeq,
    RowHeightCacheKey,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    compareDecimalSeq,
} from '../contracts';
import {
    ChatV2Repository,
    EpochGuardedWriteResult,
    EvictMainRowsParams,
    EvictProcessRowsParams,
    LocalMainWindowPage,
    LocalProcessWindowPage,
    ResetSessionMainCacheParams,
    ResetTurnProcessCacheParams,
    UpdateSessionStateParams,
    UpsertMainRowsParams,
    UpsertProcessRowsParams,
    V2AccountKey,
    V2PersistedReadingPosition,
    V2RepositoryStorageMode,
    V2RowHeightLayoutFilter,
    V2RowHeightWriteEntry,
    V2SessionCacheState,
    V2TurnProcessCacheState,
    applySessionStatePatch,
    applyTurnProcessStatePatch,
    buildLocalLatestMainWindow,
    buildLocalMainWindowAroundSeq,
    deepCloneV2,
    formatHeightKey,
    formatLayoutSignature,
    resolveCoveringRangeForAnchor,
    shouldOverwriteCachedRow,
    subtractMainCoverageRange,
    subtractProcessCoverageRange,
} from './v2Repository.types';

interface StoredHeightEntry {
    accountKey: V2AccountKey;
    sessionId: string;
    layoutSignature: string;
    fullKey: string;
    height: number;
    measuredAt: number;
}

function sessionKey(accountKey: V2AccountKey, sessionId: string): string {
    return `${accountKey}\u0000${sessionId}`;
}

function turnKey(accountKey: V2AccountKey, sessionId: string, turnId: string): string {
    return `${accountKey}\u0000${sessionId}\u0000${turnId}`;
}

export interface InMemoryChatV2RepositoryOptions {
    now?: () => number;
    /** Optional shared epoch bus to simulate cross-tab epoch propagation in memory tests. */
    sharedEpochBus?: InMemoryEpochBus;
    storageMode?: V2RepositoryStorageMode;
}

export class InMemoryEpochBus {
    private readonly epochs = new Map<V2AccountKey, CacheEpoch>();
    private readonly listeners = new Map<V2AccountKey, Set<(newEpoch: CacheEpoch) => void>>();

    get(accountKey: V2AccountKey): CacheEpoch {
        return this.epochs.get(accountKey) ?? 1;
    }

    increment(accountKey: V2AccountKey): CacheEpoch {
        const next = this.get(accountKey) + 1;
        this.epochs.set(accountKey, next);
        const set = this.listeners.get(accountKey);
        if (set) {
            for (const listener of [...set]) {
                try {
                    listener(next);
                } catch {
                    // Listener failures must not break epoch propagation.
                }
            }
        }
        return next;
    }

    subscribe(accountKey: V2AccountKey, listener: (newEpoch: CacheEpoch) => void): () => void {
        let set = this.listeners.get(accountKey);
        if (!set) {
            set = new Set();
            this.listeners.set(accountKey, set);
        }
        set.add(listener);
        return () => {
            set?.delete(listener);
        };
    }
}

export class InMemoryChatV2Repository implements ChatV2Repository {
    private readonly now: () => number;
    private readonly epochBus: InMemoryEpochBus;
    private readonly storageMode: V2RepositoryStorageMode;
    private writeQueue: Promise<unknown> = Promise.resolve();

    // v2_main_messages: sessionKey -> Map<id, row>
    private readonly mainRows = new Map<string, Map<string, SessionMainMessageV2>>();
    // v2_process_messages: turnKey -> Map<id, row>
    private readonly processRows = new Map<string, Map<string, SessionProcessMessageV2>>();
    // v2_session_state: sessionKey -> V2SessionCacheState
    private readonly sessionStates = new Map<string, V2SessionCacheState>();
    // v2_turn_process_state: turnKey -> V2TurnProcessCacheState
    private readonly turnProcessStates = new Map<string, V2TurnProcessCacheState>();
    // v2_reading_position: sessionKey -> V2PersistedReadingPosition
    private readonly readingPositions = new Map<string, V2PersistedReadingPosition>();
    // v2_row_heights: fullKey -> StoredHeightEntry
    private readonly rowHeights = new Map<string, StoredHeightEntry>();

    constructor(options: InMemoryChatV2RepositoryOptions = {}) {
        this.now = options.now ?? (() => Date.now());
        this.epochBus = options.sharedEpochBus ?? new InMemoryEpochBus();
        this.storageMode = options.storageMode ?? 'memory';
    }

    getStorageMode(): V2RepositoryStorageMode {
        return this.storageMode;
    }

    private enqueueWrite<T>(task: () => Promise<T> | T): Promise<T> {
        const run = this.writeQueue.then(() => task(), () => task());
        this.writeQueue = run.catch(() => undefined);
        return run;
    }

    // --- Persistent account-level cacheEpoch & clear barrier ---

    async getCacheEpoch(accountKey: V2AccountKey): Promise<CacheEpoch> {
        return this.epochBus.get(accountKey);
    }

    async clearAllWithEpochBarrier(accountKey: V2AccountKey): Promise<CacheEpoch> {
        return this.enqueueWrite(() => {
            const prefix = `${accountKey}\u0000`;
            for (const key of [...this.mainRows.keys()]) {
                if (key.startsWith(prefix)) this.mainRows.delete(key);
            }
            for (const key of [...this.processRows.keys()]) {
                if (key.startsWith(prefix)) this.processRows.delete(key);
            }
            for (const key of [...this.sessionStates.keys()]) {
                if (key.startsWith(prefix)) this.sessionStates.delete(key);
            }
            for (const key of [...this.turnProcessStates.keys()]) {
                if (key.startsWith(prefix)) this.turnProcessStates.delete(key);
            }
            for (const key of [...this.readingPositions.keys()]) {
                if (key.startsWith(prefix)) this.readingPositions.delete(key);
            }
            for (const [key, entry] of [...this.rowHeights.entries()]) {
                if (entry.accountKey === accountKey) this.rowHeights.delete(key);
            }
            return this.epochBus.increment(accountKey);
        });
    }

    subscribeCacheEpoch(
        accountKey: V2AccountKey,
        listener: (newEpoch: CacheEpoch) => void,
    ): () => void {
        return this.epochBus.subscribe(accountKey, listener);
    }

    async clearSession(
        accountKey: V2AccountKey,
        sessionId: string,
        expectedCacheEpoch?: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<void>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(accountKey);
            if (expectedCacheEpoch !== undefined && expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }
            const sKey = sessionKey(accountKey, sessionId);
            const tPrefix = `${sKey}\u0000`;
            this.mainRows.delete(sKey);
            this.sessionStates.delete(sKey);
            this.readingPositions.delete(sKey);
            for (const key of [...this.processRows.keys()]) {
                if (key.startsWith(tPrefix)) this.processRows.delete(key);
            }
            for (const key of [...this.turnProcessStates.keys()]) {
                if (key.startsWith(tPrefix)) this.turnProcessStates.delete(key);
            }
            for (const [key, entry] of [...this.rowHeights.entries()]) {
                if (entry.accountKey === accountKey && entry.sessionId === sessionId) {
                    this.rowHeights.delete(key);
                }
            }
            return { committed: true, cacheEpoch: currentEpoch, value: undefined };
        });
    }

    // --- Main Stream (Copy-on-Write Atomic Staging — P0-6 / R10) ---

    async upsertMainRowsAtomic(
        params: UpsertMainRowsParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(params.accountKey);
            if (params.expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }

            const sKey = sessionKey(params.accountKey, params.sessionId);
            const existingState = this.sessionStates.get(sKey) ?? null;
            const currentResetState = existingState?.resetState ?? 'ready';
            if (
                params.expectedResetState !== undefined &&
                currentResetState !== params.expectedResetState
            ) {
                return {
                    committed: false,
                    reason: 'reset_state_mismatch',
                    currentEpoch,
                    currentResetState,
                };
            }
            if (
                params.sourceSnapshotChangeSeq !== undefined &&
                existingState &&
                existingState.hasInitializedMainCursor &&
                compareDecimalSeq(
                    params.sourceSnapshotChangeSeq,
                    existingState.appliedChangeCursor,
                ) < 0
            ) {
                return {
                    committed: false,
                    reason: 'stale_snapshot',
                    currentEpoch,
                    currentAppliedCursor: existingState.appliedChangeCursor,
                };
            }

            // Copy-on-Write staging: clone map & compute next state BEFORE mutating live stores!
            const currentMap = this.mainRows.get(sKey);
            const stagedMap = new Map<string, SessionMainMessageV2>(
                currentMap ? [...currentMap.entries()] : [],
            );
            const winningRows: SessionMainMessageV2[] = [];

            for (const incoming of params.rows) {
                // Validate serializability upfront so mid-batch failure leaves zero side effects!
                const clonedIncoming = deepCloneV2(incoming);
                for (const [existingId, existingRow] of stagedMap.entries()) {
                    if (
                        existingRow.mainSeq === clonedIncoming.mainSeq &&
                        existingId !== clonedIncoming.id
                    ) {
                        stagedMap.delete(existingId);
                    }
                }
                const existing = stagedMap.get(clonedIncoming.id);
                if (shouldOverwriteCachedRow(existing, clonedIncoming, params.forceOverwrite)) {
                    stagedMap.set(clonedIncoming.id, clonedIncoming);
                    winningRows.push(deepCloneV2(clonedIncoming));
                } else if (existing) {
                    winningRows.push(deepCloneV2(existing));
                }
            }

            const nextState = applySessionStatePatch(
                existingState,
                params.accountKey,
                params.sessionId,
                params.statePatch,
                this.now(),
            );

            // Atomic commit swap (only reached when ALL rows & state succeeded!)
            this.mainRows.set(sKey, stagedMap);
            this.sessionStates.set(sKey, nextState);

            return {
                committed: true,
                cacheEpoch: currentEpoch,
                value: deepCloneV2(nextState),
                winningRows,
            };
        });
    }

    async evictMainRowsAtomic(
        params: EvictMainRowsParams,
    ): Promise<EpochGuardedWriteResult<{ evictedCount: number; state: V2SessionCacheState | null }>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(params.accountKey);
            if (params.expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }

            const sKey = sessionKey(params.accountKey, params.sessionId);
            const existingState = this.sessionStates.get(sKey) ?? null;
            if (
                params.expectedStateVersion !== undefined &&
                (existingState?.stateVersion ?? 0) !== params.expectedStateVersion
            ) {
                return { committed: false, reason: 'state_version_conflict', currentEpoch };
            }

            const currentMap = this.mainRows.get(sKey);
            const stagedMap = currentMap ? new Map(currentMap) : null;
            let evictedCount = 0;
            if (stagedMap) {
                for (const [id, row] of [...stagedMap.entries()]) {
                    if (row.mainSeq >= params.evictFromSeq && row.mainSeq <= params.evictToSeq) {
                        stagedMap.delete(id);
                        evictedCount += 1;
                    }
                }
            }

            let nextState: V2SessionCacheState | null = null;
            if (existingState) {
                const ts = this.now();
                nextState = applySessionStatePatch(
                    existingState,
                    params.accountKey,
                    params.sessionId,
                    {
                        mainCoverageRanges: subtractMainCoverageRange(
                            existingState.mainCoverageRanges,
                            params.evictFromSeq,
                            params.evictToSeq,
                        ),
                    },
                    ts,
                    { allowStateReplacement: true },
                );
            }

            if (stagedMap) this.mainRows.set(sKey, stagedMap);
            if (nextState) this.sessionStates.set(sKey, nextState);

            return {
                committed: true,
                cacheEpoch: currentEpoch,
                value: {
                    evictedCount,
                    state: nextState ? deepCloneV2(nextState) : null,
                },
            };
        });
    }

    async resetSessionMainCacheAtomic(
        params: ResetSessionMainCacheParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(params.accountKey);
            if (params.expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }

            const sKey = sessionKey(params.accountKey, params.sessionId);
            const existing = this.sessionStates.get(sKey) ?? null;
            if (
                params.expectedStateVersion !== undefined &&
                (existing?.stateVersion ?? 0) !== params.expectedStateVersion
            ) {
                return { committed: false, reason: 'state_version_conflict', currentEpoch };
            }

            const freshMap = new Map<string, SessionMainMessageV2>();
            const winningRows: SessionMainMessageV2[] = [];
            if (params.snapshotRows) {
                for (const row of params.snapshotRows) {
                    const cloned = deepCloneV2(row);
                    freshMap.set(cloned.id, cloned);
                    winningRows.push(deepCloneV2(cloned));
                }
            }

            const nextState = applySessionStatePatch(
                existing,
                params.accountKey,
                params.sessionId,
                {
                    mainCoverageRanges: [],
                    landmarksState: null,
                    ...params.statePatch,
                    resetState: params.resetState,
                },
                this.now(),
                { allowStateReplacement: true },
            );

            this.mainRows.set(sKey, freshMap);
            this.sessionStates.set(sKey, nextState);

            return {
                committed: true,
                cacheEpoch: currentEpoch,
                value: deepCloneV2(nextState),
                winningRows,
            };
        });
    }

    async getSessionState(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2SessionCacheState | null> {
        const state = this.sessionStates.get(sessionKey(accountKey, sessionId));
        return state ? deepCloneV2(state) : null;
    }

    async updateSessionStateAtomic(
        params: UpdateSessionStateParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(params.accountKey);
            if (params.expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }
            const sKey = sessionKey(params.accountKey, params.sessionId);
            const existing = this.sessionStates.get(sKey) ?? null;
            const currentResetState = existing?.resetState ?? 'ready';
            if (
                params.expectedResetState !== undefined &&
                currentResetState !== params.expectedResetState
            ) {
                return {
                    committed: false,
                    reason: 'reset_state_mismatch',
                    currentEpoch,
                    currentResetState,
                };
            }
            const nextState = applySessionStatePatch(
                existing,
                params.accountKey,
                params.sessionId,
                params.patch,
                this.now(),
            );
            this.sessionStates.set(sKey, nextState);
            return {
                committed: true,
                cacheEpoch: currentEpoch,
                value: deepCloneV2(nextState),
            };
        });
    }

    async getMainRowsInRange(
        accountKey: V2AccountKey,
        sessionId: string,
        fromSeq: MainSeq,
        toSeq: MainSeq,
    ): Promise<SessionMainMessageV2[]> {
        const rowMap = this.mainRows.get(sessionKey(accountKey, sessionId));
        if (!rowMap) return [];
        return [...rowMap.values()]
            .filter((r) => r.mainSeq >= fromSeq && r.mainSeq <= toSeq)
            .sort((a, b) => a.mainSeq - b.mainSeq)
            .map(deepCloneV2);
    }

    async getAllMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<SessionMainMessageV2[]> {
        const rowMap = this.mainRows.get(sessionKey(accountKey, sessionId));
        if (!rowMap) return [];
        return [...rowMap.values()]
            .sort((a, b) => a.mainSeq - b.mainSeq)
            .map(deepCloneV2);
    }

    async getMainRowsAroundSeq(
        accountKey: V2AccountKey,
        sessionId: string,
        anchorSeq: MainSeq,
        limit: number,
    ): Promise<LocalMainWindowPage> {
        const sKey = sessionKey(accountKey, sessionId);
        const state = this.sessionStates.get(sKey);
        const coverage = state
            ? resolveCoveringRangeForAnchor(state.mainCoverageRanges, anchorSeq)
            : null;
        if (!coverage) {
            return {
                rows: [],
                coverageRange: null,
                hasMoreOlderInCoverage: false,
                hasMoreNewerInCoverage: false,
            };
        }
        const rowsInCoverage = await this.getMainRowsInRange(
            accountKey,
            sessionId,
            Math.max(1, coverage.coveredFromSeq),
            Math.max(1, coverage.coveredToSeq),
        );
        return buildLocalMainWindowAroundSeq(rowsInCoverage, coverage, anchorSeq, limit);
    }

    async getLatestMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
        limit: number,
    ): Promise<LocalMainWindowPage> {
        const sKey = sessionKey(accountKey, sessionId);
        const state = this.sessionStates.get(sKey);
        const ranges = state?.mainCoverageRanges ?? [];
        const latestRange = ranges.length > 0 ? ranges[ranges.length - 1] : null;
        if (!latestRange || latestRange.coveredToSeq === 0) {
            return {
                rows: [],
                coverageRange: null,
                hasMoreOlderInCoverage: false,
                hasMoreNewerInCoverage: false,
            };
        }
        const rowsInCoverage = await this.getMainRowsInRange(
            accountKey,
            sessionId,
            Math.max(1, latestRange.coveredFromSeq),
            latestRange.coveredToSeq,
        );
        return buildLocalLatestMainWindow(rowsInCoverage, latestRange, limit);
    }

    async getMainRowById(
        accountKey: V2AccountKey,
        sessionId: string,
        id: string,
    ): Promise<SessionMainMessageV2 | null> {
        const row = this.mainRows.get(sessionKey(accountKey, sessionId))?.get(id);
        return row ? deepCloneV2(row) : null;
    }

    async getKnownMainIds(accountKey: V2AccountKey, sessionId: string): Promise<string[]> {
        const rowMap = this.mainRows.get(sessionKey(accountKey, sessionId));
        if (!rowMap) return [];
        return [...rowMap.keys()];
    }

    // --- Process Stream (Copy-on-Write Atomic Staging) ---

    async upsertProcessRowsAtomic(
        params: UpsertProcessRowsParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(params.accountKey);
            if (params.expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }

            const tKey = turnKey(params.accountKey, params.sessionId, params.turnId);
            const existingState = this.turnProcessStates.get(tKey) ?? null;
            const currentResetState = existingState?.resetState ?? 'ready';
            if (
                params.expectedResetState !== undefined &&
                currentResetState !== params.expectedResetState
            ) {
                return {
                    committed: false,
                    reason: 'reset_state_mismatch',
                    currentEpoch,
                    currentResetState,
                };
            }
            if (
                params.sourceSnapshotChangeSeq !== undefined &&
                existingState &&
                existingState.hasInitializedCursor &&
                compareDecimalSeq(
                    params.sourceSnapshotChangeSeq,
                    existingState.appliedChangeCursor,
                ) < 0
            ) {
                return {
                    committed: false,
                    reason: 'stale_snapshot',
                    currentEpoch,
                    currentAppliedCursor: existingState.appliedChangeCursor,
                };
            }

            const currentMap = this.processRows.get(tKey);
            const stagedMap = new Map<string, SessionProcessMessageV2>(
                currentMap ? [...currentMap.entries()] : [],
            );
            const winningRows: SessionProcessMessageV2[] = [];

            for (const incoming of params.rows) {
                const clonedIncoming = deepCloneV2(incoming);
                for (const [existingId, existingRow] of stagedMap.entries()) {
                    if (
                        existingRow.processSeq === clonedIncoming.processSeq &&
                        existingId !== clonedIncoming.id
                    ) {
                        stagedMap.delete(existingId);
                    }
                }
                const existing = stagedMap.get(clonedIncoming.id);
                if (shouldOverwriteCachedRow(existing, clonedIncoming, params.forceOverwrite)) {
                    stagedMap.set(clonedIncoming.id, clonedIncoming);
                    winningRows.push(deepCloneV2(clonedIncoming));
                } else if (existing) {
                    winningRows.push(deepCloneV2(existing));
                }
            }

            const nextState = applyTurnProcessStatePatch(
                existingState,
                params.accountKey,
                params.sessionId,
                params.turnId,
                params.statePatch,
                this.now(),
            );

            this.processRows.set(tKey, stagedMap);
            this.turnProcessStates.set(tKey, nextState);

            return {
                committed: true,
                cacheEpoch: currentEpoch,
                value: deepCloneV2(nextState),
                winningRows,
            };
        });
    }

    async evictProcessRowsAtomic(
        params: EvictProcessRowsParams,
    ): Promise<
        EpochGuardedWriteResult<{ evictedCount: number; state: V2TurnProcessCacheState | null }>
    > {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(params.accountKey);
            if (params.expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }

            const tKey = turnKey(params.accountKey, params.sessionId, params.turnId);
            const existing = this.turnProcessStates.get(tKey) ?? null;
            if (
                params.expectedStateVersion !== undefined &&
                (existing?.stateVersion ?? 0) !== params.expectedStateVersion
            ) {
                return { committed: false, reason: 'state_version_conflict', currentEpoch };
            }

            const currentMap = this.processRows.get(tKey);
            const stagedMap = currentMap ? new Map(currentMap) : null;
            let evictedCount = 0;
            if (stagedMap) {
                for (const [id, row] of [...stagedMap.entries()]) {
                    if (
                        row.processSeq >= params.evictFromProcessSeq &&
                        row.processSeq <= params.evictToProcessSeq
                    ) {
                        stagedMap.delete(id);
                        evictedCount += 1;
                    }
                }
            }

            let nextState: V2TurnProcessCacheState | null = null;
            if (existing) {
                nextState = applyTurnProcessStatePatch(
                    existing,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                    {
                        coverageRanges: subtractProcessCoverageRange(
                            existing.coverageRanges,
                            params.evictFromProcessSeq,
                            params.evictToProcessSeq,
                        ),
                    },
                    this.now(),
                    { allowStateReplacement: true },
                );
            }

            if (stagedMap) this.processRows.set(tKey, stagedMap);
            if (nextState) this.turnProcessStates.set(tKey, nextState);

            return {
                committed: true,
                cacheEpoch: currentEpoch,
                value: {
                    evictedCount,
                    state: nextState ? deepCloneV2(nextState) : null,
                },
            };
        });
    }

    async resetTurnProcessCacheAtomic(
        params: ResetTurnProcessCacheParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(params.accountKey);
            if (params.expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }

            const tKey = turnKey(params.accountKey, params.sessionId, params.turnId);
            const existing = this.turnProcessStates.get(tKey) ?? null;
            if (
                params.expectedStateVersion !== undefined &&
                (existing?.stateVersion ?? 0) !== params.expectedStateVersion
            ) {
                return { committed: false, reason: 'state_version_conflict', currentEpoch };
            }

            const freshMap = new Map<string, SessionProcessMessageV2>();
            const winningRows: SessionProcessMessageV2[] = [];
            if (params.snapshotRows) {
                for (const row of params.snapshotRows) {
                    const cloned = deepCloneV2(row);
                    freshMap.set(cloned.id, cloned);
                    winningRows.push(deepCloneV2(cloned));
                }
            }

            const nextState = applyTurnProcessStatePatch(
                existing,
                params.accountKey,
                params.sessionId,
                params.turnId,
                {
                    coverageRanges: [],
                    placements: [],
                    ...params.statePatch,
                    resetState: params.resetState,
                },
                this.now(),
                { allowStateReplacement: true },
            );

            this.processRows.set(tKey, freshMap);
            this.turnProcessStates.set(tKey, nextState);

            return {
                committed: true,
                cacheEpoch: currentEpoch,
                value: deepCloneV2(nextState),
                winningRows,
            };
        });
    }

    async getTurnProcessState(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
    ): Promise<V2TurnProcessCacheState | null> {
        const state = this.turnProcessStates.get(turnKey(accountKey, sessionId, turnId));
        return state ? deepCloneV2(state) : null;
    }

    async getAllSessionTurnProcessStates(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2TurnProcessCacheState[]> {
        const prefix = `${sessionKey(accountKey, sessionId)}\u0000`;
        const states: V2TurnProcessCacheState[] = [];
        for (const [k, v] of this.turnProcessStates.entries()) {
            if (k.startsWith(prefix)) {
                states.push(deepCloneV2(v));
            }
        }
        return states;
    }

    async getProcessRows(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        range?: { fromProcessSeq: ProcessSeq; toProcessSeq: ProcessSeq },
    ): Promise<SessionProcessMessageV2[]> {
        const rowMap = this.processRows.get(turnKey(accountKey, sessionId, turnId));
        if (!rowMap) return [];
        let rows = [...rowMap.values()];
        if (range) {
            rows = rows.filter(
                (r) =>
                    r.processSeq >= range.fromProcessSeq && r.processSeq <= range.toProcessSeq,
            );
        }
        return rows.sort((a, b) => a.processSeq - b.processSeq).map(deepCloneV2);
    }

    async getProcessRowsWindow(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        options: { mode: 'latest' | 'before_seq' | 'after_seq'; seq?: ProcessSeq; limit: number },
    ): Promise<LocalProcessWindowPage> {
        const all = await this.getProcessRows(accountKey, sessionId, turnId);
        const limit = Math.max(1, options.limit);
        if (all.length === 0) {
            return { rows: [], hasMoreOlderInCache: false, hasMoreNewerInCache: false };
        }
        if (options.mode === 'latest') {
            const start = Math.max(0, all.length - limit);
            return {
                rows: all.slice(start),
                hasMoreOlderInCache: start > 0,
                hasMoreNewerInCache: false,
            };
        }
        if (options.mode === 'before_seq') {
            const seq = options.seq ?? Number.MAX_SAFE_INTEGER;
            const filtered = all.filter((r) => r.processSeq < seq);
            const start = Math.max(0, filtered.length - limit);
            return {
                rows: filtered.slice(start),
                hasMoreOlderInCache: start > 0,
                hasMoreNewerInCache: all.some((r) => r.processSeq >= seq),
            };
        }
        const seq = options.seq ?? 0;
        const filtered = all.filter((r) => r.processSeq > seq);
        return {
            rows: filtered.slice(0, limit),
            hasMoreOlderInCache: all.some((r) => r.processSeq <= seq),
            hasMoreNewerInCache: filtered.length > limit,
        };
    }

    // --- Reading Position ---

    async getReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2PersistedReadingPosition | null> {
        const pos = this.readingPositions.get(sessionKey(accountKey, sessionId));
        return pos ? deepCloneV2(pos) : null;
    }

    async saveReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        position: V2PersistedReadingPosition,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<V2PersistedReadingPosition>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(accountKey);
            if (expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }
            const cloned = deepCloneV2(position);
            this.readingPositions.set(sessionKey(accountKey, sessionId), cloned);
            return { committed: true, cacheEpoch: currentEpoch, value: deepCloneV2(cloned) };
        });
    }

    async clearReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        expectedCacheEpoch?: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<void>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(accountKey);
            if (expectedCacheEpoch !== undefined && expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }
            this.readingPositions.delete(sessionKey(accountKey, sessionId));
            return { committed: true, cacheEpoch: currentEpoch, value: undefined };
        });
    }

    // --- Row Heights (Copy-on-Write Atomic Batch) ---

    async getRowHeights(keys: readonly RowHeightCacheKey[]): Promise<Map<string, number>> {
        const result = new Map<string, number>();
        for (const key of keys) {
            const fullKey = formatHeightKey(key);
            const entry = this.rowHeights.get(fullKey);
            if (entry !== undefined) {
                result.set(fullKey, entry.height);
            }
        }
        return result;
    }

    async getSessionRowHeights(
        accountKey: V2AccountKey,
        sessionId: string,
        layoutFilter: V2RowHeightLayoutFilter,
    ): Promise<Map<string, number>> {
        const sig = formatLayoutSignature(layoutFilter);
        const result = new Map<string, number>();
        for (const entry of this.rowHeights.values()) {
            if (
                entry.accountKey === accountKey &&
                entry.sessionId === sessionId &&
                entry.layoutSignature === sig
            ) {
                result.set(entry.fullKey, entry.height);
            }
        }
        return result;
    }

    async upsertRowHeights(
        records: readonly V2RowHeightWriteEntry[],
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<number>> {
        if (records.length === 0) {
            return { committed: true, cacheEpoch: expectedCacheEpoch, value: 0 };
        }
        const accountKey = records[0].key.accountKey;
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(accountKey);
            if (expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }
            const ts = this.now();
            const stagedEntries: StoredHeightEntry[] = [];
            for (const rec of records) {
                if (rec.key.accountKey !== accountKey) {
                    throw new Error('upsertRowHeights batch must belong to a single accountKey');
                }
                stagedEntries.push({
                    accountKey: rec.key.accountKey,
                    sessionId: rec.key.sessionId,
                    layoutSignature: formatLayoutSignature(rec.key),
                    fullKey: formatHeightKey(rec.key),
                    height: rec.height,
                    measuredAt: rec.measuredAt ?? ts,
                });
            }
            for (const entry of stagedEntries) {
                this.rowHeights.set(entry.fullKey, entry);
            }
            return { committed: true, cacheEpoch: currentEpoch, value: stagedEntries.length };
        });
    }

    async pruneRowHeightsForSession(
        accountKey: V2AccountKey,
        sessionId: string,
        maxEntries: number,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<number>> {
        return this.enqueueWrite(() => {
            const currentEpoch = this.epochBus.get(accountKey);
            if (expectedCacheEpoch !== currentEpoch) {
                return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
            }
            const matching = [...this.rowHeights.values()]
                .filter((e) => e.accountKey === accountKey && e.sessionId === sessionId)
                .sort((a, b) => b.measuredAt - a.measuredAt);

            let pruned = 0;
            const keep = Math.max(0, maxEntries);
            for (let i = keep; i < matching.length; i++) {
                this.rowHeights.delete(matching[i].fullKey);
                pruned += 1;
            }
            return { committed: true, cacheEpoch: currentEpoch, value: pruned };
        });
    }
}
