/**
 * LAN / loopback E2EE WebSocket server for low-latency desktop computer streaming.
 *
 * Keeps computer video frames and normalized input events on the local network when the
 * viewer can reach the daemon directly, eliminating cloud relay RTT and upload bandwidth
 * while preserving the exact same machine-key E2EE encryption used over the relay.
 */

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  COMPUTER_DIRECT_WS_PATH,
  ComputerDirectStreamClientMessageSchema,
  DEFAULT_COMPUTER_QUALITY,
  encodeComputerStreamTargetKey,
  parseComputerStreamTargetKey,
  type ComputerDirectStreamClientMessage,
  type ComputerDirectStreamEndpoint,
  type ComputerDirectStreamServerMessage,
  type ComputerRelayedFrame,
  type ComputerStreamDemand,
  type ComputerStreamQualityPreset,
  type ComputerStreamTarget,
} from 'happy-wire';
import { logger } from '@/ui/logger';
import { timingSafeTokenMatches } from '@/emulator/directStreamServer';

export { timingSafeTokenMatches };

const DEFAULT_DIRECT_HOST = '0.0.0.0';
const DEFAULT_DIRECT_PORT = 0;
const DIRECT_STREAM_PROTOCOL_VERSION = 1;
const DEFAULT_DIRECT_SOCKET_HIGH_WATER_BYTES = 2 * 1024 * 1024;

export const COMPUTER_DIRECT_HOST_ENV = 'HAPPY_COMPUTER_DIRECT_HOST';
export const COMPUTER_DIRECT_PORT_ENV = 'HAPPY_COMPUTER_DIRECT_PORT';
export const COMPUTER_DIRECT_DISABLED_ENV = 'HAPPY_COMPUTER_DIRECT_DISABLED';

export interface ComputerDirectStreamServerOptions {
  /** Called whenever the direct WebSocket subscriber count changes for a stream target. */
  onDirectDemandChange: (
    targetKey: string,
    directSubscriberCount: number,
    requestKeyFrame: boolean,
    target?: ComputerStreamTarget,
    quality?: ComputerStreamQualityPreset,
  ) => void;
  /** Called when a direct client sends an E2EE-encrypted input event. */
  onEncryptedInput: (input: { targetKey: string; payload: string }) => void;
  /** Optional host override (defaults to `HAPPY_COMPUTER_DIRECT_HOST` or `0.0.0.0`). */
  host?: string;
  /** Optional port override (defaults to `HAPPY_COMPUTER_DIRECT_PORT` or `0`). */
  port?: number;
  /** Optional auth token override (defaults to 32 random hex bytes). */
  token?: string;
  /** Optional environment override for deterministic testing. */
  env?: NodeJS.ProcessEnv;
  /** Optional network interface enumerator override for deterministic testing. */
  getNetworkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Per-socket write buffer threshold above which non-critical frames are skipped. */
  highWaterBytes?: number;
}

export interface ComputerTargetDemandCounts {
  relayCount: number;
  directCount: number;
  totalCount: number;
}

export interface ComputerStreamDemandCoordinatorOptions {
  /** Invoked whenever merged viewer demand (`relayCount + directCount`) changes for a target. */
  onMergedDemand: (demand: ComputerStreamDemand, counts: ComputerTargetDemandCounts) => void;
}

interface SubscriptionMetadata {
  target: ComputerStreamTarget;
  quality: ComputerStreamQualityPreset;
}

export function isComputerDirectStreamDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[COMPUTER_DIRECT_DISABLED_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number.parseInt(part, 10);
    if (num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function classifyIpv4Priority(address: string): number | null {
  const octets = parseIpv4Octets(address);
  if (!octets) {
    return null;
  }
  const [a, b] = octets;
  // Exclude unspecified, loopback (handled explicitly), and link-local (169.254.0.0/16).
  if (a === 0 || a === 127 || (a === 169 && b === 254)) {
    return null;
  }
  // Prefer RFC1918 private LAN ranges first.
  if (a === 192 && b === 168) {
    return 0;
  }
  if (a === 10) {
    return 1;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return 2;
  }
  return 3;
}

export function collectDirectStreamUrls(
  port: number,
  listenHost: string = DEFAULT_DIRECT_HOST,
  getInterfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces,
): string[] {
  const normalizedHost = listenHost.trim();
  const urls: string[] = [];
  const seen = new Set<string>();

  const pushIp = (ip: string): void => {
    if (!seen.has(ip)) {
      seen.add(ip);
      urls.push(`ws://${ip}:${port}${COMPUTER_DIRECT_WS_PATH}`);
    }
  };

  if (normalizedHost === '127.0.0.1' || normalizedHost.toLowerCase() === 'localhost') {
    pushIp('127.0.0.1');
    return urls;
  }

  if (
    normalizedHost &&
    normalizedHost !== '0.0.0.0' &&
    normalizedHost !== '::' &&
    normalizedHost !== '::0'
  ) {
    const formatted =
      normalizedHost.includes(':') && !normalizedHost.startsWith('[')
        ? `[${normalizedHost}]`
        : normalizedHost;
    pushIp(formatted);
    return urls;
  }

  // Always include loopback first for same-machine direct connections.
  pushIp('127.0.0.1');

  const candidates: Array<{ ip: string; priority: number }> = [];
  const ifaces = getInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) {
      continue;
    }
    for (const info of entries) {
      const family = info.family as string | number;
      if (info.internal || (family !== 'IPv4' && family !== 4)) {
        continue;
      }
      const priority = classifyIpv4Priority(info.address);
      if (priority !== null) {
        candidates.push({ ip: info.address, priority });
      }
    }
  }

  candidates.sort((left, right) => left.priority - right.priority);
  for (const candidate of candidates) {
    pushIp(candidate.ip);
  }

  return urls;
}

function parseUpgradeUrl(request: IncomingMessage): URL | null {
  try {
    return new URL(request.url ?? '', 'http://127.0.0.1');
  } catch {
    return null;
  }
}

function resolveListenConfig(
  options: Pick<ComputerDirectStreamServerOptions, 'host' | 'port' | 'env'>,
): { host: string; port: number } {
  const env = options.env ?? process.env;
  const host =
    options.host?.trim() || env[COMPUTER_DIRECT_HOST_ENV]?.trim() || DEFAULT_DIRECT_HOST;

  let port = options.port;
  if (port === undefined) {
    const rawPort = env[COMPUTER_DIRECT_PORT_ENV]?.trim();
    if (rawPort) {
      const parsed = Number.parseInt(rawPort, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        port = parsed;
      }
    }
  }
  return {
    host,
    port: port ?? DEFAULT_DIRECT_PORT,
  };
}

/**
 * Merges viewer demand from the cloud relay (`relayCount`) and LAN/loopback direct
 * WebSocket clients (`directCount`) into a single `viewerCount` per stream target.
 */
export class ComputerStreamDemandCoordinator {
  private readonly relayCounts = new Map<string, number>();
  private readonly directCounts = new Map<string, number>();
  private readonly metadata = new Map<string, SubscriptionMetadata>();
  private readonly onMergedDemand: (
    demand: ComputerStreamDemand,
    counts: ComputerTargetDemandCounts,
  ) => void;

  constructor(options: ComputerStreamDemandCoordinatorOptions) {
    this.onMergedDemand = options.onMergedDemand;
  }

  updateRelayDemand(demand: ComputerStreamDemand): ComputerTargetDemandCounts {
    const targetKey =
      demand.targetKey?.trim() || encodeComputerStreamTargetKey(demand.target);
    if (!targetKey) {
      return { relayCount: 0, directCount: 0, totalCount: 0 };
    }
    const relayCount = Math.max(0, Math.floor(demand.viewerCount));
    if (relayCount === 0) {
      this.relayCounts.delete(targetKey);
    } else {
      this.relayCounts.set(targetKey, relayCount);
    }
    this.metadata.set(targetKey, {
      target: demand.target,
      quality: demand.quality,
    });
    return this.emitMerged(targetKey, demand.requestKeyFrame === true);
  }

  updateDirectDemand(
    targetKey: string,
    directSubscriberCount: number,
    requestKeyFrame = false,
    target?: ComputerStreamTarget,
    quality?: ComputerStreamQualityPreset,
  ): ComputerTargetDemandCounts {
    const trimmed = targetKey.trim();
    if (!trimmed) {
      return { relayCount: 0, directCount: 0, totalCount: 0 };
    }
    const directCount = Math.max(0, Math.floor(directSubscriberCount));
    if (directCount === 0) {
      this.directCounts.delete(trimmed);
    } else {
      this.directCounts.set(trimmed, directCount);
    }

    const existing = this.metadata.get(trimmed);
    const resolvedTarget =
      target ?? existing?.target ?? parseComputerStreamTargetKey(trimmed) ?? undefined;
    const resolvedQuality =
      quality ?? existing?.quality ?? DEFAULT_COMPUTER_QUALITY;
    if (resolvedTarget) {
      this.metadata.set(trimmed, {
        target: resolvedTarget,
        quality: resolvedQuality,
      });
    }

    return this.emitMerged(trimmed, requestKeyFrame);
  }

  /**
   * Resets only cloud-relay demand (e.g. when the machine's Socket.IO connection drops),
   * keeping active LAN/loopback direct streams running uninterrupted.
   */
  resetRelayDemand(): void {
    if (this.relayCounts.size === 0) {
      return;
    }
    const affected = Array.from(this.relayCounts.keys());
    this.relayCounts.clear();
    for (const targetKey of affected) {
      this.emitMerged(targetKey, false);
    }
  }

  resetDirectDemand(): void {
    if (this.directCounts.size === 0) {
      return;
    }
    const affected = Array.from(this.directCounts.keys());
    this.directCounts.clear();
    for (const targetKey of affected) {
      this.emitMerged(targetKey, false);
    }
  }

  getCounts(targetKey: string): ComputerTargetDemandCounts {
    const trimmed = targetKey.trim();
    const relayCount = this.relayCounts.get(trimmed) ?? 0;
    const directCount = this.directCounts.get(trimmed) ?? 0;
    return {
      relayCount,
      directCount,
      totalCount: relayCount + directCount,
    };
  }

  getRelayCount(targetKey: string): number {
    return this.relayCounts.get(targetKey.trim()) ?? 0;
  }

  hasAnyRelayDemand(): boolean {
    return this.relayCounts.size > 0;
  }

  private emitMerged(
    targetKey: string,
    requestKeyFrame: boolean,
  ): ComputerTargetDemandCounts {
    const counts = this.getCounts(targetKey);
    const meta = this.metadata.get(targetKey);
    if (!meta) {
      return counts;
    }
    this.onMergedDemand(
      {
        target: meta.target,
        quality: meta.quality,
        viewerCount: counts.totalCount,
        targetKey,
        ...(requestKeyFrame && counts.totalCount > 0 ? { requestKeyFrame: true } : {}),
      },
      counts,
    );
    return counts;
  }
}

/**
 * Independent HTTP + WebSocket server that serves E2EE computer video frames and
 * accepts E2EE computer input events directly over LAN or loopback.
 */
export class ComputerDirectStreamServer {
  private readonly onDirectDemandChange: ComputerDirectStreamServerOptions['onDirectDemandChange'];
  private readonly onEncryptedInput: ComputerDirectStreamServerOptions['onEncryptedInput'];
  private readonly listenHost: string;
  private readonly listenPort: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly getNetworkInterfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  private readonly highWaterBytes: number;
  private readonly token: string;

  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort: number | null = null;
  private readonly subscribersByTarget = new Map<string, Set<WebSocket>>();
  private readonly subscriptionsBySocket = new Map<
    WebSocket,
    Map<string, SubscriptionMetadata>
  >();

  constructor(options: ComputerDirectStreamServerOptions) {
    this.onDirectDemandChange = options.onDirectDemandChange;
    this.onEncryptedInput = options.onEncryptedInput;
    this.env = options.env ?? process.env;
    const listen = resolveListenConfig(options);
    this.listenHost = listen.host;
    this.listenPort = listen.port;
    this.getNetworkInterfaces = options.getNetworkInterfaces ?? networkInterfaces;
    this.highWaterBytes = Math.max(
      1,
      options.highWaterBytes ?? DEFAULT_DIRECT_SOCKET_HIGH_WATER_BYTES,
    );
    this.token = options.token?.trim() || randomBytes(32).toString('hex');
  }

  getToken(): string {
    return this.token;
  }

  getPort(): number | null {
    return this.boundPort;
  }

  getDirectSubscriberCount(targetKey: string): number {
    return this.subscribersByTarget.get(targetKey.trim())?.size ?? 0;
  }

  getEndpoint(): ComputerDirectStreamEndpoint | undefined {
    if (this.boundPort === null) {
      return undefined;
    }
    return {
      urls: collectDirectStreamUrls(
        this.boundPort,
        this.listenHost,
        this.getNetworkInterfaces,
      ),
      token: this.token,
      version: DIRECT_STREAM_PROTOCOL_VERSION,
    };
  }

  async start(): Promise<ComputerDirectStreamEndpoint | null> {
    if (this.httpServer) {
      return this.getEndpoint() ?? null;
    }
    if (isComputerDirectStreamDisabled(this.env)) {
      logger.debug('[COMPUTER DIRECT] Direct stream server disabled via environment');
      return null;
    }

    const wss = new WebSocketServer({ noServer: true });
    const httpServer = createServer((_req, res) => {
      res.statusCode = 404;
      res.setHeader('Connection', 'close');
      res.end();
    });

    wss.on('connection', (socket) => {
      logger.debug('[COMPUTER DIRECT] Client connected');
      socket.on('message', (data) => {
        this.handleRawMessage(socket, data);
      });
      socket.on('close', () => {
        this.cleanupSocketSubscriptions(socket);
      });
      socket.on('error', (error) => {
        logger.debug('[COMPUTER DIRECT] Client socket error', error);
      });
    });

    httpServer.on('upgrade', (request: IncomingMessage, stream: Duplex, head: Buffer) => {
      const parsed = parseUpgradeUrl(request);
      const tokenParam = parsed?.searchParams.get('token') ?? '';
      if (
        !parsed ||
        parsed.pathname !== COMPUTER_DIRECT_WS_PATH ||
        !timingSafeTokenMatches(tokenParam, this.token)
      ) {
        stream.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        stream.destroy();
        return;
      }
      wss.handleUpgrade(request, stream, head, (socket) => {
        wss.emit('connection', socket, request);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        httpServer.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(this.listenPort, this.listenHost);
    });

    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      wss.close();
      httpServer.close();
      throw new Error('Failed to determine bound port for computer direct stream server');
    }

    this.httpServer = httpServer;
    this.wss = wss;
    this.boundPort = address.port;

    const endpoint = this.getEndpoint();
    logger.debug(
      `[COMPUTER DIRECT] Listening on ${this.listenHost}:${this.boundPort} (${endpoint?.urls.length ?? 0} candidate URLs)`,
    );
    return endpoint ?? null;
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
    let delivered = false;

    for (const socket of subscribers) {
      if (socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (!isCritical && socket.bufferedAmount > this.highWaterBytes) {
        continue;
      }
      if (serialized === null) {
        const message: ComputerDirectStreamServerMessage = { type: 'frame', frame };
        serialized = JSON.stringify(message);
      }
      try {
        socket.send(serialized);
        delivered = true;
      } catch (error) {
        logger.debug('[COMPUTER DIRECT] Failed to send frame to client', error);
      }
    }

    return delivered;
  }

  async stop(): Promise<void> {
    const httpServer = this.httpServer;
    const wss = this.wss;
    this.httpServer = null;
    this.wss = null;
    this.boundPort = null;

    const activeTargets = new Map<string, SubscriptionMetadata>();
    for (const socketSubs of this.subscriptionsBySocket.values()) {
      for (const [targetKey, metadata] of socketSubs) {
        if (!activeTargets.has(targetKey)) {
          activeTargets.set(targetKey, metadata);
        }
      }
    }
    this.subscribersByTarget.clear();
    this.subscriptionsBySocket.clear();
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
        logger.debug('[COMPUTER DIRECT] Failed to notify demand reset on stop', error);
      }
    }

    if (wss) {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // Ignore errors during forced socket termination.
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (httpServer) {
      httpServer.removeAllListeners('upgrade');
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  }

  private send(socket: WebSocket, message: ComputerDirectStreamServerMessage): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      socket.send(JSON.stringify(message));
    } catch (error) {
      logger.debug('[COMPUTER DIRECT] Failed to send message to client', error);
    }
  }

  private handleRawMessage(socket: WebSocket, data: WebSocket.RawData): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(data.toString());
    } catch (error) {
      logger.debug('[COMPUTER DIRECT] Dropped malformed JSON message', error);
      return;
    }

    const parsed = ComputerDirectStreamClientMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      logger.debug('[COMPUTER DIRECT] Dropped invalid client message', parsed.error.message);
      return;
    }

    this.handleClientMessage(socket, parsed.data);
  }

  private handleClientMessage(
    socket: WebSocket,
    message: ComputerDirectStreamClientMessage,
  ): void {
    switch (message.type) {
      case 'subscribe': {
        const targetKey = message.targetKey.trim();
        const target = message.target ?? parseComputerStreamTargetKey(targetKey);
        if (!target) {
          this.send(socket, {
            type: 'subscribed',
            targetKey,
            ok: false,
            error: 'invalid_target',
          });
          return;
        }
        const quality = message.quality ?? DEFAULT_COMPUTER_QUALITY;

        let sockets = this.subscribersByTarget.get(targetKey);
        if (!sockets) {
          sockets = new Set<WebSocket>();
          this.subscribersByTarget.set(targetKey, sockets);
        }
        sockets.add(socket);

        let socketSubs = this.subscriptionsBySocket.get(socket);
        if (!socketSubs) {
          socketSubs = new Map<string, SubscriptionMetadata>();
          this.subscriptionsBySocket.set(socket, socketSubs);
        }
        socketSubs.set(targetKey, { target, quality });

        this.send(socket, {
          type: 'subscribed',
          targetKey,
          ok: true,
          quality,
        });
        try {
          this.onDirectDemandChange(
            targetKey,
            sockets.size,
            true,
            target,
            quality,
          );
        } catch (error) {
          logger.debug('[COMPUTER DIRECT] Failed to notify subscribe demand', error);
        }
        return;
      }

      case 'unsubscribe': {
        this.removeSubscription(socket, message.targetKey);
        return;
      }

      case 'input': {
        try {
          this.onEncryptedInput({
            targetKey: message.targetKey,
            payload: message.payload,
          });
        } catch (error) {
          logger.debug('[COMPUTER DIRECT] Failed to dispatch encrypted input', error);
        }
        return;
      }

      case 'ping': {
        this.send(socket, { type: 'pong', ts: message.ts });
        return;
      }
    }
  }

  private removeSubscription(socket: WebSocket, rawTargetKey: string): void {
    const targetKey = rawTargetKey.trim();
    const socketSubs = this.subscriptionsBySocket.get(socket);
    const metadata = socketSubs?.get(targetKey);
    const sockets = this.subscribersByTarget.get(targetKey);
    if (!sockets || !sockets.delete(socket)) {
      if (socketSubs && metadata) {
        socketSubs.delete(targetKey);
        if (socketSubs.size === 0) {
          this.subscriptionsBySocket.delete(socket);
        }
      }
      return;
    }
    const remaining = sockets.size;
    if (remaining === 0) {
      this.subscribersByTarget.delete(targetKey);
    }

    if (socketSubs && metadata) {
      socketSubs.delete(targetKey);
      if (socketSubs.size === 0) {
        this.subscriptionsBySocket.delete(socket);
      }
    }

    try {
      this.onDirectDemandChange(
        targetKey,
        remaining,
        false,
        metadata?.target,
        metadata?.quality,
      );
    } catch (error) {
      logger.debug('[COMPUTER DIRECT] Failed to notify unsubscribe demand', error);
    }
  }

  private cleanupSocketSubscriptions(socket: WebSocket): void {
    const socketSubs = this.subscriptionsBySocket.get(socket);
    if (!socketSubs || socketSubs.size === 0) {
      return;
    }
    const entries = Array.from(socketSubs.entries());
    this.subscriptionsBySocket.delete(socket);

    for (const [targetKey, metadata] of entries) {
      const sockets = this.subscribersByTarget.get(targetKey);
      if (!sockets || !sockets.delete(socket)) {
        continue;
      }
      const remaining = sockets.size;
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
        logger.debug('[COMPUTER DIRECT] Failed to notify close demand', error);
      }
    }
  }
}
