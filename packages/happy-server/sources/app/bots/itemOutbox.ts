import { db } from '@/storage/db';
import { warn } from '@/utils/log';
import { stripMarkdownForPush } from 'happy-wire';
import { emitBotWakeup, isBotTargetOnline } from './state';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const OPPO_PUSH_CATEGORY = 'TODO';
const MAX_PUSH_DEVICES = 100;
export const BOT_ASK_PUSH_CATEGORY = 'happy.bot_ask';

function rejectUnlessOk(response: Response): void {
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
}

export type BotOutboxDeps = {
    isBotOnline: typeof isBotTargetOnline;
    deliverWakeup: typeof emitBotWakeup;
};

const defaultOutboxDeps: BotOutboxDeps = {
    isBotOnline: isBotTargetOnline,
    deliverWakeup: emitBotWakeup,
};

let activeOutboxDeps: BotOutboxDeps = { ...defaultOutboxDeps };

/**
 * Best-effort server-side push notification for Bot items (`needs_you` asks, circuit-breaker alerts).
 * Automatically strips Markdown syntax via `stripMarkdownForPush` (Orca #62099 / #62240)
 * so lock-screen and Apple Watch previews display clean, readable sentences.
 */
export async function sendBotPushNotification(params: {
    accountId: string;
    botId: string;
    itemId?: string | null;
    askEventId?: string | null;
    sessionId?: string | null;
    homeSessionId?: string | null;
    title: string;
    body: string;
    kind: 'bot_ask' | 'bot_circuit_breaker' | 'bot_alert';
}): Promise<void> {
    try {
        if (!db.accountPushToken?.findMany) {
            return;
        }
        const tokens = await db.accountPushToken.findMany({
            where: { accountId: params.accountId },
            orderBy: { updatedAt: 'desc' },
            take: MAX_PUSH_DEVICES,
            select: { token: true, provider: true },
        });
        if (!tokens || tokens.length === 0) {
            return;
        }

        const cleanTitle = stripMarkdownForPush(params.title, 80) || 'Happy Bot';
        const cleanBody = stripMarkdownForPush(params.body, 200) || 'A bot needs your attention.';
        const category = params.kind === 'bot_ask' ? BOT_ASK_PUSH_CATEGORY : undefined;
        const data: Record<string, unknown> = {
            type: params.kind,
            botId: params.botId,
            ...(params.itemId ? { itemId: params.itemId } : {}),
            ...(params.askEventId ? { askEventId: params.askEventId } : {}),
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
            ...(params.homeSessionId ? { homeSessionId: params.homeSessionId } : {}),
        };

        const expoTokens = tokens.filter((t) => t.provider === 'expo').map((t) => t.token);
        const dooPushTokens = tokens.filter((t) => t.provider === 'doopush').map((t) => t.token);

        const deliveries: Promise<unknown>[] = [];

        if (expoTokens.length > 0) {
            deliveries.push(
                fetch(EXPO_PUSH_URL, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json',
                    },
                    signal: AbortSignal.timeout(10_000),
                    body: JSON.stringify(
                        expoTokens.map((to) => ({
                            to,
                            title: cleanTitle,
                            body: cleanBody,
                            sound: 'default',
                            ...(category ? { categoryId: category } : {}),
                            data,
                        })),
                    ),
                }).then(rejectUnlessOk).catch((error) => {
                    warn(
                        { module: 'bot-item-outbox', botId: params.botId, itemId: params.itemId },
                        `Expo push failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }),
            );
        }

        const appId = process.env.DOOPUSH_APP_ID?.trim();
        const appSecret = process.env.DOOPUSH_APP_SECRET?.trim();
        if (dooPushTokens.length > 0 && appId && appSecret) {
            const baseURL = (process.env.DOOPUSH_BASE_URL?.trim() || 'https://doopush.com/api/v1').replace(/\/+$/, '');
            deliveries.push(
                fetch(`${baseURL}/apps/${encodeURIComponent(appId)}/push/batch`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${appSecret}`,
                    },
                    signal: AbortSignal.timeout(10_000),
                    body: JSON.stringify({
                        title: cleanTitle,
                        content: cleanBody,
                        device_ids: dooPushTokens,
                        payload: {
                            action: 'open_page',
                            data: JSON.stringify(data),
                            oppo: { category: OPPO_PUSH_CATEGORY },
                            ...(category ? { apns: { category } } : {}),
                        },
                    }),
                }).then(rejectUnlessOk).catch((error) => {
                    warn(
                        { module: 'bot-item-outbox', botId: params.botId, itemId: params.itemId },
                        `DooPush failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }),
            );
        }

        if (deliveries.length > 0) {
            await Promise.all(deliveries);
        }
    } catch (error) {
        warn(
            { module: 'bot-item-outbox', botId: params.botId, itemId: params.itemId },
            `Failed to send bot push: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/**
 * Transactional Outbox consumer for a single `BotItemEvent(mailState='owed')` (Orca bot-item-owed-mail.ts).
 * Leaves `mailState='owed'` if the Bot is offline or delivery fails so retries are lossless & idempotent.
 */
export async function deliverOwedBotItemEvent(eventId: string): Promise<{ delivered: boolean }> {
    if (!db.botItemEvent?.findUnique) {
        return { delivered: false };
    }

    const event = await db.botItemEvent.findUnique({
        where: { id: eventId },
        include: {
            item: {
                include: {
                    bot: {
                        select: {
                            id: true,
                            accountId: true,
                            status: true,
                            hostMachineId: true,
                            homeSessionId: true,
                        },
                    },
                },
            },
        },
    });

    if (!event || event.mailState !== 'owed') {
        return { delivered: false };
    }

    const bot = event.item?.bot;
    if (!bot || bot.status !== 'active') {
        return { delivered: false };
    }

    const online = activeOutboxDeps.isBotOnline({
        accountId: bot.accountId,
        hostMachineId: bot.hostMachineId,
        homeSessionId: bot.homeSessionId,
    });
    if (!online) {
        return { delivered: false };
    }

    const wakeup = activeOutboxDeps.deliverWakeup({
        accountId: bot.accountId,
        botId: bot.id,
        hostMachineId: bot.hostMachineId,
        homeSessionId: bot.homeSessionId,
        reason: 'item_event',
        digests: [],
        itemEvents: [
            {
                itemId: event.itemId,
                eventId: event.id,
                kind: event.kind,
            },
        ],
    });

    if (!wakeup.delivered) {
        return { delivered: false };
    }

    // Idempotent CAS update: only transition owed -> sent once
    const updated = await db.botItemEvent.updateMany({
        where: {
            id: event.id,
            mailState: 'owed',
        },
        data: {
            mailState: 'sent',
            mailDeliveredAt: new Date(),
        },
    });

    return { delivered: updated.count > 0 };
}

/**
 * Drains pending `mailState = 'owed'` item events for an account / bot / host machine.
 * Safe to invoke on machine reconnect or periodic sweep.
 */
export async function drainOwedBotItemEvents(params: {
    accountId?: string;
    botId?: string;
    hostMachineId?: string;
    limit?: number;
} = {}): Promise<{ deliveredCount: number; attemptedCount: number }> {
    if (!db.botItemEvent?.findMany) {
        return { deliveredCount: 0, attemptedCount: 0 };
    }

    const events = await db.botItemEvent.findMany({
        where: {
            mailState: 'owed',
            ...(params.accountId ? { accountId: params.accountId } : {}),
            ...(params.botId || params.hostMachineId
                ? {
                    item: {
                        ...(params.botId ? { botId: params.botId } : {}),
                        ...(params.hostMachineId ? { bot: { hostMachineId: params.hostMachineId } } : {}),
                    },
                }
                : {}),
        },
        orderBy: { createdAt: 'asc' },
        take: params.limit ?? 50,
        select: { id: true },
    });

    let deliveredCount = 0;
    for (const row of events) {
        const res = await deliverOwedBotItemEvent(row.id);
        if (res.delivered) {
            deliveredCount += 1;
        }
    }

    return { deliveredCount, attemptedCount: events.length };
}

export function __resetBotOutboxForTests(overrides?: Partial<BotOutboxDeps>): void {
    activeOutboxDeps = { ...defaultOutboxDeps, ...(overrides ?? {}) };
}
