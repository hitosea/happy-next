import { spawn } from 'node:child_process';
import type { AccountQuotaSnapshot, AccountQuotaWindow } from 'happy-wire';
import { isAntigravityAuthError, resolveAntigravityCommand } from '@/antigravity/constants';

export const DEFAULT_AGY_USAGE_TIMEOUT_MS = 12_000;

interface AgyUsageBucketRaw {
    id?: unknown;
    name?: unknown;
    description?: unknown;
    window?: unknown;
    remaining_fraction?: unknown;
    reset_time?: unknown;
}

interface AgyUsageGroupRaw {
    name?: unknown;
    description?: unknown;
    buckets?: unknown;
}

interface AgyUsageJsonRaw {
    status?: unknown;
    error?: unknown;
    response?: unknown;
    num_turns?: unknown;
    usage?: {
        total_tokens?: unknown;
    };
    command?: {
        name?: unknown;
        data?: {
            description?: unknown;
            groups?: unknown;
        };
    };
}

export interface AgyUsageExecResult {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    timedOut?: boolean;
    spawnError?: Error;
}

export type AgyUsageExecFn = (
    command: string,
    args: string[],
    opts: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
) => Promise<AgyUsageExecResult>;

function clampPercent(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function parseIsoTimestampMs(value: unknown): number | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

function windowDurationFromAgyWindow(windowName: unknown): number | null {
    if (windowName === '5h') return 300;
    if (windowName === 'weekly') return 10_080;
    return null;
}

function normalizeWindowLabel(bucket: AgyUsageBucketRaw): string {
    if (bucket.window === '5h') return '5-hour limit';
    if (bucket.window === 'weekly') return 'Weekly limit';
    if (typeof bucket.name === 'string' && bucket.name.trim()) return bucket.name.trim();
    return 'Usage limit';
}

function extractJsonObject(stdout: string): AgyUsageJsonRaw | null {
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    try {
        const direct = JSON.parse(trimmed);
        if (direct && typeof direct === 'object') return direct as AgyUsageJsonRaw;
    } catch {
        // Fall through to line-by-line scan in case the CLI printed banners/logs before JSON.
    }

    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
        const candidate = line.trim();
        if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue;
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object') return parsed as AgyUsageJsonRaw;
        } catch {
            continue;
        }
    }
    return null;
}

function classifyAgyCliError(text: string): 'notLoggedIn' | 'cliTooOld' | 'rateLimited' | 'failed' {
    const lower = text.toLowerCase();
    if (isAntigravityAuthError(text) || lower.includes('sign in') || lower.includes('unauthenticated')) {
        return 'notLoggedIn';
    }
    if (
        lower.includes('unknown command') ||
        lower.includes('unrecognized command') ||
        lower.includes('unknown flag') ||
        lower.includes('unexpected argument') ||
        lower.includes('no such command')
    ) {
        return 'cliTooOld';
    }
    if (
        lower.includes('429') ||
        lower.includes('rate limit') ||
        lower.includes('too many requests') ||
        lower.includes('resource_exhausted')
    ) {
        return 'rateLimited';
    }
    return 'failed';
}

export function parseAntigravityUsageOutput(
    result: AgyUsageExecResult,
    now: number = Date.now(),
): AccountQuotaSnapshot {
    if (result.timedOut) {
        return {
            provider: 'antigravity',
            windows: [],
            source: 'cli',
            capability: 'live-pull',
            updatedAt: now,
            errorKind: 'failed',
            errorMessage: 'Timed out running `agy usage --json`.',
        };
    }

    if (result.spawnError) {
        const code = (result.spawnError as NodeJS.ErrnoException).code;
        return {
            provider: 'antigravity',
            windows: [],
            source: 'cli',
            capability: 'live-pull',
            updatedAt: now,
            errorKind: code === 'ENOENT' ? 'cliTooOld' : 'failed',
            errorMessage:
                code === 'ENOENT'
                    ? 'Antigravity CLI (`agy`) was not found on this machine.'
                    : `Failed to execute \`agy usage --json\`: ${result.spawnError.message}`,
        };
    }

    const combinedText = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    const parsed = extractJsonObject(result.stdout);

    if (!parsed) {
        const errorKind = classifyAgyCliError(combinedText);
        return {
            provider: 'antigravity',
            windows: [],
            source: 'cli',
            capability: 'live-pull',
            updatedAt: now,
            errorKind,
            errorMessage: combinedText || `\`agy usage --json\` exited with code ${result.exitCode ?? 'unknown'}.`,
        };
    }

    // Billing safety guardrail: `agy usage --json` MUST execute locally with zero model turns.
    if (parsed.num_turns !== 0) {
        return {
            provider: 'antigravity',
            windows: [],
            source: 'cli',
            capability: 'live-pull',
            updatedAt: now,
            errorKind: 'failed',
            errorMessage: `Safety guardrail triggered: \`agy usage --json\` reported num_turns=${String(parsed.num_turns)} (expected 0).`,
        };
    }

    const status = typeof parsed.status === 'string' ? parsed.status.toUpperCase() : '';
    if ((result.exitCode !== null && result.exitCode !== 0) || (status && status !== 'SUCCESS')) {
        const detail =
            (typeof parsed.error === 'string' && parsed.error) ||
            (typeof parsed.response === 'string' && parsed.response) ||
            combinedText ||
            `Antigravity usage command failed with status ${status || 'unknown'}.`;
        return {
            provider: 'antigravity',
            windows: [],
            source: 'cli',
            capability: 'live-pull',
            updatedAt: now,
            errorKind: classifyAgyCliError(detail),
            errorMessage: detail,
        };
    }

    const groups = parsed.command?.data?.groups;
    if (!Array.isArray(groups)) {
        return {
            provider: 'antigravity',
            windows: [],
            source: 'cli',
            capability: 'live-pull',
            updatedAt: now,
            errorKind: 'cliTooOld',
            errorMessage: 'Antigravity CLI did not return structured `command.data.groups` quota data.',
        };
    }

    const windows: AccountQuotaWindow[] = [];
    for (const rawGroup of groups as AgyUsageGroupRaw[]) {
        if (!rawGroup || typeof rawGroup !== 'object') continue;
        const groupName = typeof rawGroup.name === 'string' && rawGroup.name.trim() ? rawGroup.name.trim() : undefined;
        const buckets = Array.isArray(rawGroup.buckets) ? (rawGroup.buckets as AgyUsageBucketRaw[]) : [];
        for (const bucket of buckets) {
            if (!bucket || typeof bucket !== 'object') continue;
            if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) continue;
            const remainingPercent = clampPercent(bucket.remaining_fraction * 100);
            const usedPercent = clampPercent(100 - remainingPercent);
            windows.push({
                id: typeof bucket.id === 'string' ? bucket.id : undefined,
                label: normalizeWindowLabel(bucket),
                group: groupName,
                usedPercent,
                remainingPercent,
                resetsAt: parseIsoTimestampMs(bucket.reset_time),
                windowDurationMins: windowDurationFromAgyWindow(bucket.window),
                description: typeof bucket.description === 'string' ? bucket.description : undefined,
            });
        }
    }

    return {
        provider: 'antigravity',
        windows,
        source: 'cli',
        capability: 'live-pull',
        updatedAt: now,
    };
}

export async function defaultExecAgyUsage(
    command: string,
    args: string[],
    opts: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<AgyUsageExecResult> {
    return new Promise<AgyUsageExecResult>((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;

        const child = spawn(command, args, {
            env: opts.env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const finish = (result: AgyUsageExecResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            resolve(result);
        };

        const killChild = () => {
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

        const onAbort = () => {
            killChild();
            finish({
                stdout,
                stderr: stderr || 'Aborted',
                exitCode: null,
                timedOut: false,
            });
        };

        opts.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
            timedOut = true;
            killChild();
            finish({ stdout, stderr, exitCode: null, timedOut: true });
        }, opts.timeoutMs);

        child.stdout?.on('data', (chunk: Buffer | string) => {
            stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
            stderr += chunk.toString();
        });
        child.on('error', (error: Error) => {
            finish({ stdout, stderr, exitCode: null, spawnError: error });
        });
        child.on('close', (code) => {
            finish({ stdout, stderr, exitCode: code, timedOut });
        });
    });
}

export interface FetchAntigravityUsageOptions {
    command?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    execFn?: AgyUsageExecFn;
}

export async function fetchAntigravityAccountUsage(
    options: FetchAntigravityUsageOptions = {},
): Promise<AccountQuotaSnapshot> {
    const env: NodeJS.ProcessEnv = {
        ...(options.env ?? process.env),
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    };
    const command = options.command ?? resolveAntigravityCommand(env);
    const timeoutMs = options.timeoutMs ?? DEFAULT_AGY_USAGE_TIMEOUT_MS;
    const now = options.now ?? (() => Date.now());
    const execFn = options.execFn ?? defaultExecAgyUsage;

    const result = await execFn(command, ['usage', '--json'], {
        env,
        timeoutMs,
        signal: options.signal,
    });

    return parseAntigravityUsageOutput(result, now());
}
