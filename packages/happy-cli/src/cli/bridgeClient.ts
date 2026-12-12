/**
 * Local Session CLI Bridge Client & Sandbox Access-Denied Classifier
 *
 * Connects CLI invocations (`happy status`, `happy session ...`, `happy orch ...`,
 * `happy schedule ...`) to the live session process's loopback bridge, and turns
 * sandbox EPERM/EACCES failures into structured `runtime_access_denied` errors with
 * explicit escalation instructions (modeled after Orca's runtime access-denied flow).
 */

import { readFileSync } from 'node:fs';
import { configuration } from '@/configuration';
import {
    getSessionBridgeFilePath,
    HAPPY_CLI_COMMAND_ENV,
    HAPPY_SESSION_BRIDGE_TOKEN_ENV,
    HAPPY_SESSION_BRIDGE_URL_ENV,
    HAPPY_SESSION_ID_ENV,
    SESSION_BRIDGE_INVOKE_PATH,
    SESSION_BRIDGE_STATUS_PATH,
    type SessionBridgeDescriptor,
    type SessionBridgeStatusData,
} from './sessionBridge';

export class HappyCliError extends Error {
    readonly code: string;
    readonly exitCode: number;
    readonly nextSteps?: string[];
    readonly details?: unknown;

    constructor(
        code: string,
        message: string,
        opts?: { exitCode?: number; nextSteps?: string[]; details?: unknown },
    ) {
        super(message);
        this.name = 'HappyCliError';
        this.code = code;
        this.exitCode = opts?.exitCode ?? 1;
        this.nextSteps = opts?.nextSteps;
        this.details = opts?.details;
    }

    toJson(): {
        ok: false;
        error: {
            code: string;
            message: string;
            nextSteps?: string[];
            details?: unknown;
        };
    } {
        return {
            ok: false,
            error: {
                code: this.code,
                message: this.message,
                ...(this.nextSteps?.length ? { nextSteps: this.nextSteps } : {}),
                ...(this.details !== undefined ? { details: this.details } : {}),
            },
        };
    }
}

export interface ResolvedSessionBridgeTarget {
    url: string;
    token: string;
    sessionId: string | null;
    source: 'env' | 'file';
}

function extractErrnoCode(error: unknown): string | undefined {
    const seen = new Set<unknown>();
    let current: unknown = error;
    while (current && typeof current === 'object' && !seen.has(current)) {
        seen.add(current);
        if ('code' in current && typeof (current as { code?: unknown }).code === 'string') {
            return (current as { code: string }).code;
        }
        current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
    }
    return undefined;
}

function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        const code = extractErrnoCode(error);
        // EPERM means the PID exists under a different privilege / restricted namespace; only ESRCH proves absence.
        return code === 'EPERM';
    }
}

/**
 * Classifies OS permission denials (`EPERM` / `EACCES`) when reading session bridge metadata
 * or connecting to the local session bridge into a structured `runtime_access_denied` error.
 */
export function classifySandboxAccessError(
    error: unknown,
    opts?: { metadataPath?: string; env?: NodeJS.ProcessEnv },
): HappyCliError | null {
    const systemCode = extractErrnoCode(error);
    if (systemCode !== 'EPERM' && systemCode !== 'EACCES') {
        return null;
    }
    const env = opts?.env ?? process.env;
    const codexSandbox = Boolean(env.CODEX_SANDBOX);
    const dshSandbox = Boolean(env.DSH_PERMISSION_MODE || env.DSH_HOME || env.DSH_SANDBOX);
    const [blocked, target] = opts?.metadataPath
        ? [`reading Happy session metadata at ${opts.metadataPath}`, 'read']
        : ['connecting to the local Happy session bridge', 'connection'];

    const message = codexSandbox
        ? `The Codex sandbox blocked this command from ${blocked} (${systemCode}). Happy is running normally.`
        : dshSandbox
            ? `The DeepSeek sandbox blocked this command from ${blocked} (${systemCode}). Happy is running normally.`
            : `Permission denied ${blocked} (${systemCode}). Happy may be running normally; this command's sandbox or OS permissions block the ${target}.`;

    const retryStep = codexSandbox
        ? "Re-run this command through Codex's escalation / unsandboxed permission flow (safe read-only Happy commands are auto-approved by the host)."
        : dshSandbox
            ? 'Re-run this command with sandbox_permissions="danger-full-access" (safe read-only Happy commands are auto-approved by the host).'
            : 'Re-run this command with escalated / unsandboxed permissions, or from a terminal outside the sandbox.';

    return new HappyCliError('runtime_access_denied', message, {
        exitCode: 1,
        details: { systemCode },
        nextSteps: [
            retryStep,
            'Do not restart `happy daemon` or start a new session; restarting cannot grant a sandboxed shell access.',
        ],
    });
}

export function resolveSessionBridgeTarget(
    env: NodeJS.ProcessEnv = process.env,
    opts?: { happyHomeDir?: string },
): ResolvedSessionBridgeTarget | null {
    const envUrl = env[HAPPY_SESSION_BRIDGE_URL_ENV]?.trim();
    const envToken = env[HAPPY_SESSION_BRIDGE_TOKEN_ENV]?.trim();
    const envSessionId = env[HAPPY_SESSION_ID_ENV]?.trim() || null;

    if (envUrl && envToken) {
        return {
            url: envUrl.replace(/\/$/, ''),
            token: envToken,
            sessionId: envSessionId,
            source: 'env',
        };
    }

    if (!envSessionId) {
        return null;
    }

    const filePath = getSessionBridgeFilePath(envSessionId, opts?.happyHomeDir ?? configuration.happyHomeDir);
    if (!filePath) {
        return null;
    }

    let raw: string;
    try {
        raw = readFileSync(filePath, 'utf8');
    } catch (error) {
        const sandboxError = classifySandboxAccessError(error, { metadataPath: filePath, env });
        if (sandboxError) {
            throw sandboxError;
        }
        return null;
    }

    let parsed: Partial<SessionBridgeDescriptor>;
    try {
        parsed = JSON.parse(raw) as Partial<SessionBridgeDescriptor>;
    } catch {
        throw new HappyCliError(
            'session_bridge_corrupt',
            `Session bridge metadata at ${filePath} is unreadable or corrupted.`,
        );
    }

    if (typeof parsed.url !== 'string' || typeof parsed.token !== 'string' || !parsed.url || !parsed.token) {
        return null;
    }
    if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
        return null;
    }

    return {
        url: parsed.url.replace(/\/$/, ''),
        token: parsed.token,
        sessionId: parsed.sessionId ?? envSessionId,
        source: 'file',
    };
}

async function fetchBridgeJson<T>(
    target: ResolvedSessionBridgeTarget,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<T> {
    const timeoutMs = opts?.timeoutMs ?? 15_000;
    let response: Response;
    try {
        response = await fetch(`${target.url}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${target.token}`,
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        const sandboxError = classifySandboxAccessError(error, { env: opts?.env });
        if (sandboxError) {
            throw sandboxError;
        }
        const code = extractErrnoCode(error);
        const detail = error instanceof Error ? error.message : String(error);
        throw new HappyCliError(
            'runtime_unavailable',
            `Could not reach the local Happy session bridge (${code ?? detail}).`,
            {
                details: { systemCode: code ?? null },
                nextSteps: [
                    'Wait a moment and retry if the session is restarting.',
                    `Check \`${(opts?.env ?? process.env)[HAPPY_CLI_COMMAND_ENV] || 'happy'} status\` to verify session connectivity.`,
                ],
            },
        );
    }

    let payload: any;
    try {
        payload = await response.json();
    } catch {
        throw new HappyCliError(
            'bridge_invalid_response',
            `Happy session bridge returned non-JSON response (HTTP ${response.status}).`,
        );
    }

    if (!response.ok || payload?.ok === false) {
        const err = payload?.error ?? {};
        throw new HappyCliError(
            typeof err.code === 'string' ? err.code : `http_${response.status}`,
            typeof err.message === 'string' ? err.message : `Session bridge request failed (HTTP ${response.status})`,
            { details: err.details },
        );
    }

    return payload.data as T;
}

export async function fetchSessionBridgeStatus(
    opts?: { env?: NodeJS.ProcessEnv; happyHomeDir?: string; timeoutMs?: number },
): Promise<SessionBridgeStatusData | null> {
    const target = resolveSessionBridgeTarget(opts?.env, { happyHomeDir: opts?.happyHomeDir });
    if (!target) {
        return null;
    }
    return fetchBridgeJson<SessionBridgeStatusData>(target, 'GET', SESSION_BRIDGE_STATUS_PATH, undefined, opts);
}

export async function invokeSessionBridgeAction<T = unknown>(
    action: string,
    args: Record<string, unknown> = {},
    opts?: { env?: NodeJS.ProcessEnv; happyHomeDir?: string; timeoutMs?: number },
): Promise<T> {
    const target = resolveSessionBridgeTarget(opts?.env, { happyHomeDir: opts?.happyHomeDir });
    if (!target) {
        throw new HappyCliError(
            'session_context_required',
            `Action "${action}" requires an active Happy session bridge, which is not available in this shell.`,
            {
                nextSteps: [
                    'Run this command from inside an active Happy agent session.',
                ],
            },
        );
    }
    return fetchBridgeJson<T>(
        target,
        'POST',
        SESSION_BRIDGE_INVOKE_PATH,
        { action, args },
        opts,
    );
}
