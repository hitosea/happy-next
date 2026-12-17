/**
 * LAN / loopback E2EE WebSocket server for low-latency mobile emulator streaming.
 *
 * Keeps video frames and touch/key input on the local network when the viewer
 * can reach the daemon directly, eliminating cloud relay RTT and upload
 * bandwidth while preserving the exact same machine-key E2EE encryption used
 * over the relay.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  EMULATOR_DIRECT_WS_PATH,
  EmulatorDirectStreamClientMessageSchema,
  type EmulatorDirectStreamClientMessage,
  type EmulatorDirectStreamEndpoint,
  type EmulatorDirectStreamServerMessage,
  type EmulatorRelayedFrame,
  type EmulatorStreamDemand,
} from 'happy-wire';
import { logger } from '@/ui/logger';

const DEFAULT_DIRECT_HOST = '0.0.0.0';
const DEFAULT_DIRECT_PORT = 0;
const DIRECT_STREAM_PROTOCOL_VERSION = 1;
const DEFAULT_DIRECT_SOCKET_HIGH_WATER_BYTES = 2 * 1024 * 1024;

export const EMULATOR_DIRECT_HOST_ENV = 'HAPPY_EMULATOR_DIRECT_HOST';
export const EMULATOR_DIRECT_PORT_ENV = 'HAPPY_EMULATOR_DIRECT_PORT';
export const EMULATOR_DIRECT_DISABLED_ENV = 'HAPPY_EMULATOR_DIRECT_DISABLED';

export interface EmulatorDirectStreamServerOptions {
  /** Called whenever the direct WebSocket subscriber count changes for a device. */
  onDirectDemandChange: (
    deviceId: string,
    directSubscriberCount: number,
    requestKeyFrame: boolean,
  ) => void;
  /** Called when a direct client sends an E2EE-encrypted input event. */
  onEncryptedInput: (input: { deviceId: string; payload: string }) => void;
  /** Optional host override (defaults to `HAPPY_EMULATOR_DIRECT_HOST` or `0.0.0.0`). */
  host?: string;
  /** Optional port override (defaults to `HAPPY_EMULATOR_DIRECT_PORT` or `0`). */
  port?: number;
  /** Optional auth token override (defaults to 32 random hex bytes). */
  token?: string;
  /** Optional environment override for deterministic testing. */
  env?: NodeJS.ProcessEnv;
  /** Optional network interface enumerator override for deterministic testing. */
  getNetworkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Per-socket write buffer threshold above which non-config/non-keyFrame frames are skipped. */
  highWaterBytes?: number;
}

export interface EmulatorDeviceDemandCounts {
  relayCount: number;
  directCount: number;
  totalCount: number;
}

export interface EmulatorStreamDemandCoordinatorOptions {
  /** Invoked whenever merged viewer demand (`relayCount + directCount`) changes for a device. */
  onMergedDemand: (demand: EmulatorStreamDemand, counts: EmulatorDeviceDemandCounts) => void;
}

export function isEmulatorDirectStreamDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[EMULATOR_DIRECT_DISABLED_ENV]?.trim().toLowerCase();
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
      urls.push(`ws://${ip}:${port}${EMULATOR_DIRECT_WS_PATH}`);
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

function tokenMatches(actualToken: string, expectedToken: string): boolean {
  const expected = Buffer.from(expectedToken, 'utf8');
  const actual = Buffer.from(actualToken, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function resolveListenConfig(
  options: Pick<EmulatorDirectStreamServerOptions, 'host' | 'port' | 'env'>,
): { host: string; port: number } {
  const env = options.env ?? process.env;
  const host = options.host?.trim() || env[EMULATOR_DIRECT_HOST_ENV]?.trim() || DEFAULT_DIRECT_HOST;

  let port = options.port;
  if (port === undefined) {
    const rawPort = env[EMULATOR_DIRECT_PORT_ENV]?.trim();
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
 * WebSocket clients (`directCount`) into a single `totalCount` for `EmulatorStreamBridge`.
 */
export class EmulatorStreamDemandCoordinator {
  private readonly relayCounts = new Map<string, number>();
  private readonly directCounts = new Map<string, number>();
  private readonly onMergedDemand: (
    demand: EmulatorStreamDemand,
    counts: EmulatorDeviceDemandCounts,
  ) => void;

  constructor(options: EmulatorStreamDemandCoordinatorOptions) {
    this.onMergedDemand = options.onMergedDemand;
  }

  updateRelayDemand(demand: EmulatorStreamDemand): EmulatorDeviceDemandCounts {
    const deviceId = demand.deviceId.trim();
    if (!deviceId) {
      return { relayCount: 0, directCount: 0, totalCount: 0 };
    }
    const relayCount = Math.max(0, Math.floor(demand.subscriberCount));
    if (relayCount === 0) {
      this.relayCounts.delete(deviceId);
    } else {
      this.relayCounts.set(deviceId, relayCount);
    }
    return this.emitMerged(deviceId, demand.requestKeyFrame === true);
  }

  updateDirectDemand(
    deviceId: string,
    directSubscriberCount: number,
    requestKeyFrame = false,
  ): EmulatorDeviceDemandCounts {
    const trimmed = deviceId.trim();
    if (!trimmed) {
      return { relayCount: 0, directCount: 0, totalCount: 0 };
    }
    const directCount = Math.max(0, Math.floor(directSubscriberCount));
    if (directCount === 0) {
      this.directCounts.delete(trimmed);
    } else {
      this.directCounts.set(trimmed, directCount);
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
    for (const deviceId of affected) {
      this.emitMerged(deviceId, false);
    }
  }

  resetDirectDemand(): void {
    if (this.directCounts.size === 0) {
      return;
    }
    const affected = Array.from(this.directCounts.keys());
    this.directCounts.clear();
    for (const deviceId of affected) {
      this.emitMerged(deviceId, false);
    }
  }

  getCounts(deviceId: string): EmulatorDeviceDemandCounts {
    const trimmed = deviceId.trim();
    const relayCount = this.relayCounts.get(trimmed) ?? 0;
    const directCount = this.directCounts.get(trimmed) ?? 0;
    return {
      relayCount,
      directCount,
      totalCount: relayCount + directCount,
    };
  }

  getRelayCount(deviceId: string): number {
    return this.relayCounts.get(deviceId.trim()) ?? 0;
  }

  getDirectCount(deviceId: string): number {
    return this.directCounts.get(deviceId.trim()) ?? 0;
  }

  hasAnyRelayDemand(): boolean {
    return this.relayCounts.size > 0;
  }

  hasAnyDirectDemand(): boolean {
    return this.directCounts.size > 0;
  }

  private emitMerged(deviceId: string, requestKeyFrame: boolean): EmulatorDeviceDemandCounts {
    const counts = this.getCounts(deviceId);
    this.onMergedDemand(
      {
        deviceId,
        subscriberCount: counts.totalCount,
        ...(requestKeyFrame && counts.totalCount > 0 ? { requestKeyFrame: true } : {}),
      },
      counts,
    );
    return counts;
  }
}

/**
 * Independent HTTP + WebSocket server that serves E2EE emulator video frames and
 * accepts E2EE emulator input events directly over LAN or loopback.
 */
export class EmulatorDirectStreamServer {
  private readonly onDirectDemandChange: EmulatorDirectStreamServerOptions['onDirectDemandChange'];
  private readonly onEncryptedInput: EmulatorDirectStreamServerOptions['onEncryptedInput'];
  private readonly listenHost: string;
  private readonly listenPort: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly getNetworkInterfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  private readonly highWaterBytes: number;
  private readonly token: string;

  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort: number | null = null;
  private readonly subscribersByDevice = new Map<string, Set<WebSocket>>();
  private readonly devicesBySocket = new Map<WebSocket, Set<string>>();

  constructor(options: EmulatorDirectStreamServerOptions) {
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

  getDirectSubscriberCount(deviceId: string): number {
    return this.subscribersByDevice.get(deviceId.trim())?.size ?? 0;
  }

  getEndpoint(): EmulatorDirectStreamEndpoint | undefined {
    if (this.boundPort === null) {
      return undefined;
    }
    return {
      urls: collectDirectStreamUrls(this.boundPort, this.listenHost, this.getNetworkInterfaces),
      token: this.token,
      version: DIRECT_STREAM_PROTOCOL_VERSION,
    };
  }

  async start(): Promise<EmulatorDirectStreamEndpoint | null> {
    if (this.httpServer) {
      return this.getEndpoint() ?? null;
    }
    if (isEmulatorDirectStreamDisabled(this.env)) {
      logger.debug('[EMULATOR DIRECT] Direct stream server disabled via environment');
      return null;
    }

    const wss = new WebSocketServer({ noServer: true });
    const httpServer = createServer((_req, res) => {
      res.statusCode = 404;
      res.setHeader('Connection', 'close');
      res.end();
    });

    wss.on('connection', (socket) => {
      logger.debug('[EMULATOR DIRECT] Client connected');
      socket.on('message', (data) => {
        this.handleRawMessage(socket, data);
      });
      socket.on('close', () => {
        this.cleanupSocketSubscriptions(socket);
      });
      socket.on('error', (error) => {
        logger.debug('[EMULATOR DIRECT] Client socket error', error);
      });
    });

    httpServer.on('upgrade', (request: IncomingMessage, stream: Duplex, head: Buffer) => {
      const parsed = parseUpgradeUrl(request);
      const tokenParam = parsed?.searchParams.get('token') ?? '';
      if (
        !parsed ||
        parsed.pathname !== EMULATOR_DIRECT_WS_PATH ||
        !tokenMatches(tokenParam, this.token)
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
      throw new Error('Failed to determine bound port for emulator direct stream server');
    }

    this.httpServer = httpServer;
    this.wss = wss;
    this.boundPort = address.port;

    const endpoint = this.getEndpoint();
    logger.debug(
      `[EMULATOR DIRECT] Listening on ${this.listenHost}:${this.boundPort} (${endpoint?.urls.length ?? 0} candidate URLs)`,
    );
    return endpoint ?? null;
  }

  broadcastFrame(frame: EmulatorRelayedFrame): boolean {
    const subscribers = this.subscribersByDevice.get(frame.deviceId);
    if (!subscribers || subscribers.size === 0) {
      return false;
    }

    const isStatePacket = frame.config === undefined && frame.keyFrame === undefined;
    // MJPEG frames are independent images and safe to drop under backpressure to avoid latency buildup.
    const isMjpegFrame = frame.codec === 'mjpeg' && frame.keyFrame === true;
    const isCritical =
      isStatePacket ||
      (!isMjpegFrame && (frame.config === true || frame.keyFrame === true));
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
        const message: EmulatorDirectStreamServerMessage = { type: 'frame', frame };
        serialized = JSON.stringify(message);
      }
      try {
        socket.send(serialized);
        delivered = true;
      } catch (error) {
        logger.debug('[EMULATOR DIRECT] Failed to send frame to client', error);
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

    const activeDevices = Array.from(this.subscribersByDevice.keys());
    this.subscribersByDevice.clear();
    this.devicesBySocket.clear();
    for (const deviceId of activeDevices) {
      try {
        this.onDirectDemandChange(deviceId, 0, false);
      } catch (error) {
        logger.debug('[EMULATOR DIRECT] Failed to notify demand reset on stop', error);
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

  private send(socket: WebSocket, message: EmulatorDirectStreamServerMessage): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      socket.send(JSON.stringify(message));
    } catch (error) {
      logger.debug('[EMULATOR DIRECT] Failed to send message to client', error);
    }
  }

  private handleRawMessage(socket: WebSocket, data: WebSocket.RawData): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(data.toString());
    } catch (error) {
      logger.debug('[EMULATOR DIRECT] Dropped malformed JSON message', error);
      return;
    }

    const parsed = EmulatorDirectStreamClientMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      logger.debug('[EMULATOR DIRECT] Dropped invalid client message', parsed.error.message);
      return;
    }

    this.handleClientMessage(socket, parsed.data);
  }

  private handleClientMessage(socket: WebSocket, message: EmulatorDirectStreamClientMessage): void {
    switch (message.type) {
      case 'subscribe': {
        const deviceId = message.deviceId;
        let sockets = this.subscribersByDevice.get(deviceId);
        if (!sockets) {
          sockets = new Set<WebSocket>();
          this.subscribersByDevice.set(deviceId, sockets);
        }
        sockets.add(socket);

        let socketDevices = this.devicesBySocket.get(socket);
        if (!socketDevices) {
          socketDevices = new Set<string>();
          this.devicesBySocket.set(socket, socketDevices);
        }
        socketDevices.add(deviceId);

        this.send(socket, { type: 'subscribed', deviceId, ok: true });
        try {
          this.onDirectDemandChange(deviceId, sockets.size, true);
        } catch (error) {
          logger.debug('[EMULATOR DIRECT] Failed to notify subscribe demand', error);
        }
        return;
      }

      case 'unsubscribe': {
        this.removeSubscription(socket, message.deviceId);
        return;
      }

      case 'input': {
        try {
          this.onEncryptedInput({
            deviceId: message.deviceId,
            payload: message.payload,
          });
        } catch (error) {
          logger.debug('[EMULATOR DIRECT] Failed to dispatch encrypted input', error);
        }
        return;
      }

      case 'ping': {
        this.send(socket, { type: 'pong', ts: message.ts });
        return;
      }
    }
  }

  private removeSubscription(socket: WebSocket, deviceId: string): void {
    const sockets = this.subscribersByDevice.get(deviceId);
    if (!sockets || !sockets.delete(socket)) {
      return;
    }
    const remaining = sockets.size;
    if (remaining === 0) {
      this.subscribersByDevice.delete(deviceId);
    }

    const socketDevices = this.devicesBySocket.get(socket);
    if (socketDevices) {
      socketDevices.delete(deviceId);
      if (socketDevices.size === 0) {
        this.devicesBySocket.delete(socket);
      }
    }

    try {
      this.onDirectDemandChange(deviceId, remaining, false);
    } catch (error) {
      logger.debug('[EMULATOR DIRECT] Failed to notify unsubscribe demand', error);
    }
  }

  private cleanupSocketSubscriptions(socket: WebSocket): void {
    const socketDevices = this.devicesBySocket.get(socket);
    if (!socketDevices || socketDevices.size === 0) {
      return;
    }
    const subscribedDevices = Array.from(socketDevices);
    this.devicesBySocket.delete(socket);

    for (const deviceId of subscribedDevices) {
      const sockets = this.subscribersByDevice.get(deviceId);
      if (!sockets || !sockets.delete(socket)) {
        continue;
      }
      const remaining = sockets.size;
      if (remaining === 0) {
        this.subscribersByDevice.delete(deviceId);
      }
      try {
        this.onDirectDemandChange(deviceId, remaining, false);
      } catch (error) {
        logger.debug('[EMULATOR DIRECT] Failed to notify close demand', error);
      }
    }
  }
}
