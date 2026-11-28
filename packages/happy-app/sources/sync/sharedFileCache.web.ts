/**
 * Shared images kept in the browser (IndexedDB), the web side of sharedFileCache.ts: the least
 * recently used go once the total passes the cap. Object URLs live for the page, so a picture seen
 * once in this tab shows again without waiting.
 */

const MAX_CACHE_BYTES = 300 * 1024 * 1024;
const STORE = 'files';

type Entry = { key: string; blob: Blob; size: number; usedAt: number };

const urls = new Map<string, string>();
let database: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
    database ??= new Promise((resolve, reject) => {
        const request = indexedDB.open('happy-shared-files', 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    return database;
}

function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return open().then((db) => new Promise<T>((resolve, reject) => {
        const request = action(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    }));
}

function urlFor(key: string, blob: Blob) {
    let url = urls.get(key);
    if (!url) {
        url = URL.createObjectURL(blob);
        urls.set(key, url);
    }
    return url;
}

export function peekCachedSharedFile(key: string): string | null {
    return urls.get(key) ?? null;
}

export async function readCachedSharedFile(key: string): Promise<string | null> {
    const known = urls.get(key);
    if (known) return known;
    const entry = await run<Entry | undefined>('readonly', (store) => store.get(key)).catch(() => undefined);
    if (!entry) return null;
    void run('readwrite', (store) => store.put({ ...entry, usedAt: Date.now() })).catch(() => {});
    return urlFor(key, entry.blob);
}

async function evict() {
    const entries = await run<Entry[]>('readonly', (store) => store.getAll());
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    entries.sort((a, b) => a.usedAt - b.usedAt);
    for (const entry of entries) {
        if (total <= MAX_CACHE_BYTES) break;
        await run('readwrite', (store) => store.delete(entry.key));
        total -= entry.size;
    }
}

export async function cacheSharedFile(key: string, data: Uint8Array, mimeType: string): Promise<string> {
    const blob = new Blob([data as Uint8Array<ArrayBuffer>], { type: mimeType });
    await run('readwrite', (store) => store.put({ key, blob, size: data.length, usedAt: Date.now() } satisfies Entry))
        .then(evict)
        .catch(() => {});
    return urlFor(key, blob);
}
