import {
    buildPendingMessageDeleteEphemeral,
    buildPendingMessageUpsertEphemeral,
    eventRouter,
} from "@/app/events/eventRouter";
import { canSendMessages, canViewSession, checkSessionAccess, requireAccessLevel } from "@/app/share/accessControl";
import { isSessionBusy, markDispatched } from "@/app/presence/sessionTurnRuntime";
import {
    deletePendingMessage,
    enqueuePendingMessage,
    listPendingMessages,
    listScheduledSessions,
    hasDispatchablePendingMessage,
    pausePendingMessage,
    pinPendingMessage,
    releasePendingMessageForSendNow,
    updatePendingMessageContent,
    updatePendingMessageDeliverAt,
    type PendingMessageRecord,
} from "@/app/session/pendingMessageService";
import { dispatchNextPendingIfPossible } from "@/app/session/pendingMessageAutoDispatch";
import { steerPendingMessage } from "@/app/session/pendingMessageSteer";
import { dispatchSessionMessage, sessionMessageKinds } from "@/app/session/sessionMessageDispatch";
import {
    SESSION_MESSAGE_SELECT,
    fetchFoldedMessagesPage,
    findSessionFoldById,
    locateSessionFold,
    upsertSessionFoldIndexes,
} from "@/app/session/sessionFoldIndex";
import { sessionResourceMarksAdd } from "@/app/session/sessionResourceMarksAdd";
import { db } from "@/storage/db";
import {
    FOLD_INDEX_SCHEMA_VERSION,
    MessageViewModeSchema,
    PutFoldIndexBodySchema,
    messageLandmarks,
} from "happy-wire";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { type Fastify } from "../types";
import { scheduleFirstMessageReplay } from "./firstMessageReplay";

const getMessagesQuerySchema = z.object({
    after_seq: z.coerce.number().int().min(0).optional(),
    before_seq: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    /** Only the records of this kind, and those of none said, which a reader then sorts itself */
    kind: z.enum(sessionMessageKinds).optional(),
    /** Only landmark rows, and those of this one kind; a reader tells filtering apart by the echo */
    landmark: z.union([z.literal("any"), z.enum(messageLandmarks)]).optional(),
    /** "folded" skips hidden process rows covered by valid fold indexes and returns fold descriptors */
    view: MessageViewModeSchema.optional(),
    /** Expected fold index schema version; entries with a different version fall back to full rows */
    fold_version: z.coerce.number().int().min(1).optional(),
});

const sendMessagesBodySchema = z.object({
    messages: z.array(z.object({
        content: z.string(),
        localId: z.string().min(1),
        trackCliDelivery: z.boolean().optional().default(false),
        kind: z.enum(sessionMessageKinds).optional(),
        landmark: z.enum(messageLandmarks).nullish(),
    })).min(1).max(200),
});

const sendMessageBodySchema = z.object({
    content: z.string(),
    localId: z.string().min(1),
    trackCliDelivery: z.boolean().optional().default(false),
    deliverAt: z.number().int().positive().optional(),
    paused: z.boolean().optional(),
});

const pendingMessageParamsSchema = z.object({
    sessionId: z.string(),
    pendingId: z.string(),
});

type SelectedMessage = {
    id: string;
    seq: number;
    content: unknown;
    localId: string | null;
    sentBy: string | null;
    sentByName: string | null;
    landmark: string | null;
    deliveryIssue?: {
        status: "waiting" | "error";
        reason: string | null;
    } | null;
    createdAt: Date;
    updatedAt: Date;
};

type SendResponseMessage = Omit<SelectedMessage, "content" | "deliveryIssue" | "landmark">;

type ExistingSendMessage = {
    id: string;
    seq: number;
    localId: string | null;
    sentBy: string | null;
    sentByName: string | null;
    createdAt: Date;
    updatedAt: Date;
};

function toResponseMessage(message: SelectedMessage) {
    return {
        id: message.id,
        seq: message.seq,
        content: message.content,
        localId: message.localId,
        sentBy: message.sentBy,
        sentByName: message.sentByName,
        landmark: message.landmark,
        deliveryIssue: message.deliveryIssue
            ? {
                status: message.deliveryIssue.status,
                reason: message.deliveryIssue.reason,
            }
            : undefined,
        createdAt: message.createdAt.getTime(),
        updatedAt: message.updatedAt.getTime(),
    };
}

function toSendResponseMessage(message: SendResponseMessage) {
    return {
        id: message.id,
        seq: message.seq,
        localId: message.localId,
        sentBy: message.sentBy,
        sentByName: message.sentByName,
        createdAt: message.createdAt.getTime(),
        updatedAt: message.updatedAt.getTime(),
    };
}

function toPendingResponseMessage(message: PendingMessageRecord) {
    return {
        id: message.id,
        localId: message.localId,
        content: message.content,
        sentBy: message.sentBy,
        sentByName: message.sentByName,
        trackCliDelivery: message.trackCliDelivery,
        pinnedAt: message.pinnedAt ? message.pinnedAt.getTime() : null,
        pausedAt: message.pausedAt ? message.pausedAt.getTime() : null,
        deliverAt: message.deliverAt ? message.deliverAt.getTime() : null,
        steeringAt: message.steeringAt ? message.steeringAt.getTime() : null,
        createdAt: message.createdAt.getTime(),
        updatedAt: message.updatedAt.getTime(),
    };
}

function extractEncryptedText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (
        content &&
        typeof content === "object" &&
        "t" in content &&
        "c" in content &&
        (content as { t?: unknown }).t === "encrypted" &&
        typeof (content as { c?: unknown }).c === "string"
    ) {
        return (content as { c: string }).c;
    }

    return "";
}

async function getSessionOwnerId(sessionId: string): Promise<string | null> {
    const session = await db.session.findUnique({
        where: { id: sessionId },
        select: { accountId: true },
    });

    return session?.accountId ?? null;
}

async function getSenderName(userId: string): Promise<string | null> {
    const senderAccount = await db.account.findUnique({
        where: { id: userId },
        select: { firstName: true, username: true },
    });

    return senderAccount?.firstName || senderAccount?.username || null;
}

async function findExistingSentMessageByLocalId(sessionId: string, localId: string): Promise<ExistingSendMessage | null> {
    const existingMessages = await db.sessionMessage.findMany({
        where: {
            sessionId,
            localId: { in: [localId] },
        },
        take: 1,
        select: {
            id: true,
            seq: true,
            localId: true,
            sentBy: true,
            sentByName: true,
            createdAt: true,
            updatedAt: true,
        },
    });

    return (existingMessages[0] as ExistingSendMessage | undefined) ?? null;
}

async function emitPendingUpsert(ownerId: string, sessionId: string, pending: PendingMessageRecord) {
    await eventRouter.emitEphemeralToSessionSubscribers({
        ownerId,
        sessionId,
        payload: buildPendingMessageUpsertEphemeral(sessionId, pending),
        recipientFilter: { type: "all-interested-in-session", sessionId },
    });
}

async function emitPendingDelete(ownerId: string, sessionId: string, pendingId: string) {
    await eventRouter.emitEphemeralToSessionSubscribers({
        ownerId,
        sessionId,
        payload: buildPendingMessageDeleteEphemeral(sessionId, pendingId),
        recipientFilter: { type: "all-interested-in-session", sessionId },
    });
}

export function resolveSendMode(input: { hasPending: boolean; isThinking: boolean }): "queued" | "sent" {
    if (input.hasPending || input.isThinking) {
        return "queued";
    }

    return "sent";
}

export function v3SessionRoutes(app: Fastify) {
    app.get("/v3/sessions/:sessionId/messages", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string(),
            }),
            querystring: getMessagesQuerySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const { after_seq, before_seq, limit, kind, landmark, view, fold_version } = request.query;

        if (after_seq !== undefined && before_seq !== undefined) {
            return reply.code(400).send({ error: "Cannot specify both after_seq and before_seq" });
        }
        if (view === "folded" && after_seq !== undefined) {
            return reply.code(400).send({ error: "Cannot use view=folded with after_seq" });
        }

        const session = await db.session.findFirst({
            where: {
                id: sessionId,
                OR: [
                    { accountId: userId },
                    { shares: { some: { sharedWithUserId: userId } } },
                ],
            },
            select: { id: true },
        });

        if (!session) {
            return reply.code(404).send({ error: "Session not found" });
        }

        if (view === "folded" && !kind && !landmark) {
            const foldedPage = await fetchFoldedMessagesPage({
                sessionId,
                beforeSeq: before_seq,
                limit,
                schemaVersion: fold_version ?? FOLD_INDEX_SCHEMA_VERSION,
            });
            return reply.send({
                messages: foldedPage.messages.map(toResponseMessage),
                folds: foldedPage.folds,
                hasMore: foldedPage.hasMore,
                oldestSeq: foldedPage.oldestSeq,
                nextBeforeSeq: foldedPage.nextBeforeSeq,
                view: "folded",
            });
        }

        const isForward = after_seq !== undefined;
        const seqFilter = after_seq !== undefined
            ? { gt: after_seq }
            : before_seq !== undefined
                ? { lt: before_seq }
                : undefined;
        const orderBy = isForward ? "asc" as const : "desc" as const;

        const messages = await db.sessionMessage.findMany({
            where: {
                sessionId,
                ...(seqFilter ? { seq: seqFilter } : {}),
                ...(kind ? { OR: [{ kind }, { kind: null }] } : {}),
                ...(landmark === "any" ? { landmark: { not: null } } : {}),
                ...(landmark && landmark !== "any" ? { landmark } : {}),
            },
            orderBy: { seq: orderBy },
            take: limit + 1,
            select: SESSION_MESSAGE_SELECT,
        });
        const oldestMessage = await db.sessionMessage.findFirst({
            where: { sessionId },
            orderBy: { seq: "asc" },
            select: { seq: true },
        });

        const hasMore = messages.length > limit;
        const page = hasMore ? messages.slice(0, limit) : messages;

        return reply.send({
            messages: page.map(toResponseMessage),
            hasMore,
            oldestSeq: oldestMessage?.seq ?? null,
            // Said back so a reader knows the server sorted by it: one before kinds were kept
            // ignores the parameter and returns every record
            ...(kind ? { kind } : {}),
            ...(landmark ? { landmark } : {}),
        });
    });

    // The seq range whose resources are marked, so a reader lists it by landmarks alone
    app.get("/v3/sessions/:sessionId/resource-marks", {
        preHandler: app.authenticate,
        schema: { params: z.object({ sessionId: z.string() }) },
    }, async (request, reply) => {
        if (!await canViewSession(request.userId, request.params.sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }
        const session = await db.session.findUnique({
            where: { id: request.params.sessionId },
            select: { resourceMarksFromSeq: true, resourceMarksToSeq: true },
        });
        const marked = session?.resourceMarksFromSeq != null && session.resourceMarksToSeq != null;
        return reply.send({
            fromSeq: marked ? session.resourceMarksFromSeq : null,
            toSeq: marked ? session.resourceMarksToSeq : null,
        });
    });

    // A client that read a seq range reports the records in it that carry resources. Only the
    // owner and admins write the index everyone sharing the session reads
    app.post("/v3/sessions/:sessionId/resource-marks", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ sessionId: z.string() }),
            body: z.object({
                fromSeq: z.number().int().min(0),
                toSeq: z.number().int().min(0),
                seqs: z.array(z.number().int().min(0)).max(1000),
            }).refine((body) => body.fromSeq <= body.toSeq, { message: "fromSeq must not exceed toSeq" }),
        },
    }, async (request, reply) => {
        const access = await checkSessionAccess(request.userId, request.params.sessionId);
        if (!access) {
            return reply.code(404).send({ error: "Session not found" });
        }
        if (!requireAccessLevel(access, "admin")) {
            return reply.code(403).send({ error: "Forbidden" });
        }
        const { fromSeq, toSeq, seqs } = request.body;
        if (!await sessionResourceMarksAdd(request.params.sessionId, fromSeq, toSeq, seqs)) {
            return reply.code(409).send({ error: "Range does not touch the marked range" });
        }
        return reply.send({ ok: true });
    });

    // Fetch all messages inside a single folded turn span (supports paging for very large turns).
    app.get("/v3/sessions/:sessionId/folds/:foldId/messages", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string(),
                foldId: z.string().min(1),
            }),
            querystring: z.object({
                after_seq: z.coerce.number().int().min(0).optional(),
                limit: z.coerce.number().int().min(1).max(500).default(200),
            }),
        },
    }, async (request, reply) => {
        const { sessionId, foldId } = request.params;
        const { after_seq, limit } = request.query;

        if (!await canViewSession(request.userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const fold = await findSessionFoldById(sessionId, foldId);
        if (!fold) {
            return reply.code(404).send({ error: "Fold index not found" });
        }

        const minSeq = after_seq !== undefined ? Math.max(fold.fromSeq, after_seq + 1) : fold.fromSeq;
        if (minSeq > fold.toSeq) {
            return reply.send({
                fold,
                messages: [],
                hasMore: false,
            });
        }

        const rows = await db.sessionMessage.findMany({
            where: {
                sessionId,
                seq: {
                    gte: minSeq,
                    lte: fold.toSeq,
                },
            },
            orderBy: { seq: "asc" },
            take: limit + 1,
            select: SESSION_MESSAGE_SELECT,
        });

        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        return reply.send({
            fold,
            messages: page.map(toResponseMessage),
            hasMore,
        });
    });

    // Locate which fold (if any) contains a target message by seq or message_id.
    app.get("/v3/sessions/:sessionId/folds/locate", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string(),
            }),
            querystring: z.object({
                seq: z.coerce.number().int().min(0).optional(),
                message_id: z.string().min(1).optional(),
                fold_version: z.coerce.number().int().min(1).optional(),
            }),
        },
    }, async (request, reply) => {
        const { sessionId } = request.params;
        const { seq, message_id, fold_version } = request.query;

        if (seq === undefined && !message_id) {
            return reply.code(400).send({ error: "Must specify either seq or message_id" });
        }

        if (!await canViewSession(request.userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const located = await locateSessionFold({
            sessionId,
            seq,
            messageId: message_id,
            schemaVersion: fold_version ?? FOLD_INDEX_SCHEMA_VERSION,
        });
        return reply.send(located);
    });

    // Persist or backfill settled turn fold indexes. Only owner and admins may write the index.
    app.put("/v3/sessions/:sessionId/fold-index", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string(),
            }),
            body: PutFoldIndexBodySchema,
        },
    }, async (request, reply) => {
        const { sessionId } = request.params;
        const access = await checkSessionAccess(request.userId, sessionId);
        if (!access) {
            return reply.code(404).send({ error: "Session not found" });
        }
        if (!requireAccessLevel(access, "admin")) {
            return reply.code(403).send({ error: "Forbidden" });
        }

        const result = await upsertSessionFoldIndexes(sessionId, request.body.entries);
        if (!result.ok) {
            return reply.code(400).send({ error: result.error });
        }
        return reply.send({ ok: true, entries: result.entries });
    });

    app.post("/v3/sessions/:sessionId/messages", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string(),
            }),
            body: sendMessagesBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const { messages } = request.body;

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const sentByName = await getSenderName(userId);

        const firstMessageByLocalId = new Map<string, z.infer<typeof sendMessagesBodySchema>["messages"][number]>();
        for (const message of messages) {
            if (!firstMessageByLocalId.has(message.localId)) {
                firstMessageByLocalId.set(message.localId, message);
            }
        }

        const uniqueMessages = Array.from(firstMessageByLocalId.values());
        const existingMessages = await db.sessionMessage.findMany({
            where: {
                sessionId,
                localId: { in: uniqueMessages.map((message) => message.localId) },
            },
            select: {
                id: true,
                seq: true,
                localId: true,
                sentBy: true,
                sentByName: true,
                createdAt: true,
                updatedAt: true,
            },
        });
        const existingByLocalId = new Map<string, ExistingSendMessage>();
        for (const message of existingMessages) {
            if (message.localId) {
                existingByLocalId.set(message.localId, message as ExistingSendMessage);
            }
        }

        const responseMessages: ExistingSendMessage[] = [];
        for (const message of uniqueMessages) {
            const existing = existingByLocalId.get(message.localId);
            if (existing) {
                responseMessages.push(existing);
                continue;
            }

            const dispatched = await dispatchSessionMessage({
                ownerId,
                sessionId,
                content: message.content,
                localId: message.localId,
                sentBy: userId,
                sentByName,
                trackCliDelivery: message.trackCliDelivery,
                kind: message.kind ?? null,
                landmark: message.landmark ?? null,
            });

            if (dispatched.message.seq === 1 && dispatched.ownerSessionScopedDeliveries === 0) {
                scheduleFirstMessageReplay({
                    ownerId,
                    sessionId,
                    message: {
                        ...dispatched.message,
                        content: {
                            t: "encrypted",
                            c: message.content,
                        },
                    },
                });
            }

            responseMessages.push(dispatched.message);
        }

        responseMessages.sort((a, b) => a.seq - b.seq);

        return reply.send({
            messages: responseMessages.map(toSendResponseMessage),
        });
    });

    // Sessions with scheduled messages, so the session list can mark them without
    // loading every session's pending queue.
    app.get("/v3/sessions/scheduled", {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const sessions = await listScheduledSessions(request.userId);
        return reply.send({ sessions });
    });

    app.get("/v3/sessions/:sessionId/pending-messages", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string(),
            }),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        // Read access is enough to view the pending queue — mirror GET /messages,
        // which only requires view-level access. Gating this behind edit access
        // (canSendMessages) 404s view-only shared sessions, and the client then
        // retries the "permanent" 404 forever. Mutations below still require edit.
        if (!await canViewSession(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const messages = await listPendingMessages(sessionId);
        return reply.send({
            messages: messages.map(toPendingResponseMessage),
        });
    });

    app.post("/v3/sessions/:sessionId/send", {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string(),
            }),
            body: sendMessageBodySchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const { localId, content, trackCliDelivery, deliverAt, paused } = request.body;

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const existingSentMessage = await findExistingSentMessageByLocalId(sessionId, localId);
        if (existingSentMessage) {
            return reply.send({
                mode: "sent",
                message: toSendResponseMessage(existingSentMessage),
            });
        }

        const sentByName = await getSenderName(userId);

        // A scheduled send always goes to the durable pending queue, even when the
        // session is idle: the scheduled-message worker (or a turn end) dispatches
        // it once its time arrives.
        if (deliverAt !== undefined) {
            if (deliverAt <= Date.now()) {
                return reply.code(400).send({ error: "deliverAt must be in the future" });
            }

            const { message: scheduledMessage, created } = await enqueuePendingMessage({
                sessionId,
                localId,
                content,
                sentBy: userId,
                sentByName,
                trackCliDelivery,
                deliverAt: new Date(deliverAt),
                pausedAt: paused ? new Date() : null,
            });

            if (created) {
                await emitPendingUpsert(ownerId, sessionId, scheduledMessage);
            }

            return reply.send({
                mode: "scheduled",
                pending: toPendingResponseMessage(scheduledMessage),
            });
        }

        // A paused send stashes the message directly into the durable pending queue
        // as a draft, without auto-dispatching even when the session is idle.
        if (paused) {
            const { message: pausedMessage, created } = await enqueuePendingMessage({
                sessionId,
                localId,
                content,
                sentBy: userId,
                sentByName,
                trackCliDelivery,
                pausedAt: new Date(),
            });

            if (created) {
                await emitPendingUpsert(ownerId, sessionId, pausedMessage);
            }

            return reply.send({
                mode: "queued",
                pending: toPendingResponseMessage(pausedMessage),
            });
        }
        // Only messages that are ready to go out gate new sends. Paused drafts and
        // not-yet-due scheduled messages are invisible to the queue decision: a
        // lone draft must not force every new message into the queue while the
        // session is idle.
        const hasPending = await hasDispatchablePendingMessage(sessionId);

        const mode = resolveSendMode({
            hasPending,
            isThinking: isSessionBusy(sessionId),
        });

        if (mode === "queued") {
            const { message: pendingMessage, created } = await enqueuePendingMessage({
                sessionId,
                localId,
                content,
                sentBy: userId,
                sentByName,
                trackCliDelivery,
            });

            if (created) {
                await emitPendingUpsert(ownerId, sessionId, pendingMessage);
            }

            const dispatchResult = await dispatchNextPendingIfPossible({
                ownerId,
                sessionId,
                delayMs: 0,
            });

            return reply.send({
                mode,
                dispatched: dispatchResult.pendingId === pendingMessage.id,
                pending: toPendingResponseMessage(pendingMessage),
            });
        }

        let dispatched: Awaited<ReturnType<typeof dispatchSessionMessage>>;
        try {
            dispatched = await dispatchSessionMessage({
                ownerId,
                sessionId,
                content,
                localId,
                sentBy: userId,
                sentByName,
                trackCliDelivery,
                // Sent from the app as the user's words, like a pending message
                kind: "text",
                landmark: "prompt",
            });
        } catch (error) {
            // A concurrent request sharing this localId (e.g. hedged retries) may
            // have inserted the message between our existence check above and the
            // create. Treat the unique-constraint violation as idempotent and
            // return the row the other request created, mirroring the dedup branch.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                const winner = await findExistingSentMessageByLocalId(sessionId, localId);
                if (winner) {
                    return reply.send({
                        mode: "sent",
                        message: toSendResponseMessage(winner),
                    });
                }
            }
            throw error;
        }

        if (dispatched.message.seq === 1 && dispatched.ownerSessionScopedDeliveries === 0) {
            scheduleFirstMessageReplay({
                ownerId,
                sessionId,
                message: {
                    ...dispatched.message,
                    content: {
                        t: "encrypted",
                        c: content,
                    },
                },
            });
        }

        // Direct send doesn't pass through the auto-dispatch worker, but we still
        // mark the runtime as awaiting turn start so subsequent /send calls queue
        // until we observe the next thinking=true heartbeat.
        markDispatched(sessionId);

        return reply.send({
            mode,
            message: toSendResponseMessage(dispatched.message),
        });
    });

    app.post("/v3/sessions/:sessionId/pending-messages/:pendingId/pin", {
        preHandler: app.authenticate,
        schema: {
            params: pendingMessageParamsSchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId, pendingId } = request.params;

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const pending = await pinPendingMessage(sessionId, pendingId);
        if (!pending) {
            return reply.code(404).send({ error: "Pending message not found" });
        }
        if (pending === "steering") {
            return reply.code(409).send({ error: "Pending message is steering" });
        }

        await emitPendingUpsert(ownerId, sessionId, pending);

        return reply.send({
            message: toPendingResponseMessage(pending),
        });
    });

    app.post("/v3/sessions/:sessionId/pending-messages/:pendingId/pause", {
        preHandler: app.authenticate,
        schema: {
            params: pendingMessageParamsSchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId, pendingId } = request.params;

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const pending = await pausePendingMessage(sessionId, pendingId);
        if (!pending) {
            return reply.code(404).send({ error: "Pending message not found" });
        }
        if (pending === "steering") {
            return reply.code(409).send({ error: "Pending message is steering" });
        }

        await emitPendingUpsert(ownerId, sessionId, pending);

        // Dispatch is otherwise only triggered by turn end or a new send. If the
        // session is already idle when a message is resumed, nothing would ever
        // pick it up, so kick the dispatcher here (no-op while the session is busy).
        let dispatched = false;
        if (!pending.pausedAt) {
            const dispatchResult = await dispatchNextPendingIfPossible({
                ownerId,
                sessionId,
                delayMs: 0,
            });
            dispatched = dispatchResult.pendingId === pending.id;
        }

        return reply.send({
            dispatched,
            message: toPendingResponseMessage(pending),
        });
    });

    app.patch("/v3/sessions/:sessionId/pending-messages/:pendingId", {
        preHandler: app.authenticate,
        schema: {
            params: pendingMessageParamsSchema,
            // Either replace the content or reschedule, never both in one call.
            body: z.union([
                z.object({ content: z.string() }),
                z.object({ deliverAt: z.number().int().positive().nullable() }),
            ]),
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId, pendingId } = request.params;
        const body = request.body;

        if ("deliverAt" in body && body.deliverAt !== null && body.deliverAt <= Date.now()) {
            return reply.code(400).send({ error: "deliverAt must be in the future" });
        }

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const pending = "content" in body
            ? await updatePendingMessageContent(sessionId, pendingId, body.content)
            : await updatePendingMessageDeliverAt(sessionId, pendingId, body.deliverAt === null ? null : new Date(body.deliverAt));
        if (!pending) {
            return reply.code(404).send({ error: "Pending message not found" });
        }
        if (pending === "steering") {
            return reply.code(409).send({ error: "Pending message is steering" });
        }

        await emitPendingUpsert(ownerId, sessionId, pending);

        return reply.send({
            message: toPendingResponseMessage(pending),
        });
    });

    // Make a pending message the next one out (resume + unschedule + pin) and try
    // to dispatch it right away. If the session is busy it stays pinned at the
    // head of the queue and the caller may abort the running turn.
    app.post("/v3/sessions/:sessionId/pending-messages/:pendingId/send-now", {
        preHandler: app.authenticate,
        schema: {
            params: pendingMessageParamsSchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId, pendingId } = request.params;

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const pending = await releasePendingMessageForSendNow(sessionId, pendingId);
        if (!pending) {
            return reply.code(404).send({ error: "Pending message not found" });
        }
        if (pending === "steering") {
            return reply.code(409).send({ error: "Pending message is steering" });
        }

        await emitPendingUpsert(ownerId, sessionId, pending);

        const result = await dispatchNextPendingIfPossible({ ownerId, sessionId, delayMs: 0 });

        return reply.send({
            dispatched: result.pendingId === pending.id,
            pending: toPendingResponseMessage(pending),
        });
    });

    // Steer a queued message into the running turn without interrupting it ("插话"): it stays in the
    // queue, marked steering, until the agent reads it (see `pendingMessageSteer`).
    app.post("/v3/sessions/:sessionId/pending-messages/:pendingId/steer", {
        preHandler: app.authenticate,
        schema: {
            params: pendingMessageParamsSchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId, pendingId } = request.params;

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const result = await steerPendingMessage({ ownerId, sessionId, pendingId });
        switch (result.status) {
            case "steering":
                return reply.send({ message: toPendingResponseMessage(result.message) });
            case "not_found":
                return reply.code(404).send({ error: "Pending message not found" });
            case "rejected":
                return reply.code(409).send({ error: "Steer rejected", reason: result.reason });
            default:
                return reply.code(409).send({ error: "Cannot steer", reason: result.status });
        }
    });

    app.delete("/v3/sessions/:sessionId/pending-messages/:pendingId", {
        preHandler: app.authenticate,
        schema: {
            params: pendingMessageParamsSchema,
        },
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId, pendingId } = request.params;

        if (!await canSendMessages(userId, sessionId)) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const ownerId = await getSessionOwnerId(sessionId);
        if (!ownerId) {
            return reply.code(404).send({ error: "Session not found" });
        }

        const pending = await deletePendingMessage(sessionId, pendingId);
        if (!pending) {
            return reply.code(404).send({ error: "Pending message not found" });
        }
        if (pending === "steering") {
            return reply.code(409).send({ error: "Pending message is steering" });
        }

        await emitPendingDelete(ownerId, sessionId, pending.id);

        return reply.send({
            ok: true,
            pendingId: pending.id,
        });
    });

}
