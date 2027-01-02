/**
 * Web IndexedDB Implementation of `ChatV2Repository` (Phase 1, Rev 2.1).
 *
 * - Strictly isolated v2 database (`happy-chat-v2-cache`) and `v2_*` object stores.
 * - Transactional `cacheEpoch` verification + monotonic same-epoch arbitration (P0-6 / R11)
 *   + stale snapshot / resetState guards (P0-1) inside every `readwrite` transaction.
 * - Unified `runReadWriteTx` wrapper explicitly calls `tx.abort()` on ANY JS/IDB error so
 *   partial batches roll back completely (P0-6 / R10).
 * - Bounded cursor queries (`openCursor` with limit) avoid loading full islands into JS (P1-1).
 * - Resilient capability probing wraps `localStorage`, `BroadcastChannel`, `indexedDB.open()`,
 *   `onblocked`, and `onversionchange` in `try/catch`, explicitly marking `memory_only` on fallback (P1-4).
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
import { InMemoryChatV2Repository } from './v2Repository.memory';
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

const DEFAULT_DB_NAME = 'happy-chat-v2-cache';
const DB_VERSION = 1;

export const V2_IDB_STORES = {
    MAIN_MESSAGES: 'v2_main_messages',
    PROCESS_MESSAGES: 'v2_process_messages',
    SESSION_STATE: 'v2_session_state',
    TURN_PROCESS_STATE: 'v2_turn_process_state',
    READING_POSITION: 'v2_reading_position',
    ROW_HEIGHTS: 'v2_row_heights',
    ACCOUNT_META: 'v2_account_meta',
} as const;

const IDX_MAIN_SESSION_SEQ = 'bySessionMainSeq';
const IDX_MAIN_SESSION = 'bySession';
const IDX_MAIN_ACCOUNT = 'byAccount';

const IDX_PROC_TURN_SEQ = 'byTurnProcessSeq';
const IDX_PROC_SESSION = 'bySession';
const IDX_PROC_ACCOUNT = 'byAccount';

const IDX_ACCOUNT = 'byAccount';
const IDX_SESSION = 'bySession';
const IDX_HEIGHT_SESSION_LAYOUT = 'bySessionLayout';

const DEFAULT_BROADCAST_CHANNEL_NAME = 'happy-chat-v2-cache-epoch';
const DEFAULT_STORAGE_KEY_PREFIX = 'happy:chatV2:cacheEpoch:';

const MIN_SEQ = 0;
const MAX_SEQ = Number.MAX_SAFE_INTEGER;

interface StoredMainRow {
    accountKey: string;
    sessionId: string;
    id: string;
    mainSeq: number;
    row: SessionMainMessageV2;
}

interface StoredProcessRow {
    accountKey: string;
    sessionId: string;
    turnId: string;
    id: string;
    processSeq: number;
    row: SessionProcessMessageV2;
}

interface StoredReadingPosition {
    accountKey: string;
    sessionId: string;
    position: V2PersistedReadingPosition;
}

interface StoredRowHeight {
    fullKey: string;
    accountKey: string;
    sessionId: string;
    layoutSignature: string;
    height: number;
    measuredAt: number;
}

interface StoredAccountMeta {
    accountKey: string;
    cacheEpoch: CacheEpoch;
    updatedAt: number;
}

export interface BroadcastChannelLike {
    postMessage(message: unknown): void;
    close(): void;
    onmessage: ((event: { data: unknown }) => void) | null;
}

export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

export interface StorageEventTargetLike {
    addEventListener(
        type: 'storage',
        listener: (event: { key: string | null; newValue: string | null }) => void,
    ): void;
    removeEventListener(
        type: 'storage',
        listener: (event: { key: string | null; newValue: string | null }) => void,
    ): void;
}

export interface IndexedDBChatV2RepositoryOptions {
    dbName?: string;
    indexedDB?: IDBFactory | null;
    idbKeyRange?: typeof IDBKeyRange;
    broadcastChannelName?: string;
    createBroadcastChannel?: (name: string) => BroadcastChannelLike | null;
    storage?: StorageLike | null;
    storageEventTarget?: StorageEventTargetLike | null;
    /** When true (default), degrades to explicit `memory_only` fallback if IndexedDB open fails/blocked. */
    allowMemoryFallback?: boolean;
    now?: () => number;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    });
}

function deleteByIndexRange(
    index: IDBIndex,
    store: IDBObjectStore,
    range: IDBKeyRange,
): Promise<number> {
    return new Promise((resolve, reject) => {
        let deleted = 0;
        const req = index.openCursor(range);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB cursor delete failed'));
        req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
                resolve(deleted);
                return;
            }
            store.delete(cursor.primaryKey);
            deleted += 1;
            cursor.continue();
        };
    });
}

function collectCursorBounded<T>(
    request: IDBRequest<IDBCursorWithValue | null>,
    limit: number,
): Promise<{ items: T[]; hasMore: boolean }> {
    return new Promise((resolve, reject) => {
        const items: T[] = [];
        let hasMore = false;
        request.onerror = () => reject(request.error ?? new Error('IndexedDB cursor failed'));
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                resolve({ items, hasMore });
                return;
            }
            if (items.length >= limit) {
                hasMore = true;
                resolve({ items, hasMore });
                return;
            }
            items.push(cursor.value as T);
            cursor.continue();
        };
    });
}

function safeProbeLocalStorage(): StorageLike | null {
    try {
        if (typeof localStorage === 'undefined') return null;
        // Touching localStorage itself can throw SecurityError in sandboxed iframes / Safari private mode.
        const ls = localStorage;
        if (typeof ls.getItem !== 'function' || typeof ls.setItem !== 'function') return null;
        return ls;
    } catch {
        return null;
    }
}

function safeProbeStorageEventTarget(): StorageEventTargetLike | null {
    try {
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            return window as unknown as StorageEventTargetLike;
        }
        return null;
    } catch {
        return null;
    }
}

function safeProbeIndexedDB(): IDBFactory | undefined {
    try {
        if (typeof indexedDB !== 'undefined') return indexedDB;
        return undefined;
    } catch {
        return undefined;
    }
}

function safeProbeIDBKeyRange(): typeof IDBKeyRange | undefined {
    try {
        if (typeof IDBKeyRange !== 'undefined') return IDBKeyRange;
        return (globalThis as unknown as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange;
    } catch {
        return undefined;
    }
}

export class IndexedDBChatV2Repository implements ChatV2Repository {
    private readonly dbName: string;
    private readonly idbFactory: IDBFactory | undefined;
    private readonly keyRange: typeof IDBKeyRange | undefined;
    private readonly allowMemoryFallback: boolean;
    private readonly now: () => number;
    private readonly storage: StorageLike | null;
    private readonly storageEventTarget: StorageEventTargetLike | null;
    private readonly channel: BroadcastChannelLike | null;
    private readonly listeners = new Map<V2AccountKey, Set<(newEpoch: CacheEpoch) => void>>();
    private readonly boundStorageHandler:
        | ((event: { key: string | null; newValue: string | null }) => void)
        | null;

    private storageMode: V2RepositoryStorageMode;
    private memoryFallback: InMemoryChatV2Repository | null = null;
    private dbPromise: Promise<IDBDatabase> | null = null;
    private writeQueue: Promise<unknown> = Promise.resolve();

    constructor(options: IndexedDBChatV2RepositoryOptions = {}) {
        this.dbName = options.dbName ?? DEFAULT_DB_NAME;
        this.idbFactory =
            options.indexedDB !== undefined
                ? options.indexedDB ?? undefined
                : safeProbeIndexedDB();
        this.keyRange = options.idbKeyRange ?? safeProbeIDBKeyRange();
        this.allowMemoryFallback = options.allowMemoryFallback ?? true;
        this.now = options.now ?? (() => Date.now());

        if (!this.idbFactory || !this.keyRange) {
            this.storageMode = 'memory_only';
            this.memoryFallback = new InMemoryChatV2Repository({
                now: this.now,
                storageMode: 'memory_only',
            });
        } else {
            this.storageMode = 'indexeddb';
        }

        // Cross-tab BroadcastChannel setup (fully guarded against SecurityError / missing API)
        const channelName = options.broadcastChannelName ?? DEFAULT_BROADCAST_CHANNEL_NAME;
        let ch: BroadcastChannelLike | null = null;
        if (options.createBroadcastChannel) {
            try {
                ch = options.createBroadcastChannel(channelName);
            } catch {
                ch = null;
            }
        } else {
            try {
                if (typeof BroadcastChannel !== 'undefined') {
                    ch = new BroadcastChannel(channelName) as unknown as BroadcastChannelLike;
                }
            } catch {
                ch = null;
            }
        }
        this.channel = ch;

        if (this.channel) {
            this.channel.onmessage = (event) => {
                const payload = event.data as
                    | { type?: string; accountKey?: string; cacheEpoch?: number }
                    | undefined;
                if (
                    payload?.type === 'v2_cache_epoch' &&
                    typeof payload.accountKey === 'string' &&
                    typeof payload.cacheEpoch === 'number'
                ) {
                    this.notifyLocalEpochListeners(payload.accountKey, payload.cacheEpoch);
                }
            };
        }

        // Cross-tab localStorage `storage` event fallback (fully guarded against SecurityError!)
        this.storage = options.storage !== undefined ? options.storage : safeProbeLocalStorage();
        this.storageEventTarget =
            options.storageEventTarget !== undefined
                ? options.storageEventTarget
                : safeProbeStorageEventTarget();

        if (this.storageEventTarget) {
            this.boundStorageHandler = (event) => {
                if (!event.key || !event.key.startsWith(DEFAULT_STORAGE_KEY_PREFIX)) return;
                if (!event.newValue) return;
                const accountKey = event.key.slice(DEFAULT_STORAGE_KEY_PREFIX.length);
                const parsed = Number.parseInt(event.newValue, 10);
                if (Number.isInteger(parsed) && parsed >= 1) {
                    this.notifyLocalEpochListeners(accountKey, parsed);
                }
            };
            try {
                this.storageEventTarget.addEventListener('storage', this.boundStorageHandler);
            } catch {
                this.boundStorageHandler = null;
            }
        } else {
            this.boundStorageHandler = null;
        }
    }

    getStorageMode(): V2RepositoryStorageMode {
        return this.storageMode;
    }

    dispose(): void {
        if (this.channel) {
            try {
                this.channel.onmessage = null;
                this.channel.close();
            } catch {
                // Ignore close failures
            }
        }
        if (this.storageEventTarget && this.boundStorageHandler) {
            try {
                this.storageEventTarget.removeEventListener('storage', this.boundStorageHandler);
            } catch {
                // Ignore teardown failures
            }
        }
        this.listeners.clear();
    }

    private activateMemoryOnlyFallback(): InMemoryChatV2Repository {
        this.storageMode = 'memory_only';
        if (!this.memoryFallback) {
            this.memoryFallback = new InMemoryChatV2Repository({
                now: this.now,
                storageMode: 'memory_only',
            });
        }
        return this.memoryFallback;
    }

    private notifyLocalEpochListeners(accountKey: V2AccountKey, newEpoch: CacheEpoch): void {
        const set = this.listeners.get(accountKey);
        if (!set) return;
        for (const cb of [...set]) {
            try {
                cb(newEpoch);
            } catch {
                // Listener exceptions must not disrupt other subscribers.
            }
        }
    }

    private broadcastEpochChange(accountKey: V2AccountKey, newEpoch: CacheEpoch): void {
        // In memory_only mode, do NOT falsely claim cross-tab shared persistence; still notify local subscribers.
        if (this.storageMode === 'indexeddb') {
            if (this.channel) {
                try {
                    this.channel.postMessage({
                        type: 'v2_cache_epoch',
                        accountKey,
                        cacheEpoch: newEpoch,
                    });
                } catch {
                    // Ignore closed channel errors.
                }
            }
            if (this.storage) {
                try {
                    this.storage.setItem(
                        `${DEFAULT_STORAGE_KEY_PREFIX}${accountKey}`,
                        String(newEpoch),
                    );
                } catch {
                    // Ignore quota / SecurityError.
                }
            }
        }
        this.notifyLocalEpochListeners(accountKey, newEpoch);
    }

    private async tryOpenDb(): Promise<IDBDatabase | null> {
        if (this.memoryFallback) return null;
        try {
            return await this.db();
        } catch (err) {
            if (this.allowMemoryFallback) {
                this.activateMemoryOnlyFallback();
                return null;
            }
            throw err;
        }
    }

    private db(): Promise<IDBDatabase> {
        if (!this.dbPromise) {
            const initPromise = new Promise<IDBDatabase>((resolve, reject) => {
                if (!this.idbFactory) {
                    reject(new Error('IndexedDB is not available in this environment'));
                    return;
                }
                let request: IDBOpenDBRequest;
                try {
                    request = this.idbFactory.open(this.dbName, DB_VERSION);
                } catch (err) {
                    reject(err instanceof Error ? err : new Error(String(err)));
                    return;
                }
                request.onblocked = () => {
                    reject(new Error(`IndexedDB open blocked for "${this.dbName}"`));
                };
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(V2_IDB_STORES.MAIN_MESSAGES)) {
                        const store = db.createObjectStore(V2_IDB_STORES.MAIN_MESSAGES, {
                            keyPath: ['accountKey', 'sessionId', 'id'],
                        });
                        store.createIndex(
                            IDX_MAIN_SESSION_SEQ,
                            ['accountKey', 'sessionId', 'mainSeq'],
                            { unique: true },
                        );
                        store.createIndex(IDX_MAIN_SESSION, ['accountKey', 'sessionId'], {
                            unique: false,
                        });
                        store.createIndex(IDX_MAIN_ACCOUNT, 'accountKey', { unique: false });
                    }
                    if (!db.objectStoreNames.contains(V2_IDB_STORES.PROCESS_MESSAGES)) {
                        const store = db.createObjectStore(V2_IDB_STORES.PROCESS_MESSAGES, {
                            keyPath: ['accountKey', 'sessionId', 'turnId', 'id'],
                        });
                        store.createIndex(
                            IDX_PROC_TURN_SEQ,
                            ['accountKey', 'sessionId', 'turnId', 'processSeq'],
                            { unique: true },
                        );
                        store.createIndex(IDX_PROC_SESSION, ['accountKey', 'sessionId'], {
                            unique: false,
                        });
                        store.createIndex(IDX_PROC_ACCOUNT, 'accountKey', { unique: false });
                    }
                    if (!db.objectStoreNames.contains(V2_IDB_STORES.SESSION_STATE)) {
                        const store = db.createObjectStore(V2_IDB_STORES.SESSION_STATE, {
                            keyPath: ['accountKey', 'sessionId'],
                        });
                        store.createIndex(IDX_ACCOUNT, 'accountKey', { unique: false });
                    }
                    if (!db.objectStoreNames.contains(V2_IDB_STORES.TURN_PROCESS_STATE)) {
                        const store = db.createObjectStore(V2_IDB_STORES.TURN_PROCESS_STATE, {
                            keyPath: ['accountKey', 'sessionId', 'turnId'],
                        });
                        store.createIndex(IDX_SESSION, ['accountKey', 'sessionId'], {
                            unique: false,
                        });
                        store.createIndex(IDX_ACCOUNT, 'accountKey', { unique: false });
                    }
                    if (!db.objectStoreNames.contains(V2_IDB_STORES.READING_POSITION)) {
                        const store = db.createObjectStore(V2_IDB_STORES.READING_POSITION, {
                            keyPath: ['accountKey', 'sessionId'],
                        });
                        store.createIndex(IDX_ACCOUNT, 'accountKey', { unique: false });
                    }
                    if (!db.objectStoreNames.contains(V2_IDB_STORES.ROW_HEIGHTS)) {
                        const store = db.createObjectStore(V2_IDB_STORES.ROW_HEIGHTS, {
                            keyPath: 'fullKey',
                        });
                        store.createIndex(
                            IDX_HEIGHT_SESSION_LAYOUT,
                            ['accountKey', 'sessionId', 'layoutSignature'],
                            { unique: false },
                        );
                        store.createIndex(IDX_SESSION, ['accountKey', 'sessionId'], {
                            unique: false,
                        });
                        store.createIndex(IDX_ACCOUNT, 'accountKey', { unique: false });
                    }
                    if (!db.objectStoreNames.contains(V2_IDB_STORES.ACCOUNT_META)) {
                        db.createObjectStore(V2_IDB_STORES.ACCOUNT_META, {
                            keyPath: 'accountKey',
                        });
                    }
                };
                request.onsuccess = () => {
                    const db = request.result;
                    db.onversionchange = () => {
                        try {
                            db.close();
                        } catch {
                            // Ignore close errors
                        }
                        if (this.dbPromise === initPromise) {
                            this.dbPromise = null;
                        }
                    };
                    resolve(db);
                };
                request.onerror = () =>
                    reject(request.error ?? new Error('Failed to open v2 IndexedDB'));
            }).catch((error) => {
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
     * Unified readwrite transaction wrapper (P0-6 / R10):
     * Guarantees `tx.abort()` and full settlement on ANY synchronous or async JS error,
     * ensuring atomic rollback of partial writes.
     */
    private async runReadWriteTx<T>(
        db: IDBDatabase,
        stores: string[],
        task: (tx: IDBTransaction) => Promise<T>,
    ): Promise<T> {
        const tx = db.transaction(stores, 'readwrite');
        const done = transactionDone(tx);
        done.catch(() => {});
        try {
            const result = await task(tx);
            await done;
            return result;
        } catch (err) {
            try {
                tx.abort();
            } catch {
                // Transaction may already be aborted or inactive.
            }
            await done.catch(() => {});
            throw err;
        }
    }

    private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.writeQueue.then(fn, fn);
        this.writeQueue = run.catch(() => undefined);
        return run;
    }

    private async readEpochInTx(
        metaStore: IDBObjectStore,
        accountKey: V2AccountKey,
    ): Promise<CacheEpoch> {
        const meta = await requestToPromise<StoredAccountMeta | undefined>(
            metaStore.get(accountKey),
        );
        return meta?.cacheEpoch ?? 1;
    }

    // --- Persistent account-level cacheEpoch & clear barrier ---

    async getCacheEpoch(accountKey: V2AccountKey): Promise<CacheEpoch> {
        const db = await this.tryOpenDb();
        if (!db) return this.activateMemoryOnlyFallback().getCacheEpoch(accountKey);
        const tx = db.transaction(V2_IDB_STORES.ACCOUNT_META, 'readonly');
        const epoch = await this.readEpochInTx(
            tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
            accountKey,
        );
        await transactionDone(tx);
        return epoch;
    }

    async clearAllWithEpochBarrier(accountKey: V2AccountKey): Promise<CacheEpoch> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) {
                const next = await this.activateMemoryOnlyFallback().clearAllWithEpochBarrier(
                    accountKey,
                );
                this.notifyLocalEpochListeners(accountKey, next);
                return next;
            }
            const stores = [
                V2_IDB_STORES.MAIN_MESSAGES,
                V2_IDB_STORES.PROCESS_MESSAGES,
                V2_IDB_STORES.SESSION_STATE,
                V2_IDB_STORES.TURN_PROCESS_STATE,
                V2_IDB_STORES.READING_POSITION,
                V2_IDB_STORES.ROW_HEIGHTS,
                V2_IDB_STORES.ACCOUNT_META,
            ];
            const nextEpoch = await this.runReadWriteTx(db, stores, async (tx) => {
                const accountRange = this.keyRange!.only(accountKey);
                await deleteByIndexRange(
                    tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).index(IDX_MAIN_ACCOUNT),
                    tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES),
                    accountRange,
                );
                await deleteByIndexRange(
                    tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES).index(IDX_PROC_ACCOUNT),
                    tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES),
                    accountRange,
                );
                await deleteByIndexRange(
                    tx.objectStore(V2_IDB_STORES.SESSION_STATE).index(IDX_ACCOUNT),
                    tx.objectStore(V2_IDB_STORES.SESSION_STATE),
                    accountRange,
                );
                await deleteByIndexRange(
                    tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE).index(IDX_ACCOUNT),
                    tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE),
                    accountRange,
                );
                await deleteByIndexRange(
                    tx.objectStore(V2_IDB_STORES.READING_POSITION).index(IDX_ACCOUNT),
                    tx.objectStore(V2_IDB_STORES.READING_POSITION),
                    accountRange,
                );
                await deleteByIndexRange(
                    tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS).index(IDX_ACCOUNT),
                    tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS),
                    accountRange,
                );

                const metaStore = tx.objectStore(V2_IDB_STORES.ACCOUNT_META);
                const currentEpoch = await this.readEpochInTx(metaStore, accountKey);
                const next = currentEpoch + 1;
                metaStore.put({
                    accountKey,
                    cacheEpoch: next,
                    updatedAt: this.now(),
                } satisfies StoredAccountMeta);
                return next;
            });
            this.broadcastEpochChange(accountKey, nextEpoch);
            return nextEpoch;
        });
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
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) {
                return this.activateMemoryOnlyFallback().clearSession(
                    accountKey,
                    sessionId,
                    expectedCacheEpoch,
                );
            }
            return this.runReadWriteTx(
                db,
                [
                    V2_IDB_STORES.ACCOUNT_META,
                    V2_IDB_STORES.MAIN_MESSAGES,
                    V2_IDB_STORES.PROCESS_MESSAGES,
                    V2_IDB_STORES.SESSION_STATE,
                    V2_IDB_STORES.TURN_PROCESS_STATE,
                    V2_IDB_STORES.READING_POSITION,
                    V2_IDB_STORES.ROW_HEIGHTS,
                ],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        accountKey,
                    );
                    if (expectedCacheEpoch !== undefined && expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }
                    const sessionRange = this.keyRange!.only([accountKey, sessionId]);
                    await deleteByIndexRange(
                        tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).index(IDX_MAIN_SESSION),
                        tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES),
                        sessionRange,
                    );
                    await deleteByIndexRange(
                        tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES).index(IDX_PROC_SESSION),
                        tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES),
                        sessionRange,
                    );
                    tx.objectStore(V2_IDB_STORES.SESSION_STATE).delete([accountKey, sessionId]);
                    await deleteByIndexRange(
                        tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE).index(IDX_SESSION),
                        tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE),
                        sessionRange,
                    );
                    tx.objectStore(V2_IDB_STORES.READING_POSITION).delete([accountKey, sessionId]);
                    await deleteByIndexRange(
                        tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS).index(IDX_SESSION),
                        tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS),
                        sessionRange,
                    );
                    return { committed: true, cacheEpoch: currentEpoch, value: undefined };
                },
            );
        });
    }

    // --- Main Stream ---

    async upsertMainRowsAtomic(
        params: UpsertMainRowsParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) return this.activateMemoryOnlyFallback().upsertMainRowsAtomic(params);

            return this.runReadWriteTx(
                db,
                [
                    V2_IDB_STORES.ACCOUNT_META,
                    V2_IDB_STORES.MAIN_MESSAGES,
                    V2_IDB_STORES.SESSION_STATE,
                ],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        params.accountKey,
                    );
                    if (params.expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }

                    const stateStore = tx.objectStore(V2_IDB_STORES.SESSION_STATE);
                    const existingState = await requestToPromise<V2SessionCacheState | undefined>(
                        stateStore.get([params.accountKey, params.sessionId]),
                    );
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

                    const mainStore = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES);
                    const bySeq = mainStore.index(IDX_MAIN_SESSION_SEQ);
                    const winningRows: SessionMainMessageV2[] = [];

                    for (const incoming of params.rows) {
                        const clonedIncoming = deepCloneV2(incoming);
                        const seqMatches = await requestToPromise<StoredMainRow[]>(
                            bySeq.getAll([
                                params.accountKey,
                                params.sessionId,
                                clonedIncoming.mainSeq,
                            ]),
                        );
                        for (const match of seqMatches) {
                            if (match.id !== clonedIncoming.id) {
                                mainStore.delete([params.accountKey, params.sessionId, match.id]);
                            }
                        }
                        const existing = await requestToPromise<StoredMainRow | undefined>(
                            mainStore.get([params.accountKey, params.sessionId, clonedIncoming.id]),
                        );
                        if (
                            shouldOverwriteCachedRow(
                                existing?.row,
                                clonedIncoming,
                                params.forceOverwrite,
                            )
                        ) {
                            mainStore.put({
                                accountKey: params.accountKey,
                                sessionId: params.sessionId,
                                id: clonedIncoming.id,
                                mainSeq: clonedIncoming.mainSeq,
                                row: clonedIncoming,
                            } satisfies StoredMainRow);
                            winningRows.push(deepCloneV2(clonedIncoming));
                        } else if (existing) {
                            winningRows.push(deepCloneV2(existing.row));
                        }
                    }

                    const nextState = applySessionStatePatch(
                        existingState ?? null,
                        params.accountKey,
                        params.sessionId,
                        params.statePatch,
                        this.now(),
                    );
                    stateStore.put(nextState);

                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: deepCloneV2(nextState),
                        winningRows,
                    };
                },
            );
        });
    }

    async evictMainRowsAtomic(
        params: EvictMainRowsParams,
    ): Promise<EpochGuardedWriteResult<{ evictedCount: number; state: V2SessionCacheState | null }>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) return this.activateMemoryOnlyFallback().evictMainRowsAtomic(params);

            return this.runReadWriteTx(
                db,
                [
                    V2_IDB_STORES.ACCOUNT_META,
                    V2_IDB_STORES.MAIN_MESSAGES,
                    V2_IDB_STORES.SESSION_STATE,
                ],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        params.accountKey,
                    );
                    if (params.expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }

                    const stateStore = tx.objectStore(V2_IDB_STORES.SESSION_STATE);
                    const existing = await requestToPromise<V2SessionCacheState | undefined>(
                        stateStore.get([params.accountKey, params.sessionId]),
                    );
                    if (
                        params.expectedStateVersion !== undefined &&
                        (existing?.stateVersion ?? 0) !== params.expectedStateVersion
                    ) {
                        return { committed: false, reason: 'state_version_conflict', currentEpoch };
                    }

                    const mainStore = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES);
                    const range = this.keyRange!.bound(
                        [params.accountKey, params.sessionId, params.evictFromSeq],
                        [params.accountKey, params.sessionId, params.evictToSeq],
                    );
                    const evictedCount = await deleteByIndexRange(
                        mainStore.index(IDX_MAIN_SESSION_SEQ),
                        mainStore,
                        range,
                    );

                    let nextState: V2SessionCacheState | null = null;
                    if (existing) {
                        nextState = applySessionStatePatch(
                            existing,
                            params.accountKey,
                            params.sessionId,
                            {
                                mainCoverageRanges: subtractMainCoverageRange(
                                    existing.mainCoverageRanges,
                                    params.evictFromSeq,
                                    params.evictToSeq,
                                ),
                            },
                            this.now(),
                            { allowStateReplacement: true },
                        );
                        stateStore.put(nextState);
                    }

                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: {
                            evictedCount,
                            state: nextState ? deepCloneV2(nextState) : null,
                        },
                    };
                },
            );
        });
    }

    async resetSessionMainCacheAtomic(
        params: ResetSessionMainCacheParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState, SessionMainMessageV2>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) return this.activateMemoryOnlyFallback().resetSessionMainCacheAtomic(params);

            return this.runReadWriteTx(
                db,
                [
                    V2_IDB_STORES.ACCOUNT_META,
                    V2_IDB_STORES.MAIN_MESSAGES,
                    V2_IDB_STORES.SESSION_STATE,
                ],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        params.accountKey,
                    );
                    if (params.expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }

                    const stateStore = tx.objectStore(V2_IDB_STORES.SESSION_STATE);
                    const existing = await requestToPromise<V2SessionCacheState | undefined>(
                        stateStore.get([params.accountKey, params.sessionId]),
                    );
                    if (
                        params.expectedStateVersion !== undefined &&
                        (existing?.stateVersion ?? 0) !== params.expectedStateVersion
                    ) {
                        return { committed: false, reason: 'state_version_conflict', currentEpoch };
                    }

                    const mainStore = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES);
                    await deleteByIndexRange(
                        mainStore.index(IDX_MAIN_SESSION),
                        mainStore,
                        this.keyRange!.only([params.accountKey, params.sessionId]),
                    );

                    const winningRows: SessionMainMessageV2[] = [];
                    if (params.snapshotRows) {
                        for (const row of params.snapshotRows) {
                            const cloned = deepCloneV2(row);
                            mainStore.put({
                                accountKey: params.accountKey,
                                sessionId: params.sessionId,
                                id: cloned.id,
                                mainSeq: cloned.mainSeq,
                                row: cloned,
                            } satisfies StoredMainRow);
                            winningRows.push(deepCloneV2(cloned));
                        }
                    }

                    const nextState = applySessionStatePatch(
                        existing ?? null,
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
                    stateStore.put(nextState);

                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: deepCloneV2(nextState),
                        winningRows,
                    };
                },
            );
        });
    }

    async getSessionState(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2SessionCacheState | null> {
        const db = await this.tryOpenDb();
        if (!db) return this.activateMemoryOnlyFallback().getSessionState(accountKey, sessionId);
        const tx = db.transaction(V2_IDB_STORES.SESSION_STATE, 'readonly');
        const state = await requestToPromise<V2SessionCacheState | undefined>(
            tx.objectStore(V2_IDB_STORES.SESSION_STATE).get([accountKey, sessionId]),
        );
        await transactionDone(tx);
        return state ? deepCloneV2(state) : null;
    }

    async updateSessionStateAtomic(
        params: UpdateSessionStateParams,
    ): Promise<EpochGuardedWriteResult<V2SessionCacheState>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) return this.activateMemoryOnlyFallback().updateSessionStateAtomic(params);

            return this.runReadWriteTx(
                db,
                [V2_IDB_STORES.ACCOUNT_META, V2_IDB_STORES.SESSION_STATE],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        params.accountKey,
                    );
                    if (params.expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }
                    const stateStore = tx.objectStore(V2_IDB_STORES.SESSION_STATE);
                    const existing = await requestToPromise<V2SessionCacheState | undefined>(
                        stateStore.get([params.accountKey, params.sessionId]),
                    );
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
                        existing ?? null,
                        params.accountKey,
                        params.sessionId,
                        params.patch,
                        this.now(),
                    );
                    stateStore.put(nextState);
                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: deepCloneV2(nextState),
                    };
                },
            );
        });
    }

    async getMainRowsInRange(
        accountKey: V2AccountKey,
        sessionId: string,
        fromSeq: MainSeq,
        toSeq: MainSeq,
    ): Promise<SessionMainMessageV2[]> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getMainRowsInRange(
                accountKey,
                sessionId,
                fromSeq,
                toSeq,
            );
        }
        const tx = db.transaction(V2_IDB_STORES.MAIN_MESSAGES, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).index(IDX_MAIN_SESSION_SEQ);
        const range = this.keyRange!.bound(
            [accountKey, sessionId, fromSeq],
            [accountKey, sessionId, toSeq],
        );
        const stored = await requestToPromise<StoredMainRow[]>(index.getAll(range));
        await transactionDone(tx);
        return stored.map((s) => deepCloneV2(s.row)).sort((a, b) => a.mainSeq - b.mainSeq);
    }

    async getAllMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<SessionMainMessageV2[]> {
        const db = await this.tryOpenDb();
        if (!db) return this.activateMemoryOnlyFallback().getAllMainRows(accountKey, sessionId);
        const tx = db.transaction(V2_IDB_STORES.MAIN_MESSAGES, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).index(IDX_MAIN_SESSION_SEQ);
        const range = this.keyRange!.bound(
            [accountKey, sessionId, MIN_SEQ],
            [accountKey, sessionId, MAX_SEQ],
        );
        const stored = await requestToPromise<StoredMainRow[]>(index.getAll(range));
        await transactionDone(tx);
        return stored.map((s) => deepCloneV2(s.row)).sort((a, b) => a.mainSeq - b.mainSeq);
    }

    /** Bounded cursor read around `anchorSeq` strictly inside single CoverageRange (P1-1). */
    async getMainRowsAroundSeq(
        accountKey: V2AccountKey,
        sessionId: string,
        anchorSeq: MainSeq,
        limit: number,
    ): Promise<LocalMainWindowPage> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getMainRowsAroundSeq(
                accountKey,
                sessionId,
                anchorSeq,
                limit,
            );
        }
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

        const budget = Math.max(1, limit);
        const covFrom = Math.max(1, coverage.coveredFromSeq);
        const covTo = Math.max(covFrom, coverage.coveredToSeq);
        const beforeBudget = Math.floor((budget - 1) / 2) + 1; // includes anchor itself

        const tx = db.transaction(V2_IDB_STORES.MAIN_MESSAGES, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).index(IDX_MAIN_SESSION_SEQ);

        const olderRange = this.keyRange!.bound(
            [accountKey, sessionId, covFrom],
            [accountKey, sessionId, Math.min(anchorSeq, covTo)],
        );
        const olderRes = await collectCursorBounded<StoredMainRow>(
            index.openCursor(olderRange, 'prev'),
            beforeBudget,
        );

        const afterBudget = Math.max(0, budget - olderRes.items.length);
        let newerItems: StoredMainRow[] = [];
        let hasMoreNewer = false;
        if (anchorSeq < covTo) {
            const newerRange = this.keyRange!.bound(
                [accountKey, sessionId, anchorSeq],
                [accountKey, sessionId, covTo],
                true,
                false,
            );
            const newerRes = await collectCursorBounded<StoredMainRow>(
                index.openCursor(newerRange, 'next'),
                afterBudget,
            );
            newerItems = newerRes.items;
            hasMoreNewer = newerRes.hasMore;
        }

        // If right side had fewer rows than half budget, backfill left side up to budget!
        let olderItems = olderRes.items;
        let hasMoreOlder = olderRes.hasMore;
        const deficit = budget - (olderItems.length + newerItems.length);
        if (deficit > 0 && hasMoreOlder && olderItems.length > 0) {
            const earliestLoadedSeq = olderItems[olderItems.length - 1].mainSeq;
            if (earliestLoadedSeq > covFrom) {
                const extraRange = this.keyRange!.bound(
                    [accountKey, sessionId, covFrom],
                    [accountKey, sessionId, earliestLoadedSeq],
                    false,
                    true,
                );
                const extraRes = await collectCursorBounded<StoredMainRow>(
                    index.openCursor(extraRange, 'prev'),
                    deficit,
                );
                olderItems = [...olderItems, ...extraRes.items];
                hasMoreOlder = extraRes.hasMore;
            }
        }

        await transactionDone(tx);

        const combined = [...olderItems.reverse(), ...newerItems].map((s) => deepCloneV2(s.row));
        return {
            rows: combined,
            coverageRange: { ...coverage },
            hasMoreOlderInCoverage: hasMoreOlder,
            hasMoreNewerInCoverage: hasMoreNewer,
        };
    }

    /** Bounded reverse cursor read of latest `limit` rows strictly inside highest CoverageRange (P1-1). */
    async getLatestMainRows(
        accountKey: V2AccountKey,
        sessionId: string,
        limit: number,
    ): Promise<LocalMainWindowPage> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getLatestMainRows(
                accountKey,
                sessionId,
                limit,
            );
        }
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

        const budget = Math.max(1, limit);
        const tx = db.transaction(V2_IDB_STORES.MAIN_MESSAGES, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).index(IDX_MAIN_SESSION_SEQ);
        const range = this.keyRange!.bound(
            [accountKey, sessionId, Math.max(1, latestRange.coveredFromSeq)],
            [accountKey, sessionId, latestRange.coveredToSeq],
        );
        const { items, hasMore } = await collectCursorBounded<StoredMainRow>(
            index.openCursor(range, 'prev'),
            budget,
        );
        await transactionDone(tx);

        return {
            rows: items.reverse().map((s) => deepCloneV2(s.row)),
            coverageRange: { ...latestRange },
            hasMoreOlderInCoverage: hasMore,
            hasMoreNewerInCoverage: false,
        };
    }

    async getMainRowById(
        accountKey: V2AccountKey,
        sessionId: string,
        id: string,
    ): Promise<SessionMainMessageV2 | null> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getMainRowById(accountKey, sessionId, id);
        }
        const tx = db.transaction(V2_IDB_STORES.MAIN_MESSAGES, 'readonly');
        const stored = await requestToPromise<StoredMainRow | undefined>(
            tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).get([accountKey, sessionId, id]),
        );
        await transactionDone(tx);
        return stored ? deepCloneV2(stored.row) : null;
    }

    async getKnownMainIds(accountKey: V2AccountKey, sessionId: string): Promise<string[]> {
        const db = await this.tryOpenDb();
        if (!db) return this.activateMemoryOnlyFallback().getKnownMainIds(accountKey, sessionId);
        const tx = db.transaction(V2_IDB_STORES.MAIN_MESSAGES, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.MAIN_MESSAGES).index(IDX_MAIN_SESSION);
        const keys = await requestToPromise<IDBValidKey[]>(
            index.getAllKeys(this.keyRange!.only([accountKey, sessionId])),
        );
        await transactionDone(tx);
        return keys
            .map((k) => (Array.isArray(k) ? String(k[2]) : ''))
            .filter((id) => id.length > 0);
    }

    // --- Process Stream ---

    async upsertProcessRowsAtomic(
        params: UpsertProcessRowsParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) return this.activateMemoryOnlyFallback().upsertProcessRowsAtomic(params);

            return this.runReadWriteTx(
                db,
                [
                    V2_IDB_STORES.ACCOUNT_META,
                    V2_IDB_STORES.PROCESS_MESSAGES,
                    V2_IDB_STORES.TURN_PROCESS_STATE,
                ],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        params.accountKey,
                    );
                    if (params.expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }

                    const stateStore = tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE);
                    const existingState = await requestToPromise<
                        V2TurnProcessCacheState | undefined
                    >(stateStore.get([params.accountKey, params.sessionId, params.turnId]));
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

                    const procStore = tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES);
                    const bySeq = procStore.index(IDX_PROC_TURN_SEQ);
                    const winningRows: SessionProcessMessageV2[] = [];

                    for (const incoming of params.rows) {
                        const clonedIncoming = deepCloneV2(incoming);
                        const seqMatches = await requestToPromise<StoredProcessRow[]>(
                            bySeq.getAll([
                                params.accountKey,
                                params.sessionId,
                                params.turnId,
                                clonedIncoming.processSeq,
                            ]),
                        );
                        for (const match of seqMatches) {
                            if (match.id !== clonedIncoming.id) {
                                procStore.delete([
                                    params.accountKey,
                                    params.sessionId,
                                    params.turnId,
                                    match.id,
                                ]);
                            }
                        }
                        const existing = await requestToPromise<StoredProcessRow | undefined>(
                            procStore.get([
                                params.accountKey,
                                params.sessionId,
                                params.turnId,
                                clonedIncoming.id,
                            ]),
                        );
                        if (
                            shouldOverwriteCachedRow(
                                existing?.row,
                                clonedIncoming,
                                params.forceOverwrite,
                            )
                        ) {
                            procStore.put({
                                accountKey: params.accountKey,
                                sessionId: params.sessionId,
                                turnId: params.turnId,
                                id: clonedIncoming.id,
                                processSeq: clonedIncoming.processSeq,
                                row: clonedIncoming,
                            } satisfies StoredProcessRow);
                            winningRows.push(deepCloneV2(clonedIncoming));
                        } else if (existing) {
                            winningRows.push(deepCloneV2(existing.row));
                        }
                    }

                    const nextState = applyTurnProcessStatePatch(
                        existingState ?? null,
                        params.accountKey,
                        params.sessionId,
                        params.turnId,
                        params.statePatch,
                        this.now(),
                    );
                    stateStore.put(nextState);

                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: deepCloneV2(nextState),
                        winningRows,
                    };
                },
            );
        });
    }

    async evictProcessRowsAtomic(
        params: EvictProcessRowsParams,
    ): Promise<
        EpochGuardedWriteResult<{ evictedCount: number; state: V2TurnProcessCacheState | null }>
    > {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) return this.activateMemoryOnlyFallback().evictProcessRowsAtomic(params);

            return this.runReadWriteTx(
                db,
                [
                    V2_IDB_STORES.ACCOUNT_META,
                    V2_IDB_STORES.PROCESS_MESSAGES,
                    V2_IDB_STORES.TURN_PROCESS_STATE,
                ],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        params.accountKey,
                    );
                    if (params.expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }

                    const stateStore = tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE);
                    const existing = await requestToPromise<
                        V2TurnProcessCacheState | undefined
                    >(stateStore.get([params.accountKey, params.sessionId, params.turnId]));
                    if (
                        params.expectedStateVersion !== undefined &&
                        (existing?.stateVersion ?? 0) !== params.expectedStateVersion
                    ) {
                        return { committed: false, reason: 'state_version_conflict', currentEpoch };
                    }

                    const procStore = tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES);
                    const range = this.keyRange!.bound(
                        [
                            params.accountKey,
                            params.sessionId,
                            params.turnId,
                            params.evictFromProcessSeq,
                        ],
                        [
                            params.accountKey,
                            params.sessionId,
                            params.turnId,
                            params.evictToProcessSeq,
                        ],
                    );
                    const evictedCount = await deleteByIndexRange(
                        procStore.index(IDX_PROC_TURN_SEQ),
                        procStore,
                        range,
                    );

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
                        stateStore.put(nextState);
                    }

                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: {
                            evictedCount,
                            state: nextState ? deepCloneV2(nextState) : null,
                        },
                    };
                },
            );
        });
    }

    async resetTurnProcessCacheAtomic(
        params: ResetTurnProcessCacheParams,
    ): Promise<EpochGuardedWriteResult<V2TurnProcessCacheState, SessionProcessMessageV2>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) return this.activateMemoryOnlyFallback().resetTurnProcessCacheAtomic(params);

            return this.runReadWriteTx(
                db,
                [
                    V2_IDB_STORES.ACCOUNT_META,
                    V2_IDB_STORES.PROCESS_MESSAGES,
                    V2_IDB_STORES.TURN_PROCESS_STATE,
                ],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        params.accountKey,
                    );
                    if (params.expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }

                    const stateStore = tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE);
                    const existing = await requestToPromise<
                        V2TurnProcessCacheState | undefined
                    >(stateStore.get([params.accountKey, params.sessionId, params.turnId]));
                    if (
                        params.expectedStateVersion !== undefined &&
                        (existing?.stateVersion ?? 0) !== params.expectedStateVersion
                    ) {
                        return { committed: false, reason: 'state_version_conflict', currentEpoch };
                    }

                    const procStore = tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES);
                    await deleteByIndexRange(
                        procStore.index(IDX_PROC_TURN_SEQ),
                        procStore,
                        this.keyRange!.bound(
                            [params.accountKey, params.sessionId, params.turnId, MIN_SEQ],
                            [params.accountKey, params.sessionId, params.turnId, MAX_SEQ],
                        ),
                    );

                    const winningRows: SessionProcessMessageV2[] = [];
                    if (params.snapshotRows) {
                        for (const row of params.snapshotRows) {
                            const cloned = deepCloneV2(row);
                            procStore.put({
                                accountKey: params.accountKey,
                                sessionId: params.sessionId,
                                turnId: params.turnId,
                                id: cloned.id,
                                processSeq: cloned.processSeq,
                                row: cloned,
                            } satisfies StoredProcessRow);
                            winningRows.push(deepCloneV2(cloned));
                        }
                    }

                    const nextState = applyTurnProcessStatePatch(
                        existing ?? null,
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
                    stateStore.put(nextState);

                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: deepCloneV2(nextState),
                        winningRows,
                    };
                },
            );
        });
    }

    async getTurnProcessState(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
    ): Promise<V2TurnProcessCacheState | null> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getTurnProcessState(
                accountKey,
                sessionId,
                turnId,
            );
        }
        const tx = db.transaction(V2_IDB_STORES.TURN_PROCESS_STATE, 'readonly');
        const state = await requestToPromise<V2TurnProcessCacheState | undefined>(
            tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE).get([accountKey, sessionId, turnId]),
        );
        await transactionDone(tx);
        return state ? deepCloneV2(state) : null;
    }

    async getAllSessionTurnProcessStates(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2TurnProcessCacheState[]> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getAllSessionTurnProcessStates(
                accountKey,
                sessionId,
            );
        }
        const tx = db.transaction(V2_IDB_STORES.TURN_PROCESS_STATE, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.TURN_PROCESS_STATE).index(IDX_SESSION);
        const rows = await requestToPromise<V2TurnProcessCacheState[]>(
            index.getAll(this.keyRange!.only([accountKey, sessionId])),
        );
        await transactionDone(tx);
        return rows.map(deepCloneV2);
    }

    async getProcessRows(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        range?: { fromProcessSeq: ProcessSeq; toProcessSeq: ProcessSeq },
    ): Promise<SessionProcessMessageV2[]> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getProcessRows(
                accountKey,
                sessionId,
                turnId,
                range,
            );
        }
        const tx = db.transaction(V2_IDB_STORES.PROCESS_MESSAGES, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES).index(IDX_PROC_TURN_SEQ);
        const keyRange = this.keyRange!.bound(
            [accountKey, sessionId, turnId, range?.fromProcessSeq ?? MIN_SEQ],
            [accountKey, sessionId, turnId, range?.toProcessSeq ?? MAX_SEQ],
        );
        const stored = await requestToPromise<StoredProcessRow[]>(index.getAll(keyRange));
        await transactionDone(tx);
        return stored.map((s) => deepCloneV2(s.row)).sort((a, b) => a.processSeq - b.processSeq);
    }

    async getProcessRowsWindow(
        accountKey: V2AccountKey,
        sessionId: string,
        turnId: string,
        options: { mode: 'latest' | 'before_seq' | 'after_seq'; seq?: ProcessSeq; limit: number },
    ): Promise<LocalProcessWindowPage> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getProcessRowsWindow(
                accountKey,
                sessionId,
                turnId,
                options,
            );
        }
        const limit = Math.max(1, options.limit);
        const tx = db.transaction(V2_IDB_STORES.PROCESS_MESSAGES, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.PROCESS_MESSAGES).index(IDX_PROC_TURN_SEQ);

        if (options.mode === 'latest') {
            const range = this.keyRange!.bound(
                [accountKey, sessionId, turnId, MIN_SEQ],
                [accountKey, sessionId, turnId, MAX_SEQ],
            );
            const { items, hasMore } = await collectCursorBounded<StoredProcessRow>(
                index.openCursor(range, 'prev'),
                limit,
            );
            await transactionDone(tx);
            return {
                rows: items.reverse().map((s) => deepCloneV2(s.row)),
                hasMoreOlderInCache: hasMore,
                hasMoreNewerInCache: false,
            };
        }
        if (options.mode === 'before_seq') {
            const seq = options.seq ?? MAX_SEQ;
            const range = this.keyRange!.bound(
                [accountKey, sessionId, turnId, MIN_SEQ],
                [accountKey, sessionId, turnId, seq],
                false,
                true,
            );
            const { items, hasMore } = await collectCursorBounded<StoredProcessRow>(
                index.openCursor(range, 'prev'),
                limit,
            );
            await transactionDone(tx);
            return {
                rows: items.reverse().map((s) => deepCloneV2(s.row)),
                hasMoreOlderInCache: hasMore,
                hasMoreNewerInCache: true,
            };
        }

        const seq = options.seq ?? MIN_SEQ;
        const range = this.keyRange!.bound(
            [accountKey, sessionId, turnId, seq],
            [accountKey, sessionId, turnId, MAX_SEQ],
            true,
            false,
        );
        const { items, hasMore } = await collectCursorBounded<StoredProcessRow>(
            index.openCursor(range, 'next'),
            limit,
        );
        await transactionDone(tx);
        return {
            rows: items.map((s) => deepCloneV2(s.row)),
            hasMoreOlderInCache: true,
            hasMoreNewerInCache: hasMore,
        };
    }

    // --- Reading Position ---

    async getReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
    ): Promise<V2PersistedReadingPosition | null> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getReadingPosition(accountKey, sessionId);
        }
        const tx = db.transaction(V2_IDB_STORES.READING_POSITION, 'readonly');
        const stored = await requestToPromise<StoredReadingPosition | undefined>(
            tx.objectStore(V2_IDB_STORES.READING_POSITION).get([accountKey, sessionId]),
        );
        await transactionDone(tx);
        return stored ? deepCloneV2(stored.position) : null;
    }

    async saveReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        position: V2PersistedReadingPosition,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<V2PersistedReadingPosition>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) {
                return this.activateMemoryOnlyFallback().saveReadingPosition(
                    accountKey,
                    sessionId,
                    position,
                    expectedCacheEpoch,
                );
            }
            return this.runReadWriteTx(
                db,
                [V2_IDB_STORES.ACCOUNT_META, V2_IDB_STORES.READING_POSITION],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        accountKey,
                    );
                    if (expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }
                    const cloned = deepCloneV2(position);
                    tx.objectStore(V2_IDB_STORES.READING_POSITION).put({
                        accountKey,
                        sessionId,
                        position: cloned,
                    } satisfies StoredReadingPosition);
                    return {
                        committed: true,
                        cacheEpoch: currentEpoch,
                        value: deepCloneV2(cloned),
                    };
                },
            );
        });
    }

    async clearReadingPosition(
        accountKey: V2AccountKey,
        sessionId: string,
        expectedCacheEpoch?: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<void>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) {
                return this.activateMemoryOnlyFallback().clearReadingPosition(
                    accountKey,
                    sessionId,
                    expectedCacheEpoch,
                );
            }
            return this.runReadWriteTx(
                db,
                [V2_IDB_STORES.ACCOUNT_META, V2_IDB_STORES.READING_POSITION],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        accountKey,
                    );
                    if (expectedCacheEpoch !== undefined && expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }
                    tx.objectStore(V2_IDB_STORES.READING_POSITION).delete([accountKey, sessionId]);
                    return { committed: true, cacheEpoch: currentEpoch, value: undefined };
                },
            );
        });
    }

    // --- Row Heights ---

    async getRowHeights(keys: readonly RowHeightCacheKey[]): Promise<Map<string, number>> {
        const db = await this.tryOpenDb();
        if (!db) return this.activateMemoryOnlyFallback().getRowHeights(keys);
        const result = new Map<string, number>();
        if (keys.length === 0) return result;
        const tx = db.transaction(V2_IDB_STORES.ROW_HEIGHTS, 'readonly');
        const store = tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS);
        const fullKeys = keys.map(formatHeightKey);
        const rows = await Promise.all(
            fullKeys.map((k) => requestToPromise<StoredRowHeight | undefined>(store.get(k))),
        );
        await transactionDone(tx);
        for (const row of rows) {
            if (row) {
                result.set(row.fullKey, row.height);
            }
        }
        return result;
    }

    async getSessionRowHeights(
        accountKey: V2AccountKey,
        sessionId: string,
        layoutFilter: V2RowHeightLayoutFilter,
    ): Promise<Map<string, number>> {
        const db = await this.tryOpenDb();
        if (!db) {
            return this.activateMemoryOnlyFallback().getSessionRowHeights(
                accountKey,
                sessionId,
                layoutFilter,
            );
        }
        const tx = db.transaction(V2_IDB_STORES.ROW_HEIGHTS, 'readonly');
        const index = tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS).index(IDX_HEIGHT_SESSION_LAYOUT);
        const sig = formatLayoutSignature(layoutFilter);
        const rows = await requestToPromise<StoredRowHeight[]>(
            index.getAll(this.keyRange!.only([accountKey, sessionId, sig])),
        );
        await transactionDone(tx);
        const result = new Map<string, number>();
        for (const row of rows) {
            result.set(row.fullKey, row.height);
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
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) {
                return this.activateMemoryOnlyFallback().upsertRowHeights(
                    records,
                    expectedCacheEpoch,
                );
            }
            return this.runReadWriteTx(
                db,
                [V2_IDB_STORES.ACCOUNT_META, V2_IDB_STORES.ROW_HEIGHTS],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        accountKey,
                    );
                    if (expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }
                    const store = tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS);
                    const ts = this.now();
                    let count = 0;
                    for (const rec of records) {
                        if (rec.key.accountKey !== accountKey) {
                            throw new Error(
                                'upsertRowHeights batch must belong to a single accountKey',
                            );
                        }
                        store.put({
                            fullKey: formatHeightKey(rec.key),
                            accountKey: rec.key.accountKey,
                            sessionId: rec.key.sessionId,
                            layoutSignature: formatLayoutSignature(rec.key),
                            height: rec.height,
                            measuredAt: rec.measuredAt ?? ts,
                        } satisfies StoredRowHeight);
                        count += 1;
                    }
                    return { committed: true, cacheEpoch: currentEpoch, value: count };
                },
            );
        });
    }

    async pruneRowHeightsForSession(
        accountKey: V2AccountKey,
        sessionId: string,
        maxEntries: number,
        expectedCacheEpoch: CacheEpoch,
    ): Promise<EpochGuardedWriteResult<number>> {
        return this.enqueueWrite(async () => {
            const db = await this.tryOpenDb();
            if (!db) {
                return this.activateMemoryOnlyFallback().pruneRowHeightsForSession(
                    accountKey,
                    sessionId,
                    maxEntries,
                    expectedCacheEpoch,
                );
            }
            return this.runReadWriteTx(
                db,
                [V2_IDB_STORES.ACCOUNT_META, V2_IDB_STORES.ROW_HEIGHTS],
                async (tx) => {
                    const currentEpoch = await this.readEpochInTx(
                        tx.objectStore(V2_IDB_STORES.ACCOUNT_META),
                        accountKey,
                    );
                    if (expectedCacheEpoch !== currentEpoch) {
                        return { committed: false, reason: 'stale_cache_epoch', currentEpoch };
                    }
                    const store = tx.objectStore(V2_IDB_STORES.ROW_HEIGHTS);
                    const rows = await requestToPromise<StoredRowHeight[]>(
                        store.index(IDX_SESSION).getAll(this.keyRange!.only([accountKey, sessionId])),
                    );
                    rows.sort((a, b) => b.measuredAt - a.measuredAt);
                    const keep = Math.max(0, maxEntries);
                    let pruned = 0;
                    for (let i = keep; i < rows.length; i++) {
                        store.delete(rows[i].fullKey);
                        pruned += 1;
                    }
                    return { committed: true, cacheEpoch: currentEpoch, value: pruned };
                },
            );
        });
    }
}

export function createIndexedDBChatV2Repository(
    options: IndexedDBChatV2RepositoryOptions = {},
): IndexedDBChatV2Repository {
    return new IndexedDBChatV2Repository(options);
}

/**
 * Default Web/Node platform repository:
 * - Uses IndexedDB in browser environments; explicitly degrades to `memory_only` if unavailable or restricted.
 */
export const chatV2Repository: ChatV2Repository = new IndexedDBChatV2Repository();
