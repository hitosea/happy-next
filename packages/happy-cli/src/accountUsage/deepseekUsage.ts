import type { AccountQuotaBalance, AccountQuotaSnapshot } from 'happy-wire';

export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';

export const DEEPSEEK_UNSUPPORTED_DSH_MESSAGE =
    'DeepSeek account login mode (dsh) does not expose a native quota API. Configure DEEPSEEK_API_KEY to view official prepaid balance.';

export interface DeepSeekBalanceInfo {
    currency?: string;
    total_balance?: string | number;
    granted_balance?: string | number;
    topped_up_balance?: string | number;
}

export interface DeepSeekBalanceApiResponse {
    is_available?: boolean;
    balance_infos?: DeepSeekBalanceInfo[];
}

export function hasDeepSeekApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
    return Boolean(env.DEEPSEEK_API_KEY?.trim());
}

function parseOptionalNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

function pickPrimaryBalanceInfo(infos: DeepSeekBalanceInfo[] | undefined): DeepSeekBalanceInfo | null {
    if (!Array.isArray(infos) || infos.length === 0) return null;
    // Prefer the first currency with a positive balance; otherwise fall back to the first entry.
    const positive = infos.find((entry) => {
        const total = parseOptionalNumber(entry.total_balance);
        return total !== null && total > 0;
    });
    return positive ?? infos[0] ?? null;
}

export function parseDeepSeekBalanceResponse(
    payload: unknown,
    now: number = Date.now(),
): AccountQuotaSnapshot {
    if (!payload || typeof payload !== 'object') {
        return {
            provider: 'deepseek',
            windows: [],
            source: 'api',
            capability: 'live-pull',
            updatedAt: now,
            errorKind: 'failed',
            errorMessage: 'Unexpected empty response from DeepSeek balance API.',
        };
    }

    const data = payload as DeepSeekBalanceApiResponse;
    const primary = pickPrimaryBalanceInfo(data.balance_infos);
    if (!primary || !primary.currency) {
        return {
            provider: 'deepseek',
            windows: [],
            source: 'api',
            capability: 'live-pull',
            updatedAt: now,
            balance: {
                currency: 'USD',
                total: 0,
                granted: 0,
                toppedUp: 0,
                isAvailable: Boolean(data.is_available),
            },
        };
    }

    const total = parseOptionalNumber(primary.total_balance);
    const granted = parseOptionalNumber(primary.granted_balance);
    const toppedUp = parseOptionalNumber(primary.topped_up_balance);

    const balance: AccountQuotaBalance = {
        currency: String(primary.currency).trim().toUpperCase(),
        total,
        totalText: typeof primary.total_balance === 'string' ? primary.total_balance : total !== null ? String(total) : null,
        granted,
        toppedUp,
        isAvailable: typeof data.is_available === 'boolean' ? data.is_available : undefined,
    };

    return {
        provider: 'deepseek',
        windows: [],
        balance,
        planType: 'API Prepaid',
        source: 'api',
        capability: 'live-pull',
        updatedAt: now,
    };
}

export interface FetchDeepSeekUsageOptions {
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    now?: () => number;
}

export async function fetchDeepSeekAccountUsage(
    options: FetchDeepSeekUsageOptions = {},
): Promise<AccountQuotaSnapshot> {
    const env = options.env ?? process.env;
    const now = options.now ?? (() => Date.now());
    const apiKey = env.DEEPSEEK_API_KEY?.trim();

    if (!apiKey) {
        return {
            provider: 'deepseek',
            windows: [],
            source: 'api',
            capability: 'unsupported',
            updatedAt: now(),
            errorKind: 'unsupported',
            errorMessage: DEEPSEEK_UNSUPPORTED_DSH_MESSAGE,
        };
    }

    const fetchFn = options.fetchFn ?? fetch;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => controller.abort(), options.timeoutMs);
    }

    try {
        const res = await fetchFn(DEEPSEEK_BALANCE_URL, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                Accept: 'application/json',
            },
            signal: controller.signal,
        });

        if (res.status === 401 || res.status === 403) {
            return {
                provider: 'deepseek',
                windows: [],
                source: 'api',
                capability: 'live-pull',
                updatedAt: now(),
                errorKind: 'notLoggedIn',
                errorMessage: 'DeepSeek API key was rejected (401/403). Verify DEEPSEEK_API_KEY and try again.',
            };
        }

        if (res.status === 429) {
            return {
                provider: 'deepseek',
                windows: [],
                source: 'api',
                capability: 'live-pull',
                updatedAt: now(),
                errorKind: 'rateLimited',
                errorMessage: 'DeepSeek balance API rate limit exceeded. Please try again later.',
            };
        }

        if (!res.ok) {
            return {
                provider: 'deepseek',
                windows: [],
                source: 'api',
                capability: 'live-pull',
                updatedAt: now(),
                errorKind: 'failed',
                errorMessage: `DeepSeek balance API returned HTTP ${res.status}.`,
            };
        }

        const json = await res.json();
        return parseDeepSeekBalanceResponse(json, now());
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        // Never leak the API key in error output
        const safeMessage = msg.split(apiKey).join('[REDACTED]');
        return {
            provider: 'deepseek',
            windows: [],
            source: 'api',
            capability: 'live-pull',
            updatedAt: now(),
            errorKind: 'failed',
            errorMessage: `Failed to fetch DeepSeek balance: ${safeMessage}`,
        };
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
    }
}
