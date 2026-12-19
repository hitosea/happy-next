import {
    COMPUTER_RTC_CHUNK_SIZE,
    COMPUTER_RTC_DATACHANNEL_LABEL,
    COMPUTER_RTC_SIGNAL_EVENT,
    ComputerDirectStreamChunkMessageSchema,
    type ComputerDirectStreamChunkMessage,
    type ComputerDirectStreamClientMessage,
    type ComputerDirectStreamServerMessage,
    type ComputerRelayedFrame,
    type ComputerRtcClientSignal,
    type ComputerRtcSignalPayload,
    type ComputerStreamQualityPreset,
    type ComputerStreamTarget,
} from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import {
    DIRECT_HEARTBEAT_INTERVAL_MS,
    getMachineDirectStreamEndpoint,
    onMachineDirectStreamEndpointChange,
    type DirectComputerTransport,
    type DirectSubscribeTargetHandlers,
} from './computerDirectConnection';

export const WEBRTC_CONNECT_TIMEOUT_MS = 4_000;
export const WEBRTC_CONNECT_COOLDOWN_MS = 10_000;
export const WEBRTC_HEARTBEAT_INTERVAL_MS = DIRECT_HEARTBEAT_INTERVAL_MS;
export const WEBRTC_MAX_IN_FLIGHT_CHUNKS = 8;

const MAX_PENDING_REMOTE_ICE = 128;
const MAX_CHUNKS_PER_MESSAGE = 256;

export const WEBRTC_ICE_SERVERS: ReadonlyArray<{ urls: string }> = [
    { urls: 'stun:stun.miwifi.com:3478' },
    { urls: 'stun:stun.chat.bilibili.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
];

type RtcIceServerConfig = { urls: string | string[]; username?: string; credential?: string };

function resolveEndpointIceServers(
    raw: ReadonlyArray<string | RtcIceServerConfig> | undefined,
): RtcIceServerConfig[] | null {
    if (!Array.isArray(raw) || raw.length === 0) {
        return null;
    }
    const normalized: RtcIceServerConfig[] = [];
    for (const entry of raw) {
        if (typeof entry === 'string') {
            const trimmed = entry.trim();
            if (trimmed) normalized.push({ urls: trimmed });
        } else if (entry && entry.urls) {
            normalized.push({
                urls: entry.urls,
                ...(entry.username ? { username: entry.username } : {}),
                ...(entry.credential ? { credential: entry.credential } : {}),
            });
        }
    }
    return normalized.length > 0 ? normalized : null;
}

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
    iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
}) => RtcPeerConnectionLike;

export interface ComputerRtcSignalTransport {
    send(event: string, data: unknown): void;
    onMessage(event: string, handler: (data: unknown) => void): () => void;
}

export interface ConnectWebRtcComputerOptions {
    timeoutMs?: number;
    cooldownMs?: number;
    heartbeatIntervalMs?: number;
    iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
    RTCPeerConnectionImpl?: RtcPeerConnectionConstructor;
    signalTransport?: ComputerRtcSignalTransport;
    peerId?: string;
    /** Optional stream target key scoped to the peer session. */
    targetKey?: string;
}

interface ChunkAssemblyEntry {
    total: number;
    received: number;
    parts: Array<string | undefined>;
}

// ─── Signal Fan-Out Dispatcher ────────────────────────────────

type SignalListener = (envelope: ComputerRtcClientSignal) => void;

interface SignalTransportRegistry {
    listeners: Map<string, SignalListener>;
    detach: (() => void) | null;
}

const signalRegistries = new Map<ComputerRtcSignalTransport, SignalTransportRegistry>();

function signalListenerKey(machineId: string, peerId: string): string {
    return `${machineId}:${peerId}`;
}

/**
 * Fans out `COMPUTER_RTC_SIGNAL_EVENT` messages per `(machineId, peerId)` because
 * `apiSocket.onMessage` stores a single handler per Socket.IO event name.
 */
function subscribeRtcSignal(
    transport: ComputerRtcSignalTransport,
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
        currentRegistry.detach = transport.onMessage(COMPUTER_RTC_SIGNAL_EVENT, (raw) => {
            if (!raw || typeof raw !== 'object') {
                return;
            }
            const envelope = raw as Partial<ComputerRtcClientSignal>;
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
                target(envelope as ComputerRtcClientSignal);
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
        return `rtc-${globalThis.crypto.randomUUID()}`;
    }
    const randomPart = Math.random().toString(36).slice(2, 10);
    return `rtc-${Date.now().toString(36)}-${peerIdSequence}-${randomPart}`;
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

/**
 * Single-machine multiplexed WebRTC DataChannel direct transport to a daemon's
 * computer stream peer. Supports multiple target subscriptions, chunked framing
 * for messages larger than `COMPUTER_RTC_CHUNK_SIZE`, E2EE input forwarding,
 * heartbeat ping/pong keepalive, and clean disconnect notifications.
 */
export class WebRtcComputerTransport implements DirectComputerTransport {
    readonly machineId: string;
    readonly peerId: string;
    readonly token: string;
    readonly routeKind = 'webrtc' as const;

    private readonly pc: RtcPeerConnectionLike;
    private readonly dc: RtcDataChannelLike;
    private readonly sendCloseSignal: (reason?: string) => void;
    private readonly detachSignaling: () => void;
    private readonly onClosedInternal: () => void;

    private readonly frameListeners = new Map<string, Set<(frame: ComputerRelayedFrame) => void>>();
    private readonly subscribedListeners = new Map<
        string,
        Set<(result: Extract<ComputerDirectStreamServerMessage, { type: 'subscribed' }>) => void>
    >();
    private readonly disconnectListeners = new Set<() => void>();
    private readonly chunkBuffers = new Map<number, ChunkAssemblyEntry>();

    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private awaitingPong = false;
    private lastActivityAt = Date.now();
    private nextOutgoingChunkId = 1;
    private closed = false;

    constructor(
        machineId: string,
        peerId: string,
        token: string,
        pc: RtcPeerConnectionLike,
        dc: RtcDataChannelLike,
        sendCloseSignal: (reason?: string) => void,
        detachSignaling: () => void,
        onClosedInternal: () => void,
        heartbeatIntervalMs: number = WEBRTC_HEARTBEAT_INTERVAL_MS,
    ) {
        this.machineId = machineId;
        this.peerId = peerId;
        this.token = token;
        this.pc = pc;
        this.dc = dc;
        this.sendCloseSignal = sendCloseSignal;
        this.detachSignaling = detachSignaling;
        this.onClosedInternal = onClosedInternal;

        this.dc.onopen = null;
        this.dc.onmessage = (event) => {
            this.handleRawMessage(event?.data);
        };
        this.dc.onerror = () => {
            if (this.dc.readyState !== 'open') {
                this.teardown(false);
            }
        };
        this.dc.onclose = () => {
            this.teardown(false);
        };
        this.pc.onconnectionstatechange = () => {
            const state = this.pc.connectionState;
            if (state === 'failed' || state === 'closed' || state === 'disconnected') {
                this.teardown(false);
            }
        };

        if (heartbeatIntervalMs > 0) {
            this.heartbeatTimer = setInterval(() => {
                if (this.closed || !this.isOpen()) {
                    this.teardown(false);
                    return;
                }
                if (
                    this.awaitingPong &&
                    Date.now() - this.lastActivityAt >= heartbeatIntervalMs
                ) {
                    this.teardown(true, 'heartbeat_timeout');
                    return;
                }
                this.awaitingPong = true;
                if (!this.sendPing()) {
                    this.teardown(true, 'ping_failed');
                }
            }, heartbeatIntervalMs);

            const timerWithUnref = this.heartbeatTimer as unknown as { unref?: () => void };
            if (typeof timerWithUnref?.unref === 'function') {
                timerWithUnref.unref();
            }
        }
    }

    isOpen(): boolean {
        return !this.closed && this.dc.readyState === 'open';
    }

    subscribeTarget(targetKey: string, handlers: DirectSubscribeTargetHandlers): () => void {
        let frameSet = this.frameListeners.get(targetKey);
        if (!frameSet) {
            frameSet = new Set();
            this.frameListeners.set(targetKey, frameSet);
        }
        frameSet.add(handlers.onFrame);

        if (handlers.onSubscribed) {
            let subSet = this.subscribedListeners.get(targetKey);
            if (!subSet) {
                subSet = new Set();
                this.subscribedListeners.set(targetKey, subSet);
            }
            subSet.add(handlers.onSubscribed);
        }

        if (this.isOpen()) {
            this.updateSubscription(targetKey, handlers);
        }

        let unsubscribed = false;
        return () => {
            if (unsubscribed) {
                return;
            }
            unsubscribed = true;

            const currentFrames = this.frameListeners.get(targetKey);
            if (currentFrames) {
                currentFrames.delete(handlers.onFrame);
                if (currentFrames.size === 0) {
                    this.frameListeners.delete(targetKey);
                    if (this.isOpen()) {
                        this.sendMessage({ type: 'unsubscribe', targetKey });
                    }
                }
            }

            if (handlers.onSubscribed) {
                const currentSubs = this.subscribedListeners.get(targetKey);
                if (currentSubs) {
                    currentSubs.delete(handlers.onSubscribed);
                    if (currentSubs.size === 0) {
                        this.subscribedListeners.delete(targetKey);
                    }
                }
            }
        };
    }

    /** Backwards-compatible alias mirroring the emulator transport API. */
    subscribeDevice(targetKey: string, handlers: DirectSubscribeTargetHandlers): () => void {
        return this.subscribeTarget(targetKey, handlers);
    }

    /**
     * Re-sends a subscribe message for an existing target subscription so stream
     * options such as quality can be updated in place without reconnecting.
     */
    updateSubscription(
        targetKey: string,
        options: {
            target?: ComputerStreamTarget;
            quality?: ComputerStreamQualityPreset;
        },
    ): boolean {
        if (!this.isOpen()) {
            return false;
        }
        const message: ComputerDirectStreamClientMessage = {
            type: 'subscribe',
            targetKey,
            ...(options.target ? { target: options.target } : {}),
            ...(options.quality ? { quality: options.quality } : {}),
        };
        return this.sendMessage(message);
    }

    sendInput(targetKey: string, encryptedPayload: string): boolean {
        if (!this.isOpen()) {
            return false;
        }
        return this.sendMessage({
            type: 'input',
            targetKey,
            payload: encryptedPayload,
        });
    }

    sendPing(ts: number = Date.now()): boolean {
        if (!this.isOpen()) {
            return false;
        }
        return this.sendMessage({ type: 'ping', ts });
    }

    onDisconnect(listener: () => void): () => void {
        if (this.closed) {
            return () => {};
        }
        this.disconnectListeners.add(listener);
        return () => {
            this.disconnectListeners.delete(listener);
        };
    }

    close(): void {
        this.teardown(true);
    }

    handleRemoteClose(): void {
        this.teardown(false);
    }

    private sendMessage(message: ComputerDirectStreamClientMessage): boolean {
        if (!this.isOpen()) {
            return false;
        }
        const serialized = JSON.stringify(message);
        try {
            if (serialized.length <= COMPUTER_RTC_CHUNK_SIZE) {
                this.dc.send(serialized);
                return true;
            }
            const total = Math.ceil(serialized.length / COMPUTER_RTC_CHUNK_SIZE);
            if (total > MAX_CHUNKS_PER_MESSAGE) {
                return false;
            }
            const id = this.nextOutgoingChunkId;
            this.nextOutgoingChunkId = (this.nextOutgoingChunkId + 1) >>> 0;
            for (let index = 0; index < total; index += 1) {
                const start = index * COMPUTER_RTC_CHUNK_SIZE;
                const chunk: ComputerDirectStreamChunkMessage = {
                    type: 'chunk',
                    id,
                    index,
                    total,
                    data: serialized.slice(start, start + COMPUTER_RTC_CHUNK_SIZE),
                };
                this.dc.send(JSON.stringify(chunk));
            }
            return true;
        } catch {
            return false;
        }
    }

    private handleRawMessage(raw: unknown): void {
        if (this.closed || typeof raw !== 'string') {
            return;
        }
        this.lastActivityAt = Date.now();

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return;
        }
        if (!parsed || typeof parsed !== 'object') {
            return;
        }

        if ((parsed as { type?: unknown }).type === 'chunk') {
            this.handleChunkMessage(parsed);
            return;
        }

        this.dispatchServerMessage(parsed);
    }

    private handleChunkMessage(parsed: unknown): void {
        const result = ComputerDirectStreamChunkMessageSchema.safeParse(parsed);
        if (!result.success) {
            return;
        }
        const chunk = result.data;
        if (chunk.index >= chunk.total) {
            return;
        }

        let entry = this.chunkBuffers.get(chunk.id);
        if (!entry || entry.total !== chunk.total) {
            if (!entry && this.chunkBuffers.size >= WEBRTC_MAX_IN_FLIGHT_CHUNKS) {
                const oldestId = this.chunkBuffers.keys().next().value;
                if (oldestId !== undefined) {
                    this.chunkBuffers.delete(oldestId);
                }
            }
            entry = {
                total: chunk.total,
                received: 0,
                parts: new Array<string | undefined>(chunk.total),
            };
            this.chunkBuffers.set(chunk.id, entry);
        }

        if (entry.parts[chunk.index] === undefined) {
            entry.parts[chunk.index] = chunk.data;
            entry.received += 1;
        }

        if (entry.received !== entry.total) {
            return;
        }

        this.chunkBuffers.delete(chunk.id);
        const assembledRaw = entry.parts.join('');

        let assembled: unknown;
        try {
            assembled = JSON.parse(assembledRaw);
        } catch {
            return;
        }
        if (!assembled || typeof assembled !== 'object') {
            return;
        }
        if ((assembled as { type?: unknown }).type === 'chunk') {
            return;
        }
        this.dispatchServerMessage(assembled);
    }

    private dispatchServerMessage(parsed: object): void {
        const msg = parsed as Partial<ComputerDirectStreamServerMessage>;

        if (msg.type === 'pong') {
            this.awaitingPong = false;
            return;
        }

        if (msg.type === 'frame') {
            const rawFrame = (msg as { frame?: Partial<ComputerRelayedFrame> }).frame;
            if (
                !rawFrame ||
                typeof rawFrame.targetKey !== 'string' ||
                typeof rawFrame.payload !== 'string' ||
                typeof rawFrame.seq !== 'number' ||
                (rawFrame.codec !== 'h264' && rawFrame.codec !== 'jpeg')
            ) {
                return;
            }
            const frame: ComputerRelayedFrame = {
                machineId:
                    typeof rawFrame.machineId === 'string' && rawFrame.machineId.length > 0
                        ? rawFrame.machineId
                        : this.machineId,
                targetKey: rawFrame.targetKey,
                seq: rawFrame.seq,
                codec: rawFrame.codec,
                keyFrame: rawFrame.keyFrame,
                config: rawFrame.config,
                payload: rawFrame.payload,
            };
            const listeners = this.frameListeners.get(frame.targetKey);
            if (!listeners || listeners.size === 0) {
                return;
            }
            for (const listener of [...listeners]) {
                try {
                    listener(frame);
                } catch {
                    // Isolate listener errors from sibling subscribers.
                }
            }
            return;
        }

        if (msg.type === 'subscribed') {
            const subMsg = msg as Partial<
                Extract<ComputerDirectStreamServerMessage, { type: 'subscribed' }>
            >;
            if (typeof subMsg.targetKey !== 'string' || typeof subMsg.ok !== 'boolean') {
                return;
            }
            const normalized: Extract<
                ComputerDirectStreamServerMessage,
                { type: 'subscribed' }
            > = {
                type: 'subscribed',
                targetKey: subMsg.targetKey,
                ok: subMsg.ok,
                quality: subMsg.quality,
                error: typeof subMsg.error === 'string' ? subMsg.error : undefined,
            };
            const listeners = this.subscribedListeners.get(normalized.targetKey);
            if (!listeners || listeners.size === 0) {
                return;
            }
            for (const listener of [...listeners]) {
                try {
                    listener(normalized);
                } catch {
                    // Isolate listener errors.
                }
            }
        }
    }

    private teardown(notifyRemote: boolean, reason?: string): void {
        if (this.closed) {
            return;
        }
        this.closed = true;

        if (this.heartbeatTimer !== null) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }

        this.chunkBuffers.clear();

        this.dc.onopen = null;
        this.dc.onmessage = null;
        this.dc.onerror = null;
        this.dc.onclose = null;
        this.pc.onicecandidate = null;
        this.pc.onconnectionstatechange = null;

        this.detachSignaling();

        if (notifyRemote) {
            this.sendCloseSignal(reason);
        }

        try {
            if (this.dc.readyState !== 'closing' && this.dc.readyState !== 'closed') {
                this.dc.close();
            }
        } catch {
            // Ignore DataChannel close errors during teardown.
        }

        try {
            this.pc.close();
        } catch {
            // Ignore RTCPeerConnection close errors during teardown.
        }

        this.onClosedInternal();

        const listeners = [...this.disconnectListeners];
        this.disconnectListeners.clear();
        this.frameListeners.clear();
        this.subscribedListeners.clear();

        for (const listener of listeners) {
            try {
                listener();
            } catch {
                // Keep cleanup resilient.
            }
        }
    }
}

// ─── Per-Machine WebRTC Connection Registry ───────────────────

const activeWebRtcByMachine = new Map<string, WebRtcComputerTransport>();
const pendingWebRtcByMachine = new Map<string, Promise<WebRtcComputerTransport | null>>();
const pendingAbortByMachine = new Map<string, (applyCooldown: boolean) => void>();
const webrtcCooldownUntilByMachine = new Map<string, number>();

onMachineDirectStreamEndpointChange((machineId, next) => {
    webrtcCooldownUntilByMachine.delete(machineId);

    if (!next || next.webrtc !== true) {
        const abortPending = pendingAbortByMachine.get(machineId);
        if (abortPending) {
            abortPending(false);
        }
        const existing = activeWebRtcByMachine.get(machineId);
        if (existing) {
            existing.close();
        }
        return;
    }

    const existing = activeWebRtcByMachine.get(machineId);
    if (existing && existing.token !== next.token) {
        existing.close();
    }
});

export function getActiveWebRtcComputerTransport(
    machineId: string,
): WebRtcComputerTransport | null {
    const transport = activeWebRtcByMachine.get(machineId);
    if (!transport) {
        return null;
    }
    if (!transport.isOpen()) {
        activeWebRtcByMachine.delete(machineId);
        return null;
    }
    return transport;
}

export function canConnectWebRtcComputerTransport(
    machineId: string,
    options?: { RTCPeerConnectionImpl?: RtcPeerConnectionConstructor; now?: number },
): boolean {
    if (getActiveWebRtcComputerTransport(machineId)) {
        return true;
    }
    if (pendingWebRtcByMachine.has(machineId)) {
        return true;
    }
    if (!resolveRtcPeerConnectionCtor(options?.RTCPeerConnectionImpl)) {
        return false;
    }
    const endpoint = getMachineDirectStreamEndpoint(machineId);
    if (!endpoint || endpoint.webrtc !== true) {
        return false;
    }
    const now = options?.now ?? Date.now();
    const cooldownUntil = webrtcCooldownUntilByMachine.get(machineId);
    if (cooldownUntil !== undefined && now < cooldownUntil) {
        return false;
    }
    return true;
}

/**
 * Connects (or reuses an existing open) WebRTC DataChannel transport to `machineId`
 * via Socket.IO signaling (`COMPUTER_RTC_SIGNAL_EVENT`). Concurrent calls for the same
 * machine reuse the same in-flight promise. Returns `null` on failure/timeout and applies
 * a cooldown (`WEBRTC_CONNECT_COOLDOWN_MS`) before retrying.
 */
export function connectWebRtcComputerTransport(
    machineId: string,
    options?: ConnectWebRtcComputerOptions,
): Promise<WebRtcComputerTransport | null> {
    const existing = getActiveWebRtcComputerTransport(machineId);
    if (existing) {
        return Promise.resolve(existing);
    }

    const inFlight = pendingWebRtcByMachine.get(machineId);
    if (inFlight) {
        return inFlight;
    }

    const endpoint = getMachineDirectStreamEndpoint(machineId);
    if (!endpoint || endpoint.webrtc !== true) {
        return Promise.resolve(null);
    }

    const cooldownUntil = webrtcCooldownUntilByMachine.get(machineId);
    if (cooldownUntil !== undefined && Date.now() < cooldownUntil) {
        return Promise.resolve(null);
    }

    const PeerConnectionCtor = resolveRtcPeerConnectionCtor(options?.RTCPeerConnectionImpl);
    if (!PeerConnectionCtor) {
        return Promise.resolve(null);
    }

    const signalTransport: ComputerRtcSignalTransport = options?.signalTransport ?? apiSocket;
    const timeoutMs = options?.timeoutMs ?? WEBRTC_CONNECT_TIMEOUT_MS;
    const cooldownMs = options?.cooldownMs ?? WEBRTC_CONNECT_COOLDOWN_MS;
    const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? WEBRTC_HEARTBEAT_INTERVAL_MS;
    const iceServers =
        options?.iceServers ??
        resolveEndpointIceServers(endpoint.iceServers) ??
        WEBRTC_ICE_SERVERS.map((server) => ({ urls: server.urls }));
    const peerId = options?.peerId ?? generatePeerId();
    const scopedTargetKey = options?.targetKey;

    const sendSignal = (signal: ComputerRtcSignalPayload): void => {
        try {
            const payload: ComputerRtcClientSignal = {
                machineId,
                peerId,
                ...(scopedTargetKey ? { targetKey: scopedTargetKey } : {}),
                signal,
            };
            signalTransport.send(COMPUTER_RTC_SIGNAL_EVENT, payload);
        } catch {
            // Ignore signaling send errors if socket is offline/closed.
        }
    };

    let pc: RtcPeerConnectionLike;
    let dc: RtcDataChannelLike;
    try {
        pc = new PeerConnectionCtor({ iceServers });
        dc = pc.createDataChannel(COMPUTER_RTC_DATACHANNEL_LABEL, { ordered: true });
    } catch {
        if (cooldownMs > 0) {
            webrtcCooldownUntilByMachine.set(machineId, Date.now() + cooldownMs);
        }
        return Promise.resolve(null);
    }

    let abortHandshake: ((applyCooldown: boolean) => void) | null = null;

    const promise = new Promise<WebRtcComputerTransport | null>((resolve) => {
        let settled = false;
        let offerSent = false;
        let remoteDescriptionSet = false;
        let activeTransport: WebRtcComputerTransport | null = null;
        const pendingRemoteIce: RtcIceCandidateLike[] = [];
        const pendingLocalIce: ComputerRtcSignalPayload[] = [];

        const detachSignaling = subscribeRtcSignal(
            signalTransport,
            machineId,
            peerId,
            (envelope) => {
                const { signal } = envelope;

                if (signal.type === 'close') {
                    if (activeTransport) {
                        activeTransport.handleRemoteClose();
                    } else {
                        finishFailure(false, true);
                    }
                    return;
                }

                if (settled && !activeTransport) {
                    return;
                }

                if (signal.type === 'answer') {
                    if (remoteDescriptionSet) {
                        return;
                    }
                    void pc
                        .setRemoteDescription({ type: 'answer', sdp: signal.sdp })
                        .then(async () => {
                            if (settled && !activeTransport) {
                                return;
                            }
                            remoteDescriptionSet = true;
                            const queued = pendingRemoteIce.splice(0, pendingRemoteIce.length);
                            for (const candidate of queued) {
                                if (settled && !activeTransport) {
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
                        if (pendingRemoteIce.length < MAX_PENDING_REMOTE_ICE) {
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
            if (settled && (!activeTransport || !activeTransport.isOpen())) {
                return;
            }
            const iceSignal: ComputerRtcSignalPayload = {
                type: 'ice',
                candidate: cand.candidate,
                sdpMid: cand.sdpMid ?? null,
                sdpMLineIndex: cand.sdpMLineIndex ?? null,
            };
            if (!offerSent) {
                if (pendingLocalIce.length < MAX_PENDING_REMOTE_ICE) {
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

            const latestEndpoint = getMachineDirectStreamEndpoint(machineId);
            if (
                !latestEndpoint ||
                latestEndpoint.webrtc !== true ||
                latestEndpoint.token !== endpoint.token
            ) {
                cleanupPendingPeer(true, 'endpoint_changed');
                resolve(null);
                return;
            }

            const transport = new WebRtcComputerTransport(
                machineId,
                peerId,
                endpoint.token,
                pc,
                dc,
                (reason) => {
                    sendSignal(reason ? { type: 'close', reason } : { type: 'close' });
                },
                detachSignaling,
                () => {
                    if (activeWebRtcByMachine.get(machineId) === transport) {
                        activeWebRtcByMachine.delete(machineId);
                    }
                },
                heartbeatIntervalMs,
            );
            activeTransport = transport;
            activeWebRtcByMachine.set(machineId, transport);
            webrtcCooldownUntilByMachine.delete(machineId);
            resolve(transport);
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
                    token: endpoint.token,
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
 * Resets all active WebRTC transports, pending handshakes, cooldowns, and signaling
 * dispatchers. Intended for unit tests.
 */
export function resetWebRtcComputerConnectionsForTests(): void {
    for (const abort of [...pendingAbortByMachine.values()]) {
        abort(false);
    }
    pendingAbortByMachine.clear();

    for (const transport of [...activeWebRtcByMachine.values()]) {
        transport.close();
    }
    activeWebRtcByMachine.clear();
    pendingWebRtcByMachine.clear();
    webrtcCooldownUntilByMachine.clear();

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
