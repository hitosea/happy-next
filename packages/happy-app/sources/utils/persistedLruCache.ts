/**
 * Small LRU cache with optional best-effort persistence. Entries are kept in
 * recency order (oldest first) and written back as one serialized blob.
 */

export interface PersistedCacheStorage {
    load(): string | undefined;
    /** Optional async loader (e.g. Web IndexedDB). Hydrated entries merge beneath any newer in-memory writes. */
    loadAsync?(): Promise<string | undefined>;
    save(raw: string): void;
    remove(): void;
}

export interface PersistedLruCache<V> {
    get(key: string): V | undefined;
    has(key: string): boolean;
    set(key: string, value: V): void;
    delete(key: string): void;
    clear(): void;
}

type Entry<V> = { value: V; savedAt: number };
type SerializedEntry = [key: string, value: unknown, savedAt: number];

export function createPersistedLruCache<V>(options: {
    maxSize: number;
    /** Entries older than this are dropped on read and on load. */
    maxAgeMs?: number;
    /** Optional cap on the serialized JSON length written to persistence; oldest entries are dropped first. */
    maxSerializedChars?: number;
    /** Optional callback invoked once async hydration finishes with at least one restored entry. */
    onHydrated?: () => void;
    storage?: PersistedCacheStorage | null;
    now?: () => number;
}): PersistedLruCache<V> {
    const { maxSize, maxAgeMs, maxSerializedChars, onHydrated, storage } = options;
    const now = options.now ?? Date.now;
    const entries = new Map<string, Entry<V>>();
    const deletedKeys = new Set<string>();
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    let generation = 0;

    const isExpired = (entry: Entry<V>) => maxAgeMs !== undefined && now() - entry.savedAt > maxAgeMs;

    const persistNow = () => {
        saveTimer = null;
        if (!storage) return;
        try {
            const serialized: SerializedEntry[] = [];
            for (const [key, entry] of entries) serialized.push([key, entry.value, entry.savedAt]);
            let raw = JSON.stringify({ entries: serialized });
            if (maxSerializedChars !== undefined) {
                while (raw.length > maxSerializedChars && serialized.length > 0) {
                    serialized.shift();
                    raw = serialized.length > 0 ? JSON.stringify({ entries: serialized }) : '';
                }
                if (serialized.length === 0) {
                    storage.remove();
                    return;
                }
            }
            storage.save(raw);
        } catch { /* best effort */ }
    };

    // Coalesce writes made in the same tick (e.g. a prefetch filling several keys).
    const schedulePersist = () => {
        if (!storage || saveTimer) return;
        saveTimer = setTimeout(persistNow, 0);
    };

    const hydrateFromRaw = (raw: string | undefined): boolean => {
        if (!raw) return false;
        try {
            const parsed = JSON.parse(raw);
            if (!parsed || !Array.isArray(parsed.entries)) return false;

            const hydrated = new Map<string, Entry<V>>();
            for (const item of parsed.entries as SerializedEntry[]) {
                if (!Array.isArray(item) || typeof item[0] !== 'string' || typeof item[2] !== 'number') continue;
                const key = item[0];
                if (deletedKeys.has(key) || entries.has(key)) continue;
                const entry = { value: item[1] as V, savedAt: item[2] };
                if (!isExpired(entry)) hydrated.set(key, entry);
            }
            if (hydrated.size === 0) return false;

            // Keep hydrated entries older than any entries written before hydration resolved.
            const liveEntries = Array.from(entries.entries());
            entries.clear();
            for (const [k, v] of hydrated) entries.set(k, v);
            for (const [k, v] of liveEntries) entries.set(k, v);
            while (entries.size > maxSize) entries.delete(entries.keys().next().value!);
            return true;
        } catch {
            /* ignore corrupt cache */
            return false;
        }
    };

    if (storage) {
        try {
            hydrateFromRaw(storage.load());
        } catch { /* ignore corrupt cache */ }

        if (typeof storage.loadAsync === 'function') {
            const loadGen = generation;
            void storage.loadAsync().then((raw) => {
                if (loadGen !== generation) return;
                if (hydrateFromRaw(raw)) {
                    try { onHydrated?.(); } catch { /* ignore listener errors */ }
                }
            }).catch(() => { /* best effort */ });
        }
    }

    const read = (key: string): Entry<V> | undefined => {
        const entry = entries.get(key);
        if (!entry) return undefined;
        if (isExpired(entry)) {
            entries.delete(key);
            deletedKeys.add(key);
            schedulePersist();
            return undefined;
        }
        return entry;
    };

    return {
        get: (key) => read(key)?.value,
        has: (key) => read(key) !== undefined,
        set: (key, value) => {
            deletedKeys.delete(key);
            if (entries.has(key)) {
                entries.delete(key);
            } else if (entries.size >= maxSize) {
                entries.delete(entries.keys().next().value!);
            }
            entries.set(key, { value, savedAt: now() });
            schedulePersist();
        },
        delete: (key) => {
            deletedKeys.add(key);
            if (entries.delete(key)) schedulePersist();
        },
        clear: () => {
            generation += 1;
            entries.clear();
            deletedKeys.clear();
            if (saveTimer) {
                clearTimeout(saveTimer);
                saveTimer = null;
            }
            try { storage?.remove(); } catch { /* best effort */ }
        },
    };
}
