import { db } from '@/storage/db';
import type { Prisma } from '@prisma/client';

export type WatchCycleErrorCode = 'SELF_WATCH_FORBIDDEN' | 'WATCH_CYCLE_DETECTED';

export class WatchCycleError extends Error {
    readonly code: WatchCycleErrorCode;
    readonly cyclePath?: string[];

    constructor(code: WatchCycleErrorCode, message: string, cyclePath?: string[]) {
        super(message);
        this.name = 'WatchCycleError';
        this.code = code;
        this.cyclePath = cyclePath;
    }
}

export type BotGraphNode = {
    id: string;
    homeSessionId: string | null;
};

export type BotWatchGraphEdge = {
    botId: string;
    sessionId: string;
};

export type WatchCycleCheckResult =
    | { ok: true }
    | { ok: false; code: WatchCycleErrorCode; message: string; cyclePath?: string[] };

/**
 * Pure graph validator for Bot watch assignments:
 * 1. Forbids a Bot from watching its own `homeSessionId`.
 * 2. Performs directed DFS cycle detection across all Bots & BotSessionWatches
 *    for the account so `Bot A -> Bot B -> ... -> Bot A` is impossible.
 */
export function detectWatchCycle(params: {
    bots: readonly BotGraphNode[];
    watches: readonly BotWatchGraphEdge[];
    proposed: { botId: string; sessionId: string };
}): WatchCycleCheckResult {
    const { bots, watches, proposed } = params;

    const botById = new Map<string, BotGraphNode>();
    const botIdByHomeSessionId = new Map<string, string>();
    for (const bot of bots) {
        botById.set(bot.id, bot);
        if (bot.homeSessionId) {
            botIdByHomeSessionId.set(bot.homeSessionId, bot.id);
        }
    }

    const sourceBot = botById.get(proposed.botId);
    if (sourceBot?.homeSessionId && sourceBot.homeSessionId === proposed.sessionId) {
        return {
            ok: false,
            code: 'SELF_WATCH_FORBIDDEN',
            message: 'A bot cannot watch its own home session',
            cyclePath: [proposed.botId, proposed.botId],
        };
    }

    const targetBotId = botIdByHomeSessionId.get(proposed.sessionId);
    if (!targetBotId) {
        // Watching a regular (non-bot) session cannot form a Bot-to-Bot cycle.
        return { ok: true };
    }
    if (targetBotId === proposed.botId) {
        return {
            ok: false,
            code: 'SELF_WATCH_FORBIDDEN',
            message: 'A bot cannot watch its own home session',
            cyclePath: [proposed.botId, proposed.botId],
        };
    }

    // Build directed adjacency: watcherBotId -> set of watched Bot IDs
    const adj = new Map<string, Set<string>>();
    for (const watch of watches) {
        const watchedBotId = botIdByHomeSessionId.get(watch.sessionId);
        if (!watchedBotId) {
            continue;
        }
        let targets = adj.get(watch.botId);
        if (!targets) {
            targets = new Set();
            adj.set(watch.botId, targets);
        }
        targets.add(watchedBotId);
    }

    // Check if adding proposed.botId -> targetBotId creates a path from targetBotId back to proposed.botId
    const visited = new Set<string>();
    const stack: Array<{ node: string; path: string[] }> = [
        { node: targetBotId, path: [proposed.botId, targetBotId] },
    ];

    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.node === proposed.botId) {
            return {
                ok: false,
                code: 'WATCH_CYCLE_DETECTED',
                message: `Watching session ${proposed.sessionId} would create a bot watch cycle`,
                cyclePath: current.path,
            };
        }
        if (visited.has(current.node)) {
            continue;
        }
        visited.add(current.node);

        const nextTargets = adj.get(current.node);
        if (!nextTargets) {
            continue;
        }
        for (const nextBotId of nextTargets) {
            if (nextBotId === proposed.botId) {
                return {
                    ok: false,
                    code: 'WATCH_CYCLE_DETECTED',
                    message: `Watching session ${proposed.sessionId} would create a bot watch cycle`,
                    cyclePath: [...current.path, nextBotId],
                };
            }
            if (!visited.has(nextBotId)) {
                stack.push({ node: nextBotId, path: [...current.path, nextBotId] });
            }
        }
    }

    return { ok: true };
}

type WatchCycleDbClient = Pick<typeof db, 'bot' | 'botSessionWatch'> | Prisma.TransactionClient;

export async function assertNoWatchCycle(
    client: WatchCycleDbClient,
    params: { accountId: string; botId: string; sessionId: string },
): Promise<void> {
    const [bots, watches] = await Promise.all([
        client.bot.findMany({
            where: { accountId: params.accountId },
            select: { id: true, homeSessionId: true },
        }),
        client.botSessionWatch.findMany({
            where: { accountId: params.accountId },
            select: { botId: true, sessionId: true },
        }),
    ]);

    const result = detectWatchCycle({
        bots,
        watches,
        proposed: { botId: params.botId, sessionId: params.sessionId },
    });

    if (!result.ok) {
        throw new WatchCycleError(result.code, result.message, result.cyclePath);
    }
}
