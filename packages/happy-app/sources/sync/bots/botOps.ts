import {
    BotConfigEnvelopeSchema,
    BotItemAnswerSchema,
    BotItemBodyEnvelopeSchema,
    containsSuspectedSecret,
    ScheduledTaskEnvelopeSchema,
    type BotAgentFlavor,
    type BotConfigEnvelope,
    type BotItemAnswer,
    type BotItemBodyEnvelope,
    type BotLifecycleEventType,
    type BotRunMode,
    type BotScopeMode,
    type BotStatus,
    type BotWatchMode,
    type ScheduleSpec,
} from 'happy-wire';
import type { Session } from '@/sync/storageTypes';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { apiSocket } from '@/sync/apiSocket';
import { getServerUrl } from '@/sync/serverConfig';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { saveBotsCache } from '@/sync/persistence';
import { archiveSessionFromApp } from '@/sync/archiveSessionFromApp';
import {
    useBotStore,
    type BotItemEventRecord,
    type BotItemRecord,
    type BotRecord,
    type BotWatchRecord,
} from './botStore';

function persistBotsCacheSnapshot(): void {
    const accountKey = sync.serverID;
    if (!accountKey) return;
    const state = useBotStore.getState();
    const bots = state.botOrder
        .map((id) => state.bots[id])
        .filter((b): b is BotRecord => Boolean(b));
    saveBotsCache(accountKey, {
        bots,
        watchesByBotId: state.watchesByBotId,
    });
}

function getAuthHeaders(): Record<string, string> {
    const token = sync.getCredentials()?.token;
    if (!token) {
        throw new Error('Not authenticated');
    }
    return {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
    };
}

async function botFetchJson<T = any>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${getServerUrl()}${path}`, {
        ...init,
        headers: {
            ...getAuthHeaders(),
            ...(init?.headers ?? {}),
        },
    });
    const text = await res.text();
    let json: any = null;
    if (text) {
        try {
            json = JSON.parse(text);
        } catch {
            json = null;
        }
    }
    if (!res.ok) {
        const message = json?.error || `Request failed (${res.status})`;
        const err = new Error(message) as Error & { status?: number; code?: string; data?: any };
        err.status = res.status;
        err.code = json?.code;
        err.data = json;
        throw err;
    }
    return json as T;
}

function fallbackBotConfig(slug: string): BotConfigEnvelope {
    return BotConfigEnvelopeSchema.parse({ name: slug });
}

export async function decryptBotRow(raw: any): Promise<BotRecord> {
    const opened = await sync.encryption.openBotDomain<BotConfigEnvelope>(raw.sealedConfig);
    const parsed = opened ? BotConfigEnvelopeSchema.safeParse(opened) : null;
    const config = parsed?.success ? parsed.data : fallbackBotConfig(raw.slug || raw.id);
    return {
        id: raw.id,
        slug: raw.slug,
        hostMachineId: raw.hostMachineId ?? null,
        defaultAgent: (raw.defaultAgent ?? 'claude') as BotAgentFlavor,
        scopeMode: (raw.scopeMode ?? 'global') as BotScopeMode,
        status: (raw.status ?? 'active') as BotStatus,
        sortOrder: raw.sortOrder ?? 0,
        homeSessionId: raw.homeSessionId ?? null,
        soulArtifactId: raw.soulArtifactId ?? null,
        memoryArtifactId: raw.memoryArtifactId ?? null,
        nextItemSeq: raw.nextItemSeq ?? 1,
        sealedConfig: raw.sealedConfig,
        configVersion: raw.configVersion ?? 1,
        config,
        itemCounts: raw.itemCounts ?? { needs_you: 0, working: 0, waiting: 0, done: 0 },
        createdAt: raw.createdAt ?? Date.now(),
        updatedAt: raw.updatedAt ?? Date.now(),
    };
}

export function normalizeWatchRow(raw: any): BotWatchRecord {
    return {
        id: raw.id,
        botId: raw.botId,
        sessionId: raw.sessionId,
        mode: raw.mode === 'manage' ? 'manage' : 'observe',
        manageState: raw.manageState === 'paused_by_human' ? 'paused_by_human' : 'active',
        events: Array.isArray(raw.events) ? raw.events : [],
        autoTurnCount: raw.autoTurnCount ?? 0,
        maxAutoTurns: raw.maxAutoTurns ?? 6,
        lastEventSeq: raw.lastEventSeq ?? 0,
        pendingDigest: raw.pendingDigest ?? null,
        scopedDataKey: raw.scopedDataKey ?? null,
        createdAt: raw.createdAt ?? Date.now(),
        updatedAt: raw.updatedAt ?? Date.now(),
    };
}

export async function decryptBotItemEventRow(raw: any): Promise<BotItemEventRecord> {
    const payload = await sync.encryption.openBotDomain(raw.sealedPayload);
    return {
        id: raw.id,
        itemId: raw.itemId,
        kind: raw.kind,
        authorKind: raw.authorKind,
        requestId: raw.requestId ?? null,
        mailState: raw.mailState ?? 'none',
        mailDeliveredAt: raw.mailDeliveredAt ?? null,
        sealedPayload: raw.sealedPayload,
        payload,
        createdAt: raw.createdAt ?? Date.now(),
    };
}

export async function decryptBotItemRow(raw: any): Promise<BotItemRecord> {
    const opened = await sync.encryption.openBotDomain<BotItemBodyEnvelope>(raw.sealedBody);
    const parsed = opened ? BotItemBodyEnvelopeSchema.safeParse(opened) : null;
    const events: BotItemEventRecord[] = Array.isArray(raw.events)
        ? await Promise.all(raw.events.map(decryptBotItemEventRow))
        : [];
    return {
        id: raw.id,
        botId: raw.botId,
        seq: raw.seq ?? 1,
        status: raw.status ?? 'working',
        linkedSessionId: raw.linkedSessionId ?? null,
        version: raw.version ?? 1,
        sealedBody: raw.sealedBody,
        body: parsed?.success ? parsed.data : null,
        events,
        createdAt: raw.createdAt ?? Date.now(),
        updatedAt: raw.updatedAt ?? Date.now(),
    };
}

/**
 * Fetches all account-level Bots + their watches and hydrates `useBotStore`.
 */
export async function fetchBotsAndHydrate(): Promise<BotRecord[]> {
    if (!sync.getCredentials() || !sync.encryption) {
        return [];
    }
    useBotStore.getState().setLoading(true);
    try {
        const res = await botFetchJson<{ bots: any[] }>('/v1/bots');
        const rawBots = Array.isArray(res?.bots) ? res.bots : [];
        const bots: BotRecord[] = [];
        const watchesByBotId: Record<string, BotWatchRecord[]> = {};

        for (const raw of rawBots) {
            const decrypted = await decryptBotRow(raw);
            bots.push(decrypted);
            watchesByBotId[decrypted.id] = Array.isArray(raw.watches)
                ? raw.watches.map(normalizeWatchRow)
                : [];
        }

        useBotStore.getState().applyBotsSnapshot(bots, watchesByBotId);
        persistBotsCacheSnapshot();

        // Hydrate items for bots that currently have pending `needs_you` items so Ask Cards appear immediately
        for (const bot of bots) {
            if (bot.itemCounts.needs_you > 0) {
                void fetchBotItems(bot.id).catch(() => {});
            }
        }

        return bots;
    } catch (error) {
        useBotStore.getState().setLoading(false);
        throw error;
    }
}

export async function fetchBotItems(botId: string): Promise<BotItemRecord[]> {
    const res = await botFetchJson<{ items: any[] }>(
        `/v1/bots/${encodeURIComponent(botId)}/items?includeEvents=true`,
    );
    const items = await Promise.all((res.items ?? []).map(decryptBotItemRow));
    useBotStore.getState().setBotItems(botId, items);
    return items;
}

export function slugifyBotName(name: string): string {
    const ascii = name
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
    if (ascii.length >= 2) {
        return ascii;
    }
    return `bot-${Math.random().toString(36).slice(2, 8)}`;
}

export async function createBot(input: {
    name: string;
    slug?: string;
    tagline?: string;
    avatarColor?: string;
    avatarIcon?: string;
    avatarEmoji?: string;
    hostMachineId: string | null;
    defaultAgent: BotAgentFlavor;
    scopeMode: BotScopeMode;
    defaultModelMode?: string;
    permissionPolicy?: 'default' | 'acceptEdits' | 'bypassPermissions';
    homeSessionId?: string | null;
    lookAroundEnabled?: boolean;
    tidyUpEnabled?: boolean;
}): Promise<BotRecord> {
    const config = BotConfigEnvelopeSchema.parse({
        name: input.name.trim(),
        tagline: input.tagline?.trim() || undefined,
        avatarColor: input.avatarColor,
        avatarIcon: input.avatarIcon,
        avatarEmoji: input.avatarEmoji,
        defaultModelMode: input.defaultModelMode,
        permissionPolicy: input.permissionPolicy ?? 'default',
        lookAround: {
            enabled: input.lookAroundEnabled ?? false,
            intervalHours: 4,
            weekdaysOnly: true,
        },
        tidyUp: {
            enabled: input.tidyUpEnabled ?? true,
            cadence: 'daily',
            hour: 3,
        },
    });

    const sealedConfig = await sync.encryption.sealBotDomain(config);
    const baseSlug = input.slug?.trim() || slugifyBotName(input.name);

    const attemptCreate = async (slug: string) =>
        botFetchJson<{ bot: any }>('/v1/bots', {
            method: 'POST',
            body: JSON.stringify({
                slug,
                hostMachineId: input.hostMachineId,
                defaultAgent: input.defaultAgent,
                scopeMode: input.scopeMode,
                homeSessionId: input.homeSessionId ?? null,
                sealedConfig,
            }),
        });

    let res: { bot: any };
    try {
        res = await attemptCreate(baseSlug);
    } catch (error: any) {
        if (error?.code === 'SLUG_CONFLICT') {
            res = await attemptCreate(`${baseSlug}-${Math.random().toString(36).slice(2, 6)}`);
        } else {
            throw error;
        }
    }

    const bot = await decryptBotRow(res.bot);
    useBotStore.getState().upsertBot(bot);
    persistBotsCacheSnapshot();
    return bot;
}

export async function migrateBotHost(botId: string, hostMachineId: string | null): Promise<BotRecord> {
    const res = await botFetchJson<{ bot: any }>(`/v1/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ hostMachineId }),
    });
    const bot = await decryptBotRow(res.bot);
    useBotStore.getState().upsertBot(bot);
    persistBotsCacheSnapshot();
    return bot;
}

export async function updateBotSettings(
    botId: string,
    patch: {
        status?: BotStatus;
        scopeMode?: BotScopeMode;
        defaultAgent?: BotAgentFlavor;
        hostMachineId?: string | null;
        homeSessionId?: string | null;
        configPatch?: Partial<BotConfigEnvelope>;
    },
): Promise<BotRecord> {
    const existing = useBotStore.getState().bots[botId];
    let sealedConfig: string | undefined;
    let expectedConfigVersion: number | undefined;

    if (patch.configPatch && existing) {
        const nextConfig = BotConfigEnvelopeSchema.parse({
            ...existing.config,
            ...patch.configPatch,
        });
        sealedConfig = await sync.encryption.sealBotDomain(nextConfig);
        expectedConfigVersion = existing.configVersion;
    }

    const res = await botFetchJson<{ bot: any }>(`/v1/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
            ...(patch.status !== undefined ? { status: patch.status } : {}),
            ...(patch.scopeMode !== undefined ? { scopeMode: patch.scopeMode } : {}),
            ...(patch.defaultAgent !== undefined ? { defaultAgent: patch.defaultAgent } : {}),
            ...(patch.hostMachineId !== undefined ? { hostMachineId: patch.hostMachineId } : {}),
            ...(patch.homeSessionId !== undefined ? { homeSessionId: patch.homeSessionId } : {}),
            ...(sealedConfig !== undefined ? { sealedConfig, expectedConfigVersion } : {}),
        }),
    });

    const bot = await decryptBotRow(res.bot);
    useBotStore.getState().upsertBot(bot);
    persistBotsCacheSnapshot();
    return bot;
}

export async function deleteBot(botId: string): Promise<void> {
    const existing = useBotStore.getState().bots[botId];
    const homeSessionId = existing?.homeSessionId ?? null;
    await botFetchJson(`/v1/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
    useBotStore.getState().removeBot(botId);
    persistBotsCacheSnapshot();
    if (homeSessionId) {
        const homeSession = storage.getState().sessions[homeSessionId];
        if (homeSession && homeSession.active) {
            await archiveSessionFromApp(homeSession).catch((err) => {
                console.warn('[bots] failed to archive Bot home session on delete:', err);
            });
        }
    }
}

export async function attachSessionWatch(
    botId: string,
    sessionId: string,
    mode: BotWatchMode,
    opts?: {
        events?: BotLifecycleEventType[];
        forceTransfer?: boolean;
    },
): Promise<BotWatchRecord> {
    const res = await botFetchJson<{ watch: any }>(
        `/v1/bots/${encodeURIComponent(botId)}/watches/${encodeURIComponent(sessionId)}`,
        {
            method: 'PUT',
            body: JSON.stringify({
                mode,
                ...(opts?.events ? { events: opts.events } : {}),
                ...(opts?.forceTransfer ? { forceTransfer: true } : {}),
            }),
        },
    );
    const watch = normalizeWatchRow(res.watch);
    useBotStore.getState().upsertWatch(watch);
    persistBotsCacheSnapshot();
    return watch;
}

export async function detachSessionWatch(botId: string, sessionId: string): Promise<void> {
    await botFetchJson(
        `/v1/bots/${encodeURIComponent(botId)}/watches/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
    );
    useBotStore.getState().removeWatch(botId, sessionId);
    persistBotsCacheSnapshot();
}

export async function pauseBotLease(sessionId: string): Promise<BotWatchRecord> {
    const res = await botFetchJson<{ watch: any }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/bot-lease/pause`,
        { method: 'POST', body: JSON.stringify({}) },
    );
    const watch = normalizeWatchRow(res.watch);
    useBotStore.getState().upsertWatch(watch);
    persistBotsCacheSnapshot();
    return watch;
}

export async function resumeBotLease(sessionId: string): Promise<BotWatchRecord> {
    const res = await botFetchJson<{ watch: any }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/bot-lease/resume`,
        { method: 'POST', body: JSON.stringify({}) },
    );
    const watch = normalizeWatchRow(res.watch);
    useBotStore.getState().upsertWatch(watch);
    persistBotsCacheSnapshot();
    return watch;
}

/**
 * Toggles a session's cryptographic privacy (`botDataKey: null` removes all watches atomically;
 * restoring re-seals the session's 32-byte key with `botDomainKey`).
 */
export async function toggleSessionPrivate(sessionId: string, makePrivate: boolean): Promise<void> {
    let botDataKey: string | null = null;
    if (!makePrivate) {
        const sessionKey = sync.getSessionDataKey(sessionId);
        if (!sessionKey) {
            throw new Error('Session encryption key is not loaded yet');
        }
        botDataKey = await sync.encryption.sealSessionKeyForBots(sessionKey);
    }

    await botFetchJson(`/v1/sessions/${encodeURIComponent(sessionId)}/bot-key`, {
        method: 'PATCH',
        body: JSON.stringify({ botDataKey }),
    });

    const session = storage.getState().sessions[sessionId];
    if (session) {
        storage.getState().applySessions([
            {
                ...session,
                botDataKey,
                ...(makePrivate ? { botWatch: null } : {}),
            },
        ]);
    }
    if (makePrivate) {
        const watches = useBotStore.getState().watchesBySessionId[sessionId] ?? [];
        for (const w of watches) {
            useBotStore.getState().removeWatch(w.botId, sessionId);
        }
    }
}

/**
 * Bulk-seals `botDataKey` for existing active (unarchived), owned non-private regular sessions
 * when the user enables Bots.
 */
export async function syncExistingSessionsBotKeys(
    excludeSessionIds: ReadonlySet<string> = new Set(),
): Promise<{ updatedCount: number }> {
    const sessions = Object.values(storage.getState().sessions);
    const bots = useBotStore.getState().bots;
    const botHomeIds = new Set(
        Object.values(bots)
            .map((b) => b.homeSessionId)
            .filter((id): id is string => Boolean(id)),
    );
    const entries: Array<{ sessionId: string; botDataKey: string }> = [];

    for (const session of sessions) {
        if (!session.active) continue; // Skip archived/inactive sessions
        if (session.accessLevel || session.ownerProfile) continue; // Skip shared sessions
        if (botHomeIds.has(session.id)) continue; // Skip Bot home sessions
        if (excludeSessionIds.has(session.id)) continue;
        if (session.botDataKey) continue; // Already synced
        const sessionKey = sync.getSessionDataKey(session.id);
        if (!sessionKey || sessionKey.length !== 32) continue;
        const botDataKey = await sync.encryption.sealSessionKeyForBots(sessionKey);
        entries.push({ sessionId: session.id, botDataKey });
    }

    if (entries.length === 0) {
        return { updatedCount: 0 };
    }

    let totalUpdated = 0;
    for (let i = 0; i < entries.length; i += 200) {
        const chunk = entries.slice(i, i + 200);
        const res = await botFetchJson<{ updatedCount: number }>('/v1/sessions/bot-keys/batch', {
            method: 'POST',
            body: JSON.stringify({ entries: chunk }),
        });
        totalUpdated += res.updatedCount ?? 0;
    }

    return { updatedCount: totalUpdated };
}

export async function submitBotAskAnswers(
    botId: string,
    itemId: string,
    answer: BotItemAnswer,
): Promise<void> {
    const parsed = BotItemAnswerSchema.parse(answer);
    const sealedPayload = await sync.encryption.sealBotDomain({ kind: 'answer', answer: parsed });
    const requestId = `ans-${parsed.askEventId}-${Date.now()}`;

    const res = await botFetchJson<{ item: any; event: any }>(
        `/v1/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/events`,
        {
            method: 'POST',
            body: JSON.stringify({
                kind: 'answer',
                authorKind: 'owner',
                requestId,
                sealedPayload,
            }),
        },
    );

    const [item, event] = await Promise.all([
        decryptBotItemRow(res.item),
        decryptBotItemEventRow(res.event),
    ]);
    useBotStore.getState().appendItemEvent(botId, itemId, item, event);
}

// ============================================================================
// Encrypted Bot Memory (SOUL.md / MEMORY.md) over `/v1/kv` with Secret Guard & Undo
// ============================================================================

type KvMemoryEnvelope = { v: 1; content: string; updatedAt: number };

const kvTextEncoder = new TextEncoder();
const kvTextDecoder = new TextDecoder();

/**
 * `/v1/kv` decodes values with strict base64 (`Buffer.from(val, 'base64')`), which strips `:` from
 * `e2e1:...` envelopes unless wrapped in base64 first.
 */
function encodeKvSealed(sealed: string): string {
    return encodeBase64(kvTextEncoder.encode(sealed));
}

function decodeKvSealed(raw: string): string {
    if (raw.startsWith('e2e1:')) {
        return raw;
    }
    try {
        return kvTextDecoder.decode(decodeBase64(raw));
    } catch {
        return raw;
    }
}

async function kvGetDoc(key: string): Promise<{ value: string; version: number } | null> {
    const res = await fetch(`${getServerUrl()}/v1/kv/${encodeURIComponent(key)}`, {
        headers: getAuthHeaders(),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`KV read failed (${res.status})`);
    const data = await res.json();
    return data && typeof data.value === 'string' ? { value: data.value, version: data.version } : null;
}

export async function loadBotMemoryDoc(
    botId: string,
    target: 'memory' | 'soul',
): Promise<{ content: string; version: number; hasUndo: boolean }> {
    const key = `bot:${botId}:${target}`;
    const [doc, prev] = await Promise.all([
        kvGetDoc(key),
        target === 'memory' ? kvGetDoc(`bot:${botId}:memory:prev`) : Promise.resolve(null),
    ]);
    const opened = doc ? await sync.encryption.openBotDomain<KvMemoryEnvelope>(decodeKvSealed(doc.value)) : null;
    return {
        content: opened?.content ?? '',
        version: doc?.version ?? -1,
        hasUndo: prev !== null,
    };
}

export async function saveBotMemoryDoc(
    botId: string,
    target: 'memory' | 'soul',
    content: string,
): Promise<{ ok: true; version: number } | { ok: false; code: 'SUSPECTED_SECRET_BLOCKED'; error: string }> {
    if (containsSuspectedSecret(content)) {
        return {
            ok: false,
            code: 'SUSPECTED_SECRET_BLOCKED',
            error: '检测到疑似密钥或 Token（sk-/ghp_/xox-/AKIA/Bearer），已拦截写入以防泄漏。',
        };
    }

    const docKey = `bot:${botId}:${target}`;
    const existingDoc = await kvGetDoc(docKey);
    const existingOpened = existingDoc
        ? await sync.encryption.openBotDomain<KvMemoryEnvelope>(decodeKvSealed(existingDoc.value))
        : null;

    const now = Date.now();
    const mutations: Array<{ key: string; value: string | null; version: number }> = [
        {
            key: docKey,
            value: encodeKvSealed(await sync.encryption.sealBotDomain({ v: 1, content, updatedAt: now } satisfies KvMemoryEnvelope)),
            version: existingDoc ? existingDoc.version : -1,
        },
    ];

    if (target === 'memory' && existingOpened) {
        const existingPrev = await kvGetDoc(`bot:${botId}:memory:prev`);
        mutations.push({
            key: `bot:${botId}:memory:prev`,
            value: encodeKvSealed(await sync.encryption.sealBotDomain({
                v: 1,
                content: existingOpened.content,
                updatedAt: now,
            } satisfies KvMemoryEnvelope)),
            version: existingPrev ? existingPrev.version : -1,
        });
    }

    const res = await botFetchJson<{ success: boolean; results?: Array<{ key: string; version: number }> }>('/v1/kv', {
        method: 'POST',
        body: JSON.stringify({ mutations }),
    });
    const nextVersion = res.results?.find((r) => r.key === docKey)?.version ?? (existingDoc ? existingDoc.version + 1 : 1);
    return { ok: true, version: nextVersion };
}

export async function undoBotMemoryDoc(botId: string): Promise<{ ok: boolean; content?: string }> {
    const prevDoc = await kvGetDoc(`bot:${botId}:memory:prev`);
    if (!prevDoc) {
        return { ok: false };
    }
    const opened = await sync.encryption.openBotDomain<KvMemoryEnvelope>(decodeKvSealed(prevDoc.value));
    if (!opened || typeof opened.content !== 'string') {
        return { ok: false };
    }
    const saved = await saveBotMemoryDoc(botId, 'memory', opened.content);
    return saved.ok ? { ok: true, content: opened.content } : { ok: false };
}

/**
 * Returns active (unarchived), owned, non-shared regular sessions that do not yet have a `botDataKey` synced
 * (typically historical active sessions created before the user enabled Bots).
 */
export function listUnsyncedHistoricalSessions(): Session[] {
    const sessions = Object.values(storage.getState().sessions);
    const bots = useBotStore.getState().bots;
    const botHomeIds = new Set(
        Object.values(bots)
            .map((b) => b.homeSessionId)
            .filter((id): id is string => Boolean(id)),
    );
    return sessions
        .filter((s) => s.active && !s.accessLevel && !s.ownerProfile && !s.botDataKey && !botHomeIds.has(s.id))
        .sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt));
}

export interface BotScheduledTaskSummary {
    id: string;
    machineId: string;
    enabled: boolean;
    botId: string | null;
    botRunMode: BotRunMode | null;
    scheduleKind: string;
    scheduleSpec: ScheduleSpec;
    timezone: string;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastRunStatus: string | null;
}

export async function listBotSchedules(botId: string): Promise<BotScheduledTaskSummary[]> {
    const res = await botFetchJson<{ tasks: any[] }>(
        `/v1/scheduled-tasks?botId=${encodeURIComponent(botId)}`,
    );
    return (res.tasks ?? []).map((task) => ({
        id: task.id,
        machineId: task.machineId,
        enabled: Boolean(task.enabled),
        botId: task.botId ?? null,
        botRunMode: (task.botRunMode ?? null) as BotRunMode | null,
        scheduleKind: task.scheduleKind,
        scheduleSpec: task.scheduleSpec,
        timezone: task.timezone ?? 'UTC',
        nextRunAt: task.nextRunAt ?? null,
        lastRunAt: task.lastRunAt ?? null,
        lastRunStatus: task.lastRunStatus ?? null,
    }));
}

function resolveLocalTimezone(): string {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
}

function mapBotAgentToScheduledAgent(agent: BotAgentFlavor): {
    agent: 'claude' | 'codex' | 'gemini' | 'qoder' | 'antigravity' | 'deepseek';
    qoderBuild?: 'intl' | 'cn';
} {
    if (agent === 'qodercn') {
        return { agent: 'qoder', qoderBuild: 'cn' };
    }
    if (agent === 'qoder') {
        return { agent: 'qoder', qoderBuild: 'intl' };
    }
    return { agent };
}

/**
 * Reconciles a Bot's two background jobs (`look_around` read-only patrol and `tidy_up` zero-tool
 * nightly memory organizer) against real `ScheduledTask` records encrypted with `orchestratorKey`.
 */
export async function syncBotBackgroundSchedules(bot: BotRecord): Promise<BotScheduledTaskSummary[]> {
    if (!bot.hostMachineId) {
        return [];
    }
    const existing = await listBotSchedules(bot.id);
    const timezone = resolveLocalTimezone();
    const machine = storage.getState().machines[bot.hostMachineId];
    const directory = machine?.metadata?.homeDir || '/';
    const { agent, qoderBuild } = mapBotAgentToScheduledAgent(bot.defaultAgent);

    const lookAroundCfg = bot.config.lookAround ?? { enabled: false, intervalHours: 4, weekdaysOnly: true };
    const tidyUpCfg = bot.config.tidyUp ?? { enabled: true, cadence: 'daily' as const, hour: 3 };

    const jobs: Array<{
        runMode: 'look_around' | 'tidy_up';
        enabled: boolean;
        title: string;
        prompt: string;
        scheduleSpec: ScheduleSpec;
    }> = [
        {
            runMode: 'look_around',
            enabled: bot.status === 'active' && Boolean(lookAroundCfg.enabled),
            title: `[Bot] ${bot.config.name} · Look around 只读巡检`,
            prompt: [
                `Run a read-only Look around patrol for @${bot.slug}.`,
                '1. Call session_list to inspect active/recent non-private sessions across machines.',
                '2. Read only sessions that finished with errors or appear stalled (session_read).',
                '3. Check existing items via bot_item(list). Never modify files or send messages.',
                '4. If nothing requires attention, reply NO_REPLY.',
            ].join('\n'),
            scheduleSpec: {
                kind: 'interval',
                everyMinutes: Math.max(60, Math.min(24 * 60, (lookAroundCfg.intervalHours ?? 4) * 60)),
            },
        },
        {
            runMode: 'tidy_up',
            enabled: bot.status === 'active' && Boolean(tidyUpCfg.enabled),
            title: `[Bot] ${bot.config.name} · Tidy-up 夜间记忆整理`,
            prompt: [
                `Run a zero-tool Tidy-up memory organization pass for @${bot.slug}.`,
                'Review MEMORY.md for duplicates, obsolete notes, and formatting.',
                'Never include secrets or tokens. Output either NO_REPLY or a concise JSON patch wrapped in <memory_patch>{"summary":"...","remove":[...],"add":[...]}</memory_patch>.',
            ].join('\n'),
            scheduleSpec:
                tidyUpCfg.cadence === 'weekly'
                    ? { kind: 'weekly', daysOfWeek: [0], hour: tidyUpCfg.hour ?? 3, minute: 0 }
                    : { kind: 'daily', hour: tidyUpCfg.hour ?? 3, minute: 0 },
        },
    ];

    for (const job of jobs) {
        const current = existing.find((t) => t.botRunMode === job.runMode);
        if (!current && !job.enabled) {
            continue;
        }

        const taskId = current?.id ?? `bot-${bot.id}-${job.runMode}`;
        const envelope = ScheduledTaskEnvelopeSchema.parse({
            kind: 'scheduled-task',
            v: 1,
            sealId: `bot-sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            taskId,
            machineId: bot.hostMachineId,
            createdAt: Date.now(),
            taskType: 'agent',
            title: job.title,
            prompt: job.prompt,
            directory,
            useWorktree: false,
            agent,
            ...(qoderBuild ? { qoderBuild } : {}),
            modelMode: bot.config.defaultModelMode || 'default',
            permissionMode: agent === 'codex' ? 'read-only' : 'plan',
            timeoutSec: 900,
            botContext: {
                botId: bot.id,
                botSlug: bot.slug,
                runMode: job.runMode,
            },
        });
        const sealedPayload = await sync.encryption.sealOrchestrator(envelope);

        if (current) {
            await botFetchJson(`/v1/scheduled-tasks/${encodeURIComponent(current.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({
                    machineId: bot.hostMachineId,
                    enabled: job.enabled,
                    scheduleSpec: job.scheduleSpec,
                    timezone,
                    sealedPayload,
                    payloadVersion: 2,
                }),
            });
        } else {
            await botFetchJson('/v1/scheduled-tasks', {
                method: 'POST',
                body: JSON.stringify({
                    id: taskId,
                    machineId: bot.hostMachineId,
                    enabled: job.enabled,
                    scheduleSpec: job.scheduleSpec,
                    timezone,
                    overlapPolicy: 'skip',
                    offlinePolicy: 'skip',
                    notifyPolicy: 'on_error',
                    sessionMode: 'new',
                    botId: bot.id,
                    botRunMode: job.runMode,
                    sealedPayload,
                }),
            });
        }
    }

    return listBotSchedules(bot.id);
}

/**
 * Lightweight typing signal so managed Bots defer replies while the user is typing (Orca #62404).
 */
export function reportSessionTyping(sessionId: string, typing: boolean): void {
    try {
        apiSocket.send('session-typing', { sid: sessionId, typing });
    } catch {
        // Best-effort presence signal
    }
}
