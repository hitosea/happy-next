import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDaemonControlServer } from '@/daemon/controlServer';
import { EmulatorManager } from './manager';
import type { AndroidEmulatorBackend } from './android';
import type { IosEmulatorBackend } from './ios';

describe('daemon controlServer /emulator/* endpoints', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function createStubManager(): EmulatorManager {
    const android = {
      checkAvailability: vi.fn(async () => ({
        available: true,
        devices: [
          {
            id: 'emulator-5554',
            platform: 'android' as const,
            kind: 'avd' as const,
            name: 'Pixel 8',
            state: 'booted' as const,
          },
        ],
        message: 'Ready',
        adbPath: '/sdk/adb',
      })),
      startSession: vi.fn(async () => ({
        deviceId: 'emulator-5554',
        platform: 'android' as const,
        streamCodec: 'h264' as const,
        quality: 'smooth' as const,
        qualityConfig: { maxSize: 720, maxFps: 30, videoBitRate: 1_000_000 },
      })),
      stopSession: vi.fn(async () => {}),
      setQuality: vi.fn(async (_id: string, quality: 'smooth' | 'standard' | 'hd' | 'hd60' | 'native') => ({
        deviceId: 'emulator-5554',
        platform: 'android' as const,
        streamCodec: 'h264' as const,
        quality,
        qualityConfig: { maxSize: 1080, maxFps: 30, videoBitRate: 2_000_000 },
      })),
      tap: vi.fn(async () => {}),
      doubleTap: vi.fn(async () => {}),
      listCrashReports: vi.fn(async () => [
        { id: 'crash-1', processName: 'com.example.app', timestamp: '12-17 07:10:01.000', sizeBytes: 128 },
      ]),
      dispose: vi.fn(),
    };
    const ios = {
      checkAvailability: vi.fn(async () => ({
        available: false,
        reason: 'macOS required',
        devices: [],
        simctlAvailable: false,
        serveSimAvailable: false,
      })),
      stopSession: vi.fn(async () => {}),
    };
    return new EmulatorManager({
      machineId: 'test-machine',
      hostPlatform: 'linux',
      androidBackend: android as unknown as AndroidEmulatorBackend,
      iosBackend: ios as unknown as IosEmulatorBackend,
    });
  }

  it('serves /emulator/control and /emulator/:action routes with proper status codes', async () => {
    const manager = createStubManager();
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: async () => ({ type: 'error', errorMessage: 'unused' }),
      requestShutdown: () => {},
      onHappySessionWebhook: () => {},
      onEmulatorControl: (req) => manager.handleControlRequest(req),
    });
    cleanups.push(server.stop);

    const baseUrl = `http://127.0.0.1:${server.port}`;

    // 1. Unified /emulator/control -> devices
    const devicesRes = await fetch(`${baseUrl}/emulator/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'devices', params: {} }),
    });
    expect(devicesRes.status).toBe(200);
    const devicesJson = (await devicesRes.json()) as any;
    expect(devicesJson.ok).toBe(true);
    expect(devicesJson.result.action).toBe('devices');
    expect(devicesJson.result.data.devices).toHaveLength(1);

    // 2. Per-action route /emulator/start
    const startRes = await fetch(`${baseUrl}/emulator/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/repo/app' }),
    });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as any;
    expect(startJson.result.data.session.deviceId).toBe('emulator-5554');

    // 3. Kebab-case alias route /emulator/double-tap
    const doubleTapRes = await fetch(`${baseUrl}/emulator/double-tap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/repo/app', x: 0.5, y: 0.5 }),
    });
    expect(doubleTapRes.status).toBe(200);
    expect(((await doubleTapRes.json()) as any).ok).toBe(true);

    // 4. Alias /emulator/quality -> setQuality
    const qualityRes = await fetch(`${baseUrl}/emulator/quality`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/repo/app', quality: 'standard' }),
    });
    expect(qualityRes.status).toBe(200);
    expect(((await qualityRes.json()) as any).result.data.quality).toBe('standard');

    // 4b. Per-action route /emulator/crashes
    const crashesRes = await fetch(`${baseUrl}/emulator/crashes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/repo/app', op: 'list', limit: 10 }),
    });
    expect(crashesRes.status).toBe(200);
    const crashesJson = (await crashesRes.json()) as any;
    expect(crashesJson.ok).toBe(true);
    expect(crashesJson.result.action).toBe('crashes');
    expect(crashesJson.result.data.crashes).toHaveLength(1);

    // 5. Validation error returns HTTP 400
    const badRes = await fetch(`${baseUrl}/emulator/tap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/repo/app', x: 5, y: 0.5 }),
    });
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as any).code).toBe('invalid_request');

    // 6. Unknown action route returns HTTP 400
    const unknownRes = await fetch(`${baseUrl}/emulator/not-a-real-action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(unknownRes.status).toBe(400);

    // 7. Another project shares the machine-level attached device seamlessly
    const crossProjectTap = await fetch(`${baseUrl}/emulator/tap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/other/project', x: 0.5, y: 0.5 }),
    });
    expect(crossProjectTap.status).toBe(200);
    expect(((await crossProjectTap.json()) as any).ok).toBe(true);

    // 8. Alias /emulator/stop -> detach
    const stopRes = await fetch(`${baseUrl}/emulator/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/repo/app' }),
    });
    expect(stopRes.status).toBe(200);
    expect(((await stopRes.json()) as any).result.data.detached).toBe(true);

    // 9. After detaching all devices, omitted deviceId returns HTTP 409 (not_attached)
    const unattachedRes = await fetch(`${baseUrl}/emulator/tap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectPath: '/other/project', x: 0.5, y: 0.5 }),
    });
    expect(unattachedRes.status).toBe(409);
    expect(((await unattachedRes.json()) as any).code).toBe('not_attached');
  });

  it('forwards /emulator/control requests with top-level machine to onRemoteEmulatorControl', async () => {
    const localHandler = vi.fn(async () => ({
      ok: true as const,
      result: { action: 'tap' as const, data: { ok: true as const, durationMs: 1 } },
    }));
    const remoteHandler = vi.fn(async () => ({
      ok: true as const,
      result: { action: 'tap' as const, data: { ok: true as const, durationMs: 12 } },
    }));

    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: async () => ({ type: 'error', errorMessage: 'unused' }),
      requestShutdown: () => {},
      onHappySessionWebhook: () => {},
      onEmulatorControl: localHandler,
      onRemoteEmulatorControl: remoteHandler,
    });
    cleanups.push(server.stop);

    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Remote unified request
    const remoteRes = await fetch(`${baseUrl}/emulator/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        machine: 'Mac mini',
        timeoutMs: 15_000,
        action: 'tap',
        params: { x: 0.5, y: 0.5 },
      }),
    });
    expect(remoteRes.status).toBe(200);
    expect(await remoteRes.json()).toMatchObject({
      ok: true,
      result: { action: 'tap', data: { ok: true, durationMs: 12 } },
    });
    expect(localHandler).not.toHaveBeenCalled();
    expect(remoteHandler).toHaveBeenCalledWith(
      'Mac mini',
      { action: 'tap', params: { x: 0.5, y: 0.5 } },
      15_000,
    );

    // Invalid remote request returns HTTP 400 without invoking handler
    const invalidRemote = await fetch(`${baseUrl}/emulator/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        machine: 'Mac mini',
        action: 'tap',
        params: { x: 2, y: 0.5 },
      }),
    });
    expect(invalidRemote.status).toBe(400);
    expect(await invalidRemote.json()).toMatchObject({ ok: false, code: 'invalid_request' });

    // Local request (no machine) still routes to onEmulatorControl
    const localRes = await fetch(`${baseUrl}/emulator/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'tap', params: { x: 0.5, y: 0.5 } }),
    });
    expect(localRes.status).toBe(200);
    expect(localHandler).toHaveBeenCalledTimes(1);
  });

  it('returns 503 when emulator control is not wired into the control server', async () => {
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: async () => ({ type: 'error', errorMessage: 'unused' }),
      requestShutdown: () => {},
      onHappySessionWebhook: () => {},
    });
    cleanups.push(server.stop);

    const res = await fetch(`http://127.0.0.1:${server.port}/emulator/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' });
  });
});
