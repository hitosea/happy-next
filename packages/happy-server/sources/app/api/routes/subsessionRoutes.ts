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
import { notifyDaemonDeleteHibernatedSnapshot } from "@/app/session/sessionWakeService";
import {
    ackSubsessionCallbacks,
    pullSubsessionCallbacks,
    reportSubsessionOutcome,
    resolveSubsessionCallbackScope,
} from "@/app/subsessions/callbacks";

const SUBSESSION_SELECT = {
    id: true,
    parentSessionId: true,
    subsessionDepth: true,
    subsessionBatchId: true,
    subsessionStatus: true,
    active: true,
    lastActiveAt: true,
    hibernatedMachineId: true,
    hibernatedAt: true,
    lastMessageAt: true,
    createdAt: true,
    updatedAt: true,
    metadata: true,
    agentState: true,
    dataEncryptionKey: true,
} as const;

function formatSubsessionRow(
    row: {
        id: string;
        parentSessionId: string | null;
        subsessionDepth: number;
        subsessionBatchId: string | null;
        subsessionStatus: string | null;
        active: boolean;
        lastActiveAt: Date;
        hibernatedMachineId: string | null;
        hibernatedAt: Date | null;
        lastMessageAt: Date | null;
        createdAt: Date;
        updatedAt: Date;
        metadata: string;
        agentState: string | null;
        dataEncryptionKey: Uint8Array | null;
    },
    cb?: { sealedSummary: string | null; endedAt: Date } | null,
) {
    return {
        id: row.id,
        parentSessionId: row.parentSessionId,
        depth: row.subsessionDepth,
        batchId: row.subsessionBatchId ?? null,
        status: row.subsessionStatus ?? (row.active ? 'running' : 'stopped'),
        active: row.active,
        activeAt: row.lastActiveAt.getTime(),
        hibernated: Boolean(row.hibernatedMachineId),
        hibernatedAt: row.hibernatedAt?.getTime() ?? null,
        lastMessageAt: row.lastMessageAt?.getTime() ?? null,
        createdAt: row.createdAt.getTime(),
        updatedAt: row.updatedAt.getTime(),
        metadata: row.metadata,
        agentState: row.agentState,
        dataEncryptionKey: row.dataEncryptionKey ? Buffer.from(row.dataEncryptionKey).toString('base64') : null,
        sealedSummary: cb?.sealedSummary ?? null,
        lastEndedAt: cb?.endedAt.getTime() ?? null,
    };
}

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
                batchId: z.string().min(1).max(128).optional(),
                includeArchived: z.union([
                    z.boolean(),
                    z.enum(['true', 'false', '1', '0']),
                ]).transform((v) => (typeof v === 'boolean' ? v : v === 'true' || v === '1')).optional(),
                limit: z.coerce.number().int().min(1).max(200).optional(),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { parentSessionId, batchId, includeArchived = true, limit = 100 } = request.query;

        const parentScope = await resolveSubsessionCallbackScope(userId, parentSessionId);
        const rows = await db.session.findMany({
            where: {
                accountId: userId,
                parentSessionId: { in: parentScope },
                ...(batchId ? { subsessionBatchId: batchId } : {}),
                ...(includeArchived ? {} : { active: true }),
            },
            orderBy: [
                { active: 'desc' },
                { updatedAt: 'desc' },
            ],
            take: limit,
            select: SUBSESSION_SELECT,
        });

        const subsessionIds = rows.map((row) => row.id);
        const callbackRows = subsessionIds.length > 0
            ? await db.subsessionCallback.findMany({
                where: {
                    accountId: userId,
                    subsessionId: { in: subsessionIds },
                },
                orderBy: { endedAt: 'desc' },
                select: {
                    subsessionId: true,
                    sealedSummary: true,
                    endedAt: true,
                },
            })
            : [];
        const latestCallbackBySubsession = new Map<string, { sealedSummary: string | null; endedAt: Date }>();
        for (const cb of callbackRows) {
            if (!latestCallbackBySubsession.has(cb.subsessionId)) {
                latestCallbackBySubsession.set(cb.subsessionId, {
                    sealedSummary: cb.sealedSummary,
                    endedAt: cb.endedAt,
                });
            }
        }

        return reply.send({
            ok: true,
            data: {
                parentSessionId,
                subsessions: rows.map((row) => formatSubsessionRow(row, latestCallbackBySubsession.get(row.id))),
            },
        });
    });

    /**
     * Fetch a single subsession record together with its latest sealed callback summary,
     * enabling offline `happy subsession read` fallback and offline wake/resume in `subsession send`.
     */
    app.get('/v1/subsessions/:subsessionId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                subsessionId: z.string().min(1).max(128),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { subsessionId } = request.params;

        const row = await db.session.findFirst({
            where: {
                id: subsessionId,
                accountId: userId,
                parentSessionId: { not: null },
            },
            select: SUBSESSION_SELECT,
        });

        if (!row || !row.parentSessionId) {
            return reply.code(404).send({
                ok: false,
                error: 'subsession_not_found',
                message: `Subsession ${subsessionId} was not found`,
            });
        }

        const cb = await db.subsessionCallback.findFirst({
            where: {
                accountId: userId,
                subsessionId: row.id,
            },
            orderBy: { endedAt: 'desc' },
            select: {
                sealedSummary: true,
                endedAt: true,
            },
        });

        return reply.send({
            ok: true,
            data: {
                subsession: formatSubsessionRow(row, cb),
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
                sealedSummary: z.string().max(300_000).nullable().optional(),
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
                hibernatedMachineId: true,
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
                hibernatedMachineId: null,
                hibernatedAt: null,
            },
        });
        notifyDaemonDeleteHibernatedSnapshot(userId, existing.hibernatedMachineId, subsessionId);

        const sessionActivity = buildSessionActivityEphemeral(subsessionId, false, now, false, false, null);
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
