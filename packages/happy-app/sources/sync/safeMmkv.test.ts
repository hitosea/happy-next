import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    isQuotaExceededError,
    onMmkvKeyEvicted,
    registerDefaultMmkv,
    safeLocalStorageSet,
    safeMmkvSet,
    type MmkvLike,
} from './safeMmkv';

function createQuotaError(message = 'The quota has been exceeded.'): Error {
    const error = new Error(message);
    error.name = 'QuotaExceededError';
    return error;
}

function createQuotaLimitedMmkv(maxChars: number): MmkvLike & { data: Map<string, string> } {
    const data = new Map<string, string>();
    const totalChars = () => {
        let sum = 0;
        for (const [k, v] of data) sum += k.length + v.length;
        return sum;
    };
    return {
        data,
        getString: (key) => data.get(key),
        set: (key, value) => {
            const str = String(value);
            const prev = data.get(key);
            const nextTotal = totalChars() - (prev ? key.length + prev.length : 0) + key.length + str.length;
            if (nextTotal > maxChars) {
                throw createQuotaError();
            }
            data.set(key, str);
        },
        delete: (key) => {
            data.delete(key);
        },
        getAllKeys: () => Array.from(data.keys()),
    };
}

describe('safeMmkv', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
        vi.unstubAllGlobals();
    });

    it('detects WebKit, Chromium, and Firefox quota errors', () => {
        expect(isQuotaExceededError(createQuotaError('The quota has been exceeded.'))).toBe(true);
        expect(isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
        expect(isQuotaExceededError({ code: 22 })).toBe(true);
        expect(isQuotaExceededError({ code: 1014 })).toBe(true);
        expect(isQuotaExceededError(new Error('Setting the value exceeded the quota.'))).toBe(true);
        expect(isQuotaExceededError(new Error('Network offline'))).toBe(false);
        expect(isQuotaExceededError(null)).toBe(false);
    });

    it('evicts least-critical caches progressively and preserves sessions cache when enough space is freed', () => {
        const storage = createQuotaLimitedMmkv(300);
        storage.data.set('settings', 'S'.repeat(80));
        storage.data.set('github-data-cache-v2', 'G'.repeat(100));
        storage.data.set('sessions-cache-v2:acct', 'C'.repeat(80));
        registerDefaultMmkv(storage);

        const evicted: string[] = [];
        const unsubscribe = onMmkvKeyEvicted((key) => evicted.push(key));
        try {
            const ok = safeMmkvSet(storage, 'pending-settings', 'P'.repeat(60));
            expect(ok).toBe(true);
            expect(storage.data.get('pending-settings')).toBe('P'.repeat(60));
            expect(evicted).toEqual(['github-data-cache-v2']);
            expect(storage.data.has('github-data-cache-v2')).toBe(false);
            expect(storage.data.has('sessions-cache-v2:acct')).toBe(true);
            expect(storage.data.has('settings')).toBe(true);
        } finally {
            unsubscribe();
        }
    });

    it('evicts sessions cache when needed for a critical write, but never evicts protected keys', () => {
        const storage = createQuotaLimitedMmkv(220);
        storage.data.set('settings', 'S'.repeat(60));
        storage.data.set('session-drafts', 'D'.repeat(40));
        storage.data.set('sessions-cache-v2:acct', 'C'.repeat(80));
        registerDefaultMmkv(storage);

        const ok = safeMmkvSet(storage, 'new-session-draft-v1', 'N'.repeat(50));
        expect(ok).toBe(true);
        expect(storage.data.has('sessions-cache-v2:acct')).toBe(false);
        expect(storage.data.has('settings')).toBe(true);
        expect(storage.data.has('session-drafts')).toBe(true);
        expect(storage.data.get('new-session-draft-v1')).toBe('N'.repeat(50));
    });

    it('respects evictSessionsCache: false and never throws when still over quota', () => {
        const storage = createQuotaLimitedMmkv(150);
        storage.data.set('sessions-cache-v2:acct', 'C'.repeat(100));
        registerDefaultMmkv(storage);

        const ok = safeMmkvSet(storage, 'orchestrator-run-cache', 'R'.repeat(80), { evictSessionsCache: false });
        expect(ok).toBe(false);
        expect(storage.data.has('sessions-cache-v2:acct')).toBe(true);
    });

    it('evicts expendable default MMKV keys when localStorage.setItem hits quota', () => {
        const map = new Map<string, string>([
            ['mmkv.default\\github-data-cache-v2', 'G'.repeat(120)],
            ['mmkv.default\\settings', 'S'.repeat(40)],
        ]);
        const maxChars = 200;
        const sizeOf = () => {
            let sum = 0;
            for (const [k, v] of map) sum += k.length + v.length;
            return sum;
        };
        const fakeLocalStorage = {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => {
                const prev = map.get(k);
                const next = sizeOf() - (prev ? k.length + prev.length : 0) + k.length + v.length;
                if (next > maxChars) throw createQuotaError();
                map.set(k, v);
            },
            removeItem: (k: string) => {
                map.delete(k);
            },
        };
        const keysProxy = new Proxy(fakeLocalStorage, {
            ownKeys: () => Array.from(map.keys()),
            getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
        });
        vi.stubGlobal('localStorage', keysProxy);
        registerDefaultMmkv(null as unknown as MmkvLike);

        const ok = safeLocalStorageSet('auth_credentials', 'A'.repeat(80));
        expect(ok).toBe(true);
        expect(map.get('auth_credentials')).toBe('A'.repeat(80));
        expect(map.has('mmkv.default\\github-data-cache-v2')).toBe(false);
        expect(map.has('mmkv.default\\settings')).toBe(true);
    });
});
