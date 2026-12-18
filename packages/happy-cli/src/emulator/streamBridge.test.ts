import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMULATOR_FRAME_EVENT,
  EMULATOR_INPUT_EVENT,
  EMULATOR_STREAM_DEMAND_EVENT,
  EmulatorEncryptedFrameSchema,
  EmulatorStreamPacketSchema,
  type EmulatorEncryptedFrame,
  type EmulatorStreamDemand,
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
import {
  IosEmulatorError,
  type IosEmulatorBackend,
  type IosFfmpegH264StreamCallbacks,
  type MjpegFrameStreamCallbacks,
} from './ios';
import { EmulatorManager } from './manager';
import {
  EmulatorStreamBridge,
  type EmulatorOutboundStreamPacket,
} from './streamBridge';

function buildMinimalJpeg(width: number, height: number, fillByte = 0x42): Buffer {
  const buf = Buffer.alloc(18, fillByte);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4); // segment length
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[16] = 0xff;
  buf[17] = 0xd9; // EOI
  return buf;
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

function createAndroidHarness() {
  const registry = new ScrcpyVideoRegistry();
  const deviceId = 'emulator-5554';

  const devices = [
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
  ];

  let activeQuality: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native' = 'smooth';
  const closeSpy = vi.fn();

  const backend = {
    platform: 'android' as const,
    streamCodec: 'h264' as const,
    checkAvailability: vi.fn(async () => ({
      available: true,
      devices,
      message: 'Ready',
      sdkPath: '/sdk',
      adbPath: '/sdk/platform-tools/adb',
      emulatorPath: '/sdk/emulator/emulator',
    })),
    ownsDevice: vi.fn(async (id: string) => id === deviceId || id === 'Pixel_8_API_35'),
    resolveDeviceId: vi.fn(async () => deviceId),
    startSession: vi.fn(async (_id: string, opts?: { quality?: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native' }) => {
      activeQuality = opts?.quality ?? 'smooth';
      registry.register(deviceId, closeSpy, activeQuality);
      registry.pushMeta(deviceId, { codecId: 'h264', width: 1080, height: 2400 });
      return {
        deviceId,
        platform: 'android' as const,
        streamCodec: 'h264' as const,
        quality: activeQuality,
        qualityConfig: { maxSize: 720, maxFps: 30, videoBitRate: 1_000_000 },
        videoSize: { width: 1080, height: 2400 },
      };
    }),
    stopSession: vi.fn(async (id: string) => {
      registry.stop(id);
    }),
    shutdownDevice: vi.fn(async (id: string) => {
      registry.stop(id);
    }),
    setQuality: vi.fn(async (id: string, preset: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native') => {
      activeQuality = preset;
      const width = preset === 'hd' ? 1440 : 1080;
      const height = preset === 'hd' ? 3200 : 2400;
      registry.register(id, closeSpy, preset, { preserveSubscribers: true });
      registry.pushMeta(id, { codecId: 'h264', width, height });
      return {
        deviceId: id,
        platform: 'android' as const,
        streamCodec: 'h264' as const,
        quality: preset,
        qualityConfig: { maxSize: width, maxFps: 30, videoBitRate: 4_000_000 },
        videoSize: { width, height },
      };
    }),
    subscribeVideo: vi.fn((id: string, subscriber: Parameters<ScrcpyVideoRegistry['subscribe']>[1]) =>
      registry.subscribe(id, subscriber),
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

  return { deviceId, registry, backend, closeSpy };
}

function createIosHarness() {
  const udid = '11111111-2222-3333-4444-555555555555';
  const devices = [
    {
      id: udid,
      udid,
      platform: 'ios' as const,
      kind: 'simulator' as const,
      name: 'iPhone 16 Pro',
      osVersion: '18.2',
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2',
      state: 'booted' as const,
      resolution: { width: 1206, height: 2622 },
    },
  ];

  type FakeMjpegStream = {
    callbacks: MjpegFrameStreamCallbacks;
    started: boolean;
    stopped: boolean;
    quality: string;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    setQuality: ReturnType<typeof vi.fn>;
  };

  const createdStreams: FakeMjpegStream[] = [];

  const backend = {
    platform: 'ios' as const,
    kind: 'simulator' as const,
    streamCodec: 'mjpeg' as const,
    checkAvailability: vi.fn(async () => ({
      available: true,
      devices,
      simctlAvailable: true,
      serveSimAvailable: true,
    })),
    ownsDevice: vi.fn(async (id: string) => id === udid || id === 'iPhone 16 Pro'),
    resolveDeviceId: vi.fn(async () => udid),
    startSession: vi.fn(async (_id: string, opts?: { quality?: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native' }) => ({
      deviceId: udid,
      udid,
      streamUrl: 'http://127.0.0.1:4100/stream.mjpeg',
      wsUrl: 'ws://127.0.0.1:4100/ws',
      axUrl: 'http://127.0.0.1:4100/ax',
      helperPid: 4242,
      streamCodec: 'mjpeg' as const,
      quality: opts?.quality ?? 'smooth',
    })),
    stopSession: vi.fn(async () => {
      for (const stream of createdStreams) {
        stream.stop();
      }
    }),
    shutdown: vi.fn(async () => {}),
    setQuality: vi.fn((_id: string, preset: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native') => {
      for (const stream of createdStreams) {
        if (!stream.stopped) {
          stream.setQuality(preset);
        }
      }
      return { preset, maxHeight: 1080, fps: preset === 'hd60' ? 60 : 30, jpegQuality: 85 };
    }),
    createFrameStream: vi.fn(
      (_target: unknown, callbacks: MjpegFrameStreamCallbacks, opts?: { quality?: string }) => {
        const stream: FakeMjpegStream = {
          callbacks,
          started: false,
          stopped: false,
          quality: opts?.quality ?? 'smooth',
          start: vi.fn(() => {
            stream.started = true;
            stream.stopped = false;
          }),
          stop: vi.fn(() => {
            stream.stopped = true;
            stream.started = false;
          }),
          setQuality: vi.fn((preset: string) => {
            stream.quality = preset;
          }),
        };
        createdStreams.push(stream);
        return stream;
      },
    ),
    touch: vi.fn(async () => {}),
    tap: vi.fn(async () => {}),
    swipe: vi.fn(async () => {}),
    gesture: vi.fn(async () => {}),
    typeText: vi.fn(async () => {}),
    pressKey: vi.fn(async () => {}),
    button: vi.fn(async () => {}),
    rotate: vi.fn(async () => {}),
  };

  return { udid, backend, createdStreams };
}

describe('EmulatorStreamBridge', () => {
  let bridges: EmulatorStreamBridge[] = [];
  let managers: EmulatorManager[] = [];

  afterEach(async () => {
    for (const bridge of bridges) {
      bridge.dispose();
    }
    bridges = [];
    for (const manager of managers) {
      await manager.dispose();
    }
    managers = [];
    vi.useRealTimers();
  });

  function setup(options?: {
    now?: () => number;
    isBackpressured?: () => boolean;
    maxQueuedFrames?: number;
    backpressureRetryMs?: number;
    sendPacket?: (outbound: EmulatorOutboundStreamPacket) => void | Promise<void>;
  }) {
    const android = createAndroidHarness();
    const ios = createIosHarness();
    let tick = 1_700_000_000_000;
    const now = options?.now ?? (() => (tick += 10));

    const manager = new EmulatorManager({
      machineId: 'machine-1',
      hostPlatform: 'darwin',
      androidBackend: android.backend as unknown as AndroidEmulatorBackend,
      iosBackend: ios.backend as unknown as IosEmulatorBackend,
      now,
    });
    managers.push(manager);

    const emitted: EmulatorOutboundStreamPacket[] = [];
    const bridge = new EmulatorStreamBridge({
      manager,
      sendPacket:
        options?.sendPacket ??
        ((outbound) => {
          // Every emitted packet must conform to the shared happy-wire contract.
          EmulatorStreamPacketSchema.parse(outbound.packet);
          emitted.push(outbound);
        }),
      isBackpressured: options?.isBackpressured,
      maxQueuedFrames: options?.maxQueuedFrames,
      backpressureRetryMs: options?.backpressureRetryMs,
      now,
    });
    bridges.push(bridge);

    return { android, ios, manager, bridge, emitted };
  }

  it('gates Android H.264 publishing by viewer demand (0 -> 1 -> 0)', async () => {
    const { android, manager, bridge, emitted } = setup();
    await manager.attach({ projectPath: '/repo/app', platform: 'android' });

    const spsPps = makeH264Frame(0x67, { config: true, keyFrame: false });
    const idr = makeH264Frame(0x65, { config: false, keyFrame: true, pts: 1000n });
    const p1 = makeH264Frame(0x41, { config: false, keyFrame: false, pts: 2000n });

    // Subscriber count is 0: frames pushed to registry must emit nothing.
    android.registry.pushFrame(android.deviceId, spsPps);
    android.registry.pushFrame(android.deviceId, idr);
    expect(emitted).toHaveLength(0);
    expect(android.backend.subscribeVideo).not.toHaveBeenCalled();

    // Explicit 0 demand stays idle.
    bridge.handleDemand({ deviceId: android.deviceId, subscriberCount: 0 });
    expect(emitted).toHaveLength(0);

    // 0 -> 1 transitions to live, subscribes, and replays cached config + IDR from registry.
    bridge.handleDemand({
      deviceId: android.deviceId,
      subscriberCount: 1,
      requestKeyFrame: true,
    });

    expect(android.backend.subscribeVideo).toHaveBeenCalledTimes(1);
    expect(manager.getStreamSession(android.deviceId)?.status).toBe('streaming');

    // Should have: live state + config + IDR (no duplicates).
    expect(emitted).toHaveLength(3);
    expect(emitted[0].packet).toMatchObject({
      t: 'state',
      state: 'live',
      codec: 'h264',
      quality: 'smooth',
      width: 1080,
      height: 2400,
      orientation: 'portrait',
    });
    expect(emitted[1]).toMatchObject({
      deviceId: android.deviceId,
      seq: 1,
      codec: 'h264',
      config: true,
      keyFrame: false,
    });
    expect(emitted[1].packet).toMatchObject({
      t: 'frame',
      codec: 'h264',
      seq: 1,
      config: true,
      keyFrame: false,
      width: 1080,
      height: 2400,
      orientation: 'portrait',
      dataBase64: spsPps.data.toString('base64'),
    });
    expect(emitted[2]).toMatchObject({
      deviceId: android.deviceId,
      seq: 2,
      codec: 'h264',
      config: false,
      keyFrame: true,
    });
    expect(emitted[2].packet).toMatchObject({
      t: 'frame',
      codec: 'h264',
      seq: 2,
      keyFrame: true,
      config: false,
      dataBase64: idr.data.toString('base64'),
    });

    // Live P-frame streams through immediately.
    android.registry.pushFrame(android.deviceId, p1);
    expect(emitted).toHaveLength(4);
    expect(emitted[3].packet).toMatchObject({
      t: 'frame',
      codec: 'h264',
      seq: 3,
      keyFrame: false,
      config: false,
      dataBase64: p1.data.toString('base64'),
    });

    // 1 -> 0 unsubscribes and emits zero frames afterwards.
    bridge.handleDemand({ deviceId: android.deviceId, subscriberCount: 0 });
    expect(manager.getStreamSession(android.deviceId)?.status).toBe('attached');
    expect(bridge.listActiveDeviceIds()).toEqual([]);

    const countBefore = emitted.length;
    android.registry.pushFrame(
      android.deviceId,
      makeH264Frame(0x41, { config: false, keyFrame: false, pts: 3000n }),
    );
    expect(emitted).toHaveLength(countBefore);
  });

  it('replays latest H.264 config + keyframe when a second viewer joins with requestKeyFrame', async () => {
    const { android, manager, bridge, emitted } = setup();
    await manager.attach({ projectPath: '/repo/app', platform: 'android' });

    bridge.handleDemand({ deviceId: android.deviceId, subscriberCount: 1, requestKeyFrame: true });

    const spsPps = makeH264Frame(0x67, { config: true, keyFrame: false });
    const idr1 = makeH264Frame(0x65, { config: false, keyFrame: true });
    const p1 = makeH264Frame(0x41, { config: false, keyFrame: false });
    const idr2 = makeH264Frame(0x66, { config: false, keyFrame: true });
    const p2 = makeH264Frame(0x42, { config: false, keyFrame: false });

    android.registry.pushFrame(android.deviceId, spsPps);
    android.registry.pushFrame(android.deviceId, idr1);
    android.registry.pushFrame(android.deviceId, p1);
    android.registry.pushFrame(android.deviceId, idr2);
    android.registry.pushFrame(android.deviceId, p2);

    emitted.length = 0;

    // 2nd viewer joins while already active.
    bridge.handleDemand({
      deviceId: android.deviceId,
      subscriberCount: 2,
      requestKeyFrame: true,
    });

    // Must not re-subscribe to backend, and must emit state + SPS/PPS config + latest IDR (idr2, not idr1 or P-frames).
    expect(android.backend.subscribeVideo).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(3);
    expect(emitted[0].packet).toMatchObject({ t: 'state', state: 'live', codec: 'h264' });
    expect(emitted[1].packet).toMatchObject({
      t: 'frame',
      codec: 'h264',
      config: true,
      keyFrame: false,
      dataBase64: spsPps.data.toString('base64'),
    });
    expect(emitted[2].packet).toMatchObject({
      t: 'frame',
      codec: 'h264',
      config: false,
      keyFrame: true,
      dataBase64: idr2.data.toString('base64'),
    });
    // Monotonic sequence numbers preserved across replays.
    expect(emitted[0].seq).toBeLessThan(emitted[1].seq);
    expect(emitted[1].seq).toBeLessThan(emitted[2].seq);
  });

  it('streams iOS MJPEG frames, caches latest frame for new viewers, and emits reconnecting/live states on stream errors', async () => {
    const { ios, manager, bridge, emitted } = setup();
    await manager.attach({ projectPath: '/repo/ios-app', platform: 'ios' });

    bridge.handleDemand({ deviceId: ios.udid, subscriberCount: 1, requestKeyFrame: true });
    expect(ios.createdStreams).toHaveLength(1);
    expect(ios.createdStreams[0].started).toBe(true);

    expect(emitted).toHaveLength(1);
    expect(emitted[0].packet).toMatchObject({
      t: 'state',
      state: 'live',
      codec: 'mjpeg',
      quality: 'smooth',
    });

    const jpeg1 = buildMinimalJpeg(720, 1560, 0x11);
    const jpeg2 = buildMinimalJpeg(1560, 720, 0x22);
    ios.createdStreams[0].callbacks.onFrame(jpeg1);
    ios.createdStreams[0].callbacks.onFrame(jpeg2);

    expect(emitted).toHaveLength(3);
    expect(emitted[1].packet).toMatchObject({
      t: 'frame',
      codec: 'mjpeg',
      width: 720,
      height: 1560,
      orientation: 'portrait',
      keyFrame: true,
      dataBase64: jpeg1.toString('base64'),
    });
    expect(emitted[2].packet).toMatchObject({
      t: 'frame',
      codec: 'mjpeg',
      width: 1560,
      height: 720,
      orientation: 'landscape',
      keyFrame: true,
      dataBase64: jpeg2.toString('base64'),
    });

    // New viewer joins -> immediately receives state + cached jpeg2.
    emitted.length = 0;
    bridge.handleDemand({ deviceId: ios.udid, subscriberCount: 2, requestKeyFrame: true });
    expect(emitted).toHaveLength(2);
    expect(emitted[0].packet).toMatchObject({ t: 'state', state: 'live', codec: 'mjpeg' });
    expect(emitted[1].packet).toMatchObject({
      t: 'frame',
      codec: 'mjpeg',
      width: 1560,
      height: 720,
      orientation: 'landscape',
      keyFrame: true,
      dataBase64: jpeg2.toString('base64'),
    });

    // Stream error transitions to reconnecting; next frame transitions back to live.
    emitted.length = 0;
    ios.createdStreams[0].callbacks.onError('socket hang up');
    expect(emitted).toHaveLength(1);
    expect(emitted[0].packet).toMatchObject({
      t: 'state',
      state: 'reconnecting',
      codec: 'mjpeg',
      error: 'socket hang up',
    });

    const jpeg3 = buildMinimalJpeg(720, 1560, 0x33);
    ios.createdStreams[0].callbacks.onFrame(jpeg3);
    expect(emitted).toHaveLength(3);
    expect(emitted[1].packet).toMatchObject({ t: 'state', state: 'live', codec: 'mjpeg' });
    expect(emitted[2].packet).toMatchObject({
      t: 'frame',
      codec: 'mjpeg',
      dataBase64: jpeg3.toString('base64'),
    });

    // Demand drops to 0 -> stream stops cleanly.
    bridge.handleDemand({ deviceId: ios.udid, subscriberCount: 0 });
    expect(ios.createdStreams[0].stopped).toBe(true);
  });

  it('emits state transitions on Android & iOS quality changes, rotation, and detach/re-attach', async () => {
    const { android, ios, manager, bridge, emitted } = setup();
    await manager.attach({ projectPath: '/repo/android', platform: 'android' });
    await manager.attach({ projectPath: '/repo/ios', platform: 'ios' });

    // Quality change while subscriberCount === 0 must emit nothing.
    await manager.setQuality({ deviceId: android.deviceId, quality: 'standard' });
    expect(emitted).toHaveLength(0);

    // Subscribe to both devices.
    bridge.handleDemand({ deviceId: android.deviceId, subscriberCount: 1 });
    bridge.handleDemand({ deviceId: ios.udid, subscriberCount: 1 });
    emitted.length = 0;

    // Android quality change -> reconnecting + live with updated dimensions & quality.
    await manager.setQuality({ deviceId: android.deviceId, quality: 'hd' });
    const androidStates = emitted
      .filter((item) => item.deviceId === android.deviceId && item.packet.t === 'state')
      .map((item) => item.packet);
    expect(androidStates.some((p) => p.t === 'state' && p.state === 'reconnecting' && p.quality === 'hd')).toBe(
      true,
    );
    expect(
      androidStates.some(
        (p) => p.t === 'state' && p.state === 'live' && p.quality === 'hd' && p.width === 1440,
      ),
    ).toBe(true);

    // iOS quality change -> reconnecting + live with hd60 while hot-switching the active stream in place.
    emitted.length = 0;
    const streamsBeforeQualitySwitch = ios.createdStreams.length;
    await manager.setQuality({ deviceId: ios.udid, quality: 'hd60' });
    const iosStates = emitted
      .filter((item) => item.deviceId === ios.udid && item.packet.t === 'state')
      .map((item) => item.packet);
    expect(
      iosStates.some(
        (p) => p.t === 'state' && p.state === 'reconnecting' && p.codec === 'mjpeg' && p.quality === 'hd60',
      ),
    ).toBe(true);
    expect(
      iosStates.some(
        (p) => p.t === 'state' && p.state === 'live' && p.codec === 'mjpeg' && p.quality === 'hd60',
      ),
    ).toBe(true);
    expect(ios.createdStreams.length).toBe(streamsBeforeQualitySwitch);
    expect(ios.createdStreams[streamsBeforeQualitySwitch - 1].stopped).toBe(false);
    expect(ios.createdStreams[streamsBeforeQualitySwitch - 1].quality).toBe('hd60');
    expect(ios.createdStreams[streamsBeforeQualitySwitch - 1].started).toBe(true);

    // Rotate emits updated orientation state.
    emitted.length = 0;
    await manager.rotate({ deviceId: android.deviceId, orientation: 'landscape' });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].packet).toMatchObject({
      t: 'state',
      orientation: 'landscape',
    });

    // Detach while viewer is connected emits stopped; re-attach resumes automatically.
    emitted.length = 0;
    await manager.detach({ deviceId: android.deviceId });
    expect(emitted.some((item) => item.packet.t === 'state' && item.packet.state === 'stopped')).toBe(
      true,
    );

    emitted.length = 0;
    await manager.attach({ projectPath: '/repo/android', platform: 'android' });
    expect(emitted.some((item) => item.packet.t === 'state' && item.packet.state === 'live')).toBe(
      true,
    );
  });

  it('drops stale H.264 P-frames under backpressure while never dropping SPS/PPS config packets', async () => {
    // Fake only the timers this bridge uses so unrelated scheduling primitives stay real under CI load.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    let backpressured = false;
    const { android, manager, bridge, emitted } = setup({
      isBackpressured: () => backpressured,
      backpressureRetryMs: 10,
    });

    await manager.attach({ projectPath: '/repo/app', platform: 'android' });
    bridge.handleDemand({ deviceId: android.deviceId, subscriberCount: 1 });
    emitted.length = 0;

    // Enable transport backpressure.
    backpressured = true;

    const configFrame = makeH264Frame(0x67, { config: true, keyFrame: false });
    const idrOld = makeH264Frame(0x65, { config: false, keyFrame: true });
    const p1 = makeH264Frame(0x41, { config: false, keyFrame: false });
    const p2 = makeH264Frame(0x42, { config: false, keyFrame: false });
    const idrNew = makeH264Frame(0x66, { config: false, keyFrame: true });

    android.registry.pushFrame(android.deviceId, configFrame);
    android.registry.pushFrame(android.deviceId, idrOld);
    android.registry.pushFrame(android.deviceId, p1);
    android.registry.pushFrame(android.deviceId, p2);
    android.registry.pushFrame(android.deviceId, idrNew);

    // Nothing emitted yet while backpressured; P-frames and stale IDR were dropped.
    expect(emitted).toHaveLength(0);
    const stats = bridge.getChannelStats(android.deviceId);
    expect(stats?.droppedFrames).toBeGreaterThanOrEqual(3); // p1, p2, and superseded idrOld

    // Clear backpressure and allow retry timer to drain queued packets.
    backpressured = false;
    await vi.advanceTimersByTimeAsync(15);

    // Both config packet and latest IDR must be delivered intact, in order!
    expect(emitted).toHaveLength(2);
    expect(emitted[0].packet).toMatchObject({
      t: 'frame',
      config: true,
      keyFrame: false,
      dataBase64: configFrame.data.toString('base64'),
    });
    expect(emitted[1].packet).toMatchObject({
      t: 'frame',
      config: false,
      keyFrame: true,
      dataBase64: idrNew.data.toString('base64'),
    });

    // After a P-frame drop during backpressure, subsequent P-frames remain skipped until next keyframe.
    emitted.length = 0;
    backpressured = true;
    android.registry.pushFrame(android.deviceId, p1);
    backpressured = false;
    // Still awaiting keyframe, so p2 must be skipped even after backpressure clears!
    android.registry.pushFrame(android.deviceId, p2);
    expect(emitted).toHaveLength(0);

    // Next IDR clears awaitingKeyFrame and resumes normal P-frame delivery.
    android.registry.pushFrame(android.deviceId, idrNew);
    android.registry.pushFrame(android.deviceId, p2);
    expect(emitted).toHaveLength(2);
    expect(emitted[0].packet).toMatchObject({ t: 'frame', keyFrame: true });
    expect(emitted[1].packet).toMatchObject({ t: 'frame', keyFrame: false, config: false });
  }, 20_000);

  it('dispatches fast one-way input events to Android and iOS backends', async () => {
    const { android, ios, manager, bridge } = setup();
    await manager.attach({ projectPath: '/repo/android', platform: 'android' });
    await manager.attach({ projectPath: '/repo/ios', platform: 'ios' });

    // Android inputs
    await bridge.handleInput(android.deviceId, {
      kind: 'touch',
      phase: 'down',
      x: 0.25,
      y: 0.5,
      pointerId: 0,
    });
    await bridge.handleInput(android.deviceId, {
      kind: 'touch',
      phase: 'move',
      x: 0.3,
      y: 0.55,
      pointerId: 0,
    });
    await bridge.handleInput(android.deviceId, {
      kind: 'touch',
      phase: 'cancel',
      x: 0.3,
      y: 0.55,
      pointerId: 0,
    });
    expect(android.backend.touch).toHaveBeenNthCalledWith(1, android.deviceId, 'down', 0.25, 0.5);
    expect(android.backend.touch).toHaveBeenNthCalledWith(2, android.deviceId, 'move', 0.3, 0.55);
    expect(android.backend.touch).toHaveBeenNthCalledWith(3, android.deviceId, 'up', 0.3, 0.55);

    await bridge.handleInput(android.deviceId, {
      kind: 'scroll',
      x: 0.5,
      y: 0.5,
      deltaX: 0,
      deltaY: 200,
    });
    expect(android.backend.swipe).toHaveBeenCalledWith(android.deviceId, 0.5, 0.5, 0.5, 0.3, 120);

    await bridge.handleInput(android.deviceId, { kind: 'key', action: 'down', key: 'Enter' });
    await bridge.handleInput(android.deviceId, { kind: 'key', action: 'up', key: 'Enter' });
    await bridge.handleInput(android.deviceId, { kind: 'key', action: 'press', key: 'x' });
    expect(android.backend.button).toHaveBeenCalledTimes(1);
    expect(android.backend.button).toHaveBeenCalledWith(android.deviceId, 'enter', {
      shift: undefined,
    });
    expect(android.backend.type).toHaveBeenCalledWith(android.deviceId, 'x');

    await bridge.handleInput(android.deviceId, { kind: 'text', text: 'hello', paste: true });
    expect(android.backend.type).toHaveBeenCalledWith(android.deviceId, 'hello', { paste: true });

    await bridge.handleInput(android.deviceId, { kind: 'button', button: 'back', longPress: false });
    expect(android.backend.button).toHaveBeenCalledWith(android.deviceId, 'back');

    // iOS inputs
    await bridge.handleInput(ios.udid, {
      kind: 'touch',
      phase: 'down',
      x: 0.1,
      y: 0.9,
      pointerId: 0,
      edge: 3,
    });
    await bridge.handleInput(ios.udid, {
      kind: 'touch',
      phase: 'move',
      x: 0.1,
      y: 0.6,
      pointerId: 0,
    });
    await bridge.handleInput(ios.udid, {
      kind: 'touch',
      phase: 'up',
      x: 0.1,
      y: 0.4,
      pointerId: 0,
    });
    expect(ios.backend.touch).toHaveBeenNthCalledWith(
      1,
      ios.udid,
      { type: 'begin', x: 0.1, y: 0.9, edge: 3 },
      { wsUrl: 'ws://127.0.0.1:4100/ws' },
    );
    expect(ios.backend.touch).toHaveBeenNthCalledWith(
      2,
      ios.udid,
      { type: 'move', x: 0.1, y: 0.6 },
      { wsUrl: 'ws://127.0.0.1:4100/ws' },
    );
    expect(ios.backend.touch).toHaveBeenNthCalledWith(
      3,
      ios.udid,
      { type: 'end', x: 0.1, y: 0.4 },
      { wsUrl: 'ws://127.0.0.1:4100/ws' },
    );

    await bridge.handleInput(ios.udid, {
      kind: 'scroll',
      x: 0.5,
      y: 0.5,
      deltaX: 100,
      deltaY: 0,
    });
    expect(ios.backend.swipe).toHaveBeenCalledWith(ios.udid, {
      fromX: 0.5,
      fromY: 0.5,
      toX: 0.4,
      toY: 0.5,
      durationMs: 120,
      wsUrl: 'ws://127.0.0.1:4100/ws',
    });

    // iOS key with fallback to code on invalid key error
    ios.backend.pressKey.mockRejectedValueOnce(
      new IosEmulatorError('emulator_invalid_argument', 'Unsupported key'),
    );
    await bridge.handleInput(ios.udid, {
      kind: 'key',
      action: 'down',
      key: 'CustomKey',
      code: 'Enter',
      shiftKey: true,
    });
    expect(ios.backend.pressKey).toHaveBeenNthCalledWith(1, ios.udid, 'CustomKey', {
      modifiers: { shift: true },
      wsUrl: 'ws://127.0.0.1:4100/ws',
    });
    expect(ios.backend.pressKey).toHaveBeenNthCalledWith(2, ios.udid, 'Enter', {
      modifiers: { shift: true },
      wsUrl: 'ws://127.0.0.1:4100/ws',
    });

    await bridge.handleInput(ios.udid, { kind: 'text', text: '你好', paste: false });
    expect(ios.backend.typeText).toHaveBeenCalledWith(ios.udid, '你好', {
      paste: false,
      wsUrl: 'ws://127.0.0.1:4100/ws',
    });

    await bridge.handleInput(ios.udid, { kind: 'button', button: 'home', longPress: false });
    expect(ios.backend.button).toHaveBeenCalledWith(ios.udid, 'home');
  });

  it('encrypts outgoing emulator-frame packets and decrypts incoming emulator-input events via ApiMachineClient', async () => {
    const encryptionKey = new Uint8Array(32).fill(7);
    const machine: Machine = {
      id: 'machine-e2ee',
      encryptionKey,
      encryptionVariant: 'dataKey',
      metadata: {
        host: 'dev-host',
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

    const client = new ApiMachineClient('test-token', machine);
    const emittedFrames: EmulatorEncryptedFrame[] = [];
    const fakeSocket = {
      connected: true,
      emit: vi.fn((event: string, payload: unknown) => {
        if (event === EMULATOR_FRAME_EVENT) {
          emittedFrames.push(EmulatorEncryptedFrameSchema.parse(payload));
        }
      }),
      close: vi.fn(),
      io: { engine: { transport: { ws: { bufferedAmount: 0 } } } },
    };
    (client as unknown as { socket: typeof fakeSocket }).socket = fakeSocket;

    const { android, manager } = setup();
    await manager.attach({ projectPath: '/repo/app', platform: 'android' });

    const e2eeBridge = new EmulatorStreamBridge({
      manager,
      sendPacket: (outbound) => client.sendEmulatorPacket(outbound),
      isBackpressured: () => client.isEmulatorStreamBackpressured(),
    });
    bridges.push(e2eeBridge);

    e2eeBridge.handleDemand({ deviceId: android.deviceId, subscriberCount: 1 });
    const keyFrame = makeH264Frame(0x65, { config: false, keyFrame: true });
    android.registry.pushFrame(android.deviceId, keyFrame);

    expect(emittedFrames).toHaveLength(2);
    const decryptedState = EmulatorStreamPacketSchema.parse(
      decrypt(encryptionKey, 'dataKey', decodeBase64(emittedFrames[0].payload)),
    );
    expect(decryptedState).toMatchObject({ t: 'state', state: 'live', codec: 'h264' });

    const decryptedFrame = EmulatorStreamPacketSchema.parse(
      decrypt(encryptionKey, 'dataKey', decodeBase64(emittedFrames[1].payload)),
    );
    expect(decryptedFrame).toMatchObject({
      t: 'frame',
      codec: 'h264',
      keyFrame: true,
      config: false,
      dataBase64: keyFrame.data.toString('base64'),
    });

    // Verify encrypted emulator-input envelope round-trip through ApiMachineClient's handlers.
    const demandSpy = vi.fn((demand: EmulatorStreamDemand) => e2eeBridge.handleDemand(demand));
    const inputSpy = vi.fn((devId: string, ev: EmulatorStreamInputEvent) =>
      e2eeBridge.handleInput(devId, ev),
    );
    client.setRPCHandlers({
      spawnSession: vi.fn(),
      stopSession: vi.fn(),
      requestShutdown: vi.fn(),
      orchestratorCancel: vi.fn(),
      orchestratorReconcile: vi.fn(async () => {}),
      updateCli: vi.fn(),
      checkCliUpdate: vi.fn(),
      updateAgentCli: vi.fn(),
      cliUpdatePreflight: vi.fn(),
      emulatorStreamDemand: demandSpy,
      emulatorStreamInput: inputSpy,
      emulatorStreamDisconnect: () => e2eeBridge.resetAllDemand(),
    });

    // Verify backpressure detection threshold on socket ws bufferedAmount.
    expect(client.isEmulatorStreamBackpressured()).toBe(false);
    fakeSocket.io.engine.transport.ws.bufferedAmount = 2 * 1024 * 1024;
    expect(client.isEmulatorStreamBackpressured()).toBe(true);

    // Verify incoming emulator-stream-demand & encrypted emulator-input through ApiMachineClient.
    client.handleEmulatorStreamDemand({
      deviceId: android.deviceId,
      subscriberCount: 2,
      requestKeyFrame: true,
    });
    expect(demandSpy).toHaveBeenCalledWith({
      deviceId: android.deviceId,
      subscriberCount: 2,
      requestKeyFrame: true,
    });

    const rawInput: EmulatorStreamInputEvent = {
      kind: 'touch',
      phase: 'down',
      x: 0.5,
      y: 0.5,
      pointerId: 0,
    };
    const encryptedInputPayload = encodeBase64(encrypt(encryptionKey, 'dataKey', rawInput));
    client.handleEmulatorInput({
      deviceId: android.deviceId,
      payload: encryptedInputPayload,
    });
    // Allow microtask dispatch to complete.
    await Promise.resolve();
    expect(inputSpy).toHaveBeenCalledWith(android.deviceId, rawInput);
    expect(android.backend.touch).toHaveBeenCalledWith(android.deviceId, 'down', 0.5, 0.5);

    // Wrong key ciphertext must be silently dropped without dispatching.
    const wrongKey = new Uint8Array(32).fill(99);
    client.handleEmulatorInput({
      deviceId: android.deviceId,
      payload: encodeBase64(encrypt(wrongKey, 'dataKey', rawInput)),
    });
    await Promise.resolve();
    expect(inputSpy).toHaveBeenCalledTimes(1);

    // Ensure event name constants are wired as expected.
    expect(EMULATOR_STREAM_DEMAND_EVENT).toBe('emulator-stream-demand');
    expect(EMULATOR_INPUT_EVENT).toBe('emulator-input');
    expect(EMULATOR_FRAME_EVENT).toBe('emulator-frame');

    client.shutdown();
    expect(fakeSocket.close).toHaveBeenCalledTimes(1);
  });

  it('drops excess P-frames when async sendPacket backs up while preserving config packets', async () => {
    const sent: EmulatorOutboundStreamPacket[] = [];
    const resolvers: Array<() => void> = [];
    const { android, manager, bridge } = setup({
      maxQueuedFrames: 1,
      sendPacket: (outbound) => {
        EmulatorStreamPacketSchema.parse(outbound.packet);
        sent.push(outbound);
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    await manager.attach({ projectPath: '/repo/app', platform: 'android' });
    bridge.handleDemand({ deviceId: android.deviceId, subscriberCount: 1 });
    // First packet is the live state packet currently in flight.
    expect(sent).toHaveLength(1);
    expect(sent[0].packet.t).toBe('state');

    const configFrame = makeH264Frame(0x67, { config: true, keyFrame: false });
    const p1 = makeH264Frame(0x41, { config: false, keyFrame: false });
    const p2 = makeH264Frame(0x42, { config: false, keyFrame: false });
    const p3 = makeH264Frame(0x43, { config: false, keyFrame: false });

    android.registry.pushFrame(android.deviceId, configFrame);
    android.registry.pushFrame(android.deviceId, p1);
    android.registry.pushFrame(android.deviceId, p2);
    android.registry.pushFrame(android.deviceId, p3);

    // p2 and p3 exceed maxQueuedFrames=1 and must be dropped, while configFrame & p1 stay queued.
    expect(bridge.getChannelStats(android.deviceId)?.droppedFrames).toBe(2);

    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      next();
      await Promise.resolve();
    }

    // Delivered: state + configFrame + p1 (config never dropped).
    expect(sent).toHaveLength(3);
    expect(sent[1].packet).toMatchObject({
      t: 'frame',
      config: true,
      dataBase64: configFrame.data.toString('base64'),
    });
    expect(sent[2].packet).toMatchObject({
      t: 'frame',
      config: false,
      keyFrame: false,
      dataBase64: p1.data.toString('base64'),
    });
  });

  it('streams iOS H.264 via ffmpeg, restarts on quality change, and seamlessly downgrades channel codec to mjpeg on Tier-3 fallback', async () => {
    const udid = '22222222-3333-4444-5555-666666666666';
    type FakeIosVideoStream = {
      callbacks: IosFfmpegH264StreamCallbacks;
      quality: string;
      started: boolean;
      stopped: boolean;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      setQuality: ReturnType<typeof vi.fn>;
    };
    const videoStreams: FakeIosVideoStream[] = [];
    const android = createAndroidHarness();
    const iosBackend = {
      platform: 'ios' as const,
      kind: 'simulator' as const,
      streamCodec: 'mjpeg' as const,
      checkAvailability: vi.fn(async () => ({
        available: true,
        devices: [
          {
            id: udid,
            udid,
            platform: 'ios' as const,
            kind: 'simulator' as const,
            name: 'iPhone 16 Pro Max',
            osVersion: '18.2',
            runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2',
            state: 'booted' as const,
            resolution: { width: 1320, height: 2868 },
          },
        ],
        simctlAvailable: true,
        serveSimAvailable: true,
        ffmpegAvailable: true,
        ffmpegPath: '/opt/homebrew/bin/ffmpeg',
        h264VideotoolboxAvailable: true,
        h264Encoder: 'h264_videotoolbox' as const,
      })),
      getCachedFfmpegCapabilities: vi.fn(() => ({
        available: true,
        path: '/opt/homebrew/bin/ffmpeg',
        h264Videotoolbox: true,
        libx264: true,
        preferredEncoder: 'h264_videotoolbox' as const,
      })),
      ownsDevice: vi.fn(async (id: string) => id === udid),
      resolveDeviceId: vi.fn(async () => udid),
      startSession: vi.fn(async (_id: string, opts?: { quality?: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native' }) => ({
        deviceId: udid,
        udid,
        streamUrl: 'http://127.0.0.1:4200/stream.mjpeg',
        wsUrl: 'ws://127.0.0.1:4200/ws',
        axUrl: 'http://127.0.0.1:4200/ax',
        helperPid: 5151,
        streamCodec: 'mjpeg' as const,
        quality: opts?.quality ?? 'smooth',
      })),
      stopSession: vi.fn(async () => {
        for (const s of videoStreams) s.stop();
      }),
      shutdown: vi.fn(async () => {}),
      setQuality: vi.fn((_id: string, preset: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native') => {
        for (const s of videoStreams) {
          if (!s.stopped) {
            s.setQuality(preset);
          }
        }
        return {
          preset,
          maxHeight: 1280,
          fps: 30,
          bitRateBps: 3_000_000,
          jpegQuality: 82,
        };
      }),
      createVideoStream: vi.fn(
        (_target: unknown, callbacks: IosFfmpegH264StreamCallbacks, opts?: { quality?: string }) => {
          const stream: FakeIosVideoStream = {
            callbacks,
            quality: opts?.quality ?? 'smooth',
            started: false,
            stopped: false,
            start: vi.fn(() => {
              stream.started = true;
              stream.stopped = false;
            }),
            stop: vi.fn(() => {
              stream.stopped = true;
              stream.started = false;
            }),
            setQuality: vi.fn((preset: string) => {
              stream.quality = preset;
            }),
          };
          videoStreams.push(stream);
          return stream;
        },
      ),
      createFrameStream: vi.fn(),
    };

    let tick = 1_700_000_000_000;
    const manager = new EmulatorManager({
      machineId: 'mac-mini',
      hostPlatform: 'darwin',
      androidBackend: android.backend as unknown as AndroidEmulatorBackend,
      iosBackend: iosBackend as unknown as IosEmulatorBackend,
      now: () => (tick += 10),
    });
    managers.push(manager);

    const emitted: EmulatorOutboundStreamPacket[] = [];
    const bridge = new EmulatorStreamBridge({
      manager,
      sendPacket: (outbound) => {
        EmulatorStreamPacketSchema.parse(outbound.packet);
        emitted.push(outbound);
      },
      now: () => (tick += 10),
    });
    bridges.push(bridge);

    await manager.attach({ projectPath: '/repo/ios', platform: 'ios' });
    expect(manager.getStreamSession(udid)?.codec).toBe('h264');

    bridge.handleDemand({ deviceId: udid, subscriberCount: 1, requestKeyFrame: true });
    expect(videoStreams).toHaveLength(1);
    expect(videoStreams[0].quality).toBe('smooth');
    expect(emitted[0].packet).toMatchObject({ t: 'state', state: 'live', codec: 'h264', quality: 'smooth' });

    // Emit meta + SPS/PPS config + IDR
    const spsPps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f]);
    const idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
    videoStreams[0].callbacks.onMeta({ width: 332, height: 720 });
    videoStreams[0].callbacks.onFrame({ config: true, keyFrame: false, data: spsPps });
    videoStreams[0].callbacks.onFrame({ config: false, keyFrame: true, data: idr });
    expect(bridge.getChannelStats(udid)?.hasConfig).toBe(true);

    // Switch quality to 'hd' -> hot-switches the active H.264 stream in place without tearing it down.
    emitted.length = 0;
    await manager.setQuality({ deviceId: udid, quality: 'hd' });
    expect(videoStreams).toHaveLength(1);
    expect(videoStreams[0].stopped).toBe(false);
    expect(videoStreams[0].started).toBe(true);
    expect(videoStreams[0].quality).toBe('hd');
    expect(emitted.some((e) => e.packet.t === 'state' && e.packet.state === 'reconnecting')).toBe(true);
    expect(emitted.some((e) => e.packet.t === 'state' && e.packet.state === 'live' && e.packet.quality === 'hd')).toBe(
      true,
    );

    // Cache config on active stream, then trigger Tier-3 fallback to MJPEG mid-stream.
    videoStreams[0].callbacks.onFrame({ config: true, keyFrame: false, data: spsPps });
    expect(bridge.getChannelStats(udid)?.hasConfig).toBe(true);

    emitted.length = 0;
    const fallbackJpeg = buildMinimalJpeg(600, 1280, 0x77);
    videoStreams[0].callbacks.onFallbackToMjpeg(fallbackJpeg, 'encoders failed');

    // Channel codec must switch to mjpeg, H.264 config cache must be cleared, and a live mjpeg state + frame must be emitted.
    const stats = bridge.getChannelStats(udid);
    expect(stats?.codec).toBe('mjpeg');
    expect(stats?.hasConfig).toBe(false);
    expect(emitted).toHaveLength(2);
    expect(emitted[0].packet).toMatchObject({ t: 'state', state: 'live', codec: 'mjpeg' });
    expect(emitted[1].packet).toMatchObject({
      t: 'frame',
      codec: 'mjpeg',
      width: 600,
      height: 1280,
      dataBase64: fallbackJpeg.toString('base64'),
    });
  });
});
