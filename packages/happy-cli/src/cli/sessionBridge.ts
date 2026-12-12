/**
 * Local Session CLI Bridge
 *
 * Exposes a loopback-only, per-session Bearer-authenticated JSON bridge on the
 * running session's local HTTP server (`startHappyServer`), and publishes
 * session bridge coordinates via both environment variables and a mode-0600
 * session file under `<happyHomeDir>/run/sessions/<sessionId>.json`.
 *
 * This lets `happy <subcommand>` invoked by any agent (Claude, Codex, Gemini,
 * Antigravity, DeepSeek, Qoder) delegate platform actions directly to the live
 * session process without re-authenticating or re-implementing session crypto.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import type { ApiSessionClient } from '@/api/apiSession';
import packageJson from '../../package.json';

export const HAPPY_SESSION_ID_ENV = 'HAPPY_SESSION_ID';
export const HAPPY_SESSION_BRIDGE_URL_ENV = 'HAPPY_SESSION_BRIDGE_URL';
export const HAPPY_SESSION_BRIDGE_TOKEN_ENV = 'HAPPY_SESSION_BRIDGE_TOKEN';
export const HAPPY_CLI_COMMAND_ENV = 'HAPPY_CLI_COMMAND';

export const SESSION_BRIDGE_PREFIX = '/cli/v1';
export const SESSION_BRIDGE_STATUS_PATH = `${SESSION_BRIDGE_PREFIX}/status`;
export const SESSION_BRIDGE_INVOKE_PATH = `${SESSION_BRIDGE_PREFIX}/invoke`;

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface SessionBridgeDescriptor {
    sessionId: string;
    url: string;
    token: string;
    pid: number;
    cwd: string;
    startedAt: number;
}

export interface SessionBridgeStatusData {
    sessionId: string;
    machineId: string | null;
    cwd: string | null;
    flavor: string | null;
    peerPrivate: boolean;
    peerAutoCallDepth: number;
    pid: number;
    cliVersion: string;
    actions: string[];
}

export interface SessionBridgeActionErrorShape {
    code: string;
    message: string;
    details?: unknown;
}

export class SessionBridgeActionError extends Error {
    readonly code: string;
    readonly statusCode: number;
    readonly details?: unknown;

    constructor(code: string, message: string, opts?: { statusCode?: number; details?: unknown }) {
        super(message);
        this.name = 'SessionBridgeActionError';
        this.code = code;
        this.statusCode = opts?.statusCode ?? 400;
        this.details = opts?.details;
    }
}

export type SessionBridgeActionHandler = (
    args: Record<string, unknown>,
    ctx: { client: ApiSessionClient; signal: AbortSignal },
) => Promise<unknown>;

export interface SessionBridgeServerContext {
    client: ApiSessionClient;
    token: string;
    actions: ReadonlyMap<string, SessionBridgeActionHandler>;
}

export function generateSessionBridgeToken(): string {
    return randomBytes(32).toString('hex');
}

export function getSessionBridgeDir(happyHomeDir: string = configuration.happyHomeDir): string {
    return join(happyHomeDir, 'run', 'sessions');
}

export function getSessionBridgeFilePath(
    sessionId: string,
    happyHomeDir: string = configuration.happyHomeDir,
): string | null {
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
        return null;
    }
    return join(getSessionBridgeDir(happyHomeDir), `${sessionId}.json`);
}

export function writeSessionBridgeFile(
    descriptor: SessionBridgeDescriptor,
    happyHomeDir: string = configuration.happyHomeDir,
): string | null {
    const filePath = getSessionBridgeFilePath(descriptor.sessionId, happyHomeDir);
    if (!filePath) {
        logger.debug(`[sessionBridge] Refusing to write descriptor for invalid sessionId: ${descriptor.sessionId}`);
        return null;
    }
    try {
        const dir = getSessionBridgeDir(happyHomeDir);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(filePath, JSON.stringify(descriptor, null, 2), { encoding: 'utf8', mode: 0o600 });
        try {
            chmodSync(filePath, 0o600);
        } catch {
            // Best-effort on platforms/filesystems that ignore POSIX chmod
        }
        return filePath;
    } catch (error) {
        logger.debug('[sessionBridge] Failed to write descriptor file:', error);
        return null;
    }
}

export function removeSessionBridgeFile(
    sessionId: string,
    expectedToken?: string,
    happyHomeDir: string = configuration.happyHomeDir,
): void {
    const filePath = getSessionBridgeFilePath(sessionId, happyHomeDir);
    if (!filePath) return;
    try {
        if (expectedToken) {
            const raw = readFileSync(filePath, 'utf8');
            const parsed = JSON.parse(raw) as Partial<SessionBridgeDescriptor>;
            if (parsed.token && parsed.token !== expectedToken) {
                return;
            }
        }
        rmSync(filePath, { force: true });
    } catch {
        // Ignore missing/already removed files
    }
}

export function buildSessionBridgeEnv(descriptor: {
    sessionId: string;
    url: string;
    token: string;
    cliCommand?: string;
}): Record<string, string> {
    return {
        [HAPPY_SESSION_ID_ENV]: descriptor.sessionId,
        [HAPPY_SESSION_BRIDGE_URL_ENV]: descriptor.url,
        [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: descriptor.token,
        [HAPPY_CLI_COMMAND_ENV]: descriptor.cliCommand ?? process.env[HAPPY_CLI_COMMAND_ENV] ?? 'happy',
    };
}

/**
 * Publishes bridge coordinates to `process.env` so every spawned agent backend
 * (Claude, Codex, Gemini, Antigravity, DeepSeek, Qoder) inherits them automatically.
 */
export function publishSessionBridgeEnv(descriptor: {
    sessionId: string;
    url: string;
    token: string;
}): Record<string, string> {
    const bridgeEnv = buildSessionBridgeEnv(descriptor);
    for (const [key, value] of Object.entries(bridgeEnv)) {
        process.env[key] = value;
    }
    return bridgeEnv;
}

export function clearSessionBridgeEnv(expectedToken: string): void {
    if (process.env[HAPPY_SESSION_BRIDGE_TOKEN_ENV] !== expectedToken) {
        return;
    }
    delete process.env[HAPPY_SESSION_BRIDGE_URL_ENV];
    delete process.env[HAPPY_SESSION_BRIDGE_TOKEN_ENV];
    delete process.env[HAPPY_SESSION_ID_ENV];
}

function isTokenAuthorized(authHeader: string | undefined, expectedToken: string): boolean {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return false;
    }
    const provided = authHeader.slice('Bearer '.length).trim();
    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(expectedToken, 'utf8');
    if (providedBuf.length !== expectedBuf.length) {
        return false;
    }
    return timingSafeEqual(providedBuf, expectedBuf);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

export function createDefaultSessionBridgeActions(): Map<string, SessionBridgeActionHandler> {
    const actions = new Map<string, SessionBridgeActionHandler>();
    actions.set('status', async (_args, { client }) => {
        return buildSessionBridgeStatus(client, [...actions.keys()]);
    });
    return actions;
}

export function buildSessionBridgeStatus(
    client: ApiSessionClient,
    actionNames: string[],
): SessionBridgeStatusData {
    const metadata = client.getMetadataSnapshot?.() ?? null;
    return {
        sessionId: client.sessionId,
        machineId: metadata?.machineId ?? null,
        cwd: metadata?.path ?? process.cwd(),
        flavor: metadata?.flavor ?? null,
        peerPrivate: client.isPeerPrivate?.() ?? false,
        peerAutoCallDepth: client.getPeerCallChain?.()?.depth ?? 0,
        pid: process.pid,
        cliVersion: packageJson.version,
        actions: [...actionNames].sort(),
    };
}

function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
    return new Promise((resolve, reject) => {
        let body = '';
        let size = 0;
        req.on('data', (chunk: Buffer | string) => {
            size += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
            if (size > maxBytes) {
                reject(new SessionBridgeActionError('payload_too_large', 'Request body exceeds 2 MiB limit', { statusCode: 413 }));
                req.destroy();
                return;
            }
            body += chunk.toString();
        });
        req.on('end', () => resolve(body));
        req.on('error', reject);
    });
}

/**
 * Handles `/cli/v1/*` requests on the session's loopback HTTP server.
 * Returns `true` if the path belongs to the CLI bridge and was handled.
 */
export async function handleSessionBridgeHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: SessionBridgeServerContext,
): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0];
    if (!pathname.startsWith(`${SESSION_BRIDGE_PREFIX}/`) && pathname !== SESSION_BRIDGE_PREFIX) {
        return false;
    }

    if (!isTokenAuthorized(req.headers.authorization, ctx.token)) {
        sendJson(res, 401, {
            ok: false,
            error: {
                code: 'unauthorized',
                message: 'Invalid or missing session bridge authorization token',
            },
        });
        return true;
    }

    if (req.method === 'GET' && pathname === SESSION_BRIDGE_STATUS_PATH) {
        sendJson(res, 200, {
            ok: true,
            data: buildSessionBridgeStatus(ctx.client, [...ctx.actions.keys()]),
        });
        return true;
    }

    if (req.method === 'POST' && pathname === SESSION_BRIDGE_INVOKE_PATH) {
        const abortController = new AbortController();
        const onClose = () => abortController.abort();
        res.on('close', onClose);
        try {
            const rawBody = await readJsonBody(req);
            let parsed: unknown;
            try {
                parsed = rawBody.trim() ? JSON.parse(rawBody) : {};
            } catch {
                throw new SessionBridgeActionError('invalid_json', 'Request body must be valid JSON', { statusCode: 400 });
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new SessionBridgeActionError('invalid_request', 'Request body must be a JSON object', { statusCode: 400 });
            }
            const { action, args } = parsed as { action?: unknown; args?: unknown };
            if (typeof action !== 'string' || !action.trim()) {
                throw new SessionBridgeActionError('invalid_action', 'Missing required string field "action"', { statusCode: 400 });
            }
            const handler = ctx.actions.get(action);
            if (!handler) {
                throw new SessionBridgeActionError(
                    'unknown_action',
                    `Unknown session bridge action "${action}"`,
                    { statusCode: 404, details: { availableActions: [...ctx.actions.keys()].sort() } },
                );
            }
            const normalizedArgs = args === undefined
                ? {}
                : (args && typeof args === 'object' && !Array.isArray(args))
                    ? (args as Record<string, unknown>)
                    : null;
            if (!normalizedArgs) {
                throw new SessionBridgeActionError('invalid_args', 'Field "args" must be a JSON object', { statusCode: 400 });
            }

            const data = await handler(normalizedArgs, {
                client: ctx.client,
                signal: abortController.signal,
            });
            sendJson(res, 200, { ok: true, data });
        } catch (error) {
            if (error instanceof SessionBridgeActionError) {
                sendJson(res, error.statusCode, {
                    ok: false,
                    error: {
                        code: error.code,
                        message: error.message,
                        ...(error.details !== undefined ? { details: error.details } : {}),
                    },
                });
            } else {
                logger.debug('[sessionBridge] Unhandled action error:', error);
                sendJson(res, 500, {
                    ok: false,
                    error: {
                        code: 'internal_error',
                        message: error instanceof Error ? error.message : String(error),
                    },
                });
            }
        } finally {
            res.off('close', onClose);
        }
        return true;
    }

    sendJson(res, 405, {
        ok: false,
        error: {
            code: 'method_not_allowed',
            message: `Unsupported method ${req.method} for ${pathname}`,
        },
    });
    return true;
}
