import type { UsageDataPoint } from '@/sync/apiUsage';
import type { UsageTimePeriod } from './usageDateUtils';

export interface UsageTotals {
    totalTokens: number;
    tokensByType: Record<string, number>;
}

export interface CachedUsageEntry {
    points: UsageDataPoint[];
    totals: UsageTotals;
}

export interface UsageCacheKeyParams {
    sessionId?: string;
    provider: string;
    period: UsageTimePeriod;
    activePeriodTimestamp: number;
    now?: Date;
}

const MAX_CACHE_ENTRIES = 60;

let cacheOwnerToken: string | null = null;
const usageCache = new Map<string, CachedUsageEntry>();

export function buildUsageCacheKey({
    sessionId,
    provider,
    period,
    activePeriodTimestamp,
    now = new Date(),
}: UsageCacheKeyParams): string {
    const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    const rangeKey =
        period === 'today' || period === 'month' || period === 'year'
            ? String(activePeriodTimestamp)
            : todayKey;
    return `${sessionId ?? ''}|${provider}|${period}|${rangeKey}`;
}

export function getCachedUsage(
    ownerToken: string | undefined,
    key: string,
): CachedUsageEntry | null {
    if (!ownerToken || cacheOwnerToken !== ownerToken) {
        return null;
    }
    return usageCache.get(key) ?? null;
}

export function setCachedUsage(
    ownerToken: string | undefined,
    key: string,
    entry: CachedUsageEntry,
): void {
    if (!ownerToken) {
        return;
    }
    if (cacheOwnerToken !== ownerToken) {
        usageCache.clear();
        cacheOwnerToken = ownerToken;
    }
    if (usageCache.has(key)) {
        usageCache.delete(key);
    }
    usageCache.set(key, entry);
    while (usageCache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = usageCache.keys().next().value;
        if (oldestKey === undefined) break;
        usageCache.delete(oldestKey);
    }
}

export function clearUsageCache(): void {
    cacheOwnerToken = null;
    usageCache.clear();
}
