import type {
    AccountQuotaBalance,
    AccountQuotaErrorKind,
    AccountQuotaResetCredit,
    AccountQuotaSnapshot,
    AccountQuotaWindow,
} from 'happy-wire';
import { CodexJsonRpcPeer } from '@/codex/appserver/CodexJsonRpcPeer';
import {
    Methods,
    type CodexAccount,
    type GetAccountParams,
    type GetAccountRateLimitsParams,
    type GetAccountRateLimitsResponse,
    type GetAccountResponse,
    type InitializeParams,
    type RateLimitSnapshot,
    type RateLimitWindow,
} from '@/codex/appserver/types';
import { resolveCodexRuntime } from '@/codex/codexRuntime';
import { codexPackage } from '@/codex/package';

export interface CodexUsageReader {
    isAlive: boolean;
    readAccount(params?: GetAccountParams, timeoutMs?: number): Promise<GetAccountResponse>;
    readAccountRateLimits(params?: GetAccountRateLimitsParams, timeoutMs?: number): Promise<GetAccountRateLimitsResponse>;
    getCachedRateLimitSnapshot(): RateLimitSnapshot | null;
}

export interface CodexUsageRawData {
    account?: GetAccountResponse | null;
    rateLimitsResponse?: GetAccountRateLimitsResponse | null;
    cachedRateLimits?: RateLimitSnapshot | null;
    source?: 'rpc' | 'live-event';
    now?: number;
}

function clampPercent(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/** Codex timestamps are Unix epoch seconds; normalize to epoch ms defensively. */
function toEpochMs(ts: number | null | undefined): number | null {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
    return ts < 1_000_000_000_000 ? Math.round(ts * 1000) : Math.round(ts);
}

function labelForWindowDuration(windowDurationMins: number | null | undefined, fallback: string): string {
    if (typeof windowDurationMins !== 'number' || !Number.isFinite(windowDurationMins) || windowDurationMins <= 0) {
        return fallback;
    }
    if (windowDurationMins === 300) return '5-hour limit';
    if (windowDurationMins === 10_080) return 'Weekly limit';
    if (windowDurationMins % 1440 === 0) {
        const days = windowDurationMins / 1440;
        return days === 1 ? 'Daily limit' : `${days}-day limit`;
    }
    if (windowDurationMins % 60 === 0) {
        return `${windowDurationMins / 60}-hour limit`;
    }
    return `${windowDurationMins}-minute limit`;
}

function mapRateLimitWindow(
    win: RateLimitWindow | null | undefined,
    id: string,
    fallbackLabel: string,
    group?: string,
): AccountQuotaWindow | null {
    if (!win || typeof win.usedPercent !== 'number' || !Number.isFinite(win.usedPercent)) return null;
    const usedPercent = clampPercent(win.usedPercent);
    const remainingPercent = clampPercent(100 - usedPercent);
    return {
        id,
        label: labelForWindowDuration(win.windowDurationMins, fallbackLabel),
        ...(group ? { group } : {}),
        usedPercent,
        remainingPercent,
        resetsAt: toEpochMs(win.resetsAt),
        windowDurationMins: win.windowDurationMins ?? null,
    };
}

function appendBucketWindows(
    windows: AccountQuotaWindow[],
    bucket: RateLimitSnapshot,
    bucketKey: string,
    includeGroup: boolean,
): void {
    const groupName = includeGroup
        ? (bucket.limitName?.trim() || bucket.normalModelSlug?.trim() || bucket.limitId?.trim() || bucketKey)
        : (bucket.limitName?.trim() || undefined);

    const primary = mapRateLimitWindow(bucket.primary, `${bucketKey}:primary`, '5-hour limit', groupName);
    if (primary) windows.push(primary);

    const secondary = mapRateLimitWindow(bucket.secondary, `${bucketKey}:secondary`, 'Weekly limit', groupName);
    if (secondary) windows.push(secondary);

    const spend = bucket.individualLimit;
    if (spend && spend.limit && spend.limit.toLowerCase() !== 'unlimited') {
        const remainingPercent = clampPercent(spend.remainingPercent);
        const usedPercent = clampPercent(100 - remainingPercent);
        const unit = spend.unit?.trim();
        const formatAmount = (val: string) => (unit && unit.toLowerCase() === 'usd' ? `$${val}` : unit ? `${val} ${unit}` : val);
        windows.push({
            id: `${bucketKey}:individual_limit`,
            label: 'Monthly spend limit',
            ...(groupName ? { group: groupName } : {}),
            usedPercent,
            remainingPercent,
            resetsAt: toEpochMs(spend.resetsAt),
            limitText: formatAmount(spend.limit),
            usedText: formatAmount(spend.used),
        });
    }
}

function parseNumericBalance(value: string | null | undefined): number | null {
    if (!value || !value.trim()) return null;
    const cleaned = value.trim().replace(/,/g, '').replace(/^\$/, '');
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
}

function extractAccountLabel(account: CodexAccount | null | undefined): string | null {
    if (!account) return null;
    if (account.type === 'chatgpt') {
        const parts = [account.email, account.workspaceName].filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0,
        );
        return parts.length > 0 ? parts.join(' · ') : null;
    }
    return null;
}

function extractAccountPlanType(account: CodexAccount | null | undefined): string | null {
    if (account && account.type === 'chatgpt' && typeof account.planType === 'string' && account.planType.trim()) {
        return account.planType.trim();
    }
    return null;
}

export function classifyCodexUsageError(error: unknown): { errorKind: AccountQuotaErrorKind; errorMessage: string } {
    const message = error instanceof Error ? error.message : String(error);
    const lower = message.toLowerCase();

    if (
        lower.includes('api key') ||
        lower.includes('apikey') ||
        lower.includes('not available for api key')
    ) {
        return { errorKind: 'apiKeyAuth', errorMessage: message };
    }
    if (
        lower.includes('not logged in') ||
        lower.includes('login required') ||
        lower.includes('authentication required') ||
        lower.includes('unauthorized') ||
        lower.includes('401')
    ) {
        return { errorKind: 'notLoggedIn', errorMessage: message };
    }
    if (
        lower.includes('-32601') ||
        lower.includes('method not found') ||
        lower.includes('unknown method') ||
        lower.includes('unrecognized method')
    ) {
        return { errorKind: 'cliTooOld', errorMessage: message };
    }
    if (lower.includes('429') || lower.includes('too many requests') || lower.includes('rate limit')) {
        return { errorKind: 'rateLimited', errorMessage: message };
    }
    return { errorKind: 'failed', errorMessage: message };
}

export function mapCodexAccountUsageToSnapshot(data: CodexUsageRawData): AccountQuotaSnapshot {
    const now = data.now ?? Date.now();
    const source = data.source ?? 'rpc';
    const account = data.account?.account ?? null;

    if (account?.type === 'apiKey') {
        return {
            provider: 'codex',
            windows: [],
            planType: 'API Key',
            source,
            capability: 'live-pull',
            updatedAt: now,
            errorKind: 'apiKeyAuth',
            errorMessage: 'Codex is authenticated with an OpenAI API key. Subscription rate limits are only available for ChatGPT account sign-in.',
        };
    }

    if (data.account && account === null && data.account.requiresOpenaiAuth) {
        return {
            provider: 'codex',
            windows: [],
            source,
            capability: 'live-pull',
            updatedAt: now,
            errorKind: 'notLoggedIn',
            errorMessage: 'Codex is not signed in. Sign in with `codex login` to check account quota.',
        };
    }

    const response = data.rateLimitsResponse ?? null;
    const primarySnap: RateLimitSnapshot | null = response?.rateLimits ?? data.cachedRateLimits ?? null;
    const byLimitEntries = response?.rateLimitsByLimitId
        ? Object.entries(response.rateLimitsByLimitId).filter(
            (entry): entry is [string, RateLimitSnapshot] => Boolean(entry[1]),
        )
        : [];

    const windows: AccountQuotaWindow[] = [];
    if (byLimitEntries.length > 0) {
        const multiple = byLimitEntries.length > 1;
        for (const [limitKey, bucket] of byLimitEntries) {
            appendBucketWindows(windows, bucket, limitKey, multiple);
        }
    } else if (primarySnap) {
        appendBucketWindows(windows, primarySnap, primarySnap.limitId ?? 'codex', false);
    }

    // Merge cached live-event windows if the active response omitted them
    if (windows.length === 0 && data.cachedRateLimits && data.cachedRateLimits !== primarySnap) {
        appendBucketWindows(windows, data.cachedRateLimits, data.cachedRateLimits.limitId ?? 'codex', false);
    }

    const credits = primarySnap?.credits ?? data.cachedRateLimits?.credits ?? null;
    const resetSummary = response?.rateLimitResetCredits ?? null;
    let balance: AccountQuotaBalance | null = null;
    if (credits || resetSummary) {
        const resetCredits: AccountQuotaResetCredit[] | undefined = Array.isArray(resetSummary?.credits)
            ? resetSummary.credits.map((c) => ({
                id: c.id,
                resetType: c.resetType,
                status: c.status,
                title: c.title ?? null,
                description: c.description ?? null,
                grantedAt: toEpochMs(c.grantedAt),
                expiresAt: toEpochMs(c.expiresAt),
            }))
            : undefined;
        balance = {
            currency: 'credits',
            total: parseNumericBalance(credits?.balance),
            totalText: credits?.balance ?? null,
            unlimited: credits?.unlimited,
            hasCredits: credits?.hasCredits,
            resetCreditsAvailable: resetSummary ? Math.max(0, Number(resetSummary.availableCount) || 0) : null,
            ...(resetCredits ? { resetCredits } : {}),
        };
    }

    const planType =
        primarySnap?.planType ??
        data.cachedRateLimits?.planType ??
        extractAccountPlanType(account);

    return {
        provider: 'codex',
        windows,
        balance,
        planType,
        accountLabel: extractAccountLabel(account),
        ordinaryUsageAllowed: response?.ordinaryUsageAllowed ?? null,
        rateLimitReachedType: primarySnap?.rateLimitReachedType ?? data.cachedRateLimits?.rateLimitReachedType ?? null,
        spendControlReached: primarySnap?.spendControlReached ?? data.cachedRateLimits?.spendControlReached ?? null,
        source,
        capability: 'live-pull',
        updatedAt: now,
    };
}

/**
 * Spawns a short-lived Codex app-server (no thread started, zero turns) to read account/rateLimits
 * when the session's main backend has not started yet or was stopped while idle.
 */
export async function readCodexAccountUsageStandalone(options: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
}): Promise<{ account: GetAccountResponse | null; rateLimitsResponse: GetAccountRateLimitsResponse | null }> {
    const timeoutMs = options.timeoutMs ?? 12_000;
    const runtime = resolveCodexRuntime(codexPackage(), ['app-server']);
    const peer = new CodexJsonRpcPeer();

    try {
        await peer.spawn(runtime.command, runtime.args, {
            cwd: options.cwd ?? process.cwd(),
            env: options.env,
            signal: options.signal,
        });
        await peer.request(Methods.INITIALIZE, {
            clientInfo: { name: 'happy-codex-usage', version: '0.14.0' },
            capabilities: { experimentalApi: true },
        } satisfies InitializeParams, timeoutMs);
        peer.notify(Methods.INITIALIZED);

        let account: GetAccountResponse | null = null;
        try {
            account = await peer.request<GetAccountResponse>(Methods.ACCOUNT_READ, { refreshToken: false }, timeoutMs);
        } catch {
            // Older Codex builds may not support `account/read`; proceed to rateLimits read.
        }

        if (account?.account?.type === 'apiKey' || (account && account.account === null && account.requiresOpenaiAuth)) {
            return { account, rateLimitsResponse: null };
        }

        const rateLimitsResponse = await peer.request<GetAccountRateLimitsResponse>(
            Methods.ACCOUNT_RATE_LIMITS_READ,
            {},
            timeoutMs,
        );
        return { account, rateLimitsResponse };
    } finally {
        await peer.close().catch(() => undefined);
    }
}

export interface FetchCodexUsageOptions {
    getBackend: () => CodexUsageReader | null;
    getCachedRateLimits?: () => RateLimitSnapshot | null;
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    standaloneReader?: typeof readCodexAccountUsageStandalone;
}

export async function fetchCodexAccountUsage(options: FetchCodexUsageOptions): Promise<AccountQuotaSnapshot> {
    const now = options.now ?? (() => Date.now());
    const timeoutMs = options.timeoutMs ?? 12_000;
    const backend = options.getBackend();
    const cachedRateLimits = backend?.getCachedRateLimitSnapshot() ?? options.getCachedRateLimits?.() ?? null;

    if (backend && backend.isAlive) {
        let account: GetAccountResponse | null = null;
        try {
            account = await backend.readAccount({ refreshToken: false }, timeoutMs);
        } catch (error) {
            const classified = classifyCodexUsageError(error);
            if (classified.errorKind === 'apiKeyAuth' || classified.errorKind === 'notLoggedIn') {
                return {
                    provider: 'codex',
                    windows: [],
                    source: 'rpc',
                    capability: 'live-pull',
                    updatedAt: now(),
                    ...classified,
                };
            }
            // Otherwise ignore `account/read` error (e.g. older Codex) and attempt `account/rateLimits/read`.
        }

        if (account?.account?.type === 'apiKey' || (account && account.account === null && account.requiresOpenaiAuth)) {
            return mapCodexAccountUsageToSnapshot({ account, cachedRateLimits, source: 'rpc', now: now() });
        }

        try {
            const rateLimitsResponse = await backend.readAccountRateLimits({}, timeoutMs);
            return mapCodexAccountUsageToSnapshot({
                account,
                rateLimitsResponse,
                cachedRateLimits: backend.getCachedRateLimitSnapshot() ?? cachedRateLimits,
                source: 'rpc',
                now: now(),
            });
        } catch (error) {
            const classified = classifyCodexUsageError(error);
            if (cachedRateLimits && (classified.errorKind === 'cliTooOld' || classified.errorKind === 'failed')) {
                return mapCodexAccountUsageToSnapshot({
                    account,
                    cachedRateLimits,
                    source: 'live-event',
                    now: now(),
                });
            }
            return {
                provider: 'codex',
                windows: [],
                source: 'rpc',
                capability: 'live-pull',
                updatedAt: now(),
                ...classified,
            };
        }
    }

    // No active Codex backend yet (e.g. brand-new session before first message): run short-lived probe.
    try {
        const reader = options.standaloneReader ?? readCodexAccountUsageStandalone;
        const { account, rateLimitsResponse } = await reader({
            cwd: options.cwd,
            env: options.env,
            timeoutMs,
            signal: options.signal,
        });
        return mapCodexAccountUsageToSnapshot({
            account,
            rateLimitsResponse,
            cachedRateLimits,
            source: 'rpc',
            now: now(),
        });
    } catch (error) {
        if (cachedRateLimits) {
            return mapCodexAccountUsageToSnapshot({
                cachedRateLimits,
                source: 'live-event',
                now: now(),
            });
        }
        const classified = classifyCodexUsageError(error);
        return {
            provider: 'codex',
            windows: [],
            source: 'rpc',
            capability: 'live-pull',
            updatedAt: now(),
            ...classified,
        };
    }
}
