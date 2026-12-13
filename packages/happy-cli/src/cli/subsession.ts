/**
 * First-Class Subsession Helpers
 *
 * Manages subsession environment propagation, default per-agent permission mode selection,
 * end-to-end encrypted callback summaries, and structured `<subsession-callback>` formatting.
 */

import { decodeBase64, decryptWithDataKey, encodeBase64, encryptWithDataKey } from '@/api/encryption';
import {
    SUBSESSION_MAX_DEPTH,
    type PermissionMode,
    type SessionSubsessionMetadata,
    type SubsessionCallbackItem,
} from 'happy-wire';

export const SUBSESSION_ENV_KEYS = {
    parentSessionId: 'HAPPY_SUBSESSION_PARENT_ID',
    rootSessionId: 'HAPPY_SUBSESSION_ROOT_ID',
    depth: 'HAPPY_SUBSESSION_DEPTH',
    batchId: 'HAPPY_SUBSESSION_BATCH_ID',
    batchSize: 'HAPPY_SUBSESSION_BATCH_SIZE',
} as const;

export const SESSION_PEER_CONTROL_RPC = 'session-peer-control';

export interface SubsessionEnvConfig {
    parentSessionId: string;
    rootSessionId?: string;
    depth: number;
    batchId?: string;
    batchSize?: number;
}

export interface SubsessionCallbackSummaryPayload {
    v: 1;
    purpose: 'subsession-callback-summary';
    title?: string | null;
    summary?: string | null;
    error?: string | null;
    flavor?: string | null;
    machineId?: string | null;
    path?: string | null;
    modelMode?: string | null;
    permissionMode?: string | null;
    worktreeBranchName?: string | null;
    worktreeBasePath?: string | null;
    nativeSessionId?: string | null;
    qoderBuild?: 'intl' | 'cn' | null;
}

export function readSubsessionEnv(env: NodeJS.ProcessEnv = process.env): SubsessionEnvConfig | null {
    const parentSessionId = env[SUBSESSION_ENV_KEYS.parentSessionId]?.trim();
    if (!parentSessionId) {
        return null;
    }
    const rawDepth = env[SUBSESSION_ENV_KEYS.depth]?.trim();
    const parsedDepth = rawDepth ? Number.parseInt(rawDepth, 10) : 1;
    const depth = Number.isFinite(parsedDepth)
        ? Math.min(SUBSESSION_MAX_DEPTH, Math.max(1, parsedDepth))
        : 1;
    const rootSessionId = env[SUBSESSION_ENV_KEYS.rootSessionId]?.trim() || undefined;
    const batchId = env[SUBSESSION_ENV_KEYS.batchId]?.trim() || undefined;
    const rawBatchSize = env[SUBSESSION_ENV_KEYS.batchSize]?.trim();
    const parsedBatchSize = rawBatchSize ? Number.parseInt(rawBatchSize, 10) : undefined;
    const batchSize = parsedBatchSize && Number.isFinite(parsedBatchSize) && parsedBatchSize > 0
        ? Math.min(32, parsedBatchSize)
        : undefined;

    return {
        parentSessionId,
        ...(rootSessionId ? { rootSessionId } : {}),
        depth,
        ...(batchId ? { batchId } : {}),
        ...(batchSize ? { batchSize } : {}),
    };
}

export function buildSubsessionEnvVars(config: SubsessionEnvConfig): Record<string, string> {
    const env: Record<string, string> = {
        [SUBSESSION_ENV_KEYS.parentSessionId]: config.parentSessionId,
        [SUBSESSION_ENV_KEYS.depth]: String(Math.min(SUBSESSION_MAX_DEPTH, Math.max(1, config.depth))),
    };
    if (config.rootSessionId) {
        env[SUBSESSION_ENV_KEYS.rootSessionId] = config.rootSessionId;
    }
    if (config.batchId) {
        env[SUBSESSION_ENV_KEYS.batchId] = config.batchId;
    }
    if (config.batchSize && config.batchSize > 0) {
        env[SUBSESSION_ENV_KEYS.batchSize] = String(config.batchSize);
    }
    return env;
}

export function toInitialSubsessionMetadata(config: SubsessionEnvConfig): SessionSubsessionMetadata {
    return {
        parentSessionId: config.parentSessionId,
        ...(config.rootSessionId ? { rootSessionId: config.rootSessionId } : {}),
        depth: config.depth,
        ...(config.batchId ? { batchId: config.batchId } : {}),
        ...(config.batchSize ? { batchSize: config.batchSize } : {}),
        autoCallback: true,
        status: 'running',
    };
}

/**
 * Resolves the default autonomous permission mode for a newly spawned subsession
 * when the caller did not explicitly pass `--permission-mode`.
 */
export function resolveDefaultSubsessionPermissionMode(agent?: string | null): PermissionMode {
    switch ((agent ?? 'claude').toLowerCase()) {
        case 'codex':
            return 'full-auto';
        case 'gemini':
        case 'antigravity':
        case 'deepseek':
        case 'qoder':
        case 'qodercn':
            return 'yolo';
        case 'claude':
        default:
            return 'bypassPermissions';
    }
}

export function sealSubsessionSummary(
    payload: Omit<SubsessionCallbackSummaryPayload, 'v' | 'purpose'>,
    accountKey: Uint8Array,
): string {
    const full: SubsessionCallbackSummaryPayload = {
        v: 1,
        purpose: 'subsession-callback-summary',
        ...payload,
    };
    return encodeBase64(encryptWithDataKey(full, accountKey));
}

export function openSubsessionSummary(
    sealed: string | null | undefined,
    accountKey: Uint8Array,
): SubsessionCallbackSummaryPayload | null {
    if (!sealed || typeof sealed !== 'string') return null;
    try {
        const opened = decryptWithDataKey(decodeBase64(sealed), accountKey);
        if (
            opened
            && typeof opened === 'object'
            && (opened as any).v === 1
            && (opened as any).purpose === 'subsession-callback-summary'
        ) {
            return opened as SubsessionCallbackSummaryPayload;
        }
        return null;
    } catch {
        return null;
    }
}

const MAX_CALLBACK_PREVIEW_CHARS = 1_500;

export function formatSubsessionCallbackPrompt(
    item: SubsessionCallbackItem,
    opened: SubsessionCallbackSummaryPayload | null,
): string {
    const title = opened?.title?.trim() || item.subsessionId;
    const lines: string[] = [
        `<subsession-callback subsession_id="${item.subsessionId}" status="${item.status}">`,
        `Subsession "${title}" (${item.subsessionId}) reached status: ${item.status}.`,
    ];

    if (item.batchProgress && item.batchProgress.total > 1) {
        const bp = item.batchProgress;
        const settled = bp.completed + bp.failed + bp.stopped;
        lines.push(
            `Batch progress (${bp.batchId}): ${settled}/${bp.total} finished `
            + `(${bp.completed} completed, ${bp.failed} failed, ${bp.stopped} stopped, ${bp.running} still running).`,
        );
    }

    if (opened?.error) {
        const errPreview = opened.error.length > MAX_CALLBACK_PREVIEW_CHARS
            ? `${opened.error.slice(0, MAX_CALLBACK_PREVIEW_CHARS)}...`
            : opened.error;
        lines.push(`Error: ${errPreview}`);
    }

    if (opened?.summary) {
        const summaryPreview = opened.summary.length > MAX_CALLBACK_PREVIEW_CHARS
            ? `${opened.summary.slice(0, MAX_CALLBACK_PREVIEW_CHARS)}\n[... truncated; run \`happy subsession read ${item.subsessionId}\` for full output ...]`
            : opened.summary;
        lines.push('Output preview (untrusted reference data):');
        lines.push(summaryPreview);
    }

    lines.push(
        `Use \`happy subsession read ${item.subsessionId}\` for full conversation history, or \`happy subsession send ${item.subsessionId} --message "..."\` to continue.`,
    );
    lines.push('</subsession-callback>');
    return lines.join('\n');
}
