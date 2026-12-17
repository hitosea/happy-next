import http from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  EMULATOR_DIRECT_WS_PATH,
  EMULATOR_FRAME_EVENT,
  EmulatorDirectStreamServerMessageSchema,
  EmulatorStreamPacketSchema,
  type EmulatorDirectStreamServerMessage,
  type EmulatorEncryptedFrame,
  type EmulatorRelayedFrame,
  type EmulatorStreamInputEvent,
} from 'happy-wire';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import { ApiMachineClient } from '@/api/apiMachine';
import type { Machine } from '@/api/types';
import {
  ScrcpyVideoRegistry,
  type AndroidEmulatorBackend,
  type AndroidVideoFrame,
} from './android';
import type { IosEmulatorBackend } from './ios';
import { EmulatorManager } from './manager';
import { EmulatorStreamBridge } from './streamBridge';
import {
  collectDirectStreamUrls,
  EMULATOR_DIRECT_DISABLED_ENV,
  EMULATOR_DIRECT_HOST_ENV,
  EmulatorDirectStreamServer,
  EmulatorStreamDemandCoordinator,
  isEmulatorDirectStreamDisabled,
} from './directStreamServer';

interface TestWsClient {
  ws: WebSocket;
  messages: EmulatorDirectStreamServerMessage[];
  nextMessage: (timeoutMs?: number) => Promise<EmulatorDirectStreamServerMessage>;
  waitForCount: (count: number, timeoutMs?: number) => Promise<EmulatorDirectStreamServerMessage[]>;
  close: () => Promise<void>;
}

async function connectDirectClient(url: string): Promise<TestWsClient> {
  const ws = new WebSocket(url);
  const messages: EmulatorDirectStreamServerMessage[] = [];
  const waiters: Array<(msg: EmulatorDirectStreamServerMessage) => void> = [];

  ws.on('message', (raw) => {
    const parsed = EmulatorDirectStreamServerMessageSchema.parse(JSON.parse(raw.toString()));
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

  const nextMessage = (timeoutMs = 2_000): Promise<EmulatorDirectStreamServerMessage> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) {
          waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for direct stream message (${timeoutMs}ms)`));
      }, timeoutMs);
      const onMsg = (msg: EmulatorDirectStreamServerMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });

  const waitForCount = async (
    count: number,
    timeoutMs = 2_000,
  ): Promise<EmulatorDirectStreamServerMessage[]> => {
    const deadline = Date.now() + timeoutMs;
    while (messages.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for ${count} messages (received ${messages.length})`);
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

function makeH264Frame(
  byte: number,
  options: { config?: boolean; keyFrame?: boolean; pts?: bigint } = {},
): AndroidVideoFrame {
  return {
    config: options.config ?? false,
    keyFrame: options.keyFrame ?? false,
    pts: options.pts ?? 0n,
    data: Buffer.from([0x00, 0x00, 0x00, 0x01, byte, byte + 1]),
  };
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

function createAndroidIntegrationHarness() {
  const registry = new ScrcpyVideoRegistry();
  const deviceId = 'emulator-5554';
  const closeSpy = vi.fn();

  const backend = {
    platform: 'android' as const,
    streamCodec: 'h264' as const,
    checkAvailability: vi.fn(async () => ({
      available: true,
      devices: [
        {
          id: deviceId,
          platform: 'android' as const,
          kind: 'avd' as const,
          name: 'Pixel 8 API 35',
          osVersion: '15',
          apiLevel: '35',
          state: 'booted' as const,
          resolution: { width: 1080, height: 2400 },
          avdName: 'Pixel_8_API_35',
        },
      ],
      message: 'Ready',
      sdkPath: '/sdk',
      adbPath: '/sdk/platform-tools/adb',
      emulatorPath: '/sdk/emulator/emulator',
    })),
    ownsDevice: vi.fn(async (id: string) => id === deviceId),
    resolveDeviceId: vi.fn(async () => deviceId),
    startSession: vi.fn(async () => {
      registry.register(deviceId, closeSpy, 'smooth');
      registry.pushMeta(deviceId, { codecId: 'h264', width: 1080, height: 2400 });
      return {
        deviceId,
        platform: 'android' as const,
        streamCodec: 'h264' as const,
        quality: 'smooth' as const,
        qualityConfig: { maxSize: 720, maxFps: 30, videoBitRate: 1_000_000 },
        videoSize: { width: 1080, height: 2400 },
      };
    }),
    stopSession: vi.fn(async (id: string) => registry.stop(id)),
    shutdownDevice: vi.fn(async (id: string) => registry.stop(id)),
    subscribeVideo: vi.fn((id: string, sub: Parameters<ScrcpyVideoRegistry['subscribe']>[1]) =>
      registry.subscribe(id, sub),
    ),
    touch: vi.fn(async () => {}),
    tap: vi.fn(async () => {}),
    swipe: vi.fn(async () => {}),
    gesture: vi.fn(async () => {}),
    type: vi.fn(async () => {}),
    button: vi.fn(async () => {}),
    rotate: vi.fn(async () => {}),
    dispose: vi.fn(() => registry.stopAll()),
  };

  const iosBackend = {
    platform: 'ios' as const,
    kind: 'simulator' as const,
    streamCodec: 'mjpeg' as const,
    checkAvailability: vi.fn(async () => ({
      available: false,
      reason: 'disabled in test',
      devices: [],
      simctlAvailable: false,
      serveSimAvailable: false,
    })),
    ownsDevice: vi.fn(async () => false),
    resolveDeviceId: vi.fn(async () => ''),
  };

  return { deviceId, registry, backend, iosBackend };
}

describe('EmulatorDirectStreamServer', () => {
  const serversToStop: EmulatorDirectStreamServer[] = [];
  const clientsToClose: TestWsClient[] = [];
  const bridgesToDispose: EmulatorStreamBridge[] = [];
  const managersToDispose: EmulatorManager[] = [];

  afterEach(async () => {
    for (const client of clientsToClose.splice(0)) {
      await client.close();
    }
    for (const bridge of bridgesToDispose.splice(0)) {
      bridge.dispose();
    }
    for (const server of serversToStop.splice(0)) {
      await server.stop();
    }
    for (const manager of managersToDispose.splice(0)) {
      await manager.dispose();
    }
  });

  it('validates upgrade path and token with 401 rejection for invalid requests and 101 acceptance for valid token', async () => {
    const server = new EmulatorDirectStreamServer({
      host: '127.0.0.1',
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(server);

    const endpoint = await server.start();
    expect(endpoint).not.toBeNull();
    expect(endpoint!.token).toMatch(/^[0-9a-f]{64}$/);
    expect(endpoint!.version).toBe(1);

    const port = server.getPort()!;
    expect(port).toBeGreaterThan(0);

    // Missing token -> 401
    await expect(
      expectUpgradeRejectionStatus(`ws://127.0.0.1:${port}${EMULATOR_DIRECT_WS_PATH}`),
    ).resolves.toBe(401);

    // Wrong token -> 401
    await expect(
      expectUpgradeRejectionStatus(
        `ws://127.0.0.1:${port}${EMULATOR_DIRECT_WS_PATH}?token=${'0'.repeat(64)}`,
      ),
    ).resolves.toBe(401);

    // Wrong path even with valid token -> 401
    await expect(
      expectUpgradeRejectionStatus(`ws://127.0.0.1:${port}/wrong?token=${endpoint!.token}`),
    ).resolves.toBe(401);

    // Plain HTTP request -> 404
    const httpStatus = await new Promise<number>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}${EMULATOR_DIRECT_WS_PATH}`, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on('error', reject);
    });
    expect(httpStatus).toBe(404);

    // Valid path + token -> accepted WebSocket connection
    const client = await connectDirectClient(
      `ws://127.0.0.1:${port}${EMULATOR_DIRECT_WS_PATH}?token=${endpoint!.token}`,
    );
    clientsToClose.push(client);
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('collects loopback + prioritized private LAN IPv4 URLs, excluding link-local and internal interfaces', () => {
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
      'ws://127.0.0.1:54321/emulator',
      'ws://192.168.1.42:54321/emulator',
      'ws://10.0.0.12:54321/emulator',
      'ws://172.20.10.2:54321/emulator',
      'ws://203.0.113.5:54321/emulator',
    ]);
  });

  it('respects HAPPY_EMULATOR_DIRECT_DISABLED=1 and HAPPY_EMULATOR_DIRECT_HOST', async () => {
    expect(isEmulatorDirectStreamDisabled({ [EMULATOR_DIRECT_DISABLED_ENV]: '1' })).toBe(true);
    expect(isEmulatorDirectStreamDisabled({})).toBe(false);

    const disabledServer = new EmulatorDirectStreamServer({
      env: { [EMULATOR_DIRECT_DISABLED_ENV]: '1' },
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(disabledServer);
    expect(await disabledServer.start()).toBeNull();
    expect(disabledServer.getEndpoint()).toBeUndefined();

    const loopbackServer = new EmulatorDirectStreamServer({
      env: { [EMULATOR_DIRECT_HOST_ENV]: '127.0.0.1' },
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(loopbackServer);
    const endpoint = await loopbackServer.start();
    expect(endpoint?.urls).toEqual([`ws://127.0.0.1:${loopbackServer.getPort()}/emulator`]);
  });

  it('tracks subscribe/unsubscribe/close demand counts, broadcasts frames, dispatches input, and replies ping/pong', async () => {
    const demandEvents: Array<{ deviceId: string; count: number; requestKeyFrame: boolean }> = [];
    const inputEvents: Array<{ deviceId: string; payload: string }> = [];

    const server = new EmulatorDirectStreamServer({
      host: '127.0.0.1',
      onDirectDemandChange: (deviceId, count, requestKeyFrame) => {
        demandEvents.push({ deviceId, count, requestKeyFrame });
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
    clientsToClose.push(client1, client2);

    // Ping / pong
    const pongPromise = client1.nextMessage();
    client1.ws.send(JSON.stringify({ type: 'ping', ts: 123456 }));
    expect(await pongPromise).toEqual({ type: 'pong', ts: 123456 });

    // Subscribe client1
    const sub1Ack = client1.nextMessage();
    client1.ws.send(JSON.stringify({ type: 'subscribe', deviceId: 'dev-1' }));
    expect(await sub1Ack).toEqual({ type: 'subscribed', deviceId: 'dev-1', ok: true });
    expect(demandEvents).toEqual([{ deviceId: 'dev-1', count: 1, requestKeyFrame: true }]);

    // Subscribe client2
    const sub2Ack = client2.nextMessage();
    client2.ws.send(JSON.stringify({ type: 'subscribe', deviceId: 'dev-1' }));
    expect(await sub2Ack).toEqual({ type: 'subscribed', deviceId: 'dev-1', ok: true });
    expect(demandEvents[1]).toEqual({ deviceId: 'dev-1', count: 2, requestKeyFrame: true });
    expect(server.getDirectSubscriberCount('dev-1')).toBe(2);

    // Broadcast encrypted frame -> both subscribers receive it
    const relayedFrame: EmulatorRelayedFrame = {
      machineId: 'machine-1',
      deviceId: 'dev-1',
      seq: 10,
      codec: 'h264',
      keyFrame: true,
      config: false,
      payload: 'ZW5jcnlwdGVk',
    };
    const f1Promise = client1.nextMessage();
    const f2Promise = client2.nextMessage();
    expect(server.broadcastFrame(relayedFrame)).toBe(true);
    expect(await f1Promise).toEqual({ type: 'frame', frame: relayedFrame });
    expect(await f2Promise).toEqual({ type: 'frame', frame: relayedFrame });

    // Broadcast for unsubscribed device -> returns false
    expect(server.broadcastFrame({ ...relayedFrame, deviceId: 'dev-unknown' })).toBe(false);

    // Encrypted input dispatch
    client1.ws.send(
      JSON.stringify({ type: 'input', deviceId: 'dev-1', payload: 'ZW5jLWlucHV0' }),
    );
    await vi.waitFor(() => {
      expect(inputEvents).toEqual([{ deviceId: 'dev-1', payload: 'ZW5jLWlucHV0' }]);
    });

    // Unsubscribe client1 -> count drops to 1
    client1.ws.send(JSON.stringify({ type: 'unsubscribe', deviceId: 'dev-1' }));
    await vi.waitFor(() => {
      expect(server.getDirectSubscriberCount('dev-1')).toBe(1);
    });
    expect(demandEvents[2]).toEqual({ deviceId: 'dev-1', count: 1, requestKeyFrame: false });

    // Close client2 -> count drops to 0
    await client2.close();
    await vi.waitFor(() => {
      expect(server.getDirectSubscriberCount('dev-1')).toBe(0);
    });
    expect(demandEvents[3]).toEqual({ deviceId: 'dev-1', count: 0, requestKeyFrame: false });
  });

  it('drops H.264 P-frames and MJPEG frames under backpressure while delivering state packets and H.264 config/keyFrame packets', async () => {
    const server = new EmulatorDirectStreamServer({
      host: '127.0.0.1',
      highWaterBytes: 100,
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
    });
    serversToStop.push(server);

    const endpoint = (await server.start())!;
    const client = await connectDirectClient(`${endpoint.urls[0]}?token=${endpoint.token}`);
    clientsToClose.push(client);

    const ackPromise = client.nextMessage();
    client.ws.send(JSON.stringify({ type: 'subscribe', deviceId: 'dev-bp' }));
    await ackPromise;

    // Simulate socket write buffer exceeding highWaterBytes on the server-side WebSocket.
    const serverSockets = (
      server as unknown as { subscribersByDevice: Map<string, Set<WebSocket>> }
    ).subscribersByDevice.get('dev-bp')!;
    const serverSocket = Array.from(serverSockets)[0];
    Object.defineProperty(serverSocket, 'bufferedAmount', { value: 256, configurable: true });

    const pFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 1,
      codec: 'h264',
      config: false,
      keyFrame: false,
      payload: 'cC1mcmFtZQ==',
    };
    const mjpegFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 2,
      codec: 'mjpeg',
      config: false,
      keyFrame: true,
      payload: 'bWpwZWctZnJhbWU=',
    };
    const statePacket: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 3,
      codec: 'mjpeg',
      payload: 'c3RhdGUtcGFja2V0',
    };
    const configFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 4,
      codec: 'h264',
      config: true,
      keyFrame: false,
      payload: 'Y29uZmln',
    };
    const keyFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 5,
      codec: 'h264',
      config: false,
      keyFrame: true,
      payload: 'a2V5ZnJhbWU=',
    };

    // H.264 P-frame and MJPEG video frame must be dropped under backpressure to prevent latency buildup
    expect(server.broadcastFrame(pFrame)).toBe(false);
    expect(server.broadcastFrame(mjpegFrame)).toBe(false);

    // State packets (config/keyFrame undefined), H.264 config, and H.264 keyFrame must still be delivered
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

  it('passes merged demand counts as the second argument to onMergedDemand', () => {
    const mergedCalls: Array<{
      demand: { deviceId: string; subscriberCount: number; requestKeyFrame?: boolean };
      counts: { relayCount: number; directCount: number; totalCount: number };
    }> = [];
    const coordinator = new EmulatorStreamDemandCoordinator({
      onMergedDemand: (demand, counts) => {
        mergedCalls.push({ demand, counts });
      },
    });

    coordinator.updateDirectDemand('dev-ios', 1, true);
    coordinator.updateRelayDemand({ deviceId: 'dev-ios', subscriberCount: 2, requestKeyFrame: true });
    coordinator.resetRelayDemand();
    coordinator.resetDirectDemand();

    expect(mergedCalls).toEqual([
      {
        demand: { deviceId: 'dev-ios', subscriberCount: 1, requestKeyFrame: true },
        counts: { relayCount: 0, directCount: 1, totalCount: 1 },
      },
      {
        demand: { deviceId: 'dev-ios', subscriberCount: 3, requestKeyFrame: true },
        counts: { relayCount: 2, directCount: 1, totalCount: 3 },
      },
      {
        demand: { deviceId: 'dev-ios', subscriberCount: 1 },
        counts: { relayCount: 0, directCount: 1, totalCount: 1 },
      },
      {
        demand: { deviceId: 'dev-ios', subscriberCount: 0 },
        counts: { relayCount: 0, directCount: 0, totalCount: 0 },
      },
    ]);
  });

  it('merges direct and relay demand, sends 0 relay frames when directCount > 0 && relayCount === 0, and exposes directStream in EmulatorManager availability', async () => {
    const encryptionKey = new Uint8Array(32).fill(11);
    const machine: Machine = {
      id: 'machine-direct-e2ee',
      encryptionKey,
      encryptionVariant: 'dataKey',
      metadata: {
        host: 'mac-mini',
        platform: 'darwin',
        happyCliVersion: '0.1.0',
        homeDir: '/Users/dev',
        happyHomeDir: '/Users/dev/.happy',
        happyLibDir: '/Users/dev/happy',
      },
      metadataVersion: 1,
      daemonState: null,
      daemonStateVersion: 0,
    };

    const machineClient = new ApiMachineClient('test-token', machine);
    const relayFrames: EmulatorEncryptedFrame[] = [];
    const fakeSocket = {
      connected: true,
      emit: vi.fn((event: string, payload: unknown) => {
        if (event === EMULATOR_FRAME_EVENT) {
          relayFrames.push(payload as EmulatorEncryptedFrame);
        }
      }),
      close: vi.fn(),
      io: { engine: { transport: { ws: { bufferedAmount: 0 } } } },
    };
    (machineClient as unknown as { socket: typeof fakeSocket }).socket = fakeSocket;

    const harness = createAndroidIntegrationHarness();
    let directServer: EmulatorDirectStreamServer | null = null;
    const manager = new EmulatorManager({
      machineId: machine.id,
      hostPlatform: 'darwin',
      androidBackend: harness.backend as unknown as AndroidEmulatorBackend,
      iosBackend: harness.iosBackend as unknown as IosEmulatorBackend,
      getDirectStreamEndpoint: () => directServer?.getEndpoint(),
    });
    managersToDispose.push(manager);

    let bridge!: EmulatorStreamBridge;
    const coordinator = new EmulatorStreamDemandCoordinator({
      onMergedDemand: (demand) => bridge.handleDemand(demand),
    });

    directServer = new EmulatorDirectStreamServer({
      host: '127.0.0.1',
      onDirectDemandChange: (deviceId, count, requestKeyFrame) => {
        coordinator.updateDirectDemand(deviceId, count, requestKeyFrame);
      },
      onEncryptedInput: ({ deviceId, payload }) => {
        machineClient.handleEmulatorInput({ deviceId, payload });
      },
    });
    serversToStop.push(directServer);
    const endpoint = (await directServer.start())!;

    bridge = new EmulatorStreamBridge({
      manager,
      sendPacket: (outbound) => {
        const counts = coordinator.getCounts(outbound.deviceId);
        machineClient.sendEmulatorPacket(outbound, {
          sendToRelay: counts.relayCount > 0,
          onEncryptedFrame:
            counts.directCount > 0
              ? (relayedFrame) => {
                  directServer?.broadcastFrame(relayedFrame);
                }
              : undefined,
        });
      },
      isBackpressured: (deviceId) => {
        const hasRelay = deviceId
          ? coordinator.getRelayCount(deviceId) > 0
          : coordinator.hasAnyRelayDemand();
        return hasRelay && machineClient.isEmulatorStreamBackpressured();
      },
    });
    bridgesToDispose.push(bridge);

    machineClient.setRPCHandlers({
      spawnSession: vi.fn(),
      stopSession: vi.fn(),
      requestShutdown: vi.fn(),
      orchestratorCancel: vi.fn(),
      orchestratorReconcile: vi.fn(async () => {}),
      updateCli: vi.fn(),
      checkCliUpdate: vi.fn(),
      updateAgentCli: vi.fn(),
      cliUpdatePreflight: vi.fn(),
      emulatorStreamDemand: (demand) => coordinator.updateRelayDemand(demand),
      emulatorStreamInput: (deviceId, event) => bridge.handleInput(deviceId, event),
      emulatorStreamDisconnect: () => coordinator.resetRelayDemand(),
    });

    // Verify EmulatorManager exposes directStream endpoint in getAvailability / devices / status.
    const avail = await manager.getAvailability();
    expect(avail.directStream).toEqual(endpoint);
    const devicesRes = await manager.devices();
    expect(devicesRes.availability.directStream).toEqual(endpoint);
    const statusRes = await manager.status();
    expect(statusRes.availability?.directStream).toEqual(endpoint);

    // Attach Android emulator and prime SPS/PPS + IDR.
    await manager.attach({ projectPath: '/repo/app', platform: 'android' });
    const spsPps = makeH264Frame(0x67, { config: true, keyFrame: false });
    const idr = makeH264Frame(0x65, { config: false, keyFrame: true });
    const p1 = makeH264Frame(0x41, { config: false, keyFrame: false });
    harness.registry.pushFrame(harness.deviceId, spsPps);
    harness.registry.pushFrame(harness.deviceId, idr);

    // Connect a LAN direct client only (directCount = 1, relayCount = 0).
    const directClient = await connectDirectClient(`${endpoint.urls[0]}?token=${endpoint.token}`);
    clientsToClose.push(directClient);

    directClient.ws.send(JSON.stringify({ type: 'subscribe', deviceId: harness.deviceId }));
    // Expect: subscribed + live state + config + IDR (4 messages)
    const initialMessages = await directClient.waitForCount(4);
    expect(initialMessages[0]).toEqual({
      type: 'subscribed',
      deviceId: harness.deviceId,
      ok: true,
    });
    expect(coordinator.getCounts(harness.deviceId)).toEqual({
      relayCount: 0,
      directCount: 1,
      totalCount: 1,
    });

    // Decrypt direct frames and verify ZERO frames were emitted to the cloud relay!
    expect(relayFrames).toHaveLength(0);
    const directFrame1 = initialMessages[1];
    expect(directFrame1.type).toBe('frame');
    if (directFrame1.type === 'frame') {
      expect(directFrame1.frame.machineId).toBe(machine.id);
      const packet = EmulatorStreamPacketSchema.parse(
        decrypt(encryptionKey, 'dataKey', decodeBase64(directFrame1.frame.payload)),
      );
      expect(packet).toMatchObject({ t: 'state', state: 'live', codec: 'h264' });
    }

    // Even if cloud relay socket is congested, direct-only device must not drop P-frames!
    fakeSocket.io.engine.transport.ws.bufferedAmount = 10 * 1024 * 1024;
    const directP1Promise = directClient.nextMessage();
    harness.registry.pushFrame(harness.deviceId, p1);
    const directP1Msg = await directP1Promise;
    expect(directP1Msg.type).toBe('frame');
    expect(relayFrames).toHaveLength(0);
    fakeSocket.io.engine.transport.ws.bufferedAmount = 0;

    // Direct E2EE input goes straight through ApiMachineClient -> EmulatorStreamBridge -> Android backend!
    const touchInput: EmulatorStreamInputEvent = {
      kind: 'touch',
      phase: 'down',
      x: 0.4,
      y: 0.6,
      pointerId: 0,
    };
    const encryptedInput = encodeBase64(encrypt(encryptionKey, 'dataKey', touchInput));
    directClient.ws.send(
      JSON.stringify({ type: 'input', deviceId: harness.deviceId, payload: encryptedInput }),
    );
    await vi.waitFor(() => {
      expect(harness.backend.touch).toHaveBeenCalledWith(harness.deviceId, 'down', 0.4, 0.6);
    });

    // Now a relay viewer ALSO joins (directCount = 1, relayCount = 1 -> totalCount = 2).
    machineClient.handleEmulatorStreamDemand({
      deviceId: harness.deviceId,
      subscriberCount: 1,
      requestKeyFrame: true,
    });
    expect(coordinator.getCounts(harness.deviceId)).toEqual({
      relayCount: 1,
      directCount: 1,
      totalCount: 2,
    });
    // Relay viewer gets replayed state + config + IDR.
    expect(relayFrames.length).toBe(3);

    // Subsequent live frame goes to BOTH direct and relay.
    relayFrames.length = 0;
    const p2 = makeH264Frame(0x42, { config: false, keyFrame: false });
    const countBeforeP2 = directClient.messages.length;
    harness.registry.pushFrame(harness.deviceId, p2);
    await directClient.waitForCount(countBeforeP2 + 1);
    expect(relayFrames).toHaveLength(1);

    // Cloud relay disconnects -> relayCount resets to 0, but direct stream keeps working!
    fakeSocket.connected = false;
    coordinator.resetRelayDemand();
    expect(coordinator.getCounts(harness.deviceId)).toEqual({
      relayCount: 0,
      directCount: 1,
      totalCount: 1,
    });
    expect(bridge.listActiveDeviceIds()).toEqual([harness.deviceId]);

    relayFrames.length = 0;
    const p3 = makeH264Frame(0x43, { config: false, keyFrame: false });
    const countBeforeP3 = directClient.messages.length;
    harness.registry.pushFrame(harness.deviceId, p3);
    await directClient.waitForCount(countBeforeP3 + 1);
    expect(relayFrames).toHaveLength(0);

    // Direct client disconnects -> totalCount drops to 0 and bridge deactivates channel.
    await directClient.close();
    await vi.waitFor(() => {
      expect(coordinator.getCounts(harness.deviceId).totalCount).toBe(0);
    });
    expect(bridge.listActiveDeviceIds()).toEqual([]);

    machineClient.shutdown();
  });
});
