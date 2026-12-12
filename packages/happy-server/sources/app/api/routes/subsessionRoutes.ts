import { z } from "zod";
import { SubsessionCallbackStatusSchema } from "happy-wire";
import { db } from "@/storage/db";
import { type Fastify } from "../types";
import { activityCache } from "@/app/presence/sessionCache";
import {
    buildSessionActivityEphemeral,
    buildSubsessionCallbackEphemeral,
    eventRouter,
} from "@/app/events/eventRouter";
import {
    ackSubsessionCallbacks,
    pullSubsessionCallbacks,
    reportSubsessionOutcome,
    resolveSubsessionCallbackScope,
} from "@/app/subsessions/callbacks";

export function subsessionRoutes(app: Fastify) {
    /**
     * List subsessions belonging to a parent session (including offline predecessors
     * when the parent session has been restarted/resumed).
     */
    app.get('/v1/subsessions', {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                parentSessionId: z.string().min(1).max(128),
                includeArchived: z.union([
                    z.boolean(),
                    z.enum(['true', 'false', '1', '0']),
                ]).transform((v) => (typeof v === 'boolean' ? v : v === 'true' || v === '1')).optional(),
                limit: z.coerce.number().int().min(1).max(200).optional(),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { parentSessionId, includeArchived = true, limit = 100 } = request.query;

        const parentScope = await resolveSubsessionCallbackScope(userId, parentSessionId);
        const rows = await db.session.findMany({
            where: {
                accountId: userId,
                parentSessionId: { in: parentScope },
                ...(includeArchived ? {} : { active: true }),
            },
            orderBy: [
                { active: 'desc' },
                { updatedAt: 'desc' },
            ],
            take: limit,
            select: {
                id: true,
                parentSessionId: true,
                subsessionDepth: true,
                subsessionBatchId: true,
                subsessionStatus: true,
                active: true,
                lastActiveAt: true,
                lastMessageAt: true,
                createdAt: true,
                updatedAt: true,
                metadata: true,
                dataEncryptionKey: true,
            },
        });

        return reply.send({
            ok: true,
            data: {
                parentSessionId,
                subsessions: rows.map((row) => ({
                    id: row.id,
                    parentSessionId: row.parentSessionId,
                    depth: row.subsessionDepth,
                    batchId: row.subsessionBatchId ?? null,
                    status: row.subsessionStatus ?? (row.active ? 'running' : 'stopped'),
                    active: row.active,
                    activeAt: row.lastActiveAt.getTime(),
                    lastMessageAt: row.lastMessageAt?.getTime() ?? null,
                    createdAt: row.createdAt.getTime(),
                    updatedAt: row.updatedAt.getTime(),
                    metadata: row.metadata,
                    dataEncryptionKey: row.dataEncryptionKey ? Buffer.from(row.dataEncryptionKey).toString('base64') : null,
                })),
            },
        });
    });

    /**
     * Called by a subsession's CLI when its turn finishes, fails, or is stopped.
     * Records a durable callback for the parent session and emits a live push notice.
     */
    app.post('/v1/subsessions/:subsessionId/report', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                subsessionId: z.string().min(1).max(128),
            }),
            body: z.object({
                status: SubsessionCallbackStatusSchema,
                sealedSummary: z.string().max(65_536).nullable().optional(),
                endedAt: z.string().datetime().optional(),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { subsessionId } = request.params;
        const { status, sealedSummary, endedAt } = request.body;

        const reported = await reportSubsessionOutcome({
            userId,
            subsessionId,
            status,
            sealedSummary: sealedSummary ?? null,
            endedAt: endedAt ? new Date(endedAt) : undefined,
        });

        if (!reported) {
            return reply.code(404).send({
                ok: false,
                error: 'subsession_not_found',
                message: `Subsession ${subsessionId} was not found or has no parent session`,
            });
        }

        return reply.send({ ok: true, data: reported });
    });

    /**
     * Marks a subsession back to `running` when the parent sends a follow-up turn.
     */
    app.post('/v1/subsessions/:subsessionId/reopen', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                subsessionId: z.string().min(1).max(128),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { subsessionId } = request.params;

        const updated = await db.session.updateMany({
            where: {
                id: subsessionId,
                accountId: userId,
                parentSessionId: { not: null },
            },
            data: {
                subsessionStatus: 'running',
            },
        });

        if (updated.count === 0) {
            return reply.code(404).send({
                ok: false,
                error: 'subsession_not_found',
                message: `Subsession ${subsessionId} was not found`,
            });
        }

        return reply.send({ ok: true, data: { subsessionId, status: 'running' } });
    });

    /**
     * Marks an offline/unreachable subsession inactive on the server when archived via CLI.
     */
    app.post('/v1/subsessions/:subsessionId/archive', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                subsessionId: z.string().min(1).max(128),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { subsessionId } = request.params;

        const existing = await db.session.findFirst({
            where: {
                id: subsessionId,
                accountId: userId,
                parentSessionId: { not: null },
            },
            select: {
                id: true,
                parentSessionId: true,
                subsessionStatus: true,
            },
        });

        if (!existing || !existing.parentSessionId) {
            return reply.code(404).send({
                ok: false,
                error: 'subsession_not_found',
                message: `Subsession ${subsessionId} was not found`,
            });
        }

        const now = Date.now();
        const endedAtIso = new Date(now).toISOString();

        activityCache.markSessionEnded(subsessionId, now);

        await db.session.update({
            where: { id: subsessionId },
            data: {
                active: false,
                lastActiveAt: new Date(now),
                subsessionStatus: 'archived',
            },
        });

        const sessionActivity = buildSessionActivityEphemeral(subsessionId, false, now, false);
        eventRouter.emitEphemeral({
            userId,
            payload: sessionActivity,
            recipientFilter: { type: 'user-scoped-only' },
        });
        eventRouter.emitEphemeral({
            userId,
            payload: buildSubsessionCallbackEphemeral(
                subsessionId,
                existing.parentSessionId,
                'archived',
                endedAtIso,
            ),
            recipientFilter: { type: 'user-scoped-only' },
        });

        return reply.send({
            ok: true,
            data: {
                subsessionId,
                active: false,
                status: 'archived',
            },
        });
    });

    /**
     * Parent session CLI pulls owed subsession callbacks on connect, on turn end,
     * and on receiving a `subsession-callback` ephemeral push.
     */
    app.post('/v1/sessions/:sessionId/subsession-callbacks', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string().min(1).max(128),
            }),
            body: z.object({
                predecessorSessionId: z.string().min(1).max(128).optional(),
            }).optional(),
        },
    }, async (request, reply) => {
        const callbacks = await pullSubsessionCallbacks({
            userId: request.userId,
            sessionId: request.params.sessionId,
            predecessorSessionId: request.body?.predecessorSessionId,
        });
        return reply.send({ ok: true, data: { callbacks } });
    });

    /**
     * Parent session CLI settles callbacks once handed to the agent.
     */
    app.post('/v1/sessions/:sessionId/subsession-callbacks/ack', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string().min(1).max(128),
            }),
            body: z.object({
                callbacks: z.array(z.object({
                    subsessionId: z.string().min(1).max(128),
                    knownAt: z.string().datetime(),
                })).min(1).max(50),
            }),
        },
    }, async (request, reply) => {
        await ackSubsessionCallbacks({
            userId: request.userId,
            sessionId: request.params.sessionId,
            callbacks: request.body.callbacks.map(({ subsessionId, knownAt }) => ({
                subsessionId,
                knownAt: new Date(knownAt),
            })),
        });
        return reply.send({ ok: true });
    });
}
