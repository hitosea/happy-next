import { db } from '@/storage/db';
import { warn } from '@/utils/log';
import type { Prisma } from '@prisma/client';
import type { BotLifecycleDigest } from 'happy-wire';
import {
    clearHumanTypingInSession,
    emitBotWakeup,
    emitBotWatchUpdated,
    serializeBotWatch,
    type BotWatchRowLike,
} from './state';

type SoftTakeoverTx = Pick<typeof db, 'botSessionWatch'> | Prisma.TransactionClient;

export type SoftTakeoverResult = {
    tookOver: boolean;
    watch: BotWatchRowLike | null;
    botMeta?: {
        id: string;
        hostMachineId: string | null;
        homeSessionId: string | null;
    } | null;
};

/**
 * Atomically transitions an active `manage` watch for `sessionId` into `paused_by_human`
 * and resets `autoTurnCount = 0` inside the caller's message-write transaction.
 *
 * Call `notifySoftTakeover` after the transaction commits to broadcast the watch update
 * and deliver a read-only soft-takeover notice to the Bot.
 */
export async function handleHumanMessageSoftTakeover(
    tx: SoftTakeoverTx,
    params: { accountId: string; sessionId: string },
): Promise<SoftTakeoverResult> {
    if (!tx.botSessionWatch?.findFirst) {
        return { tookOver: false, watch: null };
    }

    const activeManageWatch = await tx.botSessionWatch.findFirst({
        where: {
            accountId: params.accountId,
            sessionId: params.sessionId,
            mode: 'manage',
            manageState: 'active',
        },
        include: {
            bot: {
                select: {
                    id: true,
                    hostMachineId: true,
                    homeSessionId: true,
                    status: true,
                },
            },
        },
    });

    if (!activeManageWatch) {
        return { tookOver: false, watch: null };
    }

    const updated = await tx.botSessionWatch.update({
        where: { id: activeManageWatch.id },
        data: {
            manageState: 'paused_by_human',
            autoTurnCount: 0,
        },
    });

    return {
        tookOver: true,
        watch: updated,
        botMeta: activeManageWatch.bot
            ? {
                id: activeManageWatch.bot.id,
                hostMachineId: activeManageWatch.bot.hostMachineId,
                homeSessionId: activeManageWatch.bot.homeSessionId,
            }
            : null,
    };
}

export async function notifySoftTakeover(
    accountId: string,
    result: SoftTakeoverResult,
): Promise<void> {
    if (!result.tookOver || !result.watch) {
        return;
    }

    const watch = result.watch;
    clearHumanTypingInSession(watch.sessionId);

    try {
        await emitBotWatchUpdated({
            accountId,
            botId: watch.botId,
            sessionId: watch.sessionId,
            action: 'upserted',
            watch: serializeBotWatch(watch),
        });

        if (result.botMeta) {
            const digest: BotLifecycleDigest = {
                sessionId: watch.sessionId,
                event: 'turn_complete',
                at: Date.now(),
                seq: watch.lastEventSeq,
                mode: 'manage',
                manageState: 'paused_by_human',
                summaryHint: 'Owner intervened directly in this session; automatic bot replies paused (soft takeover).',
            };
            emitBotWakeup({
                accountId,
                botId: result.botMeta.id,
                hostMachineId: result.botMeta.hostMachineId,
                homeSessionId: result.botMeta.homeSessionId,
                reason: 'soft_takeover',
                digests: [digest],
            });
        }
    } catch (error) {
        warn(
            { module: 'bot-soft-takeover', botId: watch.botId, sessionId: watch.sessionId },
            `Failed to broadcast soft takeover notification: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/**
 * Convenience helper for endpoints that do not already hold an open Prisma transaction
 * around message creation. Never throws so human message sending is never blocked.
 */
export async function triggerHumanMessageSoftTakeover(params: {
    accountId: string;
    sessionId: string;
}): Promise<SoftTakeoverResult> {
    clearHumanTypingInSession(params.sessionId);
    try {
        if (!db.botSessionWatch?.findFirst) {
            return { tookOver: false, watch: null };
        }
        const result = await handleHumanMessageSoftTakeover(db, params);
        if (result.tookOver) {
            await notifySoftTakeover(params.accountId, result);
        }
        return result;
    } catch (error) {
        warn(
            { module: 'bot-soft-takeover', sessionId: params.sessionId },
            `Soft takeover failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`,
        );
        return { tookOver: false, watch: null };
    }
}
