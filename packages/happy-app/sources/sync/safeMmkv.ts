/**
 * Quota-safe persistence helpers for MMKV and web `localStorage`.
 *
 * On Web and macOS desktop (Tauri WKWebView), `react-native-mmkv` is backed by
 * `window.localStorage` which enforces a strict ~5 MB per-origin quota. Writing
 * any key when storage is full throws `QuotaExceededError` synchronously (in
 * WebKit: `"The quota has been exceeded."`), which crashes React renders and
 * effects if uncaught.
 *
 * When a write hits quota, these helpers progressively evict reconstructible
 * caches (least critical first, never auth/settings/drafts) and retry.
 */

export interface MmkvLike {
    getString?(key: string): string | undefined;
    set(key: string, value: string | number | boolean): void;
    delete(key: string): void;
    getAllKeys?(): string[];
}

export interface SafeMmkvSetOptions {
    /**
     * Whether quota recovery is allowed to evict `sessions-cache-v*` keys.
     * Defaults to `true`. Pass `false` when writing `sessions-cache-v*` itself
     * so we only evict lower-priority caches.
     */
    evictSessionsCache?: boolean;
    /**
     * Optional override for the MMKV instance holding expendable caches
     * (defaults to the registered default MMKV instance, or `storage` itself).
     */
    evictionStorage?: MmkvLike;
}

type EvictionStep =
    | { kind: 'exact'; key: string }
    | { kind: 'prefix'; prefix: string; isSessionsCache?: boolean };

const DEFAULT_MMKV_WEB_PREFIX = 'mmkv.default\\';

/**
 * Reconstructible caches ordered from least important to largest cold-start
 * cache. Auth credentials, user settings, local settings, profile, and drafts
 * are intentionally excluded and never evicted.
 */
const EVICTION_STEPS: readonly EvictionStep[] = [
    { kind: 'prefix', prefix: 'temp_text_' },
    { kind: 'exact', key: 'github-data-cache-v1' },
    { kind: 'exact', key: 'github-data-cache-v2' },
    { kind: 'exact', key: 'dootask-tasks-cache-v1' },
    { kind: 'exact', key: 'orchestrator-run-cache' },
    { kind: 'exact', key: 'orchestrator-title-cache' },
    { kind: 'exact', key: 'mermaid-size-cache-v1' },
    { kind: 'exact', key: 'dootask-inbox-users-cache-v1' },
    { kind: 'exact', key: 'dootask-user-cache' },
    { kind: 'exact', key: 'dootask-columns' },
    { kind: 'exact', key: 'dootask-projects' },
    { kind: 'exact', key: 'dootask-priorities' },
    { kind: 'prefix', prefix: 'shared-by-me-' },
    { kind: 'exact', key: 'agent-models-by-machine' },
    { kind: 'prefix', prefix: 'sessions-cache-v', isSessionsCache: true },
];

let defaultMmkvInstance: MmkvLike | null = null;
const evictionListeners = new Set<(key: string) => void>();

export function registerDefaultMmkv(instance: MmkvLike): void {
    defaultMmkvInstance = instance;
}

export function onMmkvKeyEvicted(listener: (key: string) => void): () => void {
    evictionListeners.add(listener);
    return () => {
        evictionListeners.delete(listener);
    };
}

function notifyKeyEvicted(key: string): void {
    for (const listener of evictionListeners) {
        try {
            listener(key);
        } catch {
            // Never let a listener break quota recovery
        }
    }
}

export function isQuotaExceededError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return typeof error === 'string' && /quota/i.test(error);
    }
    const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
    if (
        candidate.name === 'QuotaExceededError' ||
        candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    ) {
        return true;
    }
    if (candidate.code === 22 || candidate.code === 1014) {
        return true;
    }
    return typeof candidate.message === 'string' && /quota/i.test(candidate.message);
}

function deleteMatchingKeysFromMmkv(
    evictionTarget: MmkvLike,
    step: EvictionStep,
    excludeKey?: string,
): boolean {
    if (step.kind === 'exact') {
        if (step.key === excludeKey) return false;
        const existed = typeof evictionTarget.getString === 'function'
            ? evictionTarget.getString(step.key) !== undefined
            : true;
        if (!existed) return false;
        try {
            evictionTarget.delete(step.key);
            notifyKeyEvicted(step.key);
            return true;
        } catch {
            return false;
        }
    }

    if (typeof evictionTarget.getAllKeys !== 'function') {
        return false;
    }

    let keys: string[];
    try {
        keys = evictionTarget.getAllKeys();
    } catch {
        return false;
    }

    let deletedAny = false;
    for (const key of keys) {
        if (key === excludeKey) continue;
        if (!key.startsWith(step.prefix)) continue;
        try {
            evictionTarget.delete(key);
            notifyKeyEvicted(key);
            deletedAny = true;
        } catch {
            // Continue attempting other keys
        }
    }
    return deletedAny;
}

function deleteMatchingKeysFromWebLocalStorage(
    webStorage: Storage,
    step: EvictionStep,
    excludeKey?: string,
): boolean {
    if (step.kind === 'exact') {
        if (step.key === excludeKey) return false;
        const fullKey = `${DEFAULT_MMKV_WEB_PREFIX}${step.key}`;
        try {
            if (webStorage.getItem(fullKey) === null) return false;
            webStorage.removeItem(fullKey);
            notifyKeyEvicted(step.key);
            return true;
        } catch {
            return false;
        }
    }

    let allKeys: string[];
    try {
        allKeys = Object.keys(webStorage);
    } catch {
        return false;
    }

    const fullPrefix = `${DEFAULT_MMKV_WEB_PREFIX}${step.prefix}`;
    let deletedAny = false;
    for (const fullKey of allKeys) {
        if (!fullKey.startsWith(fullPrefix)) continue;
        const bareKey = fullKey.slice(DEFAULT_MMKV_WEB_PREFIX.length);
        if (bareKey === excludeKey) continue;
        try {
            webStorage.removeItem(fullKey);
            notifyKeyEvicted(bareKey);
            deletedAny = true;
        } catch {
            // Continue attempting other keys
        }
    }
    return deletedAny;
}

/**
 * Safely writes to an MMKV instance. If a quota error occurs (e.g. WebKit's
 * 5 MB `localStorage` limit), progressively evicts expendable caches and retries.
 * Never throws; returns `true` when the value was persisted and `false` otherwise.
 */
export function safeMmkvSet(
    storage: MmkvLike,
    key: string,
    value: string | number | boolean,
    options?: SafeMmkvSetOptions,
): boolean {
    try {
        storage.set(key, value);
        return true;
    } catch (firstError) {
        if (!isQuotaExceededError(firstError)) {
            console.warn(`[storage] Failed to persist key "${key}":`, firstError);
            return false;
        }

        const allowSessionsCacheEviction = options?.evictSessionsCache !== false;
        const evictionTarget = options?.evictionStorage ?? defaultMmkvInstance ?? storage;

        for (const step of EVICTION_STEPS) {
            if (step.kind === 'prefix' && step.isSessionsCache && !allowSessionsCacheEviction) {
                continue;
            }
            const evicted = deleteMatchingKeysFromMmkv(evictionTarget, step, key);
            if (!evicted) continue;

            try {
                storage.set(key, value);
                return true;
            } catch (retryError) {
                if (!isQuotaExceededError(retryError)) {
                    console.warn(`[storage] Failed to persist key "${key}" after cache eviction:`, retryError);
                    return false;
                }
            }
        }

        console.warn(`[storage] Quota exceeded while persisting key "${key}" even after evicting caches.`);
        return false;
    }
}

/**
 * Safely deletes a key from an MMKV instance without throwing.
 */
export function safeMmkvDelete(storage: MmkvLike, key: string): void {
    try {
        storage.delete(key);
    } catch (error) {
        console.warn(`[storage] Failed to delete key "${key}":`, error);
    }
}

/**
 * Safely writes to Web `localStorage` (e.g. auth credentials), evicting
 * expendable MMKV caches if `QuotaExceededError` is encountered.
 */
export function safeLocalStorageSet(key: string, value: string): boolean {
    if (typeof localStorage === 'undefined') return false;
    try {
        localStorage.setItem(key, value);
        return true;
    } catch (firstError) {
        if (!isQuotaExceededError(firstError)) {
            console.warn(`[storage] Failed to persist localStorage key "${key}":`, firstError);
            return false;
        }

        for (const step of EVICTION_STEPS) {
            const evicted = defaultMmkvInstance
                ? deleteMatchingKeysFromMmkv(defaultMmkvInstance, step, key)
                : deleteMatchingKeysFromWebLocalStorage(localStorage, step, key);
            if (!evicted) continue;

            try {
                localStorage.setItem(key, value);
                return true;
            } catch (retryError) {
                if (!isQuotaExceededError(retryError)) {
                    console.warn(`[storage] Failed to persist localStorage key "${key}" after cache eviction:`, retryError);
                    return false;
                }
            }
        }

        console.warn(`[storage] Quota exceeded while persisting localStorage key "${key}" even after evicting caches.`);
        return false;
    }
}
