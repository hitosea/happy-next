/**
 * Lightweight IndexedDB key-value store for large Web / macOS desktop caches
 * (sessions cache, GitHub/DooTask caches, orchestrator caches, etc.).
 *
 * Moving large reconstructible caches out of `localStorage` avoids WebKit's
 * ~5 MB per-origin quota while still allowing large accounts to hydrate
 * instantly on cold start. Native iOS/Android keep using MMKV directly.
 */

const DB_NAME = 'happy-cache-v1';
const DB_VERSION = 1;
const STORE_NAME = 'kv';

type CacheRecord = {
    key: string;
    value: string;
    updatedAt: number;
};

let dbPromise: Promise<IDBDatabase> | null = null;

export function isWebCacheStoreAvailable(): boolean {
    try {
        return typeof indexedDB !== 'undefined' && indexedDB !== null;
    } catch {
        return false;
    }
}

function openDatabase(): Promise<IDBDatabase> {
    if (!isWebCacheStoreAvailable()) {
        return Promise.reject(new Error('IndexedDB is unavailable'));
    }
    if (!dbPromise) {
        dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
            try {
                const request = indexedDB.open(DB_NAME, DB_VERSION);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
                    }
                };
                request.onsuccess = () => {
                    const db = request.result;
                    db.onclose = () => {
                        dbPromise = null;
                    };
                    db.onversionchange = () => {
                        db.close();
                        dbPromise = null;
                    };
                    resolve(db);
                };
                request.onerror = () => {
                    dbPromise = null;
                    reject(request.error ?? new Error('Failed to open IndexedDB cache'));
                };
                request.onblocked = () => {
                    dbPromise = null;
                    reject(new Error('IndexedDB cache open blocked'));
                };
            } catch (error) {
                dbPromise = null;
                reject(error);
            }
        });
    }
    return dbPromise;
}

async function runRequest<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
    const db = await openDatabase();
    return new Promise<T>((resolve, reject) => {
        try {
            const tx = db.transaction(STORE_NAME, mode);
            const store = tx.objectStore(STORE_NAME);
            const request = action(store);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
            tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        } catch (error) {
            reject(error);
        }
    });
}

export async function getWebCacheItem(key: string): Promise<string | undefined> {
    if (!isWebCacheStoreAvailable()) return undefined;
    try {
        const record = await runRequest<CacheRecord | undefined>('readonly', (store) => store.get(key));
        return typeof record?.value === 'string' ? record.value : undefined;
    } catch (error) {
        console.warn(`[webCacheStore] Failed to read key "${key}":`, error);
        return undefined;
    }
}

export async function setWebCacheItem(key: string, value: string): Promise<boolean> {
    if (!isWebCacheStoreAvailable()) return false;
    try {
        const record: CacheRecord = { key, value, updatedAt: Date.now() };
        await runRequest('readwrite', (store) => store.put(record));
        return true;
    } catch (error) {
        console.warn(`[webCacheStore] Failed to write key "${key}":`, error);
        return false;
    }
}

export async function deleteWebCacheItem(key: string): Promise<void> {
    if (!isWebCacheStoreAvailable()) return;
    try {
        await runRequest('readwrite', (store) => store.delete(key));
    } catch (error) {
        console.warn(`[webCacheStore] Failed to delete key "${key}":`, error);
    }
}

export async function clearWebCacheStore(): Promise<void> {
    if (!isWebCacheStoreAvailable()) return;
    try {
        await runRequest('readwrite', (store) => store.clear());
    } catch (error) {
        console.warn('[webCacheStore] Failed to clear IndexedDB cache:', error);
    }
}

/**
 * Helper for migrating a key from legacy MMKV (`localStorage` on web) into
 * IndexedDB on first read, then deleting the legacy key to reclaim quota.
 */
export async function readWebCacheWithLegacyMigration(
    key: string,
    readLegacy: () => string | undefined,
    deleteLegacy: () => void,
): Promise<string | undefined> {
    const idbValue = await getWebCacheItem(key);
    let legacyValue: string | undefined;
    try {
        legacyValue = readLegacy();
    } catch {
        legacyValue = undefined;
    }

    if (idbValue !== undefined) {
        if (legacyValue !== undefined) {
            deleteLegacy();
        }
        return idbValue;
    }

    if (legacyValue !== undefined) {
        const migrated = await setWebCacheItem(key, legacyValue);
        if (migrated) {
            deleteLegacy();
        }
        return legacyValue;
    }

    return undefined;
}
