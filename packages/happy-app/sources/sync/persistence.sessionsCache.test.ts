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
    },
}));

describe('sessions cache persistence', () => {
    beforeEach(() => {
        mocks.values.clear();
        mocks.set.mockReset();
        mocks.set.mockImplementation((key: string, value: string): void => {
            mocks.values.set(key, value);
        });
        vi.resetModules();
    });

    it('skips an identical whole-cache rewrite', async () => {
        const { saveSessionsCache } = await import('./persistence');
        const data = {
            lastSessionsCursorMs: 123,
            sessions: { session: { id: 'session', active: true, activeAt: 100 } },
            sharedSessions: {},
            sessionDataKeys: {},
        } as any;

        saveSessionsCache('account', data);
        saveSessionsCache('account', data);
        expect(mocks.set).toHaveBeenCalledTimes(1);
    });

    it('ignores cursor-only and online-heartbeat changes', async () => {
        const { saveSessionsCache } = await import('./persistence');
        const data = {
            lastSessionsCursorMs: 123,
            sessions: { session: { id: 'session', active: true, activeAt: 100 } },
            sharedSessions: {},
            sessionDataKeys: {},
        } as any;

        saveSessionsCache('account', data);
        data.lastSessionsCursorMs = 124;
        data.sessions.session.activeAt = 200;

        saveSessionsCache('account', data);
        expect(mocks.set).toHaveBeenCalledTimes(1);
    });

    it('writes when durable session content changes', async () => {
        const { saveSessionsCache } = await import('./persistence');
        const data = {
            lastSessionsCursorMs: 123,
            sessions: { session: { id: 'session', active: true, activeAt: 100, metadataVersion: 1 } },
            sharedSessions: {},
            sessionDataKeys: {},
        } as any;

        saveSessionsCache('account', data);
        data.sessions.session.metadataVersion = 2;

        saveSessionsCache('account', data);
        expect(mocks.set).toHaveBeenCalledTimes(2);
    });

    it('evicts sessions cache when saveSettings hits quota without throwing', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { saveSessionsCache, saveSettings } = await import('./persistence');
            saveSessionsCache('account', {
                lastSessionsCursorMs: 123,
                sessions: { session: { id: 'session', active: true, activeAt: 100 } },
                sharedSessions: {},
                sessionDataKeys: {},
            } as any);
            expect(mocks.values.has('sessions-cache-v2:account')).toBe(true);

            let threwOnce = false;
            mocks.set.mockImplementation((key: string, value: string): void => {
                if (key === 'settings' && !threwOnce) {
                    threwOnce = true;
                    const err = new Error('The quota has been exceeded.');
                    err.name = 'QuotaExceededError';
                    throw err;
                }
                mocks.values.set(key, value);
            });

            expect(() => saveSettings({} as any, 1)).not.toThrow();
            expect(mocks.values.has('sessions-cache-v2:account')).toBe(false);
            expect(mocks.values.has('settings')).toBe(true);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('prunes stale temp_text entries when storing new temp text', async () => {
        const { storeTempText } = await import('./persistence');
        const oldTimestamp = Date.now() - 20 * 60 * 1000;
        mocks.values.set(`temp_text_temp_${oldTimestamp}_old`, 'stale-content');

        const id = storeTempText('fresh-content');
        expect(mocks.values.has(`temp_text_temp_${oldTimestamp}_old`)).toBe(false);
        expect(mocks.values.get(`temp_text_${id}`)).toBe('fresh-content');
    });
});
