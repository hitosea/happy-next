import { db } from "@/storage/db";
import type { SubsessionBatchProgress, SubsessionCallbackItem, SubsessionCallbackStatus } from "happy-wire";
import { buildSubsessionCallbackEphemeral, eventRouter, type SessionScopedConnection } from "@/app/events/eventRouter";
import { ensureSessionAwake } from "@/app/session/sessionWakeService";

/**
 * Durable callback ledger for first-class subsessions.
 *
 * When a subsession finishes a turn, fails, or is stopped, its CLI posts a report with an
 * E2EE `sealedSummary`. The server records one callback row per `(subsessionId, parentSessionId)`
 * and notifies the parent session (or any online session continuing an offline parent via
 * `predecessorSessionId`). The parent pulls owed callbacks on connect, on turn end, and on
 * receiving the push notice, then acks them once handed to its agent.
 */

const MAX_SUCCESSION_DEPTH = 16;
const MAX_PULLED_CALLBACKS = 50;

export function getOnlineSessionConnections(userId: string): Map<string, SessionScopedConnection[]> {
    const bySession = new Map<string, SessionScopedConnection[]>();
    for (const connection of eventRouter.getConnections(userId) ?? []) {
        if (connection.connectionType === 'session-scoped') {
            bySession.set(connection.sessionId, [...(bySession.get(connection.sessionId) ?? []), connection]);
        }
    }
    return bySession;
}

/**
 * Walks backwards through `predecessorSessionId` for sessions that are currently offline,
 * so a restarted/resumed parent session inherits both the subsession list and owed callbacks
 * of the session it replaced — without stealing them from an original session that is still online.
 */
export async function resolveSubsessionCallbackScope(userId: string, sessionId: string): Promise<string[]> {
    const online = getOnlineSessionConnections(userId);
    const scope = [sessionId];
    for (let depth = 0; depth < MAX_SUCCESSION_DEPTH; depth += 1) {
        const session = await db.session.findFirst({
            where: { id: scope[scope.length - 1], accountId: userId },
            select: { predecessorSessionId: true },
        });
        const predecessor = session?.predecessorSessionId;
        if (!predecessor || scope.includes(predecessor) || online.has(predecessor)) {
            break;
        }
        scope.push(predecessor);
    }
    return scope;
}

/**
 * Finds the sessions to notify when a subsession finishes: the direct parent session, plus
 * any successor sessions continuing it while it is offline.
 */
export async function resolveSubsessionCallbackRecipients(
    userId: string,
    parentSessionId: string,
    online: Map<string, unknown>,
): Promise<string[]> {
    const recipients = [parentSessionId];
    let offline = online.has(parentSessionId) ? [] : [parentSessionId];
    for (let depth = 0; depth < MAX_SUCCESSION_DEPTH && offline.length > 0; depth += 1) {
        const successors = await db.session.findMany({
            where: { accountId: userId, predecessorSessionId: { in: offline } },
            select: { id: true },
        });
        const added = successors.map((row) => row.id).filter((id) => !recipients.includes(id));
        recipients.push(...added);
        offline = added.filter((id) => !online.has(id));
    }
    return recipients;
}

export async function computeSubsessionBatchProgress(
    userId: string,
    batchIds: readonly string[],
): Promise<Map<string, SubsessionBatchProgress>> {
    const uniqueBatchIds = [...new Set(batchIds.filter((id) => typeof id === 'string' && id.length > 0))];
    const result = new Map<string, SubsessionBatchProgress>();
    if (uniqueBatchIds.length === 0) {
        return result;
    }

    const siblings = await db.session.findMany({
        where: {
            accountId: userId,
            subsessionBatchId: { in: uniqueBatchIds },
        },
        select: {
            subsessionBatchId: true,
            subsessionStatus: true,
            active: true,
        },
    });

    for (const batchId of uniqueBatchIds) {
        result.set(batchId, {
            batchId,
            total: 0,
            completed: 0,
            failed: 0,
            stopped: 0,
            running: 0,
        });
    }

    for (const sibling of siblings) {
        const batchId = sibling.subsessionBatchId;
        if (!batchId) continue;
        const entry = result.get(batchId);
        if (!entry) continue;
        entry.total += 1;
        switch (sibling.subsessionStatus) {
            case 'completed':
                entry.completed += 1;
                break;
            case 'failed':
                entry.failed += 1;
                break;
            case 'stopped':
            case 'archived':
                entry.stopped += 1;
                break;
            case 'awaiting_approval':
            default:
                if (sibling.active) {
                    entry.running += 1;
                } else {
                    entry.stopped += 1;
                }
                break;
        }
    }

    for (const [batchId, entry] of result.entries()) {
        if (entry.total === 0) {
            result.delete(batchId);
        }
    }

    return result;
}

/**
 * Returns true if `sessionId` (or any offline predecessor it continues) currently owns
 * in-flight child subsessions, unacked child subsession callbacks, in-flight async
 * orchestrator runs, or unacked orchestrator run callbacks.
 *
 * When a subsession finishes a turn while any of these are still pending, its turn end
 * is merely an async wait point — not final task completion — so `completed` callbacks
 * to its parent are automatically deferred until all child work settles.
 */
async function hasPendingChildWork(userId: string, sessionId: string): Promise<boolean> {
    const scope = await resolveSubsessionCallbackScope(userId, sessionId);
    const [activeChild, pendingChildCallback, activeRun, pendingRunCallback] = await Promise.all([
        db.session.findFirst({
            where: {
                accountId: userId,
                parentSessionId: { in: scope },
                active: true,
                OR: [
                    { subsessionStatus: null },
                    { subsessionStatus: { in: ['running', 'awaiting_approval'] } },
                ],
            },
            select: { id: true },
        }),
        db.subsessionCallback.findFirst({
            where: {
                accountId: userId,
                parentSessionId: { in: scope },
            },
            select: { subsessionId: true },
        }),
        db.orchestratorRun.findFirst({
            where: {
                accountId: userId,
                controllerSessionId: { in: scope },
                status: { in: ['queued', 'running'] },
            },
            select: { id: true },
        }),
        db.orchestratorRunCallback.findFirst({
            where: {
                sessionId: { in: scope },
            },
            select: { runId: true },
        }),
    ]);

    return Boolean(activeChild || pendingChildCallback || activeRun || pendingRunCallback);
}

export async function reportSubsessionOutcome(params: {
    userId: string;
    subsessionId: string;
    status: SubsessionCallbackStatus;
    sealedSummary?: string | null;
    endedAt?: Date;
}): Promise<{
    subsessionId: string;
    parentSessionId: string;
    batchId: string | null;
    status: SubsessionCallbackStatus | 'running';
    deferred?: boolean;
    endedAt: string;
    batchProgress: SubsessionBatchProgress | null;
} | null> {
    const { userId, subsessionId, status } = params;
    const endedAt = params.endedAt ?? new Date();
    const sealedSummary = params.sealedSummary ?? null;

    const session = await db.session.findFirst({
        where: { id: subsessionId, accountId: userId },
        select: {
            id: true,
            parentSessionId: true,
            subsessionBatchId: true,
        },
    });
    if (!session || !session.parentSessionId) {
        return null;
    }

    const parentSessionId = session.parentSessionId;
    const batchId = session.subsessionBatchId ?? null;

    if (status === 'completed' && await hasPendingChildWork(userId, session.id)) {
        const batchProgressMap = batchId
            ? await computeSubsessionBatchProgress(userId, [batchId])
            : new Map<string, SubsessionBatchProgress>();
        return {
            subsessionId: session.id,
            parentSessionId,
            batchId,
            status: 'running',
            deferred: true,
            endedAt: endedAt.toISOString(),
            batchProgress: batchId ? (batchProgressMap.get(batchId) ?? null) : null,
        };
    }

    await db.session.update({
        where: { id: session.id },
        data: { subsessionStatus: status },
    });

    await db.subsessionCallback.upsert({
        where: {
            subsessionId_parentSessionId: {
                subsessionId: session.id,
                parentSessionId,
            },
        },
        create: {
            subsessionId: session.id,
            parentSessionId,
            accountId: userId,
            batchId,
            status,
            sealedSummary,
            endedAt,
        },
        update: {
            batchId,
            status,
            sealedSummary,
            endedAt,
        },
    });

    const batchProgressMap = batchId
        ? await computeSubsessionBatchProgress(userId, [batchId])
        : new Map<string, SubsessionBatchProgress>();
    const batchProgress = batchId ? (batchProgressMap.get(batchId) ?? null) : null;

    const endedAtIso = endedAt.toISOString();
    const online = getOnlineSessionConnections(userId);
    const recipients = await resolveSubsessionCallbackRecipients(userId, parentSessionId, online);
    for (const targetSessionId of recipients) {
        eventRouter.emitEphemeral({
            userId,
            payload: buildSubsessionCallbackEphemeral(session.id, parentSessionId, status, endedAtIso),
            recipientFilter: {
                type: 'all-interested-in-session',
                sessionId: targetSessionId,
            },
        });
    }

    if (!online.has(parentSessionId)) {
        const parentSession = await db.session.findUnique({
            where: { id: parentSessionId },
            select: { hibernatedMachineId: true },
        });
        if (parentSession?.hibernatedMachineId) {
            void ensureSessionAwake(userId, parentSessionId).then((wakeResult) => {
                if (wakeResult.ok) {
                    eventRouter.emitEphemeral({
                        userId,
                        payload: buildSubsessionCallbackEphemeral(session.id, parentSessionId, status, endedAtIso),
                        recipientFilter: {
                            type: 'session-scoped-only',
                            sessionId: parentSessionId,
                        },
                    });
                }
            }).catch(() => {});
        }
    }

    return {
        subsessionId: session.id,
        parentSessionId,
        batchId,
        status,
        endedAt: endedAtIso,
        batchProgress,
    };
}

export async function pullSubsessionCallbacks(params: {
    userId: string;
    sessionId: string;
    predecessorSessionId?: string;
}): Promise<SubsessionCallbackItem[]> {
    const { userId, sessionId, predecessorSessionId } = params;
    if (predecessorSessionId) {
        await db.session.updateMany({
            where: { id: sessionId, accountId: userId, predecessorSessionId: null },
            data: { predecessorSessionId },
        });
    }

    const scope = await resolveSubsessionCallbackScope(userId, sessionId);
    const rows = await db.subsessionCallback.findMany({
        where: {
            accountId: userId,
            parentSessionId: { in: scope },
        },
        orderBy: { endedAt: 'asc' },
        take: MAX_PULLED_CALLBACKS,
        select: {
            subsessionId: true,
            parentSessionId: true,
            batchId: true,
            status: true,
            sealedSummary: true,
            endedAt: true,
        },
    });

    const batchIds = rows
        .map((row) => row.batchId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const progressByBatch = await computeSubsessionBatchProgress(userId, batchIds);

    // Deduplicate by subsessionId in case callbacks were somehow queued across predecessors
    const deduped = new Map<string, SubsessionCallbackItem>();
    for (const row of rows) {
        const status: SubsessionCallbackStatus = row.status === 'awaiting_approval'
            || row.status === 'failed'
            || row.status === 'stopped'
            ? row.status
            : 'completed';
        deduped.set(row.subsessionId, {
            subsessionId: row.subsessionId,
            parentSessionId: row.parentSessionId,
            batchId: row.batchId ?? null,
            status,
            sealedSummary: row.sealedSummary ?? null,
            endedAt: row.endedAt.toISOString(),
            batchProgress: row.batchId ? (progressByBatch.get(row.batchId) ?? null) : null,
        });
    }
    return [...deduped.values()];
}

export async function ackSubsessionCallbacks(params: {
    userId: string;
    sessionId: string;
    callbacks: Array<{ subsessionId: string; knownAt: Date }>;
}): Promise<void> {
    const { userId, sessionId, callbacks } = params;
    if (callbacks.length === 0) return;

    const scope = await resolveSubsessionCallbackScope(userId, sessionId);
    await db.subsessionCallback.deleteMany({
        where: {
            accountId: userId,
            parentSessionId: { in: scope },
            OR: callbacks.map(({ subsessionId, knownAt }) => ({
                subsessionId,
                endedAt: { lte: knownAt },
            })),
        },
    });
}
