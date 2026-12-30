import { beforeEach, describe, expect, it } from 'vitest';
import {
    buildUsageCacheKey,
    clearUsageCache,
    getCachedUsage,
    setCachedUsage,
    type CachedUsageEntry,
} from './usageQueryCache';

const sampleEntry = (totalTokens: number): CachedUsageEntry => ({
    points: [{ timestamp: 1_700_000_000, tokens: { total: totalTokens }, cost: {}, reportCount: 1 }],
    totals: { totalTokens, tokensByType: {} },
});

describe('usageQueryCache', () => {
    beforeEach(() => {
        clearUsageCache();
    });

    it('builds distinct keys per period, day, provider, session, and calendar day', () => {
        const dec30 = new Date(2026, 11, 30, 10, 0, 0);
        const dec31 = new Date(2026, 11, 31, 0, 5, 0);
        const day1 = new Date(2026, 11, 29, 0, 0, 0).getTime();
        const day2 = new Date(2026, 11, 30, 0, 0, 0).getTime();

        const k7a = buildUsageCacheKey({ provider: 'all', period: '7days', activeDayTimestamp: 0, now: dec30 });
        const k7b = buildUsageCacheKey({ provider: 'all', period: '7days', activeDayTimestamp: 0, now: dec31 });
        const k30 = buildUsageCacheKey({ provider: 'all', period: '30days', activeDayTimestamp: 0, now: dec30 });
        const kDay1 = buildUsageCacheKey({ provider: 'all', period: 'today', activeDayTimestamp: day1, now: dec30 });
        const kDay2 = buildUsageCacheKey({ provider: 'all', period: 'today', activeDayTimestamp: day2, now: dec30 });
        const kClaude = buildUsageCacheKey({ provider: 'claude', period: '7days', activeDayTimestamp: 0, now: dec30 });

        expect(new Set([k7a, k7b, k30, kDay1, kDay2, kClaude]).size).toBe(6);
    });

    it('stores and retrieves cached entries per account token and resets when token changes', () => {
        const key = buildUsageCacheKey({ provider: 'all', period: '30days', activeDayTimestamp: 0 });
        setCachedUsage('token-a', key, sampleEntry(1234));

        expect(getCachedUsage('token-a', key)?.totals.totalTokens).toBe(1234);
        expect(getCachedUsage('token-b', key)).toBeNull();

        setCachedUsage('token-b', key, sampleEntry(5678));
        expect(getCachedUsage('token-b', key)?.totals.totalTokens).toBe(5678);
        expect(getCachedUsage('token-a', key)).toBeNull();
    });
});
