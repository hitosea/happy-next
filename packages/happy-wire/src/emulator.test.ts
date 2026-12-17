import { describe, expect, it } from 'vitest';
import {
  buildEmulatorProjectKey,
  DEFAULT_EMULATOR_QUALITY,
  EMULATOR_BUTTONS,
  EMULATOR_CONTROL_ACTIONS,
  EMULATOR_CONTROL_RPC,
  EMULATOR_DEVICE_KINDS,
  EMULATOR_DEVICE_STATES,
  EMULATOR_ORIENTATIONS,
  EMULATOR_PLATFORMS,
  EMULATOR_QUALITY_ORDER,
  EMULATOR_QUALITY_SPECS,
  EMULATOR_RTC_CHUNK_SIZE,
  EMULATOR_RTC_DATACHANNEL_LABEL,
  EMULATOR_RTC_SIGNAL_EVENT,
  EMULATOR_SCREENSHOT_MIME_TYPES,
  EmulatorAppRequestSchema,
  EmulatorAppResponseSchema,
  EmulatorAttachRequestSchema,
  EmulatorAvailabilitySchema,
  EmulatorAxRequestSchema,
  EmulatorAxResponseSchema,
  EmulatorButtonRequestSchema,
  EmulatorClipboardRequestSchema,
  EmulatorClipboardResponseSchema,
  EmulatorControlRequestSchema,
  EmulatorControlResponseSchema,
  EmulatorCrashReportSchema,
  EmulatorCrashSummarySchema,
  EmulatorCrashesRequestSchema,
  EmulatorCrashesResponseSchema,
  EmulatorDetachRequestSchema,
  EmulatorDeviceSchema,
  EmulatorDevicesRequestSchema,
  EmulatorDevicesResponseSchema,
  EmulatorDirectStreamChunkMessageSchema,
  EmulatorDirectStreamEndpointSchema,
  EmulatorDoubleTapRequestSchema,
  EmulatorExecRequestSchema,
  EmulatorExecResponseSchema,
  EmulatorGestureRequestSchema,
  EmulatorLongPressRequestSchema,
  EmulatorLogsRequestSchema,
  EmulatorLogsResponseSchema,
  EmulatorOpenUrlRequestSchema,
  EmulatorPermissionsRequestSchema,
  EmulatorQualitySpecSchema,
  EmulatorRotateRequestSchema,
  EmulatorRtcClientSignalSchema,
  EmulatorRtcDaemonSignalSchema,
  EmulatorRtcSignalPayloadSchema,
  EmulatorScreenshotRequestSchema,
  EmulatorScreenshotResponseSchema,
  EmulatorSessionSummarySchema,
  EmulatorSetQualityRequestSchema,
  EmulatorShutdownRequestSchema,
  EmulatorStartRequestSchema,
  EmulatorEncryptedFrameSchema,
  EmulatorRelayedFrameSchema,
  EmulatorStatusResponseSchema,
  EmulatorStreamDemandSchema,
  EmulatorStreamInputEventSchema,
  EmulatorStreamPacketSchema,
  EmulatorSwipeRequestSchema,
  EmulatorTapRequestSchema,
  EmulatorTypeRequestSchema,
  getEmulatorQualitySpec,
  isEmulatorQualityPreset,
  normalizeEmulatorProjectPath,
  parseEmulatorProjectKey,
} from './index';

describe('emulator wire contract', () => {
  it('defines canonical enums and exact quality preset specs', () => {
    expect(EMULATOR_PLATFORMS).toEqual(['android', 'ios']);
    expect(EMULATOR_DEVICE_KINDS).toEqual(['physical', 'avd', 'simulator']);
    expect(EMULATOR_DEVICE_STATES).toEqual(['booted', 'shutdown', 'offline']);
    expect(EMULATOR_ORIENTATIONS).toEqual(['portrait', 'landscape']);
    expect(EMULATOR_QUALITY_ORDER).toEqual(['smooth', 'standard', 'hd', 'hd60', 'native']);
    expect(DEFAULT_EMULATOR_QUALITY).toBe('smooth');
    expect(EMULATOR_BUTTONS).toEqual([
      'back',
      'home',
      'recents',
      'power',
      'volume_up',
      'volume_down',
      'lock',
      'menu',
    ]);
    expect(EMULATOR_CONTROL_RPC).toBe('emulator-control');

    for (const preset of EMULATOR_QUALITY_ORDER) {
      const spec = EMULATOR_QUALITY_SPECS[preset];
      expect(EmulatorQualitySpecSchema.parse(spec)).toEqual(spec);
      expect(isEmulatorQualityPreset(preset)).toBe(true);
    }

    expect(EMULATOR_QUALITY_SPECS.smooth).toMatchObject({
      android: { maxSize: 720, maxFps: 24, bitRateBps: 800_000 },
      ios: { maxSize: 720, maxFps: 24, bitRateBps: 800_000, jpegQuality: 55 },
    });
    expect(EMULATOR_QUALITY_SPECS.standard).toMatchObject({
      android: { maxSize: 1080, maxFps: 30, bitRateBps: 1_800_000 },
      ios: { maxSize: 1080, maxFps: 30, bitRateBps: 1_800_000, jpegQuality: 70 },
    });
    expect(EMULATOR_QUALITY_SPECS.hd).toMatchObject({
      android: { maxSize: 1280, maxFps: 30, bitRateBps: 3_000_000 },
      ios: { maxSize: 1280, maxFps: 30, bitRateBps: 3_000_000, jpegQuality: 82 },
    });
    expect(EMULATOR_QUALITY_SPECS.hd60).toMatchObject({
      android: { maxSize: 1440, maxFps: 60, bitRateBps: 5_000_000 },
      ios: { maxSize: 1440, maxFps: 60, bitRateBps: 5_000_000, jpegQuality: 88 },
    });
    expect(EMULATOR_QUALITY_SPECS.native).toMatchObject({
      android: { maxSize: 0, maxFps: 60, bitRateBps: 8_000_000 },
      ios: { maxSize: 0, maxFps: 60, bitRateBps: 8_000_000, jpegQuality: 95 },
    });

    expect(getEmulatorQualitySpec()).toEqual(EMULATOR_QUALITY_SPECS.smooth);
    expect(getEmulatorQualitySpec(null)).toEqual(EMULATOR_QUALITY_SPECS.smooth);
    expect(getEmulatorQualitySpec('hd60')).toEqual(EMULATOR_QUALITY_SPECS.hd60);
    expect(getEmulatorQualitySpec('native')).toEqual(EMULATOR_QUALITY_SPECS.native);
    expect(isEmulatorQualityPreset('ultra')).toBe(false);
    expect(isEmulatorQualityPreset(undefined)).toBe(false);
  });

  it('builds and parses project-scoped keys consistently', () => {
    const key = buildEmulatorProjectKey(' mac-studio ', '/Users/dev/app///');
    expect(key).toBe('mac-studio:/Users/dev/app');
    expect(parseEmulatorProjectKey(key)).toEqual({
      machineId: 'mac-studio',
      projectPath: '/Users/dev/app',
    });
    expect(normalizeEmulatorProjectPath('C:\\Users\\dev\\mobile\\')).toBe('C:/Users/dev/mobile');
    expect(parseEmulatorProjectKey('no-colon')).toBeNull();
    expect(parseEmulatorProjectKey(':missing-machine')).toBeNull();
  });

  it('validates core device, availability, and project-bound session summary models', () => {
    const device = EmulatorDeviceSchema.parse({
      id: 'emulator-5554',
      name: 'Pixel 8 API 35',
      platform: 'android',
      kind: 'avd',
      state: 'booted',
      osVersion: 'Android 15',
      apiLevel: 35,
      avdName: 'Pixel_8_API_35',
      screenWidth: 1080,
      screenHeight: 2400,
      densityDpi: 420,
      orientation: 'portrait',
      attachedProjectKey: 'mac-1:/Users/dev/app',
    });
    expect(device.id).toBe('emulator-5554');

    const availability = EmulatorAvailabilitySchema.parse({
      machineId: 'mac-1',
      hostPlatform: 'darwin',
      android: { available: true, tools: { adb: true, emulator: true, scrcpy: true }, deviceCount: 2 },
      ios: { available: true, tools: { xcrun: true, simctl: true }, deviceCount: 4 },
      checkedAt: 1700000000000,
    });
    expect(availability.android.available).toBe(true);

    // Defaults: quality -> 'smooth', orientation -> 'portrait'
    const session = EmulatorSessionSummarySchema.parse({
      projectKey: 'mac-1:/Users/dev/app',
      machineId: 'mac-1',
      projectPath: '/Users/dev/app',
      deviceId: 'emulator-5554',
      platform: 'android',
      status: 'attached',
    });
    expect(session.quality).toBe('smooth');
    expect(session.orientation).toBe('portrait');

    expect(
      EmulatorSessionSummarySchema.safeParse({
        projectKey: '   ',
        machineId: 'mac-1',
        projectPath: '/Users/dev/app',
        deviceId: 'emulator-5554',
        platform: 'android',
        status: 'attached',
      }).success,
    ).toBe(false);
  });

  it('validates lifecycle, quality, and screenshot requests & responses', () => {
    expect(EmulatorDevicesRequestSchema.parse({})).toEqual({
      includeOffline: true,
      refresh: false,
    });

    const attach = EmulatorAttachRequestSchema.parse({
      projectKey: 'mac-1:/repo',
      deviceId: 'Pixel_8_API_35',
    });
    expect(attach.bootIfNeeded).toBe(true);
    expect(attach.quality).toBe('smooth');
    expect(EmulatorStartRequestSchema.parse({ deviceId: 'iPhone-16' }).quality).toBe('smooth');

    expect(EmulatorDetachRequestSchema.parse({})).toEqual({ stopStream: true });
    expect(EmulatorShutdownRequestSchema.parse({})).toEqual({ force: false });

    expect(
      EmulatorSetQualityRequestSchema.parse({
        projectKey: 'mac-1:/repo',
        quality: 'hd60',
      }).quality,
    ).toBe('hd60');
    expect(
      EmulatorSetQualityRequestSchema.safeParse({
        quality: '4k',
      }).success,
    ).toBe(false);

    const shotReq = EmulatorScreenshotRequestSchema.parse({});
    expect(shotReq.format).toBe('png');
    expect(EMULATOR_SCREENSHOT_MIME_TYPES[shotReq.format]).toBe('image/png');

    const shotRes = EmulatorScreenshotResponseSchema.parse({
      format: 'jpeg',
      mimeType: 'image/jpeg',
      width: 720,
      height: 1600,
      dataBase64: 'ZmFrZQ==',
      capturedAt: 1700000000000,
    });
    expect(shotRes.width).toBe(720);

    const devicesRes = EmulatorDevicesResponseSchema.parse({
      devices: [],
      availability: {
        android: { available: false, reason: 'adb not found' },
        ios: { available: false, reason: 'macOS required' },
      },
    });
    expect(devicesRes.sessions).toEqual([]);

    const statusRes = EmulatorStatusResponseSchema.parse({ session: null });
    expect(statusRes.session).toBeNull();
    expect(statusRes.sessions).toEqual([]);
  });

  it('validates touch, gesture, text, button, and rotation inputs and rejects invalid bounds', () => {
    expect(EmulatorTapRequestSchema.parse({ x: 0, y: 1 })).toEqual({ x: 0, y: 1 });
    expect(EmulatorTapRequestSchema.safeParse({ x: -0.01, y: 0.5 }).success).toBe(false);
    expect(EmulatorTapRequestSchema.safeParse({ x: 0.5, y: 1.01 }).success).toBe(false);
    expect(EmulatorTapRequestSchema.safeParse({ x: Number.NaN, y: 0.5 }).success).toBe(false);

    expect(EmulatorDoubleTapRequestSchema.parse({ x: 0.5, y: 0.5 }).intervalMs).toBe(100);
    expect(EmulatorLongPressRequestSchema.parse({ x: 0.5, y: 0.5 }).durationMs).toBe(600);
    expect(
      EmulatorSwipeRequestSchema.parse({ fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.2 }).durationMs,
    ).toBe(300);

    // Valid multi-point gesture with iOS edge swipe
    const gesture = EmulatorGestureRequestSchema.parse({
      points: [
        { type: 'begin', x: 0.01, y: 0.5, edge: 1 },
        { type: 'move', x: 0.35, y: 0.5 },
        { type: 'end', x: 0.7, y: 0.5 },
      ],
    });
    expect(gesture.points).toHaveLength(3);

    // Invalid gestures: single point, wrong start, wrong end, invalid edge
    expect(
      EmulatorGestureRequestSchema.safeParse({
        points: [{ type: 'begin', x: 0.5, y: 0.5 }],
      }).success,
    ).toBe(false);
    expect(
      EmulatorGestureRequestSchema.safeParse({
        points: [
          { type: 'move', x: 0.1, y: 0.1 },
          { type: 'end', x: 0.5, y: 0.5 },
        ],
      }).success,
    ).toBe(false);
    expect(
      EmulatorGestureRequestSchema.safeParse({
        points: [
          { type: 'begin', x: 0.1, y: 0.1 },
          { type: 'move', x: 0.5, y: 0.5 },
        ],
      }).success,
    ).toBe(false);
    expect(
      EmulatorGestureRequestSchema.safeParse({
        points: [
          { type: 'begin', x: 0.1, y: 0.1, edge: 5 },
          { type: 'end', x: 0.5, y: 0.5 },
        ],
      }).success,
    ).toBe(false);

    expect(EmulatorTypeRequestSchema.parse({ text: 'hello' })).toEqual({
      text: 'hello',
      paste: false,
      submit: false,
      clearFirst: false,
    });
    expect(EmulatorTypeRequestSchema.safeParse({ text: '' }).success).toBe(false);

    for (const button of EMULATOR_BUTTONS) {
      expect(EmulatorButtonRequestSchema.parse({ button })).toEqual({
        button,
        longPress: false,
      });
    }
    expect(EmulatorButtonRequestSchema.safeParse({ button: 'bixby' }).success).toBe(false);

    expect(EmulatorRotateRequestSchema.parse({ orientation: 'landscape', angle: 90 })).toEqual({
      orientation: 'landscape',
      angle: 90,
    });
    expect(EmulatorRotateRequestSchema.safeParse({ orientation: 'landscape', angle: 45 }).success).toBe(
      false,
    );
  });

  it('validates app, permissions, openUrl, clipboard, ax, logs, and exec actions', () => {
    expect(EmulatorAppRequestSchema.parse({ op: 'install', path: ' /tmp/app.apk ' })).toEqual({
      op: 'install',
      path: '/tmp/app.apk',
      reinstall: true,
      grantPermissions: false,
    });
    expect(
      EmulatorAppRequestSchema.parse({
        op: 'launch',
        appId: 'com.example.app',
        activity: '.MainActivity',
      }),
    ).toMatchObject({ op: 'launch', appId: 'com.example.app', clearState: false });
    expect(EmulatorAppRequestSchema.parse({ op: 'terminate', appId: 'com.example.app' })).toEqual({
      op: 'terminate',
      appId: 'com.example.app',
    });
    expect(EmulatorAppRequestSchema.parse({ op: 'uninstall', appId: 'com.example.app' })).toEqual({
      op: 'uninstall',
      appId: 'com.example.app',
      keepData: false,
    });
    expect(EmulatorAppRequestSchema.parse({ op: 'list' })).toEqual({
      op: 'list',
      includeSystem: false,
    });
    expect(EmulatorAppRequestSchema.safeParse({ op: 'launch' }).success).toBe(false);

    expect(
      EmulatorAppResponseSchema.parse({
        op: 'list',
        apps: [{ appId: 'com.example.app', name: 'Example', running: true }],
      }).apps,
    ).toHaveLength(1);

    expect(
      EmulatorPermissionsRequestSchema.parse({
        op: 'grant',
        appId: 'com.example.app',
        permission: 'android.permission.CAMERA',
      }),
    ).toMatchObject({ op: 'grant', appId: 'com.example.app' });
    expect(EmulatorPermissionsRequestSchema.parse({ op: 'reset' })).toEqual({ op: 'reset' });
    expect(
      EmulatorPermissionsRequestSchema.safeParse({
        op: 'revoke',
        appId: 'com.example.app',
      }).success,
    ).toBe(false);

    expect(EmulatorOpenUrlRequestSchema.parse({ url: ' https://happy.dev/test ' }).url).toBe(
      'https://happy.dev/test',
    );
    expect(EmulatorOpenUrlRequestSchema.parse({ url: 'myapp://settings/profile' }).url).toBe(
      'myapp://settings/profile',
    );
    expect(EmulatorOpenUrlRequestSchema.safeParse({ url: 'not-a-url' }).success).toBe(false);
    expect(EmulatorOpenUrlRequestSchema.safeParse({ url: 'https://example.com\ninjected' }).success).toBe(
      false,
    );

    expect(EmulatorClipboardRequestSchema.parse({ op: 'get' })).toEqual({ op: 'get' });
    expect(EmulatorClipboardRequestSchema.parse({ op: 'set', text: '' })).toEqual({
      op: 'set',
      text: '',
    });
    expect(EmulatorClipboardResponseSchema.parse({ op: 'get', text: 'copied' }).text).toBe('copied');

    expect(EmulatorAxRequestSchema.parse({})).toEqual({
      includeNonInteractive: true,
      format: 'tree',
    });
    const axRes = EmulatorAxResponseSchema.parse({
      format: 'tree',
      capturedAt: 1700000000000,
      nodes: [
        {
          role: 'Window',
          bounds: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            {
              id: 'login_btn',
              role: 'Button',
              label: 'Sign in',
              clickable: true,
              bounds: { x: -0.05, y: 0.4, width: 0.5, height: 0.08 },
            },
          ],
        },
      ],
    });
    expect(axRes.nodes?.[0]?.children?.[0]?.id).toBe('login_btn');

    expect(EmulatorLogsRequestSchema.parse({})).toEqual({
      lines: 200,
      clear: false,
    });
    expect(
      EmulatorLogsResponseSchema.parse({
        lines: ['I/ActivityManager: Start proc'],
        capturedAt: 1700000000000,
      }).truncated,
    ).toBe(false);

    expect(EmulatorExecRequestSchema.parse({ command: 'getprop ro.build.version.sdk' })).toEqual({
      command: 'getprop ro.build.version.sdk',
      timeoutMs: 30_000,
    });
    expect(EmulatorExecRequestSchema.safeParse({ command: '   ' }).success).toBe(false);
    expect(
      EmulatorExecResponseSchema.parse({
        exitCode: 0,
        stdout: '35\n',
        stderr: '',
      }).timedOut,
    ).toBe(false);

    expect(EmulatorCrashesRequestSchema.parse({})).toEqual({
      op: 'list',
      limit: 20,
      maxBytes: 128 * 1024,
    });
    expect(
      EmulatorCrashesRequestSchema.parse({
        op: 'get',
        crashId: ' App-2026-12-17.ips ',
        maxBytes: 4096,
      }),
    ).toMatchObject({
      op: 'get',
      crashId: 'App-2026-12-17.ips',
      maxBytes: 4096,
    });
    expect(EmulatorCrashesRequestSchema.safeParse({ op: 'get' }).success).toBe(false);
    expect(EmulatorCrashesRequestSchema.safeParse({ limit: 201 }).success).toBe(false);
    expect(EmulatorCrashesRequestSchema.safeParse({ maxBytes: 512 * 1024 + 1 }).success).toBe(false);

    expect(
      EmulatorCrashSummarySchema.parse({
        id: 'App-2026-12-17.ips',
        processName: 'App',
        timestamp: '2026-12-17T07:33:03Z',
        sizeBytes: 2048,
      }),
    ).toMatchObject({ id: 'App-2026-12-17.ips', processName: 'App' });
    expect(
      EmulatorCrashReportSchema.parse({
        id: 'App-2026-12-17.ips',
        content: 'crash body',
      }).truncated,
    ).toBe(false);
    expect(
      EmulatorCrashesResponseSchema.parse({
        op: 'list',
        crashes: [{ id: 'crash-1', processName: 'com.example.app' }],
        capturedAt: 1700000000000,
      }).crashes,
    ).toHaveLength(1);
  });

  it('validates unified control RPC requests and success/error responses', () => {
    expect(EMULATOR_CONTROL_ACTIONS).toContain('attach');
    expect(EMULATOR_CONTROL_ACTIONS).toContain('start');
    expect(EMULATOR_CONTROL_ACTIONS).toContain('crashes');
    expect(EMULATOR_CONTROL_ACTIONS).toHaveLength(24);

    const crashesReq = EmulatorControlRequestSchema.parse({ action: 'crashes' });
    expect(crashesReq).toEqual({
      action: 'crashes',
      params: { op: 'list', limit: 20, maxBytes: 128 * 1024 },
    });

    const devicesReq = EmulatorControlRequestSchema.parse({ action: 'devices' });
    expect(devicesReq).toEqual({
      action: 'devices',
      params: { includeOffline: true, refresh: false },
    });

    const startReq = EmulatorControlRequestSchema.parse({
      action: 'start',
      params: { projectKey: 'mac-1:/repo', deviceId: 'sim-1' },
    });
    expect(startReq.action).toBe('start');
    if (startReq.action === 'start') {
      expect(startReq.params.quality).toBe('smooth');
      expect(startReq.params.bootIfNeeded).toBe(true);
    }

    const okRes = EmulatorControlResponseSchema.parse({
      ok: true,
      result: {
        action: 'tap',
        data: { ok: true, durationMs: 12 },
      },
    });
    expect(okRes.ok).toBe(true);

    const errRes = EmulatorControlResponseSchema.parse({
      ok: false,
      code: 'device_not_found',
      error: 'No emulator attached to project',
    });
    expect(errRes.ok).toBe(false);
  });

  it('validates Phase 2 streaming packets, relay frames, demand, and input events', () => {
    const h264Packet = EmulatorStreamPacketSchema.parse({
      t: 'frame',
      codec: 'h264',
      seq: 0,
      timestampMs: 1700000000123,
      width: 720,
      height: 1600,
      orientation: 'portrait',
      keyFrame: true,
      dataBase64: 'AAAA',
    });
    expect(h264Packet.t).toBe('frame');

    const statePacket = EmulatorStreamPacketSchema.parse({
      t: 'state',
      state: 'live',
      codec: 'h264',
      quality: 'smooth',
    });
    expect(statePacket.t).toBe('state');

    const encrypted = EmulatorEncryptedFrameSchema.parse({
      deviceId: 'emulator-5554',
      seq: 1,
      codec: 'h264',
      keyFrame: true,
      payload: 'ciphertext',
    });
    expect(encrypted.deviceId).toBe('emulator-5554');

    const relayed = EmulatorRelayedFrameSchema.parse({
      machineId: 'mac-1',
      deviceId: 'emulator-5554',
      seq: 1,
      codec: 'mjpeg',
      payload: 'ciphertext',
    });
    expect(relayed.machineId).toBe('mac-1');

    const demand = EmulatorStreamDemandSchema.parse({
      deviceId: 'emulator-5554',
      subscriberCount: 1,
      requestKeyFrame: true,
    });
    expect(demand.subscriberCount).toBe(1);

    const touchEvent = EmulatorStreamInputEventSchema.parse({
      kind: 'touch',
      phase: 'down',
      x: 0.5,
      y: 0.5,
    });
    expect(touchEvent).toEqual({
      kind: 'touch',
      phase: 'down',
      x: 0.5,
      y: 0.5,
      pointerId: 0,
    });
  });

  it('validates WebRTC DataChannel signaling envelopes, chunk framing, and directStream.webrtc', () => {
    expect(EMULATOR_RTC_SIGNAL_EVENT).toBe('emulator-rtc-signal');
    expect(EMULATOR_RTC_DATACHANNEL_LABEL).toBe('emulator');
    expect(EMULATOR_RTC_CHUNK_SIZE).toBe(48 * 1024);

    const endpoint = EmulatorDirectStreamEndpointSchema.parse({
      urls: ['ws://127.0.0.1:50000/emulator'],
      token: 'secret-token',
      webrtc: true,
    });
    expect(endpoint.webrtc).toBe(true);

    const offer = EmulatorRtcClientSignalSchema.parse({
      machineId: 'mac-1',
      peerId: 'rtc-peer-1',
      signal: { type: 'offer', sdp: 'v=0\r\n...', token: 'secret-token' },
    });
    expect(offer.signal.type).toBe('offer');

    const answer = EmulatorRtcDaemonSignalSchema.parse({
      peerId: 'rtc-peer-1',
      signal: { type: 'answer', sdp: 'v=0\r\n...' },
    });
    expect(answer.signal.type).toBe('answer');

    const ice = EmulatorRtcSignalPayloadSchema.parse({
      type: 'ice',
      candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    expect(ice.type).toBe('ice');

    const chunk = EmulatorDirectStreamChunkMessageSchema.parse({
      type: 'chunk',
      id: 7,
      index: 0,
      total: 3,
      data: 'payload-slice',
    });
    expect(chunk.total).toBe(3);
    expect(
      EmulatorDirectStreamChunkMessageSchema.safeParse({
        type: 'chunk',
        id: 7,
        index: 0,
        total: 0,
        data: 'bad',
      }).success,
    ).toBe(false);
  });
});
