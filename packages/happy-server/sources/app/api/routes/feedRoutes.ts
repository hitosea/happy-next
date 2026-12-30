import { z } from "zod";
import { Fastify } from "../types";
import { FeedBodySchema } from "@/app/feed/types";
import { feedGet } from "@/app/feed/feedGet";
import { feedPost } from "@/app/feed/feedPost";
import {
    buildDeleteFeedPostUpdate,
    buildDeleteReadFeedUpdate,
    buildMarkAllFeedReadUpdate,
    buildUpdateFeedPostUpdate,
    eventRouter,
} from "@/app/events/eventRouter";
import { Context } from "@/context";
import { db } from "@/storage/db";
import { inTx } from "@/storage/inTx";
import { allocateUserSeq } from "@/storage/seq";
import { randomKeyNaked } from "@/utils/randomKeyNaked";

const feedItemResponseSchema = z.object({
    id: z.string(),
    body: FeedBodySchema,
    repeatKey: z.string().nullable(),
    badge: z.boolean(),
    meta: z.record(z.unknown()).nullable(),
    cursor: z.string(),
    createdAt: z.number()
});

const feedNoticeLinkSchema = z.object({
    label: z.string().trim().min(1).max(100),
    url: z.string().trim().min(1).max(500).refine(
        (url) => url.startsWith('/') && !url.startsWith('//'),
        'Link url must be a relative in-app path',
    ),
});

const feedNoticeAnchorFields = {
    messageId: z.string().trim().min(1).max(128).optional(),
    messageSeq: z.number().int().nonnegative().optional(),
    messageLocalId: z.string().trim().min(1).max(128).optional(),
};

const feedNoticeMetaSchema = z.object({
    source: z.string().trim().min(1).max(64).optional(),
    sessionId: z.string().trim().min(1).max(128).optional(),
    sessionName: z.string().trim().min(1).max(200).optional(),
    ...feedNoticeAnchorFields,
    urgency: z.enum(['normal', 'urgent']).optional(),
    notifyDesktop: z.boolean().optional(),
    links: z.array(feedNoticeLinkSchema).max(5).optional(),
});

const feedNoticeAnchorSchema = z.object(feedNoticeAnchorFields).refine(
    (data) => data.messageId !== undefined || data.messageSeq !== undefined || data.messageLocalId !== undefined,
    'At least one message anchor field is required',
);

const feedKindQuerySchema = z.enum(['friend_request', 'friend_accepted', 'text', 'notice']);
const feedBadgeQuerySchema = z.enum(['true', 'false']).transform((value) => value === 'true');

export function feedRoutes(app: Fastify) {
    app.get('/v1/feed', {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                before: z.string().optional(),
                after: z.string().optional(),
                limit: z.coerce.number().int().min(1).max(200).default(50),
                kind: feedKindQuerySchema.optional(),
                badge: feedBadgeQuerySchema.optional(),
            }).optional(),
            response: {
                200: z.object({
                    items: z.array(feedItemResponseSchema),
                    hasMore: z.boolean()
                })
            }
        }
    }, async (request, reply) => {
        const items = await feedGet(db, Context.create(request.userId), {
            cursor: {
                before: request.query?.before,
                after: request.query?.after
            },
            limit: request.query?.limit,
            kind: request.query?.kind,
            badge: request.query?.badge,
        });
        return reply.send({ items: items.items, hasMore: items.hasMore });
    });

    app.post('/v1/feed/notice', {
        bodyLimit: 32 * 1024,
        preHandler: app.authenticate,
        schema: {
            body: z.object({
                title: z.string().trim().min(1).max(200),
                text: z.string().trim().min(1).max(4000),
                repeatKey: z.string().trim().min(1).max(128).optional(),
                badge: z.boolean().optional(),
                meta: feedNoticeMetaSchema.optional(),
            }),
            response: {
                200: z.object({
                    item: feedItemResponseSchema,
                })
            }
        }
    }, async (request, reply) => {
        const { title, text, repeatKey, badge, meta } = request.body;
        const item = await inTx(async (tx) => feedPost(
            tx,
            Context.create(request.userId),
            { kind: 'notice', title, text },
            repeatKey ?? null,
            badge ?? true,
            meta ?? null,
        ));
        return reply.send({ item });
    });

    const registerFeedBadgeRoute = (path: string, badge: boolean) => {
        app.patch(path, {
            preHandler: app.authenticate,
            schema: {
                params: z.object({
                    id: z.string()
                }),
                response: {
                    200: z.object({ ok: z.boolean() })
                }
            }
        }, async (request, reply) => {
            const updated = await db.userFeedItem.updateMany({
                where: {
                    id: request.params.id,
                    userId: request.userId
                },
                data: { badge }
            });
            if (updated.count > 0) {
                const updateSeq = await allocateUserSeq(request.userId);
                eventRouter.emitUpdate({
                    userId: request.userId,
                    payload: buildUpdateFeedPostUpdate(request.params.id, badge, updateSeq, randomKeyNaked(12)),
                    recipientFilter: { type: 'user-scoped-only' }
                });
            }
            return reply.send({ ok: true });
        });
    };

    app.patch('/v1/feed/read-all', {
        preHandler: app.authenticate,
        schema: {
            response: {
                200: z.object({
                    ok: z.boolean(),
                    count: z.number().int().nonnegative(),
                })
            }
        }
    }, async (request, reply) => {
        const updated = await db.userFeedItem.updateMany({
            where: {
                userId: request.userId,
                badge: true,
                body: { path: ['kind'], equals: 'notice' },
            },
            data: { badge: false }
        });
        if (updated.count > 0) {
            const updateSeq = await allocateUserSeq(request.userId);
            eventRouter.emitUpdate({
                userId: request.userId,
                payload: buildMarkAllFeedReadUpdate(updateSeq, randomKeyNaked(12)),
                recipientFilter: { type: 'user-scoped-only' }
            });
        }
        return reply.send({ ok: true, count: updated.count });
    });

    app.delete('/v1/feed/read', {
        preHandler: app.authenticate,
        schema: {
            response: {
                200: z.object({
                    ok: z.boolean(),
                    count: z.number().int().nonnegative(),
                })
            }
        }
    }, async (request, reply) => {
        const deleted = await db.userFeedItem.deleteMany({
            where: {
                userId: request.userId,
                badge: false,
                body: { path: ['kind'], equals: 'notice' },
            }
        });
        if (deleted.count > 0) {
            const updateSeq = await allocateUserSeq(request.userId);
            eventRouter.emitUpdate({
                userId: request.userId,
                payload: buildDeleteReadFeedUpdate(updateSeq, randomKeyNaked(12)),
                recipientFilter: { type: 'user-scoped-only' }
            });
        }
        return reply.send({ ok: true, count: deleted.count });
    });

    registerFeedBadgeRoute('/v1/feed/:id/read', false);
    registerFeedBadgeRoute('/v1/feed/:id/unread', true);

    app.patch('/v1/feed/:id/anchor', {
        bodyLimit: 8 * 1024,
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                id: z.string().trim().min(1),
            }),
            body: feedNoticeAnchorSchema,
            response: {
                200: z.object({
                    ok: z.boolean(),
                    meta: z.record(z.unknown()),
                }),
                404: z.object({
                    error: z.string(),
                }),
            },
        },
    }, async (request, reply) => {
        const existing = await db.userFeedItem.findFirst({
            where: {
                id: request.params.id,
                userId: request.userId,
            },
            select: {
                id: true,
                badge: true,
                body: true,
                meta: true,
            },
        });
        const bodyKind = (existing?.body as { kind?: unknown } | null)?.kind;
        if (!existing || bodyKind !== 'notice') {
            return reply.code(404).send({ error: 'Feed notice not found' });
        }

        const baseMeta = (existing.meta && typeof existing.meta === 'object' && !Array.isArray(existing.meta))
            ? { ...(existing.meta as Record<string, unknown>) }
            : {};
        delete baseMeta.messageId;
        delete baseMeta.messageSeq;
        delete baseMeta.messageLocalId;
        if (request.body.messageId !== undefined) baseMeta.messageId = request.body.messageId;
        if (request.body.messageSeq !== undefined) baseMeta.messageSeq = request.body.messageSeq;
        if (request.body.messageLocalId !== undefined) baseMeta.messageLocalId = request.body.messageLocalId;

        const updated = await db.userFeedItem.updateMany({
            where: {
                id: existing.id,
                userId: request.userId,
            },
            data: {
                meta: baseMeta,
            },
        });
        if (updated.count === 0) {
            return reply.code(404).send({ error: 'Feed notice not found' });
        }

        const updateSeq = await allocateUserSeq(request.userId);
        eventRouter.emitUpdate({
            userId: request.userId,
            payload: buildUpdateFeedPostUpdate(existing.id, existing.badge, updateSeq, randomKeyNaked(12), baseMeta),
            recipientFilter: { type: 'user-scoped-only' },
        });
        return reply.send({ ok: true, meta: baseMeta });
    });

    app.delete('/v1/feed/:id', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                id: z.string()
            }),
            response: {
                200: z.object({ ok: z.boolean() })
            }
        }
    }, async (request, reply) => {
        const deleted = await db.userFeedItem.deleteMany({
            where: {
                id: request.params.id,
                userId: request.userId
            }
        });
        if (deleted.count > 0) {
            const updateSeq = await allocateUserSeq(request.userId);
            eventRouter.emitUpdate({
                userId: request.userId,
                payload: buildDeleteFeedPostUpdate(request.params.id, updateSeq, randomKeyNaked(12)),
                recipientFilter: { type: 'user-scoped-only' }
            });
        }
        return reply.send({ ok: true });
    });
}