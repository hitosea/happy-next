import { describe, expect, it, vi } from 'vitest';
import {
    fetchCodexAccountUsage,
    mapCodexAccountUsageToSnapshot,
    type CodexUsageReader,
} from './codexUsage';

describe('codexUsage', () => {
    it('maps account/read + account/rateLimits/read with windows, monthly spend, plan, credits, and reset vouchers', () => {
        const snapshot = mapCodexAccountUsageToSnapshot({
            account: {
                account: {
                    type: 'chatgpt',
                    email: 'dev@example.com',
                    planType: 'pro',
                    workspaceName: 'Acme',
                },
                requiresOpenaiAuth: true,
            },
            rateLimitsResponse: {
                ordinaryUsageAllowed: true,
                rateLimits: {
                    limitId: 'codex',
                    limitName: 'Codex',
                    planType: 'pro',
                    primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1_797_222_153 },
                    secondary: { usedPercent: 18.5, windowDurationMins: 10_080, resetsAt: 1_797_700_000 },
                    individualLimit: {
                        unit: 'USD',
                        limit: '100.00',
                        used: '25.00',
                        remainingPercent: 75,
                        resetsAt: 1_798_000_000,
                    },
                    credits: { hasCredits: true, unlimited: false, balance: '42.50' },
                    rateLimitReachedType: null,
                    spendControlReached: false,
                },
                rateLimitResetCredits: {
                    availableCount: 2,
                    credits: [
                        {
                            id: 'rc_1',
                            resetType: 'five_hour',
                            status: 'available',
                            grantedAt: 1_797_000_000,
                            expiresAt: 1_799_000_000,
                            title: '5-hour reset voucher',
                            description: 'Reset your 5-hour window once',
                        },
                    ],
                },
            },
            now: 1_797_220_000_000,
        });

        expect(snapshot.provider).toBe('codex');
        expect(snapshot.source).toBe('rpc');
        expect(snapshot.capability).toBe('live-pull');
        expect(snapshot.planType).toBe('pro');
        expect(snapshot.accountLabel).toBe('dev@example.com · Acme');
        expect(snapshot.ordinaryUsageAllowed).toBe(true);
        expect(snapshot.windows).toHaveLength(3);
        expect(snapshot.windows[0]).toMatchObject({
            label: '5-hour limit',
            usedPercent: 35,
            remainingPercent: 65,
            resetsAt: 1_797_222_153_000,
        });
        expect(snapshot.windows[1]).toMatchObject({
            label: 'Weekly limit',
            usedPercent: 18.5,
            remainingPercent: 81.5,
        });
        expect(snapshot.windows[2]).toMatchObject({
            label: 'Monthly spend limit',
            usedPercent: 25,
            remainingPercent: 75,
            usedText: '$25.00',
            limitText: '$100.00',
        });
        expect(snapshot.balance).toMatchObject({
            currency: 'credits',
            total: 42.5,
            hasCredits: true,
            unlimited: false,
            resetCreditsAvailable: 2,
        });
        expect(snapshot.balance?.resetCredits).toHaveLength(1);
    });

    it('returns errorKind=apiKeyAuth when authenticated with an OpenAI API key', async () => {
        const backend: CodexUsageReader = {
            isAlive: true,
            readAccount: vi.fn(async () => ({
                account: { type: 'apiKey' as const },
                requiresOpenaiAuth: true,
            })),
            readAccountRateLimits: vi.fn(),
            getCachedRateLimitSnapshot: vi.fn(() => null),
        };

        const snapshot = await fetchCodexAccountUsage({
            getBackend: () => backend,
            now: () => 1_797_220_000_000,
        });

        expect(snapshot.errorKind).toBe('apiKeyAuth');
        expect(snapshot.windows).toEqual([]);
        expect(backend.readAccountRateLimits).not.toHaveBeenCalled();
    });

    it('falls back to cached live-event rateLimits when account/rateLimits/read is unsupported on older CLI', async () => {
        const backend: CodexUsageReader = {
            isAlive: true,
            readAccount: vi.fn(async () => {
                throw new Error('JSON-RPC error -32601: Method not found');
            }),
            readAccountRateLimits: vi.fn(async () => {
                throw new Error('JSON-RPC error -32601: Method not found');
            }),
            getCachedRateLimitSnapshot: vi.fn(() => ({
                planType: 'plus',
                primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: 1_797_225_000 },
            })),
        };

        const snapshot = await fetchCodexAccountUsage({
            getBackend: () => backend,
            now: () => 1_797_220_000_000,
        });

        expect(snapshot.errorKind).toBeUndefined();
        expect(snapshot.source).toBe('live-event');
        expect(snapshot.planType).toBe('plus');
        expect(snapshot.windows[0]).toMatchObject({
            label: '5-hour limit',
            usedPercent: 60,
            remainingPercent: 40,
        });
    });

    it('returns cliTooOld when method is missing and no live-event cache exists', async () => {
        const backend: CodexUsageReader = {
            isAlive: true,
            readAccount: vi.fn(async () => {
                throw new Error('-32601 method not found');
            }),
            readAccountRateLimits: vi.fn(async () => {
                throw new Error('-32601 method not found');
            }),
            getCachedRateLimitSnapshot: vi.fn(() => null),
        };

        const snapshot = await fetchCodexAccountUsage({
            getBackend: () => backend,
            now: () => 1_797_220_000_000,
        });

        expect(snapshot.errorKind).toBe('cliTooOld');
    });

    it('uses standalone reader when live backend has not started yet', async () => {
        const standaloneReader = vi.fn(async () => ({
            account: {
                account: { type: 'chatgpt' as const, email: 'user@example.com', planType: 'plus' },
                requiresOpenaiAuth: true,
            },
            rateLimitsResponse: {
                rateLimits: {
                    planType: 'plus',
                    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_797_225_000 },
                },
            },
        }));

        const snapshot = await fetchCodexAccountUsage({
            getBackend: () => null,
            standaloneReader,
            now: () => 1_797_220_000_000,
        });

        expect(standaloneReader).toHaveBeenCalledTimes(1);
        expect(snapshot.errorKind).toBeUndefined();
        expect(snapshot.windows).toHaveLength(1);
        expect(snapshot.windows[0].usedPercent).toBe(12);
    });
});
