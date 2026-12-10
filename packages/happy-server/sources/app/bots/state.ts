import {
    buildBotItemUpdatedUpdate,
    buildBotUpdatedUpdate,
    buildBotWakeupEphemeral,
    buildBotWatchUpdatedUpdate,
    eventRouter,
} from '@/app/events/eventRouter';
import { allocateUserSeq } from '@/storage/seq';
import { randomKeyNaked } from '@/utils/randomKeyNaked';
import type { BotLifecycleDigest } from 'happy-wire';

export type BotRowLike = {
    id: string;
    accountId: string;
    slug: string;
    hostMachineId: string | null;
    defaultAgent: string;
    scopeMode: string;
    status: string;
    sortOrder: number;
    homeSessionId: string | null;
    soulArtifactId: string | null;
    memoryArtifactId: string | null;
    nextItemSeq: number;
    sealedConfig: string;
    configVersion: number;
    createdAt: Date;
    updatedAt: Date;
};

export type BotWatchRowLike = {
    id: string;
    accountId: string;
    botId: string;
    sessionId: string;
    mode: string;
    manageState: string;
    events: unknown;
    autoTurnCount: number;
    maxAutoTurns: number;
    lastEventSeq: number;
    pendingDigest: unknown;
    scopedDataKey: string | null;
    createdAt: Date;
    updatedAt: Date;
};

export type BotItemRowLike = {
    id: string;
    botId: string;
    accountId: string;
    seq: number;
    status: string;
    linkedSessionId: string | null;
    version: number;
    sealedBody: string;
    createdAt: Date;
    updatedAt: Date;
};

export type BotItemEventRowLike = {
    id: string;
    itemId: string;
    accountId: string;
    kind: string;
    authorKind: string;
    requestId: string | null;
    mailState: string;
    mailDeliveredAt: Date | null;
    sealedPayload: string;
    createdAt: Date;
};

export function serializeBot(bot: BotRowLike) {
    return {
        id: bot.id,
        slug: bot.slug,
        hostMachineId: bot.hostMachineId,
        defaultAgent: bot.defaultAgent,
        scopeMode: bot.scopeMode,
        status: bot.status,
        sortOrder: bot.sortOrder,
        homeSessionId: bot.homeSessionId,
        soulArtifactId: bot.soulArtifactId,
        memoryArtifactId: bot.memoryArtifactId,
        nextItemSeq: bot.nextItemSeq,
        sealedConfig: bot.sealedConfig,
        configVersion: bot.configVersion,
        createdAt: bot.createdAt.getTime(),
        updatedAt: bot.updatedAt.getTime(),
    };
}

export function serializeBotWatch(watch: BotWatchRowLike) {
    return {
        id: watch.id,
        botId: watch.botId,
        sessionId: watch.sessionId,
        mode: watch.mode,
        manageState: watch.manageState,
        events: Array.isArray(watch.events) ? watch.events : [],
        autoTurnCount: watch.autoTurnCount,
        maxAutoTurns: watch.maxAutoTurns,
        lastEventSeq: watch.lastEventSeq,
        pendingDigest: watch.pendingDigest ?? null,
        scopedDataKey: watch.scopedDataKey,
        createdAt: watch.createdAt.getTime(),
        updatedAt: watch.updatedAt.getTime(),
    };
}

export function serializeBotItem(item: BotItemRowLike) {
    return {
        id: item.id,
        botId: item.botId,
        seq: item.seq,
        status: item.status,
        linkedSessionId: item.linkedSessionId,
        version: item.version,
        sealedBody: item.sealedBody,
        createdAt: item.createdAt.getTime(),
        updatedAt: item.updatedAt.getTime(),
    };
}

export function serializeBotItemEvent(event: BotItemEventRowLike) {
    return {
        id: event.id,
        itemId: event.itemId,
        kind: event.kind,
        authorKind: event.authorKind,
        requestId: event.requestId,
        mailState: event.mailState,
        mailDeliveredAt: event.mailDeliveredAt ? event.mailDeliveredAt.getTime() : null,
        sealedPayload: event.sealedPayload,
        createdAt: event.createdAt.getTime(),
    };
}

export async function emitBotUpdated(params: {
    accountId: string;
    botId: string;
    action: 'created' | 'updated' | 'deleted';
    bot?: unknown;
}): Promise<void> {
    const seq = await allocateUserSeq(params.accountId);
    eventRouter.emitUpdate({
        userId: params.accountId,
        payload: buildBotUpdatedUpdate(
            { botId: params.botId, action: params.action, bot: params.bot },
            seq,
            randomKeyNaked(12),
        ),
        recipientFilter: { type: 'all-user-authenticated-connections' },
    });
}

export async function emitBotWatchUpdated(params: {
    accountId: string;
    botId: string;
    sessionId: string;
    action: 'upserted' | 'deleted';
    watch?: unknown;
}): Promise<void> {
    const seq = await allocateUserSeq(params.accountId);
    eventRouter.emitUpdate({
        userId: params.accountId,
        payload: buildBotWatchUpdatedUpdate(
            {
                botId: params.botId,
                sessionId: params.sessionId,
                action: params.action,
                watch: params.watch,
            },
            seq,
            randomKeyNaked(12),
        ),
        recipientFilter: { type: 'all-user-authenticated-connections' },
    });
}

export async function emitBotItemUpdated(params: {
    accountId: string;
    botId: string;
    itemId: string;
    action: 'created' | 'updated' | 'event';
    item?: unknown;
    event?: unknown;
}): Promise<void> {
    const seq = await allocateUserSeq(params.accountId);
    eventRouter.emitUpdate({
        userId: params.accountId,
        payload: buildBotItemUpdatedUpdate(
            {
                botId: params.botId,
                itemId: params.itemId,
                action: params.action,
                item: params.item,
                event: params.event,
            },
            seq,
            randomKeyNaked(12),
        ),
        recipientFilter: { type: 'all-user-authenticated-connections' },
    });
}

/**
 * Checks if a Bot has an active delivery endpoint connected:
 * either its `hostMachineId` daemon or its `homeSessionId` CLI session.
 */
export function isBotTargetOnline(params: {
    accountId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
}): boolean {
    const connections = eventRouter.getConnections(params.accountId);
    if (!connections || connections.size === 0) {
        return false;
    }
    for (const conn of connections) {
        if (
            params.hostMachineId &&
            conn.connectionType === 'machine-scoped' &&
            conn.machineId === params.hostMachineId
        ) {
            return true;
        }
        if (
            params.homeSessionId &&
            conn.connectionType === 'session-scoped' &&
            conn.sessionId === params.homeSessionId
        ) {
            return true;
        }
    }
    return false;
}

export function emitBotWakeup(params: {
    accountId: string;
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    reason: 'lifecycle' | 'item_event' | 'soft_takeover' | 'manual';
    digests: BotLifecycleDigest[];
    itemEvents?: Array<{ itemId: string; eventId: string; kind: string }>;
}): { delivered: boolean } {
    const payload = buildBotWakeupEphemeral({
        botId: params.botId,
        hostMachineId: params.hostMachineId,
        homeSessionId: params.homeSessionId,
        reason: params.reason,
        digests: params.digests,
        itemEvents: params.itemEvents,
    });

    // Prefer machine-scoped daemon for the bot's host machine; also notify home session if connected.
    let delivered = false;
    if (params.hostMachineId) {
        const stats = eventRouter.emitEphemeral({
            userId: params.accountId,
            payload,
            recipientFilter: { type: 'machine-scoped-only', machineId: params.hostMachineId },
        });
        if (stats.total > 0) {
            delivered = true;
        }
    }
    if (params.homeSessionId) {
        const stats = eventRouter.emitEphemeral({
            userId: params.accountId,
            payload,
            recipientFilter: { type: 'all-interested-in-session', sessionId: params.homeSessionId },
        });
        if (stats.sessionScoped > 0) {
            delivered = true;
        }
    }
    if (!params.hostMachineId && !params.homeSessionId) {
        const stats = eventRouter.emitEphemeral({
            userId: params.accountId,
            payload,
            recipientFilter: { type: 'all-user-authenticated-connections' },
        });
        delivered = stats.total > 0;
    }

    return { delivered };
}

// ============================================================================
// Human Typing Presence Guard (Orca #62404)
// Prevents a Bot from injecting a message while the owner is actively typing.
// ============================================================================

const DEFAULT_TYPING_TTL_MS = 8_000;
const humanTypingExpiryBySession = new Map<string, number>();

export function markHumanTypingInSession(
    sessionId: string,
    nowMs: number = Date.now(),
    ttlMs: number = DEFAULT_TYPING_TTL_MS,
): void {
    humanTypingExpiryBySession.set(sessionId, nowMs + Math.max(500, ttlMs));
}

export function clearHumanTypingInSession(sessionId: string): void {
    humanTypingExpiryBySession.delete(sessionId);
}

export function isHumanTypingInSession(sessionId: string, nowMs: number = Date.now()): boolean {
    const expiresAt = humanTypingExpiryBySession.get(sessionId);
    if (expiresAt === undefined) {
        return false;
    }
    if (nowMs >= expiresAt) {
        humanTypingExpiryBySession.delete(sessionId);
        return false;
    }
    return true;
}

export function __resetHumanTypingForTests(): void {
    humanTypingExpiryBySession.clear();
}
