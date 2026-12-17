import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEmulatorProjectKey } from 'happy-wire';
import { AndroidEmulatorError, type AndroidEmulatorBackend } from './android';
import {
  IosEmulatorError,
  type IosEmulatorBackend,
  type IosPhysicalBackend,
} from './ios';
import { EmulatorManager, type EmulatorManagerSessionEvent } from './manager';
import { EmulatorStreamBridge } from './streamBridge';

function buildMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function buildMinimalJpeg(width: number, height: number): Buffer {
  // SOI + SOF0 segment with height & width + EOI
  const buf = Buffer.alloc(17);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4); // length
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[15] = 0xff;
  buf[16] = 0xd9; // EOI
  return buf;
}

function createFakeAndroidBackend() {
  const androidDevices = [
    {
      id: 'emulator-5554',
      platform: 'android' as const,
      kind: 'avd' as const,
      name: 'Pixel 8 API 35',
      osVersion: '15',
      apiLevel: '35',
      state: 'booted' as const,
      resolution: { width: 1080, height: 2400 },
      avdName: 'Pixel_8_API_35',
    },
    {
      id: 'Pixel_7_API_34',
      platform: 'android' as const,
      kind: 'avd' as const,
      name: 'Pixel 7 API 34',
      osVersion: '14',
      apiLevel: '34',
      state: 'shutdown' as const,
      avdName: 'Pixel_7_API_34',
    },
  ];

  const mock = {
    platform: 'android' as const,
    streamCodec: 'h264' as const,
    checkAvailability: vi.fn(async () => ({
      available: true,
      devices: androidDevices,
      message: 'Ready',
      sdkPath: '/sdk',
      adbPath: '/sdk/platform-tools/adb',
      emulatorPath: '/sdk/emulator/emulator',
    })),
    ownsDevice: vi.fn(async (id: string) =>
      androidDevices.some((d) => d.id === id || d.avdName === id || d.name === id),
    ),
    resolveDeviceId: vi.fn(async (id: string) => {
      if (id === 'Pixel_8_API_35') return 'emulator-5554';
      if (id === 'Pixel_7_API_34') return 'emulator-5556';
      return id;
    }),
    startSession: vi.fn(async (deviceId: string, opts?: { quality?: string }) => ({
      deviceId: deviceId === 'Pixel_7_API_34' ? 'emulator-5556' : 'emulator-5554',
      platform: 'android' as const,
      streamCodec: 'h264' as const,
      quality: (opts?.quality ?? 'smooth') as 'smooth' | 'standard' | 'hd' | 'hd60' | 'native',
      qualityConfig: { maxSize: 720, maxFps: 30, videoBitRate: 1_000_000 },
      videoSize: { width: 1080, height: 2400 },
    })),
    stopSession: vi.fn(async () => {}),
    shutdownDevice: vi.fn(async () => {}),
    setQuality: vi.fn(async (deviceId: string, preset: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native') => ({
      deviceId,
      platform: 'android' as const,
      streamCodec: 'h264' as const,
      quality: preset,
      qualityConfig: { maxSize: 1440, maxFps: 30, videoBitRate: 4_000_000 },
      videoSize: { width: 1080, height: 2400 },
    })),
    screenshot: vi.fn(async () => buildMinimalPng(1080, 2400)),
    tap: vi.fn(async () => {}),
    doubleTap: vi.fn(async () => {}),
    longPress: vi.fn(async () => {}),
    swipe: vi.fn(async () => {}),
    gesture: vi.fn(async () => {}),
    type: vi.fn(async () => {}),
    button: vi.fn(async () => {}),
    rotate: vi.fn(async () => {}),
    installApp: vi.fn(async () => {}),
    launchApp: vi.fn(async () => {}),
    terminateApp: vi.fn(async () => {}),
    uninstallApp: vi.fn(async () => {}),
    listApps: vi.fn(async () => ['com.example.app', 'com.example.other']),
    setPermission: vi.fn(async () => {}),
    openUrl: vi.fn(async () => {}),
    getClipboard: vi.fn(async () => 'copied-android'),
    setClipboard: vi.fn(async () => {}),
    ax: vi.fn(async () => ({
      children: [
        {
          className: 'android.widget.FrameLayout',
          bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
          enabled: true,
          children: [
            {
              className: 'android.widget.Button',
              resourceId: 'com.example:id/login',
              text: 'Sign In',
              clickable: true,
              enabled: true,
              bounds: { left: 108, top: 1200, right: 972, bottom: 1440 },
              children: [],
            },
          ],
        },
      ],
    })),
    clearLogs: vi.fn(async () => {}),
    logs: vi.fn(async () => [
      { timestamp: '12-16 10:00:00.000', pid: 123, level: 'D', tag: 'MyApp', message: 'debug msg' },
      { timestamp: '12-16 10:00:01.000', pid: 123, level: 'E', tag: 'MyApp', message: 'crash!' },
    ]),
    listCrashReports: vi.fn(async () => [
      { id: 'crash-1', processName: 'com.example.app', timestamp: '12-17 07:10:01.123', sizeBytes: 512 },
    ]),
    getCrashReport: vi.fn(async (_deviceId: string, crashId: string) => ({
      id: crashId === 'latest' ? 'crash-1' : crashId,
      processName: 'com.example.app',
      timestamp: '12-17 07:10:01.123',
      content: 'FATAL EXCEPTION: main',
      truncated: false,
    })),
    exec: vi.fn(async () => ({ stdout: 'ok\n', stderr: '', exitCode: 0 })),
    dispose: vi.fn(),
  };

  return mock;
}

function createFakeIosBackend() {
  const iosDevices = [
    {
      id: 'IOS-UDID-1',
      udid: 'IOS-UDID-1',
      platform: 'ios' as const,
      kind: 'simulator' as const,
      name: 'iPhone 16 Pro',
      osVersion: '18.2',
      state: 'booted' as const,
      resolution: { width: 1206, height: 2622 },
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2',
    },
  ];

  const mock = {
    platform: 'ios' as const,
    kind: 'simulator' as const,
    streamCodec: 'mjpeg' as const,
    checkAvailability: vi.fn(async () => ({
      available: true,
      devices: iosDevices,
      simctlAvailable: true,
      serveSimAvailable: true,
    })),
    ownsDevice: vi.fn(async (id: string) =>
      iosDevices.some((d) => d.udid === id || d.name.toLowerCase() === id.toLowerCase()),
    ),
    resolveDeviceId: vi.fn(async () => 'IOS-UDID-1'),
    startSession: vi.fn(async (deviceId: string, opts?: { quality?: string }) => ({
      deviceId,
      udid: 'IOS-UDID-1',
      streamUrl: 'http://127.0.0.1:9001/stream.mjpeg',
      wsUrl: 'ws://127.0.0.1:9001/ws',
      axUrl: 'http://127.0.0.1:9001/ax',
      helperPid: 4242,
      streamCodec: 'mjpeg' as const,
      quality: (opts?.quality ?? 'smooth') as 'smooth' | 'standard' | 'hd' | 'hd60' | 'native',
    })),
    stopSession: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    setQuality: vi.fn((_deviceId: string, preset: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native') => ({
      preset,
      maxHeight: 1080,
      fps: 60,
      jpegQuality: 85,
    })),
    createVideoStream: vi.fn(
      (
        _target?: unknown,
        _callbacks?: unknown,
        _options?: { quality?: string; preferMjpegPassthrough?: boolean },
      ) => ({
        start: vi.fn(),
        stop: vi.fn(),
        setQuality: vi.fn(),
        setPreferMjpegPassthrough: vi.fn(),
      }),
    ),
    createFrameStream: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), setQuality: vi.fn() })),
    screenshot: vi.fn(async (_deviceId: string, opts?: { format?: 'png' | 'jpeg' }) =>
      opts?.format === 'jpeg'
        ? { data: buildMinimalJpeg(603, 1311), mimeType: 'image/jpeg' as const, source: 'serve-sim' as const }
        : { data: buildMinimalPng(1206, 2622), mimeType: 'image/png' as const, source: 'simctl' as const },
    ),
    tap: vi.fn(async () => {}),
    doubleTap: vi.fn(async () => {}),
    longPress: vi.fn(async () => {}),
    swipe: vi.fn(async () => {}),
    gesture: vi.fn(async () => {}),
    typeText: vi.fn(async () => {}),
    pressKey: vi.fn(async () => {}),
    button: vi.fn(async (_deviceId: string, btn: string) => {
      if (btn === 'back') {
        throw new IosEmulatorError(
          'emulator_invalid_argument',
          'Unsupported iOS hardware button "back".',
        );
      }
    }),
    rotate: vi.fn(async () => {}),
    installApp: vi.fn(async () => {}),
    launchApp: vi.fn(async (_deviceId: string, bundleId: string) => ({
      bundleId,
      pid: 777,
      rawOutput: `${bundleId}: 777`,
    })),
    terminateApp: vi.fn(async () => {}),
    uninstallApp: vi.fn(async () => {}),
    listApps: vi.fn(async () => [
      { bundleId: 'com.apple.mobilesafari', name: 'Safari', version: '18.2', applicationType: 'System' },
      { bundleId: 'com.acme.ios', name: 'Acme', version: '1.0', applicationType: 'User' },
    ]),
    setPermission: vi.fn(async () => {}),
    openUrl: vi.fn(async () => {}),
    getClipboard: vi.fn(async () => 'copied-ios'),
    setClipboard: vi.fn(async () => {}),
    getAccessibilityTree: vi.fn(async () => [
      {
        role: 'AXButton',
        type: 'Button',
        label: 'Continue',
        value: '',
        enabled: true,
        id: 'continue-btn',
        frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 },
        children: [],
      },
    ]),
    getLogs: vi.fn(async () => 'line1\nline2\nline3\n'),
    listCrashReports: vi.fn(async () => [
      { id: 'SimApp-2026-12-17-073303.ips', processName: 'SimApp', timestamp: '2026-12-17T07:33:03Z', sizeBytes: 1024 },
    ]),
    getCrashReport: vi.fn(async (_deviceId: string, crashId: string) => ({
      id: crashId,
      processName: 'SimApp',
      timestamp: '2026-12-17T07:33:03Z',
      content: '{"bug_type":"309"}',
      truncated: false,
    })),
    execServeSimRaw: vi.fn(async () => ({ ok: true, info: 'raw-sim' })),
  };

  return mock;
}

function createFakeIosPhysicalBackend(options: {
  available?: boolean;
  devices?: Array<{
    id: string;
    udid: string;
    coreDeviceId?: string;
    platform: 'ios';
    kind: 'physical';
    name: string;
    osVersion: string;
    state: 'booted' | 'offline';
    model?: string;
    scaleFactor?: number;
    resolution?: { width: number; height: number };
  }>;
  ffmpegAvailable?: boolean;
  ffmpegPath?: string;
  h264VideotoolboxAvailable?: boolean;
  h264Encoder?: 'h264_videotoolbox' | 'libx264' | null;
  devicectlAvailable?: boolean;
  iproxyAvailable?: boolean;
  iproxyPath?: string;
  goIosAvailable?: boolean;
  goIosPath?: string;
  wdaConfigured?: boolean;
  wdaPath?: string;
  cmioCaptureAvailable?: boolean;
} = {}) {
  const physicalDevices = options.devices ?? [];
  const available = options.available ?? false;

  const mock = {
    platform: 'ios' as const,
    kind: 'physical' as const,
    streamCodec: 'mjpeg' as const,
    checkAvailability: vi.fn(async () => ({
      available,
      ...(available ? {} : { reason: 'No physical iOS device connected.' }),
      devices: physicalDevices,
      devicectlAvailable: options.devicectlAvailable ?? false,
      iproxyAvailable: options.iproxyAvailable ?? false,
      ...(options.iproxyPath ? { iproxyPath: options.iproxyPath } : {}),
      goIosAvailable: options.goIosAvailable ?? false,
      ...(options.goIosPath ? { goIosPath: options.goIosPath } : {}),
      xcodebuildAvailable: false,
      wdaConfigured: options.wdaConfigured ?? false,
      ...(options.wdaPath ? { wdaPath: options.wdaPath } : {}),
      ffmpegAvailable: options.ffmpegAvailable ?? false,
      ...(options.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : {}),
      h264VideotoolboxAvailable: options.h264VideotoolboxAvailable ?? false,
      h264Encoder: options.h264Encoder ?? null,
      cmioCaptureAvailable: options.cmioCaptureAvailable ?? false,
    })),
    getCachedFfmpegCapabilities: vi.fn(() =>
      options.ffmpegAvailable
        ? {
            available: true,
            path: options.ffmpegPath,
            h264Videotoolbox: Boolean(options.h264VideotoolboxAvailable),
            libx264: options.h264Encoder === 'libx264',
            preferredEncoder: options.h264Encoder ?? null,
          }
        : null,
    ),
    ownsDevice: vi.fn(async (id: string) =>
      physicalDevices.some(
        (d) =>
          d.udid.toLowerCase() === id.toLowerCase() ||
          d.id.toLowerCase() === id.toLowerCase() ||
          d.coreDeviceId?.toLowerCase() === id.toLowerCase() ||
          d.name.toLowerCase() === id.toLowerCase(),
      ),
    ),
    resolveDeviceId: vi.fn(async (id: string) => {
      const matched = physicalDevices.find(
        (d) =>
          d.udid.toLowerCase() === id.toLowerCase() ||
          d.coreDeviceId?.toLowerCase() === id.toLowerCase() ||
          d.name.toLowerCase() === id.toLowerCase(),
      );
      if (!matched) {
        throw new IosEmulatorError('emulator_device_not_found', `Physical device "${id}" not found.`);
      }
      return matched.udid;
    }),
    startSession: vi.fn(async (deviceId: string, opts?: { quality?: string }) => {
      const matched = physicalDevices.find((d) => d.udid === deviceId || d.id === deviceId);
      return {
        deviceId: matched?.udid ?? deviceId,
        udid: matched?.udid ?? deviceId,
        ...(matched?.coreDeviceId ? { coreDeviceId: matched.coreDeviceId } : {}),
        wdaBaseUrl: 'http://127.0.0.1:18100',
        streamUrl: 'http://127.0.0.1:19100/stream.mjpeg',
        localWdaPort: 18100,
        localMjpegPort: 19100,
        wdaSessionId: 'wda-session-1',
        streamCodec: 'mjpeg' as const,
        quality: (opts?.quality ?? 'smooth') as 'smooth' | 'standard' | 'hd' | 'hd60' | 'native',
        screenSizePoints: { width: 393, height: 852 },
        scaleFactor: matched?.scaleFactor ?? 3,
      };
    }),
    stopSession: vi.fn(async () => {}),
    setQuality: vi.fn((_deviceId: string, preset: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native') => ({
      preset,
      maxHeight: 1080,
      fps: 30,
      jpegQuality: 70,
    })),
    createVideoStream: vi.fn(
      (
        _target: unknown,
        callbacks: {
          onMeta?: (meta: { width: number; height: number }) => void;
          onFrame?: (frame: { data: Buffer; config: boolean; keyFrame: boolean }) => void;
          onFallbackToMjpeg?: (frame: Buffer, reason?: string) => void;
        },
        _options?: { quality?: string; preferMjpegPassthrough?: boolean },
      ) => ({
        start: vi.fn(() => {
          callbacks.onMeta?.({ width: 590, height: 1280 });
          callbacks.onFrame?.({
            data: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42]),
            config: true,
            keyFrame: false,
          });
          callbacks.onFrame?.({
            data: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]),
            config: false,
            keyFrame: true,
          });
        }),
        stop: vi.fn(),
        setQuality: vi.fn(),
      }),
    ),
    createFrameStream: vi.fn(
      (
        _target: unknown,
        callbacks: {
          onFrame?: (frame: Buffer) => void;
        },
      ) => ({
        start: vi.fn(() => {
          callbacks.onFrame?.(buildMinimalJpeg(590, 1280));
        }),
        stop: vi.fn(),
        setQuality: vi.fn(),
      }),
    ),
    screenshot: vi.fn(async (_deviceId: string, opts?: { format?: 'png' | 'jpeg' }) =>
      opts?.format === 'jpeg'
        ? { data: buildMinimalJpeg(590, 1280), mimeType: 'image/jpeg' as const, source: 'mjpeg' as const }
        : { data: buildMinimalPng(1179, 2556), mimeType: 'image/png' as const, source: 'wda' as const },
    ),
    touch: vi.fn(async () => {}),
    tap: vi.fn(async () => {}),
    doubleTap: vi.fn(async () => {}),
    longPress: vi.fn(async () => {}),
    swipe: vi.fn(async () => {}),
    gesture: vi.fn(async () => {}),
    typeText: vi.fn(async () => {}),
    pressKey: vi.fn(async () => {}),
    button: vi.fn(async () => {}),
    rotate: vi.fn(async () => {}),
    installApp: vi.fn(async () => {}),
    launchApp: vi.fn(async (_deviceId: string, bundleId: string) => ({
      bundleId,
      pid: 901,
      rawOutput: `launched ${bundleId}`,
    })),
    terminateApp: vi.fn(async () => {}),
    uninstallApp: vi.fn(async () => {}),
    listApps: vi.fn(async () => [
      { bundleId: 'com.apple.Preferences', name: 'Settings', version: '18.2', applicationType: 'System' },
      { bundleId: 'com.happy.app', name: 'Happy', version: '2.0', applicationType: 'User' },
    ]),
    openUrl: vi.fn(async () => {}),
    getClipboard: vi.fn(async () => 'copied-physical-ios'),
    setClipboard: vi.fn(async () => {}),
    getAccessibilityTree: vi.fn(async () => [
      {
        role: 'XCUIElementTypeButton',
        type: 'Button',
        label: 'Allow',
        value: '',
        enabled: true,
        id: 'allow-btn',
        frame: { x: 0.2, y: 0.6, width: 0.6, height: 0.08 },
        children: [],
      },
    ]),
    getLogs: vi.fn(async () => 'phys-log-1\nphys-log-2\n'),
    listCrashReports: vi.fn(async () => [
      {
        id: 'Aweme-2026-12-17-073303.ips',
        processName: 'Aweme',
        timestamp: '2026-12-17T07:33:03Z',
        sizeBytes: 2048,
      },
    ]),
    getCrashReport: vi.fn(async (_deviceId: string, crashId: string) => ({
      id: crashId,
      processName: 'Aweme',
      timestamp: '2026-12-17T07:33:03Z',
      content: '{"app_name":"Aweme"}',
      truncated: false,
    })),
    dispose: vi.fn(async () => {}),
  };

  return mock;
}

describe('EmulatorManager', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('manages devices at machine level, idempotently reuses active streams across projects, and hot-switches quality/orientation', async () => {
    const android = createFakeAndroidBackend();
    const ios = createFakeIosBackend();
    let clock = 1_700_000_000_000;
    const manager = new EmulatorManager({
      machineId: 'mac-mini',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: ios as unknown as IosEmulatorBackend,
      iosPhysicalBackend: createFakeIosPhysicalBackend() as unknown as IosPhysicalBackend,
      now: () => (clock += 1000),
    });

    // Session A attaches from /workspace/mobile-app/
    const attachRes = await manager.attach({
      projectPath: '/workspace/mobile-app/',
      platform: 'android',
    });

    const expectedKey = buildEmulatorProjectKey('mac-mini', '/workspace/mobile-app');
    expect(attachRes.session.projectKey).toBe(expectedKey);
    expect(attachRes.session.deviceId).toBe('emulator-5554');
    expect(attachRes.session.quality).toBe('smooth');
    expect(attachRes.booted).toBe(false);
    expect(android.startSession).toHaveBeenCalledTimes(1);

    // Session B in a completely different project sees and controls the same active device
    const statusRes = await manager.status({ projectPath: '/workspace/other-app' });
    expect(statusRes.session?.deviceId).toBe('emulator-5554');
    expect(statusRes.sessions).toHaveLength(1);

    await manager.tap({ projectPath: '/workspace/other-app', x: 0.5, y: 0.5 });
    expect(android.tap).toHaveBeenCalledWith('emulator-5554', 0.5, 0.5);

    // Re-attaching the same device from another project never throws already_attached;
    // it reuses the active stream without restarting startSession, and hot-switches quality & orientation.
    const reattach = await manager.handleControlRequest({
      action: 'attach',
      params: {
        projectPath: '/workspace/other-app',
        deviceId: 'emulator-5554',
        quality: 'hd',
        orientation: 'landscape',
      },
    });
    expect(reattach.ok).toBe(true);
    if (reattach.ok && reattach.result.action === 'attach') {
      expect(reattach.result.data.booted).toBe(false);
      expect(reattach.result.data.session.deviceId).toBe('emulator-5554');
      expect(reattach.result.data.session.quality).toBe('hd');
      expect(reattach.result.data.session.orientation).toBe('landscape');
    }
    expect(android.startSession).toHaveBeenCalledTimes(1);
    expect(android.setQuality).toHaveBeenCalledWith('emulator-5554', 'hd');
    expect(android.rotate).toHaveBeenCalledWith('emulator-5554', 'landscape_left');

    // Attaching a second device (iOS) without projectPath works and defaults projectPath to '/'
    const iosAttach = await manager.attach({ platform: 'ios' });
    expect(iosAttach.session.machineId).toBe('mac-mini');
    expect(iosAttach.session.projectPath).toBe('/');
    expect(iosAttach.session.projectKey).toBe(buildEmulatorProjectKey('mac-mini', '/'));
    expect(iosAttach.session.deviceId).toBe('IOS-UDID-1');

    // Both devices remain active concurrently; omitted deviceId follows lastActiveDeviceId (iOS)
    const multiStatus = await manager.status();
    expect(multiStatus.sessions).toHaveLength(2);
    expect(multiStatus.session?.deviceId).toBe('IOS-UDID-1');

    await manager.tap({ x: 0.25, y: 0.75 });
    expect(ios.tap).toHaveBeenCalledWith('IOS-UDID-1', 0.25, 0.75, {
      wsUrl: 'ws://127.0.0.1:9001/ws',
    });

    // Detaching omitted deviceId detaches lastActiveDeviceId (iOS) and falls back to Android
    const detachRes = await manager.detach();
    expect(detachRes).toMatchObject({ detached: true, deviceId: 'IOS-UDID-1' });
    expect((await manager.status()).session?.deviceId).toBe('emulator-5554');
  });

  it('remembers per-machine quality preset (default smooth) across attaches and live switches', async () => {
    const android = createFakeAndroidBackend();
    const ios = createFakeIosBackend();
    const manager = new EmulatorManager({
      machineId: 'host-1',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: ios as unknown as IosEmulatorBackend,
      iosPhysicalBackend: createFakeIosPhysicalBackend() as unknown as IosPhysicalBackend,
    });

    expect(manager.getQualityPreset()).toBe('smooth');

    // Set quality before attaching -> remembered for subsequent attach without explicit quality
    const preSet = await manager.setQuality({ quality: 'hd' });
    expect(preSet.quality).toBe('hd');
    expect(preSet.spec.android.maxSize).toBe(1280);
    expect(preSet.spec.ios.maxSize).toBe(1280);
    expect(preSet.spec.ios.bitRateBps).toBe(3_000_000);
    expect(preSet.session).toBeUndefined();

    // Attach via unified control envelope WITHOUT explicit quality -> uses remembered 'hd'
    const attached = await manager.handleControlRequest({
      action: 'start',
      params: { projectPath: '/repo', platform: 'android' },
    });
    expect(attached.ok).toBe(true);
    if (attached.ok && attached.result.action === 'start') {
      expect(attached.result.data.session.quality).toBe('hd');
    }
    expect(android.startSession).toHaveBeenCalledWith(
      'emulator-5554',
      expect.objectContaining({ quality: 'hd' }),
    );

    // Live quality switch propagates to backend and updates active session
    const switched = await manager.setQuality({ projectPath: '/repo', quality: 'hd60' });
    expect(android.setQuality).toHaveBeenCalledWith('emulator-5554', 'hd60');
    expect(switched.session?.quality).toBe('hd60');
    expect(manager.getQualityPreset()).toBe('hd60');

    // Switch to native preset (maxSize=0, 60fps, 8 Mbps)
    const switchedNative = await manager.setQuality({ projectPath: '/repo', quality: 'native' });
    expect(android.setQuality).toHaveBeenCalledWith('emulator-5554', 'native');
    expect(switchedNative.session?.quality).toBe('native');
    expect(switchedNative.spec.android.maxSize).toBe(0);
    expect(switchedNative.spec.ios.maxSize).toBe(0);
    expect(manager.getQualityPreset()).toBe('native');
  });

  it('routes all Phase 1 Android operations and normalizes screenshot, ax, logs, app, and exec', async () => {
    const android = createFakeAndroidBackend();
    const ios = createFakeIosBackend();
    const manager = new EmulatorManager({
      machineId: 'linux-dev',
      hostPlatform: 'linux',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: ios as unknown as IosEmulatorBackend,
      now: () => 1_700_000_000_000,
    });

    const projectPath = '/code/android-app';
    await manager.start({ projectPath, deviceId: 'Pixel_7_API_34', headless: true, coldBoot: true });
    expect(android.startSession).toHaveBeenCalledWith('Pixel_7_API_34', {
      quality: 'smooth',
      bootOptions: { noSnapshot: true, noWindow: true, bootTimeoutMs: undefined },
    });

    // Screenshot with savePath writes file and detects PNG header dimensions
    const tmpDir = await mkdtemp(join(tmpdir(), 'happy-emu-test-'));
    tempDirs.push(tmpDir);
    const outPath = join(tmpDir, 'nested', 'screen.png');
    const shot = await manager.screenshot({ projectPath, savePath: outPath });
    expect(shot.width).toBe(1080);
    expect(shot.height).toBe(2400);
    expect(shot.savedPath).toBe(outPath);
    expect(shot.dataBase64).toBeUndefined();
    expect((await readFile(outPath)).length).toBe(33);

    // Inline base64 screenshot without savePath
    const inlineShot = await manager.screenshot({ projectPath });
    expect(inlineShot.dataBase64).toBeTruthy();

    // Input operations
    await manager.doubleTap({ projectPath, x: 0.2, y: 0.3, intervalMs: 120 });
    await manager.longPress({ projectPath, x: 0.4, y: 0.5, durationMs: 800 });
    await manager.swipe({ projectPath, fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.2, durationMs: 250 });
    await manager.gesture({
      projectPath,
      points: [
        { type: 'begin', x: 0.1, y: 0.1 },
        { type: 'end', x: 0.9, y: 0.9 },
      ],
    });
    await manager.type({ projectPath, text: 'hello', paste: true, submit: true, clearFirst: false });
    expect(android.type).toHaveBeenCalledWith('emulator-5556', 'hello', { paste: true });
    expect(android.button).toHaveBeenCalledWith('emulator-5556', 'enter');

    await manager.button({ projectPath, button: 'back', longPress: false });
    expect(android.button).toHaveBeenCalledWith('emulator-5556', 'back');

    // Rotate swaps session dimensions
    const rot = await manager.rotate({ projectPath, orientation: 'landscape', angle: 90 });
    expect(android.rotate).toHaveBeenCalledWith('emulator-5556', 'landscape_left');
    expect(rot).toEqual({ orientation: 'landscape', screenWidth: 2400, screenHeight: 1080 });

    // App lifecycle
    await manager.app({ projectPath, op: 'install', path: '/tmp/app.apk', reinstall: true, grantPermissions: true });
    await manager.app({ projectPath, op: 'launch', appId: 'com.example.app', clearState: false });
    await manager.app({ projectPath, op: 'terminate', appId: 'com.example.app' });
    await manager.app({ projectPath, op: 'uninstall', appId: 'com.example.app', keepData: false });
    const appList = await manager.app({ projectPath, op: 'list', includeSystem: false });
    expect(appList.apps).toEqual([{ appId: 'com.example.app' }, { appId: 'com.example.other' }]);

    // Permissions, URL, clipboard
    await manager.permissions({ projectPath, op: 'grant', appId: 'com.example.app', permission: 'android.permission.CAMERA' });
    await manager.permissions({ projectPath, op: 'reset' });
    await manager.openUrl({ projectPath, url: 'myapp://home' });
    await manager.clipboard({ projectPath, op: 'set', text: 'abc' });
    expect(await manager.clipboard({ projectPath, op: 'get' })).toEqual({ op: 'get', text: 'copied-android' });

    // AX tree converts Android pixel bounds to normalized 0..1 coordinates
    // Note: session was rotated to 2400x1080 above; rotate back to portrait first for 1080x2400
    await manager.rotate({ projectPath, orientation: 'portrait' });
    const axFlat = await manager.ax({ projectPath, format: 'flat', includeNonInteractive: false });
    expect(axFlat.nodes).toHaveLength(1);
    expect(axFlat.nodes?.[0]).toMatchObject({
      id: 'com.example:id/login',
      text: 'Sign In',
      clickable: true,
      bounds: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 },
    });

    // Logs filtering by severity
    const logs = await manager.logs({ projectPath, lines: 50, level: 'warn', clear: true });
    expect(android.clearLogs).toHaveBeenCalledWith('emulator-5556');
    expect(logs.entries).toHaveLength(1);
    expect(logs.entries?.[0].level).toBe('error');

    // Exec
    const execRes = await manager.exec({ projectPath, command: 'getprop', args: ['ro.build.version.release'], timeoutMs: 5000 });
    expect(android.exec).toHaveBeenCalledWith('emulator-5556', "getprop 'ro.build.version.release'", {
      timeoutMs: 5000,
      allowNonZeroExit: true,
    });
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout).toBe('ok\n');
  });

  it('routes iOS operations, handles unsupported Android-only buttons, and cleans up on dispose()', async () => {
    const android = createFakeAndroidBackend();
    const ios = createFakeIosBackend();
    const manager = new EmulatorManager({
      machineId: 'mac-1',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: ios as unknown as IosEmulatorBackend,
      iosPhysicalBackend: createFakeIosPhysicalBackend() as unknown as IosPhysicalBackend,
    });

    const projectPath = '/code/ios-app';
    const started = await manager.attach({ projectPath, platform: 'ios', focus: true });
    expect(started.session.platform).toBe('ios');
    expect(started.session.deviceId).toBe('IOS-UDID-1');
    expect(ios.startSession).toHaveBeenCalledWith('IOS-UDID-1', {
      quality: 'smooth',
      hideSimulatorApp: false,
    });

    // JPEG screenshot parses JPEG SOF0 dimensions
    const jpegShot = await manager.screenshot({ projectPath, format: 'jpeg' });
    expect(jpegShot.format).toBe('jpeg');
    expect(jpegShot.mimeType).toBe('image/jpeg');
    expect(jpegShot.width).toBe(603);
    expect(jpegShot.height).toBe(1311);

    // Input passes active wsUrl from session
    await manager.tap({ projectPath, x: 0.5, y: 0.5 });
    expect(ios.tap).toHaveBeenCalledWith('IOS-UDID-1', 0.5, 0.5, {
      wsUrl: 'ws://127.0.0.1:9001/ws',
    });

    await manager.type({ projectPath, text: 'hi', paste: false, submit: true, clearFirst: false });
    expect(ios.typeText).toHaveBeenCalled();
    expect(ios.pressKey).toHaveBeenCalledWith('IOS-UDID-1', 'Enter', {
      wsUrl: 'ws://127.0.0.1:9001/ws',
    });

    // Unsupported button maps cleanly to unsupported_action
    const badButton = await manager.handleControlRequest({
      action: 'button',
      params: { projectPath, button: 'back' },
    });
    expect(badButton).toMatchObject({ ok: false, code: 'unsupported_action' });

    // iOS app list filters out System apps unless includeSystem is true
    const userApps = await manager.app({ projectPath, op: 'list', includeSystem: false });
    expect(userApps.apps).toEqual([{ appId: 'com.acme.ios', name: 'Acme', versionName: '1.0', isSystem: false }]);
    const allApps = await manager.app({ projectPath, op: 'list', includeSystem: true });
    expect(allApps.apps).toHaveLength(2);

    // iOS app launch returns pid
    const launched = await manager.app({ projectPath, op: 'launch', appId: 'com.acme.ios', clearState: true });
    expect(launched.pid).toBe(777);

    // iOS AX tree & logs & exec
    const axRaw = await manager.ax({ projectPath, format: 'raw' });
    expect(axRaw.raw).toContain('continue-btn');
    const logs = await manager.logs({ projectPath, lines: 2, sinceMs: 5000, appId: 'com.acme.ios' });
    expect(logs.lines).toEqual(['line2', 'line3']);
    expect(logs.truncated).toBe(true);
    const execRes = await manager.exec({ projectPath, command: 'ca-debug', args: ['blended', 'on'], timeoutMs: 5000 });
    expect(execRes.stdout).toContain('raw-sim');

    // Dispose stops active iOS session and disposes Android backend
    await manager.dispose();
    expect(ios.stopSession).toHaveBeenCalledWith('IOS-UDID-1', { helperPid: 4242 });
    expect(android.dispose).toHaveBeenCalledTimes(1);
    expect((await manager.status({ projectPath })).session).toBeNull();
  });

  it('validates control requests and maps backend errors to canonical EmulatorErrorCode values', async () => {
    const android = createFakeAndroidBackend();
    android.tap.mockRejectedValueOnce(new AndroidEmulatorError('emulator_timeout', 'adb timed out'));
    const ios = createFakeIosBackend();
    const manager = new EmulatorManager({
      machineId: 'm1',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: ios as unknown as IosEmulatorBackend,
    });

    // Invalid Zod payload
    const invalid = await manager.handleControlRequest({
      action: 'tap',
      params: { x: 2.5, y: 0.5 },
    });
    expect(invalid).toMatchObject({ ok: false, code: 'invalid_request' });

    // Not attached error
    const unattached = await manager.handleControlRequest({
      action: 'screenshot',
      params: { projectPath: '/unattached-project' },
    });
    expect(unattached).toMatchObject({ ok: false, code: 'not_attached' });

    // Backend timeout error maps to 'timeout'
    await manager.attach({ projectPath: '/p', platform: 'android' });
    const timedOut = await manager.handleControlRequest({
      action: 'tap',
      params: { projectPath: '/p', x: 0.5, y: 0.5 },
    });
    expect(timedOut).toMatchObject({ ok: false, code: 'timeout' });

    // Detach & shutdown lifecycle
    const detached = await manager.detach({ projectPath: '/p' });
    expect(detached).toEqual({
      detached: true,
      deviceId: 'emulator-5554',
      projectKey: buildEmulatorProjectKey('m1', '/p'),
    });
    expect(android.stopSession).toHaveBeenCalledWith('emulator-5554');

    const shutdown = await manager.shutdown({ deviceId: 'emulator-5554', platform: 'android' });
    expect(shutdown).toEqual({ shutdown: true, deviceId: 'emulator-5554' });
    expect(android.shutdownDevice).toHaveBeenCalledWith('emulator-5554');
  });

  it('keeps session.screenWidth/screenHeight consistently at physical resolution on both Android and iOS', async () => {
    const android = createFakeAndroidBackend();
    android.startSession.mockResolvedValue({
      deviceId: 'emulator-5554',
      platform: 'android',
      streamCodec: 'h264',
      quality: 'smooth',
      qualityConfig: { maxSize: 720, maxFps: 30, videoBitRate: 1_000_000 },
      videoSize: { width: 328, height: 720 },
    });
    android.setQuality.mockResolvedValue({
      deviceId: 'emulator-5554',
      platform: 'android',
      streamCodec: 'h264',
      quality: 'standard',
      qualityConfig: { maxSize: 1080, maxFps: 30, videoBitRate: 2_000_000 },
      videoSize: { width: 488, height: 1080 },
    });

    const ios = createFakeIosBackend();
    // Simulate simctl listing iOS simulator without resolution metadata
    ios.checkAvailability.mockResolvedValue({
      available: true,
      devices: [
        {
          id: 'IOS-UDID-1',
          udid: 'IOS-UDID-1',
          platform: 'ios',
          kind: 'simulator',
          name: 'iPhone 18 Pro Max',
          state: 'booted',
          osVersion: '27.2',
          resolution: undefined as unknown as { width: number; height: number },
          runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2',
        },
      ],
      simctlAvailable: true,
      serveSimAvailable: true,
    });
    ios.screenshot.mockResolvedValue({
      data: buildMinimalPng(1320, 2868),
      mimeType: 'image/png',
      source: 'simctl',
    });

    const manager = new EmulatorManager({
      machineId: 'mac-1',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: ios as unknown as IosEmulatorBackend,
      iosPhysicalBackend: createFakeIosPhysicalBackend() as unknown as IosPhysicalBackend,
    });

    // Android attach uses physical resolution (1080x2400), not downscaled stream videoSize (328x720)
    const androidStarted = await manager.attach({ deviceId: 'emulator-5554', quality: 'smooth' });
    expect(androidStarted.session.screenWidth).toBe(1080);
    expect(androidStarted.session.screenHeight).toBe(2400);

    // Hot quality change keeps physical resolution intact
    const qualityChanged = await manager.setQuality({ deviceId: 'emulator-5554', quality: 'standard' });
    expect(qualityChanged.session?.screenWidth).toBe(1080);
    expect(qualityChanged.session?.screenHeight).toBe(2400);

    // iOS attach probes physical PNG resolution immediately even when simctl omits resolution
    const iosStarted = await manager.attach({ deviceId: 'IOS-UDID-1', quality: 'smooth' });
    expect(iosStarted.session.screenWidth).toBe(1320);
    expect(iosStarted.session.screenHeight).toBe(2868);
    expect(iosStarted.device.screenWidth).toBe(1320);
    expect(iosStarted.device.screenHeight).toBe(2868);
  });

  it('reports iOS ffmpeg tools/paths in availability and selects h264 vs mjpeg codec accordingly', async () => {
    const android = createFakeAndroidBackend();
    const iosWithFfmpeg = createFakeIosBackend();
    iosWithFfmpeg.checkAvailability.mockResolvedValue({
      available: true,
      devices: [
        {
          id: 'IOS-UDID-1',
          udid: 'IOS-UDID-1',
          platform: 'ios',
          kind: 'simulator',
          name: 'iPhone 16 Pro',
          osVersion: '18.2',
          state: 'booted',
          resolution: { width: 1206, height: 2622 },
          runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2',
        },
      ],
      simctlAvailable: true,
      serveSimAvailable: true,
      ffmpegAvailable: true,
      ffmpegPath: '/opt/homebrew/bin/ffmpeg',
      h264VideotoolboxAvailable: true,
      h264Encoder: 'h264_videotoolbox',
    } as never);

    const managerWithFfmpeg = new EmulatorManager({
      machineId: 'mac-mini',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: iosWithFfmpeg as unknown as IosEmulatorBackend,
      iosPhysicalBackend: createFakeIosPhysicalBackend() as unknown as IosPhysicalBackend,
    });

    const devRes = await managerWithFfmpeg.devices();
    expect(devRes.availability.ios.tools).toEqual({
      simctl: true,
      serveSim: true,
      ffmpeg: true,
      h264Videotoolbox: true,
      devicectl: false,
      iproxy: false,
      goIos: false,
      wda: false,
      cmioCapture: false,
    });
    expect(devRes.availability.ios.toolPaths).toEqual({
      ffmpeg: '/opt/homebrew/bin/ffmpeg',
    });

    await managerWithFfmpeg.attach({ platform: 'ios' });
    expect(managerWithFfmpeg.getStreamSession('IOS-UDID-1')?.codec).toBe('h264');

    // Without ffmpeg, availability reports ffmpeg=false and stream session uses mjpeg.
    const iosWithoutFfmpeg = createFakeIosBackend();
    const managerWithoutFfmpeg = new EmulatorManager({
      machineId: 'mac-mini',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: iosWithoutFfmpeg as unknown as IosEmulatorBackend,
      iosPhysicalBackend: createFakeIosPhysicalBackend() as unknown as IosPhysicalBackend,
    });
    const noFfmpegRes = await managerWithoutFfmpeg.devices();
    expect(noFfmpegRes.availability.ios.tools).toEqual({
      simctl: true,
      serveSim: true,
      ffmpeg: false,
      h264Videotoolbox: false,
      devicectl: false,
      iproxy: false,
      goIos: false,
      wda: false,
      cmioCapture: false,
    });
    expect(noFfmpegRes.availability.ios.toolPaths).toBeUndefined();

    await managerWithoutFfmpeg.attach({ platform: 'ios' });
    expect(managerWithoutFfmpeg.getStreamSession('IOS-UDID-1')?.codec).toBe('mjpeg');
  });

  it('merges physical iOS devices & availability tools, and handles full physical iOS lifecycle, streaming, control, and dispose', async () => {
    const android = createFakeAndroidBackend();
    const iosSim = createFakeIosBackend();
    // Simulate simulator backend unavailable while physical iOS backend is available
    iosSim.checkAvailability.mockResolvedValue({
      available: false,
      reason: 'serve-sim not installed',
      devices: [
        {
          id: 'SIM-UDID-1',
          udid: 'SIM-UDID-1',
          platform: 'ios',
          kind: 'simulator',
          name: 'iPhone 16 Sim',
          osVersion: '18.2',
          state: 'shutdown',
          resolution: { width: 1206, height: 2622 },
          runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2',
        },
      ],
      simctlAvailable: true,
      serveSimAvailable: false,
    } as never);
    iosSim.ownsDevice.mockResolvedValue(false);

    const iosPhysical = createFakeIosPhysicalBackend({
      available: true,
      devicectlAvailable: true,
      iproxyAvailable: true,
      iproxyPath: '/opt/homebrew/bin/iproxy',
      goIosAvailable: true,
      goIosPath: '/opt/homebrew/bin/go-ios',
      wdaConfigured: true,
      wdaPath: '/Users/dev/.happy-next/wda/derived/Build/Products/WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun',
      ffmpegAvailable: true,
      ffmpegPath: '/opt/homebrew/bin/ffmpeg',
      h264VideotoolboxAvailable: true,
      h264Encoder: 'h264_videotoolbox',
      devices: [
        {
          id: '00008130-PHYS-ONLINE',
          udid: '00008130-PHYS-ONLINE',
          coreDeviceId: 'CORE-UUID-1',
          platform: 'ios',
          kind: 'physical',
          name: 'Alice iPhone 16 Pro',
          osVersion: '18.2',
          state: 'booted',
          model: 'iPhone 16 Pro',
          scaleFactor: 3,
        },
        {
          id: '00008130-PHYS-OFFLINE',
          udid: '00008130-PHYS-OFFLINE',
          platform: 'ios',
          kind: 'physical',
          name: 'Bob iPad',
          osVersion: '18.1',
          state: 'offline',
          model: 'iPad Pro',
          scaleFactor: 2,
          resolution: { width: 2048, height: 2732 },
        },
      ],
    });

    const events: EmulatorManagerSessionEvent[] = [];
    const manager = new EmulatorManager({
      machineId: 'mac-studio',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: iosSim as unknown as IosEmulatorBackend,
      iosPhysicalBackend: iosPhysical as unknown as IosPhysicalBackend,
    });
    manager.onSessionEvent((e) => events.push(e));

    // 1. Merged devices & availability
    const devRes = await manager.devices({ platform: 'ios' });
    expect(devRes.availability.ios.available).toBe(true);
    expect(devRes.availability.ios.deviceCount).toBe(3);
    expect(devRes.availability.ios.tools).toEqual({
      simctl: true,
      serveSim: false,
      ffmpeg: true,
      h264Videotoolbox: true,
      devicectl: true,
      iproxy: true,
      goIos: true,
      wda: true,
      cmioCapture: false,
    });
    expect(devRes.availability.ios.toolPaths).toEqual({
      ffmpeg: '/opt/homebrew/bin/ffmpeg',
      iproxy: '/opt/homebrew/bin/iproxy',
      goIos: '/opt/homebrew/bin/go-ios',
      wda: '/Users/dev/.happy-next/wda/derived/Build/Products/WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun',
    });
    expect(devRes.devices).toEqual([
      expect.objectContaining({ id: 'SIM-UDID-1', kind: 'simulator', state: 'shutdown' }),
      expect.objectContaining({
        id: '00008130-PHYS-ONLINE',
        kind: 'physical',
        state: 'booted',
        model: 'iPhone 16 Pro',
        osVersion: '18.2',
        scaleFactor: 3,
      }),
      expect.objectContaining({
        id: '00008130-PHYS-OFFLINE',
        kind: 'physical',
        state: 'offline',
        model: 'iPad Pro',
        screenWidth: 2048,
        screenHeight: 2732,
        scaleFactor: 2,
      }),
    ]);

    // 2. Offline physical device fails with device_offline
    const offlineRes = await manager.handleControlRequest({
      action: 'start',
      params: { deviceId: '00008130-PHYS-OFFLINE', platform: 'ios' },
    });
    expect(offlineRes).toMatchObject({ ok: false, code: 'device_offline' });
    expect(iosPhysical.startSession).not.toHaveBeenCalled();

    // 3. Shutdown on unattached physical device rejects with unsupported_action and never calls simctl
    const unattachedShutdown = await manager.handleControlRequest({
      action: 'shutdown',
      params: { deviceId: '00008130-PHYS-ONLINE' },
    });
    expect(unattachedShutdown).toMatchObject({ ok: false, code: 'unsupported_action' });
    expect(iosSim.shutdown).not.toHaveBeenCalled();

    // 4. Online physical device start converts screenSizePoints (393x852) * scaleFactor (3) -> 1179x2556
    const started = await manager.start({ deviceId: '00008130-PHYS-ONLINE', quality: 'standard' });
    expect(iosPhysical.startSession).toHaveBeenCalledWith('00008130-PHYS-ONLINE', {
      quality: 'standard',
    });
    expect(started.booted).toBe(false);
    expect(started.session.kind).toBe('physical');
    expect(started.session.screenWidth).toBe(1179);
    expect(started.session.screenHeight).toBe(2556);
    expect(manager.getStreamSession('00008130-PHYS-ONLINE')?.codec).toBe('h264');

    // 5. Shutdown on attached physical device rejects with unsupported_action and keeps session alive
    const attachedShutdown = await manager.handleControlRequest({
      action: 'shutdown',
      params: { deviceId: '00008130-PHYS-ONLINE' },
    });
    expect(attachedShutdown).toMatchObject({ ok: false, code: 'unsupported_action' });
    expect(iosSim.shutdown).not.toHaveBeenCalled();
    expect((await manager.status({ deviceId: '00008130-PHYS-ONLINE' })).session?.deviceId).toBe(
      '00008130-PHYS-ONLINE',
    );

    // 6. Video streaming via EmulatorStreamBridge uses iosPhysical.createVideoStream (H.264)
    const sentPackets: Array<{ codec: string; t: string }> = [];
    const bridge = new EmulatorStreamBridge({
      manager,
      sendPacket: (outbound) => {
        sentPackets.push({ codec: outbound.codec, t: outbound.packet.t });
      },
    });
    bridge.handleDemand({ deviceId: '00008130-PHYS-ONLINE', subscriberCount: 1 });
    expect(iosPhysical.createVideoStream).toHaveBeenCalledTimes(1);
    expect(sentPackets.some((p) => p.codec === 'h264' && p.t === 'frame')).toBe(true);
    bridge.dispose();

    // 7. setQuality syncs to iosPhysical and broadcasts quality-changing / quality-changed
    events.length = 0;
    const qRes = await manager.setQuality({ deviceId: '00008130-PHYS-ONLINE', quality: 'hd' });
    expect(iosPhysical.setQuality).toHaveBeenCalledWith('00008130-PHYS-ONLINE', 'hd');
    expect(qRes.session?.quality).toBe('hd');
    expect(events.map((e) => e.type)).toEqual(['quality-changing', 'quality-changed']);

    // 8. Stream input routing (touch / scroll / key / text / button)
    await manager.injectStreamInput('00008130-PHYS-ONLINE', {
      kind: 'touch',
      phase: 'down',
      pointerId: 0,
      x: 0.5,
      y: 0.5,
    });
    expect(iosPhysical.touch).toHaveBeenCalledWith('00008130-PHYS-ONLINE', {
      type: 'begin',
      x: 0.5,
      y: 0.5,
    });
    await manager.injectStreamInput('00008130-PHYS-ONLINE', {
      kind: 'scroll',
      x: 0.5,
      y: 0.5,
      deltaX: 0,
      deltaY: 200,
    });
    expect(iosPhysical.swipe).toHaveBeenCalled();
    await manager.injectStreamInput('00008130-PHYS-ONLINE', {
      kind: 'key',
      action: 'down',
      key: 'Enter',
    });
    expect(iosPhysical.pressKey).toHaveBeenCalledWith('00008130-PHYS-ONLINE', 'Enter', {
      modifiers: {},
    });
    await manager.injectStreamInput('00008130-PHYS-ONLINE', {
      kind: 'text',
      text: 'hello',
      paste: true,
    });
    expect(iosPhysical.typeText).toHaveBeenCalledWith('00008130-PHYS-ONLINE', 'hello', {
      paste: true,
    });
    await manager.injectStreamInput('00008130-PHYS-ONLINE', {
      kind: 'button',
      button: 'home',
      longPress: false,
    });
    expect(iosPhysical.button).toHaveBeenCalledWith('00008130-PHYS-ONLINE', 'home');

    // 9. All control actions route to iosPhysical (not ios simulator)
    const shot = await manager.screenshot({ deviceId: '00008130-PHYS-ONLINE', format: 'jpeg' });
    expect(shot.format).toBe('jpeg');
    expect(iosPhysical.screenshot).toHaveBeenCalledWith('00008130-PHYS-ONLINE', {
      format: 'jpeg',
      preferMjpeg: true,
    });

    await manager.tap({ deviceId: '00008130-PHYS-ONLINE', x: 0.3, y: 0.4 });
    await manager.doubleTap({ deviceId: '00008130-PHYS-ONLINE', x: 0.3, y: 0.4, intervalMs: 120 });
    await manager.longPress({ deviceId: '00008130-PHYS-ONLINE', x: 0.3, y: 0.4, durationMs: 700 });
    await manager.swipe({
      deviceId: '00008130-PHYS-ONLINE',
      fromX: 0.5,
      fromY: 0.8,
      toX: 0.5,
      toY: 0.2,
      durationMs: 250,
    });
    await manager.gesture({
      deviceId: '00008130-PHYS-ONLINE',
      points: [
        { type: 'begin', x: 0.1, y: 0.2 },
        { type: 'end', x: 0.8, y: 0.9 },
      ],
    });
    await manager.type({
      deviceId: '00008130-PHYS-ONLINE',
      text: 'world',
      paste: false,
      submit: true,
      clearFirst: false,
    });
    await manager.button({ deviceId: '00008130-PHYS-ONLINE', button: 'volume_up', longPress: false });
    const rot = await manager.rotate({ deviceId: '00008130-PHYS-ONLINE', orientation: 'landscape' });
    expect(rot).toEqual({ orientation: 'landscape', screenWidth: 2556, screenHeight: 1179 });
    expect(iosPhysical.tap).toHaveBeenCalledWith('00008130-PHYS-ONLINE', 0.3, 0.4);
    expect(iosPhysical.doubleTap).toHaveBeenCalled();
    expect(iosPhysical.longPress).toHaveBeenCalled();
    expect(iosPhysical.gesture).toHaveBeenCalled();
    expect(iosPhysical.rotate).toHaveBeenCalledWith('00008130-PHYS-ONLINE', 'landscape_left');

    // App, URL, clipboard, AX, logs
    await manager.app({
      deviceId: '00008130-PHYS-ONLINE',
      op: 'install',
      path: '/tmp/app.ipa',
      reinstall: true,
      grantPermissions: false,
    });
    const launched = await manager.app({
      deviceId: '00008130-PHYS-ONLINE',
      op: 'launch',
      appId: 'com.happy.app',
      clearState: true,
    });
    expect(launched.pid).toBe(901);
    await manager.app({ deviceId: '00008130-PHYS-ONLINE', op: 'terminate', appId: 'com.happy.app' });
    await manager.app({
      deviceId: '00008130-PHYS-ONLINE',
      op: 'uninstall',
      appId: 'com.happy.app',
      keepData: false,
    });
    const appList = await manager.app({
      deviceId: '00008130-PHYS-ONLINE',
      op: 'list',
      includeSystem: false,
    });
    expect(appList.apps).toEqual([
      { appId: 'com.happy.app', name: 'Happy', versionName: '2.0', isSystem: false },
    ]);

    await manager.openUrl({ deviceId: '00008130-PHYS-ONLINE', url: 'https://example.com' });
    await manager.clipboard({ deviceId: '00008130-PHYS-ONLINE', op: 'set', text: 'clip' });
    expect(await manager.clipboard({ deviceId: '00008130-PHYS-ONLINE', op: 'get' })).toEqual({
      op: 'get',
      text: 'copied-physical-ios',
    });
    const axRes = await manager.ax({ deviceId: '00008130-PHYS-ONLINE', format: 'flat' });
    expect(axRes.nodes?.[0]).toMatchObject({ id: 'allow-btn', label: 'Allow', clickable: true });
    const logsRes = await manager.logs({ deviceId: '00008130-PHYS-ONLINE', lines: 10 });
    expect(logsRes.lines).toEqual(['phys-log-1', 'phys-log-2']);
    expect(iosSim.tap).not.toHaveBeenCalled();
    expect(iosSim.getAccessibilityTree).not.toHaveBeenCalled();

    // Permissions & exec are unsupported on physical iOS
    expect(
      await manager.handleControlRequest({
        action: 'permissions',
        params: { deviceId: '00008130-PHYS-ONLINE', op: 'reset' },
      }),
    ).toMatchObject({ ok: false, code: 'unsupported_action' });
    expect(
      await manager.handleControlRequest({
        action: 'exec',
        params: { deviceId: '00008130-PHYS-ONLINE', command: 'foo' },
      }),
    ).toMatchObject({ ok: false, code: 'unsupported_action' });

    // 10. Detach calls iosPhysical.stopSession
    const detached = await manager.detach({ deviceId: '00008130-PHYS-ONLINE' });
    expect(detached).toMatchObject({ detached: true, deviceId: '00008130-PHYS-ONLINE' });
    expect(iosPhysical.stopSession).toHaveBeenCalledWith('00008130-PHYS-ONLINE');

    // 11. Re-attach without ffmpeg falls back to MJPEG frame stream, and dispose() cleans up iosPhysical
    const iosPhysicalNoFfmpeg = createFakeIosPhysicalBackend({
      available: true,
      devicectlAvailable: true,
      iproxyAvailable: true,
      wdaConfigured: true,
      ffmpegAvailable: false,
      h264Encoder: null,
      devices: [
        {
          id: '00008130-PHYS-MJPEG',
          udid: '00008130-PHYS-MJPEG',
          platform: 'ios',
          kind: 'physical',
          name: 'iPhone MJPEG',
          osVersion: '18.2',
          state: 'booted',
          scaleFactor: 3,
        },
      ],
    });
    const mjpegManager = new EmulatorManager({
      machineId: 'mac-studio',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: iosSim as unknown as IosEmulatorBackend,
      iosPhysicalBackend: iosPhysicalNoFfmpeg as unknown as IosPhysicalBackend,
    });
    await mjpegManager.start({ deviceId: '00008130-PHYS-MJPEG' });
    expect(mjpegManager.getStreamSession('00008130-PHYS-MJPEG')?.codec).toBe('mjpeg');
    const receivedFrames: string[] = [];
    const unsub = mjpegManager.subscribeDeviceVideo('00008130-PHYS-MJPEG', (ev) => {
      if (ev.type === 'frame') {
        receivedFrames.push(ev.codec);
      }
    });
    expect(iosPhysicalNoFfmpeg.createFrameStream).toHaveBeenCalledTimes(1);
    expect(receivedFrames).toEqual(['mjpeg']);
    unsub();

    await mjpegManager.dispose();
    expect(iosPhysicalNoFfmpeg.dispose).toHaveBeenCalledTimes(1);
    await manager.dispose();
    expect(iosPhysical.dispose).toHaveBeenCalledTimes(1);
  });

  it('uses physical createVideoStream via CoreMediaIO even without ffmpeg, and supports MJPEG fallback', async () => {
    const android = createFakeAndroidBackend();
    const iosSim = createFakeIosBackend();
    iosSim.ownsDevice.mockResolvedValue(false);

    const iosPhysicalCmioOnly = createFakeIosPhysicalBackend({
      available: true,
      devicectlAvailable: true,
      iproxyAvailable: true,
      wdaConfigured: true,
      ffmpegAvailable: false,
      h264Encoder: null,
      cmioCaptureAvailable: true,
      devices: [
        {
          id: '00008130-PHYS-CMIO',
          udid: '00008130-PHYS-CMIO',
          platform: 'ios',
          kind: 'physical',
          name: 'USB iPhone 16 Pro',
          osVersion: '18.3',
          state: 'booted',
          scaleFactor: 3,
        },
      ],
    });

    const manager = new EmulatorManager({
      machineId: 'mac-mini',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: iosSim as unknown as IosEmulatorBackend,
      iosPhysicalBackend: iosPhysicalCmioOnly as unknown as IosPhysicalBackend,
    });

    const devRes = await manager.devices({ platform: 'ios' });
    expect(devRes.availability.ios.tools).toMatchObject({
      ffmpeg: false,
      cmioCapture: true,
    });

    await manager.start({ deviceId: '00008130-PHYS-CMIO' });
    expect(manager.getStreamSession('00008130-PHYS-CMIO')?.codec).toBe('h264');

    const receivedCodecs: string[] = [];
    const unsub = manager.subscribeDeviceVideo('00008130-PHYS-CMIO', (ev) => {
      if (ev.type === 'frame') {
        receivedCodecs.push(ev.codec);
      }
    });
    expect(iosPhysicalCmioOnly.createVideoStream).toHaveBeenCalledTimes(1);
    expect(iosPhysicalCmioOnly.createFrameStream).not.toHaveBeenCalled();
    expect(receivedCodecs).toContain('h264');
    unsub();

    // If createVideoStream later falls back to MJPEG, EmulatorManager switches session codec to mjpeg
    iosPhysicalCmioOnly.createVideoStream.mockImplementationOnce((_target: unknown, cbs: any) => ({
      start: vi.fn(() => {
        cbs.onFallbackToMjpeg?.(buildMinimalJpeg(390, 844), 'cmio + ffmpeg unavailable');
      }),
      stop: vi.fn(),
      setQuality: vi.fn(),
    }));
    const fallbackCodecs: string[] = [];
    const unsubFallback = manager.subscribeDeviceVideo('00008130-PHYS-CMIO', (ev) => {
      if (ev.type === 'frame') {
        fallbackCodecs.push(ev.codec);
      }
    });
    expect(fallbackCodecs).toEqual(['mjpeg']);
    expect(manager.getStreamSession('00008130-PHYS-CMIO')?.codec).toBe('mjpeg');
    unsubFallback();

    await manager.dispose();
  });

  it('propagates setDeviceDirectOnly before and during iOS video subscriptions and cleans up on unsubscribe/detach', async () => {
    const android = createFakeAndroidBackend();
    const iosSim = createFakeIosBackend();
    iosSim.checkAvailability.mockResolvedValue({
      available: true,
      devices: [
        {
          id: 'IOS-UDID-1',
          udid: 'IOS-UDID-1',
          platform: 'ios' as const,
          kind: 'simulator' as const,
          name: 'iPhone 16 Pro',
          osVersion: '18.2',
          state: 'booted' as const,
          resolution: { width: 1206, height: 2622 },
          runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2',
        },
      ],
      simctlAvailable: true,
      serveSimAvailable: true,
      ffmpegAvailable: true,
      h264Encoder: 'h264_videotoolbox',
    } as never);

    const simStreamHandles: Array<{
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      setQuality: ReturnType<typeof vi.fn>;
      setPreferMjpegPassthrough: ReturnType<typeof vi.fn>;
      options: { quality?: string; preferMjpegPassthrough?: boolean } | undefined;
      callbacks: any;
    }> = [];
    iosSim.createVideoStream.mockImplementation((_target: unknown, cbs: any, opts) => {
      const handle = {
        start: vi.fn(),
        stop: vi.fn(),
        setQuality: vi.fn(),
        setPreferMjpegPassthrough: vi.fn(),
        options: opts,
        callbacks: cbs,
      };
      simStreamHandles.push(handle);
      return handle;
    });

    const iosPhysical = createFakeIosPhysicalBackend({
      available: true,
      devicectlAvailable: true,
      iproxyAvailable: true,
      wdaConfigured: true,
      ffmpegAvailable: true,
      h264Encoder: 'h264_videotoolbox',
      devices: [
        {
          id: '00008130-PHYS-WIFI',
          udid: '00008130-PHYS-WIFI',
          coreDeviceId: 'CORE-WIFI-IPAD',
          platform: 'ios',
          kind: 'physical',
          name: 'Wi-Fi iPad',
          osVersion: '18.3',
          state: 'booted',
          scaleFactor: 2,
        },
      ],
    });
    const physStreamHandles: Array<{
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      setQuality: ReturnType<typeof vi.fn>;
      setPreferMjpegPassthrough: ReturnType<typeof vi.fn>;
      options: { quality?: string; preferMjpegPassthrough?: boolean } | undefined;
    }> = [];
    iosPhysical.createVideoStream.mockImplementation((_target: unknown, _cbs, opts) => {
      const handle = {
        start: vi.fn(),
        stop: vi.fn(),
        setQuality: vi.fn(),
        setPreferMjpegPassthrough: vi.fn(),
        options: opts,
      };
      physStreamHandles.push(handle);
      return handle;
    });

    const manager = new EmulatorManager({
      machineId: 'mac-mini',
      hostPlatform: 'darwin',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: iosSim as unknown as IosEmulatorBackend,
      iosPhysicalBackend: iosPhysical as unknown as IosPhysicalBackend,
    });

    // 1. iOS Simulator on default 'smooth' preset: even when direct-only, stays on ffmpeg H.264
    //    so tiers 1-4 (smooth/standard/hd/hd60) genuinely scale resolution & bitrate.
    manager.setDeviceDirectOnly('IOS-UDID-1', true);
    await manager.start({ deviceId: 'IOS-UDID-1' });
    const unsubSim1 = manager.subscribeDeviceVideo('IOS-UDID-1', () => {});
    expect(simStreamHandles).toHaveLength(1);
    expect(simStreamHandles[0].options?.preferMjpegPassthrough).toBe(false);

    // Switching iOS Simulator to 'native' while direct-only enables zero-buffer MJPEG passthrough.
    await manager.setQuality({ deviceId: 'IOS-UDID-1', quality: 'native' });
    expect(simStreamHandles[0].setPreferMjpegPassthrough).toHaveBeenLastCalledWith(true);

    // Emit an MJPEG passthrough frame (updates session.iosCodec to 'mjpeg').
    simStreamHandles[0].callbacks.onFallbackToMjpeg(buildMinimalJpeg(600, 1280));
    expect(manager.getStreamSession('IOS-UDID-1')?.codec).toBe('mjpeg');

    // 2. Toggle direct-only DURING active 'native' subscription -> forwarded live to active stream.
    simStreamHandles[0].setPreferMjpegPassthrough.mockClear();
    manager.setDeviceDirectOnly('IOS-UDID-1', false);
    expect(simStreamHandles[0].setPreferMjpegPassthrough).toHaveBeenNthCalledWith(1, false);
    manager.setDeviceDirectOnly('IOS-UDID-1', true);
    expect(simStreamHandles[0].setPreferMjpegPassthrough).toHaveBeenNthCalledWith(2, true);

    // Switching back from 'native' to 'hd' while still direct-only re-enables ffmpeg H.264.
    await manager.setQuality({ deviceId: 'IOS-UDID-1', quality: 'hd' });
    expect(simStreamHandles[0].setPreferMjpegPassthrough).toHaveBeenLastCalledWith(false);

    // 3. Unsubscribe cleans up stream reference so subsequent toggles do NOT hit stopped stream.
    unsubSim1();
    expect(simStreamHandles[0].stop).toHaveBeenCalledTimes(1);
    simStreamHandles[0].setPreferMjpegPassthrough.mockClear();
    manager.setDeviceDirectOnly('IOS-UDID-1', false);
    expect(simStreamHandles[0].setPreferMjpegPassthrough).not.toHaveBeenCalled();

    // 4. Re-subscribing after direct-only MJPEG passthrough with directOnly=false must still use createVideoStream (H.264), not createFrameStream.
    const unsubSim2 = manager.subscribeDeviceVideo('IOS-UDID-1', () => {});
    expect(simStreamHandles).toHaveLength(2);
    expect(simStreamHandles[1].options?.preferMjpegPassthrough).toBe(false);
    expect(iosSim.createFrameStream).not.toHaveBeenCalled();
    unsubSim2();

    // 5. Physical device: alias (coreDeviceId) and canonical UDID stay synchronized before/during subscription
    //    for all quality presets (WDA scales on-device), and detach cleans up active streams.
    await manager.start({ deviceId: '00008130-PHYS-WIFI' });
    manager.setDeviceDirectOnly('CORE-WIFI-IPAD', true);
    manager.subscribeDeviceVideo('00008130-PHYS-WIFI', () => {});
    expect(physStreamHandles).toHaveLength(1);
    expect(physStreamHandles[0].options?.preferMjpegPassthrough).toBe(true);

    manager.setDeviceDirectOnly('CORE-WIFI-IPAD', false);
    expect(physStreamHandles[0].setPreferMjpegPassthrough).toHaveBeenCalledWith(false);

    await manager.detach({ deviceId: '00008130-PHYS-WIFI' });
    physStreamHandles[0].setPreferMjpegPassthrough.mockClear();
    manager.setDeviceDirectOnly('00008130-PHYS-WIFI', true);
    expect(physStreamHandles[0].setPreferMjpegPassthrough).not.toHaveBeenCalled();

    await manager.dispose();
  });

  it('routes crashes list/get across Android, iOS Simulator, and iOS Physical backends via handleControlRequest', async () => {
    const android = createFakeAndroidBackend();
    const iosSim = createFakeIosBackend();
    const iosPhysical = createFakeIosPhysicalBackend({
      available: true,
      devicectlAvailable: true,
      iproxyAvailable: true,
      wdaConfigured: true,
      devices: [
        {
          id: '00008130-PHYS-CRASH',
          udid: '00008130-PHYS-CRASH',
          coreDeviceId: 'CORE-CRASH-ID',
          platform: 'ios',
          kind: 'physical',
          name: 'Crash Test iPhone',
          osVersion: '18.3',
          state: 'booted',
        },
      ],
    });

    const manager = new EmulatorManager({
      machineId: 'mac-mini',
      hostPlatform: 'darwin',
      now: () => 1700000000123,
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: iosSim as unknown as IosEmulatorBackend,
      iosPhysicalBackend: iosPhysical as unknown as IosPhysicalBackend,
    });

    // 1. Android crashes list & get
    const androidList = await manager.handleControlRequest({
      action: 'crashes',
      params: { deviceId: 'emulator-5554', limit: 5, processName: 'example' },
    });
    expect(androidList).toEqual({
      ok: true,
      result: {
        action: 'crashes',
        data: {
          op: 'list',
          crashes: [
            {
              id: 'crash-1',
              processName: 'com.example.app',
              timestamp: '12-17 07:10:01.123',
              sizeBytes: 512,
            },
          ],
          capturedAt: 1700000000123,
        },
      },
    });
    expect(android.listCrashReports).toHaveBeenCalledWith('emulator-5554', {
      limit: 5,
      processName: 'example',
    });

    const androidGet = await manager.handleControlRequest({
      action: 'crashes',
      params: { deviceId: 'emulator-5554', op: 'get', crashId: 'latest', maxBytes: 4096 },
    });
    expect(androidGet.ok).toBe(true);
    if (androidGet.ok && androidGet.result.action === 'crashes') {
      expect(androidGet.result.data.crash?.id).toBe('crash-1');
    }
    expect(android.getCrashReport).toHaveBeenCalledWith('emulator-5554', 'latest', {
      maxBytes: 4096,
    });

    // 2. iOS Simulator crashes
    const simList = await manager.handleControlRequest({
      action: 'crashes',
      params: { deviceId: 'IOS-UDID-1' },
    });
    expect(simList.ok).toBe(true);
    expect(iosSim.listCrashReports).toHaveBeenCalledWith('IOS-UDID-1', { limit: 20 });

    const simGet = await manager.handleControlRequest({
      action: 'crashes',
      params: { deviceId: 'IOS-UDID-1', op: 'get', crashId: 'SimApp-2026-12-17-073303.ips' },
    });
    expect(simGet.ok).toBe(true);
    expect(iosSim.getCrashReport).toHaveBeenCalledWith(
      'IOS-UDID-1',
      'SimApp-2026-12-17-073303.ips',
      { maxBytes: 128 * 1024 },
    );

    // 3. iOS Physical crashes + ax maxDepth passthrough
    const physList = await manager.handleControlRequest({
      action: 'crashes',
      params: { deviceId: '00008130-PHYS-CRASH', processName: 'Aweme' },
    });
    expect(physList.ok).toBe(true);
    expect(iosPhysical.listCrashReports).toHaveBeenCalledWith('00008130-PHYS-CRASH', {
      limit: 20,
      processName: 'Aweme',
    });

    const physGet = await manager.handleControlRequest({
      action: 'crashes',
      params: {
        deviceId: '00008130-PHYS-CRASH',
        op: 'get',
        crashId: 'Aweme-2026-12-17-073303.ips',
      },
    });
    expect(physGet.ok).toBe(true);
    expect(iosPhysical.getCrashReport).toHaveBeenCalledWith(
      '00008130-PHYS-CRASH',
      'Aweme-2026-12-17-073303.ips',
      { maxBytes: 128 * 1024 },
    );

    await manager.ax({ deviceId: '00008130-PHYS-CRASH', maxDepth: 12 });
    expect(iosPhysical.getAccessibilityTree).toHaveBeenCalledWith('00008130-PHYS-CRASH', {
      maxDepth: 12,
    });

    // 4. Missing crashId when op === 'get' returns invalid_request
    const invalidGet = await manager.handleControlRequest({
      action: 'crashes',
      params: { deviceId: 'emulator-5554', op: 'get' },
    });
    expect(invalidGet).toMatchObject({ ok: false, code: 'invalid_request' });

    await manager.dispose();
  });
});
