import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

export const WAKE_SESSION_TAG_ENV = 'HAPPY_WAKE_SESSION_TAG';
export const WAKE_IN_PLACE_ENV = 'HAPPY_WAKE_IN_PLACE';
export const WAKE_ENCRYPTION_KEY_ENV = 'HAPPY_WAKE_ENCRYPTION_KEY';
export const WAKE_MODEL_MODE_ENV = 'HAPPY_WAKE_MODEL_MODE';
export const WAKE_EFFORT_ENV = 'HAPPY_WAKE_EFFORT';

export const HibernatedAgentSchema = z.enum([
    'claude',
    'codex',
    'gemini',
    'antigravity',
    'deepseek',
    'qoder',
]);
export type HibernatedAgent = z.infer<typeof HibernatedAgentSchema>;

export const HibernatedSessionSnapshotSchema = z.object({
    version: z.literal(1),
    sessionId: z.string().min(1),
    sessionTag: z.string().min(1),
    encryptionKeyBase64: z.string().min(1).optional(),
    agent: HibernatedAgentSchema,
    qoderBuild: z.enum(['cn', 'intl']).optional(),
    cwd: z.string().min(1),
    nativeSessionId: z.string().min(1).optional(),
    permissionMode: z.string().min(1).optional(),
    modelMode: z.string().min(1).optional(),
    reasoningEffort: z.string().min(1).optional(),
    appendSystemPrompt: z.string().min(1).optional(),
    extraEnv: z.record(z.string(), z.string()).optional(),
    hibernatedAt: z.number().int().nonnegative(),
});

export type HibernatedSessionSnapshot = z.infer<typeof HibernatedSessionSnapshotSchema>;

const SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const SAFE_SESSION_ENV_PREFIXES = [
    'HAPPY_WORKTREE_',
    'HAPPY_WORKSPACE_',
    'HAPPY_SUBSESSION_',
    'HAPPY_APPEND_SYSTEM_PROMPT',
    'HAPPY_EXTRA_MCP_SERVERS',
    'HAPPY_INITIAL_PERMISSION_MODE',
    'HAPPY_INITIAL_NOTIFICATIONS_MUTED',
    'HAPPY_QODER_BUILD',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_',
    'OPENAI_',
    'DEEPSEEK_',
    'GEMINI_',
    'GOOGLE_',
] as const;

const EXCLUDED_SESSION_ENV_KEYS = new Set([
    WAKE_SESSION_TAG_ENV,
    WAKE_IN_PLACE_ENV,
    WAKE_ENCRYPTION_KEY_ENV,
    WAKE_MODEL_MODE_ENV,
    WAKE_EFFORT_ENV,
    'HAPPY_SESSION_TITLE',
    'HAPPY_CLAUDE_BACKFILL',
    'HAPPY_CLAUDE_BACKFILL_MAX_USER_MESSAGES',
    'HAPPY_CODEX_BACKFILL',
    'HAPPY_GEMINI_BACKFILL',
    'HAPPY_SESSION_BRIDGE_URL',
    'HAPPY_SESSION_BRIDGE_TOKEN',
    'HAPPY_SESSION_ID',
]);

function snapshotDirectory(): string {
    return join(configuration.happyHomeDir, 'hibernated-sessions');
}

function snapshotFilePath(sessionId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
        throw new Error(`Invalid sessionId for hibernation snapshot: ${sessionId}`);
    }
    return join(snapshotDirectory(), `${sessionId}.json`);
}

export function isWakeInPlace(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[WAKE_IN_PLACE_ENV] === '1';
}

export function resolveSessionTag(env: NodeJS.ProcessEnv = process.env): string {
    const wakeTag = env[WAKE_SESSION_TAG_ENV]?.trim();
    return wakeTag || randomUUID();
}

export function takeWakeModelMode(env: NodeJS.ProcessEnv = process.env): string | null {
    const value = env[WAKE_MODEL_MODE_ENV]?.trim();
    delete env[WAKE_MODEL_MODE_ENV];
    return value && value !== 'default' ? value : null;
}

export function takeWakeEffort(env: NodeJS.ProcessEnv = process.env): string | null {
    const value = env[WAKE_EFFORT_ENV]?.trim();
    delete env[WAKE_EFFORT_ENV];
    return value || null;
}

export function captureHibernationExtraEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
    const captured: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (typeof value !== 'string' || value.length === 0) continue;
        if (EXCLUDED_SESSION_ENV_KEYS.has(key)) continue;
        if (SAFE_SESSION_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
            captured[key] = value;
        }
    }
    return Object.keys(captured).length > 0 ? captured : undefined;
}

export function writeHibernatedSessionSnapshot(snapshot: HibernatedSessionSnapshot): void {
    const validated = HibernatedSessionSnapshotSchema.parse(snapshot);
    const dir = snapshotDirectory();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = snapshotFilePath(validated.sessionId);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(validated), { mode: 0o600 });
    renameSync(tmp, target);
}

export function readHibernatedSessionSnapshot(sessionId: string): HibernatedSessionSnapshot | null {
    try {
        const raw = readFileSync(snapshotFilePath(sessionId), 'utf8');
        return HibernatedSessionSnapshotSchema.parse(JSON.parse(raw));
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return null;
        }
        logger.debug(`[hibernatedSessions] Failed to read snapshot for ${sessionId}:`, error);
        return null;
    }
}

export function deleteHibernatedSessionSnapshot(sessionId: string): void {
    try {
        rmSync(snapshotFilePath(sessionId), { force: true });
    } catch (error) {
        logger.debug(`[hibernatedSessions] Failed to delete snapshot for ${sessionId}:`, error);
    }
}

/**
 * Returns true when an exiting daemon child process handed off its session via hibernation
 * or in-place restart, so daemon exit cleanup scripts (e.g. worktree cleanup) must be skipped.
 */
export function isHibernatedOrReplacedChildExit(
    exitedPid: number,
    happySessionId: string | undefined,
    trackedSessions: Iterable<{ pid: number; happySessionId?: string }>,
    hasSnapshot: (sessionId: string) => boolean = (id) => readHibernatedSessionSnapshot(id) !== null,
): boolean {
    if (!happySessionId) {
        return false;
    }
    if (hasSnapshot(happySessionId)) {
        return true;
    }
    for (const tracked of trackedSessions) {
        if (tracked.pid !== exitedPid && tracked.happySessionId === happySessionId) {
            return true;
        }
    }
    return false;
}

export function pruneStaleHibernatedSnapshots(maxAgeMs: number = SNAPSHOT_MAX_AGE_MS): number {
    let removed = 0;
    const cutoff = Date.now() - maxAgeMs;
    try {
        const dir = snapshotDirectory();
        for (const name of readdirSync(dir)) {
            if (!name.endsWith('.json')) continue;
            const sessionId = name.slice(0, -5);
            const snapshot = readHibernatedSessionSnapshot(sessionId);
            if (!snapshot || snapshot.hibernatedAt < cutoff) {
                deleteHibernatedSessionSnapshot(sessionId);
                removed += 1;
            }
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            logger.debug('[hibernatedSessions] Failed to prune stale snapshots:', error);
        }
    }
    return removed;
}
