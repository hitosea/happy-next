import { describe, expect, it } from 'vitest';
import {
    AccountQuotaSnapshotSchema,
    GET_SESSION_USAGE_RPC,
    GetSessionUsageRequestSchema,
    SessionAccountUsageCapabilitiesSchema,
} from './accountQuota';

describe('accountQuota wire schemas', () => {
    it('parses a complete quota snapshot with windows, balance, and session context', () => {
        const parsed = AccountQuotaSnapshotSchema.parse({
            provider: 'codex',
            windows: [
                {
                    id: 'primary',
                    label: '5-hour limit',
                    group: 'Codex',
                    usedPercent: 32,
                    remainingPercent: 68,
                    resetsAt: 1797222153000,
                    windowDurationMins: 300,
                },
            ],
            balance: {
                currency: 'credits',
                total: 25.5,
                hasCredits: true,
                unlimited: false,
                resetCreditsAvailable: 2,
            },
            planType: 'pro',
            source: 'rpc',
            capability: 'live-pull',
            updatedAt: 1797220000000,
            sessionContext: {
                totalCostUsd: 0.12,
                totalTokens: 15000,
            },
        });

        expect(parsed.provider).toBe('codex');
        expect(parsed.windows).toHaveLength(1);
        expect(parsed.balance?.resetCreditsAvailable).toBe(2);
    });

    it('parses error snapshots with default empty windows', () => {
        const parsed = AccountQuotaSnapshotSchema.parse({
            provider: 'deepseek',
            source: 'api',
            capability: 'unsupported',
            updatedAt: 1797220000000,
            errorKind: 'unsupported',
            errorMessage: 'DSH account login mode does not expose native quota',
        });

        expect(parsed.windows).toEqual([]);
        expect(parsed.errorKind).toBe('unsupported');
    });

    it('rejects out-of-range percentages and unknown error kinds', () => {
        expect(() =>
            AccountQuotaSnapshotSchema.parse({
                provider: 'antigravity',
                windows: [
                    {
                        label: '5h',
                        usedPercent: 120,
                        remainingPercent: -20,
                    },
                ],
                source: 'cli',
                capability: 'live-pull',
                updatedAt: 1797220000000,
            }),
        ).toThrow();

        expect(() =>
            AccountQuotaSnapshotSchema.parse({
                provider: 'claude',
                source: 'rpc',
                capability: 'live-pull',
                updatedAt: 1797220000000,
                errorKind: 'unknownKind',
            }),
        ).toThrow();
    });

    it('validates SessionAccountUsageCapabilities and GetSessionUsageRequest', () => {
        expect(GET_SESSION_USAGE_RPC).toBe('getSessionUsage');
        expect(GetSessionUsageRequestSchema.parse({ forceRefresh: true })).toEqual({ forceRefresh: true });
        expect(
            SessionAccountUsageCapabilitiesSchema.parse({
                supportsAccountUsage: true,
                accountUsageMode: 'live-pull',
            }),
        ).toEqual({
            supportsAccountUsage: true,
            accountUsageMode: 'live-pull',
        });
    });
});
