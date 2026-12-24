import { z } from "zod";
import { Fastify } from "../types";
import { FeedBodySchema } from "@/app/feed/types";
import { feedGet } from "@/app/feed/feedGet";
import { feedPost } from "@/app/feed/feedPost";
import { Context } from "@/context";
import { db } from "@/storage/db";
import { inTx } from "@/storage/inTx";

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

const feedNoticeMetaSchema = z.object({
    source: z.string().trim().min(1).max(64).optional(),
    sessionId: z.string().trim().min(1).max(128).optional(),
    sessionName: z.string().trim().min(1).max(200).optional(),
    urgency: z.enum(['normal', 'urgent']).optional(),
    notifyDesktop: z.boolean().optional(),
    links: z.array(feedNoticeLinkSchema).max(5).optional(),
});

export function feedRoutes(app: Fastify) {
    app.get('/v1/feed', {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                before: z.string().optional(),
                after: z.string().optional(),
                limit: z.coerce.number().int().min(1).max(200).default(50)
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
            limit: request.query?.limit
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
            await db.userFeedItem.updateMany({
                where: {
                    id: request.params.id,
                    userId: request.userId
                },
                data: { badge }
            });
            return reply.send({ ok: true });
        });
    };

    registerFeedBadgeRoute('/v1/feed/:id/read', false);
    registerFeedBadgeRoute('/v1/feed/:id/unread', true);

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
        await db.userFeedItem.deleteMany({
            where: {
                id: request.params.id,
                userId: request.userId
            }
        });
        return reply.send({ ok: true });
    });
}