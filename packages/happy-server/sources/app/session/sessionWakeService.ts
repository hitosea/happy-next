import {
    buildNewMessageUpdate,
    buildSessionActivityEphemeral,
    eventRouter,
    type ClientConnection,
} from "@/app/events/eventRouter";
import { activityCache } from "@/app/presence/sessionCache";
import { clearSessionTurnState } from "@/app/presence/sessionTurnRuntime";
import { db } from "@/storage/db";
import { log } from "@/utils/log";
import { randomKeyNaked } from "@/utils/randomKeyNaked";

export type WakeSessionResult =
    | { ok: true; alreadyOnline: boolean }
    | { ok: false; reason: 'not_hibernated' | 'machine_offline' | 'snapshot_not_found' | 'wake_failed' | 'wake_timeout'; error?: string };

const DEFAULT_WAKE_TIMEOUT_MS = 18_000;
const DAEMON_WAKE_ACK_TIMEOUT_MS = 15_000;

const inFlightWakes = new Map<string, Promise<WakeSessionResult>>();
const cliConnectWaiters = new Map<string, Set<() => void>>();

function wakeKey(ownerId: string, sessionId: string): string {
    return `${ownerId}:${sessionId}`;
}

export function hasActiveCliConnection(ownerId: string, sessionId: string): boolean {
    const connections = eventRouter.getConnections(ownerId);
    if (!connections) {
        return false;
    }
    return Array.from(connections).some(
        (conn) => conn.connectionType === 'session-scoped' && conn.sessionId === sessionId && conn.socket.connected
    );
}

/**
 * Wait until no active `session-scoped` CLI socket remains for the given session.
 * Used during in-place session upgrades so the old CLI process finishes closing its
 * socket right after acknowledging `restartInPlace` before the daemon spawns the new CLI.
 */
export async function waitForCliSocketDisconnect(
    ownerId: string,
    sessionId: string,
    timeoutMs: number = 5_000,
): Promise<boolean> {
    if (!hasActiveCliConnection(ownerId, sessionId)) {
        return true;
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (!hasActiveCliConnection(ownerId, sessionId)) {
            return true;
        }
    }
    return !hasActiveCliConnection(ownerId, sessionId);
}

function findOnlineMachineConnection(ownerId: string, machineId: string): (ClientConnection & { connectionType: 'machine-scoped' }) | null {
    const connections = eventRouter.getConnections(ownerId);
    if (!connections) {
        return null;
    }
    for (const conn of connections) {
        if (conn.connectionType === 'machine-scoped' && conn.machineId === machineId && conn.socket.connected) {
            return conn;
        }
    }
    return null;
}

function waitForCliSocketAttach(
    ownerId: string,
    sessionId: string,
    timeoutMs: number,
): { promise: Promise<boolean>; cancel: () => void } {
    if (hasActiveCliConnection(ownerId, sessionId)) {
        return { promise: Promise.resolve(true), cancel: () => {} };
    }

    const key = wakeKey(ownerId, sessionId);
    let cancelFn = () => {};
    const promise = new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (connected: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const set = cliConnectWaiters.get(key);
            if (set) {
                set.delete(onConnect);
                if (set.size === 0) {
                    cliConnectWaiters.delete(key);
                }
            }
            resolve(connected);
        };
        cancelFn = () => finish(false);
        const onConnect = () => finish(true);
        const timer = setTimeout(() => {
            finish(hasActiveCliConnection(ownerId, sessionId));
        }, Math.max(100, timeoutMs));

        let set = cliConnectWaiters.get(key);
        if (!set) {
            set = new Set();
            cliConnectWaiters.set(key, set);
        }
        set.add(onConnect);

        // Re-check immediately after registering waiter to close race window
        if (hasActiveCliConnection(ownerId, sessionId)) {
            finish(true);
        }
    });

    return { promise, cancel: cancelFn };
}

/**
 * Called when a `session-scoped` CLI socket connects to the server.
 * 1. Resolves any pending wake waiters immediately.
 * 2. If the session was hibernated, clears hibernation flags and replays any `waiting` messages.
 */
export async function handleSessionCliConnected(ownerId: string, sessionId: string): Promise<void> {
    const key = wakeKey(ownerId, sessionId);
    const waiters = cliConnectWaiters.get(key);
    if (waiters) {
        for (const notify of Array.from(waiters)) {
            notify();
        }
    }

    try {
        const now = new Date();
        const cleared = await db.session.updateMany({
            where: {
                id: sessionId,
                accountId: ownerId,
                hibernatedMachineId: { not: null },
            },
            data: {
                hibernatedMachineId: null,
                hibernatedAt: null,
                active: true,
                lastActiveAt: now,
            },
        });

        if (cleared.count === 0) {
            return;
        }

        log({ module: 'session-wake', sessionId, userId: ownerId }, 'Hibernated session CLI reconnected; cleared hibernation state');

        await eventRouter.emitEphemeralToSessionSubscribers({
            ownerId,
            sessionId,
            payload: buildSessionActivityEphemeral(sessionId, true, now.getTime(), false, false, null),
            recipientFilter: { type: 'user-scoped-only' },
        });

        // Replay any messages queued in `waiting` delivery state while the session was waking
        const waitingMessages = await db.sessionMessage.findMany({
            where: {
                sessionId,
                deliveryIssue: {
                    status: 'waiting',
                },
            },
            orderBy: { seq: 'asc' },
            select: {
                id: true,
                seq: true,
                content: true,
                localId: true,
                sentBy: true,
                sentByName: true,
                createdAt: true,
                updatedAt: true,
            },
        });

        for (const msg of waitingMessages) {
            await eventRouter.emitToSessionSubscribers({
                ownerId,
                sessionId,
                buildPayload: (_uid, seq) => buildNewMessageUpdate(msg, sessionId, seq, randomKeyNaked(12)),
                recipientFilter: { type: 'session-scoped-only', sessionId },
            });
        }
    } catch (error) {
        log({ module: 'session-wake', level: 'error', sessionId, userId: ownerId }, `Error in handleSessionCliConnected: ${error}`);
    }
}

export async function ensureSessionAwake(
    ownerId: string,
    sessionId: string,
    opts?: { timeoutMs?: number },
): Promise<WakeSessionResult> {
    if (hasActiveCliConnection(ownerId, sessionId)) {
        return { ok: true, alreadyOnline: true };
    }

    const key = wakeKey(ownerId, sessionId);
    const existing = inFlightWakes.get(key);
    if (existing) {
        return existing;
    }

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
    const promise = (async (): Promise<WakeSessionResult> => {
        const startedAt = Date.now();
        const session = await db.session.findFirst({
            where: {
                id: sessionId,
                accountId: ownerId,
            },
            select: {
                id: true,
                active: true,
                hibernatedMachineId: true,
            },
        });

        if (!session?.active || !session.hibernatedMachineId) {
            if (hasActiveCliConnection(ownerId, sessionId)) {
                return { ok: true, alreadyOnline: true };
            }
            return { ok: false, reason: 'not_hibernated' };
        }

        const machineId = session.hibernatedMachineId;
        const machineConn = findOnlineMachineConnection(ownerId, machineId);
        if (!machineConn) {
            return { ok: false, reason: 'machine_offline' };
        }

        log({ module: 'session-wake', sessionId, userId: ownerId, machineId }, 'Requesting daemon to wake hibernated session');

        const attachWaiter = waitForCliSocketAttach(ownerId, sessionId, timeoutMs);

        try {
            const ack = await machineConn.socket
                .timeout(Math.min(DAEMON_WAKE_ACK_TIMEOUT_MS, timeoutMs))
                .emitWithAck('wake-hibernated-session', { sessionId }) as {
                    ok?: boolean;
                    reason?: string;
                    error?: string;
                } | undefined;

            if (!ack?.ok) {
                attachWaiter.cancel();
                if (ack?.reason === 'snapshot_not_found') {
                    const now = new Date();
                    clearSessionTurnState(sessionId);
                    await db.session.updateMany({
                        where: {
                            id: sessionId,
                            accountId: ownerId,
                            hibernatedMachineId: machineId,
                        },
                        data: {
                            hibernatedMachineId: null,
                            hibernatedAt: null,
                            active: false,
                            lastActiveAt: now,
                        },
                    });
                    await eventRouter.emitEphemeralToSessionSubscribers({
                        ownerId,
                        sessionId,
                        payload: buildSessionActivityEphemeral(sessionId, false, now.getTime(), false, false, null),
                        recipientFilter: { type: 'user-scoped-only' },
                    });
                    return { ok: false, reason: 'snapshot_not_found', error: ack.error };
                }
                return {
                    ok: false,
                    reason: 'wake_failed',
                    error: ack?.error || ack?.reason || 'Daemon failed to wake session',
                };
            }
        } catch (error) {
            attachWaiter.cancel();
            return {
                ok: false,
                reason: 'wake_failed',
                error: error instanceof Error ? error.message : String(error),
            };
        }

        const connected = await attachWaiter.promise;
        if (!connected) {
            return { ok: false, reason: 'wake_timeout', error: 'Timed out waiting for woken CLI to connect' };
        }

        log({ module: 'session-wake', sessionId, userId: ownerId, elapsedMs: Date.now() - startedAt }, 'Hibernated session woke and connected');
        return { ok: true, alreadyOnline: false };
    })();

    inFlightWakes.set(key, promise);
    try {
        return await promise;
    } finally {
        if (inFlightWakes.get(key) === promise) {
            inFlightWakes.delete(key);
        }
    }
}

export function notifyDaemonDeleteHibernatedSnapshot(
    ownerId: string,
    machineId: string | null | undefined,
    sessionId: string,
): void {
    if (!machineId) {
        return;
    }
    const machineConn = findOnlineMachineConnection(ownerId, machineId);
    if (!machineConn) {
        return;
    }
    try {
        machineConn.socket.emit('delete-hibernated-snapshot', { sessionId });
    } catch (error) {
        log({ module: 'session-wake', level: 'error', sessionId, userId: ownerId, machineId }, `Failed to emit delete-hibernated-snapshot: ${error}`);
    }
}

/**
 * Mark a session ended on the server, clear any hibernation state, notify the daemon
 * to remove its wake snapshot, and broadcast the offline activity ephemeral to clients.
 */
export async function markSessionEndedOnServer(params: {
    userId: string;
    sessionId: string;
    hibernatedMachineId: string | null;
    endedAtMs?: number;
}): Promise<void> {
    const endedAtMs = params.endedAtMs ?? Date.now();
    activityCache.markSessionEnded(params.sessionId, endedAtMs);
    clearSessionTurnState(params.sessionId);

    await db.session.update({
        where: { id: params.sessionId },
        data: {
            lastActiveAt: new Date(endedAtMs),
            active: false,
            hibernatedMachineId: null,
            hibernatedAt: null,
        },
    });
    notifyDaemonDeleteHibernatedSnapshot(params.userId, params.hibernatedMachineId, params.sessionId);

    const sessionActivity = buildSessionActivityEphemeral(params.sessionId, false, endedAtMs, false, false, null);
    eventRouter.emitEphemeralToSessionSubscribers({
        ownerId: params.userId,
        sessionId: params.sessionId,
        payload: sessionActivity,
        recipientFilter: { type: 'user-scoped-only' },
    }).catch((error) => {
        // Not awaited: an unhandled rejection here would exit the whole process
        log({ module: 'session-wake', level: 'error', sessionId: params.sessionId }, `Error broadcasting session end: ${error}`);
    });
}
