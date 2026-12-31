import { buildMessageDeliveryErrorEphemeral, buildNewMessageUpdate, eventRouter, type ClientConnection } from "@/app/events/eventRouter";
import { clearSessionTurnState } from "@/app/presence/sessionTurnRuntime";
import { ensureSessionAwake, hasActiveCliConnection } from "@/app/session/sessionWakeService";
import { db } from "@/storage/db";
import { allocateSessionSeqBatch } from "@/storage/seq";
import { log } from "@/utils/log";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import type { MessageLandmark } from "happy-wire";

export type DispatchSessionMessageParams = {
    ownerId: string;
    sessionId: string;
    content: string;
    localId: string;
    sentBy: string | null;
    sentByName: string | null;
    trackCliDelivery: boolean;
    /** The record's kind as its sender says, or null when unsaid (see `SessionMessage.kind`) */
    kind: SessionMessageKind | null;
    /** The record's minimap landmark as its sender says, or null when unsaid */
    landmark: MessageLandmark | null;
    /** A connection that already has the message, not to be sent it again: the CLI a steered message came through */
    skipSenderConnection?: ClientConnection;
};

export const sessionMessageKinds = ['text', 'other'] as const;
export type SessionMessageKind = typeof sessionMessageKinds[number];

export type DispatchedSessionMessage = {
    id: string;
    seq: number;
    localId: string | null;
    sentBy: string | null;
    sentByName: string | null;
    createdAt: Date;
    updatedAt: Date;
};

function hasReceiptCapableCliConnection(userId: string, sessionId: string): boolean {
    const connections = eventRouter.getConnections(userId);
    if (!connections) {
        return false;
    }

    return Array.from(connections).some((connection) => (
        connection.connectionType === 'session-scoped' &&
        connection.sessionId === sessionId &&
        connection.supportsMessageReceipt
    ));
}

export async function dispatchSessionMessage(params: DispatchSessionMessageParams): Promise<{
    message: DispatchedSessionMessage;
    ownerSessionScopedDeliveries: number;
}> {
    const hasCliConnection = hasActiveCliConnection(params.ownerId, params.sessionId);
    const shouldTrackCliDelivery = params.trackCliDelivery
        && hasReceiptCapableCliConnection(params.ownerId, params.sessionId);

    const isHibernatedSession = !hasCliConnection
        ? Boolean((await db.session.findFirst({
            where: { id: params.sessionId, accountId: params.ownerId, active: true },
            select: { hibernatedMachineId: true },
        }))?.hibernatedMachineId)
        : false;

    const createWaitingDelivery = shouldTrackCliDelivery || isHibernatedSession;

    const createdMessage = await db.$transaction(async (tx) => {
        const [seq] = await allocateSessionSeqBatch(params.sessionId, 1, tx);
        const created = await tx.sessionMessage.create({
            data: {
                sessionId: params.sessionId,
                seq,
                content: {
                    t: 'encrypted',
                    c: params.content,
                },
                localId: params.localId,
                sentBy: params.sentBy,
                sentByName: params.sentByName,
                kind: params.kind,
                landmark: params.landmark,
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

        if (createWaitingDelivery) {
            await tx.sessionMessageDeliveryIssue.create({
                data: {
                    sessionMessageId: created.id,
                    status: 'waiting',
                },
            });
        }

        return created;
    });

    const payloadMessage = {
        ...createdMessage,
        content: { t: 'encrypted', c: params.content },
    };

    const emitResult = await eventRouter.emitToSessionSubscribers({
        ownerId: params.ownerId,
        sessionId: params.sessionId,
        buildPayload: (_uid, seq) => buildNewMessageUpdate(payloadMessage, params.sessionId, seq, randomKeyNaked(12)),
        recipientFilter: { type: 'all-interested-in-session', sessionId: params.sessionId },
        skipSenderConnection: params.skipSenderConnection,
    });

    if (emitResult.ownerDelivery.sessionScoped === 0) {
        if (isHibernatedSession) {
            // Wake hibernated CLI in background regardless of trackCliDelivery;
            // handleSessionCliConnected will replay this `waiting` message.
            void ensureSessionAwake(params.ownerId, params.sessionId).then(async (wakeResult) => {
                if (wakeResult.ok) {
                    return;
                }
                clearSessionTurnState(params.sessionId);
                await db.sessionMessageDeliveryIssue.upsert({
                    where: { sessionMessageId: createdMessage.id },
                    create: {
                        sessionMessageId: createdMessage.id,
                        status: 'error',
                        reason: 'no_cli_connection',
                    },
                    update: {
                        status: 'error',
                        reason: 'no_cli_connection',
                    },
                });
                await eventRouter.emitEphemeralToSessionSubscribers({
                    ownerId: params.ownerId,
                    sessionId: params.sessionId,
                    payload: buildMessageDeliveryErrorEphemeral(params.sessionId, createdMessage.id, createdMessage.localId ?? null, 'no_cli_connection'),
                    recipientFilter: { type: 'all-interested-in-session', sessionId: params.sessionId },
                });
            }).catch((error) => {
                // Not awaited: an unhandled rejection here would exit the whole process. The message
                // stays `waiting` until the delivery timeout worker marks it as failed.
                clearSessionTurnState(params.sessionId);
                log({ module: 'session-message-dispatch', level: 'error', sessionId: params.sessionId }, `Error waking session for message: ${error}`);
            });
        } else if (params.trackCliDelivery) {
            await db.sessionMessageDeliveryIssue.upsert({
                where: {
                    sessionMessageId: createdMessage.id,
                },
                create: {
                    sessionMessageId: createdMessage.id,
                    status: 'error',
                    reason: 'no_cli_connection',
                },
                update: {
                    status: 'error',
                    reason: 'no_cli_connection',
                },
            });

            await eventRouter.emitEphemeralToSessionSubscribers({
                ownerId: params.ownerId,
                sessionId: params.sessionId,
                payload: buildMessageDeliveryErrorEphemeral(params.sessionId, createdMessage.id, createdMessage.localId ?? null, 'no_cli_connection'),
                recipientFilter: { type: 'all-interested-in-session', sessionId: params.sessionId },
            });
        }
    }

    return {
        message: createdMessage,
        ownerSessionScopedDeliveries: emitResult.ownerDelivery.sessionScoped,
    };
}
