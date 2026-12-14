import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    sessionRPC: vi.fn(),
}));

vi.mock('./apiSocket', () => ({ apiSocket: mocks }));
vi.mock('./sync', () => ({ sync: {} }));
vi.mock('./storage', () => ({ storage: {} }));

import { sessionGetUsage } from './ops';

describe('sessionGetUsage', () => {
    beforeEach(() => {
        mocks.sessionRPC.mockReset();
    });

    it.each([
        'RPC method not available',
        'rpc method not available on target session',
        'Method not found',
        'Handler not registered',
    ])('classifies "%s" as cliTooOld', async (errorMessage) => {
        mocks.sessionRPC.mockRejectedValue(new Error(errorMessage));
        const snapshot = await sessionGetUsage('sess-1', {}, 'claude');

        expect(snapshot.errorKind).toBe('cliTooOld');
        expect(snapshot.provider).toBe('claude');
        expect(snapshot.windows).toEqual([]);
        expect(snapshot.errorMessage).toBe(errorMessage);
    });

    it('classifies transport/runtime errors as failed', async () => {
        mocks.sessionRPC.mockRejectedValue(new Error('Request timed out'));
        const snapshot = await sessionGetUsage('sess-1', { forceRefresh: true }, 'codex');

        expect(snapshot.errorKind).toBe('failed');
        expect(snapshot.provider).toBe('codex');
        expect(snapshot.errorMessage).toBe('Request timed out');
    });

    it('returns parsed AccountQuotaSnapshot on valid RPC response', async () => {
        const validPayload = {
            provider: 'codex',
            windows: [
                {
                    id: '5h',
                    label: '5-hour window',
                    usedPercent: 42,
                    remainingPercent: 58,
                    resetsAt: 1_800_000_000,
                },
            ],
            source: 'rpc',
            capability: 'live-pull',
            updatedAt: 1_700_000_000_000,
        };
        mocks.sessionRPC.mockResolvedValue(validPayload);

        const snapshot = await sessionGetUsage('sess-1', {}, 'codex');
        expect(snapshot).toEqual(validPayload);
    });

    it('falls back to failed snapshot when CLI returns an unexpected payload', async () => {
        mocks.sessionRPC.mockResolvedValue({ unexpected: true });
        const snapshot = await sessionGetUsage('sess-1', {}, 'deepseek');

        expect(snapshot.errorKind).toBe('failed');
        expect(snapshot.provider).toBe('deepseek');
        expect(snapshot.windows).toEqual([]);
    });
});
