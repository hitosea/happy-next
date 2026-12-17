import axios from 'axios';
import {
    CROSS_MACHINE_POLICY_KV_KEY,
    DEFAULT_CROSS_MACHINE_POLICY,
    parseCrossMachinePolicy,
    type CrossMachinePolicy,
} from 'happy-wire';
import { configuration } from '@/configuration';

const CACHE_TTL_MS = 15_000;

interface CachedPolicy {
    fetchedAt: number;
    policy: CrossMachinePolicy;
}

const cacheByToken = new Map<string, CachedPolicy>();

/**
 * Fetches the account's cross-machine authorization policy mirrored into
 * `/v1/kv/cross_machine_policy`. Cached briefly (15s) and fails open to
 * `DEFAULT_CROSS_MACHINE_POLICY` (defaultAction: `'allow'`) when absent.
 */
export async function getCrossMachinePolicy(
    token: string | null | undefined,
    opts?: { forceRefresh?: boolean; serverUrl?: string },
): Promise<CrossMachinePolicy> {
    if (!token) {
        return { ...DEFAULT_CROSS_MACHINE_POLICY, rules: [] };
    }

    const now = Date.now();
    const cached = cacheByToken.get(token);
    if (!opts?.forceRefresh && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
        return cached.policy;
    }

    const baseUrl = opts?.serverUrl ?? configuration.serverUrl;
    try {
        const res = await axios.get<{ value?: string }>(
            `${baseUrl}/v1/kv/${encodeURIComponent(CROSS_MACHINE_POLICY_KV_KEY)}`,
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
            const parsedJson = JSON.parse(decoded);
            const policy = parseCrossMachinePolicy(parsedJson);
            cacheByToken.set(token, { fetchedAt: now, policy });
            return policy;
        }
    } catch (error: any) {
        const status = error?.response?.status;
        if (status === 404) {
            const fallback: CrossMachinePolicy = { ...DEFAULT_CROSS_MACHINE_POLICY, rules: [] };
            cacheByToken.set(token, { fetchedAt: now, policy: fallback });
            return fallback;
        }
        // Transient network error: preserve last known policy if available
        if (cached) {
            return cached.policy;
        }
    }

    const fallback: CrossMachinePolicy = { ...DEFAULT_CROSS_MACHINE_POLICY, rules: [] };
    cacheByToken.set(token, { fetchedAt: now, policy: fallback });
    return fallback;
}

export function clearCrossMachinePolicyCache(): void {
    cacheByToken.clear();
}
