import {
    AccountQuotaSnapshotSchema,
    GET_SESSION_USAGE_RPC,
    GetSessionUsageRequestSchema,
    type AccountQuotaCapability,
    type AccountQuotaSnapshot,
    type AccountQuotaSource,
    type GetSessionUsageRequest,
    type UsageProvider,
} from 'happy-wire';
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { logger } from '@/ui/logger';

export const DEFAULT_USAGE_CACHE_TTL_MS = 60_000;
export const DEFAULT_USAGE_FETCH_TIMEOUT_MS = 15_000;

export interface SessionUsageFetchContext {
    forceRefresh: boolean;
    signal: AbortSignal;
    timeoutMs: number;
}

export type SessionUsageFetcher = (ctx: SessionUsageFetchContext) => Promise<AccountQuotaSnapshot>;

export interface SessionUsageControllerOptions {
    provider: UsageProvider;
    defaultSource: AccountQuotaSource;
    defaultCapability: AccountQuotaCapability;
    fetcher: SessionUsageFetcher;
    cacheTtlMs?: number;
    timeoutMs?: number;
    now?: () => number;
}

interface CacheEntry {
    snapshot: AccountQuotaSnapshot;
    fetchedAt: number;
}

function isCacheableSnapshot(snapshot: AccountQuotaSnapshot): boolean {
    return snapshot.errorKind !== 'failed' && snapshot.errorKind !== 'rateLimited';
}

/**
 * Coordinates on-demand native `/usage` fetches for a session:
 * - Single-flight deduplication for concurrent requests
 * - Short TTL cache (default 60s), bypassed when `forceRefresh: true`
 * - Hard timeout with AbortController cleanup
 * - No background polling
 */
export class SessionUsageController {
    private readonly provider: UsageProvider;
    private readonly defaultSource: AccountQuotaSource;
    private readonly defaultCapability: AccountQuotaCapability;
    private readonly fetcher: SessionUsageFetcher;
    private readonly cacheTtlMs: number;
    private readonly timeoutMs: number;
    private readonly now: () => number;

    private cache: CacheEntry | null = null;
    private inFlight: Promise<AccountQuotaSnapshot> | null = null;

    constructor(options: SessionUsageControllerOptions) {
        this.provider = options.provider;
        this.defaultSource = options.defaultSource;
        this.defaultCapability = options.defaultCapability;
        this.fetcher = options.fetcher;
        this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_USAGE_FETCH_TIMEOUT_MS;
        this.now = options.now ?? (() => Date.now());
    }

    invalidateCache(): void {
        this.cache = null;
    }

    async getUsage(rawRequest?: unknown): Promise<AccountQuotaSnapshot> {
        const parsedReq = GetSessionUsageRequestSchema.safeParse(rawRequest ?? {});
        const forceRefresh = parsedReq.success ? Boolean(parsedReq.data.forceRefresh) : false;

        if (!forceRefresh && this.cache && this.now() - this.cache.fetchedAt < this.cacheTtlMs) {
            return {
                ...this.cache.snapshot,
                cached: true,
            };
        }

        // Single-flight dedupe: if a live fetch is already running, all concurrent callers share it.
        if (this.inFlight) {
            return this.inFlight;
        }

        const run = this.executeFetch(forceRefresh).finally(() => {
            if (this.inFlight === run) {
                this.inFlight = null;
            }
        });
        this.inFlight = run;
        return run;
    }

    private async executeFetch(forceRefresh: boolean): Promise<AccountQuotaSnapshot> {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;

        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort();
                reject(new Error(`Usage query timed out after ${this.timeoutMs}ms`));
            }, this.timeoutMs);
        });

        try {
            const rawSnapshot = await Promise.race([
                this.fetcher({
                    forceRefresh,
                    signal: controller.signal,
                    timeoutMs: this.timeoutMs,
                }),
                timeoutPromise,
            ]);

            const validated = AccountQuotaSnapshotSchema.parse({
                ...rawSnapshot,
                cached: false,
            });

            if (isCacheableSnapshot(validated)) {
                this.cache = {
                    snapshot: validated,
                    fetchedAt: this.now(),
                };
            }
            return validated;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug(`[accountUsage] Failed to fetch usage for ${this.provider}: ${message}`);
            return {
                provider: this.provider,
                windows: [],
                source: this.defaultSource,
                capability: this.defaultCapability,
                updatedAt: this.now(),
                cached: false,
                errorKind: 'failed',
                errorMessage: timedOut
                    ? `Timed out querying native usage for ${this.provider}. Please try again.`
                    : message || `Failed to query native usage for ${this.provider}.`,
            };
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
}

export function createUnsupportedUsageController(
    provider: UsageProvider,
    message: string,
    source: AccountQuotaSource = 'rpc',
    now: () => number = () => Date.now(),
): SessionUsageController {
    return new SessionUsageController({
        provider,
        defaultSource: source,
        defaultCapability: 'unsupported',
        cacheTtlMs: DEFAULT_USAGE_CACHE_TTL_MS,
        now,
        fetcher: async () => ({
            provider,
            windows: [],
            source,
            capability: 'unsupported',
            updatedAt: now(),
            errorKind: 'unsupported',
            errorMessage: message,
        }),
    });
}

export function registerSessionUsageHandler(
    rpcHandlerManager: RpcHandlerManager,
    controller: SessionUsageController,
): void {
    rpcHandlerManager.registerHandler<GetSessionUsageRequest, AccountQuotaSnapshot>(
        GET_SESSION_USAGE_RPC,
        async (params) => controller.getUsage(params),
    );
}
