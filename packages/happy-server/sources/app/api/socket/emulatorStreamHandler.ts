import { Socket } from "socket.io";
import { log } from "@/utils/log";
import { activityCache } from "@/app/presence/sessionCache";
import type { ClientConnection } from "@/app/events/eventRouter";
import {
    EMULATOR_FRAME_EVENT,
    EMULATOR_INPUT_EVENT,
    EMULATOR_RTC_SIGNAL_EVENT,
    EMULATOR_STREAM_CODECS,
    EMULATOR_STREAM_DEMAND_EVENT,
    EMULATOR_SUBSCRIBE_EVENT,
    EMULATOR_UNSUBSCRIBE_EVENT,
    EmulatorRtcClientSignalSchema,
    EmulatorRtcDaemonSignalSchema,
    type EmulatorDaemonInput,
    type EmulatorEncryptedFrame,
    type EmulatorEncryptedInput,
    type EmulatorRelayedFrame,
    type EmulatorRtcClientSignal,
    type EmulatorRtcDaemonSignal,
    type EmulatorStreamCodec,
    type EmulatorStreamDemand,
    type EmulatorSubscribeRequest,
} from "happy-wire";

/**
 * Mobile emulator video streaming & fast input relay.
 *
 * Modeled directly after `terminalStreamHandler.ts`:
 * - Video frames and interactive touch/key inputs cannot ride the RPC path
 *   (`rpc-call` uses `emitWithAck` with a 30s timeout), which cannot sustain
 *   30-60 fps video frames or low-latency pointer drags.
 * - Both `payload` fields (`emulator-frame` and `emulator-input`) stay E2EE
 *   with the machine key; the server acts purely as a zero-knowledge relay and
 *   never parses or inspects encrypted payloads.
 * - Routing metadata (`deviceId`, `seq`, `codec`, optional `keyFrame`/`config`)
 *   stays in the clear so the server can validate structure and fan out frames
 *   with a server-trusted `machineId`.
 * - Both daemon sockets and device subscribers are scoped by `(userId, machineId)`
 *   so a machine-scoped socket belonging to one account can never hijack another
 *   account's daemon slot or inject frames into another account's subscribers.
 */

const VALID_CODECS = new Set<string>(EMULATOR_STREAM_CODECS);

/** Active machine-scoped daemon socket: userId -> machineId -> Socket. */
const machineDaemons = new Map<string, Map<string, Socket>>();

/** Active client subscribers: userId -> machineId -> deviceId -> Set<Socket>. */
const subscribers = new Map<string, Map<string, Map<string, Set<Socket>>>>();

/** Active WebRTC client peers: userId -> machineId -> peerId -> Socket. */
const rtcPeers = new Map<string, Map<string, Map<string, Socket>>>();

function isEmulatorStreamCodec(value: unknown): value is EmulatorStreamCodec {
    return typeof value === 'string' && VALID_CODECS.has(value);
}

function normalizeNonEmptyString(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function subscriptionKey(machineId: string, deviceId: string): string {
    return `${machineId}\u0000${deviceId}`;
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

function getMachineSubscribers(userId: string, machineId: string): Map<string, Set<Socket>> | undefined {
    return subscribers.get(userId)?.get(machineId);
}

function getDeviceSubscribers(userId: string, machineId: string, deviceId: string): Set<Socket> | undefined {
    return subscribers.get(userId)?.get(machineId)?.get(deviceId);
}

function addSubscriber(userId: string, machineId: string, deviceId: string, socket: Socket): number {
    let byMachine = subscribers.get(userId);
    if (!byMachine) {
        byMachine = new Map();
        subscribers.set(userId, byMachine);
    }

    let byDevice = byMachine.get(machineId);
    if (!byDevice) {
        byDevice = new Map();
        byMachine.set(machineId, byDevice);
    }

    let sockets = byDevice.get(deviceId);
    if (!sockets) {
        sockets = new Set();
        byDevice.set(deviceId, sockets);
    }

    sockets.add(socket);
    return sockets.size;
}

function removeSubscriber(
    userId: string,
    machineId: string,
    deviceId: string,
    socket: Socket,
): { removed: boolean; remainingCount: number } {
    const byMachine = subscribers.get(userId);
    const byDevice = byMachine?.get(machineId);
    const sockets = byDevice?.get(deviceId);
    if (!sockets || !sockets.has(socket)) {
        return { removed: false, remainingCount: sockets?.size ?? 0 };
    }

    sockets.delete(socket);
    const remainingCount = sockets.size;

    if (remainingCount === 0) {
        byDevice!.delete(deviceId);
        if (byDevice!.size === 0) {
            byMachine!.delete(machineId);
            if (byMachine!.size === 0) {
                subscribers.delete(userId);
            }
        }
    }

    return { removed: true, remainingCount };
}

function emitStreamDemand(
    userId: string,
    machineId: string,
    deviceId: string,
    subscriberCount: number,
    requestKeyFrame?: boolean,
): void {
    const daemonSocket = getDaemonSocket(userId, machineId);
    if (!daemonSocket || !daemonSocket.connected) {
        return;
    }

    const demand: EmulatorStreamDemand = {
        deviceId,
        subscriberCount,
        ...(requestKeyFrame !== undefined ? { requestKeyFrame } : {}),
    };
    daemonSocket.emit(EMULATOR_STREAM_DEMAND_EVENT, demand);
}

export function emulatorStreamHandler(userId: string, socket: Socket, connection: ClientConnection) {
    let isDisconnected = false;
    let subscriptionGeneration = 0;

    /** Tracks `(machineId -> Set<deviceId>)` subscribed by this socket for O(k) disconnect cleanup. */
    const ownedSubscriptions = new Map<string, Set<string>>();

    /**
     * Tracks in-flight subscribe attempts keyed by `subscriptionKey(machineId, deviceId)`.
     * An unsubscribe (or a newer subscribe) replaces/removes the generation so an
     * earlier `await isMachineValid()` result cannot add a subscription after it was cancelled.
     */
    const pendingSubscriptions = new Map<string, number>();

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

    function trackOwnedSubscription(machineId: string, deviceId: string): void {
        let devices = ownedSubscriptions.get(machineId);
        if (!devices) {
            devices = new Set();
            ownedSubscriptions.set(machineId, devices);
        }
        devices.add(deviceId);
    }

    function untrackOwnedSubscription(machineId: string, deviceId: string): void {
        const devices = ownedSubscriptions.get(machineId);
        if (!devices) {
            return;
        }
        devices.delete(deviceId);
        if (devices.size === 0) {
            ownedSubscriptions.delete(machineId);
        }
    }

    // Register machine-scoped daemon sockets so demand signals and fast input
    // can be delivered directly to the live daemon. If viewers are already
    // subscribed (e.g. after a daemon reconnect), notify immediately so the
    // daemon starts streaming and emits a fresh keyframe.
    if (connection.connectionType === 'machine-scoped') {
        registerDaemonSocket(userId, connection.machineId, socket);

        const existingByDevice = getMachineSubscribers(userId, connection.machineId);
        if (existingByDevice && socket.connected) {
            for (const [deviceId, sockets] of existingByDevice) {
                if (sockets.size > 0) {
                    const demand: EmulatorStreamDemand = {
                        deviceId,
                        subscriberCount: sockets.size,
                        requestKeyFrame: true,
                    };
                    socket.emit(EMULATOR_STREAM_DEMAND_EVENT, demand);
                }
            }
        }
    }

    // A client asks to receive an emulator device's video stream. Access is
    // strictly gated on machine ownership, matching terminalStreamHandler.
    socket.on(
        EMULATOR_SUBSCRIBE_EVENT,
        async (
            data: EmulatorSubscribeRequest,
            callback?: (response: { ok: boolean; error?: string }) => void,
        ) => {
            try {
                const machineId = normalizeNonEmptyString(data?.machineId);
                const deviceId = normalizeNonEmptyString(data?.deviceId);

                if (!machineId || !deviceId) {
                    callback?.({ ok: false, error: 'Invalid parameters' });
                    return;
                }

                const subKey = subscriptionKey(machineId, deviceId);
                const generation = ++subscriptionGeneration;
                pendingSubscriptions.set(subKey, generation);

                const allowed = await activityCache.isMachineValid(machineId, userId);
                if (!allowed) {
                    if (pendingSubscriptions.get(subKey) === generation) {
                        pendingSubscriptions.delete(subKey);
                    }
                    callback?.({ ok: false, error: 'Forbidden' });
                    return;
                }

                // Guard against the socket disconnecting while the async
                // ownership check was in flight.
                if (isDisconnected || !socket.connected) {
                    if (pendingSubscriptions.get(subKey) === generation) {
                        pendingSubscriptions.delete(subKey);
                    }
                    callback?.({ ok: false, error: 'Disconnected' });
                    return;
                }

                // An unsubscribe (or newer subscribe) arrived while auth was in flight.
                if (pendingSubscriptions.get(subKey) !== generation) {
                    callback?.({ ok: false, error: 'Cancelled' });
                    return;
                }
                pendingSubscriptions.delete(subKey);

                const subscriberCount = addSubscriber(userId, machineId, deviceId, socket);
                trackOwnedSubscription(machineId, deviceId);
                emitStreamDemand(userId, machineId, deviceId, subscriberCount, true);

                callback?.({ ok: true });
            } catch (error) {
                log({ module: 'websocket', level: 'error' }, `Error in ${EMULATOR_SUBSCRIBE_EVENT}: ${error}`);
                callback?.({ ok: false, error: 'Internal error' });
            }
        },
    );

    socket.on(EMULATOR_UNSUBSCRIBE_EVENT, (data: EmulatorSubscribeRequest) => {
        const machineId = normalizeNonEmptyString(data?.machineId);
        const deviceId = normalizeNonEmptyString(data?.deviceId);
        if (!machineId || !deviceId) {
            return;
        }

        pendingSubscriptions.delete(subscriptionKey(machineId, deviceId));
        const { removed, remainingCount } = removeSubscriber(userId, machineId, deviceId, socket);
        untrackOwnedSubscription(machineId, deviceId);
        if (removed) {
            emitStreamDemand(userId, machineId, deviceId, remainingCount);
        }
    });

    // A daemon publishes an encrypted frame for one of its emulator devices.
    // The machineId is always stamped from the authenticated machine-scoped
    // connection so neither a client nor another daemon can spoof it.
    socket.on(EMULATOR_FRAME_EVENT, (data: EmulatorEncryptedFrame) => {
        if (connection.connectionType !== 'machine-scoped') {
            return;
        }

        const deviceId = normalizeNonEmptyString(data?.deviceId);
        if (!deviceId) {
            return;
        }
        if (typeof data?.seq !== 'number' || !Number.isInteger(data.seq) || data.seq < 0) {
            return;
        }
        if (!isEmulatorStreamCodec(data?.codec)) {
            return;
        }
        if (typeof data?.payload !== 'string' || data.payload.length === 0) {
            return;
        }
        if (data.keyFrame !== undefined && typeof data.keyFrame !== 'boolean') {
            return;
        }
        if (data.config !== undefined && typeof data.config !== 'boolean') {
            return;
        }

        const sockets = getDeviceSubscribers(userId, connection.machineId, deviceId);
        if (!sockets || sockets.size === 0) {
            return;
        }

        const frame: EmulatorRelayedFrame = {
            machineId: connection.machineId,
            deviceId,
            seq: data.seq,
            codec: data.codec,
            ...(data.keyFrame !== undefined ? { keyFrame: data.keyFrame } : {}),
            ...(data.config !== undefined ? { config: data.config } : {}),
            payload: data.payload,
        };

        for (const subscriber of sockets) {
            if (subscriber.connected) {
                subscriber.emit(EMULATOR_FRAME_EVENT, frame);
            }
        }
    });

    // Fast one-way E2EE input relay from client -> server -> machine daemon.
    socket.on(EMULATOR_INPUT_EVENT, async (data: EmulatorEncryptedInput) => {
        try {
            const machineId = normalizeNonEmptyString(data?.machineId);
            const deviceId = normalizeNonEmptyString(data?.deviceId);
            const payload = data?.payload;

            if (!machineId || !deviceId || typeof payload !== 'string' || payload.length === 0) {
                return;
            }

            const allowed = await activityCache.isMachineValid(machineId, userId);
            if (!allowed) {
                return;
            }

            const daemonSocket = getDaemonSocket(userId, machineId);
            if (!daemonSocket || !daemonSocket.connected) {
                return;
            }

            const forwarded: EmulatorDaemonInput = {
                deviceId,
                payload,
            };
            daemonSocket.emit(EMULATOR_INPUT_EVENT, forwarded);
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in ${EMULATOR_INPUT_EVENT}: ${error}`);
        }
    });

    // Zero-knowledge WebRTC DataChannel signaling relay between client and machine daemon.
    // Client -> Daemon: offer | ice | close (machine-ownership gated, peerId conflict protected).
    // Daemon -> Client: answer | ice | close (server-trusted connection.machineId).
    socket.on(
        EMULATOR_RTC_SIGNAL_EVENT,
        async (
            data: unknown,
            callback?: (response: { ok: boolean; error?: string }) => void,
        ) => {
            const ack = typeof callback === 'function' ? callback : undefined;

            if (connection.connectionType === 'machine-scoped') {
                const parsed = EmulatorRtcDaemonSignalSchema.safeParse(data);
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
                    const relayed: EmulatorRtcClientSignal = {
                        machineId: connection.machineId,
                        peerId,
                        signal,
                    };
                    clientSocket.emit(EMULATOR_RTC_SIGNAL_EVENT, relayed);
                }
                return;
            }

            try {
                const parsed = EmulatorRtcClientSignalSchema.safeParse(data);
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
                        const offlineClose: EmulatorRtcClientSignal = {
                            machineId,
                            peerId,
                            signal: { type: 'close', reason: 'Machine offline' },
                        };
                        socket.emit(EMULATOR_RTC_SIGNAL_EVENT, offlineClose);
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

                const forwarded: EmulatorRtcDaemonSignal = {
                    peerId,
                    signal,
                };
                daemonSocket.emit(EMULATOR_RTC_SIGNAL_EVENT, forwarded);
                ack?.({ ok: true });
            } catch (error) {
                log({ module: 'websocket', level: 'error' }, `Error in ${EMULATOR_RTC_SIGNAL_EVENT}: ${error}`);
                ack?.({ ok: false, error: 'Internal error' });
            }
        },
    );

    socket.on('disconnect', () => {
        isDisconnected = true;
        pendingSubscriptions.clear();

        if (connection.connectionType === 'machine-scoped') {
            const wasCurrentDaemon = unregisterDaemonSocket(userId, connection.machineId, socket);
            if (wasCurrentDaemon) {
                const activePeers = takeMachineRtcPeers(userId, connection.machineId);
                if (activePeers) {
                    for (const [peerId, clientSocket] of activePeers) {
                        if (clientSocket.connected) {
                            const closeSignal: EmulatorRtcClientSignal = {
                                machineId: connection.machineId,
                                peerId,
                                signal: { type: 'close', reason: 'Daemon disconnected' },
                            };
                            clientSocket.emit(EMULATOR_RTC_SIGNAL_EVENT, closeSignal);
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
                        const closeSignal: EmulatorRtcDaemonSignal = {
                            peerId,
                            signal: { type: 'close', reason: 'Client disconnected' },
                        };
                        daemonSocket.emit(EMULATOR_RTC_SIGNAL_EVENT, closeSignal);
                    }
                }
            }
        }
        ownedRtcPeers.clear();

        for (const [machineId, deviceIds] of ownedSubscriptions) {
            for (const deviceId of deviceIds) {
                const { removed, remainingCount } = removeSubscriber(userId, machineId, deviceId, socket);
                if (removed) {
                    emitStreamDemand(userId, machineId, deviceId, remainingCount);
                }
            }
        }
        ownedSubscriptions.clear();
    });
}
