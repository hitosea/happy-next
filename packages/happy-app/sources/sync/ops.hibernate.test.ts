import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    sessionRPC: vi.fn(),
}));
vi.mock('./apiSocket', () => ({ apiSocket: mocks }));
vi.mock('./sync', () => ({ sync: { encryption: { getSessionEncryption: vi.fn() } } }));
vi.mock('./storage', () => ({ storage: { getState: () => ({ sessions: {} }) } }));

import { sessionHibernate, sessionRestartInPlace } from './ops';

describe('sessionHibernate', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('sessionRestartInPlace calls restartInPlace directly', async () => {
        mocks.sessionRPC.mockResolvedValueOnce({ ok: true });
        expect(await sessionRestartInPlace('s1')).toEqual({ ok: true });
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(1);
        expect(mocks.sessionRPC).toHaveBeenCalledWith('s1', 'restartInPlace', {});
    });

    it('invokes hibernateNow and returns ok when accepted', async () => {
        mocks.sessionRPC.mockResolvedValueOnce({ ok: true });
        expect(await sessionHibernate('s1')).toEqual({ ok: true });
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(1);
        expect(mocks.sessionRPC).toHaveBeenCalledWith('s1', 'hibernateNow', {});
    });

    it('does not fall back when hibernateNow returns busy or not_eligible', async () => {
        mocks.sessionRPC.mockResolvedValueOnce({ ok: false, reason: 'busy' });
        expect(await sessionHibernate('s1')).toEqual({ ok: false, reason: 'busy', unsupported: false });
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(1);

        mocks.sessionRPC.mockClear();
        mocks.sessionRPC.mockResolvedValueOnce({ ok: false, reason: 'not_eligible' });
        expect(await sessionHibernate('s1')).toEqual({ ok: false, reason: 'not_eligible', unsupported: true });
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(1);
    });

    it('falls back to restartInPlace for older CLIs that do not register hibernateNow', async () => {
        mocks.sessionRPC
            .mockRejectedValueOnce(new Error('Method not found: hibernateNow'))
            .mockResolvedValueOnce({ ok: true });

        expect(await sessionHibernate('s1')).toEqual({ ok: true });
        expect(mocks.sessionRPC).toHaveBeenNthCalledWith(1, 's1', 'hibernateNow', {});
        expect(mocks.sessionRPC).toHaveBeenNthCalledWith(2, 's1', 'restartInPlace', {});
    });

    it('returns unsupported when neither hibernateNow nor restartInPlace is available', async () => {
        mocks.sessionRPC
            .mockRejectedValueOnce(new Error('Method not found'))
            .mockRejectedValueOnce(new Error('Unknown method'));

        expect(await sessionHibernate('s1')).toEqual({ ok: false, reason: 'unsupported', unsupported: true });
        expect(mocks.sessionRPC).toHaveBeenCalledTimes(2);
    });
});
