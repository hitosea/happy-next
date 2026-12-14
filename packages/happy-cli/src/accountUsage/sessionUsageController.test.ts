import { describe, expect, it, vi } from 'vitest';
import { GET_SESSION_USAGE_RPC, type AccountQuotaSnapshot } from 'happy-wire';
import {
    SessionUsageController,
    createUnsupportedUsageController,
    registerSessionUsageHandler,
} from './sessionUsageController';

function makeSnapshot(overrides: Partial<AccountQuotaSnapshot> = {}): AccountQuotaSnapshot {
    return {
        provider: 'codex',
        windows: [
            {
                id: 'primary',
                label: '5-hour limit',
                usedPercent: 25,
                remainingPercent: 75,
                resetsAt: 1_800_000_000_000,
            },
        ],
        source: 'rpc',
        capability: 'live-pull',
        updatedAt: 1_799_999_000_000,
        ...overrides,
    };
}

describe('SessionUsageController', () => {
    it('deduplicates concurrent in-flight requests (single-flight)', async () => {
        let resolveFetch!: (snap: AccountQuotaSnapshot) => void;
        const fetcher = vi.fn(() => new Promise<AccountQuotaSnapshot>((resolve) => {
            resolveFetch = resolve;
        }));

        const controller = new SessionUsageController({
            provider: 'codex',
            defaultSource: 'rpc',
            defaultCapability: 'live-pull',
            fetcher,
        });

        const p1 = controller.getUsage();
        const p2 = controller.getUsage();
        const p3 = controller.getUsage({ forceRefresh: false });

        expect(fetcher).toHaveBeenCalledTimes(1);
        resolveFetch(makeSnapshot());

        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        expect(r1.windows[0].usedPercent).toBe(25);
        expect(r2).toEqual(r1);
        expect(r3).toEqual(r1);
    });

    it('serves cached snapshots within 60s TTL and bypasses cache on forceRefresh or expiry', async () => {
        let nowMs = 1_000_000;
        let call = 0;
        const fetcher = vi.fn(async () => {
            call += 1;
            return makeSnapshot({
                windows: [
                    {
                        id: 'primary',
                        label: '5-hour limit',
                        usedPercent: call * 10,
                        remainingPercent: 100 - call * 10,
                    },
                ],
                updatedAt: nowMs,
            });
        });

        const controller = new SessionUsageController({
            provider: 'codex',
            defaultSource: 'rpc',
            defaultCapability: 'live-pull',
            cacheTtlMs: 60_000,
            now: () => nowMs,
            fetcher,
        });

        const first = await controller.getUsage();
        expect(first.cached).toBe(false);
        expect(first.windows[0].usedPercent).toBe(10);
        expect(fetcher).toHaveBeenCalledTimes(1);

        // Within 60s: returns cached snapshot without invoking fetcher
        nowMs += 30_000;
        const second = await controller.getUsage();
        expect(second.cached).toBe(true);
        expect(second.windows[0].usedPercent).toBe(10);
        expect(fetcher).toHaveBeenCalledTimes(1);

        // forceRefresh bypasses cache
        const forced = await controller.getUsage({ forceRefresh: true });
        expect(forced.cached).toBe(false);
        expect(forced.windows[0].usedPercent).toBe(20);
        expect(fetcher).toHaveBeenCalledTimes(2);

        // Past 60s TTL: refreshes automatically
        nowMs += 60_001;
        const expired = await controller.getUsage();
        expect(expired.cached).toBe(false);
        expect(expired.windows[0].usedPercent).toBe(30);
        expect(fetcher).toHaveBeenCalledTimes(3);
    });

    it('does not cache transient failed or rateLimited snapshots', async () => {
        let nowMs = 1_000_000;
        const fetcher = vi
            .fn()
            .mockResolvedValueOnce(makeSnapshot({ windows: [], errorKind: 'rateLimited', errorMessage: '429' }))
            .mockResolvedValueOnce(makeSnapshot({ windows: [], errorKind: 'failed', errorMessage: 'boom' }))
            .mockResolvedValueOnce(makeSnapshot());

        const controller = new SessionUsageController({
            provider: 'codex',
            defaultSource: 'rpc',
            defaultCapability: 'live-pull',
            now: () => nowMs,
            fetcher,
        });

        const r1 = await controller.getUsage();
        expect(r1.errorKind).toBe('rateLimited');
        const r2 = await controller.getUsage();
        expect(r2.errorKind).toBe('failed');
        const r3 = await controller.getUsage();
        expect(r3.errorKind).toBeUndefined();
        expect(fetcher).toHaveBeenCalledTimes(3);
    });

    it('enforces timeout protection and returns a structured failed snapshot', async () => {
        const fetcher = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
            await new Promise((resolve) => setTimeout(resolve, 200));
            if (signal.aborted) {
                throw new Error('aborted');
            }
            return makeSnapshot();
        });

        const controller = new SessionUsageController({
            provider: 'antigravity',
            defaultSource: 'cli',
            defaultCapability: 'live-pull',
            timeoutMs: 25,
            fetcher,
        });

        const result = await controller.getUsage();
        expect(result.errorKind).toBe('failed');
        expect(result.errorMessage).toContain('Timed out');
        expect(result.provider).toBe('antigravity');
    });

    it('registers getSessionUsage RPC handler and supports unsupported providers cleanly', async () => {
        const handlers = new Map<string, (params: unknown) => Promise<unknown>>();
        const fakeManager = {
            registerHandler: vi.fn((method: string, fn: (params: unknown) => Promise<unknown>) => {
                handlers.set(method, fn);
            }),
        };

        const controller = createUnsupportedUsageController('qoder', 'Qoder has no native quota API');
        registerSessionUsageHandler(fakeManager as any, controller);

        expect(fakeManager.registerHandler).toHaveBeenCalledWith(GET_SESSION_USAGE_RPC, expect.any(Function));
        const snapshot = (await handlers.get(GET_SESSION_USAGE_RPC)!({})) as AccountQuotaSnapshot;
        expect(snapshot.provider).toBe('qoder');
        expect(snapshot.capability).toBe('unsupported');
        expect(snapshot.errorKind).toBe('unsupported');
        expect(snapshot.errorMessage).toContain('Qoder');
    });
});
