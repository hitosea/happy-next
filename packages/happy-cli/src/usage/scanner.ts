import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
    addUsageTokenMetrics,
    emptyUsageTokenMetrics,
    type UsageBucketPayload,
    type UsageProvider,
    type UsageTokenMetrics,
} from 'happy-wire';
import { getCodexHomeDir } from '@/codex/utils/codexHome';
import { resolveDeepSeekHome } from '@/deepseek/constants';
import { parseUsageFileIncremental, type HourlyTokenMap, type IncrementalParserState } from './parsers';

export interface DiscoveredUsageFile {
    provider: UsageProvider;
    path: string;
}

interface CachedFileEntry {
    provider: UsageProvider;
    mtimeMs: number;
    size: number;
    buckets: HourlyTokenMap;
    state?: IncrementalParserState;
}

interface UsageScanCache {
    version: 1;
    files: Record<string, CachedFileEntry>;
    /** Hash of the last synced token metrics for each `${provider}:${bucketStart}` key. */
    syncedHashes: Record<string, string>;
}

export interface ScanLocalUsageOptions {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    cachePath?: string;
    /** When true, ignores `syncedHashes` and marks all buckets as changed. */
    forceResync?: boolean;
}

export interface ScanLocalUsageResult {
    buckets: UsageBucketPayload[];
    changedBuckets: UsageBucketPayload[];
    stats: {
        totalFiles: number;
        parsedFiles: number;
        cachedFiles: number;
        changedBucketsCount: number;
        durationMs: number;
    };
    /** Persists the updated file cache and marks the provided buckets as synced. */
    commitCache(syncedBuckets: readonly UsageBucketPayload[]): Promise<void>;
}

async function walkFiles(
    rootDir: string,
    predicate: (fullPath: string, name: string) => boolean,
    maxDepth = 8,
): Promise<string[]> {
    const out: string[] = [];
    const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

    while (stack.length > 0) {
        const current = stack.pop()!;
        let entries;
        try {
            entries = await readdir(current.dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const fullPath = join(current.dir, entry.name);
            if (entry.isDirectory()) {
                if (current.depth < maxDepth) {
                    stack.push({ dir: fullPath, depth: current.depth + 1 });
                }
            } else if (entry.isFile() && predicate(fullPath, entry.name)) {
                out.push(fullPath);
            }
        }
    }

    return out;
}

/** Discovers all local session log files across all 6 supported coding agents. */
export async function discoverLocalUsageFiles(
    homeDir: string = homedir(),
    env: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveredUsageFile[]> {
    const seen = new Set<string>();
    const results: DiscoveredUsageFile[] = [];

    const addFiles = (provider: UsageProvider, paths: string[]) => {
        for (const filePath of paths) {
            const normalized = resolve(filePath);
            const key = `${provider}:${normalized}`;
            if (seen.has(key)) continue;
            seen.add(key);
            results.push({ provider, path: normalized });
        }
    };

    const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir, '.claude');
    const codexHome = getCodexHomeDir(homeDir, env);
    const geminiHome = env.GEMINI_CLI_HOME?.trim() || homeDir;
    const dshEnv: NodeJS.ProcessEnv = env.HOME ? env : { ...env, HOME: homeDir };
    const dshHome = resolveDeepSeekHome(dshEnv);
    const qoderIntlDir = env.QODER_CONFIG_DIR?.trim() || join(homeDir, '.qoder');
    const qoderCnDir = env.QODERCN_CONFIG_DIR?.trim() || join(homeDir, '.qoder-cn');

    const [
        claudeFiles,
        codexSessionFiles,
        codexArchivedFiles,
        geminiFiles,
        antigravityFiles,
        deepSeekFiles,
        qoderIntlFiles,
        qoderCnFiles,
    ] = await Promise.all([
        walkFiles(join(claudeDir, 'projects'), (_full, name) => name.endsWith('.jsonl'), 5),
        walkFiles(join(codexHome, 'sessions'), (_full, name) => name.endsWith('.jsonl'), 6),
        walkFiles(join(codexHome, 'archived_sessions'), (_full, name) => name.endsWith('.jsonl'), 6),
        walkFiles(
            join(geminiHome, '.gemini', 'tmp'),
            (full, name) =>
                (full.includes('/chats/') || full.includes('\\chats\\')) &&
                name.startsWith('session-') &&
                (name.endsWith('.jsonl') || name.endsWith('.json')),
            4,
        ),
        (async () => {
            const brainDir = join(homeDir, '.gemini', 'antigravity-cli', 'brain');
            let entries;
            try {
                entries = await readdir(brainDir, { withFileTypes: true });
            } catch {
                return [] as string[];
            }
            const candidatePaths: string[] = [];
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const transcriptPath = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
                try {
                    const st = await stat(transcriptPath);
                    if (st.isFile()) candidatePaths.push(transcriptPath);
                } catch {
                    // no transcript for this conversation
                }
            }
            return candidatePaths;
        })(),
        walkFiles(
            join(dshHome, 'sessions'),
            (_full, name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name),
            4,
        ),
        walkFiles(join(qoderIntlDir, 'projects'), (_full, name) => name.endsWith('.jsonl'), 5),
        walkFiles(join(qoderCnDir, 'projects'), (_full, name) => name.endsWith('.jsonl'), 5),
    ]);

    addFiles('claude', claudeFiles);
    addFiles('codex', codexSessionFiles);
    addFiles('codex', codexArchivedFiles);
    addFiles('gemini', geminiFiles);
    addFiles('antigravity', antigravityFiles);
    addFiles('deepseek', deepSeekFiles);
    addFiles('qoder', qoderIntlFiles);
    addFiles('qoder', qoderCnFiles);

    return results;
}

function emptyCache(): UsageScanCache {
    return {
        version: 1,
        files: {},
        syncedHashes: {},
    };
}

async function loadCache(cachePath: string | undefined): Promise<UsageScanCache> {
    if (!cachePath) return emptyCache();
    try {
        const text = await readFile(cachePath, 'utf8');
        const parsed = JSON.parse(text) as Partial<UsageScanCache>;
        if (parsed?.version === 1 && parsed.files && typeof parsed.files === 'object') {
            return {
                version: 1,
                files: parsed.files,
                syncedHashes: parsed.syncedHashes && typeof parsed.syncedHashes === 'object' ? parsed.syncedHashes : {},
            };
        }
    } catch {
        // start fresh when cache doesn't exist or is corrupt
    }
    return emptyCache();
}

async function saveCacheAtomic(cachePath: string, cache: UsageScanCache): Promise<void> {
    await mkdir(dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(cache), 'utf8');
    await rename(tmpPath, cachePath);
}

export function bucketKey(provider: UsageProvider, bucketStart: number): string {
    return `${provider}:${bucketStart}`;
}

function hashTokens(tokens: UsageTokenMetrics): string {
    return `${tokens.total}|${tokens.input}|${tokens.output}|${tokens.cache_creation}|${tokens.cache_read}|${tokens.reasoning}`;
}

/**
 * Incrementally scans all local agent logs, aggregates them into UTC hourly buckets, and computes
 * which buckets have changed since the last successful sync.
 */
export async function scanLocalUsage(options: ScanLocalUsageOptions = {}): Promise<ScanLocalUsageResult> {
    const startedAt = Date.now();
    const homeDir = options.homeDir ?? homedir();
    const env = options.env ?? process.env;
    const cache = await loadCache(options.cachePath);

    const discovered = await discoverLocalUsageFiles(homeDir, env);
    const activeCacheKeys = new Set<string>();

    let parsedFiles = 0;
    let cachedFiles = 0;

    // Limit concurrent file reads so startup scan never exhausts file descriptors
    const CONCURRENCY = 12;
    for (let i = 0; i < discovered.length; i += CONCURRENCY) {
        const slice = discovered.slice(i, i + CONCURRENCY);
        await Promise.all(
            slice.map(async (item) => {
                let st;
                try {
                    st = await stat(item.path);
                    if (!st.isFile()) return;
                } catch {
                    return;
                }

                const fileKey = `${item.provider}:${item.path}`;
                activeCacheKeys.add(fileKey);

                const cached = cache.files[fileKey];
                if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
                    cachedFiles++;
                    return;
                }

                const parsed = await parseUsageFileIncremental(
                    item.provider,
                    item.path,
                    st.mtimeMs,
                    cached ? { buckets: cached.buckets, state: cached.state, size: cached.size } : undefined,
                    st.size,
                );
                cache.files[fileKey] = {
                    provider: item.provider,
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    buckets: parsed.buckets,
                    state: parsed.state,
                };
                parsedFiles++;
            }),
        );
    }

    // Drop stale file entries from local cache without zeroing out historical server buckets
    for (const key of Object.keys(cache.files)) {
        if (!activeCacheKeys.has(key)) {
            delete cache.files[key];
        }
    }

    // Merge all file hourly maps into `(provider, bucketStart)` totals
    const aggregated = new Map<string, { provider: UsageProvider; bucketStart: number; tokens: UsageTokenMetrics }>();
    for (const entry of Object.values(cache.files)) {
        for (const [hourStr, metrics] of Object.entries(entry.buckets)) {
            const bucketStart = Number(hourStr);
            if (!Number.isFinite(bucketStart) || bucketStart < 0 || bucketStart % 3600 !== 0) continue;
            if (!metrics || metrics.total <= 0) continue;

            const key = bucketKey(entry.provider, bucketStart);
            let agg = aggregated.get(key);
            if (!agg) {
                agg = {
                    provider: entry.provider,
                    bucketStart,
                    tokens: emptyUsageTokenMetrics(),
                };
                aggregated.set(key, agg);
            }
            addUsageTokenMetrics(agg.tokens, metrics);
        }
    }

    const buckets: UsageBucketPayload[] = Array.from(aggregated.values())
        .sort((a, b) => (a.bucketStart - b.bucketStart) || a.provider.localeCompare(b.provider))
        .map((item) => ({
            provider: item.provider,
            bucketStart: item.bucketStart,
            tokens: item.tokens,
            cost: { total: 0 },
        }));

    const changedBuckets = buckets.filter((bucket) => {
        if (options.forceResync) return true;
        const key = bucketKey(bucket.provider, bucket.bucketStart);
        return cache.syncedHashes[key] !== hashTokens(bucket.tokens);
    });

    const durationMs = Date.now() - startedAt;

    return {
        buckets,
        changedBuckets,
        stats: {
            totalFiles: discovered.length,
            parsedFiles,
            cachedFiles,
            changedBucketsCount: changedBuckets.length,
            durationMs,
        },
        commitCache: async (syncedBuckets: readonly UsageBucketPayload[]) => {
            for (const bucket of syncedBuckets) {
                cache.syncedHashes[bucketKey(bucket.provider, bucket.bucketStart)] = hashTokens(bucket.tokens);
            }
            if (options.cachePath) {
                await saveCacheAtomic(options.cachePath, cache);
            }
        },
    };
}
