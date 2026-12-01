import { join } from 'node:path';
import axios from 'axios';
import type { UsageBucketPayload } from 'happy-wire';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { scanLocalUsage } from './scanner';

const DEFAULT_BATCH_SIZE = 250;
const DEFAULT_COOLDOWN_MS = 3_000;

export interface UsageSyncerOptions {
    machineId: string;
    token: string;
    serverUrl?: string;
    cachePath?: string;
    cooldownMs?: number;
    batchSize?: number;
}

export interface UsageSyncRunResult {
    skipped?: boolean;
    totalFiles: number;
    parsedFiles: number;
    cachedFiles: number;
    uploadedBuckets: number;
    durationMs: number;
}

/**
 * Periodically and on-demand syncs local agent usage buckets to `POST /v1/usage/sync`.
 *
 * Uses single-flight locking and a short cooldown so concurrent RPC triggers (e.g. multiple
 * devices opening the Usage page) coalesce cleanly without duplicate disk scans or uploads.
 */
export class UsageSyncer {
    private readonly machineId: string;
    private readonly token: string;
    private readonly serverUrl: string;
    private readonly cachePath: string;
    private readonly cooldownMs: number;
    private readonly batchSize: number;

    private inFlight: Promise<UsageSyncRunResult> | null = null;
    private lastCompletedAt = 0;

    constructor(options: UsageSyncerOptions) {
        this.machineId = options.machineId;
        this.token = options.token;
        this.serverUrl = (options.serverUrl ?? configuration.serverUrl).replace(/\/+$/, '');
        this.cachePath = options.cachePath ?? join(configuration.happyHomeDir, 'usage-scan-cache.v1.json');
        this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
        this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    }

    async sync(options: { force?: boolean } = {}): Promise<UsageSyncRunResult> {
        if (this.inFlight) {
            return this.inFlight;
        }
        if (!options.force && this.lastCompletedAt > 0 && Date.now() - this.lastCompletedAt < this.cooldownMs) {
            return {
                skipped: true,
                totalFiles: 0,
                parsedFiles: 0,
                cachedFiles: 0,
                uploadedBuckets: 0,
                durationMs: 0,
            };
        }

        const run = this.executeSync();
        this.inFlight = run;
        try {
            return await run;
        } finally {
            this.inFlight = null;
            this.lastCompletedAt = Date.now();
        }
    }

    private async executeSync(): Promise<UsageSyncRunResult> {
        const scan = await scanLocalUsage({ cachePath: this.cachePath });
        const syncedBuckets: UsageBucketPayload[] = [];

        if (scan.changedBuckets.length > 0) {
            for (let i = 0; i < scan.changedBuckets.length; i += this.batchSize) {
                const batch = scan.changedBuckets.slice(i, i + this.batchSize);
                const response = await axios.post(
                    `${this.serverUrl}/v1/usage/sync`,
                    {
                        machineId: this.machineId,
                        buckets: batch,
                    },
                    {
                        headers: {
                            Authorization: `Bearer ${this.token}`,
                            'Content-Type': 'application/json',
                        },
                        timeout: 30_000,
                    },
                );
                if (response.status < 200 || response.status >= 300) {
                    throw new Error(`Usage sync failed with HTTP ${response.status}`);
                }
                syncedBuckets.push(...batch);
            }
        }

        // Persist cache even when 0 buckets uploaded so newly discovered clean files stay cached
        await scan.commitCache(syncedBuckets);

        if (syncedBuckets.length > 0 || scan.stats.parsedFiles > 0) {
            logger.debug('[USAGE SYNC] Completed scan', {
                totalFiles: scan.stats.totalFiles,
                parsedFiles: scan.stats.parsedFiles,
                cachedFiles: scan.stats.cachedFiles,
                uploadedBuckets: syncedBuckets.length,
                durationMs: scan.stats.durationMs,
            });
        }

        return {
            totalFiles: scan.stats.totalFiles,
            parsedFiles: scan.stats.parsedFiles,
            cachedFiles: scan.stats.cachedFiles,
            uploadedBuckets: syncedBuckets.length,
            durationMs: scan.stats.durationMs,
        };
    }
}
