import axios from 'axios';
import { configuration } from '@/configuration';

export const CLI_RUNTIME_FEATURE_FLAGS_KV_KEY = 'cli_runtime_feature_flags';

export interface CliRuntimeFeatureFlags {
    claudeIdleCompactionEnabled: boolean;
    idleSubprocessStopEnabled: boolean;
    idleSessionHibernateEnabled: boolean;
    cliAutoUpdateEnabled: boolean;
}

export const DEFAULT_CLI_RUNTIME_FEATURE_FLAGS: CliRuntimeFeatureFlags = {
    claudeIdleCompactionEnabled: true,
    idleSubprocessStopEnabled: true,
    idleSessionHibernateEnabled: true,
    cliAutoUpdateEnabled: false,
};

const CACHE_TTL_MS = 60_000;

interface CachedFlags {
    fetchedAt: number;
    flags: CliRuntimeFeatureFlags;
}

const cacheByToken = new Map<string, CachedFlags>();

/**
 * Fetches non-sensitive runtime feature toggles mirrored by `/settings/features` into
 * `/v1/kv/cli_runtime_feature_flags`. Cached for 60s and falls back to
 * `DEFAULT_CLI_RUNTIME_FEATURE_FLAGS` (idle compaction, idle subprocess stop, and idle
 * session hibernation default ON; automatic CLI updates default OFF).
 */
export async function getCliRuntimeFeatureFlags(
    token: string | null | undefined,
    opts?: { forceRefresh?: boolean; serverUrl?: string },
): Promise<CliRuntimeFeatureFlags> {
    if (!token) {
        return { ...DEFAULT_CLI_RUNTIME_FEATURE_FLAGS };
    }
    const now = Date.now();
    const cached = cacheByToken.get(token);
    if (!opts?.forceRefresh && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
        return cached.flags;
    }

    const baseUrl = opts?.serverUrl ?? configuration.serverUrl;
    try {
        const res = await axios.get<{ value?: string }>(
            `${baseUrl}/v1/kv/${encodeURIComponent(CLI_RUNTIME_FEATURE_FLAGS_KV_KEY)}`,
            {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                timeout: 4_000,
            },
        );
        if (typeof res.data?.value === 'string' && res.data.value.length > 0) {
            const decoded = Buffer.from(res.data.value, 'base64').toString('utf8');
            const parsed = JSON.parse(decoded) as Partial<CliRuntimeFeatureFlags>;
            const flags: CliRuntimeFeatureFlags = {
                claudeIdleCompactionEnabled:
                    typeof parsed.claudeIdleCompactionEnabled === 'boolean'
                        ? parsed.claudeIdleCompactionEnabled
                        : DEFAULT_CLI_RUNTIME_FEATURE_FLAGS.claudeIdleCompactionEnabled,
                idleSubprocessStopEnabled:
                    typeof parsed.idleSubprocessStopEnabled === 'boolean'
                        ? parsed.idleSubprocessStopEnabled
                        : DEFAULT_CLI_RUNTIME_FEATURE_FLAGS.idleSubprocessStopEnabled,
                idleSessionHibernateEnabled:
                    typeof parsed.idleSessionHibernateEnabled === 'boolean'
                        ? parsed.idleSessionHibernateEnabled
                        : DEFAULT_CLI_RUNTIME_FEATURE_FLAGS.idleSessionHibernateEnabled,
                cliAutoUpdateEnabled:
                    typeof parsed.cliAutoUpdateEnabled === 'boolean'
                        ? parsed.cliAutoUpdateEnabled
                        : DEFAULT_CLI_RUNTIME_FEATURE_FLAGS.cliAutoUpdateEnabled,
            };
            cacheByToken.set(token, { fetchedAt: now, flags });
            return flags;
        }
    } catch {
        // 404 (not saved yet) or transient network error -> keep cached or defaults
        if (cached) {
            return cached.flags;
        }
    }

    const fallback = { ...DEFAULT_CLI_RUNTIME_FEATURE_FLAGS };
    cacheByToken.set(token, { fetchedAt: now, flags: fallback });
    return fallback;
}

export function getCachedCliRuntimeFeatureFlags(token: string | null | undefined): CliRuntimeFeatureFlags {
    if (!token) return { ...DEFAULT_CLI_RUNTIME_FEATURE_FLAGS };
    return cacheByToken.get(token)?.flags ?? { ...DEFAULT_CLI_RUNTIME_FEATURE_FLAGS };
}

export function clearCliRuntimeFeatureFlagsCache(): void {
    cacheByToken.clear();
}
