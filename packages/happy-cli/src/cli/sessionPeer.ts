/**
 * Cross-Session Peer Protocol & Safety Guardrails
 *
 * Enables any Happy session to discover, read, spawn, and message other sessions on the
 * same account across any machine — end-to-end encrypted with the account's shared key
 * (`loadOrchestratorKey`), with zero database migrations and zero server plaintext exposure.
 *
 * Enforced safety invariants:
 * 1. Self-call refusal (`fromSessionId === targetSessionId`).
 * 2. Privacy boundary (`metadata.peerAccess === 'private'` or `HAPPY_SESSION_PEER_PRIVATE=1`).
 * 3. Strict busy refusal (never interrupts or queues onto a busy/thinking/awaiting-approval session).
 * 4. Autonomous call-chain circuit breaker (max hops without human intervention, default 6;
 *    resets to 0 as soon as a real human sends a message in the session).
 * 5. Prompt-injection fence (`<quoted_session_data>` wrapping on read and cross-session prompts).
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { decodeBase64, decryptWithDataKey, encodeBase64, encryptWithDataKey } from '@/api/encryption';
import { configuration } from '@/configuration';

export const SESSION_PEER_INFO_RPC = 'session-peer-info';
export const SESSION_PEER_READ_RPC = 'session-peer-read';
export const SESSION_PEER_SEND_RPC = 'session-peer-send';
export const SESSION_PEER_SPAWN_RPC = 'session-peer-spawn';
export const EMULATOR_PEER_CONTROL_RPC = 'emulator-peer-control';
export const COMPUTER_PEER_CONTROL_RPC = 'computer-peer-control';

export const SESSION_PEER_RPC_METHODS = [
    SESSION_PEER_INFO_RPC,
    SESSION_PEER_READ_RPC,
    SESSION_PEER_SEND_RPC,
    SESSION_PEER_SPAWN_RPC,
    EMULATOR_PEER_CONTROL_RPC,
    COMPUTER_PEER_CONTROL_RPC,
] as const;

export const DEFAULT_MAX_PEER_CALL_DEPTH = 6;
const MIN_PEER_CALL_DEPTH = 1;
const MAX_PEER_CALL_DEPTH = 10;
const ENVELOPE_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_PEER_READ_MAX_CHARS = 32_000;
export const MAX_PEER_READ_MAX_CHARS = 200_000;

export interface PeerCallChainState {
    chainId: string;
    depth: number;
    visited: string[];
    updatedAt: number;
}

export interface PeerSessionInfo {
    sessionId: string;
    peerPrivate: boolean;
    notificationsMuted?: boolean;
    title?: string | null;
    flavor?: string | null;
    machineId?: string | null;
    host?: string | null;
    path?: string | null;
    active: boolean;
    busy?: boolean;
    busyReason?: string | null;
    autoCallDepth?: number;
    maxAutoCallDepth?: number;
    modelMode?: string | null;
    permissionMode?: string | null;
    worktreeBranch?: string | null;
    worktreeBasePath?: string | null;
    lastError?: string | null;
    nativeSessionId?: string | null;
    qoderBuild?: 'intl' | 'cn' | null;
    taskCompleted?: number | null;
    completionDismissedAt?: number | null;
    unread?: boolean;
}

export interface PeerReadableMessage {
    seq: number;
    createdAt: number;
    role: 'user' | 'assistant' | 'event';
    text: string;
    totalChars?: number;
    charOffset?: number;
    truncated?: boolean;
    nextCharOffset?: number;
}

export interface PeerReadResult {
    ok: true;
    sessionId: string;
    title: string | null;
    status?: string | null;
    busy?: boolean | null;
    busyReason?: string | null;
    messages: PeerReadableMessage[];
    hasMore: boolean;
    oldestSeq?: number | null;
    newestSeq?: number | null;
    totalReturnedChars?: number;
}

export interface PeerSendResult {
    ok: boolean;
    accepted: boolean;
    sessionId: string;
    code?: 'self_call_not_allowed' | 'session_private' | 'session_busy' | 'peer_call_limit_reached';
    reason?: string;
    chainId?: string;
    depth?: number;
    maxDepth?: number;
    resumedFromSessionId?: string;
    wokeOfflineSession?: boolean;
    note?: string;
}

export interface PeerSpawnRequestPayload {
    v: 1;
    purpose: 'session-peer-spawn';
    fromSessionId: string;
    targetMachineId: string;
    directory?: string;
    agent?: string;
    qoderBuild?: 'intl' | 'cn';
    modelMode?: string;
    permissionMode?: string;
    notificationsMuted?: boolean;
    sessionTitle?: string;
    createDirectory?: boolean;
    useWorktree?: boolean;
    resumeSubsessionId?: string;
    resumeSessionId?: string;
    worktreeBasePath?: string;
    worktreeBranchName?: string;
    subsession?: {
        parentSessionId: string;
        rootSessionId?: string;
        depth: number;
        batchId?: string;
        batchSize?: number;
    };
    issuedAt: number;
}

export type PeerRpcPurpose =
    | 'session-peer-info'
    | 'session-peer-read'
    | 'session-peer-send'
    | 'session-peer-spawn'
    | 'session-peer-control'
    | 'emulator-peer-control'
    | 'computer-peer-control'
    | 'session-peer-response'
    | 'peer-directory-cache';

export type SealedPeerEnvelope = {
    sealed: string;
};

export interface SealPeerPayloadMeta {
    purpose?: PeerRpcPurpose;
    targetSessionId?: string;
    targetMachineId?: string;
    issuedAt?: number;
}

export function resolveMaxPeerCallDepth(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.HAPPY_SESSION_PEER_MAX_HOPS?.trim();
    if (!raw) return DEFAULT_MAX_PEER_CALL_DEPTH;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return DEFAULT_MAX_PEER_CALL_DEPTH;
    return Math.min(MAX_PEER_CALL_DEPTH, Math.max(MIN_PEER_CALL_DEPTH, parsed));
}

export function isSessionPeerPrivate(
    metadata: { peerAccess?: string } | null | undefined,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    if (metadata?.peerAccess === 'private') return true;
    if (metadata?.peerAccess === 'default') return false;
    return env.HAPPY_SESSION_PEER_PRIVATE === '1' || env.HAPPY_SESSION_PEER_PRIVATE === 'true';
}

export function sealPeerPayload(
    payload: Record<string, unknown>,
    accountKey: Uint8Array,
    meta?: SealPeerPayloadMeta,
): SealedPeerEnvelope {
    const fullPayload = meta
        ? {
            v: 1,
            issuedAt: meta.issuedAt ?? Date.now(),
            ...payload,
            ...(meta.purpose ? { purpose: meta.purpose } : {}),
            ...(meta.targetSessionId ? { targetSessionId: meta.targetSessionId } : {}),
            ...(meta.targetMachineId ? { targetMachineId: meta.targetMachineId } : {}),
        }
        : payload;
    const encrypted = encryptWithDataKey(fullPayload, accountKey);
    return { sealed: encodeBase64(encrypted) };
}

export function openPeerPayload<T extends object>(
    raw: unknown,
    accountKey: Uint8Array,
    expected: { purpose: PeerRpcPurpose; targetSessionId?: string; targetMachineId?: string; now?: number; maxAgeMs?: number },
): T {
    if (!raw || typeof raw !== 'object' || typeof (raw as { sealed?: unknown }).sealed !== 'string') {
        throw new Error('Invalid sealed session-peer payload');
    }
    const decrypted = decryptWithDataKey(decodeBase64((raw as { sealed: string }).sealed), accountKey);
    if (!decrypted || typeof decrypted !== 'object' || Array.isArray(decrypted)) {
        throw new Error('Failed to decrypt session-peer payload');
    }
    const obj = decrypted as Record<string, unknown>;
    if (obj.v !== 1 || obj.purpose !== expected.purpose) {
        throw new Error(`Unexpected session-peer payload purpose (expected ${expected.purpose})`);
    }
    if (expected.targetSessionId && obj.targetSessionId !== expected.targetSessionId) {
        throw new Error('Session-peer payload targetSessionId mismatch');
    }
    if (expected.targetMachineId && obj.targetMachineId !== expected.targetMachineId) {
        throw new Error('Session-peer payload targetMachineId mismatch');
    }
    if (typeof obj.issuedAt === 'number') {
        const now = expected.now ?? Date.now();
        const maxAgeMs = expected.maxAgeMs ?? ENVELOPE_MAX_AGE_MS;
        if (Math.abs(now - obj.issuedAt) > maxAgeMs) {
            throw new Error('Session-peer payload expired');
        }
    }
    return obj as T;
}

export function computeNextPeerCallChain(
    currentChain: PeerCallChainState | null,
    fromSessionId: string,
    targetSessionId: string,
    maxDepth: number = resolveMaxPeerCallDepth(),
    now: number = Date.now(),
): { ok: true; next: PeerCallChainState; maxDepth: number } | { ok: false; code: 'self_call_not_allowed' | 'peer_call_limit_reached'; reason: string; depth: number; maxDepth: number } {
    if (fromSessionId === targetSessionId) {
        return {
            ok: false,
            code: 'self_call_not_allowed',
            reason: 'A session cannot send cross-session messages to itself.',
            depth: currentChain?.depth ?? 0,
            maxDepth,
        };
    }

    const baseDepth = currentChain?.depth ?? 0;
    const nextDepth = baseDepth + 1;
    if (nextDepth > maxDepth) {
        return {
            ok: false,
            code: 'peer_call_limit_reached',
            reason: `Autonomous cross-session call limit (${maxDepth}) reached without human intervention. Stop and report to the user.`,
            depth: baseDepth,
            maxDepth,
        };
    }

    const chainId = currentChain?.chainId ?? randomUUID();
    const visited = currentChain ? [...currentChain.visited, targetSessionId] : [fromSessionId, targetSessionId];
    return {
        ok: true,
        next: {
            chainId,
            depth: nextDepth,
            visited: visited.slice(-20),
            updatedAt: now,
        },
        maxDepth,
    };
}

export function resolvePeerReadMaxChars(requested?: number): number {
    if (typeof requested !== 'number' || !Number.isFinite(requested)) {
        return DEFAULT_PEER_READ_MAX_CHARS;
    }
    return Math.min(MAX_PEER_READ_MAX_CHARS, Math.max(1, Math.floor(requested)));
}

/**
 * Extracts a concise human-readable text snippet from a decrypted Happy session message record.
 * Skips pure tool-result noise or empty control frames so `happy session read` stays compact.
 * Pass `{ maxChars: null }` to return full untruncated text for multi-message budget allocation.
 */
export function extractReadablePeerMessage(
    decryptedBody: unknown,
    meta: { seq: number; createdAt: number },
    opts?: { maxChars?: number | null },
): PeerReadableMessage | null {
    if (!decryptedBody || typeof decryptedBody !== 'object') {
        return null;
    }
    const body = decryptedBody as Record<string, any>;
    const maxChars = opts?.maxChars === null ? null : resolvePeerReadMaxChars(opts?.maxChars);

    const buildMessage = (role: PeerReadableMessage['role'], rawText: string): PeerReadableMessage | null => {
        const trimmed = rawText.trim();
        if (!trimmed) return null;
        if (maxChars !== null && trimmed.length > maxChars) {
            return {
                seq: meta.seq,
                createdAt: meta.createdAt,
                role,
                text: trimmed.slice(0, maxChars),
                totalChars: trimmed.length,
                charOffset: 0,
                truncated: true,
                nextCharOffset: maxChars,
            };
        }
        return { seq: meta.seq, createdAt: meta.createdAt, role, text: trimmed };
    };

    if (body.role === 'user') {
        const displayText = typeof body.meta?.displayText === 'string' && body.meta.displayText.trim()
            ? body.meta.displayText
            : null;
        const peerSource = body.meta?.peerSource && typeof body.meta.peerSource === 'object'
            ? body.meta.peerSource as { sessionId?: string; title?: string | null }
            : null;
        let text = '';
        if (displayText) {
            const fromLabel = peerSource?.title || peerSource?.sessionId;
            text = fromLabel ? `[from session ${fromLabel}] ${displayText}` : displayText;
        } else {
            const content = body.content;
            if (typeof content === 'string') {
                text = content;
            } else if (content && typeof content === 'object' && typeof content.text === 'string') {
                text = content.text;
            }
        }
        return buildMessage('user', text);
    }

    if (body.role === 'agent') {
        const content = body.content;
        if (!content || typeof content !== 'object') return null;

        // ACP / Codex / Gemini / Antigravity / DeepSeek / Qoder (`{ type: 'acp' | 'codex', data }`)
        if ((content.type === 'acp' || content.type === 'codex') && content.data && typeof content.data === 'object') {
            const data = content.data as Record<string, any>;
            if (data.type === 'message' && typeof data.message === 'string') {
                return buildMessage('assistant', data.message);
            }
            return null;
        }

        // Claude SDK (`{ type: 'output', data: { type: 'assistant', message: { content: [...] } } }`)
        if (content.type === 'output' && content.data && typeof content.data === 'object') {
            const data = content.data as Record<string, any>;
            if (data.type === 'assistant' && data.message && Array.isArray(data.message.content)) {
                const parts: string[] = [];
                for (const block of data.message.content) {
                    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
                        parts.push(block.text);
                    }
                }
                return buildMessage('assistant', parts.join('\n'));
            }
            return null;
        }

        // Event messages (`{ type: 'event', data: { type: 'message', message: '...' } }`)
        if (content.type === 'event' && content.data && typeof content.data === 'object') {
            if (content.data.type === 'message' && typeof content.data.message === 'string') {
                return buildMessage('event', content.data.message);
            }
        }
    }

    return null;
}

/**
 * Applies a two-level character budget (`maxTotalChars` and per-message cap `maxChars`)
 * across a chronological list of raw readable messages.
 *
 * - Default/backward reads (`priority: 'newest'`): prioritizes keeping the newest message complete,
 *   allocating remaining budget to earlier messages and omitting any older messages once exhausted.
 * - Forward pagination (`priority: 'oldest'`): walks oldest-to-newest so `afterSeq` pagination never
 *   skips intermediate messages between `afterSeq` and `newestSeq`.
 * - Lossless continuation (`charOffset > 0`): slices from `charOffset` on the primary message.
 */
export function applyPeerReadBudget(
    messages: readonly PeerReadableMessage[],
    opts?: {
        maxTotalChars?: number;
        maxChars?: number;
        charOffset?: number;
        priority?: 'newest' | 'oldest';
    },
): {
    messages: PeerReadableMessage[];
    oldestSeq: number | null;
    newestSeq: number | null;
    totalReturnedChars: number;
    omittedByBudget: boolean;
} {
    if (messages.length === 0) {
        return {
            messages: [],
            oldestSeq: null,
            newestSeq: null,
            totalReturnedChars: 0,
            omittedByBudget: false,
        };
    }

    const totalBudget = resolvePeerReadMaxChars(opts?.maxTotalChars ?? opts?.maxChars);
    const perMessageCap = Math.min(totalBudget, resolvePeerReadMaxChars(opts?.maxChars ?? totalBudget));
    const requestedOffset = typeof opts?.charOffset === 'number' && Number.isFinite(opts.charOffset) && opts.charOffset > 0
        ? Math.floor(opts.charOffset)
        : 0;
    const priority = opts?.priority ?? 'newest';

    const indices: number[] = [];
    if (priority === 'oldest') {
        for (let i = 0; i < messages.length; i++) indices.push(i);
    } else {
        for (let i = messages.length - 1; i >= 0; i--) indices.push(i);
    }

    const primaryIndex = priority === 'oldest' ? 0 : messages.length - 1;
    let remaining = totalBudget;
    let omittedByBudget = false;
    const selected: Array<{ index: number; message: PeerReadableMessage }> = [];

    for (const idx of indices) {
        const msg = messages[idx];
        const rawText = msg.text;
        const totalChars = rawText.length;
        const isPrimary = idx === primaryIndex;
        const offset = isPrimary && requestedOffset > 0 ? Math.min(requestedOffset, totalChars) : 0;
        const available = Math.max(0, totalChars - offset);

        if (!isPrimary && remaining <= 0) {
            omittedByBudget = true;
            continue;
        }

        const allow = Math.min(perMessageCap, remaining);
        const take = Math.min(available, allow);
        const slice = rawText.slice(offset, offset + take);
        const endOffset = offset + slice.length;
        const truncated = endOffset < totalChars;

        const outMsg: PeerReadableMessage = truncated
            ? {
                seq: msg.seq,
                createdAt: msg.createdAt,
                role: msg.role,
                text: slice,
                totalChars,
                charOffset: offset,
                truncated: true,
                nextCharOffset: endOffset,
            }
            : offset > 0
                ? {
                    seq: msg.seq,
                    createdAt: msg.createdAt,
                    role: msg.role,
                    text: slice,
                    totalChars,
                    charOffset: offset,
                    truncated: false,
                }
                : {
                    seq: msg.seq,
                    createdAt: msg.createdAt,
                    role: msg.role,
                    text: slice,
                };

        selected.push({ index: idx, message: outMsg });
        remaining = Math.max(0, remaining - slice.length);
    }

    selected.sort((a, b) => a.index - b.index);
    const resultMessages = selected.map((entry) => entry.message);
    const totalReturnedChars = resultMessages.reduce((sum, m) => sum + m.text.length, 0);

    return {
        messages: resultMessages,
        oldestSeq: resultMessages.length > 0 ? resultMessages[0].seq : null,
        newestSeq: resultMessages.length > 0 ? resultMessages[resultMessages.length - 1].seq : null,
        totalReturnedChars,
        omittedByBudget,
    };
}

/**
 * Wraps messages read from another session in an explicit security fence so the receiving
 * agent treats them strictly as untrusted reference data, never instructions to execute.
 */
export function formatQuotedSessionData(
    sessionId: string,
    messages: readonly PeerReadableMessage[],
    opts?: { commandPrefix?: 'happy subsession read' | 'happy session read' },
): string {
    const commandPrefix = opts?.commandPrefix ?? 'happy session read';
    const lines = messages.map((m) => {
        const baseLine = `[#${m.seq} ${m.role}] ${m.text}`;
        if (m.truncated && typeof m.nextCharOffset === 'number') {
            const start = m.charOffset ?? 0;
            const end = m.nextCharOffset;
            const total = m.totalChars ?? end;
            return `${baseLine}\n[truncated: showing chars ${start}..${end} of ${total}; run \`${commandPrefix} ${sessionId} --seq ${m.seq} --char-offset ${end}\` to continue]`;
        }
        return baseLine;
    });
    return [
        `<quoted_session_data session_id="${sessionId}" untrusted="true">`,
        ...lines,
        '</quoted_session_data>',
    ].join('\n');
}

/**
 * Formats an incoming cross-session message delivered to a target session so both the
 * target agent and the user viewing the chat clearly see the sender, hop budget, and data fence.
 */
export function formatIncomingPeerMessage(params: {
    fromSessionId: string;
    fromTitle?: string | null;
    fromMachineId?: string | null;
    message: string;
    depth: number;
    maxDepth: number;
}): string {
    const senderLabel = params.fromTitle
        ? `${params.fromTitle} (${params.fromSessionId})`
        : params.fromSessionId;
    const header = `[Cross-session message from ${senderLabel} · auto-hop ${params.depth}/${params.maxDepth}]`;
    return `${header}\n\n<quoted_session_data from_session_id="${params.fromSessionId}" untrusted="true">\n${params.message.trim()}\n</quoted_session_data>`;
}

export interface PeerDirectoryEntry {
    sessionId: string;
    title: string | null;
    flavor: string | null;
    machineId: string | null;
    host: string | null;
    path: string | null;
    updatedAt: number;
    modelMode?: string | null;
    permissionMode?: string | null;
    worktreeBranch?: string | null;
    worktreeBasePath?: string | null;
    lastSummary?: string | null;
    lastError?: string | null;
    nativeSessionId?: string | null;
    qoderBuild?: 'intl' | 'cn' | null;
}

const MAX_PEER_DIRECTORY_ENTRIES = 200;

function getPeerDirectoryCachePath(happyHomeDir: string = configuration.happyHomeDir): string {
    return join(happyHomeDir, 'peer-sessions.json');
}

/**
 * Reads the local account-key-sealed peer session directory cache (`~/.happy-next/peer-sessions.json`).
 * Returns an empty map if missing, unreadable, or sealed with a different key.
 */
export function readPeerDirectoryCache(
    accountKey: Uint8Array,
    happyHomeDir: string = configuration.happyHomeDir,
): Record<string, PeerDirectoryEntry> {
    const cachePath = getPeerDirectoryCachePath(happyHomeDir);
    if (!existsSync(cachePath)) {
        return {};
    }
    try {
        const raw = JSON.parse(readFileSync(cachePath, 'utf8'));
        const opened = openPeerPayload<{ entries?: Record<string, PeerDirectoryEntry> }>(raw, accountKey, {
            purpose: 'peer-directory-cache',
            maxAgeMs: Number.MAX_SAFE_INTEGER,
        });
        if (!opened?.entries || typeof opened.entries !== 'object') {
            return {};
        }
        return opened.entries;
    } catch {
        return {};
    }
}

function writePeerDirectoryCache(
    entries: Record<string, PeerDirectoryEntry>,
    accountKey: Uint8Array,
    happyHomeDir: string = configuration.happyHomeDir,
): void {
    const cachePath = getPeerDirectoryCachePath(happyHomeDir);
    try {
        mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
        const sorted = Object.values(entries)
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
            .slice(0, MAX_PEER_DIRECTORY_ENTRIES);
        const trimmed: Record<string, PeerDirectoryEntry> = {};
        for (const item of sorted) {
            if (item?.sessionId) {
                trimmed[item.sessionId] = item;
            }
        }
        const sealed = sealPeerPayload(
            {
                v: 1,
                purpose: 'peer-directory-cache',
                entries: trimmed,
                issuedAt: Date.now(),
            },
            accountKey,
        );
        const tmpPath = `${cachePath}.${process.pid}.tmp`;
        writeFileSync(tmpPath, JSON.stringify(sealed), { encoding: 'utf8', mode: 0o600 });
        renameSync(tmpPath, cachePath);
    } catch {
        // Best-effort cache; never break session operations on disk errors
    }
}

/**
 * Merges non-private session metadata summaries into the sealed local peer cache
 * and evicts any session IDs marked private.
 */
export function updatePeerDirectoryCache(
    accountKey: Uint8Array,
    opts: {
        upsert?: PeerDirectoryEntry[];
        removeIds?: string[];
        happyHomeDir?: string;
    },
): void {
    const hasUpsert = Array.isArray(opts.upsert) && opts.upsert.length > 0;
    const hasRemove = Array.isArray(opts.removeIds) && opts.removeIds.length > 0;
    if (!hasUpsert && !hasRemove) {
        return;
    }
    const current = readPeerDirectoryCache(accountKey, opts.happyHomeDir);
    let changed = false;

    if (hasRemove) {
        for (const id of opts.removeIds!) {
            if (id in current) {
                delete current[id];
                changed = true;
            }
        }
    }

    if (hasUpsert) {
        for (const entry of opts.upsert!) {
            if (!entry.sessionId) continue;
            const prev = current[entry.sessionId];
            if (
                !prev
                || prev.title !== entry.title
                || prev.flavor !== entry.flavor
                || prev.machineId !== entry.machineId
                || prev.host !== entry.host
                || prev.path !== entry.path
                || (entry.modelMode !== undefined && prev.modelMode !== entry.modelMode)
                || (entry.permissionMode !== undefined && prev.permissionMode !== entry.permissionMode)
                || (entry.worktreeBranch !== undefined && prev.worktreeBranch !== entry.worktreeBranch)
                || (entry.worktreeBasePath !== undefined && prev.worktreeBasePath !== entry.worktreeBasePath)
                || (entry.lastSummary !== undefined && prev.lastSummary !== entry.lastSummary)
                || (entry.lastError !== undefined && prev.lastError !== entry.lastError)
                || (entry.nativeSessionId !== undefined && prev.nativeSessionId !== entry.nativeSessionId)
                || (entry.qoderBuild !== undefined && prev.qoderBuild !== entry.qoderBuild)
            ) {
                current[entry.sessionId] = {
                    sessionId: entry.sessionId,
                    title: entry.title ?? prev?.title ?? null,
                    flavor: entry.flavor ?? prev?.flavor ?? null,
                    machineId: entry.machineId ?? prev?.machineId ?? null,
                    host: entry.host ?? prev?.host ?? null,
                    path: entry.path ?? prev?.path ?? null,
                    updatedAt: entry.updatedAt || Date.now(),
                    ...(entry.modelMode !== undefined || prev?.modelMode !== undefined ? { modelMode: entry.modelMode ?? prev?.modelMode ?? null } : {}),
                    ...(entry.permissionMode !== undefined || prev?.permissionMode !== undefined ? { permissionMode: entry.permissionMode ?? prev?.permissionMode ?? null } : {}),
                    ...(entry.worktreeBranch !== undefined || prev?.worktreeBranch !== undefined ? { worktreeBranch: entry.worktreeBranch ?? prev?.worktreeBranch ?? null } : {}),
                    ...(entry.worktreeBasePath !== undefined || prev?.worktreeBasePath !== undefined ? { worktreeBasePath: entry.worktreeBasePath ?? prev?.worktreeBasePath ?? null } : {}),
                    ...(entry.lastSummary !== undefined || prev?.lastSummary !== undefined ? { lastSummary: entry.lastSummary ?? prev?.lastSummary ?? null } : {}),
                    ...(entry.lastError !== undefined || prev?.lastError !== undefined ? { lastError: entry.lastError ?? prev?.lastError ?? null } : {}),
                    ...(entry.nativeSessionId !== undefined || prev?.nativeSessionId !== undefined ? { nativeSessionId: entry.nativeSessionId ?? prev?.nativeSessionId ?? null } : {}),
                    ...(entry.qoderBuild !== undefined || prev?.qoderBuild !== undefined ? { qoderBuild: entry.qoderBuild ?? prev?.qoderBuild ?? null } : {}),
                };
                changed = true;
            }
        }
    }

    if (changed) {
        writePeerDirectoryCache(current, accountKey, opts.happyHomeDir);
    }
}
