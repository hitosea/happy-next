import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    values: new Map<string, string>(),
    set: vi.fn((key: string, value: string): void => { mocks.values.set(key, value); }),
}));

vi.mock('react-native-mmkv', () => ({
    MMKV: class {
        getString(key: string) { return mocks.values.get(key); }
        set(key: string, value: string) { mocks.set(key, value); }
        delete(key: string) { mocks.values.delete(key); }
        getAllKeys() { return Array.from(mocks.values.keys()); }
        clearAll() { mocks.values.clear(); }
    },
}));

async function flushMicrotasks(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('web IndexedDB cache migration and persistence', () => {
    beforeEach(async () => {
        mocks.values.clear();
        mocks.set.mockReset();
        mocks.set.mockImplementation((key: string, value: string): void => {
            mocks.values.set(key, value);
        });
        vi.resetModules();
        const { clearWebCacheStore } = await import('./webCacheStore');
        await clearWebCacheStore();
    });

    it('stores large sessions cache in IndexedDB without touching MMKV/localStorage', async () => {
        const { loadSessionsCache, saveSessionsCache } = await import('./persistence');
        const largePath = '/workspace/' + 'a'.repeat(2_000_000);
        saveSessionsCache('account-large', {
            lastSessionsCursorMs: 999,
            sessions: {
                s1: { id: 's1', active: false, activeAt: 100, metadata: { path: largePath, host: 'macbook' } },
            },
            sharedSessions: {},
            sessionDataKeys: { s1: 'key-1' },
        } as any);
        await flushMicrotasks();

        // MMKV (localStorage on web) is never written for sessions cache
        expect(mocks.set).not.toHaveBeenCalled();
        expect(mocks.values.has('sessions-cache-v2:account-large')).toBe(false);

        const loaded = await loadSessionsCache('account-large');
        expect(loaded).not.toBeNull();
        expect(loaded?.lastSessionsCursorMs).toBe(999);
        expect(loaded?.sessions.s1.metadata?.path.length).toBe(largePath.length);
    });

    it('migrates legacy localStorage sessions cache into IndexedDB and deletes the legacy key', async () => {
        const { loadSessionsCache } = await import('./persistence');
        const { getWebCacheItem } = await import('./webCacheStore');

        const legacyPayload = JSON.stringify({
            version: 2,
            savedAt: 1000,
            lastSessionsCursorMs: 456,
            sessions: { s1: { id: 's1', active: false, activeAt: 50 } },
            sharedSessions: {},
            sessionDataKeys: {},
        });
        mocks.values.set('sessions-cache-v2:legacy-acct', legacyPayload);

        const loaded = await loadSessionsCache('legacy-acct');
        expect(loaded?.lastSessionsCursorMs).toBe(456);
        expect(mocks.values.has('sessions-cache-v2:legacy-acct')).toBe(false);
        expect(await getWebCacheItem('sessions-cache-v2:legacy-acct')).toBe(legacyPayload);
    });

    it('migrates LRU caches and DooTask/shared caches off MMKV into IndexedDB', async () => {
        const {
            loadDooTaskInboxUsersCache,
            loadDooTaskUserCacheAsync,
            loadSharedByMeCache,
            mmkvCacheStorage,
            saveDooTaskUserCache,
        } = await import('./persistence');
        const { getWebCacheItem } = await import('./webCacheStore');

        mocks.values.set('github-data-cache-v2', JSON.stringify({ entries: [['k1', { items: [1, 2] }, 1000]] }));
        mocks.values.set('dootask-inbox-users-cache-v1', JSON.stringify({
            key: 'https://dt|1',
            users: [{ userid: 42, nickname: 'Alice' }],
            fetchedAt: 1000,
        }));
        mocks.values.set('shared-by-me-u1', JSON.stringify([{ id: 'sh1' }]));

        const ghAdapter = mmkvCacheStorage('github-data-cache-v2');
        const ghRaw = await ghAdapter.loadAsync?.();
        expect(ghRaw).toContain('k1');
        expect(mocks.values.has('github-data-cache-v2')).toBe(false);
        expect(await getWebCacheItem('github-data-cache-v2')).toBe(ghRaw);

        const inboxUsers = await loadDooTaskInboxUsersCache('https://dt|1');
        expect(inboxUsers).toEqual([{ userid: 42, nickname: 'Alice' }]);
        expect(mocks.values.has('dootask-inbox-users-cache-v1')).toBe(false);

        const sharedByMe = await loadSharedByMeCache('u1');
        expect(sharedByMe).toEqual([{ id: 'sh1' }]);
        expect(mocks.values.has('shared-by-me-u1')).toBe(false);

        saveDooTaskUserCache({ 7: 'Bob' }, { 7: null }, { 7: null }, 2000);
        await flushMicrotasks();
        expect(mocks.values.has('dootask-user-cache')).toBe(false);
        const restoredUsers = await loadDooTaskUserCacheAsync();
        expect(restoredUsers).toEqual({ cache: { 7: 'Bob' }, avatars: { 7: null }, disabledAt: { 7: null }, fetchedAt: 2000 });
    });

    it('clears both MMKV and IndexedDB on clearPersistence', async () => {
        const { clearPersistence, loadSessionsCache, saveSessionsCache, saveSettings } = await import('./persistence');
        saveSettings({} as any, 1);
        saveSessionsCache('acct-clear', {
            lastSessionsCursorMs: 123,
            sessions: { s1: { id: 's1', active: true, activeAt: 100 } },
            sharedSessions: {},
            sessionDataKeys: {},
        } as any);
        await flushMicrotasks();

        await clearPersistence();
        expect(mocks.values.size).toBe(0);
        expect(await loadSessionsCache('acct-clear')).toBeNull();
    });
});
