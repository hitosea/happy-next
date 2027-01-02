/**
 * Native SQLite Implementation of `ChatV2Repository` based on `expo-sqlite` (Phase 1, Rev 2.1).
 *
 * - Strictly isolated database (`happy-chat-v2-cache.db`) and `v2_*` tables (never touches v1).
 * - Uses `WAL`, `busy_timeout`, `withExclusiveTransactionAsync`, and timeout-safe ownership tokens:
 *   When a write times out, its `WriteAttempt` is immediately marked `timedOut = true` and the
 *   `activeWriteGeneration` is bumped; the `GuardedSQLiteExecutor` checks ownership BEFORE & AFTER
 *   every SQL statement AND right before commit, throwing `WriteAttemptAbortedError` so SQLite rolls
 *   back any late-waking timed-out write or `clearAllWithEpochBarrier` (P0-7 / R12).
 * - Enforces monotonic same-epoch arbitration (P0-6 / R11), snapshot freshness/resetState guards (P0-1),
 *   and bounded SQL `LIMIT` queries (P1-1).
 */

import * as SQLite from 'expo-sqlite';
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
    deepCloneV2,
    formatHeightKey,
    formatLayoutSignature,
    resolveCoveringRangeForAnchor,
    shouldOverwriteCachedRow,
    subtractMainCoverageRange,
    subtractProcessCoverageRange,
} from './v2Repository.types';

export const V2_SQLITE_DATABASE_NAME = 'happy-chat-v2-cache.db';

export const V2_SQLITE_TABLES = {
    MAIN_MESSAGES: 'v2_main_messages',
    PROCESS_MESSAGES: 'v2_process_messages',
    SESSION_STATE: 'v2_session_state',
    TURN_PROCESS_STATE: 'v2_turn_process_state',
    READING_POSITION: 'v2_reading_position',
    ROW_HEIGHTS: 'v2_row_heights',
    ACCOUNT_META: 'v2_account_meta',
} as const;

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_WRITE_TIMEOUT_MS = 15_000;

export class WriteAttemptAbortedError extends Error {
    constructor(message = 'SQLite write attempt aborted after timeout or ownership loss') {
        super(message);
        this.name = 'WriteAttemptAbortedError';
    }
}

export type SQLiteWriteTimeoutOutcome = 'aborted' | 'outcome_unknown';
export type SQLiteWriteAttemptPhase = 'pending' | 'executing' | 'committing' | 'settled';

export class SQLiteWriteTimeoutError extends Error {
    readonly outcome: SQLiteWriteTimeoutOutcome;
    readonly phase: SQLiteWriteAttemptPhase;
    readonly isClearOperation: boolean;

    constructor(
        message: string,
        outcome: SQLiteWriteTimeoutOutcome,
        phase: SQLiteWriteAttemptPhase,
        isClearOperation: boolean,
    ) {
        super(message);
        this.name = 'SQLiteWriteTimeoutError';
        this.outcome = outcome;
        this.phase = phase;
        this.isClearOperation = isClearOperation;
    }
}

export type SQLiteExecutorLike = Pick<
    SQLite.SQLiteDatabase,
    'execAsync' | 'runAsync' | 'getFirstAsync' | 'getAllAsync'
>;

export interface SQLiteDatabaseLike extends SQLiteExecutorLike {
    withExclusiveTransactionAsync(task: (txn: SQLiteExecutorLike) => Promise<void>): Promise<void>;
}

export interface SQLiteChatV2RepositoryOptions {
    dbName?: string;
    openDatabase?: (name: string) => Promise<SQLiteDatabaseLike>;
    writeTimeoutMs?: number;
    now?: () => number;
}

interface WriteAttempt {
    readonly id: number;
    readonly generation: number;
    readonly clearAccountKey?: V2AccountKey;
    phase: SQLiteWriteAttemptPhase;
    timedOut: boolean;
}

type AccountMetaRow = {
    account_key: string;
    cache_epoch: number;
    updated_at: number;
};

type MainMessageDbRow = {
    id: string;
    main_seq: number;
    row_revision: number;
    change_seq: string;
    row_json: string;
};

type ProcessMessageDbRow = {
    id: string;
    process_seq: number;
    row_revision: number;
    change_seq: string;
    row_json: string;
};

type StateJsonRow = {
    state_json: string;
};

type ReadingPositionDbRow = {
    position_json: string;
};

type RowHeightDbRow = {
    full_key: string;
    height: number;
    measured_at: number;
};

export class SQLiteChatV2Repository implements ChatV2Repository {
    private readonly dbName: string;
    private readonly openDatabase: (name: string) => Promise<SQLiteDatabaseLike>;
    private readonly writeTimeoutMs: number;
    private readonly now: () => number;
    private readonly listeners = new Map<V2AccountKey, Set<(newEpoch: CacheEpoch) => void>>();

    private dbPromise: Promise<SQLiteDatabaseLike> | null = null;
    private writeQueue: Promise<unknown> = Promise.resolve();
    /** Quarantines subsequent writes whenever an irreversible COMMIT phase times out (`outcome_unknown`, S4). */
    private quarantineBarrier: Promise<void> = Promise.resolve();
    private readonly lastNotifiedEpochByAccount = new Map<V2AccountKey, CacheEpoch>();
    private nextAttemptId = 1;
    /** Bumped on every timeout so any timed-out transaction loses commit authority immediately (P0-7 / R12). */
    private activeWriteGeneration = 1;

    constructor(options: SQLiteChatV2RepositoryOptions = {}) {
        this.dbName = options.dbName ?? V2_SQLITE_DATABASE_NAME;
        this.openDatabase =
            options.openDatabase ??
            ((name) => SQLite.openDatabaseAsync(name) as Promise<SQLiteDatabaseLike>);
        this.writeTimeoutMs = options.writeTimeoutMs ?? SQLITE_WRITE_TIMEOUT_MS;
        this.now = options.now ?? (() => Date.now());
    }

    getStorageMode(): V2RepositoryStorageMode {
        return 'sqlite';
    }

    private assertAttemptActive(attempt: WriteAttempt): void {
        if (attempt.timedOut || attempt.generation !== this.activeWriteGeneration) {
            throw new WriteAttemptAbortedError(
                `SQLite write attempt #${attempt.id} lost ownership (timedOut=${attempt.timedOut})`,
            );
        }
    }

    private createGuardedExecutor(
        rawTxn: SQLiteExecutorLike,
        attempt: WriteAttempt,
    ): SQLiteExecutorLike {
        const assertActive = () => this.assertAttemptActive(attempt);
        return {
            execAsync: async (source: string) => {
                assertActive();
                const res = await rawTxn.execAsync(source);
                assertActive();
                return res;
            },
            runAsync: async (source: string, ...params: unknown[]) => {
                assertActive();
                const res = await (
                    rawTxn.runAsync as (s: string, ...p: unknown[]) => Promise<SQLite.SQLiteRunResult>
                )(source, ...params);
                assertActive();
                return res;
            },
            getFirstAsync: async <T,>(source: string, ...params: unknown[]) => {
                assertActive();
                const res = await (
                    rawTxn.getFirstAsync as (s: string, ...p: unknown[]) => Promise<T | null>
                )(source, ...params);
                assertActive();
                return res;
            },
            getAllAsync: async <T,>(source: string, ...params: unknown[]) => {
                assertActive();
                const res = await (
                    rawTxn.getAllAsync as (s: string, ...p: unknown[]) => Promise<T[]>
                )(source, ...params);
                assertActive();
                return res;
            },
        };
    }

    private async db(): Promise<SQLiteDatabaseLike> {
        if (!this.dbPromise) {
            let initPromise: Promise<SQLiteDatabaseLike> | null = null;
            initPromise = this.openDatabase(this.dbName)
                .then(async (db) => {
                    await db.execAsync(`
                        PRAGMA journal_mode = WAL;
                        PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};

                        CREATE TABLE IF NOT EXISTS ${V2_SQLITE_TABLES.ACCOUNT_META} (
                            account_key TEXT NOT NULL PRIMARY KEY,
                            cache_epoch INTEGER NOT NULL DEFAULT 1,
                            updated_at INTEGER NOT NULL
                        );

                        CREATE TABLE IF NOT EXISTS ${V2_SQLITE_TABLES.MAIN_MESSAGES} (
                            account_key TEXT NOT NULL,
                            session_id TEXT NOT NULL,
                            id TEXT NOT NULL,
                            main_seq INTEGER NOT NULL,
                            row_revision INTEGER NOT NULL,
                            change_seq TEXT NOT NULL,
                            row_json TEXT NOT NULL,
                            updated_at INTEGER NOT NULL,
                            PRIMARY KEY (account_key, session_id, id)
                        );
                        CREATE UNIQUE INDEX IF NOT EXISTS idx_v2_main_session_seq
                            ON ${V2_SQLITE_TABLES.MAIN_MESSAGES}(account_key, session_id, main_seq);

                        CREATE TABLE IF NOT EXISTS ${V2_SQLITE_TABLES.PROCESS_MESSAGES} (
                            account_key TEXT NOT NULL,
                            session_id TEXT NOT NULL,
                            turn_id TEXT NOT NULL,
                            id TEXT NOT NULL,
                            process_seq INTEGER NOT NULL,
                            row_revision INTEGER NOT NULL,
                            change_seq TEXT NOT NULL,
                            row_json TEXT NOT NULL,
                            updated_at INTEGER NOT NULL,
                            PRIMARY KEY (account_key, session_id, turn_id, id)
                        );
                        CREATE UNIQUE INDEX IF NOT EXISTS idx_v2_process_turn_seq
                            ON ${V2_SQLITE_TABLES.PROCESS_MESSAGES}(account_key, session_id, turn_id, process_seq);

                        CREATE TABLE IF NOT EXISTS ${V2_SQLITE_TABLES.SESSION_STATE} (
                            account_key TEXT NOT NULL,
                            session_id TEXT NOT NULL,
                            state_json TEXT NOT NULL,
                            updated_at INTEGER NOT NULL,
                            PRIMARY KEY (account_key, session_id)
                        );

                        CREATE TABLE IF NOT EXISTS ${V2_SQLITE_TABLES.TURN_PROCESS_STATE} (
                            account_key TEXT NOT NULL,
                            session_id TEXT NOT NULL,
                            turn_id TEXT NOT NULL,
                            state_json TEXT NOT NULL,
                            updated_at INTEGER NOT NULL,
                            PRIMARY KEY (account_key, session_id, turn_id)
                        );

                        CREATE TABLE IF NOT EXISTS ${V2_SQLITE_TABLES.READING_POSITION} (
                            account_key TEXT NOT NULL,
                            session_id TEXT NOT NULL,
                            position_json TEXT NOT NULL,
                            saved_at INTEGER NOT NULL,
                            PRIMARY KEY (account_key, session_id)
                        );

                        CREATE TABLE IF NOT EXISTS ${V2_SQLITE_TABLES.ROW_HEIGHTS} (
                            full_key TEXT NOT NULL PRIMARY KEY,
                            account_key TEXT NOT NULL,
                            session_id TEXT NOT NULL,
                            layout_signature TEXT NOT NULL,
                            height REAL NOT NULL,
                            measured_at INTEGER NOT NULL
                        );
                        CREATE INDEX IF NOT EXISTS idx_v2_row_heights_session_layout
                            ON ${V2_SQLITE_TABLES.ROW_HEIGHTS}(account_key, session_id, layout_signature);
                        CREATE INDEX IF NOT EXISTS idx_v2_row_heights_session_measured
                            ON ${V2_SQLITE_TABLES.ROW_HEIGHTS}(account_key, session_id, measured_at DESC);
                    `);
                    return db;
                })
                .catch((error) => {
                    if (this.dbPromise === initPromise) {
                        this.dbPromise = null;
                    }
                    throw error;
                });
            this.dbPromise = initPromise;
        }
        return this.dbPromise;
    }

    /**
     * Waits until any in-flight `outcome_unknown` COMMIT-phase recovery barrier settles (S4).
     */
    async waitForRecovery(): Promise<void> {
        await this.quarantineBarrier;
    }

    /**
     * Reconciles durable SQLite state & emits any missed epoch notifications after an
     * irreversible COMMIT-phase timeout (`outcome_unknown`) eventually settles (S4).
     */
    private async reconcileUnknownOutcome(attempt: WriteAttempt): Promise<void> {
        try {
            const db = await this.db();
            const accountsToCheck = new Set<V2AccountKey>(this.listeners.keys());
            if (attempt.clearAccountKey) {
                accountsToCheck.add(attempt.clearAccountKey);
            }
            for (const accountKey of accountsToCheck) {
                const persistedEpoch = await this.readEpochInTxn(db, accountKey);
                const lastNotified = this.lastNotifiedEpochByAccount.get(accountKey) ?? 1;
                if (persistedEpoch > lastNotified) {
                    this.notifyEpochListeners(accountKey, persistedEpoch);
                }
            }
        } catch {
            // Re-read errors during recovery do not crash background settlement;
            // next explicit operation will re-probe SQLite state.
        }
    }

    /**
     * Timeout-safe serialized write queue (P0-7 / R12 / S4):
     * - Distinguishes cancellable phases (`pending` / `executing`) from irreversible COMMIT (`committing` / `settled`).
     * - If timeout fires in `pending` / `executing`: revokes ownership (`attempt.timedOut = true`,
     *   `activeWriteGeneration++`) so `GuardedSQLiteExecutor` throws `WriteAttemptAbortedError` and SQLite rolls back.
     * - If timeout fires in `committing` / `settled`: rejects caller with `SQLiteWriteTimeoutError('outcome_unknown')`
     *   AND quarantines `this.writeQueue` behind `taskPromise` settlement + durable `cache_epoch` reconciliation so
     *   no subsequent write can interleave before COMMIT settles and any late committed `clearAllWithEpochBarrier`
     *   is guaranteed to emit its epoch notification!
     */
    private enqueueWrite<T>(
        fn: (attempt: WriteAttempt) => Promise<T>,
        options?: { clearAccountKey?: V2AccountKey },
    ): Promise<T> {
        let releaseQueue!: () => void;
        const queueGate = new Promise<void>((resolve) => {
            releaseQueue = resolve;
        });

        const executeWithTimeout = (): Promise<T> => {
            const attempt: WriteAttempt = {
                id: this.nextAttemptId++,
                generation: this.activeWriteGeneration,
                clearAccountKey: options?.clearAccountKey,
                phase: 'pending',
                timedOut: false,
            };
            let timer: ReturnType<typeof setTimeout> | null = null;
            let callerSettled = false;

            const taskPromise = fn(attempt);
            taskPromise.catch(() => {});

            const resultPromise = new Promise<T>((resolve, reject) => {
                taskPromise.then(
                    (value) => {
                        if (timer !== null) {
                            clearTimeout(timer);
                            timer = null;
                        }
                        if (!callerSettled) {
                            callerSettled = true;
                            releaseQueue();
                            resolve(value);
                        }
                    },
                    (err) => {
                        if (timer !== null) {
                            clearTimeout(timer);
                            timer = null;
                        }
                        if (!callerSettled) {
                            callerSettled = true;
                            releaseQueue();
                            reject(err);
                        }
                    },
                );

                timer = setTimeout(() => {
                    if (callerSettled) return;
                    callerSettled = true;
                    attempt.timedOut = true;
                    this.activeWriteGeneration += 1;
                    const phaseAtTimeout = attempt.phase;
                    const isUnknownOutcome =
                        phaseAtTimeout === 'committing' || phaseAtTimeout === 'settled';
                    const outcome: SQLiteWriteTimeoutOutcome = isUnknownOutcome
                        ? 'outcome_unknown'
                        : 'aborted';

                    if (isUnknownOutcome) {
                        // S4: COMMIT already started — quarantine writeQueue until underlying COMMIT
                        // truly finishes and durable cache_epoch is reconciled & notified!
                        const recoveryPromise = taskPromise
                            .then(
                                () => undefined,
                                () => undefined,
                            )
                            .then(() => this.reconcileUnknownOutcome(attempt))
                            .finally(() => {
                                releaseQueue();
                            });
                        this.quarantineBarrier = this.quarantineBarrier
                            .then(() => recoveryPromise)
                            .catch(() => undefined);
                    } else {
                        // Cancellable phase: GuardedSQLiteExecutor will roll back the timed-out tx.
                        releaseQueue();
                    }

                    reject(
                        new SQLiteWriteTimeoutError(
                            `SQLite v2 repository write timed out after ${this.writeTimeoutMs}ms (outcome=${outcome}, phase=${phaseAtTimeout})`,
                            outcome,
                            phaseAtTimeout,
                            Boolean(options?.clearAccountKey),
                        ),
                    );
                }, this.writeTimeoutMs);
            });

            return resultPromise;
        };

        const run = this.writeQueue.then(executeWithTimeout, executeWithTimeout);
        this.writeQueue = run.then(
            () => queueGate,
            () => queueGate,
        );
        return run;
    }

    private async runExclusiveWriteTransaction(
        db: SQLiteDatabaseLike,
        attempt: WriteAttempt,
        task: (txn: SQLiteExecutorLike) => Promise<void>,
    ): Promise<void> {
        this.assertAttemptActive(attempt);
        await db.withExclusiveTransactionAsync(async (rawTxn) => {
            // Re-check ownership immediately upon entering exclusive transaction (catches pre-lock hangs!)
            this.assertAttemptActive(attempt);
            attempt.phase = 'executing';
            const guardedTxn = this.createGuardedExecutor(rawTxn, attempt);
            await guardedTxn.execAsync(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
            await task(guardedTxn);
            // Final cancellable ownership check immediately BEFORE returning (which initiates SQLite COMMIT!)
            this.assertAttemptActive(attempt);
            attempt.phase = 'committing';
        });
        attempt.phase = 'settled';
    }

    private async readEpochInTxn(
        txn: SQLiteExecutorLike,
        accountKey: V2AccountKey,
    ): Promise<CacheEpoch> {
        const row = await txn.getFirstAsync<AccountMetaRow>(
            `SELECT account_key, cache_epoch, updated_at FROM ${V2_SQLITE_TABLES.ACCOUNT_META} WHERE account_key = ?`,
            accountKey,
        );
        return row?.cache_epoch ?? 1;
    }

    private notifyEpochListeners(accountKey: V2AccountKey, newEpoch: CacheEpoch): void {
        const prevNotified = this.lastNotifiedEpochByAccount.get(accountKey) ?? 1;
        if (newEpoch <= prevNotified) {
            return;
        }
        this.lastNotifiedEpochByAccount.set(accountKey, newEpoch);
        const set = this.listeners.get(accountKey);
        if (!set) return;
        for (const listener of [...set]) {
            try {
                listener(newEpoch);
            } catch {
                // Listener exceptions must not disrupt other subscribers.
            }
        }
    }

    // --- Persistent account-level cacheEpoch & clear barrier ---

    async getCacheEpoch(accountKey: V2AccountKey): Promise<CacheEpoch> {
        await this.quarantineBarrier;
        const db = await this.db();
        return this.readEpochInTxn(db, accountKey);
    }

    async clearAllWithEpochBarrier(accountKey: V2AccountKey): Promise<CacheEpoch> {
        return this.enqueueWrite(
            async (attempt) => {
                const db = await this.db();
                let nextEpoch = 2;
                await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                    const currentEpoch = await this.readEpochInTxn(txn, accountKey);
                    nextEpoch = currentEpoch + 1;
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES} WHERE account_key = ?`,
                        accountKey,
                    );
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES} WHERE account_key = ?`,
                        accountKey,
                    );
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.SESSION_STATE} WHERE account_key = ?`,
                        accountKey,
                    );
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE} WHERE account_key = ?`,
                        accountKey,
                    );
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.READING_POSITION} WHERE account_key = ?`,
                        accountKey,
                    );
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS} WHERE account_key = ?`,
                        accountKey,
                    );
                    await txn.runAsync(
                        `INSERT INTO ${V2_SQLITE_TABLES.ACCOUNT_META} (account_key, cache_epoch, updated_at)
                     VALUES (?, ?, ?)
                     ON CONFLICT(account_key) DO UPDATE SET
                         cache_epoch = excluded.cache_epoch,
                         updated_at = excluded.updated_at`,
                        accountKey,
                        nextEpoch,
                        this.now(),
                    );
                });
                // COMMIT succeeded! Notify listeners even if caller timed out right after COMMIT;
                // deduplication inside `notifyEpochListeners` ensures at most 1 notification per epoch!
                this.notifyEpochListeners(accountKey, nextEpoch);
                return nextEpoch;
            },
            { clearAccountKey: accountKey },
        );
    }

    subscribeCacheEpoch(
        accountKey: V2AccountKey,
        listener: (newEpoch: CacheEpoch) => void,
    ): () => void {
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

    async clearSession(
        accountKey: V2AccountKey,
        sessionId: string,
        expectedCacheEpoch?: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<void>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<void> = {
                committed: true,
                cacheEpoch: expectedCacheEpoch ?? 1,
                value: undefined,
            };
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, accountKey);
                if (expectedCacheEpoch !== undefined && expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES} WHERE account_key = ? AND session_id = ?`,
                    accountKey,
                    sessionId,
                );
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES} WHERE account_key = ? AND session_id = ?`,
                    accountKey,
                    sessionId,
                );
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.SESSION_STATE} WHERE account_key = ? AND session_id = ?`,
                    accountKey,
                    sessionId,
                );
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE} WHERE account_key = ? AND session_id = ?`,
                    accountKey,
                    sessionId,
                );
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.READING_POSITION} WHERE account_key = ? AND session_id = ?`,
                    accountKey,
                    sessionId,
                );
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS} WHERE account_key = ? AND session_id = ?`,
                    accountKey,
                    sessionId,
                );
                result = { committed: true, cacheEpoch: currentEpoch, value: undefined };
            });
            return result;
        });
    }

    // --- Main Stream ---

    async upsertMainRowsAtomic(
        params: UpsertMainRowsParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2> | null =
                null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, params.accountKey);
                if (params.expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }

                const existingStateRow = await txn.getFirstAsync<StateJsonRow>(
                    `SELECT state_json FROM ${V2_SQLITE_TABLES.SESSION_STATE}
                     WHERE account_key = ? AND session_id = ?`,
                    params.accountKey,
                    params.sessionId,
                );
                const existingState = existingStateRow
                    ? (JSON.parse(existingStateRow.state_json) as V2SessionCacheState)
                    : null;

                const currentResetState = existingState?.resetState ?? 'ready';
                if (
                    params.expectedResetState !== undefined &&
                    currentResetState !== params.expectedResetState
                ) {
                    result = {
                        committed: false,
                        reason: 'reset_state_mismatch',
                        currentEpoch,
                        currentResetState,
                    };
                    return;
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
                    result = {
                        committed: false,
                        reason: 'stale_snapshot',
                        currentEpoch,
                        currentAppliedCursor: existingState.appliedChangeCursor,
                    };
                    return;
                }

                const winningRows: SessionMainMessageV2[] = [];
                for (const incoming of params.rows) {
                    const serialized = JSON.stringify(incoming);
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                         WHERE account_key = ? AND session_id = ? AND main_seq = ? AND id != ?`,
                        params.accountKey,
                        params.sessionId,
                        incoming.mainSeq,
                        incoming.id,
                    );
                    const existing = await txn.getFirstAsync<MainMessageDbRow>(
                        `SELECT id, main_seq, row_revision, change_seq, row_json
                         FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                         WHERE account_key = ? AND session_id = ? AND id = ?`,
                        params.accountKey,
                        params.sessionId,
                        incoming.id,
                    );
                    const existingMeta = existing
                        ? { rowRevision: existing.row_revision, changeSeq: existing.change_seq }
                        : undefined;
                    if (shouldOverwriteCachedRow(existingMeta, incoming, params.forceOverwrite)) {
                        await txn.runAsync(
                            `INSERT INTO ${V2_SQLITE_TABLES.MAIN_MESSAGES} (
                                account_key, session_id, id, main_seq, row_revision, change_seq, row_json, updated_at
                             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                             ON CONFLICT(account_key, session_id, id) DO UPDATE SET
                                main_seq = excluded.main_seq,
                                row_revision = excluded.row_revision,
                                change_seq = excluded.change_seq,
                                row_json = excluded.row_json,
                                updated_at = excluded.updated_at`,
                            params.accountKey,
                            params.sessionId,
                            incoming.id,
                            incoming.mainSeq,
                            incoming.rowRevision,
                            incoming.changeSeq,
                            serialized,
                            incoming.updatedAt,
                        );
                        winningRows.push(JSON.parse(serialized) as SessionMainMessageV2);
                    } else if (existing) {
                        winningRows.push(JSON.parse(existing.row_json) as SessionMainMessageV2);
                    }
                }

                const nextState = applySessionStatePatch(
                    existingState,
                    params.accountKey,
                    params.sessionId,
                    params.statePatch,
                    this.now(),
                );
                await txn.runAsync(
                    `INSERT INTO ${V2_SQLITE_TABLES.SESSION_STATE} (account_key, session_id, state_json, updated_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(account_key, session_id) DO UPDATE SET
                         state_json = excluded.state_json,
                         updated_at = excluded.updated_at`,
                    params.accountKey,
                    params.sessionId,
                    JSON.stringify(nextState),
                    nextState.updatedAt,
                );

                result = {
                    committed: true,
                    cacheEpoch: currentEpoch,
                    value: deepCloneV2(nextState),
                    winningRows,
                };
            });
            return result!;
        });
    }

    async evictMainRowsAtomic(
        params: EvictMainRowsParams,
    ): Promise<EpochGuardedWriteResult<{ evictedCount: number; state: V2SessionCacheState | null }>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<{
                evictedCount: number;
                state: V2SessionCacheState | null;
            }> | null = null;

            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, params.accountKey);
                if (params.expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }

                const existingStateRow = await txn.getFirstAsync<StateJsonRow>(
                    `SELECT state_json FROM ${V2_SQLITE_TABLES.SESSION_STATE}
                     WHERE account_key = ? AND session_id = ?`,
                    params.accountKey,
                    params.sessionId,
                );
                const existingState = existingStateRow
                    ? (JSON.parse(existingStateRow.state_json) as V2SessionCacheState)
                    : null;
                if (
                    params.expectedStateVersion !== undefined &&
                    (existingState?.stateVersion ?? 0) !== params.expectedStateVersion
                ) {
                    result = { committed: false, reason: 'state_version_conflict', currentEpoch };
                    return;
                }

                const toDelete = await txn.getAllAsync<{ id: string }>(
                    `SELECT id FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                     WHERE account_key = ? AND session_id = ? AND main_seq >= ? AND main_seq <= ?`,
                    params.accountKey,
                    params.sessionId,
                    params.evictFromSeq,
                    params.evictToSeq,
                );
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                     WHERE account_key = ? AND session_id = ? AND main_seq >= ? AND main_seq <= ?`,
                    params.accountKey,
                    params.sessionId,
                    params.evictFromSeq,
                    params.evictToSeq,
                );

                let nextState: V2SessionCacheState | null = null;
                if (existingState) {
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
                        this.now(),
                        { allowStateReplacement: true },
                    );
                    await txn.runAsync(
                        `UPDATE ${V2_SQLITE_TABLES.SESSION_STATE}
                         SET state_json = ?, updated_at = ?
                         WHERE account_key = ? AND session_id = ?`,
                        JSON.stringify(nextState),
                        nextState.updatedAt,
                        params.accountKey,
                        params.sessionId,
                    );
                }

                result = {
                    committed: true,
                    cacheEpoch: currentEpoch,
                    value: {
                        evictedCount: toDelete.length,
                        state: nextState ? deepCloneV2(nextState) : null,
                    },
                };
            });
            return result!;
        });
    }

    async resetSessionMainCacheAtomic(
        params: ResetSessionMainCacheParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2> | null =
                null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, params.accountKey);
                if (params.expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }

                const existingStateRow = await txn.getFirstAsync<StateJsonRow>(
                    `SELECT state_json FROM ${V2_SQLITE_TABLES.SESSION_STATE}
                     WHERE account_key = ? AND session_id = ?`,
                    params.accountKey,
                    params.sessionId,
                );
                const existing = existingStateRow
                    ? (JSON.parse(existingStateRow.state_json) as V2SessionCacheState)
                    : null;
                if (
                    params.expectedStateVersion !== undefined &&
                    (existing?.stateVersion ?? 0) !== params.expectedStateVersion
                ) {
                    result = { committed: false, reason: 'state_version_conflict', currentEpoch };
                    return;
                }

                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                     WHERE account_key = ? AND session_id = ?`,
                    params.accountKey,
                    params.sessionId,
                );

                const winningRows: SessionMainMessageV2[] = [];
                if (params.snapshotRows) {
                    for (const row of params.snapshotRows) {
                        const serialized = JSON.stringify(row);
                        await txn.runAsync(
                            `INSERT INTO ${V2_SQLITE_TABLES.MAIN_MESSAGES} (
                                account_key, session_id, id, main_seq, row_revision, change_seq, row_json, updated_at
                             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                            params.accountKey,
                            params.sessionId,
                            row.id,
                            row.mainSeq,
                            row.rowRevision,
                            row.changeSeq,
                            serialized,
                            row.updatedAt,
                        );
                        winningRows.push(JSON.parse(serialized) as SessionMainMessageV2);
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
                await txn.runAsync(
                    `INSERT INTO ${V2_SQLITE_TABLES.SESSION_STATE} (account_key, session_id, state_json, updated_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(account_key, session_id) DO UPDATE SET
                         state_json = excluded.state_json,
                         updated_at = excluded.updated_at`,
                    params.accountKey,
                    params.sessionId,
                    JSON.stringify(nextState),
                    nextState.updatedAt,
                );
                result = {
                    committed: true,
                    cacheEpoch: currentEpoch,
                    value: deepCloneV2(nextState),
                    winningRows,
                };
            });
            return result!;
        });
    }

    async getSessionState(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2SessionCacheState | null> {
        const db = await this.db();
        const row = await db.getFirstAsync<StateJsonRow>(
            `SELECT state_json FROM ${V2_SQLITE_TABLES.SESSION_STATE}
             WHERE account_key = ? AND session_id = ?`,
            accountKey,
            sessionId,
        );
        return row ? (JSON.parse(row.state_json) as V2SessionCacheState) : null;
    }

    async updateSessionStateAtomic(
        params: UpdateSessionStateParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<V2SessionCacheState> | null = null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, params.accountKey);
                if (params.expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }
                const existingStateRow = await txn.getFirstAsync<StateJsonRow>(
                    `SELECT state_json FROM ${V2_SQLITE_TABLES.SESSION_STATE}
                     WHERE account_key = ? AND session_id = ?`,
                    params.accountKey,
                    params.sessionId,
                );
                const existing = existingStateRow
                    ? (JSON.parse(existingStateRow.state_json) as V2SessionCacheState)
                    : null;
                const currentResetState = existing?.resetState ?? 'ready';
                if (
                    params.expectedResetState !== undefined &&
                    currentResetState !== params.expectedResetState
                ) {
                    result = {
                        committed: false,
                        reason: 'reset_state_mismatch',
                        currentEpoch,
                        currentResetState,
                    };
                    return;
                }
                const nextState = applySessionStatePatch(
                    existing,
                    params.accountKey,
                    params.sessionId,
                    params.patch,
                    this.now(),
                );
                await txn.runAsync(
                    `INSERT INTO ${V2_SQLITE_TABLES.SESSION_STATE} (account_key, session_id, state_json, updated_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(account_key, session_id) DO UPDATE SET
                         state_json = excluded.state_json,
                         updated_at = excluded.updated_at`,
                    params.accountKey,
                    params.sessionId,
                    JSON.stringify(nextState),
                    nextState.updatedAt,
                );
                result = {
                    committed: true,
                    cacheEpoch: currentEpoch,
                    value: deepCloneV2(nextState),
                };
            });
            return result!;
        });
    }

    async getMainRowsInRange(
        accountKey: V2AccountKey,
        sessionId: string,
        fromSeq: MainSeq,
        toSeq: MainSeq,
    ): Promise<SessionMainMessageV2[]> {
        const db = await this.db();
        const rows = await db.getAllAsync<MainMessageDbRow>(
            `SELECT id, main_seq, row_revision, change_seq, row_json
             FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
             WHERE account_key = ? AND session_id = ? AND main_seq >= ? AND main_seq <= ?
             ORDER BY main_seq ASC`,
            accountKey,
            sessionId,
            fromSeq,
            toSeq,
        );
        return rows.map((r) => JSON.parse(r.row_json) as SessionMainMessageV2);
    }

    async getAllMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<SessionMainMessageV2[]> {
        const db = await this.db();
        const rows = await db.getAllAsync<MainMessageDbRow>(
            `SELECT id, main_seq, row_revision, change_seq, row_json
             FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
             WHERE account_key = ? AND session_id = ?
             ORDER BY main_seq ASC`,
            accountKey,
            sessionId,
        );
        return rows.map((r) => JSON.parse(r.row_json) as SessionMainMessageV2);
    }

    /** Bounded SQL LIMIT queries around `anchorSeq` strictly inside single CoverageRange (P1-1). */
    async getMainRowsAroundSeq(
        accountKey: V2AccountKey,
        sessionId: string,
        anchorSeq: MainSeq,
        limit: number,
    ): Promise<LocalMainWindowPage> {
        const state = await this.getSessionState(accountKey, sessionId);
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

        const db = await this.db();
        const budget = Math.max(1, limit);
        const covFrom = Math.max(1, coverage.coveredFromSeq);
        const covTo = Math.max(covFrom, coverage.coveredToSeq);
        const beforeBudget = Math.floor((budget - 1) / 2) + 1;

        const olderRaw = await db.getAllAsync<MainMessageDbRow>(
            `SELECT id, main_seq, row_revision, change_seq, row_json
             FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
             WHERE account_key = ? AND session_id = ? AND main_seq >= ? AND main_seq <= ?
             ORDER BY main_seq DESC
             LIMIT ?`,
            accountKey,
            sessionId,
            covFrom,
            Math.min(anchorSeq, covTo),
            beforeBudget + 1,
        );
        let hasMoreOlder = olderRaw.length > beforeBudget;
        let olderSlice = olderRaw.slice(0, beforeBudget);

        const afterBudget = Math.max(0, budget - olderSlice.length);
        let newerSlice: MainMessageDbRow[] = [];
        let hasMoreNewer = false;
        if (anchorSeq < covTo && afterBudget > 0) {
            const newerRaw = await db.getAllAsync<MainMessageDbRow>(
                `SELECT id, main_seq, row_revision, change_seq, row_json
                 FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                 WHERE account_key = ? AND session_id = ? AND main_seq > ? AND main_seq <= ?
                 ORDER BY main_seq ASC
                 LIMIT ?`,
                accountKey,
                sessionId,
                anchorSeq,
                covTo,
                afterBudget + 1,
            );
            hasMoreNewer = newerRaw.length > afterBudget;
            newerSlice = newerRaw.slice(0, afterBudget);
        } else if (anchorSeq < covTo) {
            const probe = await db.getFirstAsync<{ id: string }>(
                `SELECT id FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                 WHERE account_key = ? AND session_id = ? AND main_seq > ? AND main_seq <= ?
                 ORDER BY main_seq ASC
                 LIMIT 1`,
                accountKey,
                sessionId,
                anchorSeq,
                covTo,
            );
            hasMoreNewer = probe !== null;
        }

        const deficit = budget - (olderSlice.length + newerSlice.length);
        if (deficit > 0 && hasMoreOlder && olderSlice.length > 0) {
            const earliestLoaded = olderSlice[olderSlice.length - 1].main_seq;
            if (earliestLoaded > covFrom) {
                const extraRaw = await db.getAllAsync<MainMessageDbRow>(
                    `SELECT id, main_seq, row_revision, change_seq, row_json
                     FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
                     WHERE account_key = ? AND session_id = ? AND main_seq >= ? AND main_seq < ?
                     ORDER BY main_seq DESC
                     LIMIT ?`,
                    accountKey,
                    sessionId,
                    covFrom,
                    earliestLoaded,
                    deficit + 1,
                );
                hasMoreOlder = extraRaw.length > deficit;
                olderSlice = [...olderSlice, ...extraRaw.slice(0, deficit)];
            }
        }

        const rows = [...olderSlice.reverse(), ...newerSlice].map(
            (r) => JSON.parse(r.row_json) as SessionMainMessageV2,
        );
        return {
            rows,
            coverageRange: { ...coverage },
            hasMoreOlderInCoverage: hasMoreOlder,
            hasMoreNewerInCoverage: hasMoreNewer,
        };
    }

    /** Bounded SQL DESC LIMIT read strictly inside highest CoverageRange (P1-1). */
    async getLatestMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
        limit: number,
    ): Promise<LocalMainWindowPage> {
        const state = await this.getSessionState(accountKey, sessionId);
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

        const db = await this.db();
        const budget = Math.max(1, limit);
        const raw = await db.getAllAsync<MainMessageDbRow>(
            `SELECT id, main_seq, row_revision, change_seq, row_json
             FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
             WHERE account_key = ? AND session_id = ? AND main_seq >= ? AND main_seq <= ?
             ORDER BY main_seq DESC
             LIMIT ?`,
            accountKey,
            sessionId,
            Math.max(1, latestRange.coveredFromSeq),
            latestRange.coveredToSeq,
            budget + 1,
        );
        const hasMoreOlder = raw.length > budget;
        const rows = raw
            .slice(0, budget)
            .reverse()
            .map((r) => JSON.parse(r.row_json) as SessionMainMessageV2);

        return {
            rows,
            coverageRange: { ...latestRange },
            hasMoreOlderInCoverage: hasMoreOlder,
            hasMoreNewerInCoverage: false,
        };
    }

    async getMainRowById(
        accountKey: V2AccountKey,
        sessionId: string,
        id: string,
    ): Promise<SessionMainMessageV2 | null> {
        const db = await this.db();
        const row = await db.getFirstAsync<MainMessageDbRow>(
            `SELECT id, main_seq, row_revision, change_seq, row_json
             FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
             WHERE account_key = ? AND session_id = ? AND id = ?`,
            accountKey,
            sessionId,
            id,
        );
        return row ? (JSON.parse(row.row_json) as SessionMainMessageV2) : null;
    }

    async getKnownMainIds(accountKey: V2AccountKey, sessionId: string): Promise<string[]> {
        const db = await this.db();
        const rows = await db.getAllAsync<{ id: string }>(
            `SELECT id FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}
             WHERE account_key = ? AND session_id = ?`,
            accountKey,
            sessionId,
        );
        return rows.map((r) => r.id);
    }

    // --- Process Stream ---

    async upsertProcessRowsAtomic(
        params: UpsertProcessRowsParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<
                V2TurnProcessCacheState,
                SessionProcessMessageV2
            > | null = null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, params.accountKey);
                if (params.expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }

                const existingStateRow = await txn.getFirstAsync<StateJsonRow>(
                    `SELECT state_json FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}
                     WHERE account_key = ? AND session_id = ? AND turn_id = ?`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                );
                const existingState = existingStateRow
                    ? (JSON.parse(existingStateRow.state_json) as V2TurnProcessCacheState)
                    : null;

                const currentResetState = existingState?.resetState ?? 'ready';
                if (
                    params.expectedResetState !== undefined &&
                    currentResetState !== params.expectedResetState
                ) {
                    result = {
                        committed: false,
                        reason: 'reset_state_mismatch',
                        currentEpoch,
                        currentResetState,
                    };
                    return;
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
                    result = {
                        committed: false,
                        reason: 'stale_snapshot',
                        currentEpoch,
                        currentAppliedCursor: existingState.appliedChangeCursor,
                    };
                    return;
                }

                const winningRows: SessionProcessMessageV2[] = [];
                for (const incoming of params.rows) {
                    const serialized = JSON.stringify(incoming);
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                         WHERE account_key = ? AND session_id = ? AND turn_id = ? AND process_seq = ? AND id != ?`,
                        params.accountKey,
                        params.sessionId,
                        params.turnId,
                        incoming.processSeq,
                        incoming.id,
                    );
                    const existing = await txn.getFirstAsync<ProcessMessageDbRow>(
                        `SELECT id, process_seq, row_revision, change_seq, row_json
                         FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                         WHERE account_key = ? AND session_id = ? AND turn_id = ? AND id = ?`,
                        params.accountKey,
                        params.sessionId,
                        params.turnId,
                        incoming.id,
                    );
                    const existingMeta = existing
                        ? { rowRevision: existing.row_revision, changeSeq: existing.change_seq }
                        : undefined;
                    if (shouldOverwriteCachedRow(existingMeta, incoming, params.forceOverwrite)) {
                        await txn.runAsync(
                            `INSERT INTO ${V2_SQLITE_TABLES.PROCESS_MESSAGES} (
                                account_key, session_id, turn_id, id, process_seq, row_revision, change_seq, row_json, updated_at
                             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                             ON CONFLICT(account_key, session_id, turn_id, id) DO UPDATE SET
                                process_seq = excluded.process_seq,
                                row_revision = excluded.row_revision,
                                change_seq = excluded.change_seq,
                                row_json = excluded.row_json,
                                updated_at = excluded.updated_at`,
                            params.accountKey,
                            params.sessionId,
                            params.turnId,
                            incoming.id,
                            incoming.processSeq,
                            incoming.rowRevision,
                            incoming.changeSeq,
                            serialized,
                            incoming.updatedAt,
                        );
                        winningRows.push(JSON.parse(serialized) as SessionProcessMessageV2);
                    } else if (existing) {
                        winningRows.push(JSON.parse(existing.row_json) as SessionProcessMessageV2);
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
                await txn.runAsync(
                    `INSERT INTO ${V2_SQLITE_TABLES.TURN_PROCESS_STATE} (account_key, session_id, turn_id, state_json, updated_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(account_key, session_id, turn_id) DO UPDATE SET
                         state_json = excluded.state_json,
                         updated_at = excluded.updated_at`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                    JSON.stringify(nextState),
                    nextState.updatedAt,
                );

                result = {
                    committed: true,
                    cacheEpoch: currentEpoch,
                    value: deepCloneV2(nextState),
                    winningRows,
                };
            });
            return result!;
        });
    }

    async evictProcessRowsAtomic(
        params: EvictProcessRowsParams,
    ): Promise<
        EpochGuardedWriteResult<{ evictedCount: number; state: V2TurnProcessCacheState | null }>
    > {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<{
                evictedCount: number;
                state: V2TurnProcessCacheState | null;
            }> | null = null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, params.accountKey);
                if (params.expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }

                const existingStateRow = await txn.getFirstAsync<StateJsonRow>(
                    `SELECT state_json FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}
                     WHERE account_key = ? AND session_id = ? AND turn_id = ?`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                );
                const existingState = existingStateRow
                    ? (JSON.parse(existingStateRow.state_json) as V2TurnProcessCacheState)
                    : null;
                if (
                    params.expectedStateVersion !== undefined &&
                    (existingState?.stateVersion ?? 0) !== params.expectedStateVersion
                ) {
                    result = { committed: false, reason: 'state_version_conflict', currentEpoch };
                    return;
                }

                const toDelete = await txn.getAllAsync<{ id: string }>(
                    `SELECT id FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                     WHERE account_key = ? AND session_id = ? AND turn_id = ?
                       AND process_seq >= ? AND process_seq <= ?`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                    params.evictFromProcessSeq,
                    params.evictToProcessSeq,
                );
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                     WHERE account_key = ? AND session_id = ? AND turn_id = ?
                       AND process_seq >= ? AND process_seq <= ?`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                    params.evictFromProcessSeq,
                    params.evictToProcessSeq,
                );

                let nextState: V2TurnProcessCacheState | null = null;
                if (existingState) {
                    nextState = applyTurnProcessStatePatch(
                        existingState,
                        params.accountKey,
                        params.sessionId,
                        params.turnId,
                        {
                            coverageRanges: subtractProcessCoverageRange(
                                existingState.coverageRanges,
                                params.evictFromProcessSeq,
                                params.evictToProcessSeq,
                            ),
                        },
                        this.now(),
                        { allowStateReplacement: true },
                    );
                    await txn.runAsync(
                        `UPDATE ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}
                         SET state_json = ?, updated_at = ?
                         WHERE account_key = ? AND session_id = ? AND turn_id = ?`,
                        JSON.stringify(nextState),
                        nextState.updatedAt,
                        params.accountKey,
                        params.sessionId,
                        params.turnId,
                    );
                }

                result = {
                    committed: true,
                    cacheEpoch: currentEpoch,
                    value: {
                        evictedCount: toDelete.length,
                        state: nextState ? deepCloneV2(nextState) : null,
                    },
                };
            });
            return result!;
        });
    }

    async resetTurnProcessCacheAtomic(
        params: ResetTurnProcessCacheParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<
                V2TurnProcessCacheState,
                SessionProcessMessageV2
            > | null = null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, params.accountKey);
                if (params.expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }

                const existingStateRow = await txn.getFirstAsync<StateJsonRow>(
                    `SELECT state_json FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}
                     WHERE account_key = ? AND session_id = ? AND turn_id = ?`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                );
                const existing = existingStateRow
                    ? (JSON.parse(existingStateRow.state_json) as V2TurnProcessCacheState)
                    : null;
                if (
                    params.expectedStateVersion !== undefined &&
                    (existing?.stateVersion ?? 0) !== params.expectedStateVersion
                ) {
                    result = { committed: false, reason: 'state_version_conflict', currentEpoch };
                    return;
                }

                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                     WHERE account_key = ? AND session_id = ? AND turn_id = ?`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                );

                const winningRows: SessionProcessMessageV2[] = [];
                if (params.snapshotRows) {
                    for (const row of params.snapshotRows) {
                        const serialized = JSON.stringify(row);
                        await txn.runAsync(
                            `INSERT INTO ${V2_SQLITE_TABLES.PROCESS_MESSAGES} (
                                account_key, session_id, turn_id, id, process_seq, row_revision, change_seq, row_json, updated_at
                             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                            params.accountKey,
                            params.sessionId,
                            params.turnId,
                            row.id,
                            row.processSeq,
                            row.rowRevision,
                            row.changeSeq,
                            serialized,
                            row.updatedAt,
                        );
                        winningRows.push(JSON.parse(serialized) as SessionProcessMessageV2);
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
                await txn.runAsync(
                    `INSERT INTO ${V2_SQLITE_TABLES.TURN_PROCESS_STATE} (account_key, session_id, turn_id, state_json, updated_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(account_key, session_id, turn_id) DO UPDATE SET
                         state_json = excluded.state_json,
                         updated_at = excluded.updated_at`,
                    params.accountKey,
                    params.sessionId,
                    params.turnId,
                    JSON.stringify(nextState),
                    nextState.updatedAt,
                );

                result = {
                    committed: true,
                    cacheEpoch: currentEpoch,
                    value: deepCloneV2(nextState),
                    winningRows,
                };
            });
            return result!;
        });
    }

    async getTurnProcessState(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
    ): Promise<V2TurnProcessCacheState | null> {
        const db = await this.db();
        const row = await db.getFirstAsync<StateJsonRow>(
            `SELECT state_json FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}
             WHERE account_key = ? AND session_id = ? AND turn_id = ?`,
            accountKey,
            sessionId,
            turnId,
        );
        return row ? (JSON.parse(row.state_json) as V2TurnProcessCacheState) : null;
    }

    async getAllSessionTurnProcessStates(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2TurnProcessCacheState[]> {
        const db = await this.db();
        const rows = await db.getAllAsync<StateJsonRow>(
            `SELECT state_json FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}
             WHERE account_key = ? AND session_id = ?`,
            accountKey,
            sessionId,
        );
        return rows.map((r) => JSON.parse(r.state_json) as V2TurnProcessCacheState);
    }

    async getProcessRows(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        range?: { fromProcessSeq: ProcessSeq; toProcessSeq: ProcessSeq },
    ): Promise<SessionProcessMessageV2[]> {
        const db = await this.db();
        if (range) {
            const rows = await db.getAllAsync<ProcessMessageDbRow>(
                `SELECT id, process_seq, row_revision, change_seq, row_json
                 FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                 WHERE account_key = ? AND session_id = ? AND turn_id = ?
                   AND process_seq >= ? AND process_seq <= ?
                 ORDER BY process_seq ASC`,
                accountKey,
                sessionId,
                turnId,
                range.fromProcessSeq,
                range.toProcessSeq,
            );
            return rows.map((r) => JSON.parse(r.row_json) as SessionProcessMessageV2);
        }
        const rows = await db.getAllAsync<ProcessMessageDbRow>(
            `SELECT id, process_seq, row_revision, change_seq, row_json
             FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
             WHERE account_key = ? AND session_id = ? AND turn_id = ?
             ORDER BY process_seq ASC`,
            accountKey,
            sessionId,
            turnId,
        );
        return rows.map((r) => JSON.parse(r.row_json) as SessionProcessMessageV2);
    }

    async getProcessRowsWindow(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        options: { mode: 'latest' | 'before_seq' | 'after_seq'; seq?: ProcessSeq; limit: number },
    ): Promise<LocalProcessWindowPage> {
        const db = await this.db();
        const limit = Math.max(1, options.limit);
        if (options.mode === 'latest') {
            const raw = await db.getAllAsync<ProcessMessageDbRow>(
                `SELECT id, process_seq, row_revision, change_seq, row_json
                 FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                 WHERE account_key = ? AND session_id = ? AND turn_id = ?
                 ORDER BY process_seq DESC
                 LIMIT ?`,
                accountKey,
                sessionId,
                turnId,
                limit + 1,
            );
            return {
                rows: raw
                    .slice(0, limit)
                    .reverse()
                    .map((r) => JSON.parse(r.row_json) as SessionProcessMessageV2),
                hasMoreOlderInCache: raw.length > limit,
                hasMoreNewerInCache: false,
            };
        }
        if (options.mode === 'before_seq') {
            const seq = options.seq ?? Number.MAX_SAFE_INTEGER;
            const raw = await db.getAllAsync<ProcessMessageDbRow>(
                `SELECT id, process_seq, row_revision, change_seq, row_json
                 FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
                 WHERE account_key = ? AND session_id = ? AND turn_id = ? AND process_seq < ?
                 ORDER BY process_seq DESC
                 LIMIT ?`,
                accountKey,
                sessionId,
                turnId,
                seq,
                limit + 1,
            );
            return {
                rows: raw
                    .slice(0, limit)
                    .reverse()
                    .map((r) => JSON.parse(r.row_json) as SessionProcessMessageV2),
                hasMoreOlderInCache: raw.length > limit,
                hasMoreNewerInCache: true,
            };
        }
        const seq = options.seq ?? 0;
        const raw = await db.getAllAsync<ProcessMessageDbRow>(
            `SELECT id, process_seq, row_revision, change_seq, row_json
             FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}
             WHERE account_key = ? AND session_id = ? AND turn_id = ? AND process_seq > ?
             ORDER BY process_seq ASC
             LIMIT ?`,
            accountKey,
            sessionId,
            turnId,
            seq,
            limit + 1,
        );
        return {
            rows: raw
                .slice(0, limit)
                .map((r) => JSON.parse(r.row_json) as SessionProcessMessageV2),
            hasMoreOlderInCache: true,
            hasMoreNewerInCache: raw.length > limit,
        };
    }

    // --- Reading Position ---

    async getReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2PersistedReadingPosition | null> {
        const db = await this.db();
        const row = await db.getFirstAsync<ReadingPositionDbRow>(
            `SELECT position_json FROM ${V2_SQLITE_TABLES.READING_POSITION}
             WHERE account_key = ? AND session_id = ?`,
            accountKey,
            sessionId,
        );
        return row ? (JSON.parse(row.position_json) as V2PersistedReadingPosition) : null;
    }

    async saveReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        position: V2PersistedReadingPosition,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<V2PersistedReadingPosition>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<V2PersistedReadingPosition> | null = null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, accountKey);
                if (expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }
                const cloned = deepCloneV2(position);
                await txn.runAsync(
                    `INSERT INTO ${V2_SQLITE_TABLES.READING_POSITION} (account_key, session_id, position_json, saved_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(account_key, session_id) DO UPDATE SET
                         position_json = excluded.position_json,
                         saved_at = excluded.saved_at`,
                    accountKey,
                    sessionId,
                    JSON.stringify(cloned),
                    cloned.savedAt,
                );
                result = { committed: true, cacheEpoch: currentEpoch, value: deepCloneV2(cloned) };
            });
            return result!;
        });
    }

    async clearReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        expectedCacheEpoch?: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<void>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<void> = {
                committed: true,
                cacheEpoch: expectedCacheEpoch ?? 1,
                value: undefined,
            };
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, accountKey);
                if (expectedCacheEpoch !== undefined && expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }
                await txn.runAsync(
                    `DELETE FROM ${V2_SQLITE_TABLES.READING_POSITION} WHERE account_key = ? AND session_id = ?`,
                    accountKey,
                    sessionId,
                );
                result = { committed: true, cacheEpoch: currentEpoch, value: undefined };
            });
            return result;
        });
    }

    // --- Row Heights ---

    async getRowHeights(keys: readonly RowHeightCacheKey[]): Promise<Map<string, number>> {
        const result = new Map<string, number>();
        if (keys.length === 0) return result;
        const db = await this.db();
        const fullKeys = keys.map(formatHeightKey);
        const placeholders = fullKeys.map(() => '?').join(', ');
        const rows = await db.getAllAsync<RowHeightDbRow>(
            `SELECT full_key, height, measured_at FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS}
             WHERE full_key IN (${placeholders})`,
            ...fullKeys,
        );
        for (const row of rows) {
            result.set(row.full_key, row.height);
        }
        return result;
    }

    async getSessionRowHeights(
        accountKey: V2AccountKey,
        sessionId: string,
        layoutFilter: V2RowHeightLayoutFilter,
    ): Promise<Map<string, number>> {
        const db = await this.db();
        const sig = formatLayoutSignature(layoutFilter);
        const rows = await db.getAllAsync<RowHeightDbRow>(
            `SELECT full_key, height, measured_at FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS}
             WHERE account_key = ? AND session_id = ? AND layout_signature = ?`,
            accountKey,
            sessionId,
            sig,
        );
        const result = new Map<string, number>();
        for (const row of rows) {
            result.set(row.full_key, row.height);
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
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<number> | null = null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, accountKey);
                if (expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }
                const ts = this.now();
                let count = 0;
                for (const rec of records) {
                    if (rec.key.accountKey !== accountKey) {
                        throw new Error(
                            'upsertRowHeights batch must belong to a single accountKey',
                        );
                    }
                    await txn.runAsync(
                        `INSERT INTO ${V2_SQLITE_TABLES.ROW_HEIGHTS} (
                            full_key, account_key, session_id, layout_signature, height, measured_at
                         ) VALUES (?, ?, ?, ?, ?, ?)
                         ON CONFLICT(full_key) DO UPDATE SET
                            height = excluded.height,
                            measured_at = excluded.measured_at`,
                        formatHeightKey(rec.key),
                        rec.key.accountKey,
                        rec.key.sessionId,
                        formatLayoutSignature(rec.key),
                        rec.height,
                        rec.measuredAt ?? ts,
                    );
                    count += 1;
                }
                result = { committed: true, cacheEpoch: currentEpoch, value: count };
            });
            return result!;
        });
    }

    async pruneRowHeightsForSession(
        accountKey: V2AccountKey,
        sessionId: string,
        maxEntries: number,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<number>> {
        return this.enqueueWrite(async (attempt) => {
            const db = await this.db();
            let result: EpochGuardedWriteResult<number> | null = null;
            await this.runExclusiveWriteTransaction(db, attempt, async (txn) => {
                const currentEpoch = await this.readEpochInTxn(txn, accountKey);
                if (expectedCacheEpoch !== currentEpoch) {
                    result = { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    return;
                }
                const rows = await txn.getAllAsync<{ full_key: string }>(
                    `SELECT full_key FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS}
                     WHERE account_key = ? AND session_id = ?
                     ORDER BY measured_at DESC`,
                    accountKey,
                    sessionId,
                );
                const keep = Math.max(0, maxEntries);
                let pruned = 0;
                for (let i = keep; i < rows.length; i++) {
                    await txn.runAsync(
                        `DELETE FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS} WHERE full_key = ?`,
                        rows[i].full_key,
                    );
                    pruned += 1;
                }
                result = { committed: true, cacheEpoch: currentEpoch, value: pruned };
            });
            return result!;
        });
    }
}

export function createSQLiteChatV2Repository(
    options: SQLiteChatV2RepositoryOptions = {},
): SQLiteChatV2Repository {
    return new SQLiteChatV2Repository(options);
}

export const chatV2Repository: ChatV2Repository = new SQLiteChatV2Repository();
