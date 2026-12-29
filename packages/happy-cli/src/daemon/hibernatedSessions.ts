import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import type { Metadata } from '@/api/types';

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
const PERSISTENT_RESUME_SNAPSHOT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

const SAFE_SESSION_ENV_PREFIXES = [
    'HAPPY_WORKTREE_',
    'HAPPY_WORKSPACE_',
    'HAPPY_SUBSESSION_',
    'HAPPY_APPEND_SYSTEM_PROMPT',
    'HAPPY_EXTRA_MCP_SERVERS',
    'HAPPY_INITIAL_PERMISSION_MODE',
    'HAPPY_INITIAL_MODEL_MODE',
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

function createSnapshotStore(subdirName: string, label: string, defaultMaxAgeMs: number) {
    const dirPath = () => join(configuration.happyHomeDir, subdirName);
    const filePath = (sessionId: string): string => {
        if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
            throw new Error(`Invalid sessionId for ${label}: ${sessionId}`);
        }
        return join(dirPath(), `${sessionId}.json`);
    };

    const write = (snapshot: HibernatedSessionSnapshot): void => {
        const validated = HibernatedSessionSnapshotSchema.parse(snapshot);
        mkdirSync(dirPath(), { recursive: true, mode: 0o700 });
        const target = filePath(validated.sessionId);
        const tmp = `${target}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(validated), { mode: 0o600 });
        renameSync(tmp, target);
    };

    const read = (sessionId: string): HibernatedSessionSnapshot | null => {
        try {
            const raw = readFileSync(filePath(sessionId), 'utf8');
            return HibernatedSessionSnapshotSchema.parse(JSON.parse(raw));
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                return null;
            }
            logger.debug(`[hibernatedSessions] Failed to read ${label} for ${sessionId}:`, error);
            return null;
        }
    };

    const remove = (sessionId: string): void => {
        try {
            rmSync(filePath(sessionId), { force: true });
        } catch (error) {
            logger.debug(`[hibernatedSessions] Failed to delete ${label} for ${sessionId}:`, error);
        }
    };

    const prune = (maxAgeMs: number = defaultMaxAgeMs): number => {
        let removed = 0;
        const cutoff = Date.now() - maxAgeMs;
        try {
            for (const name of readdirSync(dirPath())) {
                if (!name.endsWith('.json')) continue;
                const sessionId = name.slice(0, -5);
                const snapshot = read(sessionId);
                if (!snapshot || snapshot.hibernatedAt < cutoff) {
                    remove(sessionId);
                    removed += 1;
                }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                logger.debug(`[hibernatedSessions] Failed to prune stale ${label}s:`, error);
            }
        }
        return removed;
    };

    return { write, read, remove, prune };
}

const hibernatedStore = createSnapshotStore('hibernated-sessions', 'hibernation snapshot', SNAPSHOT_MAX_AGE_MS);
const persistentResumeStore = createSnapshotStore(
    'session-resume-snapshots',
    'persistent resume snapshot',
    PERSISTENT_RESUME_SNAPSHOT_MAX_AGE_MS,
);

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

/**
 * Builds the process environment variables required to wake or revive a session in place
 * from a snapshot (shared by hibernation wake and scheduled-task in-place revival).
 */
export function buildWakeEnvironmentVariables(
    snapshot: HibernatedSessionSnapshot,
    overrides?: {
        codexHome?: string;
        permissionMode?: string;
        modelMode?: string;
        reasoningEffort?: string;
        extra?: Record<string, string>;
    },
): Record<string, string> {
    const permissionMode = overrides?.permissionMode || snapshot.permissionMode;
    const modelMode = overrides?.modelMode || snapshot.modelMode;
    const reasoningEffort = overrides?.reasoningEffort || snapshot.reasoningEffort;
    return {
        ...(snapshot.extraEnv ?? {}),
        ...(overrides?.codexHome ? { CODEX_HOME: overrides.codexHome } : {}),
        ...(permissionMode ? { HAPPY_INITIAL_PERMISSION_MODE: permissionMode } : {}),
        ...(modelMode ? { [WAKE_MODEL_MODE_ENV]: modelMode } : {}),
        ...(reasoningEffort ? { [WAKE_EFFORT_ENV]: reasoningEffort } : {}),
        [WAKE_SESSION_TAG_ENV]: snapshot.sessionTag,
        [WAKE_IN_PLACE_ENV]: '1',
        ...(snapshot.encryptionKeyBase64 ? { [WAKE_ENCRYPTION_KEY_ENV]: snapshot.encryptionKeyBase64 } : {}),
        ...(overrides?.extra ?? {}),
    };
}

export function writeHibernatedSessionSnapshot(snapshot: HibernatedSessionSnapshot): void {
    hibernatedStore.write(snapshot);
}

export function readHibernatedSessionSnapshot(sessionId: string): HibernatedSessionSnapshot | null {
    return hibernatedStore.read(sessionId);
}

export function deleteHibernatedSessionSnapshot(sessionId: string): void {
    hibernatedStore.remove(sessionId);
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
    return hibernatedStore.prune(maxAgeMs);
}

export function writePersistentResumeSnapshot(snapshot: HibernatedSessionSnapshot): void {
    persistentResumeStore.write(snapshot);
}

export function readPersistentResumeSnapshot(sessionId: string): HibernatedSessionSnapshot | null {
    return persistentResumeStore.read(sessionId);
}

export function deletePersistentResumeSnapshot(sessionId: string): void {
    persistentResumeStore.remove(sessionId);
}

export function pruneStalePersistentResumeSnapshots(maxAgeMs: number = PERSISTENT_RESUME_SNAPSHOT_MAX_AGE_MS): number {
    return persistentResumeStore.prune(maxAgeMs);
}

function resolveAgentFromMetadata(metadata: Metadata): HibernatedAgent {
    const flavor = metadata.flavor;
    if (
        flavor === 'claude'
        || flavor === 'codex'
        || flavor === 'gemini'
        || flavor === 'antigravity'
        || flavor === 'deepseek'
        || flavor === 'qoder'
    ) {
        return flavor;
    }
    return 'claude';
}

function resolveNativeSessionIdFromMetadata(agent: HibernatedAgent, metadata: Metadata): string | undefined {
    switch (agent) {
        case 'codex':
            return metadata.codexSessionId?.trim() || undefined;
        case 'antigravity':
            return metadata.antigravitySessionId?.trim() || undefined;
        case 'deepseek':
            return metadata.deepseekSessionId?.trim() || undefined;
        case 'qoder':
            return metadata.qoderSessionId?.trim() || undefined;
        case 'claude':
            return metadata.claudeSessionId?.trim() || undefined;
        case 'gemini':
            return undefined;
    }
}

/**
 * Persists a durable local resume snapshot for any agent session so daemon-driven
 * in-place revivals (e.g. reuse-mode scheduled tasks after offline/archive) can revive
 * the exact same sessionId with its original E2E key, tag, cwd, and native thread ID.
 */
export function recordPersistentResumeSnapshot(opts: {
    sessionId: string;
    sessionTag?: string;
    encryptionKeyBase64?: string;
    metadata: Metadata;
    nativeSessionId?: string;
    permissionMode?: string;
    modelMode?: string;
    reasoningEffort?: string;
    appendSystemPrompt?: string;
    env?: NodeJS.ProcessEnv;
}): void {
    try {
        const previous = readPersistentResumeSnapshot(opts.sessionId);
        const sessionTag = opts.sessionTag?.trim() || previous?.sessionTag;
        const cwd = opts.metadata.path?.trim() || previous?.cwd;
        if (!sessionTag || !cwd) {
            return;
        }
        const agent = resolveAgentFromMetadata(opts.metadata);
        const nativeSessionId =
            opts.nativeSessionId?.trim()
            || resolveNativeSessionIdFromMetadata(agent, opts.metadata)
            || previous?.nativeSessionId;
        const encryptionKeyBase64 = opts.encryptionKeyBase64?.trim() || previous?.encryptionKeyBase64;
        const qoderBuild = opts.metadata.qoderBuild ?? previous?.qoderBuild;
        const permissionMode = opts.permissionMode?.trim() || opts.metadata.permissionMode?.trim() || previous?.permissionMode;
        const modelMode = opts.modelMode?.trim() || opts.metadata.modelMode?.trim() || opts.metadata.model?.trim() || previous?.modelMode;
        const reasoningEffort = opts.reasoningEffort?.trim() || opts.metadata.reasoningEffort?.trim() || previous?.reasoningEffort;
        const envPrompt = (opts.env ?? process.env).HAPPY_APPEND_SYSTEM_PROMPT?.trim();
        const appendSystemPrompt = opts.appendSystemPrompt?.trim() || envPrompt || previous?.appendSystemPrompt;
        const capturedExtraEnv = captureHibernationExtraEnv(opts.env);
        const mergedExtraEnv = previous?.extraEnv || capturedExtraEnv
            ? { ...(previous?.extraEnv ?? {}), ...(capturedExtraEnv ?? {}) }
            : undefined;

        const nextCore: Omit<HibernatedSessionSnapshot, 'hibernatedAt'> = {
            version: 1,
            sessionId: opts.sessionId,
            sessionTag,
            ...(encryptionKeyBase64 ? { encryptionKeyBase64 } : {}),
            agent,
            ...(qoderBuild ? { qoderBuild } : {}),
            cwd,
            ...(nativeSessionId ? { nativeSessionId } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(modelMode ? { modelMode } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
            ...(mergedExtraEnv && Object.keys(mergedExtraEnv).length > 0 ? { extraEnv: mergedExtraEnv } : {}),
        };

        if (previous) {
            const { hibernatedAt: _prevAt, ...prevCore } = previous;
            if (JSON.stringify(prevCore) === JSON.stringify(nextCore)) {
                return;
            }
        }

        writePersistentResumeSnapshot({
            ...nextCore,
            hibernatedAt: Date.now(),
        });
    } catch (error) {
        logger.debug(`[hibernatedSessions] Failed to persist resume snapshot for ${opts.sessionId}:`, error);
    }
}
