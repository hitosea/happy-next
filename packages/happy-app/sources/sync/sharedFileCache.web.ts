/**
 * Shared images kept in the browser (IndexedDB), the web side of sharedFileCache.ts: the least
 * recently used go once the total passes the cap. Object URLs live for the page, so a picture seen
 * once in this tab shows again without waiting.
 */

const MAX_CACHE_BYTES = 300 * 1024 * 1024;
// Keep decoded Blob URLs bounded so long-lived desktop WebKit sessions don't pin hundreds of
// image backing stores in RAM/VRAM (`owned unmapped (graphics)`); evicted entries still reload
// immediately from the 300 MB IndexedDB store above.
const MAX_LIVE_OBJECT_URLS = 40;
const STORE = 'files';

type Entry = { key: string; blob: Blob; size: number; usedAt: number };

const urls = new Map<string, string>();
let database: Promise<IDBDatabase> | null = null;

function revokeUrl(key: string) {
    const existing = urls.get(key);
    if (!existing) return;
    urls.delete(key);
    try {
        URL.revokeObjectURL(existing);
    } catch {
        // Ignore invalid/already-revoked object URLs.
    }
}

function touchUrl(key: string, url: string) {
    urls.delete(key);
    urls.set(key, url);
    while (urls.size > MAX_LIVE_OBJECT_URLS) {
        const oldestKey = urls.keys().next().value;
        if (oldestKey === undefined) break;
        revokeUrl(oldestKey);
    }
}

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
    }
    touchUrl(key, url);
    return url;
}

export function peekCachedSharedFile(key: string): string | null {
    const known = urls.get(key);
    if (!known) return null;
    touchUrl(key, known);
    return known;
}

export async function readCachedSharedFile(key: string): Promise<string | null> {
    const known = urls.get(key);
    if (known) {
        touchUrl(key, known);
        return known;
    }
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
        revokeUrl(entry.key);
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

type SharedFileCacheWriter = {
    start: (metadata: { path: string; mimeType: string }) => void;
    write: (data: Uint8Array<ArrayBuffer>) => void;
    commit: () => Promise<string>;
    abort: () => void;
};

/** Accumulates the file's chunks as a Blob, then keeps it in IndexedDB for the next visit. */
export function createSharedFileCacheWriter(key: string, _name: string, mimeType: string): SharedFileCacheWriter {
    let parts: Uint8Array<ArrayBuffer>[] = [];
    let resolvedMime = mimeType;
    let started = false;
    let aborted = false;
    return {
        start(metadata) {
            parts = [];
            resolvedMime = mimeType || metadata.mimeType;
            started = true;
            aborted = false;
        },
        write(data) {
            if (aborted || !started) return;
            parts.push(data);
        },
        async commit() {
            if (aborted || !started) throw new Error('Cache writer closed');
            const blob = new Blob(parts as Uint8Array<ArrayBuffer>[], { type: resolvedMime });
            parts = [];
            started = false;
            await run('readwrite', (store) => store.put({ key, blob, size: blob.size, usedAt: Date.now() } satisfies Entry))
                .then(evict)
                .catch(() => {});
            return urlFor(key, blob);
        },
        abort() {
            aborted = true;
            started = false;
            parts = [];
        },
    };
}
