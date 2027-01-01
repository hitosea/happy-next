import type { UsageGroupBy } from 'happy-wire';

export interface UsageBucketRow {
    bucketStart: Date;
    data: PrismaJson.UsageReportData;
}

export interface AggregatedUsagePoint {
    timestamp: number;
    tokens: Record<string, number>;
    cost: Record<string, number>;
    reportCount: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Computes the Unix timestamp (seconds) of the start of the local hour, local day, or local
 * calendar month containing `bucketStartMs`, given an east-positive `timezoneOffsetMinutes`
 * (e.g. UTC+8 = 480, UTC-5 = -300).
 */
export function computeLocalBucketTimestampSeconds(
    bucketStartMs: number,
    groupBy: UsageGroupBy,
    timezoneOffsetMinutes: number = 0,
): number {
    const offsetMs = timezoneOffsetMinutes * 60_000;
    const localMs = bucketStartMs + offsetMs;
    if (groupBy === 'month') {
        const localDate = new Date(localMs);
        const alignedLocalMs = Date.UTC(
            localDate.getUTCFullYear(),
            localDate.getUTCMonth(),
            1,
            0,
            0,
            0,
            0,
        );
        return Math.floor((alignedLocalMs - offsetMs) / 1000);
    }
    const unitMs = groupBy === 'hour' ? HOUR_MS : DAY_MS;
    const alignedLocalMs = Math.floor(localMs / unitMs) * unitMs;
    return Math.floor((alignedLocalMs - offsetMs) / 1000);
}

/**
 * Aggregates hourly `UsageBucket` rows (across all machines and selected providers) into sorted
 * local-month, local-day, or local-hour time-series points.
 */
export function aggregateUsageBucketRows(
    rows: readonly UsageBucketRow[],
    groupBy: UsageGroupBy,
    timezoneOffsetMinutes: number = 0,
): AggregatedUsagePoint[] {
    const aggregated = new Map<number, AggregatedUsagePoint>();

    for (const row of rows) {
        const timestamp = computeLocalBucketTimestampSeconds(
            row.bucketStart.getTime(),
            groupBy,
            timezoneOffsetMinutes,
        );
        let point = aggregated.get(timestamp);
        if (!point) {
            point = {
                timestamp,
                tokens: {},
                cost: {},
                reportCount: 0,
            };
            aggregated.set(timestamp, point);
        }
        point.reportCount++;

        const tokens = row.data?.tokens;
        if (tokens && typeof tokens === 'object') {
            for (const [tokenKey, tokenValue] of Object.entries(tokens)) {
                if (typeof tokenValue === 'number' && Number.isFinite(tokenValue)) {
                    point.tokens[tokenKey] = (point.tokens[tokenKey] || 0) + tokenValue;
                }
            }
        }

        const cost = row.data?.cost;
        if (cost && typeof cost === 'object') {
            for (const [costKey, costValue] of Object.entries(cost)) {
                if (typeof costValue === 'number' && Number.isFinite(costValue)) {
                    point.cost[costKey] = (point.cost[costKey] || 0) + costValue;
                }
            }
        }
    }

    return Array.from(aggregated.values()).sort((a, b) => a.timestamp - b.timestamp);
}
