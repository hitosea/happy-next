import { Socket } from "socket.io";
import { log } from "@/utils/log";
import { activityCache } from "@/app/presence/sessionCache";
import type { ClientConnection } from "@/app/events/eventRouter";
import {
    TERMINAL_RTC_SIGNAL_EVENT,
    TerminalRtcClientSignalSchema,
    TerminalRtcDaemonSignalSchema,
    type TerminalFrame,
    type TerminalRelayedFrame,
    type TerminalRtcClientSignal,
    type TerminalRtcDaemonSignal,
} from "happy-wire";

/**
 * Terminal output streaming.
 *
 * Terminal output cannot ride the existing RPC path: `rpc-call` forwards via
 * `emitWithAck` with a 30s timeout, so every frame would cost a full
 * daemon→server→client→server→daemon round trip. A busy command emits hundreds
 * of frames a second, which that design cannot carry.
 *
 * So frames travel as plain one-way events here, with the server acting purely
 * as a relay: it never parses the payload. `payload` stays E2E encrypted with
 * the machine key, exactly like message content — terminal output routinely
 * contains tokens, connection strings and other secrets, so the server must not
 * be able to read it.
 *
 * `revision` is deliberately left in the clear. It is a counter, not content,
 * and the client needs it outside the ciphertext to discard frames that were
 * already folded into the screen snapshot it attached with.
 */

/** `${machineId}:${terminalId}` — terminal ids are only unique per machine. */
type TerminalKey = string;

/** Sockets currently watching each terminal. */
const subscribers = new Map<TerminalKey, Set<Socket>>();

/** Active machine-scoped daemon socket: userId -> machineId -> Socket. */
const machineDaemons = new Map<string, Map<string, Socket>>();

/** Active WebRTC client peers: userId -> machineId -> peerId -> Socket. */
const rtcPeers = new Map<string, Map<string, Map<string, Socket>>>();

function terminalKey(machineId: string, terminalId: string): TerminalKey {
    return `${machineId}:${terminalId}`;
}

function getDaemonSocket(userId: string, machineId: string): Socket | undefined {
    return machineDaemons.get(userId)?.get(machineId);
}

function registerDaemonSocket(userId: string, machineId: string, socket: Socket): void {
    let byMachine = machineDaemons.get(userId);
    if (!byMachine) {
        byMachine = new Map();
        machineDaemons.set(userId, byMachine);
    }
    byMachine.set(machineId, socket);
}

function unregisterDaemonSocket(userId: string, machineId: string, socket: Socket): boolean {
    const byMachine = machineDaemons.get(userId);
    if (!byMachine) {
        return false;
    }
    if (byMachine.get(machineId) === socket) {
        byMachine.delete(machineId);
        if (byMachine.size === 0) {
            machineDaemons.delete(userId);
        }
        return true;
    }
    return false;
}

function getRtcPeerSocket(userId: string, machineId: string, peerId: string): Socket | undefined {
    return rtcPeers.get(userId)?.get(machineId)?.get(peerId);
}

function setRtcPeer(userId: string, machineId: string, peerId: string, socket: Socket): void {
    let byMachine = rtcPeers.get(userId);
    if (!byMachine) {
        byMachine = new Map();
        rtcPeers.set(userId, byMachine);
    }

    let byPeer = byMachine.get(machineId);
    if (!byPeer) {
        byPeer = new Map();
        byMachine.set(machineId, byPeer);
    }

    byPeer.set(peerId, socket);
}

function removeRtcPeer(
    userId: string,
    machineId: string,
    peerId: string,
    expectedSocket?: Socket,
): boolean {
    const byMachine = rtcPeers.get(userId);
    const byPeer = byMachine?.get(machineId);
    if (!byPeer || !byPeer.has(peerId)) {
        return false;
    }
    if (expectedSocket !== undefined && byPeer.get(peerId) !== expectedSocket) {
        return false;
    }

    byPeer.delete(peerId);
    if (byPeer.size === 0) {
        byMachine!.delete(machineId);
        if (byMachine!.size === 0) {
            rtcPeers.delete(userId);
        }
    }
    return true;
}

function takeMachineRtcPeers(userId: string, machineId: string): Map<string, Socket> | undefined {
    const byMachine = rtcPeers.get(userId);
    const byPeer = byMachine?.get(machineId);
    if (!byPeer) {
        return undefined;
    }

    byMachine!.delete(machineId);
    if (byMachine!.size === 0) {
        rtcPeers.delete(userId);
    }
    return byPeer;
}

function removeSubscriber(key: TerminalKey, socket: Socket): void {
    const sockets = subscribers.get(key);
    if (!sockets) {
        return;
    }
    sockets.delete(socket);
    if (sockets.size === 0) {
        subscribers.delete(key);
    }
}

interface TerminalSubscribeRequest {
    machineId: string;
    terminalId: string;
}

export function terminalStreamHandler(userId: string, socket: Socket, connection: ClientConnection) {
    let isDisconnected = false;

    /** Tracks `(machineId -> Set<peerId>)` registered by this client socket for O(k) disconnect cleanup. */
    const ownedRtcPeers = new Map<string, Set<string>>();

    function trackOwnedRtcPeer(machineId: string, peerId: string): void {
        let peers = ownedRtcPeers.get(machineId);
        if (!peers) {
            peers = new Set();
            ownedRtcPeers.set(machineId, peers);
        }
        peers.add(peerId);
    }

    function untrackOwnedRtcPeer(machineId: string, peerId: string): void {
        const peers = ownedRtcPeers.get(machineId);
        if (!peers) {
            return;
        }
        peers.delete(peerId);
        if (peers.size === 0) {
            ownedRtcPeers.delete(machineId);
        }
    }

    if (connection.connectionType === 'machine-scoped') {
        registerDaemonSocket(userId, connection.machineId, socket);
    }

    // A client asks to receive a terminal's output. Access is gated on machine
    // ownership: terminals run with the daemon's full environment, so this is
    // stricter than the shared-session RPC allowlist by design.
    socket.on('terminal-subscribe', async (data: TerminalSubscribeRequest, callback: (response: { ok: boolean; error?: string }) => void) => {
        try {
            const machineId = data?.machineId;
            const terminalId = data?.terminalId;

            if (typeof machineId !== 'string' || typeof terminalId !== 'string' || !machineId || !terminalId) {
                callback?.({ ok: false, error: 'Invalid parameters' });
                return;
            }

            const allowed = await activityCache.isMachineValid(machineId, userId);
            if (!allowed) {
                callback?.({ ok: false, error: 'Forbidden' });
                return;
            }

            const key = terminalKey(machineId, terminalId);
            let sockets = subscribers.get(key);
            if (!sockets) {
                sockets = new Set();
                subscribers.set(key, sockets);
            }
            sockets.add(socket);

            callback?.({ ok: true });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in terminal-subscribe: ${error}`);
            callback?.({ ok: false, error: 'Internal error' });
        }
    });

    socket.on('terminal-unsubscribe', (data: TerminalSubscribeRequest) => {
        const machineId = data?.machineId;
        const terminalId = data?.terminalId;
        if (typeof machineId !== 'string' || typeof terminalId !== 'string') {
            return;
        }
        removeSubscriber(terminalKey(machineId, terminalId), socket);
    });

    // A daemon publishes output for one of its terminals. The machine id is read
    // from the connection rather than the frame so a client cannot inject
    // frames into another machine's stream.
    socket.on('terminal-frame', (data: TerminalFrame) => {
        if (connection.connectionType !== 'machine-scoped') {
            return;
        }

        const terminalId = data?.terminalId;
        if (typeof terminalId !== 'string' || !terminalId) {
            return;
        }
        if (typeof data?.revision !== 'number' || typeof data?.payload !== 'string') {
            return;
        }

        const sockets = subscribers.get(terminalKey(connection.machineId, terminalId));
        if (!sockets || sockets.size === 0) {
            return;
        }

        const frame: TerminalRelayedFrame = {
            machineId: connection.machineId,
            terminalId,
            revision: data.revision,
            payload: data.payload,
        };

        for (const subscriber of sockets) {
            // A socket that dropped mid-iteration is cleaned up by its own
            // disconnect handler; skipping it here keeps the loop simple.
            if (subscriber.connected) {
                subscriber.emit('terminal-frame', frame);
            }
        }
    });

    // Zero-knowledge WebRTC DataChannel signaling relay between client and machine daemon.
    // Client -> Daemon: offer | ice | close (machine-ownership gated, peerId conflict protected).
    // Daemon -> Client: answer | ice | close (server-trusted connection.machineId).
    socket.on(
        TERMINAL_RTC_SIGNAL_EVENT,
        async (
            data: unknown,
            callback?: (response: { ok: boolean; error?: string }) => void,
        ) => {
            const ack = typeof callback === 'function' ? callback : undefined;

            if (connection.connectionType === 'machine-scoped') {
                const parsed = TerminalRtcDaemonSignalSchema.safeParse(data);
                if (!parsed.success) {
                    return;
                }

                const { peerId, signal } = parsed.data;
                if (signal.type !== 'answer' && signal.type !== 'ice' && signal.type !== 'close') {
                    return;
                }

                const clientSocket = getRtcPeerSocket(userId, connection.machineId, peerId);
                if (signal.type === 'close') {
                    removeRtcPeer(userId, connection.machineId, peerId);
                }

                if (clientSocket && clientSocket.connected) {
                    const relayed: TerminalRtcClientSignal = {
                        machineId: connection.machineId,
                        peerId,
                        signal,
                    };
                    clientSocket.emit(TERMINAL_RTC_SIGNAL_EVENT, relayed);
                }
                return;
            }

            try {
                const parsed = TerminalRtcClientSignalSchema.safeParse(data);
                if (!parsed.success) {
                    ack?.({ ok: false, error: 'Invalid parameters' });
                    return;
                }

                const { machineId, peerId, signal } = parsed.data;
                if (signal.type !== 'offer' && signal.type !== 'ice' && signal.type !== 'close') {
                    ack?.({ ok: false, error: 'Invalid parameters' });
                    return;
                }

                const allowed = await activityCache.isMachineValid(machineId, userId);
                if (!allowed) {
                    ack?.({ ok: false, error: 'Forbidden' });
                    return;
                }

                // Guard against the socket disconnecting while the async
                // ownership check was in flight.
                if (isDisconnected || !socket.connected) {
                    ack?.({ ok: false, error: 'Disconnected' });
                    return;
                }

                const existingPeer = getRtcPeerSocket(userId, machineId, peerId);
                if (existingPeer && existingPeer !== socket && existingPeer.connected) {
                    ack?.({ ok: false, error: 'Peer ID conflict' });
                    return;
                }

                const daemonSocket = getDaemonSocket(userId, machineId);
                if (!daemonSocket || !daemonSocket.connected) {
                    if (signal.type === 'close') {
                        removeRtcPeer(userId, machineId, peerId, socket);
                        untrackOwnedRtcPeer(machineId, peerId);
                    } else if (signal.type === 'offer') {
                        const offlineClose: TerminalRtcClientSignal = {
                            machineId,
                            peerId,
                            signal: { type: 'close', reason: 'Machine offline' },
                        };
                        socket.emit(TERMINAL_RTC_SIGNAL_EVENT, offlineClose);
                    }
                    ack?.({ ok: false, error: 'Machine offline' });
                    return;
                }

                if (signal.type === 'offer') {
                    setRtcPeer(userId, machineId, peerId, socket);
                    trackOwnedRtcPeer(machineId, peerId);
                } else if (signal.type === 'close') {
                    removeRtcPeer(userId, machineId, peerId, socket);
                    untrackOwnedRtcPeer(machineId, peerId);
                }

                const forwarded: TerminalRtcDaemonSignal = {
                    peerId,
                    signal,
                };
                daemonSocket.emit(TERMINAL_RTC_SIGNAL_EVENT, forwarded);
                ack?.({ ok: true });
            } catch (error) {
                log({ module: 'websocket', level: 'error' }, `Error in ${TERMINAL_RTC_SIGNAL_EVENT}: ${error}`);
                ack?.({ ok: false, error: 'Internal error' });
            }
        },
    );

    socket.on('disconnect', () => {
        isDisconnected = true;

        if (connection.connectionType === 'machine-scoped') {
            const wasCurrentDaemon = unregisterDaemonSocket(userId, connection.machineId, socket);
            if (wasCurrentDaemon) {
                const activePeers = takeMachineRtcPeers(userId, connection.machineId);
                if (activePeers) {
                    for (const [peerId, clientSocket] of activePeers) {
                        if (clientSocket.connected) {
                            const closeSignal: TerminalRtcClientSignal = {
                                machineId: connection.machineId,
                                peerId,
                                signal: { type: 'close', reason: 'Daemon disconnected' },
                            };
                            clientSocket.emit(TERMINAL_RTC_SIGNAL_EVENT, closeSignal);
                        }
                    }
                }
            }
        }

        for (const [machineId, peerIds] of ownedRtcPeers) {
            for (const peerId of peerIds) {
                const removed = removeRtcPeer(userId, machineId, peerId, socket);
                if (removed) {
                    const daemonSocket = getDaemonSocket(userId, machineId);
                    if (daemonSocket && daemonSocket.connected) {
                        const closeSignal: TerminalRtcDaemonSignal = {
                            peerId,
                            signal: { type: 'close', reason: 'Client disconnected' },
                        };
                        daemonSocket.emit(TERMINAL_RTC_SIGNAL_EVENT, closeSignal);
                    }
                }
            }
        }
        ownedRtcPeers.clear();

        // Without this the registry would keep dead sockets for every terminal
        // the client ever opened, and frames would be emitted into the void.
        for (const [key, sockets] of subscribers) {
            if (sockets.has(socket)) {
                removeSubscriber(key, socket);
            }
        }
    });
}
