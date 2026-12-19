import { Socket } from "socket.io";
import { log } from "@/utils/log";
import { activityCache } from "@/app/presence/sessionCache";
import type { ClientConnection } from "@/app/events/eventRouter";
import {
    COMPUTER_FRAME_EVENT,
    COMPUTER_INPUT_EVENT,
    COMPUTER_QUALITY_ORDER,
    COMPUTER_RTC_SIGNAL_EVENT,
    COMPUTER_STREAM_DEMAND_EVENT,
    COMPUTER_SUBSCRIBE_EVENT,
    COMPUTER_UNSUBSCRIBE_EVENT,
    ComputerEncryptedFrameSchema,
    ComputerEncryptedInputSchema,
    ComputerRtcClientSignalSchema,
    ComputerRtcDaemonSignalSchema,
    ComputerSubscribeRequestSchema,
    ComputerUnsubscribeRequestSchema,
    DEFAULT_COMPUTER_QUALITY,
    encodeComputerStreamTargetKey,
    parseComputerStreamTargetKey,
    type ComputerDaemonInput,
    type ComputerRelayedFrame,
    type ComputerRtcClientSignal,
    type ComputerRtcDaemonSignal,
    type ComputerStreamDemand,
    type ComputerStreamQualityPreset,
    type ComputerStreamTarget,
    type ComputerSubscribeRequest,
    type ComputerUnsubscribeRequest,
} from "happy-wire";

/**
 * Desktop computer realtime streaming relay.
 *
 * Modeled directly after `emulatorStreamHandler.ts`:
 * - Frames and input events travel as one-way Socket.IO events because the
 *   RPC path (`emitWithAck` with a 30s timeout) cannot sustain realtime video
 *   frames or low-latency pointer input.
 * - Both encrypted payloads (`computer-frame` and `computer-input`) stay
 *   E2EE with the machine key; the server is a zero-knowledge relay and never
 *   parses or inspects ciphertext.
 * - Routing metadata (`targetKey`, `seq`, `codec`, quality demand) stays in
 *   the clear so the server can validate structure, aggregate viewer demand,
 *   and fan out frames with a server-trusted `machineId`.
 * - Every subscription and daemon slot is scoped by `userId` so sockets from
 *   one account can never observe or inject into another account's stream.
 */

const QUALITY_RANK: Readonly<Record<ComputerStreamQualityPreset, number>> = (() => {
    const ranks = {} as Record<ComputerStreamQualityPreset, number>;
    COMPUTER_QUALITY_ORDER.forEach((preset, index) => {
        ranks[preset] = index;
    });
    return ranks;
})();

/** Maximum number of distinct `(machineId, targetKey)` subscriptions a single socket may hold. */
const MAX_COMPUTER_SUBSCRIPTIONS_PER_SOCKET = 8;

/** Active machine-scoped daemon socket: userId -> machineId -> Socket. */
const machineDaemons = new Map<string, Map<string, Socket>>();

interface TargetSubscribers {
    target: ComputerStreamTarget;
    viewers: Map<Socket, ComputerStreamQualityPreset>;
}

/** Active client subscribers: userId -> machineId -> targetKey -> TargetSubscribers. */
const subscribers = new Map<string, Map<string, Map<string, TargetSubscribers>>>();

/** Active WebRTC client peers: userId -> machineId -> peerId -> Socket. */
const rtcPeers = new Map<string, Map<string, Map<string, Socket>>>();

function aggregateQuality(viewers: Map<Socket, ComputerStreamQualityPreset>): ComputerStreamQualityPreset {
    let best: ComputerStreamQualityPreset = DEFAULT_COMPUTER_QUALITY;
    for (const quality of viewers.values()) {
        if (QUALITY_RANK[quality] > QUALITY_RANK[best]) {
            best = quality;
        }
    }
    return best;
}

function subscriptionKey(machineId: string, targetKey: string): string {
    return `${machineId}\u0000${targetKey}`;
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

function getMachineSubscribers(
    userId: string,
    machineId: string,
): Map<string, TargetSubscribers> | undefined {
    return subscribers.get(userId)?.get(machineId);
}

function getTargetSubscribers(
    userId: string,
    machineId: string,
    targetKey: string,
): TargetSubscribers | undefined {
    return subscribers.get(userId)?.get(machineId)?.get(targetKey);
}

function addSubscriber(
    userId: string,
    machineId: string,
    targetKey: string,
    target: ComputerStreamTarget,
    socket: Socket,
    quality: ComputerStreamQualityPreset,
): { viewerCount: number; quality: ComputerStreamQualityPreset; target: ComputerStreamTarget } {
    let byMachine = subscribers.get(userId);
    if (!byMachine) {
        byMachine = new Map();
        subscribers.set(userId, byMachine);
    }

    let byTarget = byMachine.get(machineId);
    if (!byTarget) {
        byTarget = new Map();
        byMachine.set(machineId, byTarget);
    }

    let group = byTarget.get(targetKey);
    if (!group) {
        group = { target, viewers: new Map() };
        byTarget.set(targetKey, group);
    }

    group.viewers.set(socket, quality);
    return {
        viewerCount: group.viewers.size,
        quality: aggregateQuality(group.viewers),
        target: group.target,
    };
}

function removeSubscriber(
    userId: string,
    machineId: string,
    targetKey: string,
    socket: Socket,
): {
    removed: boolean;
    viewerCount: number;
    quality: ComputerStreamQualityPreset;
    target: ComputerStreamTarget | null;
} {
    const byMachine = subscribers.get(userId);
    const byTarget = byMachine?.get(machineId);
    const group = byTarget?.get(targetKey);
    if (!group || !group.viewers.has(socket)) {
        return {
            removed: false,
            viewerCount: group?.viewers.size ?? 0,
            quality: group ? aggregateQuality(group.viewers) : DEFAULT_COMPUTER_QUALITY,
            target: group?.target ?? null,
        };
    }

    group.viewers.delete(socket);
    const viewerCount = group.viewers.size;
    const quality = aggregateQuality(group.viewers);
    const target = group.target;

    if (viewerCount === 0) {
        byTarget!.delete(targetKey);
        if (byTarget!.size === 0) {
            byMachine!.delete(machineId);
            if (byMachine!.size === 0) {
                subscribers.delete(userId);
            }
        }
    }

    return { removed: true, viewerCount, quality, target };
}

function emitStreamDemand(
    userId: string,
    machineId: string,
    demand: Omit<ComputerStreamDemand, 'targetKey'> & { targetKey: string },
): void {
    const daemonSocket = getDaemonSocket(userId, machineId);
    if (!daemonSocket || !daemonSocket.connected) {
        return;
    }

    const payload: ComputerStreamDemand = { ...demand };
    daemonSocket.emit(COMPUTER_STREAM_DEMAND_EVENT, payload);
}

export function computerStreamHandler(userId: string, socket: Socket, connection: ClientConnection) {
    let isDisconnected = false;
    let subscriptionGeneration = 0;

    /** Tracks `(machineId -> Set<targetKey>)` subscribed by this socket for O(k) disconnect cleanup. */
    const ownedSubscriptions = new Map<string, Set<string>>();

    /**
     * Tracks in-flight subscribe attempts keyed by `subscriptionKey(machineId, targetKey)`.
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

    function trackOwnedSubscription(machineId: string, targetKey: string): void {
        let targets = ownedSubscriptions.get(machineId);
        if (!targets) {
            targets = new Set();
            ownedSubscriptions.set(machineId, targets);
        }
        targets.add(targetKey);
    }

    function untrackOwnedSubscription(machineId: string, targetKey: string): void {
        const targets = ownedSubscriptions.get(machineId);
        if (!targets) {
            return;
        }
        targets.delete(targetKey);
        if (targets.size === 0) {
            ownedSubscriptions.delete(machineId);
        }
    }

    function hasOwnedSubscription(machineId: string, targetKey: string): boolean {
        return ownedSubscriptions.get(machineId)?.has(targetKey) ?? false;
    }

    function getOwnedSubscriptionCount(): number {
        let count = 0;
        for (const targetKeys of ownedSubscriptions.values()) {
            count += targetKeys.size;
        }
        return count;
    }

    // Register machine-scoped daemon sockets so demand signals and fast input
    // can be delivered directly to the live daemon. If viewers are already
    // subscribed (e.g. after a daemon reconnect), notify immediately so the
    // daemon starts streaming and emits fresh keyframes.
    if (connection.connectionType === 'machine-scoped') {
        registerDaemonSocket(userId, connection.machineId, socket);

        const existingByTarget = getMachineSubscribers(userId, connection.machineId);
        if (existingByTarget && socket.connected) {
            for (const [targetKey, group] of existingByTarget) {
                if (group.viewers.size > 0) {
                    const demand: ComputerStreamDemand = {
                        target: group.target,
                        quality: aggregateQuality(group.viewers),
                        viewerCount: group.viewers.size,
                        targetKey,
                        requestKeyFrame: true,
                    };
                    socket.emit(COMPUTER_STREAM_DEMAND_EVENT, demand);
                }
            }
        }
    }

    // A client asks to receive a desktop target's video stream. Access is
    // strictly gated on machine ownership, matching emulatorStreamHandler.
    socket.on(
        COMPUTER_SUBSCRIBE_EVENT,
        async (
            data: ComputerSubscribeRequest,
            callback?: (response: { ok: boolean; error?: string }) => void,
        ) => {
            try {
                const parsed = ComputerSubscribeRequestSchema.safeParse(data);
                if (!parsed.success) {
                    callback?.({ ok: false, error: 'Invalid parameters' });
                    return;
                }

                const { machineId, targetKey, quality = DEFAULT_COMPUTER_QUALITY } = parsed.data;
                const target = parseComputerStreamTargetKey(targetKey);
                if (!target) {
                    callback?.({ ok: false, error: 'Invalid parameters' });
                    return;
                }
                if (
                    parsed.data.target !== undefined &&
                    encodeComputerStreamTargetKey(parsed.data.target) !== targetKey
                ) {
                    callback?.({ ok: false, error: 'Invalid parameters' });
                    return;
                }

                if (
                    !hasOwnedSubscription(machineId, targetKey) &&
                    getOwnedSubscriptionCount() >= MAX_COMPUTER_SUBSCRIPTIONS_PER_SOCKET
                ) {
                    callback?.({ ok: false, error: 'Too many subscriptions' });
                    return;
                }

                const subKey = subscriptionKey(machineId, targetKey);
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

                if (
                    !hasOwnedSubscription(machineId, targetKey) &&
                    getOwnedSubscriptionCount() >= MAX_COMPUTER_SUBSCRIPTIONS_PER_SOCKET
                ) {
                    callback?.({ ok: false, error: 'Too many subscriptions' });
                    return;
                }

                const { viewerCount, quality: aggregate, target: groupTarget } = addSubscriber(
                    userId,
                    machineId,
                    targetKey,
                    target,
                    socket,
                    quality,
                );
                trackOwnedSubscription(machineId, targetKey);
                emitStreamDemand(userId, machineId, {
                    target: groupTarget,
                    quality: aggregate,
                    viewerCount,
                    targetKey,
                    requestKeyFrame: true,
                });

                callback?.({ ok: true });
            } catch (error) {
                log({ module: 'websocket', level: 'error' }, `Error in ${COMPUTER_SUBSCRIBE_EVENT}: ${error}`);
                callback?.({ ok: false, error: 'Internal error' });
            }
        },
    );

    socket.on(COMPUTER_UNSUBSCRIBE_EVENT, (data: ComputerUnsubscribeRequest) => {
        const parsed = ComputerUnsubscribeRequestSchema.safeParse(data);
        if (!parsed.success) {
            return;
        }

        const { machineId, targetKey } = parsed.data;
        pendingSubscriptions.delete(subscriptionKey(machineId, targetKey));
        const { removed, viewerCount, quality, target } = removeSubscriber(
            userId,
            machineId,
            targetKey,
            socket,
        );
        untrackOwnedSubscription(machineId, targetKey);
        if (removed && target) {
            emitStreamDemand(userId, machineId, {
                target,
                quality,
                viewerCount,
                targetKey,
            });
        }
    });

    // A daemon publishes an encrypted frame for one of its desktop targets.
    // The machineId is always stamped from the authenticated machine-scoped
    // connection so neither a client nor another daemon can spoof it.
    socket.on(COMPUTER_FRAME_EVENT, (data: unknown) => {
        if (connection.connectionType !== 'machine-scoped') {
            return;
        }

        const parsed = ComputerEncryptedFrameSchema.safeParse(data);
        if (!parsed.success) {
            return;
        }

        const { targetKey, seq, codec, keyFrame, config, payload } = parsed.data;
        const group = getTargetSubscribers(userId, connection.machineId, targetKey);
        if (!group || group.viewers.size === 0) {
            return;
        }

        const frame: ComputerRelayedFrame = {
            machineId: connection.machineId,
            targetKey,
            seq,
            codec,
            ...(keyFrame !== undefined ? { keyFrame } : {}),
            ...(config !== undefined ? { config } : {}),
            payload,
        };

        for (const subscriber of group.viewers.keys()) {
            if (subscriber.connected) {
                subscriber.emit(COMPUTER_FRAME_EVENT, frame);
            }
        }
    });

    // Fast one-way E2EE input relay from client -> server -> machine daemon.
    socket.on(COMPUTER_INPUT_EVENT, async (data: unknown) => {
        try {
            const parsed = ComputerEncryptedInputSchema.safeParse(data);
            if (!parsed.success) {
                return;
            }

            const { machineId, targetKey, payload } = parsed.data;
            const allowed = await activityCache.isMachineValid(machineId, userId);
            if (!allowed) {
                return;
            }

            const daemonSocket = getDaemonSocket(userId, machineId);
            if (!daemonSocket || !daemonSocket.connected) {
                return;
            }

            const forwarded: ComputerDaemonInput = {
                targetKey,
                payload,
            };
            daemonSocket.emit(COMPUTER_INPUT_EVENT, forwarded);
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in ${COMPUTER_INPUT_EVENT}: ${error}`);
        }
    });

    // Zero-knowledge WebRTC DataChannel signaling relay between client and machine daemon.
    // Client -> Daemon: offer | ice | close (machine-ownership gated, peerId conflict protected).
    // Daemon -> Client: answer | ice | close (server-trusted connection.machineId).
    socket.on(
        COMPUTER_RTC_SIGNAL_EVENT,
        async (
            data: unknown,
            callback?: (response: { ok: boolean; error?: string }) => void,
        ) => {
            const ack = typeof callback === 'function' ? callback : undefined;

            if (connection.connectionType === 'machine-scoped') {
                const parsed = ComputerRtcDaemonSignalSchema.safeParse(data);
                if (!parsed.success) {
                    return;
                }

                const { peerId, targetKey, signal } = parsed.data;
                if (signal.type !== 'answer' && signal.type !== 'ice' && signal.type !== 'close') {
                    return;
                }

                const clientSocket = getRtcPeerSocket(userId, connection.machineId, peerId);
                if (signal.type === 'close') {
                    removeRtcPeer(userId, connection.machineId, peerId);
                }

                if (clientSocket && clientSocket.connected) {
                    const relayed: ComputerRtcClientSignal = {
                        machineId: connection.machineId,
                        peerId,
                        ...(targetKey !== undefined ? { targetKey } : {}),
                        signal,
                    };
                    clientSocket.emit(COMPUTER_RTC_SIGNAL_EVENT, relayed);
                }
                return;
            }

            try {
                const parsed = ComputerRtcClientSignalSchema.safeParse(data);
                if (!parsed.success) {
                    ack?.({ ok: false, error: 'Invalid parameters' });
                    return;
                }

                const { machineId, peerId, targetKey, signal } = parsed.data;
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
                        const offlineClose: ComputerRtcClientSignal = {
                            machineId,
                            peerId,
                            signal: { type: 'close', reason: 'Machine offline' },
                        };
                        socket.emit(COMPUTER_RTC_SIGNAL_EVENT, offlineClose);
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

                const forwarded: ComputerRtcDaemonSignal = {
                    peerId,
                    ...(targetKey !== undefined ? { targetKey } : {}),
                    signal,
                };
                daemonSocket.emit(COMPUTER_RTC_SIGNAL_EVENT, forwarded);
                ack?.({ ok: true });
            } catch (error) {
                log({ module: 'websocket', level: 'error' }, `Error in ${COMPUTER_RTC_SIGNAL_EVENT}: ${error}`);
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
                            const closeSignal: ComputerRtcClientSignal = {
                                machineId: connection.machineId,
                                peerId,
                                signal: { type: 'close', reason: 'Daemon disconnected' },
                            };
                            clientSocket.emit(COMPUTER_RTC_SIGNAL_EVENT, closeSignal);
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
                        const closeSignal: ComputerRtcDaemonSignal = {
                            peerId,
                            signal: { type: 'close', reason: 'Client disconnected' },
                        };
                        daemonSocket.emit(COMPUTER_RTC_SIGNAL_EVENT, closeSignal);
                    }
                }
            }
        }
        ownedRtcPeers.clear();

        for (const [machineId, targetKeys] of ownedSubscriptions) {
            for (const targetKey of targetKeys) {
                const { removed, viewerCount, quality, target } = removeSubscriber(
                    userId,
                    machineId,
                    targetKey,
                    socket,
                );
                if (removed && target) {
                    emitStreamDemand(userId, machineId, {
                        target,
                        quality,
                        viewerCount,
                        targetKey,
                    });
                }
            }
        }
        ownedSubscriptions.clear();
    });
}
