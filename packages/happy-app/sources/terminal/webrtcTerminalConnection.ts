import {
    TERMINAL_RTC_DATACHANNEL_LABEL,
    TERMINAL_RTC_SIGNAL_EVENT,
    type TerminalRtcClientSignal,
    type TerminalRtcSignalPayload,
} from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import {
    DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS,
    LocalTerminalConnection,
    type DirectTerminalChannel,
} from './localTerminalConnection';

export const TERMINAL_WEBRTC_CONNECT_TIMEOUT_MS = 4_000;
export const TERMINAL_WEBRTC_COOLDOWN_MS = 10_000;

const MAX_PENDING_ICE = 128;

export const TERMINAL_WEBRTC_ICE_SERVERS: ReadonlyArray<{ urls: string }> = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
];

export interface RtcDataChannelLike {
    readonly label?: string;
    readonly readyState: string;
    onopen: ((event?: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event?: unknown) => void) | null;
    onclose: ((event?: unknown) => void) | null;
    send(data: string): void;
    close(): void;
}

export interface RtcSessionDescriptionLike {
    type: string;
    sdp?: string;
}

export interface RtcIceCandidateLike {
    candidate?: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
}

export interface RtcPeerConnectionLike {
    readonly connectionState?: string;
    readonly iceConnectionState?: string;
    onicecandidate: ((event: { candidate: RtcIceCandidateLike | null }) => void) | null;
    onconnectionstatechange: ((event?: unknown) => void) | null;
    createDataChannel(label: string, init?: { ordered?: boolean }): RtcDataChannelLike;
    createOffer(): Promise<RtcSessionDescriptionLike>;
    setLocalDescription(description: RtcSessionDescriptionLike): Promise<void>;
    setRemoteDescription(description: RtcSessionDescriptionLike): Promise<void>;
    addIceCandidate(candidate: RtcIceCandidateLike): Promise<void>;
    close(): void;
}

export type RtcPeerConnectionConstructor = new (configuration?: {
    iceServers?: Array<{ urls: string | string[] }>;
}) => RtcPeerConnectionLike;

export interface TerminalRtcSignalTransport {
    send(event: string, data: unknown): void;
    onMessage(event: string, handler: (data: unknown) => void): () => void;
    onReconnected?: (listener: () => void) => () => void;
}

export interface ConnectWebRtcTerminalOptions {
    timeoutMs?: number;
    cooldownMs?: number;
    heartbeatIntervalMs?: number;
    iceServers?: Array<{ urls: string | string[] }>;
    RTCPeerConnectionImpl?: RtcPeerConnectionConstructor;
    signalTransport?: TerminalRtcSignalTransport;
    peerId?: string;
}

// ─── Signal Fan-Out Dispatcher ────────────────────────────────

type SignalListener = (envelope: TerminalRtcClientSignal) => void;

interface SignalTransportRegistry {
    listeners: Map<string, SignalListener>;
    detach: (() => void) | null;
}

const signalRegistries = new Map<TerminalRtcSignalTransport, SignalTransportRegistry>();

function signalListenerKey(machineId: string, peerId: string): string {
    return `${machineId}:${peerId}`;
}

/**
 * Fans out `TERMINAL_RTC_SIGNAL_EVENT` messages per `(machineId, peerId)` because
 * `apiSocket.onMessage` stores a single handler per Socket.IO event name.
 */
function subscribeTerminalRtcSignal(
    transport: TerminalRtcSignalTransport,
    machineId: string,
    peerId: string,
    listener: SignalListener,
): () => void {
    let registry = signalRegistries.get(transport);
    if (!registry) {
        registry = { listeners: new Map(), detach: null };
        signalRegistries.set(transport, registry);
    }

    const key = signalListenerKey(machineId, peerId);
    registry.listeners.set(key, listener);

    if (!registry.detach) {
        const currentRegistry = registry;
        currentRegistry.detach = transport.onMessage(TERMINAL_RTC_SIGNAL_EVENT, (raw) => {
            if (!raw || typeof raw !== 'object') {
                return;
            }
            const envelope = raw as Partial<TerminalRtcClientSignal>;
            if (
                typeof envelope.machineId !== 'string' ||
                typeof envelope.peerId !== 'string' ||
                !envelope.signal ||
                typeof envelope.signal !== 'object'
            ) {
                return;
            }
            const target = currentRegistry.listeners.get(
                signalListenerKey(envelope.machineId, envelope.peerId),
            );
            if (!target) {
                return;
            }
            try {
                target(envelope as TerminalRtcClientSignal);
            } catch {
                // Keep dispatcher resilient against listener exceptions.
            }
        });
    }

    let detached = false;
    return () => {
        if (detached) {
            return;
        }
        detached = true;
        const currentRegistry = signalRegistries.get(transport);
        if (!currentRegistry) {
            return;
        }
        if (currentRegistry.listeners.get(key) === listener) {
            currentRegistry.listeners.delete(key);
        }
        if (currentRegistry.listeners.size === 0) {
            if (currentRegistry.detach) {
                try {
                    currentRegistry.detach();
                } catch {
                    // Ignore detach errors during teardown.
                }
                currentRegistry.detach = null;
            }
            signalRegistries.delete(transport);
        }
    };
}

let peerIdSequence = 0;

function generatePeerId(): string {
    peerIdSequence += 1;
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return `term-rtc-${globalThis.crypto.randomUUID()}`;
    }
    const randomPart = Math.random().toString(36).slice(2, 10);
    return `term-rtc-${Date.now().toString(36)}-${peerIdSequence}-${randomPart}`;
}

function resolveRtcPeerConnectionCtor(
    override?: RtcPeerConnectionConstructor,
): RtcPeerConnectionConstructor | null {
    if (override) {
        return override;
    }
    if (typeof RTCPeerConnection !== 'undefined') {
        return RTCPeerConnection as unknown as RtcPeerConnectionConstructor;
    }
    return null;
}

function mapDataChannelReadyState(state: string): number {
    switch (state) {
        case 'connecting':
            return 0;
        case 'open':
            return 1;
        case 'closing':
            return 2;
        case 'closed':
        default:
            return 3;
    }
}

// ─── Per-Machine WebRTC Connection Registry ───────────────────

const activeWebRtcByMachine = new Map<string, LocalTerminalConnection>();
const pendingWebRtcByMachine = new Map<string, Promise<LocalTerminalConnection | null>>();
const pendingAbortByMachine = new Map<string, (applyCooldown: boolean) => void>();
const webrtcCooldownUntilByMachine = new Map<string, number>();

const reconnectSubscribedTransports = new Map<object, () => void>();

function ensureReconnectCooldownReset(signalTransport: TerminalRtcSignalTransport): void {
    const attach = (target: object, register: ((listener: () => void) => () => void) | undefined) => {
        if (typeof register !== 'function' || reconnectSubscribedTransports.has(target)) {
            return;
        }
        try {
            const detach = register(() => {
                webrtcCooldownUntilByMachine.clear();
            });
            reconnectSubscribedTransports.set(target, detach);
        } catch {
            // Ignore registration errors in minimal test mocks.
        }
    };

    attach(signalTransport, signalTransport.onReconnected?.bind(signalTransport));
    if (signalTransport !== apiSocket) {
        attach(apiSocket, typeof apiSocket.onReconnected === 'function' ? apiSocket.onReconnected : undefined);
    }
}

export function getActiveWebRtcTerminalConnection(
    machineId: string,
): LocalTerminalConnection | null {
    const connection = activeWebRtcByMachine.get(machineId);
    if (!connection) {
        return null;
    }
    if (connection.isClosed) {
        activeWebRtcByMachine.delete(machineId);
        return null;
    }
    return connection;
}

export function closeWebRtcTerminalConnection(machineId: string): void {
    const abortPending = pendingAbortByMachine.get(machineId);
    if (abortPending) {
        abortPending(false);
    }
    const existing = activeWebRtcByMachine.get(machineId);
    if (existing) {
        existing.close();
    }
}

/**
 * Connects (or reuses an existing open) WebRTC DataChannel P2P connection to
 * `machineId` over `TERMINAL_RTC_SIGNAL_EVENT`. Concurrent calls for the same
 * machine reuse the same in-flight promise. Returns `null` when WebRTC is
 * unavailable or handshake fails, applying a 10s cooldown before retrying.
 */
export function getWebRtcTerminalConnection(
    machineId: string,
    options?: ConnectWebRtcTerminalOptions,
): Promise<LocalTerminalConnection | null> {
    const existing = getActiveWebRtcTerminalConnection(machineId);
    if (existing) {
        return Promise.resolve(existing);
    }

    const inFlight = pendingWebRtcByMachine.get(machineId);
    if (inFlight) {
        return inFlight;
    }

    const PeerConnectionCtor = resolveRtcPeerConnectionCtor(options?.RTCPeerConnectionImpl);
    if (!PeerConnectionCtor) {
        return Promise.resolve(null);
    }

    const signalTransport: TerminalRtcSignalTransport = options?.signalTransport ?? apiSocket;
    ensureReconnectCooldownReset(signalTransport);

    const cooldownUntil = webrtcCooldownUntilByMachine.get(machineId);
    if (cooldownUntil !== undefined && Date.now() < cooldownUntil) {
        return Promise.resolve(null);
    }

    const timeoutMs = options?.timeoutMs ?? TERMINAL_WEBRTC_CONNECT_TIMEOUT_MS;
    const cooldownMs = options?.cooldownMs ?? TERMINAL_WEBRTC_COOLDOWN_MS;
    const heartbeatIntervalMs =
        options?.heartbeatIntervalMs ?? DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS;
    const iceServers =
        options?.iceServers ?? TERMINAL_WEBRTC_ICE_SERVERS.map((server) => ({ urls: server.urls }));
    const peerId = options?.peerId ?? generatePeerId();

    const sendSignal = (signal: TerminalRtcSignalPayload): void => {
        try {
            const payload: TerminalRtcClientSignal = {
                machineId,
                peerId,
                signal,
            };
            signalTransport.send(TERMINAL_RTC_SIGNAL_EVENT, payload);
        } catch {
            // Ignore signaling send errors if socket is offline/closed.
        }
    };

    let pc: RtcPeerConnectionLike;
    let dc: RtcDataChannelLike;
    try {
        pc = new PeerConnectionCtor({ iceServers });
        dc = pc.createDataChannel(TERMINAL_RTC_DATACHANNEL_LABEL, { ordered: true });
    } catch {
        if (cooldownMs > 0) {
            webrtcCooldownUntilByMachine.set(machineId, Date.now() + cooldownMs);
        }
        return Promise.resolve(null);
    }

    let abortHandshake: ((applyCooldown: boolean) => void) | null = null;

    const promise = new Promise<LocalTerminalConnection | null>((resolve) => {
        let settled = false;
        let offerSent = false;
        let remoteDescriptionSet = false;
        let activeConnection: LocalTerminalConnection | null = null;
        let handleRemoteClose: (() => void) | null = null;
        const pendingRemoteIce: RtcIceCandidateLike[] = [];
        const pendingLocalIce: TerminalRtcSignalPayload[] = [];

        const detachSignaling = subscribeTerminalRtcSignal(
            signalTransport,
            machineId,
            peerId,
            (envelope) => {
                const { signal } = envelope;

                if (signal.type === 'close') {
                    if (handleRemoteClose) {
                        handleRemoteClose();
                    } else {
                        finishFailure(false, true);
                    }
                    return;
                }

                if (settled && !activeConnection) {
                    return;
                }

                if (signal.type === 'answer') {
                    if (remoteDescriptionSet) {
                        return;
                    }
                    void pc
                        .setRemoteDescription({ type: 'answer', sdp: signal.sdp })
                        .then(async () => {
                            if (settled && !activeConnection) {
                                return;
                            }
                            remoteDescriptionSet = true;
                            const queued = pendingRemoteIce.splice(0, pendingRemoteIce.length);
                            for (const candidate of queued) {
                                if (settled && !activeConnection) {
                                    return;
                                }
                                try {
                                    await pc.addIceCandidate(candidate);
                                } catch {
                                    // Ignore individual invalid/late ICE candidates.
                                }
                            }
                        })
                        .catch(() => {
                            if (!settled) {
                                finishFailure(true, true, 'set_remote_description_failed');
                            }
                        });
                    return;
                }

                if (signal.type === 'ice') {
                    const candidate: RtcIceCandidateLike = {
                        candidate: signal.candidate,
                        sdpMid: signal.sdpMid ?? null,
                        sdpMLineIndex: signal.sdpMLineIndex ?? null,
                    };
                    if (!remoteDescriptionSet) {
                        if (pendingRemoteIce.length < MAX_PENDING_ICE) {
                            pendingRemoteIce.push(candidate);
                        }
                        return;
                    }
                    void pc.addIceCandidate(candidate).catch(() => {
                        // Ignore individual ICE candidate errors.
                    });
                }
            },
        );

        const cleanupPendingPeer = (notifyRemote: boolean, reason?: string) => {
            dc.onopen = null;
            dc.onmessage = null;
            dc.onerror = null;
            dc.onclose = null;
            pc.onicecandidate = null;
            pc.onconnectionstatechange = null;
            detachSignaling();
            if (notifyRemote) {
                sendSignal(reason ? { type: 'close', reason } : { type: 'close' });
            }
            try {
                if (dc.readyState !== 'closing' && dc.readyState !== 'closed') {
                    dc.close();
                }
            } catch {
                // Ignore DataChannel close errors.
            }
            try {
                pc.close();
            } catch {
                // Ignore RTCPeerConnection close errors.
            }
        };

        const finishFailure = (notifyRemote: boolean, applyCooldown: boolean, reason?: string) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            cleanupPendingPeer(notifyRemote, reason);
            if (applyCooldown && cooldownMs > 0) {
                webrtcCooldownUntilByMachine.set(machineId, Date.now() + cooldownMs);
            }
            resolve(null);
        };

        abortHandshake = (applyCooldown: boolean) => {
            finishFailure(true, applyCooldown, 'aborted');
        };

        const timer = setTimeout(() => {
            finishFailure(true, true, 'timeout');
        }, timeoutMs);

        pc.onicecandidate = (event) => {
            const cand = event?.candidate;
            if (!cand || typeof cand.candidate !== 'string' || cand.candidate.length === 0) {
                return;
            }
            if (settled && (!activeConnection || activeConnection.isClosed)) {
                return;
            }
            const iceSignal: TerminalRtcSignalPayload = {
                type: 'ice',
                candidate: cand.candidate,
                sdpMid: cand.sdpMid ?? null,
                sdpMLineIndex: cand.sdpMLineIndex ?? null,
            };
            if (!offerSent) {
                if (pendingLocalIce.length < MAX_PENDING_ICE) {
                    pendingLocalIce.push(iceSignal);
                }
                return;
            }
            sendSignal(iceSignal);
        };

        pc.onconnectionstatechange = () => {
            if (settled) {
                return;
            }
            const state = pc.connectionState;
            if (state === 'failed' || state === 'closed') {
                finishFailure(true, true, `connection_${state}`);
            }
        };

        dc.onerror = () => {
            if (!settled) {
                finishFailure(true, true, 'datachannel_error');
            }
        };

        dc.onclose = () => {
            if (!settled) {
                finishFailure(true, true, 'datachannel_closed');
            }
        };

        dc.onopen = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);

            let adapterClosed = false;
            let connection: LocalTerminalConnection | null = null;

            const teardownAdapter = (notifyRemote: boolean, reason?: string) => {
                if (adapterClosed) {
                    return;
                }
                adapterClosed = true;
                dc.onopen = null;
                dc.onmessage = null;
                dc.onerror = null;
                dc.onclose = null;
                pc.onicecandidate = null;
                pc.onconnectionstatechange = null;
                detachSignaling();
                if (notifyRemote) {
                    sendSignal(reason ? { type: 'close', reason } : { type: 'close' });
                }
                try {
                    if (dc.readyState !== 'closing' && dc.readyState !== 'closed') {
                        dc.close();
                    }
                } catch {
                    // Ignore DataChannel close errors.
                }
                try {
                    pc.close();
                } catch {
                    // Ignore RTCPeerConnection close errors.
                }
                if (connection && activeWebRtcByMachine.get(machineId) === connection) {
                    activeWebRtcByMachine.delete(machineId);
                }
                adapter.onclose?.();
            };

            const adapter: DirectTerminalChannel = {
                get readyState(): number {
                    if (adapterClosed) {
                        return 3;
                    }
                    return mapDataChannelReadyState(dc.readyState);
                },
                send(data: string): void {
                    dc.send(data);
                },
                close(): void {
                    teardownAdapter(true);
                },
                onmessage: null,
                onclose: null,
                onerror: null,
            };

            dc.onopen = null;
            dc.onmessage = (event) => {
                adapter.onmessage?.(event);
            };
            dc.onerror = (event) => {
                if (dc.readyState !== 'open') {
                    teardownAdapter(true, 'datachannel_error');
                    return;
                }
                adapter.onerror?.(event);
            };
            dc.onclose = () => {
                teardownAdapter(true, 'datachannel_closed');
            };
            pc.onconnectionstatechange = () => {
                const state = pc.connectionState;
                if (state === 'failed' || state === 'closed' || state === 'disconnected') {
                    teardownAdapter(true, `connection_${state}`);
                }
            };

            handleRemoteClose = () => {
                teardownAdapter(false);
            };

            connection = new LocalTerminalConnection(machineId, adapter, {
                routeKind: 'p2p',
                heartbeatIntervalMs,
            });
            activeConnection = connection;
            activeWebRtcByMachine.set(machineId, connection);
            webrtcCooldownUntilByMachine.delete(machineId);
            resolve(connection);
        };

        void (async () => {
            try {
                const offer = await pc.createOffer();
                if (settled) {
                    return;
                }
                if (!offer || typeof offer.sdp !== 'string' || offer.sdp.length === 0) {
                    finishFailure(true, true, 'invalid_offer');
                    return;
                }
                await pc.setLocalDescription(offer);
                if (settled) {
                    return;
                }
                sendSignal({
                    type: 'offer',
                    sdp: offer.sdp,
                });
                offerSent = true;
                for (const iceSignal of pendingLocalIce.splice(0, pendingLocalIce.length)) {
                    if (settled) {
                        break;
                    }
                    sendSignal(iceSignal);
                }
            } catch {
                finishFailure(true, true, 'offer_failed');
            }
        })();
    }).finally(() => {
        if (pendingWebRtcByMachine.get(machineId) === promise) {
            pendingWebRtcByMachine.delete(machineId);
        }
        if (abortHandshake && pendingAbortByMachine.get(machineId) === abortHandshake) {
            pendingAbortByMachine.delete(machineId);
        }
    });

    pendingWebRtcByMachine.set(machineId, promise);
    if (abortHandshake) {
        pendingAbortByMachine.set(machineId, abortHandshake);
    }
    return promise;
}

/**
 * Resets all active WebRTC terminal connections, pending handshakes, cooldowns,
 * reconnect listeners, and signaling dispatchers. Intended for unit tests.
 */
export function resetWebRtcTerminalConnectionsForTests(): void {
    for (const abort of [...pendingAbortByMachine.values()]) {
        abort(false);
    }
    pendingAbortByMachine.clear();

    for (const connection of [...activeWebRtcByMachine.values()]) {
        connection.close();
    }
    activeWebRtcByMachine.clear();
    pendingWebRtcByMachine.clear();
    webrtcCooldownUntilByMachine.clear();

    for (const detach of [...reconnectSubscribedTransports.values()]) {
        try {
            detach();
        } catch {
            // Ignore detach errors during test cleanup.
        }
    }
    reconnectSubscribedTransports.clear();

    for (const registry of [...signalRegistries.values()]) {
        if (registry.detach) {
            try {
                registry.detach();
            } catch {
                // Ignore detach errors during test cleanup.
            }
            registry.detach = null;
        }
        registry.listeners.clear();
    }
    signalRegistries.clear();
}
