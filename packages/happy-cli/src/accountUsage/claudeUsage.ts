import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type {
    AccountQuotaBalance,
    AccountQuotaErrorKind,
    AccountQuotaSessionContext,
    AccountQuotaSnapshot,
    AccountQuotaWindow,
    AccountQuotaWindowStatus,
} from 'happy-wire';
import {
    CLAUDE_GET_USAGE_DETACHED_CAPABILITY,
    type SDKInitializeAccount,
    type SDKInitializeResponse,
    type SDKMessage,
    type SDKRateLimitInfo,
    type SDKUsageRateLimitBucket,
    type SDKUsageResponse,
} from '@/claude/sdk/types';
import { getCleanEnv, getDefaultClaudeCodePath } from '@/claude/sdk/utils';

export interface ClaudeLiveUsageQuery {
    getUsage(timeoutMs?: number): Promise<{
        supported: boolean
        initialize: SDKInitializeResponse | null
        usage: SDKUsageResponse | null
        error?: string
    }>;
    getInitializeResponse(): SDKInitializeResponse | null;
}

export interface CachedClaudeRateLimitWindow {
    rateLimitType: string;
    status: AccountQuotaWindowStatus;
    usedPercent: number;
    remainingPercent: number;
    resetsAt: number | null;
    observedAt: number;
}

const KNOWN_RATE_LIMIT_LABELS: Record<string, { label: string; durationMins?: number }> = {
    five_hour: { label: '5-hour limit', durationMins: 300 },
    seven_day: { label: 'Weekly limit', durationMins: 10_080 },
    seven_day_opus: { label: 'Weekly Opus limit', durationMins: 10_080 },
    seven_day_sonnet: { label: 'Weekly Sonnet limit', durationMins: 10_080 },
    seven_day_oauth_apps: { label: 'Weekly OAuth Apps limit', durationMins: 10_080 },
    seven_day_cowork: { label: 'Weekly Cowork limit', durationMins: 10_080 },
};

const WINDOW_ORDER = [
    'five_hour',
    'seven_day',
    'seven_day_opus',
    'seven_day_sonnet',
    'seven_day_oauth_apps',
    'seven_day_cowork',
];

function clampPercent(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/**
 * Normalizes Claude utilization values:
 * - `rate_limit_event.utilization` is typically a 0..1 fraction (e.g. `0.42` => 42%)
 * - `get_usage.rate_limits.*.utilization` can be 0..100 percentage (or 0..1 fraction in some builds)
 */
function normalizeUtilizationPercent(raw: number, hint: 'fraction' | 'percent'): number {
    if (hint === 'fraction') {
        return raw <= 1 ? clampPercent(raw * 100) : clampPercent(raw);
    }
    // `get_usage` reports percentages (0..100), but defensively handle 0 < raw <= 1 fractional values if non-integer.
    if (raw > 0 && raw < 1) {
        return clampPercent(raw * 100);
    }
    return clampPercent(raw);
}

function parseTimestampMs(raw: string | number | null | undefined): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === 'string' && raw.trim()) {
        const asNumber = Number(raw.trim());
        if (Number.isFinite(asNumber) && asNumber > 0) {
            return asNumber < 1_000_000_000_000 ? Math.round(asNumber * 1000) : Math.round(asNumber);
        }
        const parsed = Date.parse(raw.trim());
        if (Number.isFinite(parsed) && parsed > 0) {
            return Math.round(parsed);
        }
    }
    return null;
}

function normalizeRateLimitStatus(status: unknown): AccountQuotaWindowStatus | null {
    if (status === 'allowed' || status === 'allowed_warning' || status === 'rejected') {
        return status;
    }
    return null;
}

function formatRateLimitLabel(type: string): { label: string; durationMins: number | null } {
    const known = KNOWN_RATE_LIMIT_LABELS[type];
    if (known) {
        return { label: known.label, durationMins: known.durationMins ?? null };
    }
    const readable = type.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
    return { label: `${readable} limit`, durationMins: null };
}

function windowSortIndex(id: string | undefined): number {
    if (!id) return 999;
    const idx = WINDOW_ORDER.indexOf(id);
    return idx >= 0 ? idx : 100;
}

/**
 * Passive cache of Claude Code `rate_limit_event` stream events.
 * Captures `allowed`, `allowed_warning`, AND `rejected` events (not only rejected)
 * so real-time 5h / 7d windows complement `get_usage`.
 */
export class ClaudeRateLimitCache {
    private readonly windows = new Map<string, CachedClaudeRateLimitWindow>();
    private readonly now: () => number;

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    observeMessage(message: SDKMessage): boolean {
        if (!message || message.type !== 'rate_limit_event') return false;
        const info = (message as { rate_limit_info?: unknown }).rate_limit_info;
        return this.observeRateLimitInfo(info);
    }

    observeRateLimitInfo(rawInfo: unknown): boolean {
        if (!rawInfo || typeof rawInfo !== 'object') return false;
        const info = rawInfo as SDKRateLimitInfo;
        const status = normalizeRateLimitStatus(info.status);
        if (!status) return false;

        const rateLimitType =
            typeof info.rateLimitType === 'string' && info.rateLimitType.trim()
                ? info.rateLimitType.trim()
                : 'five_hour';

        const resetsAt = parseTimestampMs(info.resetsAt);
        let usedPercent: number | null = null;
        if (typeof info.utilization === 'number' && Number.isFinite(info.utilization)) {
            usedPercent = normalizeUtilizationPercent(info.utilization, 'fraction');
        } else if (status === 'rejected') {
            usedPercent = 100;
        }

        if (usedPercent === null) return false;

        const remainingPercent = clampPercent(100 - usedPercent);
        this.windows.set(rateLimitType, {
            rateLimitType,
            status,
            usedPercent,
            remainingPercent,
            resetsAt,
            observedAt: this.now(),
        });
        return true;
    }

    getWindows(): AccountQuotaWindow[] {
        const result: AccountQuotaWindow[] = [];
        for (const entry of this.windows.values()) {
            const { label, durationMins } = formatRateLimitLabel(entry.rateLimitType);
            result.push({
                id: entry.rateLimitType,
                label,
                usedPercent: entry.usedPercent,
                remainingPercent: entry.remainingPercent,
                resetsAt: entry.resetsAt,
                windowDurationMins: durationMins,
                status: entry.status,
            });
        }
        return result.sort((a, b) => windowSortIndex(a.id) - windowSortIndex(b.id));
    }

    getLatestObservedAt(): number | null {
        let latest: number | null = null;
        for (const entry of this.windows.values()) {
            if (latest === null || entry.observedAt > latest) {
                latest = entry.observedAt;
            }
        }
        return latest;
    }

    size(): number {
        return this.windows.size;
    }

    clear(): void {
        this.windows.clear();
    }
}

function mapSessionContext(usage: SDKUsageResponse | null | undefined): AccountQuotaSessionContext | null {
    const sess = usage?.session;
    if (!sess || typeof sess !== 'object') return null;

    let inputTokens = 0;
    let outputTokens = 0;
    let hasTokens = false;
    let model: string | null = null;

    if (sess.model_usage && typeof sess.model_usage === 'object') {
        const entries = Object.entries(sess.model_usage);
        if (entries.length > 0) {
            model = entries[entries.length - 1][0];
        }
        for (const [, stats] of entries) {
            if (!stats || typeof stats !== 'object') continue;
            const input = stats.inputTokens ?? stats.input_tokens ?? 0;
            const output = stats.outputTokens ?? stats.output_tokens ?? 0;
            if (typeof input === 'number' && Number.isFinite(input)) {
                inputTokens += input;
                hasTokens = true;
            }
            if (typeof output === 'number' && Number.isFinite(output)) {
                outputTokens += output;
                hasTokens = true;
            }
        }
    }

    return {
        totalCostUsd: typeof sess.total_cost_usd === 'number' && Number.isFinite(sess.total_cost_usd) ? sess.total_cost_usd : null,
        durationMs: typeof sess.total_duration_ms === 'number' && Number.isFinite(sess.total_duration_ms) ? sess.total_duration_ms : null,
        apiDurationMs: typeof sess.total_api_duration_ms === 'number' && Number.isFinite(sess.total_api_duration_ms) ? sess.total_api_duration_ms : null,
        ...(hasTokens ? { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } : {}),
        model,
    };
}

function mapUsageRateLimits(
    rateLimits: SDKUsageResponse['rate_limits'],
): { windows: AccountQuotaWindow[]; extraBalance: AccountQuotaBalance | null } {
    const windows: AccountQuotaWindow[] = [];
    let extraBalance: AccountQuotaBalance | null = null;

    if (!rateLimits || typeof rateLimits !== 'object') {
        return { windows, extraBalance };
    }

    for (const [key, rawBucket] of Object.entries(rateLimits)) {
        if (key === 'extra_usage' && rawBucket && typeof rawBucket === 'object') {
            const extra = rawBucket as NonNullable<NonNullable<SDKUsageResponse['rate_limits']>['extra_usage']>;
            if (extra.is_enabled) {
                const monthlyLimit = typeof extra.monthly_limit === 'number' && Number.isFinite(extra.monthly_limit)
                    ? extra.monthly_limit
                    : null;
                const usedCredits = typeof extra.used_credits === 'number' && Number.isFinite(extra.used_credits)
                    ? extra.used_credits
                    : null;
                const remaining = monthlyLimit !== null && usedCredits !== null ? Math.max(0, monthlyLimit - usedCredits) : null;
                extraBalance = {
                    currency: (extra.currency || 'USD').toUpperCase(),
                    total: remaining,
                    hasCredits: remaining === null ? true : remaining > 0,
                };
                if (typeof extra.utilization === 'number' && Number.isFinite(extra.utilization)) {
                    const usedPercent = normalizeUtilizationPercent(extra.utilization, 'percent');
                    windows.push({
                        id: 'extra_usage',
                        label: 'Extra usage',
                        usedPercent,
                        remainingPercent: clampPercent(100 - usedPercent),
                        ...(monthlyLimit !== null ? { limitText: `${monthlyLimit}` } : {}),
                        ...(usedCredits !== null ? { usedText: `${usedCredits}` } : {}),
                    });
                }
            }
            continue;
        }

        if (!rawBucket || typeof rawBucket !== 'object') continue;
        const bucket = rawBucket as SDKUsageRateLimitBucket;
        if (typeof bucket.utilization !== 'number' || !Number.isFinite(bucket.utilization)) continue;

        const usedPercent = normalizeUtilizationPercent(bucket.utilization, 'percent');
        const remainingPercent = clampPercent(100 - usedPercent);
        const { label, durationMins } = formatRateLimitLabel(key);
        const status = normalizeRateLimitStatus(bucket.status);

        windows.push({
            id: key,
            label,
            usedPercent,
            remainingPercent,
            resetsAt: parseTimestampMs(bucket.resets_at ?? bucket.resetsAt),
            windowDurationMins: durationMins,
            ...(status ? { status } : {}),
        });
    }

    return { windows, extraBalance };
}

function mergeWindows(
    rpcWindows: AccountQuotaWindow[],
    cachedWindows: AccountQuotaWindow[],
): AccountQuotaWindow[] {
    const byId = new Map<string, AccountQuotaWindow>();
    for (const win of cachedWindows) {
        byId.set(win.id ?? win.label, win);
    }
    for (const win of rpcWindows) {
        const key = win.id ?? win.label;
        const existing = byId.get(key);
        byId.set(key, {
            ...existing,
            ...win,
            resetsAt: win.resetsAt ?? existing?.resetsAt ?? null,
            status: win.status ?? existing?.status,
        });
    }
    return Array.from(byId.values()).sort((a, b) => windowSortIndex(a.id) - windowSortIndex(b.id));
}

function formatPlanType(
    subscriptionType: string | null | undefined,
    account: SDKInitializeAccount | null | undefined,
): string | null {
    const raw = subscriptionType?.trim() || account?.subscriptionType?.trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    if (lower === 'pro') return 'Claude Pro';
    if (lower === 'max') return 'Claude Max';
    if (lower === 'team') return 'Claude Team';
    if (lower === 'enterprise') return 'Claude Enterprise';
    return raw;
}

function classifyClaudeUsageError(message: string): AccountQuotaErrorKind {
    const lower = message.toLowerCase();
    if (lower.includes('api key') || lower.includes('apikey')) return 'apiKeyAuth';
    if (lower.includes('not logged in') || lower.includes('unauthorized') || lower.includes('401') || lower.includes('login')) {
        return 'notLoggedIn';
    }
    if (lower.includes('429') || lower.includes('rate limit') || lower.includes('too many requests')) {
        return 'rateLimited';
    }
    if (lower.includes('unsupported') || lower.includes('unknown subtype')) {
        return 'cliTooOld';
    }
    return 'failed';
}

export interface BuildClaudeSnapshotInput {
    supported: boolean;
    initialize?: SDKInitializeResponse | null;
    usage?: SDKUsageResponse | null;
    rateLimitCache?: ClaudeRateLimitCache | null;
    env?: NodeJS.ProcessEnv;
    error?: string | null;
    now?: number;
}

export function buildClaudeAccountQuotaSnapshot(input: BuildClaudeSnapshotInput): AccountQuotaSnapshot {
    const now = input.now ?? Date.now();
    const env = input.env ?? process.env;
    const cachedWindows = input.rateLimitCache?.getWindows() ?? [];
    const account = input.initialize?.account ?? null;
    const sessionContext = mapSessionContext(input.usage);
    const planType = formatPlanType(input.usage?.subscription_type, account);
    const accountLabel = account?.email?.trim() || account?.organization?.trim() || null;

    // Older Claude Code build that completed `initialize` without advertising `get_usage_detached_v1`:
    // rely on passive `rate_limit_event` stream.
    const isUnsupportedLegacyCli = input.initialize !== null && !input.supported && !input.error;
    if (isUnsupportedLegacyCli) {
        if (cachedWindows.length > 0) {
            return {
                provider: 'claude',
                windows: cachedWindows,
                planType,
                accountLabel,
                source: 'live-event',
                capability: 'passive-stream',
                updatedAt: input.rateLimitCache?.getLatestObservedAt() ?? now,
                sessionContext,
            };
        }
        return {
            provider: 'claude',
            windows: [],
            planType,
            accountLabel,
            source: 'live-event',
            capability: 'passive-stream',
            updatedAt: now,
            errorKind: 'cliTooOld',
            errorMessage: 'Current Claude Code CLI does not advertise `get_usage_detached_v1`. Upgrade Claude Code for on-demand quota reads, or send a turn to capture live rate-limit events.',
        };
    }

    if ((input.error || !input.supported) && !input.usage) {
        const errorMessage = input.error || 'Claude CLI initialize timed out or failed.';
        if (cachedWindows.length > 0) {
            return {
                provider: 'claude',
                windows: cachedWindows,
                planType,
                accountLabel,
                source: 'live-event',
                capability: 'live-pull',
                updatedAt: input.rateLimitCache?.getLatestObservedAt() ?? now,
                sessionContext,
            };
        }
        return {
            provider: 'claude',
            windows: [],
            planType,
            accountLabel,
            source: 'rpc',
            capability: 'live-pull',
            updatedAt: now,
            errorKind: classifyClaudeUsageError(errorMessage),
            errorMessage,
        };
    }

    const usage = input.usage;
    const isApiKeyAuth =
        usage?.rate_limits_available === false ||
        (Boolean(env.ANTHROPIC_API_KEY?.trim()) && !usage?.subscription_type && !account?.subscriptionType);

    if (isApiKeyAuth && cachedWindows.length === 0) {
        return {
            provider: 'claude',
            windows: [],
            planType: planType ?? 'API Key',
            accountLabel,
            source: 'rpc',
            capability: 'live-pull',
            updatedAt: now,
            sessionContext,
            errorKind: 'apiKeyAuth',
            errorMessage: 'Claude is authenticated via API key (or third-party provider). Subscription quota windows are only available for Claude subscription accounts.',
        };
    }

    const { windows: rpcWindows, extraBalance } = mapUsageRateLimits(usage?.rate_limits);
    const mergedWindows = mergeWindows(rpcWindows, cachedWindows);
    const source = rpcWindows.length > 0 ? 'rpc' : cachedWindows.length > 0 ? 'live-event' : 'rpc';

    return {
        provider: 'claude',
        windows: mergedWindows,
        balance: extraBalance,
        planType,
        accountLabel,
        source,
        capability: 'live-pull',
        updatedAt: now,
        sessionContext,
    };
}

/**
 * Zero-turn standalone probe using ONLY Claude Code's official `stream-json` `control_request`
 * (`initialize` -> check `get_usage_detached_v1` -> `get_usage` with `skip_behaviors: true, detached: true`).
 * Never invokes any non-public OAuth HTTP endpoint and never sends any user message.
 */
export async function probeClaudeAccountUsageStandalone(options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    claudeExecutable?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
}): Promise<{
    supported: boolean;
    initialize: SDKInitializeResponse | null;
    usage: SDKUsageResponse | null;
    error?: string;
}> {
    if (options.signal?.aborted) {
        return {
            supported: false,
            initialize: null,
            usage: null,
            error: 'Claude usage query aborted.',
        };
    }

    const timeoutMs = options.timeoutMs ?? 10_000;
    const claudePath = options.claudeExecutable ?? getDefaultClaudeCodePath();
    const isJsFile = claudePath.endsWith('.js') || claudePath.endsWith('.cjs');
    const env = options.env ?? getCleanEnv();
    const cliArgs = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'];
    const spawnCommand = isJsFile ? process.execPath : claudePath;
    const spawnArgs = isJsFile ? [claudePath, ...cliArgs] : cliArgs;

    return new Promise((resolve) => {
        let settled = false;
        let initResponse: SDKInitializeResponse | null = null;
        let rl: ReturnType<typeof createInterface> | null = null;

        const child = spawn(
            spawnCommand,
            spawnArgs,
            {
                cwd: options.cwd ?? process.cwd(),
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
                shell: !isJsFile && process.platform === 'win32',
            },
        );

        // Immediately attach an error handler so an early exit or spawn failure emitting
        // an async EPIPE on stdin never crashes the parent Node process.
        child.stdin.on('error', () => {
            // Handled via child 'error' / 'close' events.
        });

        const cleanup = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            try {
                rl?.close();
            } catch {
                // ignore
            }
            try {
                child.stdin.end();
            } catch {
                // ignore
            }
            try {
                child.kill('SIGTERM');
            } catch {
                // ignore
            }
            setTimeout(() => {
                try {
                    if (!child.killed) child.kill('SIGKILL');
                } catch {
                    // ignore
                }
            }, 500).unref();
        };

        const finish = (result: {
            supported: boolean;
            initialize: SDKInitializeResponse | null;
            usage: SDKUsageResponse | null;
            error?: string;
        }) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
        };

        const onAbort = () => {
            finish({
                supported: Array.isArray(initResponse?.capabilities)
                    && initResponse.capabilities.includes(CLAUDE_GET_USAGE_DETACHED_CAPABILITY),
                initialize: initResponse,
                usage: null,
                error: 'Claude usage query aborted.',
            });
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
            finish({
                supported: Array.isArray(initResponse?.capabilities)
                    && initResponse.capabilities.includes(CLAUDE_GET_USAGE_DETACHED_CAPABILITY),
                initialize: initResponse,
                usage: null,
                error: `Claude usage control request timed out after ${timeoutMs}ms.`,
            });
        }, timeoutMs);

        let stderr = '';
        child.stderr.on('data', (chunk: Buffer | string) => {
            stderr += chunk.toString();
        });

        child.on('error', (error: Error) => {
            finish({
                supported: false,
                initialize: null,
                usage: null,
                error: `Failed to start Claude CLI for usage query: ${error.message}`,
            });
        });

        child.on('close', (code) => {
            if (!settled) {
                finish({
                    supported: false,
                    initialize: initResponse,
                    usage: null,
                    error: stderr.trim() || `Claude CLI exited with code ${code ?? 'unknown'} before responding to usage request.`,
                });
            }
        });

        rl = createInterface({ input: child.stdout });
        rl.on('line', (line) => {
            if (!line.trim() || settled) return;
            let parsed: any;
            try {
                parsed = JSON.parse(line);
            } catch {
                return;
            }
            if (parsed?.type !== 'control_response') return;
            const resp = parsed.response;
            if (!resp || typeof resp !== 'object') return;

            if (resp.request_id === 'happy_usage_init') {
                if (resp.subtype !== 'success') {
                    finish({
                        supported: false,
                        initialize: null,
                        usage: null,
                        error: resp.error || 'Claude initialize failed.',
                    });
                    return;
                }
                initResponse = (resp.response && typeof resp.response === 'object')
                    ? (resp.response as SDKInitializeResponse)
                    : null;
                const supported = Array.isArray(initResponse?.capabilities)
                    && initResponse.capabilities.includes(CLAUDE_GET_USAGE_DETACHED_CAPABILITY);
                if (!supported) {
                    finish({ supported: false, initialize: initResponse, usage: null });
                    return;
                }
                try {
                    child.stdin.write(
                        JSON.stringify({
                            type: 'control_request',
                            request_id: 'happy_usage_get',
                            request: {
                                subtype: 'get_usage',
                                skip_behaviors: true,
                                detached: true,
                            },
                        }) + '\n',
                    );
                } catch {
                    // Handled via child 'error' / 'close' events.
                }
            } else if (resp.request_id === 'happy_usage_get') {
                if (resp.subtype !== 'success') {
                    finish({
                        supported: true,
                        initialize: initResponse,
                        usage: null,
                        error: resp.error || 'Claude get_usage returned an error.',
                    });
                    return;
                }
                finish({
                    supported: true,
                    initialize: initResponse,
                    usage: (resp.response && typeof resp.response === 'object')
                        ? (resp.response as SDKUsageResponse)
                        : null,
                });
            }
        });

        try {
            child.stdin.write(
                JSON.stringify({
                    type: 'control_request',
                    request_id: 'happy_usage_init',
                    request: { subtype: 'initialize' },
                }) + '\n',
            );
        } catch {
            // Handled via child 'error' / 'close' events.
        }
    });
}

export interface FetchClaudeUsageOptions {
    getQuery: () => ClaudeLiveUsageQuery | null;
    rateLimitCache: ClaudeRateLimitCache;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    standaloneProbe?: typeof probeClaudeAccountUsageStandalone;
}

export async function fetchClaudeAccountUsage(options: FetchClaudeUsageOptions): Promise<AccountQuotaSnapshot> {
    const now = options.now ?? (() => Date.now());
    const timeoutMs = options.timeoutMs ?? 10_000;
    const liveQuery = options.getQuery();

    if (liveQuery) {
        const result = await liveQuery.getUsage(timeoutMs);
        return buildClaudeAccountQuotaSnapshot({
            supported: result.supported,
            initialize: result.initialize,
            usage: result.usage,
            rateLimitCache: options.rateLimitCache,
            env: options.env,
            error: result.error,
            now: now(),
        });
    }

    // No warm Query subprocess yet (e.g. before first message or after idle stop):
    // run zero-turn official control_request probe and merge with cached rate_limit_event windows.
    const probe = options.standaloneProbe ?? probeClaudeAccountUsageStandalone;
    const result = await probe({
        cwd: options.cwd,
        env: options.env,
        timeoutMs,
        signal: options.signal,
    });
    return buildClaudeAccountQuotaSnapshot({
        supported: result.supported,
        initialize: result.initialize,
        usage: result.usage,
        rateLimitCache: options.rateLimitCache,
        env: options.env,
        error: result.error,
        now: now(),
    });
}
