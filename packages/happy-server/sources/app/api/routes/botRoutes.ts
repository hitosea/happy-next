import {
    deliverOwedBotItemEvent,
    drainOwedBotItemEvents,
    sendBotPushNotification,
} from '@/app/bots/itemOutbox';
import {
    emitBotItemUpdated,
    emitBotUpdated,
    emitBotWatchUpdated,
    isHumanTypingInSession,
    serializeBot,
    serializeBotItem,
    serializeBotItemEvent,
    serializeBotWatch,
} from '@/app/bots/state';
import { assertNoWatchCycle, WatchCycleError } from '@/app/bots/watchCycleGuard';
import { markDispatched } from '@/app/presence/sessionTurnRuntime';
import { dispatchSessionMessage } from '@/app/session/sessionMessageDispatch';
import { db } from '@/storage/db';
import { Prisma } from '@prisma/client';
import {
    BOT_DEFAULT_MAX_AUTO_TURNS,
    BOT_DEFAULT_WATCH_EVENTS,
    BotAgentFlavorSchema,
    BotItemEventAuthorSchema,
    BotItemEventKindSchema,
    BotItemStatusSchema,
    BotLifecycleEventTypeSchema,
    BotScopeModeSchema,
    BotSealedStringSchema,
    BotStatusSchema,
    BotWatchModeSchema,
} from 'happy-wire';
import { z } from 'zod';
import { type Fastify } from '../types';

const slugSchema = z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-_]*$/, 'Slug must be lowercase alphanumeric with hyphens/underscores');

const createBotBodySchema = z.object({
    slug: slugSchema,
    hostMachineId: z.string().min(1).nullable().optional(),
    defaultAgent: BotAgentFlavorSchema.default('claude'),
    scopeMode: BotScopeModeSchema.default('global'),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    homeSessionId: z.string().min(1).nullable().optional(),
    soulArtifactId: z.string().min(1).nullable().optional(),
    memoryArtifactId: z.string().min(1).nullable().optional(),
    sealedConfig: BotSealedStringSchema,
});

const patchBotBodySchema = z.object({
    hostMachineId: z.string().min(1).nullable().optional(),
    defaultAgent: BotAgentFlavorSchema.optional(),
    scopeMode: BotScopeModeSchema.optional(),
    status: BotStatusSchema.optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    homeSessionId: z.string().min(1).nullable().optional(),
    soulArtifactId: z.string().min(1).nullable().optional(),
    memoryArtifactId: z.string().min(1).nullable().optional(),
    sealedConfig: BotSealedStringSchema.optional(),
    expectedConfigVersion: z.number().int().min(1).optional(),
});

const upsertWatchBodySchema = z.object({
    mode: BotWatchModeSchema.default('observe'),
    events: z.array(BotLifecycleEventTypeSchema).min(1).max(10).optional(),
    maxAutoTurns: z.number().int().min(1).max(50).optional(),
    scopedDataKey: BotSealedStringSchema.nullable().optional(),
    /** When true, transfers an existing manage lease from another Bot to this Bot (demoting the old lease to observe). */
    forceTransfer: z.boolean().optional().default(false),
});

const createItemBodySchema = z.object({
    status: BotItemStatusSchema.default('working'),
    linkedSessionId: z.string().min(1).nullable().optional(),
    sealedBody: BotSealedStringSchema,
});

const patchItemBodySchema = z.object({
    status: BotItemStatusSchema.optional(),
    linkedSessionId: z.string().min(1).nullable().optional(),
    sealedBody: BotSealedStringSchema.optional(),
    expectedVersion: z.number().int().min(1).optional(),
});

const createItemEventBodySchema = z.object({
    kind: BotItemEventKindSchema,
    authorKind: BotItemEventAuthorSchema,
    requestId: z.string().min(1).max(128).optional(),
    sealedPayload: BotSealedStringSchema,
    /** Optional non-sensitive preview used strictly for lock-screen / watch push formatting (Markdown stripped). */
    pushPreview: z
        .object({
            title: z.string().max(120).optional(),
            body: z.string().max(400),
        })
        .optional(),
});

const setSessionBotKeyBodySchema = z.object({
    botDataKey: BotSealedStringSchema.nullable(),
});

const batchSessionBotKeysBodySchema = z.object({
    entries: z
        .array(
            z.object({
                sessionId: z.string().min(1),
                botDataKey: BotSealedStringSchema,
            }),
        )
        .min(1)
        .max(500),
});

const botSendSessionMessageBodySchema = z.object({
    content: z.string().min(1),
    localId: z.string().min(1).max(128),
    trackCliDelivery: z.boolean().optional().default(false),
});

function isPrismaUniqueError(error: unknown): boolean {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function summarizeItemCounts(items: Array<{ status: string }>) {
    const counts = { needs_you: 0, working: 0, waiting: 0, done: 0 };
    for (const item of items) {
        if (item.status === 'needs_you') counts.needs_you += 1;
        else if (item.status === 'working') counts.working += 1;
        else if (item.status === 'waiting') counts.waiting += 1;
        else if (item.status === 'done') counts.done += 1;
    }
    return counts;
}

export function botRoutes(app: Fastify) {
    // =========================================================================
    // Bot CRUD & Host Machine Migration
    // =========================================================================

    app.get('/v1/bots', {
        preHandler: app.authenticate,
        schema: {
            querystring: z
                .object({
                    includeArchived: z.coerce.boolean().optional().default(false),
                })
                .optional(),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const includeArchived = request.query?.includeArchived ?? false;

        const bots = await db.bot.findMany({
            where: {
                accountId: userId,
                ...(includeArchived ? {} : { status: { not: 'archived' } }),
            },
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
            include: {
                watches: {
                    orderBy: { updatedAt: 'desc' },
                },
                items: {
                    select: { status: true },
                },
            },
        });

        return reply.send({
            bots: bots.map((bot) => ({
                ...serializeBot(bot),
                watches: bot.watches.map(serializeBotWatch),
                itemCounts: summarizeItemCounts(bot.items),
            })),
        });
    });

    app.get('/v1/bots/:botId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ botId: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId } = request.params;

        const bot = await db.bot.findFirst({
            where: { id: botId, accountId: userId },
            include: {
                watches: { orderBy: { updatedAt: 'desc' } },
                items: { select: { status: true } },
            },
        });
        if (!bot) {
            return reply.code(404).send({ error: 'Bot not found' });
        }

        return reply.send({
            bot: {
                ...serializeBot(bot),
                watches: bot.watches.map(serializeBotWatch),
                itemCounts: summarizeItemCounts(bot.items),
            },
        });
    });

    app.post('/v1/bots', {
        preHandler: app.authenticate,
        schema: {
            body: createBotBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const body = request.body;

        if (body.hostMachineId) {
            const machine = await db.machine.findFirst({
                where: { id: body.hostMachineId, accountId: userId },
                select: { id: true },
            });
            if (!machine) {
                return reply.code(404).send({ error: 'Host machine not found' });
            }
        }

        if (body.homeSessionId) {
            const session = await db.session.findFirst({
                where: { id: body.homeSessionId, accountId: userId },
                select: { id: true },
            });
            if (!session) {
                return reply.code(404).send({ error: 'Home session not found' });
            }
        }

        try {
            const bot = await db.bot.create({
                data: {
                    accountId: userId,
                    slug: body.slug,
                    hostMachineId: body.hostMachineId ?? null,
                    defaultAgent: body.defaultAgent,
                    scopeMode: body.scopeMode,
                    sortOrder: body.sortOrder ?? 0,
                    homeSessionId: body.homeSessionId ?? null,
                    soulArtifactId: body.soulArtifactId ?? null,
                    memoryArtifactId: body.memoryArtifactId ?? null,
                    sealedConfig: body.sealedConfig,
                },
            });

            const serialized = serializeBot(bot);
            await emitBotUpdated({
                accountId: userId,
                botId: bot.id,
                action: 'created',
                bot: serialized,
            });

            return reply.code(201).send({ bot: serialized });
        } catch (error) {
            if (isPrismaUniqueError(error)) {
                return reply.code(409).send({ error: 'Bot slug already exists', code: 'SLUG_CONFLICT' });
            }
            throw error;
        }
    });

    app.patch('/v1/bots/:botId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ botId: z.string().min(1) }),
            body: patchBotBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId } = request.params;
        const body = request.body;

        const existing = await db.bot.findFirst({
            where: { id: botId, accountId: userId },
        });
        if (!existing) {
            return reply.code(404).send({ error: 'Bot not found' });
        }

        if (body.expectedConfigVersion !== undefined && existing.configVersion !== body.expectedConfigVersion) {
            return reply.code(409).send({
                error: 'Bot config version mismatch',
                code: 'VERSION_MISMATCH',
                configVersion: existing.configVersion,
            });
        }

        if (body.hostMachineId) {
            const machine = await db.machine.findFirst({
                where: { id: body.hostMachineId, accountId: userId },
                select: { id: true },
            });
            if (!machine) {
                return reply.code(404).send({ error: 'Host machine not found' });
            }
        }

        if (body.homeSessionId) {
            const session = await db.session.findFirst({
                where: { id: body.homeSessionId, accountId: userId },
                select: { id: true },
            });
            if (!session) {
                return reply.code(404).send({ error: 'Home session not found' });
            }
        }

        const updated = await db.bot.update({
            where: { id: existing.id },
            data: {
                ...(body.hostMachineId !== undefined ? { hostMachineId: body.hostMachineId } : {}),
                ...(body.defaultAgent !== undefined ? { defaultAgent: body.defaultAgent } : {}),
                ...(body.scopeMode !== undefined ? { scopeMode: body.scopeMode } : {}),
                ...(body.status !== undefined ? { status: body.status } : {}),
                ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
                ...(body.homeSessionId !== undefined ? { homeSessionId: body.homeSessionId } : {}),
                ...(body.soulArtifactId !== undefined ? { soulArtifactId: body.soulArtifactId } : {}),
                ...(body.memoryArtifactId !== undefined ? { memoryArtifactId: body.memoryArtifactId } : {}),
                ...(body.sealedConfig !== undefined
                    ? {
                        sealedConfig: body.sealedConfig,
                        configVersion: existing.configVersion + 1,
                    }
                    : {}),
            },
        });

        const serialized = serializeBot(updated);

        // Keep Bot-owned background schedules (Look around / Tidy-up) aligned on host migration or pause/archive
        if (db.scheduledTask?.updateMany) {
            if (body.hostMachineId && body.hostMachineId !== existing.hostMachineId) {
                await db.scheduledTask.updateMany({
                    where: { accountId: userId, botId: updated.id },
                    data: { machineId: body.hostMachineId },
                });
            }
            if (body.status === 'paused' || body.status === 'archived') {
                await db.scheduledTask.updateMany({
                    where: { accountId: userId, botId: updated.id },
                    data: { enabled: false },
                });
            }
        }

        await emitBotUpdated({
            accountId: userId,
            botId: updated.id,
            action: 'updated',
            bot: serialized,
        });

        if (
            updated.status === 'active' &&
            (body.hostMachineId !== undefined || body.status === 'active')
        ) {
            void drainOwedBotItemEvents({ accountId: userId, botId: updated.id });
        }

        return reply.send({ bot: serialized });
    });

    app.delete('/v1/bots/:botId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ botId: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId } = request.params;

        const existing = await db.bot.findFirst({
            where: { id: botId, accountId: userId },
            select: { id: true },
        });
        if (!existing) {
            return reply.code(404).send({ error: 'Bot not found' });
        }

        if (db.scheduledTask?.deleteMany) {
            await db.scheduledTask.deleteMany({
                where: { accountId: userId, botId: existing.id },
            });
        }
        await db.bot.delete({ where: { id: existing.id } });
        await emitBotUpdated({
            accountId: userId,
            botId: existing.id,
            action: 'deleted',
        });

        return reply.send({ ok: true });
    });

    // =========================================================================
    // Dynamic Session Watches & Single-Writer Management Leases
    // =========================================================================

    app.get('/v1/bots/:botId/watches', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ botId: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId } = request.params;

        const bot = await db.bot.findFirst({
            where: { id: botId, accountId: userId },
            select: { id: true },
        });
        if (!bot) {
            return reply.code(404).send({ error: 'Bot not found' });
        }

        const watches = await db.botSessionWatch.findMany({
            where: { accountId: userId, botId },
            orderBy: { updatedAt: 'desc' },
        });

        return reply.send({ watches: watches.map(serializeBotWatch) });
    });

    app.put('/v1/bots/:botId/watches/:sessionId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                botId: z.string().min(1),
                sessionId: z.string().min(1),
            }),
            body: upsertWatchBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId, sessionId } = request.params;
        const body = request.body;

        const [bot, session] = await Promise.all([
            db.bot.findFirst({
                where: { id: botId, accountId: userId },
                select: { id: true, scopeMode: true, homeSessionId: true },
            }),
            db.session.findFirst({
                where: { id: sessionId, accountId: userId },
                select: { id: true, botDataKey: true },
            }),
        ]);

        if (!bot) {
            return reply.code(404).send({ error: 'Bot not found' });
        }
        if (!session) {
            return reply.code(404).send({ error: 'Session not found' });
        }

        // Private sessions (botDataKey === null) cannot be watched unless an explicit scopedDataKey is provided
        if (!session.botDataKey && !body.scopedDataKey) {
            return reply.code(409).send({
                error: 'Session is private and cannot be watched by a bot',
                code: 'SESSION_PRIVATE',
            });
        }

        try {
            const { watch, demotedWatch } = await db.$transaction(async (tx) => {
                // Hard cycle & self-watch guard
                await assertNoWatchCycle(tx, { accountId: userId, botId, sessionId });

                let demoted: Awaited<ReturnType<typeof tx.botSessionWatch.update>> | null = null;

                // Single-writer check for mode === 'manage'
                if (body.mode === 'manage') {
                    const currentManager = await tx.botSessionWatch.findFirst({
                        where: {
                            accountId: userId,
                            sessionId,
                            mode: 'manage',
                            botId: { not: botId },
                        },
                    });
                    if (currentManager) {
                        if (!body.forceTransfer) {
                            throw Object.assign(new Error('Session is already managed by another bot'), {
                                statusCode: 409,
                                code: 'SESSION_ALREADY_MANAGED',
                                managerBotId: currentManager.botId,
                            });
                        }
                        demoted = await tx.botSessionWatch.update({
                            where: { id: currentManager.id },
                            data: {
                                mode: 'observe',
                                manageState: 'active',
                                autoTurnCount: 0,
                            },
                        });
                    }
                }

                const events = body.events ?? [...BOT_DEFAULT_WATCH_EVENTS];
                const upserted = await tx.botSessionWatch.upsert({
                    where: {
                        botId_sessionId: { botId, sessionId },
                    },
                    create: {
                        accountId: userId,
                        botId,
                        sessionId,
                        mode: body.mode,
                        manageState: 'active',
                        events,
                        autoTurnCount: 0,
                        maxAutoTurns: body.maxAutoTurns ?? BOT_DEFAULT_MAX_AUTO_TURNS,
                        scopedDataKey: body.scopedDataKey ?? null,
                    },
                    update: {
                        mode: body.mode,
                        manageState: 'active',
                        events,
                        autoTurnCount: 0,
                        ...(body.maxAutoTurns !== undefined ? { maxAutoTurns: body.maxAutoTurns } : {}),
                        ...(body.scopedDataKey !== undefined ? { scopedDataKey: body.scopedDataKey } : {}),
                    },
                });

                return { watch: upserted, demotedWatch: demoted };
            });

            if (demotedWatch) {
                await emitBotWatchUpdated({
                    accountId: userId,
                    botId: demotedWatch.botId,
                    sessionId,
                    action: 'upserted',
                    watch: serializeBotWatch(demotedWatch),
                });
            }

            const serialized = serializeBotWatch(watch);
            await emitBotWatchUpdated({
                accountId: userId,
                botId,
                sessionId,
                action: 'upserted',
                watch: serialized,
            });

            return reply.send({ watch: serialized });
        } catch (error) {
            if (error instanceof WatchCycleError) {
                return reply.code(409).send({
                    error: error.message,
                    code: error.code,
                    cyclePath: error.cyclePath,
                });
            }
            const errObj = error as { statusCode?: number; code?: string; managerBotId?: string; message?: string };
            if (errObj?.statusCode === 409 && errObj?.code === 'SESSION_ALREADY_MANAGED') {
                return reply.code(409).send({
                    error: errObj.message ?? 'Session is already managed by another bot',
                    code: errObj.code,
                    managerBotId: errObj.managerBotId,
                });
            }
            if (isPrismaUniqueError(error)) {
                return reply.code(409).send({
                    error: 'Session is already managed by another bot',
                    code: 'SESSION_ALREADY_MANAGED',
                });
            }
            throw error;
        }
    });

    app.delete('/v1/bots/:botId/watches/:sessionId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                botId: z.string().min(1),
                sessionId: z.string().min(1),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId, sessionId } = request.params;

        const deleted = await db.botSessionWatch.deleteMany({
            where: { accountId: userId, botId, sessionId },
        });
        if (deleted.count === 0) {
            return reply.code(404).send({ error: 'Watch not found' });
        }

        await emitBotWatchUpdated({
            accountId: userId,
            botId,
            sessionId,
            action: 'deleted',
        });

        return reply.send({ ok: true });
    });

    app.post('/v1/sessions/:sessionId/bot-lease/resume', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        const watch = await db.botSessionWatch.findFirst({
            where: { accountId: userId, sessionId, mode: 'manage' },
        });
        if (!watch) {
            return reply.code(404).send({ error: 'No management lease found for session' });
        }

        const updated = await db.botSessionWatch.update({
            where: { id: watch.id },
            data: {
                manageState: 'active',
                autoTurnCount: 0,
            },
        });

        const serialized = serializeBotWatch(updated);
        await emitBotWatchUpdated({
            accountId: userId,
            botId: updated.botId,
            sessionId,
            action: 'upserted',
            watch: serialized,
        });

        return reply.send({ watch: serialized });
    });

    app.post('/v1/sessions/:sessionId/bot-lease/pause', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        const watch = await db.botSessionWatch.findFirst({
            where: { accountId: userId, sessionId, mode: 'manage' },
        });
        if (!watch) {
            return reply.code(404).send({ error: 'No management lease found for session' });
        }

        const updated = await db.botSessionWatch.update({
            where: { id: watch.id },
            data: {
                manageState: 'paused_by_human',
                autoTurnCount: 0,
            },
        });

        const serialized = serializeBotWatch(updated);
        await emitBotWatchUpdated({
            accountId: userId,
            botId: updated.botId,
            sessionId,
            action: 'upserted',
            watch: serialized,
        });

        return reply.send({ watch: serialized });
    });

    // =========================================================================
    // Streamlined 4-State Bot Items & Transactional Ask/Answer Outbox
    // =========================================================================

    app.get('/v1/bots/:botId/items', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ botId: z.string().min(1) }),
            querystring: z
                .object({
                    status: BotItemStatusSchema.optional(),
                    includeEvents: z.coerce.boolean().optional().default(true),
                    limit: z.coerce.number().int().min(1).max(200).optional().default(100),
                })
                .optional(),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId } = request.params;
        const status = request.query?.status;
        const includeEvents = request.query?.includeEvents ?? true;
        const limit = request.query?.limit ?? 100;

        const bot = await db.bot.findFirst({
            where: { id: botId, accountId: userId },
            select: { id: true },
        });
        if (!bot) {
            return reply.code(404).send({ error: 'Bot not found' });
        }

        const items = await db.botItem.findMany({
            where: {
                accountId: userId,
                botId,
                ...(status ? { status } : {}),
            },
            orderBy: { updatedAt: 'desc' },
            take: limit,
            include: includeEvents
                ? { events: { orderBy: { createdAt: 'asc' } } }
                : undefined,
        });

        return reply.send({
            items: items.map((item) => ({
                ...serializeBotItem(item),
                ...('events' in item && Array.isArray(item.events)
                    ? { events: item.events.map(serializeBotItemEvent) }
                    : {}),
            })),
        });
    });

    app.post('/v1/bots/:botId/items', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ botId: z.string().min(1) }),
            body: createItemBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId } = request.params;
        const body = request.body;

        const item = await db.$transaction(async (tx) => {
            const bot = await tx.bot.findFirst({
                where: { id: botId, accountId: userId },
                select: { id: true, nextItemSeq: true },
            });
            if (!bot) {
                return null;
            }
            const seq = bot.nextItemSeq;
            await tx.bot.update({
                where: { id: bot.id },
                data: { nextItemSeq: { increment: 1 } },
            });
            return tx.botItem.create({
                data: {
                    botId: bot.id,
                    accountId: userId,
                    seq,
                    status: body.status,
                    linkedSessionId: body.linkedSessionId ?? null,
                    sealedBody: body.sealedBody,
                },
            });
        });

        if (!item) {
            return reply.code(404).send({ error: 'Bot not found' });
        }

        const serialized = serializeBotItem(item);
        await emitBotItemUpdated({
            accountId: userId,
            botId,
            itemId: item.id,
            action: 'created',
            item: serialized,
        });

        return reply.code(201).send({ item: serialized });
    });

    app.patch('/v1/bots/:botId/items/:itemId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                botId: z.string().min(1),
                itemId: z.string().min(1),
            }),
            body: patchItemBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId, itemId } = request.params;
        const body = request.body;

        const existing = await db.botItem.findFirst({
            where: { id: itemId, botId, accountId: userId },
        });
        if (!existing) {
            return reply.code(404).send({ error: 'Bot item not found' });
        }

        if (body.expectedVersion !== undefined && existing.version !== body.expectedVersion) {
            return reply.code(409).send({
                error: 'Bot item version mismatch',
                code: 'VERSION_MISMATCH',
                version: existing.version,
            });
        }

        const updated = await db.botItem.update({
            where: { id: existing.id },
            data: {
                ...(body.status !== undefined ? { status: body.status } : {}),
                ...(body.linkedSessionId !== undefined ? { linkedSessionId: body.linkedSessionId } : {}),
                ...(body.sealedBody !== undefined ? { sealedBody: body.sealedBody } : {}),
                version: existing.version + 1,
            },
        });

        const serialized = serializeBotItem(updated);
        await emitBotItemUpdated({
            accountId: userId,
            botId,
            itemId: updated.id,
            action: 'updated',
            item: serialized,
        });

        return reply.send({ item: serialized });
    });

    app.post('/v1/bots/:botId/items/:itemId/events', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                botId: z.string().min(1),
                itemId: z.string().min(1),
            }),
            body: createItemEventBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId, itemId } = request.params;
        const body = request.body;

        const existingItem = await db.botItem.findFirst({
            where: { id: itemId, botId, accountId: userId },
            include: {
                bot: {
                    select: {
                        homeSessionId: true,
                    },
                },
            },
        });
        if (!existingItem) {
            return reply.code(404).send({ error: 'Bot item not found' });
        }

        // Idempotency check on (itemId, requestId)
        if (body.requestId) {
            const duplicate = await db.botItemEvent.findFirst({
                where: { itemId, requestId: body.requestId },
            });
            if (duplicate) {
                return reply.send({
                    item: serializeBotItem(existingItem),
                    event: serializeBotItemEvent(duplicate),
                    deduplicated: true,
                });
            }
        }

        const shouldOweMail =
            body.authorKind === 'owner' && (body.kind === 'answer' || body.kind === 'comment');

        const { updatedItem, createdEvent } = await db.$transaction(async (tx) => {
            const event = await tx.botItemEvent.create({
                data: {
                    itemId,
                    accountId: userId,
                    kind: body.kind,
                    authorKind: body.authorKind,
                    requestId: body.requestId ?? null,
                    mailState: shouldOweMail ? 'owed' : 'none',
                    sealedPayload: body.sealedPayload,
                },
            });

            let nextStatus = existingItem.status;
            if (body.kind === 'ask' && body.authorKind === 'bot') {
                nextStatus = 'needs_you';
            } else if (body.kind === 'answer' && body.authorKind === 'owner' && existingItem.status === 'needs_you') {
                nextStatus = 'working';
            }

            const item = await tx.botItem.update({
                where: { id: existingItem.id },
                data: {
                    status: nextStatus,
                    version: { increment: 1 },
                },
            });

            return { updatedItem: item, createdEvent: event };
        });

        const serializedItem = serializeBotItem(updatedItem);
        const serializedEvent = serializeBotItemEvent(createdEvent);

        await emitBotItemUpdated({
            accountId: userId,
            botId,
            itemId,
            action: 'event',
            item: serializedItem,
            event: serializedEvent,
        });

        if (shouldOweMail) {
            // Transactional outbox: try immediate wakeup; if offline, stays `mailState = 'owed'` for lossless retry.
            void deliverOwedBotItemEvent(createdEvent.id);
        }

        if (body.kind === 'ask' && body.authorKind === 'bot') {
            void sendBotPushNotification({
                accountId: userId,
                botId,
                itemId,
                askEventId: createdEvent.id,
                sessionId: updatedItem.linkedSessionId,
                homeSessionId: existingItem.bot?.homeSessionId ?? null,
                title: body.pushPreview?.title ?? 'Bot Needs Your Decision',
                body: body.pushPreview?.body ?? 'Open Happy to review and answer the bot question.',
                kind: 'bot_ask',
            });
        }

        return reply.code(201).send({
            item: serializedItem,
            event: serializedEvent,
        });
    });

    // =========================================================================
    // Session `botDataKey` Sync & Cryptographic Privacy Toggle
    // =========================================================================

    app.patch('/v1/sessions/:sessionId/bot-key', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string().min(1) }),
            body: setSessionBotKeyBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const { botDataKey } = request.body;

        const session = await db.session.findFirst({
            where: { id: sessionId, accountId: userId },
            select: { id: true },
        });
        if (!session) {
            return reply.code(404).send({ error: 'Session not found' });
        }

        const removedWatches = await db.$transaction(async (tx) => {
            await tx.session.update({
                where: { id: sessionId },
                data: { botDataKey },
            });

            if (botDataKey === null) {
                const existingWatches = await tx.botSessionWatch.findMany({
                    where: { accountId: userId, sessionId },
                    select: { id: true, botId: true, sessionId: true },
                });
                if (existingWatches.length > 0) {
                    await tx.botSessionWatch.deleteMany({
                        where: { accountId: userId, sessionId },
                    });
                }
                return existingWatches;
            }
            return [];
        });

        for (const removed of removedWatches) {
            await emitBotWatchUpdated({
                accountId: userId,
                botId: removed.botId,
                sessionId: removed.sessionId,
                action: 'deleted',
            });
        }

        return reply.send({
            ok: true,
            sessionId,
            botDataKey,
            removedWatchCount: removedWatches.length,
        });
    });

    app.post('/v1/sessions/bot-keys/batch', {
        preHandler: app.authenticate,
        schema: {
            body: batchSessionBotKeysBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { entries } = request.body;

        let updatedCount = 0;
        await db.$transaction(async (tx) => {
            for (const entry of entries) {
                const res = await tx.session.updateMany({
                    where: { id: entry.sessionId, accountId: userId },
                    data: { botDataKey: entry.botDataKey },
                });
                updatedCount += res.count;
            }
        });

        return reply.send({ ok: true, updatedCount });
    });

    // =========================================================================
    // Bot Managed Session Send (Lease + Typing Guard + Auto-Turn Circuit Breaker)
    // =========================================================================

    app.post('/v1/bots/:botId/sessions/:sessionId/send', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                botId: z.string().min(1),
                sessionId: z.string().min(1),
            }),
            body: botSendSessionMessageBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { botId, sessionId } = request.params;
        const { content, localId, trackCliDelivery } = request.body;

        const bot = await db.bot.findFirst({
            where: { id: botId, accountId: userId },
            select: { id: true, slug: true, status: true, homeSessionId: true },
        });
        if (!bot) {
            return reply.code(404).send({ error: 'Bot not found' });
        }
        if (bot.status !== 'active') {
            return reply.code(409).send({ error: 'Bot is not active', code: 'BOT_NOT_ACTIVE' });
        }

        const watch = await db.botSessionWatch.findFirst({
            where: { accountId: userId, botId, sessionId },
        });
        if (!watch || watch.mode !== 'manage') {
            return reply.code(403).send({
                error: 'Bot does not hold a management lease for this session',
                code: 'LEASE_NOT_HELD',
            });
        }
        if (watch.manageState !== 'active') {
            return reply.code(409).send({
                error: 'Bot management lease is paused by human takeover',
                code: 'LEASE_PAUSED_BY_HUMAN',
            });
        }

        // Guard (Orca #62404): defer while owner is actively typing in this session
        if (isHumanTypingInSession(sessionId)) {
            return reply.code(409).send({
                error: 'Owner is currently typing in this session',
                code: 'HUMAN_TYPING',
                retryAfterMs: 3_000,
            });
        }

        // Hard Circuit Breaker: consecutive auto-turns cap (default 6)
        if (watch.autoTurnCount >= watch.maxAutoTurns) {
            const tripped = await db.botSessionWatch.update({
                where: { id: watch.id },
                data: { manageState: 'paused_by_human' },
            });
            await emitBotWatchUpdated({
                accountId: userId,
                botId,
                sessionId,
                action: 'upserted',
                watch: serializeBotWatch(tripped),
            });
            void sendBotPushNotification({
                accountId: userId,
                botId,
                sessionId,
                homeSessionId: bot.homeSessionId ?? null,
                title: `Bot ${bot.slug} Paused`,
                body: `Reached ${watch.maxAutoTurns} consecutive auto-turns on a managed session. Please review before resuming.`,
                kind: 'bot_circuit_breaker',
            });
            return reply.code(429).send({
                error: 'Auto-turn circuit breaker tripped; lease paused for human review',
                code: 'CIRCUIT_BREAKER_TRIPPED',
                autoTurnCount: watch.autoTurnCount,
                maxAutoTurns: watch.maxAutoTurns,
            });
        }

        // Atomic CAS increment so concurrent bot sends cannot exceed maxAutoTurns or bypass soft takeover
        const claimed = await db.botSessionWatch.updateMany({
            where: {
                id: watch.id,
                mode: 'manage',
                manageState: 'active',
                autoTurnCount: { lt: watch.maxAutoTurns },
            },
            data: {
                autoTurnCount: { increment: 1 },
            },
        });
        if (claimed.count === 0) {
            return reply.code(409).send({
                error: 'Bot management lease changed concurrently; retry rejected',
                code: 'LEASE_CONFLICT',
            });
        }

        const dispatched = await dispatchSessionMessage({
            ownerId: userId,
            sessionId,
            content,
            localId,
            sentBy: null,
            sentByName: `bot:${bot.slug}`,
            trackCliDelivery,
            kind: 'text',
            landmark: 'prompt',
        });

        markDispatched(sessionId);

        return reply.send({
            ok: true,
            message: {
                id: dispatched.message.id,
                seq: dispatched.message.seq,
                localId: dispatched.message.localId,
                sentBy: dispatched.message.sentBy,
                sentByName: dispatched.message.sentByName,
                createdAt: dispatched.message.createdAt.getTime(),
                updatedAt: dispatched.message.updatedAt.getTime(),
            },
            autoTurnCount: watch.autoTurnCount + 1,
            maxAutoTurns: watch.maxAutoTurns,
        });
    });
}
