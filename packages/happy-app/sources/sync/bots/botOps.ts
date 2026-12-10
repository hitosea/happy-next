import {
    BotConfigEnvelopeSchema,
    BotItemAnswerSchema,
    BotItemBodyEnvelopeSchema,
    containsSuspectedSecret,
    type BotAgentFlavor,
    type BotConfigEnvelope,
    type BotItemAnswer,
    type BotItemBodyEnvelope,
    type BotLifecycleEventType,
    type BotScopeMode,
    type BotStatus,
    type BotWatchMode,
} from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { getServerUrl } from '@/sync/serverConfig';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import {
    useBotStore,
    type BotItemEventRecord,
    type BotItemRecord,
    type BotRecord,
    type BotWatchRecord,
} from './botStore';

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
    return bot;
}

export async function migrateBotHost(botId: string, hostMachineId: string | null): Promise<BotRecord> {
    const res = await botFetchJson<{ bot: any }>(`/v1/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ hostMachineId }),
    });
    const bot = await decryptBotRow(res.bot);
    useBotStore.getState().upsertBot(bot);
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
    return bot;
}

export async function deleteBot(botId: string): Promise<void> {
    await botFetchJson(`/v1/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
    useBotStore.getState().removeBot(botId);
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
    return watch;
}

export async function detachSessionWatch(botId: string, sessionId: string): Promise<void> {
    await botFetchJson(
        `/v1/bots/${encodeURIComponent(botId)}/watches/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
    );
    useBotStore.getState().removeWatch(botId, sessionId);
}

export async function pauseBotLease(sessionId: string): Promise<BotWatchRecord> {
    const res = await botFetchJson<{ watch: any }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/bot-lease/pause`,
        { method: 'POST', body: JSON.stringify({}) },
    );
    const watch = normalizeWatchRow(res.watch);
    useBotStore.getState().upsertWatch(watch);
    return watch;
}

export async function resumeBotLease(sessionId: string): Promise<BotWatchRecord> {
    const res = await botFetchJson<{ watch: any }>(
        `/v1/sessions/${encodeURIComponent(sessionId)}/bot-lease/resume`,
        { method: 'POST', body: JSON.stringify({}) },
    );
    const watch = normalizeWatchRow(res.watch);
    useBotStore.getState().upsertWatch(watch);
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
 * Bulk-seals `botDataKey` for existing owned non-private sessions when the user enables Bots.
 */
export async function syncExistingSessionsBotKeys(
    excludeSessionIds: ReadonlySet<string> = new Set(),
): Promise<{ updatedCount: number }> {
    const sessions = Object.values(storage.getState().sessions);
    const entries: Array<{ sessionId: string; botDataKey: string }> = [];

    for (const session of sessions) {
        if (session.accessLevel || session.ownerProfile) continue; // Skip shared sessions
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
    const opened = doc ? await sync.encryption.openBotDomain<KvMemoryEnvelope>(doc.value) : null;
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
        ? await sync.encryption.openBotDomain<KvMemoryEnvelope>(existingDoc.value)
        : null;

    const now = Date.now();
    const mutations: Array<{ key: string; value: string | null; version: number }> = [
        {
            key: docKey,
            value: await sync.encryption.sealBotDomain({ v: 1, content, updatedAt: now } satisfies KvMemoryEnvelope),
            version: existingDoc ? existingDoc.version : -1,
        },
    ];

    if (target === 'memory' && existingOpened) {
        const existingPrev = await kvGetDoc(`bot:${botId}:memory:prev`);
        mutations.push({
            key: `bot:${botId}:memory:prev`,
            value: await sync.encryption.sealBotDomain({
                v: 1,
                content: existingOpened.content,
                updatedAt: now,
            } satisfies KvMemoryEnvelope),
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
    const opened = await sync.encryption.openBotDomain<KvMemoryEnvelope>(prevDoc.value);
    if (!opened || typeof opened.content !== 'string') {
        return { ok: false };
    }
    const saved = await saveBotMemoryDoc(botId, 'memory', opened.content);
    return saved.ok ? { ok: true, content: opened.content } : { ok: false };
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
