/**
 * WebRTC DataChannel P2P E2EE stream server for low-latency desktop computer streaming.
 *
 * Mirrors the direct WebSocket stream protocol (`ComputerDirectStreamClientMessage` /
 * `ComputerDirectStreamServerMessage`) over a `werift` `RTCDataChannel` labeled
 * `'computer'`, enabling direct P2P LAN and WAN streaming even from HTTPS web clients
 * where plaintext `ws://` LAN connections are blocked by mixed-content policy.
 */

import {
  RTCPeerConnection,
  type RTCIceCandidate,
  type RTCIceCandidateInit,
  type RTCIceServer,
  type RTCPeerConnectionConfig,
} from 'werift';
import {
  COMPUTER_RTC_CHUNK_SIZE,
  COMPUTER_RTC_DATACHANNEL_LABEL,
  ComputerDirectStreamChunkMessageSchema,
  ComputerDirectStreamClientMessageSchema,
  DEFAULT_COMPUTER_QUALITY,
  parseComputerStreamTargetKey,
  type ComputerDirectStreamChunkMessage,
  type ComputerDirectStreamClientMessage,
  type ComputerDirectStreamServerMessage,
  type ComputerRelayedFrame,
  type ComputerRtcDaemonSignal,
  type ComputerRtcSignalPayload,
  type ComputerStreamQualityPreset,
  type ComputerStreamTarget,
} from 'happy-wire';
import { logger } from '@/ui/logger';
import { timingSafeTokenMatches } from '@/emulator/directStreamServer';
import { isComputerDirectStreamDisabled } from './directStreamServer';
import type {
  WebRtcDataChannelLike,
  WebRtcEventLike,
  WebRtcEventUnsubscriber,
  WebRtcPeerConnectionLike,
} from '@/emulator/webrtcStreamServer';

export type {
  WebRtcDataChannelLike,
  WebRtcEventLike,
  WebRtcEventUnsubscriber,
  WebRtcPeerConnectionLike,
};

export const COMPUTER_WEBRTC_DISABLED_ENV = 'HAPPY_COMPUTER_WEBRTC_DISABLED';
export const COMPUTER_ICE_SERVERS_ENV = 'HAPPY_COMPUTER_ICE_SERVERS';

export const DEFAULT_COMPUTER_ICE_SERVERS = [
  'stun:stun.miwifi.com:3478',
  'stun:stun.chat.bilibili.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
] as const;

const DEFAULT_MAX_PEERS = 8;
const DEFAULT_WEBRTC_HIGH_WATER_BYTES = 1 * 1024 * 1024;
const MAX_PENDING_CHUNKS = 8;
const MAX_CHUNK_COUNT = 256;
const MAX_PENDING_REMOTE_ICE = 128;

export interface ComputerWebRtcStreamServerOptions {
  /** Called whenever the WebRTC subscriber count changes for a stream target. */
  onDirectDemandChange: (
    targetKey: string,
    webrtcSubscriberCount: number,
    requestKeyFrame: boolean,
    target?: ComputerStreamTarget,
    quality?: ComputerStreamQualityPreset,
  ) => void;
  /** Called when a WebRTC peer sends an E2EE-encrypted input event. */
  onEncryptedInput: (input: { targetKey: string; payload: string }) => void;
  /** Called to emit an outbound signaling envelope (`answer`, `ice`, `close`) via Socket.IO. */
  onSendSignal: (envelope: ComputerRtcDaemonSignal) => void;
  /** Ephemeral daemon token for defense-in-depth verification on incoming offers. */
  expectedToken?: string;
  /**
   * When `expectedToken` is configured, strictly require `offer.token` to be present and match
   * (defaults to `true` when `expectedToken` is provided). Set to `false` to only verify if present.
   */
  requireToken?: boolean;
  /** Maximum concurrent WebRTC peers (defaults to `8`). */
  maxPeers?: number;
  /** DataChannel `bufferedAmount` threshold above which non-critical frames are dropped (defaults to 1 MiB). */
  highWaterBytes?: number;
  /** Maximum UTF-8 byte length per single DataChannel JSON message before chunking (defaults to 48 KiB). */
  chunkSize?: number;
  /** Explicit ICE servers override (accepts STUN/TURN URL strings or `RTCIceServer` objects). */
  iceServers?: ReadonlyArray<string | RTCIceServer>;
  /** Optional environment override for deterministic testing. */
  env?: NodeJS.ProcessEnv;
  /** Optional `RTCPeerConnection` factory override for testing. */
  createPeerConnection?: (config: RTCPeerConnectionConfig) => WebRtcPeerConnectionLike;
}

interface SubscriptionMetadata {
  target: ComputerStreamTarget;
  quality: ComputerStreamQualityPreset;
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

interface WebRtcPeerState {
  peerId: string;
  defaultTargetKey: string | undefined;
  pc: WebRtcPeerConnectionLike;
  dataChannel: WebRtcDataChannelLike | null;
  subscribedTargets: Map<string, SubscriptionMetadata>;
  pendingChunks: Map<number, PendingChunkAssembly>;
  pendingRemoteIce: PendingRemoteIceCandidate[];
  pendingLocalIce: ComputerRtcDaemonSignal[];
  remoteDescriptionReady: boolean;
  answerSent: boolean;
  closed: boolean;
  unsubscribers: WebRtcEventUnsubscriber[];
}

export function isComputerWebRtcStreamDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isComputerDirectStreamDisabled(env)) {
    return true;
  }
  const raw = env[COMPUTER_WEBRTC_DISABLED_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function parseComputerIceServers(
  env: NodeJS.ProcessEnv = process.env,
): RTCIceServer[] {
  const raw = env[COMPUTER_ICE_SERVERS_ENV];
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
  return DEFAULT_COMPUTER_ICE_SERVERS.map((urls) => ({ urls }));
}

function normalizeIceServers(
  iceServers: ReadonlyArray<string | RTCIceServer> | undefined,
  env: NodeJS.ProcessEnv,
): RTCIceServer[] {
  if (iceServers === undefined) {
    return parseComputerIceServers(env);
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

function invokeUnsubscriber(unsubscriber: WebRtcEventUnsubscriber): void {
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
 * Daemon-side WebRTC DataChannel server for E2EE computer video frames and input events.
 */
export class ComputerWebRtcStreamServer {
  private readonly onDirectDemandChange: ComputerWebRtcStreamServerOptions['onDirectDemandChange'];
  private readonly onEncryptedInput: ComputerWebRtcStreamServerOptions['onEncryptedInput'];
  private readonly onSendSignal: ComputerWebRtcStreamServerOptions['onSendSignal'];
  private readonly expectedToken: string | undefined;
  private readonly requireToken: boolean;
  private readonly maxPeers: number;
  private readonly highWaterBytes: number;
  private readonly chunkSize: number;
  private readonly iceServers: RTCIceServer[];
  private readonly disabled: boolean;
  private readonly createPeerConnection: (config: RTCPeerConnectionConfig) => WebRtcPeerConnectionLike;

  private readonly peers = new Map<string, WebRtcPeerState>();
  private readonly subscribersByTarget = new Map<string, Set<WebRtcPeerState>>();
  private nextChunkId = 0;
  private stopped = false;

  constructor(options: ComputerWebRtcStreamServerOptions) {
    const env = options.env ?? process.env;
    this.onDirectDemandChange = options.onDirectDemandChange;
    this.onEncryptedInput = options.onEncryptedInput;
    this.onSendSignal = options.onSendSignal;
    this.expectedToken = options.expectedToken?.trim() || undefined;
    this.requireToken = options.requireToken ?? Boolean(this.expectedToken);
    this.maxPeers = Math.max(1, Math.floor(options.maxPeers ?? DEFAULT_MAX_PEERS));
    this.highWaterBytes = Math.max(
      1,
      Math.floor(options.highWaterBytes ?? DEFAULT_WEBRTC_HIGH_WATER_BYTES),
    );
    this.chunkSize = Math.max(1, Math.floor(options.chunkSize ?? COMPUTER_RTC_CHUNK_SIZE));
    this.iceServers = normalizeIceServers(options.iceServers, env);
    this.disabled = isComputerWebRtcStreamDisabled(env);
    this.createPeerConnection =
      options.createPeerConnection ??
      ((config) => new RTCPeerConnection(config) as unknown as WebRtcPeerConnectionLike);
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

  getSubscriberCount(targetKey: string): number {
    return this.subscribersByTarget.get(targetKey.trim())?.size ?? 0;
  }

  async handleSignal(envelope: ComputerRtcDaemonSignal): Promise<void> {
    const peerId = envelope.peerId.trim();
    if (!peerId) {
      return;
    }
    const targetKey = envelope.targetKey?.trim() || undefined;

    if (this.disabled || this.stopped) {
      if (envelope.signal.type === 'offer') {
        this.emitSignal(
          peerId,
          {
            type: 'close',
            reason: this.stopped ? 'server_stopped' : 'disabled',
          },
          targetKey,
        );
      }
      return;
    }

    switch (envelope.signal.type) {
      case 'offer':
        await this.handleOffer(peerId, envelope.signal.sdp, envelope.signal.token, targetKey);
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

  sendJson(dc: WebRtcDataChannelLike, payload: unknown): boolean {
    if (dc.readyState !== 'open') {
      return false;
    }
    const serialized = JSON.stringify(payload);
    return this.sendSerialized(dc, serialized);
  }

  broadcastFrame(frame: ComputerRelayedFrame): boolean {
    const targetKey = frame.targetKey.trim();
    const subscribers = this.subscribersByTarget.get(targetKey);
    if (!subscribers || subscribers.size === 0) {
      return false;
    }

    const isStatePacket = frame.config === undefined && frame.keyFrame === undefined;
    // JPEG frames and H.264 delta frames are safe to drop under backpressure to avoid latency buildup.
    const isCritical =
      isStatePacket ||
      (frame.codec === 'h264' && (frame.config === true || frame.keyFrame === true));

    let serialized: string | null = null;
    let precomputedChunks: string[] | null | undefined;
    let delivered = false;

    for (const peer of subscribers) {
      const dc = peer.dataChannel;
      if (!dc || dc.readyState !== 'open') {
        continue;
      }
      if (!isCritical && dc.bufferedAmount > this.highWaterBytes) {
        continue;
      }
      if (serialized === null) {
        const message: ComputerDirectStreamServerMessage = { type: 'frame', frame };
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

    const activeTargets = new Map<string, SubscriptionMetadata>();
    for (const peer of this.peers.values()) {
      for (const [targetKey, metadata] of peer.subscribedTargets) {
        if (!activeTargets.has(targetKey)) {
          activeTargets.set(targetKey, metadata);
        }
      }
    }
    const activePeers = Array.from(this.peers.values());
    this.subscribersByTarget.clear();
    this.peers.clear();

    for (const peer of activePeers) {
      peer.closed = true;
      peer.subscribedTargets.clear();
      peer.pendingChunks.clear();
      peer.pendingRemoteIce.length = 0;
      peer.pendingLocalIce.length = 0;
      for (const unsub of peer.unsubscribers.splice(0)) {
        invokeUnsubscriber(unsub);
      }
    }

    for (const [targetKey, metadata] of activeTargets) {
      try {
        this.onDirectDemandChange(
          targetKey,
          0,
          false,
          metadata.target,
          metadata.quality,
        );
      } catch (error) {
        logger.debug('[COMPUTER WEBRTC] Failed to notify demand reset on stop', error);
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

  private async handleOffer(
    peerId: string,
    sdp: string,
    token: string | undefined,
    targetKey: string | undefined,
  ): Promise<void> {
    if (this.expectedToken) {
      const provided = typeof token === 'string' && token.length > 0;
      const valid = provided
        ? timingSafeTokenMatches(token, this.expectedToken)
        : !this.requireToken;
      if (!valid) {
        logger.debug(`[COMPUTER WEBRTC] Rejecting offer from peer ${peerId}: invalid token`);
        this.emitSignal(peerId, { type: 'close', reason: 'unauthorized' }, targetKey);
        return;
      }
    }

    // If the same peerId reconnects, synchronously detach the previous peer first.
    const existingPeer = this.peers.get(peerId);
    if (existingPeer) {
      this.detachPeerSync(existingPeer);
      void this.closePeerConnectionQuietly(existingPeer.pc);
    }

    if (this.peers.size >= this.maxPeers) {
      logger.debug(
        `[COMPUTER WEBRTC] Rejecting offer from peer ${peerId}: maxPeers (${this.maxPeers}) reached`,
      );
      this.emitSignal(peerId, { type: 'close', reason: 'max_peers_reached' }, targetKey);
      return;
    }

    const pc = this.createPeerConnection({
      iceServers: this.iceServers,
    });

    const peer: WebRtcPeerState = {
      peerId,
      defaultTargetKey: targetKey,
      pc,
      dataChannel: null,
      subscribedTargets: new Map(),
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
        const iceEnvelope = this.buildSignal(
          peerId,
          {
            type: 'ice',
            candidate: candidate.candidate,
            ...(candidate.sdpMid !== undefined ? { sdpMid: candidate.sdpMid } : {}),
            ...(candidate.sdpMLineIndex !== undefined
              ? { sdpMLineIndex: candidate.sdpMLineIndex }
              : {}),
          },
          peer.defaultTargetKey,
        );
        if (!peer.answerSent) {
          peer.pendingLocalIce.push(iceEnvelope);
        } else {
          this.emitEnvelope(iceEnvelope);
        }
      }),
    );

    peer.unsubscribers.push(
      pc.onDataChannel.subscribe((dc) => {
        if (peer.closed || this.peers.get(peerId) !== peer) {
          return;
        }
        if (dc.label !== COMPUTER_RTC_DATACHANNEL_LABEL) {
          logger.debug(
            `[COMPUTER WEBRTC] Ignoring unexpected DataChannel "${dc.label}" from peer ${peerId}`,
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
            `[COMPUTER WEBRTC] Peer ${peerId} entered terminal state "${state}", cleaning up`,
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
      this.emitSignal(
        peerId,
        {
          type: 'answer',
          sdp: answerSdp,
        },
        peer.defaultTargetKey,
      );
      peer.answerSent = true;

      // Flush local ICE candidates gathered during setLocalDescription after the answer has been emitted.
      const queuedLocalIce = peer.pendingLocalIce.splice(0);
      for (const iceEnvelope of queuedLocalIce) {
        if (peer.closed || this.peers.get(peerId) !== peer) {
          break;
        }
        this.emitEnvelope(iceEnvelope);
      }
    } catch (error) {
      logger.debug(`[COMPUTER WEBRTC] Offer negotiation failed for peer ${peerId}`, error);
      const stillCurrent = !peer.closed && this.peers.get(peerId) === peer;
      await this.destroyPeer(peerId);
      if (stillCurrent && !this.stopped) {
        this.emitSignal(
          peerId,
          { type: 'close', reason: 'negotiation_failed' },
          peer.defaultTargetKey,
        );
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

  private flushPendingRemoteIce(peer: WebRtcPeerState): void {
    const queued = peer.pendingRemoteIce.splice(0);
    // Apply concurrently so an unresolvable mDNS (.local) candidate cannot block valid IP candidates.
    for (const candidate of queued) {
      void this.applyRemoteIceCandidate(peer, candidate);
    }
  }

  private async applyRemoteIceCandidate(
    peer: WebRtcPeerState,
    candidate: PendingRemoteIceCandidate,
  ): Promise<void> {
    if (peer.closed || this.peers.get(peer.peerId) !== peer) {
      return;
    }
    try {
      if (!candidate.candidate.trim()) {
        await peer.pc.addIceCandidate(null);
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
        `[COMPUTER WEBRTC] Ignoring remote ICE candidate error for peer ${peer.peerId}`,
        error,
      );
    }
  }

  private attachDataChannel(peer: WebRtcPeerState, dc: WebRtcDataChannelLike): void {
    peer.dataChannel = dc;
    logger.debug(`[COMPUTER WEBRTC] DataChannel "${dc.label}" attached for peer ${peer.peerId}`);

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
              `[COMPUTER WEBRTC] DataChannel closed for peer ${peer.peerId}, cleaning up`,
            );
            void this.destroyPeer(peer.peerId);
          }
        }
      }),
    );

    if (dc.error) {
      peer.unsubscribers.push(
        dc.error.subscribe((error) => {
          logger.debug(`[COMPUTER WEBRTC] DataChannel error for peer ${peer.peerId}`, error);
        }),
      );
    }
  }

  private handleRawDataChannelMessage(peer: WebRtcPeerState, raw: string | Buffer): void {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch (error) {
      logger.debug(
        `[COMPUTER WEBRTC] Dropped malformed JSON message from peer ${peer.peerId}`,
        error,
      );
      return;
    }

    if (
      decoded &&
      typeof decoded === 'object' &&
      (decoded as { type?: unknown }).type === 'chunk'
    ) {
      const parsedChunk = ComputerDirectStreamChunkMessageSchema.safeParse(decoded);
      if (!parsedChunk.success) {
        logger.debug(
          `[COMPUTER WEBRTC] Dropped invalid chunk message from peer ${peer.peerId}`,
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
          `[COMPUTER WEBRTC] Dropped malformed reassembled JSON from peer ${peer.peerId}`,
          error,
        );
        return;
      }
      this.parseAndDispatchClientMessage(peer, innerDecoded);
      return;
    }

    this.parseAndDispatchClientMessage(peer, decoded);
  }

  private ingestChunk(
    peer: WebRtcPeerState,
    chunk: ComputerDirectStreamChunkMessage,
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

  private parseAndDispatchClientMessage(peer: WebRtcPeerState, decoded: unknown): void {
    const parsed = ComputerDirectStreamClientMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      logger.debug(
        `[COMPUTER WEBRTC] Dropped invalid client message from peer ${peer.peerId}`,
        parsed.error.message,
      );
      return;
    }
    this.handleClientMessage(peer, parsed.data);
  }

  private handleClientMessage(
    peer: WebRtcPeerState,
    message: ComputerDirectStreamClientMessage,
  ): void {
    switch (message.type) {
      case 'subscribe': {
        const targetKey = message.targetKey.trim();
        const target = message.target ?? parseComputerStreamTargetKey(targetKey);
        if (!target) {
          if (peer.dataChannel) {
            const ack: ComputerDirectStreamServerMessage = {
              type: 'subscribed',
              targetKey,
              ok: false,
              error: 'invalid_target',
            };
            this.sendJson(peer.dataChannel, ack);
          }
          return;
        }
        const quality = message.quality ?? DEFAULT_COMPUTER_QUALITY;

        let peersForTarget = this.subscribersByTarget.get(targetKey);
        if (!peersForTarget) {
          peersForTarget = new Set<WebRtcPeerState>();
          this.subscribersByTarget.set(targetKey, peersForTarget);
        }
        peersForTarget.add(peer);
        peer.subscribedTargets.set(targetKey, { target, quality });

        if (peer.dataChannel) {
          const ack: ComputerDirectStreamServerMessage = {
            type: 'subscribed',
            targetKey,
            ok: true,
            quality,
          };
          this.sendJson(peer.dataChannel, ack);
        }

        try {
          this.onDirectDemandChange(
            targetKey,
            peersForTarget.size,
            true,
            target,
            quality,
          );
        } catch (error) {
          logger.debug('[COMPUTER WEBRTC] Failed to notify subscribe demand', error);
        }
        return;
      }

      case 'unsubscribe': {
        this.removeSubscription(peer, message.targetKey);
        return;
      }

      case 'input': {
        try {
          this.onEncryptedInput({
            targetKey: message.targetKey,
            payload: message.payload,
          });
        } catch (error) {
          logger.debug('[COMPUTER WEBRTC] Failed to dispatch encrypted input', error);
        }
        return;
      }

      case 'ping': {
        if (peer.dataChannel) {
          const pong: ComputerDirectStreamServerMessage = {
            type: 'pong',
            ts: message.ts,
          };
          this.sendJson(peer.dataChannel, pong);
        }
        return;
      }
    }
  }

  private removeSubscription(peer: WebRtcPeerState, rawTargetKey: string): void {
    const targetKey = rawTargetKey.trim();
    const metadata = peer.subscribedTargets.get(targetKey);
    const peersForTarget = this.subscribersByTarget.get(targetKey);
    if (!peersForTarget || !peersForTarget.delete(peer)) {
      return;
    }
    const remaining = peersForTarget.size;
    if (remaining === 0) {
      this.subscribersByTarget.delete(targetKey);
    }
    peer.subscribedTargets.delete(targetKey);

    try {
      this.onDirectDemandChange(
        targetKey,
        remaining,
        false,
        metadata?.target,
        metadata?.quality,
      );
    } catch (error) {
      logger.debug('[COMPUTER WEBRTC] Failed to notify unsubscribe demand', error);
    }
  }

  private sendSerialized(
    dc: WebRtcDataChannelLike,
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
          `[COMPUTER WEBRTC] Dropping oversized payload (${parts.length} chunks > max ${MAX_CHUNK_COUNT})`,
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
        const chunkMessage: ComputerDirectStreamChunkMessage = {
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
      logger.debug('[COMPUTER WEBRTC] Failed to send DataChannel message', error);
      return false;
    }
  }

  private detachPeerSync(peer: WebRtcPeerState): void {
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

    const subscribed = Array.from(peer.subscribedTargets.entries());
    peer.subscribedTargets.clear();

    for (const [targetKey, metadata] of subscribed) {
      const peersForTarget = this.subscribersByTarget.get(targetKey);
      if (!peersForTarget || !peersForTarget.delete(peer)) {
        continue;
      }
      const remaining = peersForTarget.size;
      if (remaining === 0) {
        this.subscribersByTarget.delete(targetKey);
      }
      try {
        this.onDirectDemandChange(
          targetKey,
          remaining,
          false,
          metadata.target,
          metadata.quality,
        );
      } catch (error) {
        logger.debug('[COMPUTER WEBRTC] Failed to notify peer close demand', error);
      }
    }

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

  private async closePeerConnectionQuietly(pc: WebRtcPeerConnectionLike): Promise<void> {
    try {
      await pc.close();
    } catch {
      // Ignore PeerConnection close errors during teardown.
    }
  }

  private buildSignal(
    peerId: string,
    signal: ComputerRtcSignalPayload,
    targetKey?: string,
  ): ComputerRtcDaemonSignal {
    const trimmed = targetKey?.trim();
    if (trimmed) {
      return { peerId, targetKey: trimmed, signal };
    }
    return { peerId, signal };
  }

  private emitSignal(
    peerId: string,
    signal: ComputerRtcSignalPayload,
    targetKey?: string,
  ): void {
    this.emitEnvelope(this.buildSignal(peerId, signal, targetKey));
  }

  private emitEnvelope(envelope: ComputerRtcDaemonSignal): void {
    try {
      this.onSendSignal(envelope);
    } catch (error) {
      logger.debug('[COMPUTER WEBRTC] Failed to emit outbound WebRTC signal', error);
    }
  }
}
