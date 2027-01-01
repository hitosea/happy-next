import * as z from 'zod';

export const USAGE_PROVIDERS = [
    'claude',
    'codex',
    'antigravity',
    'deepseek',
    'qoder',
    'gemini',
] as const;

export const UsageProviderSchema = z.enum(USAGE_PROVIDERS);
export type UsageProvider = z.infer<typeof UsageProviderSchema>;

export const LEGACY_USAGE_KEY_TO_PROVIDER: Record<string, UsageProvider> = {
    'claude-session': 'claude',
    'codex-session': 'codex',
    'antigravity-session': 'antigravity',
    'deepseek-session': 'deepseek',
    'qoder-session': 'qoder',
    'gemini-session': 'gemini',
};

const nonNegativeNumber = z.number().finite().nonnegative();

export const UsageTokenMetricsSchema = z.object({
    total: nonNegativeNumber,
    input: nonNegativeNumber.default(0),
    output: nonNegativeNumber.default(0),
    cache_creation: nonNegativeNumber.default(0),
    cache_read: nonNegativeNumber.default(0),
    reasoning: nonNegativeNumber.default(0),
});
export type UsageTokenMetrics = z.infer<typeof UsageTokenMetricsSchema>;

export const UsageCostMetricsSchema = z.object({
    total: nonNegativeNumber.default(0),
});
export type UsageCostMetrics = z.infer<typeof UsageCostMetricsSchema>;

/**
 * One UTC hour bucket for a single provider on a single machine.
 * `bucketStart` is a Unix timestamp in seconds aligned to the UTC hour (`bucketStart % 3600 === 0`).
 */
export const UsageBucketPayloadSchema = z.object({
    provider: UsageProviderSchema,
    bucketStart: z.number().int().nonnegative().refine((value) => value % 3600 === 0, {
        message: 'bucketStart must be aligned to a UTC hour boundary (divisible by 3600)',
    }),
    tokens: UsageTokenMetricsSchema,
    cost: UsageCostMetricsSchema.default({ total: 0 }),
});
export type UsageBucketPayload = z.infer<typeof UsageBucketPayloadSchema>;

export const UsageSyncRequestSchema = z.object({
    machineId: z.string().min(1),
    buckets: z.array(UsageBucketPayloadSchema).max(500),
});
export type UsageSyncRequest = z.infer<typeof UsageSyncRequestSchema>;

export const UsageSyncResponseSchema = z.object({
    success: z.boolean(),
    upserted: z.number().int().nonnegative(),
});
export type UsageSyncResponse = z.infer<typeof UsageSyncResponseSchema>;

export const USAGE_GROUP_BY = ['hour', 'day', 'month'] as const;
export const UsageGroupBySchema = z.enum(USAGE_GROUP_BY);
export type UsageGroupBy = z.infer<typeof UsageGroupBySchema>;

export const UsageQueryRequestSchema = z.object({
    sessionId: z.string().nullish(),
    startTime: z.number().int().positive().nullish(),
    endTime: z.number().int().positive().nullish(),
    groupBy: UsageGroupBySchema.nullish(),
    keys: z.array(z.string()).nullish(),
    providers: z.array(UsageProviderSchema).nullish(),
    machineIds: z.array(z.string().min(1)).nullish(),
    /**
     * Client local timezone offset relative to UTC in minutes (east-positive, e.g. UTC+8 = 480, UTC-5 = -300).
     * Equal to `-new Date().getTimezoneOffset()`.
     */
    timezoneOffsetMinutes: z.number().int().min(-720).max(840).nullish(),
});
export type UsageQueryRequest = z.infer<typeof UsageQueryRequestSchema>;

export function emptyUsageTokenMetrics(): UsageTokenMetrics {
    return {
        total: 0,
        input: 0,
        output: 0,
        cache_creation: 0,
        cache_read: 0,
        reasoning: 0,
    };
}

export function addUsageTokenMetrics(target: UsageTokenMetrics, delta: Partial<UsageTokenMetrics>): void {
    const input = delta.input ?? 0;
    const output = delta.output ?? 0;
    const cacheCreation = delta.cache_creation ?? 0;
    const cacheRead = delta.cache_read ?? 0;
    const reasoning = delta.reasoning ?? 0;
    target.input += input;
    target.output += output;
    target.cache_creation += cacheCreation;
    target.cache_read += cacheRead;
    target.reasoning += reasoning;
    target.total += delta.total ?? (input + output + cacheCreation + cacheRead + reasoning);
}

/** Truncates a millisecond timestamp down to its UTC hour in Unix seconds. */
export function truncateToUtcHourSeconds(timestampMs: number): number {
    return Math.floor(timestampMs / 3_600_000) * 3600;
}

/** Maps legacy session keys (e.g. `claude-session`) or provider names into canonical UsageProvider values. */
export function resolveUsageProviders(
    providers?: readonly UsageProvider[] | null,
    legacyKeys?: readonly string[] | null,
): UsageProvider[] | undefined {
    const resolved = new Set<UsageProvider>();
    if (providers && providers.length > 0) {
        for (const p of providers) {
            resolved.add(p);
        }
    }
    if (legacyKeys && legacyKeys.length > 0) {
        for (const key of legacyKeys) {
            const mapped = LEGACY_USAGE_KEY_TO_PROVIDER[key];
            if (mapped) {
                resolved.add(mapped);
            } else if ((USAGE_PROVIDERS as readonly string[]).includes(key)) {
                resolved.add(key as UsageProvider);
            }
        }
    }
    return resolved.size > 0 ? Array.from(resolved) : undefined;
}
