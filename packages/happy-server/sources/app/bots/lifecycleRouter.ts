import { isSessionBusy } from '@/app/presence/sessionTurnRuntime';
import { db } from '@/storage/db';
import { warn } from '@/utils/log';
import { Prisma } from '@prisma/client';
import {
    BOT_FYI_COALESCE_WINDOW_MS,
    type BotLifecycleDigest,
    type BotLifecycleEventType,
    type BotManageState,
    type BotWatchMode,
} from 'happy-wire';
import { emitBotWakeup, isBotTargetOnline } from './state';

export type SessionLifecycleEventInput = {
    accountId: string;
    sessionId: string;
    event: BotLifecycleEventType;
    seq: number;
    /** Orca #62107/#62325: do not fire turn_complete while blocking background subagents/shells are still running */
    hasBlockingBackgroundWork?: boolean;
    /** Orca isSameBotSelfEcho: suppress wakeup if this transition was triggered by the same Bot */
    originBotId?: string | null;
    summaryHint?: string;
    nowMs?: number;
};

export type SessionLifecycleRouteResult = {
    ignoredReason?: 'blocking_background_work' | 'no_watches';
    dispatchedBotIds: string[];
    coalescedBotIds: string[];
    deferredBotIds: string[];
    suppressedBotIds: string[];
};

export type BotWakeupDeliveryParams = {
    accountId: string;
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    reason: 'lifecycle' | 'item_event' | 'soft_takeover' | 'manual';
    digests: BotLifecycleDigest[];
};

export type LifecycleRouterDeps = {
    fyiCoalesceWindowMs: number;
    retryBaseMs: number;
    retryMaxDelayMs: number;
    maxRetries: number;
    isBotOnline: (params: {
        accountId: string;
        hostMachineId: string | null;
        homeSessionId: string | null;
    }) => boolean;
    isBotBusy: (homeSessionId: string | null) => boolean;
    deliverWakeup: (params: BotWakeupDeliveryParams) => Promise<{ delivered: boolean }> | { delivered: boolean };
};

const defaultDeps: LifecycleRouterDeps = {
    fyiCoalesceWindowMs: BOT_FYI_COALESCE_WINDOW_MS,
    retryBaseMs: 1_000,
    retryMaxDelayMs: 30_000,
    maxRetries: 5,
    isBotOnline: isBotTargetOnline,
    isBotBusy: (homeSessionId) => (homeSessionId ? isSessionBusy(homeSessionId) : false),
    deliverWakeup: (params) => emitBotWakeup(params),
};

let activeDeps: LifecycleRouterDeps = { ...defaultDeps };

type PendingBotBuffer = {
    accountId: string;
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    digestsBySessionId: Map<string, { watchId: string; digest: BotLifecycleDigest }>;
    timer: ReturnType<typeof setTimeout> | null;
};

type RetryEntry = {
    accountId: string;
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    digestsBySessionId: Map<string, { watchId: string; digest: BotLifecycleDigest }>;
    attempt: number;
    timer: ReturnType<typeof setTimeout> | null;
};

/** In-memory 2000ms FYI burst coalescing buffers keyed by botId (Orca StructuredMailBurstWait). */
const fyiBuffers = new Map<string, PendingBotBuffer>();

/** Transient delivery failure retry timers keyed by botId (Orca #62074). */
const retryQueues = new Map<string, RetryEntry>();

/** Bots currently held on usage_limit / rate-limit (Orca bot-held-chat-request.ts). */
const usageLimitHoldUntilByBotId = new Map<string, number>();

const HIGH_PRIORITY_EVENTS = new Set<BotLifecycleEventType>([
    'waiting_permission',
    'error',
    'disconnected',
    'usage_limit',
]);

export function isHighPriorityLifecycleEvent(event: BotLifecycleEventType): boolean {
    return HIGH_PRIORITY_EVENTS.has(event);
}

export function markBotUsageLimitHold(botId: string, holdMs: number = 15 * 60_000, nowMs: number = Date.now()): void {
    usageLimitHoldUntilByBotId.set(botId, nowMs + Math.max(1_000, holdMs));
}

export function releaseBotUsageLimitHold(botId: string): void {
    usageLimitHoldUntilByBotId.delete(botId);
}

export function isBotHeldOnUsageLimit(botId: string, nowMs: number = Date.now()): boolean {
    const until = usageLimitHoldUntilByBotId.get(botId);
    if (until === undefined) {
        return false;
    }
    if (nowMs >= until) {
        usageLimitHoldUntilByBotId.delete(botId);
        return false;
    }
    return true;
}

function parseSubscribedEvents(raw: unknown): Set<string> {
    if (!Array.isArray(raw)) {
        return new Set();
    }
    const set = new Set<string>();
    for (const item of raw) {
        if (typeof item === 'string') {
            set.add(item);
        }
    }
    return set;
}

function mergeDigests(
    existing: BotLifecycleDigest | null | undefined,
    incoming: BotLifecycleDigest,
): BotLifecycleDigest {
    if (!existing) {
        return incoming;
    }
    const prevCount = existing.coalescedCount ?? 1;
    const incomingCount = incoming.coalescedCount ?? 1;
    // Preserve high-priority event over an older FYI if incoming is lower priority?
    // Always keep newest seq/timestamp, and preserve high-priority event if incoming is lower priority
    // unless incoming has strictly higher seq & is a newer terminal state.
    const mergedEvent =
        isHighPriorityLifecycleEvent(existing.event) && !isHighPriorityLifecycleEvent(incoming.event)
            ? existing.event
            : incoming.event;
    return {
        ...incoming,
        event: mergedEvent,
        seq: Math.max(existing.seq, incoming.seq),
        at: Math.max(existing.at, incoming.at),
        coalescedCount: prevCount + incomingCount,
    };
}

function asExistingDigest(raw: unknown): BotLifecycleDigest | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const obj = raw as Record<string, unknown>;
    if (
        typeof obj.sessionId === 'string' &&
        typeof obj.event === 'string' &&
        typeof obj.at === 'number' &&
        typeof obj.seq === 'number' &&
        typeof obj.mode === 'string' &&
        typeof obj.manageState === 'string'
    ) {
        return obj as unknown as BotLifecycleDigest;
    }
    return null;
}

async function persistPendingDigest(watchId: string, existingRaw: unknown, incoming: BotLifecycleDigest): Promise<BotLifecycleDigest> {
    const merged = mergeDigests(asExistingDigest(existingRaw), incoming);
    if (db.botSessionWatch?.update) {
        await db.botSessionWatch.update({
            where: { id: watchId },
            data: {
                pendingDigest: merged as unknown as Prisma.InputJsonValue,
            },
        });
    }
    return merged;
}

async function clearPersistedPendingDigests(
    entries: Array<{ watchId: string; digest: BotLifecycleDigest }>,
): Promise<void> {
    if (!db.botSessionWatch?.update) {
        return;
    }
    await Promise.all(
        entries.map(({ watchId, digest }) =>
            db.botSessionWatch.update({
                where: { id: watchId },
                data: {
                    pendingDigest: Prisma.DbNull,
                    lastEventSeq: digest.seq,
                },
            }).catch((error) => {
                warn(
                    { module: 'bot-lifecycle-router', watchId },
                    `Failed to clear pendingDigest: ${error instanceof Error ? error.message : String(error)}`,
                );
            }),
        ),
    );
}

function scheduleTransientRetry(params: {
    accountId: string;
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    entries: Array<{ watchId: string; digest: BotLifecycleDigest }>;
}): void {
    const existing = retryQueues.get(params.botId);
    const digestsBySessionId = existing?.digestsBySessionId ?? new Map<string, { watchId: string; digest: BotLifecycleDigest }>();

    for (const entry of params.entries) {
        const prev = digestsBySessionId.get(entry.digest.sessionId);
        digestsBySessionId.set(entry.digest.sessionId, {
            watchId: entry.watchId,
            digest: mergeDigests(prev?.digest, entry.digest),
        });
    }

    const nextAttempt = (existing?.attempt ?? 0) + 1;
    if (nextAttempt > activeDeps.maxRetries) {
        if (existing?.timer) {
            clearTimeout(existing.timer);
        }
        retryQueues.delete(params.botId);
        return;
    }

    if (existing?.timer) {
        clearTimeout(existing.timer);
    }

    const delayMs = Math.min(
        activeDeps.retryBaseMs * Math.pow(2, nextAttempt - 1),
        activeDeps.retryMaxDelayMs,
    );

    const retryEntry: RetryEntry = {
        accountId: params.accountId,
        botId: params.botId,
        hostMachineId: params.hostMachineId,
        homeSessionId: params.homeSessionId,
        digestsBySessionId,
        attempt: nextAttempt,
        timer: setTimeout(() => {
            void executeRetry(params.botId);
        }, delayMs),
    };
    retryQueues.set(params.botId, retryEntry);
}

async function executeRetry(botId: string): Promise<void> {
    const entry = retryQueues.get(botId);
    if (!entry) {
        return;
    }
    entry.timer = null;

    if (isBotHeldOnUsageLimit(botId)) {
        retryQueues.delete(botId);
        return;
    }

    const items = Array.from(entry.digestsBySessionId.values());
    const digests = items.map((item) => item.digest);

    try {
        const result = await activeDeps.deliverWakeup({
            accountId: entry.accountId,
            botId: entry.botId,
            hostMachineId: entry.hostMachineId,
            homeSessionId: entry.homeSessionId,
            reason: 'lifecycle',
            digests,
        });
        if (result.delivered) {
            retryQueues.delete(botId);
            await clearPersistedPendingDigests(items);
            return;
        }
    } catch (error) {
        warn(
            { module: 'bot-lifecycle-router', botId, attempt: entry.attempt },
            `Transient wakeup retry failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    scheduleTransientRetry({
        accountId: entry.accountId,
        botId: entry.botId,
        hostMachineId: entry.hostMachineId,
        homeSessionId: entry.homeSessionId,
        entries: items,
    });
}

async function deliverOrRetry(params: {
    accountId: string;
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    entries: Array<{ watchId: string; digest: BotLifecycleDigest; existingPendingDigest?: unknown }>;
}): Promise<boolean> {
    if (params.entries.length === 0) {
        return true;
    }
    const digests = params.entries.map((entry) => entry.digest);

    try {
        const result = await activeDeps.deliverWakeup({
            accountId: params.accountId,
            botId: params.botId,
            hostMachineId: params.hostMachineId,
            homeSessionId: params.homeSessionId,
            reason: 'lifecycle',
            digests,
        });
        if (result.delivered) {
            const existingRetry = retryQueues.get(params.botId);
            if (existingRetry?.timer) {
                clearTimeout(existingRetry.timer);
            }
            retryQueues.delete(params.botId);
            await clearPersistedPendingDigests(params.entries);
            return true;
        }
    } catch (error) {
        warn(
            { module: 'bot-lifecycle-router', botId: params.botId },
            `Bot wakeup delivery failed, scheduling retry: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    // Persist pendingDigest for durability and schedule exponential backoff retry
    await Promise.all(
        params.entries.map((entry) =>
            persistPendingDigest(entry.watchId, entry.existingPendingDigest, entry.digest),
        ),
    );
    scheduleTransientRetry({
        accountId: params.accountId,
        botId: params.botId,
        hostMachineId: params.hostMachineId,
        homeSessionId: params.homeSessionId,
        entries: params.entries.map(({ watchId, digest }) => ({ watchId, digest })),
    });
    return false;
}

export async function flushBotWakeupNow(botId: string): Promise<boolean> {
    const buffer = fyiBuffers.get(botId);
    if (!buffer) {
        return false;
    }
    if (buffer.timer) {
        clearTimeout(buffer.timer);
        buffer.timer = null;
    }
    fyiBuffers.delete(botId);

    const entries = Array.from(buffer.digestsBySessionId.values());
    return deliverOrRetry({
        accountId: buffer.accountId,
        botId: buffer.botId,
        hostMachineId: buffer.hostMachineId,
        homeSessionId: buffer.homeSessionId,
        entries,
    });
}

function enqueueFyiBurst(params: {
    accountId: string;
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    watchId: string;
    digest: BotLifecycleDigest;
}): void {
    let buffer = fyiBuffers.get(params.botId);
    if (!buffer) {
        buffer = {
            accountId: params.accountId,
            botId: params.botId,
            hostMachineId: params.hostMachineId,
            homeSessionId: params.homeSessionId,
            digestsBySessionId: new Map(),
            timer: null,
        };
        fyiBuffers.set(params.botId, buffer);
    } else {
        buffer.hostMachineId = params.hostMachineId;
        buffer.homeSessionId = params.homeSessionId;
    }

    const prev = buffer.digestsBySessionId.get(params.digest.sessionId);
    buffer.digestsBySessionId.set(params.digest.sessionId, {
        watchId: params.watchId,
        digest: mergeDigests(prev?.digest, params.digest),
    });

    if (!buffer.timer) {
        buffer.timer = setTimeout(() => {
            void flushBotWakeupNow(params.botId);
        }, activeDeps.fyiCoalesceWindowMs);
    }
}

/**
 * Unified entry point for all session lifecycle transitions.
 */
export async function onSessionLifecycleEvent(
    input: SessionLifecycleEventInput,
): Promise<SessionLifecycleRouteResult> {
    const nowMs = input.nowMs ?? Date.now();

    // Guard 1 (Orca #62107/#62325): ignore turn_complete while blocking background subagents/shells remain active.
    if (input.event === 'turn_complete' && input.hasBlockingBackgroundWork) {
        return {
            ignoredReason: 'blocking_background_work',
            dispatchedBotIds: [],
            coalescedBotIds: [],
            deferredBotIds: [],
            suppressedBotIds: [],
        };
    }

    if (!db.botSessionWatch?.findMany) {
        return {
            ignoredReason: 'no_watches',
            dispatchedBotIds: [],
            coalescedBotIds: [],
            deferredBotIds: [],
            suppressedBotIds: [],
        };
    }

    // If a Bot's own homeSession hits usage_limit, place that Bot on hold automatically.
    if (input.event === 'usage_limit' && db.bot?.findFirst) {
        const homeBot = await db.bot.findFirst({
            where: { accountId: input.accountId, homeSessionId: input.sessionId },
            select: { id: true },
        });
        if (homeBot) {
            markBotUsageLimitHold(homeBot.id, 15 * 60_000, nowMs);
        }
    }

    const watches = await db.botSessionWatch.findMany({
        where: {
            accountId: input.accountId,
            sessionId: input.sessionId,
        },
        include: {
            bot: {
                select: {
                    id: true,
                    status: true,
                    hostMachineId: true,
                    homeSessionId: true,
                },
            },
        },
    });

    if (watches.length === 0) {
        return {
            ignoredReason: 'no_watches',
            dispatchedBotIds: [],
            coalescedBotIds: [],
            deferredBotIds: [],
            suppressedBotIds: [],
        };
    }

    const dispatchedBotIds: string[] = [];
    const coalescedBotIds: string[] = [];
    const deferredBotIds: string[] = [];
    const suppressedBotIds: string[] = [];

    for (const watch of watches) {
        const bot = watch.bot;
        if (!bot || bot.status !== 'active') {
            suppressedBotIds.push(watch.botId);
            continue;
        }

        // Guard 2: Self-echo suppression (Orca isSameBotSelfEcho)
        if (input.originBotId && input.originBotId === watch.botId) {
            suppressedBotIds.push(watch.botId);
            continue;
        }

        // Guard 3: Event subscription filter
        const subscribed = parseSubscribedEvents(watch.events);
        if (!subscribed.has(input.event)) {
            suppressedBotIds.push(watch.botId);
            continue;
        }

        // Guard 4: Soft takeover pauses autonomous management wakeups; observe watches remain read-only.
        if (watch.mode === 'manage' && watch.manageState === 'paused_by_human') {
            suppressedBotIds.push(watch.botId);
            continue;
        }

        const digest: BotLifecycleDigest = {
            sessionId: input.sessionId,
            event: input.event,
            at: nowMs,
            seq: input.seq,
            mode: watch.mode as BotWatchMode,
            manageState: watch.manageState as BotManageState,
            ...(input.summaryHint ? { summaryHint: input.summaryHint.slice(0, 240) } : {}),
        };

        const online = activeDeps.isBotOnline({
            accountId: input.accountId,
            hostMachineId: bot.hostMachineId,
            homeSessionId: bot.homeSessionId,
        });
        const busy = activeDeps.isBotBusy(bot.homeSessionId);
        const held = isBotHeldOnUsageLimit(bot.id, nowMs);

        // Offline / busy / usage_limit hold: coalesce into watch.pendingDigest (overwrite per (botId, sessionId))
        if (!online || busy || held) {
            await persistPendingDigest(watch.id, watch.pendingDigest, digest);
            deferredBotIds.push(bot.id);
            continue;
        }

        if (isHighPriorityLifecycleEvent(input.event)) {
            // High-priority event: cancel pending FYI window and deliver everything together immediately!
            const entries: Array<{ watchId: string; digest: BotLifecycleDigest; existingPendingDigest?: unknown }> = [];
            const buffered = fyiBuffers.get(bot.id);
            if (buffered) {
                if (buffered.timer) {
                    clearTimeout(buffered.timer);
                    buffered.timer = null;
                }
                fyiBuffers.delete(bot.id);
                for (const item of buffered.digestsBySessionId.values()) {
                    if (item.digest.sessionId !== digest.sessionId) {
                        entries.push(item);
                    } else {
                        entries.push({
                            watchId: watch.id,
                            digest: mergeDigests(item.digest, digest),
                            existingPendingDigest: watch.pendingDigest,
                        });
                    }
                }
            }
            if (!entries.some((e) => e.digest.sessionId === digest.sessionId)) {
                entries.push({
                    watchId: watch.id,
                    digest,
                    existingPendingDigest: watch.pendingDigest,
                });
            }

            await deliverOrRetry({
                accountId: input.accountId,
                botId: bot.id,
                hostMachineId: bot.hostMachineId,
                homeSessionId: bot.homeSessionId,
                entries,
            });
            dispatchedBotIds.push(bot.id);
        } else {
            // Normal FYI (turn_complete): coalesce over 2000ms window
            enqueueFyiBurst({
                accountId: input.accountId,
                botId: bot.id,
                hostMachineId: bot.hostMachineId,
                homeSessionId: bot.homeSessionId,
                watchId: watch.id,
                digest,
            });
            coalescedBotIds.push(bot.id);
        }
    }

    return {
        dispatchedBotIds,
        coalescedBotIds,
        deferredBotIds,
        suppressedBotIds,
    };
}

/**
 * Drains persisted `pendingDigest` rows for active bots hosted on `machineId` when the
 * machine reconnects or recovers from usage-limit hold.
 */
export async function flushPendingDigestsForMachine(
    accountId: string,
    machineId: string,
    nowMs: number = Date.now(),
): Promise<{ flushedBotIds: string[] }> {
    if (!db.bot?.findMany) {
        return { flushedBotIds: [] };
    }

    const bots = await db.bot.findMany({
        where: {
            accountId,
            hostMachineId: machineId,
            status: 'active',
        },
        include: {
            watches: {
                where: {
                    pendingDigest: { not: Prisma.DbNull },
                },
            },
        },
    });

    const flushedBotIds: string[] = [];

    for (const bot of bots) {
        if (bot.watches.length === 0) {
            continue;
        }
        if (isBotHeldOnUsageLimit(bot.id, nowMs) || activeDeps.isBotBusy(bot.homeSessionId)) {
            continue;
        }

        const entries: Array<{ watchId: string; digest: BotLifecycleDigest; existingPendingDigest?: unknown }> = [];
        for (const watch of bot.watches) {
            const parsed = asExistingDigest(watch.pendingDigest);
            if (!parsed) {
                continue;
            }
            if (watch.mode === 'manage' && watch.manageState === 'paused_by_human') {
                continue;
            }
            entries.push({
                watchId: watch.id,
                digest: parsed,
                existingPendingDigest: watch.pendingDigest,
            });
        }

        if (entries.length === 0) {
            continue;
        }

        const ok = await deliverOrRetry({
            accountId,
            botId: bot.id,
            hostMachineId: bot.hostMachineId,
            homeSessionId: bot.homeSessionId,
            entries,
        });
        if (ok) {
            flushedBotIds.push(bot.id);
        }
    }

    return { flushedBotIds };
}

export function configureLifecycleRouterForTests(overrides: Partial<LifecycleRouterDeps>): void {
    activeDeps = { ...activeDeps, ...overrides };
}

export function __resetLifecycleRouterForTests(overrides?: Partial<LifecycleRouterDeps>): void {
    for (const buffer of fyiBuffers.values()) {
        if (buffer.timer) {
            clearTimeout(buffer.timer);
        }
    }
    fyiBuffers.clear();

    for (const entry of retryQueues.values()) {
        if (entry.timer) {
            clearTimeout(entry.timer);
        }
    }
    retryQueues.clear();

    usageLimitHoldUntilByBotId.clear();
    activeDeps = { ...defaultDeps, ...(overrides ?? {}) };
}
