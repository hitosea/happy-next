/**
 * WebRTC DataChannel P2P E2EE server for low-latency direct terminal sessions.
 *
 * Mirrors the loopback WebSocket terminal protocol (`LocalTerminalClientMessage` /
 * `LocalTerminalServerMessage`) over a `werift` `RTCDataChannel` labeled `'terminal'`,
 * allowing remote web/mobile/desktop clients to talk directly to the daemon over P2P
 * with the same machine-key E2EE RPC whitelist and frame stream as `localTerminalServer.ts`.
 */

import {
    RTCPeerConnection,
    type DCState,
    type RTCIceCandidate,
    type RTCIceCandidateInit,
    type RTCIceServer,
    type RTCPeerConnectionConfig,
} from 'werift';
import {
    LOCAL_TERMINAL_METHODS,
    TERMINAL_RTC_CHUNK_SIZE,
    TERMINAL_RTC_DATACHANNEL_LABEL,
    TerminalDirectChunkMessageSchema,
    type LocalTerminalServerMessage,
    type TerminalDirectChunkMessage,
    type TerminalFrame,
    type TerminalRtcDaemonSignal,
} from 'happy-wire';
import { logger } from '@/ui/logger';

export const TERMINAL_WEBRTC_DISABLED_ENV = 'HAPPY_TERMINAL_WEBRTC_DISABLED';
export const TERMINAL_ICE_SERVERS_ENV = 'HAPPY_TERMINAL_ICE_SERVERS';

const FALLBACK_WEBRTC_DISABLED_ENV = 'HAPPY_EMULATOR_WEBRTC_DISABLED';
const FALLBACK_ICE_SERVERS_ENV = 'HAPPY_EMULATOR_ICE_SERVERS';

export const DEFAULT_TERMINAL_ICE_SERVERS = [
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
] as const;

const DEFAULT_MAX_PEERS = 8;
const DEFAULT_WEBRTC_HIGH_WATER_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_CHUNKS = 8;
const MAX_CHUNK_COUNT = 256;
const MAX_PENDING_REMOTE_ICE = 128;

const allowedMethods = new Set<string>(LOCAL_TERMINAL_METHODS);

export type TerminalWebRtcEventUnsubscriber = { unSubscribe: () => void } | (() => void) | void;

export interface TerminalWebRtcEventLike<T> {
    subscribe: (callback: (value: T) => void) => TerminalWebRtcEventUnsubscriber;
}

export interface TerminalWebRtcDataChannelLike {
    readonly label: string;
    readonly readyState: DCState;
    readonly bufferedAmount: number;
    readonly onMessage: TerminalWebRtcEventLike<string | Buffer>;
    readonly stateChanged: TerminalWebRtcEventLike<DCState>;
    readonly error?: TerminalWebRtcEventLike<Error>;
    send(data: string | Buffer): void;
    close(): void;
}

export interface TerminalWebRtcPeerConnectionLike {
    readonly localDescription: { type?: string; sdp: string } | null;
    readonly onIceCandidate: TerminalWebRtcEventLike<RTCIceCandidate | undefined>;
    readonly onDataChannel: TerminalWebRtcEventLike<TerminalWebRtcDataChannelLike>;
    readonly connectionStateChange: TerminalWebRtcEventLike<string>;
    readonly iceConnectionStateChange: TerminalWebRtcEventLike<string>;
    setRemoteDescription(description: { type: 'offer' | 'answer'; sdp: string }): Promise<void>;
    createAnswer(): Promise<{ type: string; sdp: string }>;
    setLocalDescription(description: { type: 'offer' | 'answer'; sdp: string }): Promise<unknown>;
    addIceCandidate(candidate?: RTCIceCandidate | RTCIceCandidateInit | null): Promise<void>;
    close(): Promise<void> | void;
}

export interface TerminalWebRtcServerOptions {
    /** Runs one encrypted call through the machine's RPC handlers; answers encrypted. */
    handleRequest: (method: string, params: string) => Promise<unknown>;
    /** Calls back with every frame the daemon pushes, for as long as the server runs. */
    onFrame: (listener: (frame: TerminalFrame) => void) => () => void;
    /** Called to emit an outbound signaling envelope (`answer`, `ice`, `close`) via Socket.IO. */
    onSendSignal: (envelope: TerminalRtcDaemonSignal) => void;
    /** Maximum concurrent WebRTC peers (defaults to `8`). */
    maxPeers?: number;
    /** DataChannel `bufferedAmount` threshold above which a stalled peer is closed (defaults to 8 MiB). */
    highWaterBytes?: number;
    /** Maximum UTF-8 byte length per single DataChannel JSON message before chunking (defaults to 48 KiB). */
    chunkSize?: number;
    /** Explicit ICE servers override (accepts STUN/TURN URL strings or `RTCIceServer` objects). */
    iceServers?: ReadonlyArray<string | RTCIceServer>;
    /** Optional environment override for deterministic testing. */
    env?: NodeJS.ProcessEnv;
    /** Optional `RTCPeerConnection` factory override for testing. */
    createPeerConnection?: (config: RTCPeerConnectionConfig) => TerminalWebRtcPeerConnectionLike;
}

interface PendingChunkAssembly {
    total: number;
    received: number;
    parts: Array<string | undefined>;
}

interface PendingRemoteIceCandidate {
    candidate: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
}

interface TerminalWebRtcPeerState {
    peerId: string;
    pc: TerminalWebRtcPeerConnectionLike;
    dataChannel: TerminalWebRtcDataChannelLike | null;
    subscribedTerminals: Set<string>;
    pendingChunks: Map<number, PendingChunkAssembly>;
    pendingRemoteIce: PendingRemoteIceCandidate[];
    pendingLocalIce: TerminalRtcDaemonSignal[];
    remoteDescriptionReady: boolean;
    answerSent: boolean;
    closed: boolean;
    unsubscribers: TerminalWebRtcEventUnsubscriber[];
}

function isTruthyFlag(value: string | undefined): boolean {
    const raw = value?.trim().toLowerCase();
    return raw === '1' || raw === 'true';
}

export function isTerminalWebRtcDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return (
        isTruthyFlag(env[TERMINAL_WEBRTC_DISABLED_ENV]) ||
        isTruthyFlag(env[FALLBACK_WEBRTC_DISABLED_ENV])
    );
}

export function parseTerminalIceServers(env: NodeJS.ProcessEnv = process.env): RTCIceServer[] {
    const raw =
        env[TERMINAL_ICE_SERVERS_ENV] !== undefined
            ? env[TERMINAL_ICE_SERVERS_ENV]
            : env[FALLBACK_ICE_SERVERS_ENV];
    if (raw !== undefined) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.toLowerCase() === 'none') {
            return [];
        }
        return trimmed
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0)
            .map((urls) => ({ urls }));
    }
    return DEFAULT_TERMINAL_ICE_SERVERS.map((urls) => ({ urls }));
}

function normalizeIceServers(
    iceServers: ReadonlyArray<string | RTCIceServer> | undefined,
    env: NodeJS.ProcessEnv,
): RTCIceServer[] {
    if (iceServers === undefined) {
        return parseTerminalIceServers(env);
    }
    const normalized: RTCIceServer[] = [];
    for (const entry of iceServers) {
        if (typeof entry === 'string') {
            const trimmed = entry.trim();
            if (trimmed) {
                normalized.push({ urls: trimmed });
            }
        } else if (entry && entry.urls) {
            normalized.push(entry);
        }
    }
    return normalized;
}

function invokeUnsubscriber(unsubscriber: TerminalWebRtcEventUnsubscriber): void {
    if (!unsubscriber) {
        return;
    }
    try {
        if (typeof unsubscriber === 'function') {
            unsubscriber();
        } else if (typeof unsubscriber.unSubscribe === 'function') {
            unsubscriber.unSubscribe();
        }
    } catch {
        // Ignore listener teardown errors.
    }
}

/**
 * Returns true if the ICE candidate uses a browser-obfuscated `.local` mDNS host address,
 * which can stall or fail DNS resolution in server-side Node.js runtimes.
 */
function isMdnsLocalCandidate(candidateLine: string): boolean {
    const tokens = candidateLine.trim().split(/\s+/);
    // RFC 8839 format: candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type>
    const address = tokens[4];
    return typeof address === 'string' && address.toLowerCase().endsWith('.local');
}

/**
 * Splits a string into UTF-8-bounded chunks without splitting surrogate pairs or multi-byte code points.
 */
function splitUtf8StringIntoChunks(text: string, maxChunkBytes: number): string[] {
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength === text.length) {
        const chunks: string[] = [];
        for (let offset = 0; offset < text.length; offset += maxChunkBytes) {
            chunks.push(text.slice(offset, offset + maxChunkBytes));
        }
        return chunks;
    }

    const chunks: string[] = [];
    let start = 0;
    let currentBytes = 0;
    let index = 0;
    while (index < text.length) {
        const codePoint = text.codePointAt(index)!;
        const codeUnits = codePoint > 0xffff ? 2 : 1;
        const utf8Bytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
        if (currentBytes > 0 && currentBytes + utf8Bytes > maxChunkBytes) {
            chunks.push(text.slice(start, index));
            start = index;
            currentBytes = 0;
        }
        currentBytes += utf8Bytes;
        index += codeUnits;
    }
    if (start < text.length) {
        chunks.push(text.slice(start));
    }
    return chunks;
}

/**
 * Daemon-side WebRTC DataChannel server for E2EE direct terminal RPC and frame streaming.
 */
export class TerminalWebRtcServer {
    private readonly handleRequest: TerminalWebRtcServerOptions['handleRequest'];
    private readonly onSendSignal: TerminalWebRtcServerOptions['onSendSignal'];
    private readonly maxPeers: number;
    private readonly highWaterBytes: number;
    private readonly chunkSize: number;
    private readonly iceServers: RTCIceServer[];
    private readonly disabled: boolean;
    private readonly createPeerConnection: (
        config: RTCPeerConnectionConfig,
    ) => TerminalWebRtcPeerConnectionLike;

    private readonly peers = new Map<string, TerminalWebRtcPeerState>();
    private readonly subscribersByTerminal = new Map<string, Set<TerminalWebRtcPeerState>>();
    private stopFrames: (() => void) | null = null;
    private nextChunkId = 0;
    private stopped = false;

    constructor(options: TerminalWebRtcServerOptions) {
        const env = options.env ?? process.env;
        this.handleRequest = options.handleRequest;
        this.onSendSignal = options.onSendSignal;
        this.maxPeers = Math.max(1, Math.floor(options.maxPeers ?? DEFAULT_MAX_PEERS));
        this.highWaterBytes = Math.max(
            1,
            Math.floor(options.highWaterBytes ?? DEFAULT_WEBRTC_HIGH_WATER_BYTES),
        );
        this.chunkSize = Math.max(1, Math.floor(options.chunkSize ?? TERMINAL_RTC_CHUNK_SIZE));
        this.iceServers = normalizeIceServers(options.iceServers, env);
        this.disabled = isTerminalWebRtcDisabled(env);
        this.createPeerConnection =
            options.createPeerConnection ??
            ((config) => new RTCPeerConnection(config) as unknown as TerminalWebRtcPeerConnectionLike);

        if (!this.disabled) {
            this.stopFrames = options.onFrame((frame) => {
                this.broadcastFrame(frame);
            });
        }
    }

    isEnabled(): boolean {
        return !this.disabled && !this.stopped;
    }

    getIceServers(): RTCIceServer[] {
        return this.iceServers.map((server) => ({ ...server }));
    }

    getPeerCount(): number {
        return this.peers.size;
    }

    getSubscriberCount(terminalId: string): number {
        return this.subscribersByTerminal.get(terminalId)?.size ?? 0;
    }

    async handleSignal(envelope: TerminalRtcDaemonSignal): Promise<void> {
        const peerId = envelope.peerId.trim();
        if (!peerId) {
            return;
        }

        if (this.disabled || this.stopped) {
            if (envelope.signal.type === 'offer') {
                this.emitSignal({
                    peerId,
                    signal: {
                        type: 'close',
                        reason: this.stopped ? 'server_stopped' : 'disabled',
                    },
                });
            }
            return;
        }

        switch (envelope.signal.type) {
            case 'offer':
                await this.handleOffer(peerId, envelope.signal.sdp);
                return;

            case 'ice':
                await this.handleRemoteIce(peerId, {
                    candidate: envelope.signal.candidate,
                    sdpMid: envelope.signal.sdpMid,
                    sdpMLineIndex: envelope.signal.sdpMLineIndex,
                });
                return;

            case 'close':
                await this.destroyPeer(peerId);
                return;

            case 'answer':
                // Daemon acts strictly as answerer; ignore unexpected answers.
                return;
        }
    }

    sendJson(dc: TerminalWebRtcDataChannelLike, payload: unknown): boolean {
        if (dc.readyState !== 'open') {
            return false;
        }
        const serialized = JSON.stringify(payload);
        return this.sendSerialized(dc, serialized);
    }

    broadcastFrame(frame: TerminalFrame): boolean {
        if (this.stopped) {
            return false;
        }
        const subscribers = this.subscribersByTerminal.get(frame.terminalId);
        if (!subscribers || subscribers.size === 0) {
            return false;
        }

        let serialized: string | null = null;
        let precomputedChunks: string[] | null | undefined;
        let delivered = false;

        // Iterate over a snapshot because stalled peers are detached mid-loop.
        for (const peer of Array.from(subscribers)) {
            if (peer.closed || this.peers.get(peer.peerId) !== peer) {
                continue;
            }
            const dc = peer.dataChannel;
            if (!dc || dc.readyState !== 'open') {
                continue;
            }
            if (dc.bufferedAmount > this.highWaterBytes) {
                logger.debug(
                    `[TERMINAL WEBRTC] Closing stalled peer ${peer.peerId} (bufferedAmount=${dc.bufferedAmount} > highWaterBytes=${this.highWaterBytes})`,
                );
                this.detachPeerSync(peer);
                void this.closePeerConnectionQuietly(peer.pc);
                continue;
            }
            if (serialized === null) {
                const message: LocalTerminalServerMessage = { type: 'frame', frame };
                serialized = JSON.stringify(message);
                precomputedChunks =
                    Buffer.byteLength(serialized, 'utf8') > this.chunkSize
                        ? splitUtf8StringIntoChunks(serialized, this.chunkSize)
                        : null;
            }
            if (this.sendSerialized(dc, serialized, precomputedChunks)) {
                delivered = true;
            }
        }

        return delivered;
    }

    async stop(): Promise<void> {
        this.stopped = true;

        const stopFrames = this.stopFrames;
        this.stopFrames = null;
        if (stopFrames) {
            try {
                stopFrames();
            } catch (error) {
                logger.debug('[TERMINAL WEBRTC] Failed to unsubscribe frame listener on stop', error);
            }
        }

        const activePeers = Array.from(this.peers.values());
        this.subscribersByTerminal.clear();
        this.peers.clear();

        for (const peer of activePeers) {
            peer.closed = true;
            peer.subscribedTerminals.clear();
            peer.pendingChunks.clear();
            peer.pendingRemoteIce.length = 0;
            peer.pendingLocalIce.length = 0;
            for (const unsub of peer.unsubscribers.splice(0)) {
                invokeUnsubscriber(unsub);
            }
        }

        await Promise.allSettled(
            activePeers.map(async (peer) => {
                try {
                    peer.dataChannel?.close();
                } catch {
                    // Ignore channel close errors during shutdown.
                }
                peer.dataChannel = null;
                await this.closePeerConnectionQuietly(peer.pc);
            }),
        );
    }

    private async handleOffer(peerId: string, sdp: string): Promise<void> {
        // If the same peerId reconnects, synchronously detach the previous peer first.
        const existingPeer = this.peers.get(peerId);
        if (existingPeer) {
            this.detachPeerSync(existingPeer);
            void this.closePeerConnectionQuietly(existingPeer.pc);
        }

        if (this.peers.size >= this.maxPeers) {
            logger.debug(
                `[TERMINAL WEBRTC] Rejecting offer from peer ${peerId}: maxPeers (${this.maxPeers}) reached`,
            );
            this.emitSignal({
                peerId,
                signal: { type: 'close', reason: 'max_peers_reached' },
            });
            return;
        }

        const pc = this.createPeerConnection({
            iceServers: this.iceServers,
        });

        const peer: TerminalWebRtcPeerState = {
            peerId,
            pc,
            dataChannel: null,
            subscribedTerminals: new Set(),
            pendingChunks: new Map(),
            pendingRemoteIce: [],
            pendingLocalIce: [],
            remoteDescriptionReady: false,
            answerSent: false,
            closed: false,
            unsubscribers: [],
        };

        // Register synchronously before awaiting SDP negotiation so early ICE / close signals bind cleanly.
        this.peers.set(peerId, peer);

        peer.unsubscribers.push(
            pc.onIceCandidate.subscribe((candidate) => {
                if (peer.closed || this.peers.get(peerId) !== peer) {
                    return;
                }
                if (!candidate || !candidate.candidate) {
                    return;
                }
                const iceEnvelope: TerminalRtcDaemonSignal = {
                    peerId,
                    signal: {
                        type: 'ice',
                        candidate: candidate.candidate,
                        ...(candidate.sdpMid !== undefined ? { sdpMid: candidate.sdpMid } : {}),
                        ...(candidate.sdpMLineIndex !== undefined
                            ? { sdpMLineIndex: candidate.sdpMLineIndex }
                            : {}),
                    },
                };
                if (!peer.answerSent) {
                    peer.pendingLocalIce.push(iceEnvelope);
                } else {
                    this.emitSignal(iceEnvelope);
                }
            }),
        );

        peer.unsubscribers.push(
            pc.onDataChannel.subscribe((dc) => {
                if (peer.closed || this.peers.get(peerId) !== peer) {
                    return;
                }
                if (dc.label !== TERMINAL_RTC_DATACHANNEL_LABEL) {
                    logger.debug(
                        `[TERMINAL WEBRTC] Ignoring unexpected DataChannel "${dc.label}" from peer ${peerId}`,
                    );
                    return;
                }
                this.attachDataChannel(peer, dc);
            }),
        );

        const onStateFailureOrClose = (state: string): void => {
            if (state === 'failed' || state === 'closed') {
                if (!peer.closed && this.peers.get(peerId) === peer) {
                    logger.debug(
                        `[TERMINAL WEBRTC] Peer ${peerId} entered terminal state "${state}", cleaning up`,
                    );
                    void this.destroyPeer(peerId);
                }
            }
        };

        peer.unsubscribers.push(pc.connectionStateChange.subscribe(onStateFailureOrClose));
        peer.unsubscribers.push(pc.iceConnectionStateChange.subscribe(onStateFailureOrClose));

        try {
            await pc.setRemoteDescription({ type: 'offer', sdp });
            if (peer.closed || this.peers.get(peerId) !== peer) {
                return;
            }

            peer.remoteDescriptionReady = true;
            this.flushPendingRemoteIce(peer);

            const answer = await pc.createAnswer();
            if (peer.closed || this.peers.get(peerId) !== peer) {
                return;
            }

            await pc.setLocalDescription({ type: 'answer', sdp: answer.sdp });
            if (peer.closed || this.peers.get(peerId) !== peer) {
                return;
            }

            const answerSdp = pc.localDescription?.sdp || answer.sdp;
            this.emitSignal({
                peerId,
                signal: {
                    type: 'answer',
                    sdp: answerSdp,
                },
            });
            peer.answerSent = true;

            // Flush local ICE candidates gathered during setLocalDescription after the answer has been emitted.
            const queuedLocalIce = peer.pendingLocalIce.splice(0);
            for (const iceEnvelope of queuedLocalIce) {
                if (peer.closed || this.peers.get(peerId) !== peer) {
                    break;
                }
                this.emitSignal(iceEnvelope);
            }
        } catch (error) {
            logger.debug(`[TERMINAL WEBRTC] Offer negotiation failed for peer ${peerId}`, error);
            const stillCurrent = !peer.closed && this.peers.get(peerId) === peer;
            await this.destroyPeer(peerId);
            if (stillCurrent && !this.stopped) {
                this.emitSignal({
                    peerId,
                    signal: { type: 'close', reason: 'negotiation_failed' },
                });
            }
        }
    }

    private async handleRemoteIce(
        peerId: string,
        candidate: PendingRemoteIceCandidate,
    ): Promise<void> {
        const peer = this.peers.get(peerId);
        if (!peer || peer.closed) {
            return;
        }

        if (!peer.remoteDescriptionReady) {
            if (peer.pendingRemoteIce.length < MAX_PENDING_REMOTE_ICE) {
                peer.pendingRemoteIce.push(candidate);
            }
            return;
        }

        await this.applyRemoteIceCandidate(peer, candidate);
    }

    private flushPendingRemoteIce(peer: TerminalWebRtcPeerState): void {
        const queued = peer.pendingRemoteIce.splice(0);
        // Apply concurrently so an unresolvable candidate cannot block valid IP candidates.
        for (const candidate of queued) {
            void this.applyRemoteIceCandidate(peer, candidate);
        }
    }

    private async applyRemoteIceCandidate(
        peer: TerminalWebRtcPeerState,
        candidate: PendingRemoteIceCandidate,
    ): Promise<void> {
        if (peer.closed || this.peers.get(peer.peerId) !== peer) {
            return;
        }
        try {
            const trimmed = candidate.candidate.trim();
            if (!trimmed) {
                await peer.pc.addIceCandidate(null);
                return;
            }
            if (isMdnsLocalCandidate(trimmed)) {
                logger.debug(
                    `[TERMINAL WEBRTC] Ignoring .local mDNS ICE candidate for peer ${peer.peerId}`,
                );
                return;
            }
            await peer.pc.addIceCandidate({
                candidate: candidate.candidate,
                sdpMid: candidate.sdpMid ?? undefined,
                sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
            });
        } catch (error) {
            // Silently ignore unparseable / mDNS / late candidates without tearing down the peer.
            logger.debug(
                `[TERMINAL WEBRTC] Ignoring remote ICE candidate error for peer ${peer.peerId}`,
                error,
            );
        }
    }

    private attachDataChannel(
        peer: TerminalWebRtcPeerState,
        dc: TerminalWebRtcDataChannelLike,
    ): void {
        peer.dataChannel = dc;
        logger.debug(`[TERMINAL WEBRTC] DataChannel "${dc.label}" attached for peer ${peer.peerId}`);

        peer.unsubscribers.push(
            dc.onMessage.subscribe((raw) => {
                if (peer.closed || this.peers.get(peer.peerId) !== peer) {
                    return;
                }
                this.handleRawDataChannelMessage(peer, raw);
            }),
        );

        peer.unsubscribers.push(
            dc.stateChanged.subscribe((state) => {
                if (state === 'closed') {
                    if (peer.dataChannel === dc) {
                        peer.dataChannel = null;
                    }
                    if (!peer.closed && this.peers.get(peer.peerId) === peer) {
                        logger.debug(
                            `[TERMINAL WEBRTC] DataChannel closed for peer ${peer.peerId}, cleaning up`,
                        );
                        void this.destroyPeer(peer.peerId);
                    }
                }
            }),
        );

        if (dc.error) {
            peer.unsubscribers.push(
                dc.error.subscribe((error) => {
                    logger.debug(`[TERMINAL WEBRTC] DataChannel error for peer ${peer.peerId}`, error);
                }),
            );
        }
    }

    private handleRawDataChannelMessage(
        peer: TerminalWebRtcPeerState,
        raw: string | Buffer,
    ): void {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        let decoded: unknown;
        try {
            decoded = JSON.parse(text);
        } catch (error) {
            logger.debug(
                `[TERMINAL WEBRTC] Dropped malformed JSON message from peer ${peer.peerId}`,
                error,
            );
            return;
        }

        if (
            decoded &&
            typeof decoded === 'object' &&
            (decoded as { type?: unknown }).type === 'chunk'
        ) {
            const parsedChunk = TerminalDirectChunkMessageSchema.safeParse(decoded);
            if (!parsedChunk.success) {
                logger.debug(
                    `[TERMINAL WEBRTC] Dropped invalid chunk message from peer ${peer.peerId}`,
                    parsedChunk.error.message,
                );
                return;
            }
            const reassembled = this.ingestChunk(peer, parsedChunk.data);
            if (reassembled === null) {
                return;
            }
            let innerDecoded: unknown;
            try {
                innerDecoded = JSON.parse(reassembled);
            } catch (error) {
                logger.debug(
                    `[TERMINAL WEBRTC] Dropped malformed reassembled JSON from peer ${peer.peerId}`,
                    error,
                );
                return;
            }
            this.handleClientMessage(peer, innerDecoded);
            return;
        }

        this.handleClientMessage(peer, decoded);
    }

    private ingestChunk(
        peer: TerminalWebRtcPeerState,
        chunk: TerminalDirectChunkMessage,
    ): string | null {
        if (chunk.index >= chunk.total) {
            return null;
        }

        let entry = peer.pendingChunks.get(chunk.id);
        if (!entry) {
            while (peer.pendingChunks.size >= MAX_PENDING_CHUNKS) {
                const oldestKey = peer.pendingChunks.keys().next().value;
                if (oldestKey === undefined) {
                    break;
                }
                peer.pendingChunks.delete(oldestKey);
            }
            entry = {
                total: chunk.total,
                received: 0,
                parts: new Array<string | undefined>(chunk.total),
            };
            peer.pendingChunks.set(chunk.id, entry);
        } else if (entry.total !== chunk.total) {
            peer.pendingChunks.delete(chunk.id);
            return null;
        }

        if (entry.parts[chunk.index] === undefined) {
            entry.parts[chunk.index] = chunk.data;
            entry.received += 1;
        }

        if (entry.received < entry.total) {
            return null;
        }

        peer.pendingChunks.delete(chunk.id);
        return entry.parts.join('');
    }

    private handleClientMessage(peer: TerminalWebRtcPeerState, decoded: unknown): void {
        if (!decoded || typeof decoded !== 'object') {
            return;
        }
        const message = decoded as Record<string, unknown>;
        switch (message.type) {
            case 'subscribe': {
                if (typeof message.terminalId !== 'string' || !message.terminalId) {
                    return;
                }
                const terminalId = message.terminalId;
                let peersForTerminal = this.subscribersByTerminal.get(terminalId);
                if (!peersForTerminal) {
                    peersForTerminal = new Set<TerminalWebRtcPeerState>();
                    this.subscribersByTerminal.set(terminalId, peersForTerminal);
                }
                peersForTerminal.add(peer);
                peer.subscribedTerminals.add(terminalId);
                return;
            }

            case 'unsubscribe': {
                if (typeof message.terminalId !== 'string' || !message.terminalId) {
                    return;
                }
                this.removeSubscription(peer, message.terminalId);
                return;
            }

            case 'ping': {
                if (typeof message.ts !== 'number' || !Number.isFinite(message.ts)) {
                    return;
                }
                if (peer.dataChannel) {
                    const pong: LocalTerminalServerMessage = {
                        type: 'pong',
                        ts: message.ts,
                    };
                    this.sendJson(peer.dataChannel, pong);
                }
                return;
            }

            case 'rpc': {
                if (typeof message.id !== 'number' || !Number.isFinite(message.id)) {
                    return;
                }
                const id = message.id;
                const method = message.method;
                const params = message.params;

                // Plaintext params would let the handler skip decryption, and with it the
                // proof that the caller holds the machine key. Mirrors `localTerminalServer.ts`.
                if (
                    typeof method !== 'string' ||
                    !allowedMethods.has(method) ||
                    typeof params !== 'string'
                ) {
                    if (peer.dataChannel) {
                        const rejected: LocalTerminalServerMessage = {
                            type: 'rpc-result',
                            id,
                            error: 'Method not available locally',
                        };
                        this.sendJson(peer.dataChannel, rejected);
                    }
                    return;
                }

                void Promise.resolve()
                    .then(() => this.handleRequest(method, params))
                    .then(
                        (result) => {
                            if (
                                peer.closed ||
                                this.peers.get(peer.peerId) !== peer ||
                                !peer.dataChannel
                            ) {
                                return;
                            }
                            const response: LocalTerminalServerMessage = {
                                type: 'rpc-result',
                                id,
                                result: result as string,
                            };
                            this.sendJson(peer.dataChannel, response);
                        },
                        (error: unknown) => {
                            if (
                                peer.closed ||
                                this.peers.get(peer.peerId) !== peer ||
                                !peer.dataChannel
                            ) {
                                return;
                            }
                            const response: LocalTerminalServerMessage = {
                                type: 'rpc-result',
                                id,
                                error: error instanceof Error ? error.message : String(error),
                            };
                            this.sendJson(peer.dataChannel, response);
                        },
                    );
                return;
            }

            default:
                logger.debug(
                    `[TERMINAL WEBRTC] Dropped unknown message type "${String(message.type)}" from peer ${peer.peerId}`,
                );
                return;
        }
    }

    private removeSubscription(peer: TerminalWebRtcPeerState, terminalId: string): void {
        const peersForTerminal = this.subscribersByTerminal.get(terminalId);
        if (peersForTerminal) {
            peersForTerminal.delete(peer);
            if (peersForTerminal.size === 0) {
                this.subscribersByTerminal.delete(terminalId);
            }
        }
        peer.subscribedTerminals.delete(terminalId);
    }

    private sendSerialized(
        dc: TerminalWebRtcDataChannelLike,
        serialized: string,
        precomputedChunks?: readonly string[] | null,
    ): boolean {
        if (dc.readyState !== 'open') {
            return false;
        }

        try {
            if (
                precomputedChunks === null ||
                (precomputedChunks === undefined &&
                    Buffer.byteLength(serialized, 'utf8') <= this.chunkSize)
            ) {
                dc.send(serialized);
                return true;
            }

            const parts = precomputedChunks ?? splitUtf8StringIntoChunks(serialized, this.chunkSize);
            if (parts.length > MAX_CHUNK_COUNT) {
                logger.debug(
                    `[TERMINAL WEBRTC] Dropping oversized payload (${parts.length} chunks > max ${MAX_CHUNK_COUNT})`,
                );
                return false;
            }

            const id = this.nextChunkId;
            this.nextChunkId = (this.nextChunkId + 1) % 0x7fffffff;
            const total = parts.length;

            for (let index = 0; index < total; index += 1) {
                if (dc.readyState !== 'open') {
                    return false;
                }
                const chunkMessage: TerminalDirectChunkMessage = {
                    type: 'chunk',
                    id,
                    index,
                    total,
                    data: parts[index],
                };
                dc.send(JSON.stringify(chunkMessage));
            }
            return true;
        } catch (error) {
            logger.debug('[TERMINAL WEBRTC] Failed to send DataChannel message', error);
            return false;
        }
    }

    private detachPeerSync(peer: TerminalWebRtcPeerState): void {
        if (peer.closed) {
            return;
        }
        peer.closed = true;
        if (this.peers.get(peer.peerId) === peer) {
            this.peers.delete(peer.peerId);
        }

        for (const unsub of peer.unsubscribers.splice(0)) {
            invokeUnsubscriber(unsub);
        }

        peer.pendingChunks.clear();
        peer.pendingRemoteIce.length = 0;
        peer.pendingLocalIce.length = 0;

        for (const terminalId of peer.subscribedTerminals) {
            const peersForTerminal = this.subscribersByTerminal.get(terminalId);
            if (peersForTerminal) {
                peersForTerminal.delete(peer);
                if (peersForTerminal.size === 0) {
                    this.subscribersByTerminal.delete(terminalId);
                }
            }
        }
        peer.subscribedTerminals.clear();

        try {
            peer.dataChannel?.close();
        } catch {
            // Ignore DataChannel close errors.
        }
        peer.dataChannel = null;
    }

    private async destroyPeer(peerId: string): Promise<void> {
        const peer = this.peers.get(peerId);
        if (!peer) {
            return;
        }
        this.detachPeerSync(peer);
        await this.closePeerConnectionQuietly(peer.pc);
    }

    private async closePeerConnectionQuietly(pc: TerminalWebRtcPeerConnectionLike): Promise<void> {
        try {
            await pc.close();
        } catch {
            // Ignore PeerConnection close errors during teardown.
        }
    }

    private emitSignal(envelope: TerminalRtcDaemonSignal): void {
        try {
            this.onSendSignal(envelope);
        } catch (error) {
            logger.debug('[TERMINAL WEBRTC] Failed to emit outbound WebRTC signal', error);
        }
    }
}
