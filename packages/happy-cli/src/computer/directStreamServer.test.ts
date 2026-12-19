import http from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  COMPUTER_DIRECT_WS_PATH,
  ComputerDirectStreamServerMessageSchema,
  type ComputerDirectStreamServerMessage,
  type ComputerRelayedFrame,
  type ComputerStreamQualityPreset,
  type ComputerStreamTarget,
} from 'happy-wire';
import {
  collectDirectStreamUrls,
  COMPUTER_DIRECT_DISABLED_ENV,
  COMPUTER_DIRECT_HOST_ENV,
  ComputerDirectStreamServer,
  ComputerStreamDemandCoordinator,
  isComputerDirectStreamDisabled,
  timingSafeTokenMatches,
} from './directStreamServer';

interface TestWsClient {
  ws: WebSocket;
  messages: ComputerDirectStreamServerMessage[];
  nextMessage: (timeoutMs?: number) => Promise<ComputerDirectStreamServerMessage>;
  waitForCount: (
    count: number,
    timeoutMs?: number,
  ) => Promise<ComputerDirectStreamServerMessage[]>;
  close: () => Promise<void>;
}

async function connectDirectClient(url: string): Promise<TestWsClient> {
  const ws = new WebSocket(url);
  const messages: ComputerDirectStreamServerMessage[] = [];
  const waiters: Array<(msg: ComputerDirectStreamServerMessage) => void> = [];

  ws.on('message', (raw) => {
    const parsed = ComputerDirectStreamServerMessageSchema.parse(
      JSON.parse(raw.toString()),
    );
    const waiter = waiters.shift();
    if (waiter) {
      waiter(parsed);
    }
    messages.push(parsed);
  });

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      ws.off('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      ws.off('open', onOpen);
      reject(err);
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
  });

  const nextMessage = (
    timeoutMs = 2_000,
  ): Promise<ComputerDirectStreamServerMessage> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) {
          waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for direct stream message (${timeoutMs}ms)`));
      }, timeoutMs);
      const onMsg = (msg: ComputerDirectStreamServerMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });

  const waitForCount = async (
    count: number,
    timeoutMs = 2_000,
  ): Promise<ComputerDirectStreamServerMessage[]> => {
    const deadline = Date.now() + timeoutMs;
    while (messages.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${count} messages (received ${messages.length})`,
        );
      }
      await nextMessage(remaining);
    }
    return messages.slice(0, count);
  };

  const close = async (): Promise<void> => {
    if (ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  };

  return { ws, messages, nextMessage, waitForCount, close };
}

function expectUpgradeRejectionStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      resolve(status);
    });
    ws.once('open', () => {
      ws.terminate();
      reject(new Error('Expected upgrade rejection, but connection opened'));
    });
    ws.once('error', () => {
      // `ws` emits an error after `unexpected-response`; ignore once resolved.
    });
  });
}

function createFakeInterface(
  address: string,
  options: { family?: 'IPv4' | 'IPv6'; internal?: boolean } = {},
): NetworkInterfaceInfo {
  const family = options.family ?? 'IPv4';
  if (family === 'IPv6') {
    return {
      address,
      netmask: 'ffff:ffff:ffff:ffff::',
      family: 'IPv6',
      mac: '00:11:22:33:44:55',
      internal: options.internal ?? false,
      cidr: `${address}/64`,
      scopeid: 0,
    };
  }
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal: options.internal ?? false,
    cidr: `${address}/24`,
  };
}

function makeFrame(
  targetKey: string,
  overrides: Partial<ComputerRelayedFrame> = {},
): ComputerRelayedFrame {
  return {
    machineId: 'machine-1',
    targetKey,
    seq: 1,
    codec: 'h264',
    keyFrame: true,
    config: false,
    payload: 'ZW5jcnlwdGVk',
    ...overrides,
  };
}

describe('ComputerDirectStreamServer', () => {
  const serversToStop: ComputerDirectStreamServer[] = [];
  const clientsToClose: TestWsClient[] = [];

  afterEach(async () => {
    for (const client of clientsToClose.splice(0)) {
      await client.close();
    }
    for (const server of serversToStop.splice(0)) {
      await server.stop();
    }
  });

  it('validates upgrade path and token with 401 rejection for invalid requests and 101 acceptance for valid token', async () => {
    const server = new ComputerDirectStreamServer({
      host: '127.0.0.1',
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(server);

    const endpoint = await server.start();
    expect(endpoint).not.toBeNull();
    expect(endpoint!.token).toMatch(/^[0-9a-f]{64}$/);
    expect(endpoint!.version).toBe(1);
    expect(endpoint!.urls).toEqual([
      `ws://127.0.0.1:${server.getPort()}${COMPUTER_DIRECT_WS_PATH}`,
    ]);
    expect(server.getToken()).toBe(endpoint!.token);

    const port = server.getPort()!;
    expect(port).toBeGreaterThan(0);

    // Missing token -> 401
    await expect(
      expectUpgradeRejectionStatus(`ws://127.0.0.1:${port}${COMPUTER_DIRECT_WS_PATH}`),
    ).resolves.toBe(401);

    // Wrong token -> 401
    await expect(
      expectUpgradeRejectionStatus(
        `ws://127.0.0.1:${port}${COMPUTER_DIRECT_WS_PATH}?token=${'0'.repeat(64)}`,
      ),
    ).resolves.toBe(401);

    // Wrong path even with valid token -> 401
    await expect(
      expectUpgradeRejectionStatus(
        `ws://127.0.0.1:${port}/wrong?token=${endpoint!.token}`,
      ),
    ).resolves.toBe(401);

    // Plain HTTP request -> 404
    const httpStatus = await new Promise<number>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}${COMPUTER_DIRECT_WS_PATH}`, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on('error', reject);
    });
    expect(httpStatus).toBe(404);

    // Valid path + token -> accepted WebSocket connection
    const client = await connectDirectClient(
      `ws://127.0.0.1:${port}${COMPUTER_DIRECT_WS_PATH}?token=${endpoint!.token}`,
    );
    clientsToClose.push(client);
    expect(client.ws.readyState).toBe(WebSocket.OPEN);

    // Constant-time token helper is re-exported
    expect(timingSafeTokenMatches(endpoint!.token, endpoint!.token)).toBe(true);
    expect(timingSafeTokenMatches('nope', endpoint!.token)).toBe(false);
  });

  it('collects loopback + prioritized private LAN IPv4 URLs for /computer, excluding link-local and internal interfaces', () => {
    const urls = collectDirectStreamUrls(54321, '0.0.0.0', () => ({
      lo0: [createFakeInterface('127.0.0.1', { internal: true })],
      en0: [
        createFakeInterface('fe80::1', { family: 'IPv6' }),
        createFakeInterface('169.254.10.20'),
        createFakeInterface('203.0.113.5'),
        createFakeInterface('172.20.10.2'),
        createFakeInterface('10.0.0.12'),
        createFakeInterface('192.168.1.42'),
      ],
      en1: [
        createFakeInterface('192.168.1.42'), // duplicate should be deduplicated
        createFakeInterface('169.254.99.1'),
      ],
    }));

    expect(urls).toEqual([
      'ws://127.0.0.1:54321/computer',
      'ws://192.168.1.42:54321/computer',
      'ws://10.0.0.12:54321/computer',
      'ws://172.20.10.2:54321/computer',
      'ws://203.0.113.5:54321/computer',
    ]);
  });

  it('respects HAPPY_COMPUTER_DIRECT_DISABLED=1 and HAPPY_COMPUTER_DIRECT_HOST', async () => {
    expect(isComputerDirectStreamDisabled({ [COMPUTER_DIRECT_DISABLED_ENV]: '1' })).toBe(
      true,
    );
    expect(isComputerDirectStreamDisabled({})).toBe(false);

    const disabledServer = new ComputerDirectStreamServer({
      env: { [COMPUTER_DIRECT_DISABLED_ENV]: '1' },
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(disabledServer);
    expect(await disabledServer.start()).toBeNull();
    expect(disabledServer.getEndpoint()).toBeUndefined();

    const loopbackServer = new ComputerDirectStreamServer({
      env: { [COMPUTER_DIRECT_HOST_ENV]: '127.0.0.1' },
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(loopbackServer);
    const endpoint = await loopbackServer.start();
    expect(endpoint?.urls).toEqual([
      `ws://127.0.0.1:${loopbackServer.getPort()}/computer`,
    ]);
  });

  it('tracks subscribe/unsubscribe/close demand with target/quality, rejects invalid targets, broadcasts per-target frames, dispatches input, and replies ping/pong', async () => {
    const demandEvents: Array<{
      targetKey: string;
      count: number;
      requestKeyFrame: boolean;
      target?: ComputerStreamTarget;
      quality?: ComputerStreamQualityPreset;
    }> = [];
    const inputEvents: Array<{ targetKey: string; payload: string }> = [];

    const server = new ComputerDirectStreamServer({
      host: '127.0.0.1',
      onDirectDemandChange: (targetKey, count, requestKeyFrame, target, quality) => {
        demandEvents.push({ targetKey, count, requestKeyFrame, target, quality });
      },
      onEncryptedInput: (input) => {
        inputEvents.push(input);
      },
    });
    serversToStop.push(server);

    const endpoint = (await server.start())!;
    const wsUrl = `${endpoint.urls[0]}?token=${endpoint.token}`;

    const client1 = await connectDirectClient(wsUrl);
    const client2 = await connectDirectClient(wsUrl);
    const client3 = await connectDirectClient(wsUrl);
    clientsToClose.push(client1, client2, client3);

    // Ping / pong
    const pongPromise = client1.nextMessage();
    client1.ws.send(JSON.stringify({ type: 'ping', ts: 123456 }));
    expect(await pongPromise).toEqual({ type: 'pong', ts: 123456 });

    // Malformed targetKey (missing target) -> rejected ack and no subscriber added
    const invalidAck = client3.nextMessage();
    client3.ws.send(
      JSON.stringify({ type: 'subscribe', targetKey: 'not-a-valid-target' }),
    );
    expect(await invalidAck).toEqual({
      type: 'subscribed',
      targetKey: 'not-a-valid-target',
      ok: false,
      error: 'invalid_target',
    });
    expect(server.getDirectSubscriberCount('not-a-valid-target')).toBe(0);
    expect(demandEvents).toEqual([]);

    // Subscribe client1 with targetKey only -> parsed target + default quality smooth
    const sub1Ack = client1.nextMessage();
    client1.ws.send(
      JSON.stringify({ type: 'subscribe', targetKey: 'display:primary' }),
    );
    expect(await sub1Ack).toEqual({
      type: 'subscribed',
      targetKey: 'display:primary',
      ok: true,
      quality: 'smooth',
    });
    expect(demandEvents).toEqual([
      {
        targetKey: 'display:primary',
        count: 1,
        requestKeyFrame: true,
        target: { kind: 'display' },
        quality: 'smooth',
      },
    ]);

    // Subscribe client2 with explicit target + quality
    const sub2Ack = client2.nextMessage();
    client2.ws.send(
      JSON.stringify({
        type: 'subscribe',
        targetKey: 'window:Terminal:active',
        target: { kind: 'window', app: 'Terminal' },
        quality: 'hd',
      }),
    );
    expect(await sub2Ack).toEqual({
      type: 'subscribed',
      targetKey: 'window:Terminal:active',
      ok: true,
      quality: 'hd',
    });
    expect(demandEvents[1]).toEqual({
      targetKey: 'window:Terminal:active',
      count: 1,
      requestKeyFrame: true,
      target: { kind: 'window', app: 'Terminal' },
      quality: 'hd',
    });
    expect(server.getDirectSubscriberCount('display:primary')).toBe(1);
    expect(server.getDirectSubscriberCount('window:Terminal:active')).toBe(1);

    // Second subscriber on display:primary -> count 2
    const sub3Ack = client3.nextMessage();
    client3.ws.send(
      JSON.stringify({
        type: 'subscribe',
        targetKey: 'display:primary',
        quality: 'native',
      }),
    );
    expect(await sub3Ack).toEqual({
      type: 'subscribed',
      targetKey: 'display:primary',
      ok: true,
      quality: 'native',
    });
    expect(demandEvents[2]).toEqual({
      targetKey: 'display:primary',
      count: 2,
      requestKeyFrame: true,
      target: { kind: 'display' },
      quality: 'native',
    });
    expect(server.getDirectSubscriberCount('display:primary')).toBe(2);

    // Broadcast frame to display:primary -> delivered to client1 & client3, not client2
    const frame = makeFrame('display:primary', { seq: 10 });
    const f1Promise = client1.nextMessage();
    const f3Promise = client3.nextMessage();
    expect(server.broadcastFrame(frame)).toBe(true);
    expect(await f1Promise).toEqual({ type: 'frame', frame });
    expect(await f3Promise).toEqual({ type: 'frame', frame });
    expect(client2.messages.some((m) => m.type === 'frame')).toBe(false);

    // Broadcast for unsubscribed target -> returns false
    expect(server.broadcastFrame(makeFrame('display:other'))).toBe(false);

    // Encrypted input dispatch
    client1.ws.send(
      JSON.stringify({
        type: 'input',
        targetKey: 'display:primary',
        payload: 'ZW5jLWlucHV0',
      }),
    );
    await vi.waitFor(() => {
      expect(inputEvents).toEqual([
        { targetKey: 'display:primary', payload: 'ZW5jLWlucHV0' },
      ]);
    });

    // Unsubscribe client1 -> count drops to 1 and demand carries subscription metadata
    client1.ws.send(
      JSON.stringify({ type: 'unsubscribe', targetKey: 'display:primary' }),
    );
    await vi.waitFor(() => {
      expect(server.getDirectSubscriberCount('display:primary')).toBe(1);
    });
    expect(demandEvents[3]).toEqual({
      targetKey: 'display:primary',
      count: 1,
      requestKeyFrame: false,
      target: { kind: 'display' },
      quality: 'smooth',
    });

    // Close client3 -> count drops to 0
    await client3.close();
    await vi.waitFor(() => {
      expect(server.getDirectSubscriberCount('display:primary')).toBe(0);
    });
    expect(demandEvents[4]).toEqual({
      targetKey: 'display:primary',
      count: 0,
      requestKeyFrame: false,
      target: { kind: 'display' },
      quality: 'native',
    });
  });

  it('drops H.264 delta and JPEG frames under backpressure while delivering state packets and H.264 config/keyFrame packets', async () => {
    const server = new ComputerDirectStreamServer({
      host: '127.0.0.1',
      highWaterBytes: 100,
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(server);

    const endpoint = (await server.start())!;
    const client = await connectDirectClient(
      `${endpoint.urls[0]}?token=${endpoint.token}`,
    );
    clientsToClose.push(client);

    const ackPromise = client.nextMessage();
    client.ws.send(
      JSON.stringify({ type: 'subscribe', targetKey: 'display:primary' }),
    );
    await ackPromise;

    // Simulate socket write buffer exceeding highWaterBytes on the server-side WebSocket.
    const serverSockets = (
      server as unknown as {
        subscribersByTarget: Map<string, Set<WebSocket>>;
      }
    ).subscribersByTarget.get('display:primary')!;
    const serverSocket = Array.from(serverSockets)[0];
    Object.defineProperty(serverSocket, 'bufferedAmount', { value: 256, configurable: true });

    const pFrame = makeFrame('display:primary', {
      seq: 1,
      codec: 'h264',
      config: false,
      keyFrame: false,
      payload: 'cC1mcmFtZQ==',
    });
    const jpegFrame = makeFrame('display:primary', {
      seq: 2,
      codec: 'jpeg',
      config: false,
      keyFrame: true,
      payload: 'anBlZy1mcmFtZQ==',
    });
    const statePacket = makeFrame('display:primary', {
      seq: 3,
      codec: 'jpeg',
      payload: 'c3RhdGUtcGFja2V0',
    });
    delete (statePacket as Partial<ComputerRelayedFrame>).config;
    delete (statePacket as Partial<ComputerRelayedFrame>).keyFrame;
    const configFrame = makeFrame('display:primary', {
      seq: 4,
      codec: 'h264',
      config: true,
      keyFrame: false,
      payload: 'Y29uZmln',
    });
    const keyFrame = makeFrame('display:primary', {
      seq: 5,
      codec: 'h264',
      config: false,
      keyFrame: true,
      payload: 'a2V5ZnJhbWU=',
    });

    // H.264 delta and JPEG frames must be dropped under backpressure to prevent latency buildup.
    expect(server.broadcastFrame(pFrame)).toBe(false);
    expect(server.broadcastFrame(jpegFrame)).toBe(false);

    // State packets (config/keyFrame undefined), H.264 config, and H.264 keyFrame must still be delivered.
    const statePromise = client.nextMessage();
    expect(server.broadcastFrame(statePacket)).toBe(true);
    expect(await statePromise).toEqual({ type: 'frame', frame: statePacket });

    const cfgPromise = client.nextMessage();
    expect(server.broadcastFrame(configFrame)).toBe(true);
    expect(await cfgPromise).toEqual({ type: 'frame', frame: configFrame });

    const idrPromise = client.nextMessage();
    expect(server.broadcastFrame(keyFrame)).toBe(true);
    expect(await idrPromise).toEqual({ type: 'frame', frame: keyFrame });
  });

  it('resets demand to 0 on stop and closes active client sockets', async () => {
    const demandEvents: Array<{
      targetKey: string;
      count: number;
      requestKeyFrame: boolean;
      target?: ComputerStreamTarget;
      quality?: ComputerStreamQualityPreset;
    }> = [];
    const server = new ComputerDirectStreamServer({
      host: '127.0.0.1',
      onDirectDemandChange: (targetKey, count, requestKeyFrame, target, quality) => {
        demandEvents.push({ targetKey, count, requestKeyFrame, target, quality });
      },
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(server);

    const endpoint = (await server.start())!;
    const client = await connectDirectClient(
      `${endpoint.urls[0]}?token=${endpoint.token}`,
    );
    clientsToClose.push(client);

    const ack = client.nextMessage();
    client.ws.send(
      JSON.stringify({
        type: 'subscribe',
        targetKey: 'display:primary',
        quality: 'standard',
      }),
    );
    await ack;

    await server.stop();
    expect(server.getDirectSubscriberCount('display:primary')).toBe(0);
    expect(demandEvents[demandEvents.length - 1]).toEqual({
      targetKey: 'display:primary',
      count: 0,
      requestKeyFrame: false,
      target: { kind: 'display' },
      quality: 'standard',
    });
  });

  it('ComputerStreamDemandCoordinator merges relay and direct demand with target/quality metadata', () => {
    const mergedCalls: Array<{
      demand: {
        target: ComputerStreamTarget;
        quality: ComputerStreamQualityPreset;
        viewerCount: number;
        targetKey?: string;
        requestKeyFrame?: boolean;
      };
      counts: { relayCount: number; directCount: number; totalCount: number };
    }> = [];
    const coordinator = new ComputerStreamDemandCoordinator({
      onMergedDemand: (demand, counts) => {
        mergedCalls.push({ demand, counts });
      },
    });

    // Direct demand with only targetKey -> parsed target + default smooth quality.
    coordinator.updateDirectDemand('display:primary', 1, true);
    expect(coordinator.getCounts('display:primary')).toEqual({
      relayCount: 0,
      directCount: 1,
      totalCount: 1,
    });

    // Relay demand with targetKey + quality merges counts and carries metadata.
    coordinator.updateRelayDemand({
      targetKey: 'display:primary',
      target: { kind: 'display' },
      quality: 'hd',
      viewerCount: 2,
      requestKeyFrame: true,
    });
    expect(coordinator.getRelayCount('display:primary')).toBe(2);
    expect(coordinator.hasAnyRelayDemand()).toBe(true);

    // Relay demand without targetKey derives key from target.
    coordinator.updateRelayDemand({
      target: { kind: 'window', app: 'Terminal', windowId: 'win-42' },
      quality: 'native',
      viewerCount: 1,
    });
    const derivedKey = 'window:Terminal:id=win-42';
    expect(coordinator.getCounts(derivedKey)).toEqual({
      relayCount: 1,
      directCount: 0,
      totalCount: 1,
    });

    coordinator.resetRelayDemand();
    coordinator.resetDirectDemand();

    expect(mergedCalls).toEqual([
      {
        demand: {
          target: { kind: 'display' },
          quality: 'smooth',
          viewerCount: 1,
          targetKey: 'display:primary',
          requestKeyFrame: true,
        },
        counts: { relayCount: 0, directCount: 1, totalCount: 1 },
      },
      {
        demand: {
          target: { kind: 'display' },
          quality: 'hd',
          viewerCount: 3,
          targetKey: 'display:primary',
          requestKeyFrame: true,
        },
        counts: { relayCount: 2, directCount: 1, totalCount: 3 },
      },
      {
        demand: {
          target: { kind: 'window', app: 'Terminal', windowId: 'win-42' },
          quality: 'native',
          viewerCount: 1,
          targetKey: derivedKey,
        },
        counts: { relayCount: 1, directCount: 0, totalCount: 1 },
      },
      {
        demand: {
          target: { kind: 'display' },
          quality: 'hd',
          viewerCount: 1,
          targetKey: 'display:primary',
        },
        counts: { relayCount: 0, directCount: 1, totalCount: 1 },
      },
      {
        demand: {
          target: { kind: 'window', app: 'Terminal', windowId: 'win-42' },
          quality: 'native',
          viewerCount: 0,
          targetKey: derivedKey,
        },
        counts: { relayCount: 0, directCount: 0, totalCount: 0 },
      },
      {
        demand: {
          target: { kind: 'display' },
          quality: 'hd',
          viewerCount: 0,
          targetKey: 'display:primary',
        },
        counts: { relayCount: 0, directCount: 0, totalCount: 0 },
      },
    ]);
  });

  it('emits merged demand with viewerCount 0 when relay demand drops to 0 and supports explicit target/quality overrides', () => {
    const merged: Array<{
      demand: {
        target: ComputerStreamTarget;
        quality: ComputerStreamQualityPreset;
        viewerCount: number;
        targetKey?: string;
        requestKeyFrame?: boolean;
      };
      counts: { relayCount: number; directCount: number; totalCount: number };
    }> = [];
    const coordinator = new ComputerStreamDemandCoordinator({
      onMergedDemand: (demand, counts) => merged.push({ demand, counts }),
    });

    coordinator.updateRelayDemand({
      targetKey: 'window:Terminal:active',
      target: { kind: 'window', app: 'Terminal' },
      quality: 'standard',
      viewerCount: 1,
    });
    coordinator.updateRelayDemand({
      targetKey: 'window:Terminal:active',
      target: { kind: 'window', app: 'Terminal' },
      quality: 'standard',
      viewerCount: 0,
      requestKeyFrame: true,
    });
    // requestKeyFrame must be withheld when viewerCount is 0.
    expect(merged[1]).toEqual({
      demand: {
        target: { kind: 'window', app: 'Terminal' },
        quality: 'standard',
        viewerCount: 0,
        targetKey: 'window:Terminal:active',
      },
      counts: { relayCount: 0, directCount: 0, totalCount: 0 },
    });

    // Explicit target/quality override on direct demand.
    coordinator.updateDirectDemand(
      'display:secondary',
      2,
      false,
      { kind: 'display', displayId: 'secondary' },
      'hd60',
    );
    expect(merged[2]).toEqual({
      demand: {
        target: { kind: 'display', displayId: 'secondary' },
        quality: 'hd60',
        viewerCount: 2,
        targetKey: 'display:secondary',
      },
      counts: { relayCount: 0, directCount: 2, totalCount: 2 },
    });

    // Unknown/malformed direct targetKey without explicit target cannot emit a valid demand.
    expect(coordinator.updateDirectDemand('bogus', 1, true)).toEqual({
      relayCount: 0,
      directCount: 1,
      totalCount: 1,
    });
    expect(merged).toHaveLength(3);
  });
});
