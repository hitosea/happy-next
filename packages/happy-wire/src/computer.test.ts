import { describe, expect, it } from 'vitest';
import {
  COMPUTER_ACTION_VERIFICATION_REASONS,
  COMPUTER_CAPTURE_ENGINES,
  COMPUTER_CONTROL_ACTIONS,
  COMPUTER_DELIVERY_MODES,
  COMPUTER_DIRECT_WS_PATH,
  COMPUTER_ERROR_CODES,
  COMPUTER_FRAME_EVENT,
  COMPUTER_INPUT_EVENT,
  COMPUTER_PEER_PURPOSE,
  COMPUTER_PEER_RPC_METHOD,
  COMPUTER_QUALITY_ORDER,
  COMPUTER_QUALITY_PRESETS,
  COMPUTER_RPC_METHOD,
  COMPUTER_RTC_CHUNK_SIZE,
  COMPUTER_RTC_DATACHANNEL_LABEL,
  COMPUTER_RTC_SIGNAL_EVENT,
  COMPUTER_SCREENSHOT_MIME_TYPES,
  COMPUTER_STREAM_DEMAND_EVENT,
  COMPUTER_SUBSCRIBE_EVENT,
  COMPUTER_UNSUBSCRIBE_EVENT,
  COMPUTER_WAIT_DEFAULT_TIMEOUT_MS,
  COMPUTER_WAIT_MAX_TIMEOUT_MS,
  ComputerActionMetadataSchema,
  ComputerActionVerificationSchema,
  ComputerCapabilitiesSchema,
  ComputerClickRequestSchema,
  ComputerControlRequestSchema,
  ComputerControlResponseSchema,
  ComputerDirectStreamChunkMessageSchema,
  ComputerDirectStreamClientMessageSchema,
  ComputerDirectStreamEndpointSchema,
  ComputerDirectStreamServerMessageSchema,
  ComputerDoctorReportSchema,
  ComputerDragRequestSchema,
  ComputerEncryptedFrameSchema,
  ComputerEncryptedInputSchema,
  ComputerErrorCodeSchema,
  ComputerGetAppStateRequestSchema,
  ComputerH264ConfigPacketSchema,
  ComputerH264DeltaPacketSchema,
  ComputerH264KeyFramePacketSchema,
  ComputerHotkeyRequestSchema,
  ComputerJpegPacketSchema,
  ComputerLaunchAppRequestSchema,
  ComputerListAppsRequestSchema,
  ComputerListWindowsRequestSchema,
  ComputerPeerControlRequestSchema,
  ComputerPeerControlResponseSchema,
  ComputerPerformSecondaryActionRequestSchema,
  ComputerPressKeyRequestSchema,
  ComputerQualityPresetSpecSchema,
  ComputerRelayedFrameSchema,
  ComputerRtcClientSignalSchema,
  ComputerRtcDaemonSignalSchema,
  ComputerRtcSignalPayloadSchema,
  ComputerScreenshotRequestSchema,
  ComputerScrollRequestSchema,
  ComputerSetValueRequestSchema,
  ComputerSnapshotSchema,
  ComputerStatusPacketSchema,
  ComputerStreamDemandSchema,
  ComputerStreamInputEventSchema,
  ComputerStreamPacketSchema,
  ComputerStreamTargetSchema,
  ComputerTypeTextRequestSchema,
  ComputerWaitRequestSchema,
  DEFAULT_COMPUTER_QUALITY,
  encodeComputerStreamTargetKey,
  getComputerQualitySpec,
  isComputerQualityPreset,
  parseComputerStreamTargetKey,
} from './index';

const H264_META = {
  width: 1280,
  height: 720,
  scale: 2,
  quality: 'hd' as const,
  targetKey: 'window:com.example.app:active',
  captureEngine: 'screenCaptureKit' as const,
  deliveryMode: 'background' as const,
};

describe('computer wire contract', () => {
  it('defines canonical constants, error codes, action list, and RPC names', () => {
    expect(COMPUTER_CONTROL_ACTIONS).toEqual([
      'capabilities',
      'doctor',
      'permissions',
      'list-apps',
      'list-windows',
      'launch-app',
      'get-app-state',
      'click',
      'perform-secondary-action',
      'set-value',
      'type-text',
      'press-key',
      'hotkey',
      'paste-text',
      'scroll',
      'drag',
      'wait',
      'screenshot',
      'batch',
    ]);
    expect(COMPUTER_CONTROL_ACTIONS).toHaveLength(19);
    expect(COMPUTER_RPC_METHOD).toBe('computer-control');
    expect(COMPUTER_PEER_RPC_METHOD).toBe('computer-peer-control');
    expect(COMPUTER_PEER_PURPOSE).toBe('computer-peer-control');
    expect(COMPUTER_WAIT_DEFAULT_TIMEOUT_MS).toBe(10_000);
    expect(COMPUTER_WAIT_MAX_TIMEOUT_MS).toBe(120_000);
    expect(COMPUTER_DELIVERY_MODES).toEqual(['background', 'foreground']);

    for (const code of [
      'app_not_found',
      'app_blocked',
      'system_shortcut_blocked',
      'window_not_found',
      'window_stale',
      'background_unavailable',
      'window_not_focused',
      'element_not_found',
      'unsupported_capability',
      'action_not_supported',
      'value_not_settable',
      'element_not_clickable',
      'element_not_enabled',
      'invalid_argument',
      'action_timeout',
      'wait_timeout',
      'verification_failed',
      'screenshot_failed',
      'accessibility_error',
      'permission_denied',
      'provider_unavailable',
      'internal_error',
    ] as const) {
      expect(COMPUTER_ERROR_CODES).toContain(code);
      expect(ComputerErrorCodeSchema.parse(code)).toBe(code);
    }
    expect(ComputerErrorCodeSchema.safeParse('unknown_code').success).toBe(false);

    expect(COMPUTER_ACTION_VERIFICATION_REASONS).toEqual([
      'accessibility_action_unasserted',
      'suspected_noop',
      'synthetic_input',
      'text_mismatch',
      'focus_not_text_field',
      'scroll_direction_mismatch',
    ]);
  });

  it('defines exact quality preset specs and lookup helpers', () => {
    expect(COMPUTER_QUALITY_ORDER).toEqual(['smooth', 'standard', 'hd', 'hd60', 'native']);
    expect(DEFAULT_COMPUTER_QUALITY).toBe('smooth');

    for (const preset of COMPUTER_QUALITY_ORDER) {
      const spec = COMPUTER_QUALITY_PRESETS[preset];
      expect(ComputerQualityPresetSpecSchema.parse(spec)).toEqual(spec);
      expect(isComputerQualityPreset(preset)).toBe(true);
    }
    expect(COMPUTER_QUALITY_PRESETS.smooth).toMatchObject({
      maxSize: 720,
      maxFps: 24,
      bitRateBps: 800_000,
      jpegQuality: 55,
    });
    expect(COMPUTER_QUALITY_PRESETS.native).toMatchObject({
      maxSize: 0,
      maxFps: 60,
      bitRateBps: 8_000_000,
      jpegQuality: 95,
    });
    expect(getComputerQualitySpec()).toEqual(COMPUTER_QUALITY_PRESETS.smooth);
    expect(getComputerQualitySpec('hd60')).toEqual(COMPUTER_QUALITY_PRESETS.hd60);
    expect(isComputerQualityPreset('4k')).toBe(false);
  });

  it('encodes and parses stable stream target keys', () => {
    const display = ComputerStreamTargetSchema.parse({ kind: 'display' });
    expect(encodeComputerStreamTargetKey(display)).toBe('display:primary');
    expect(parseComputerStreamTargetKey('display:primary')).toEqual({ kind: 'display' });

    const displayWithId = ComputerStreamTargetSchema.parse({
      kind: 'display',
      displayId: 'display/2:main',
    });
    const displayKey = encodeComputerStreamTargetKey(displayWithId);
    expect(parseComputerStreamTargetKey(displayKey)).toEqual(displayWithId);

    const activeWindow = ComputerStreamTargetSchema.parse({
      kind: 'window',
      app: 'com.spotify.client',
    });
    expect(encodeComputerStreamTargetKey(activeWindow)).toBe(
      'window:com.spotify.client:active',
    );
    expect(parseComputerStreamTargetKey('window:com.spotify.client:active')).toEqual(
      activeWindow,
    );

    const windowById = ComputerStreamTargetSchema.parse({
      kind: 'window',
      app: 'com.spotify.client',
      windowId: 'win:42',
    });
    expect(parseComputerStreamTargetKey(encodeComputerStreamTargetKey(windowById))).toEqual(
      windowById,
    );

    const windowByIndex = ComputerStreamTargetSchema.parse({
      kind: 'window',
      app: 'Spotify',
      windowIndex: 3,
    });
    expect(parseComputerStreamTargetKey(encodeComputerStreamTargetKey(windowByIndex))).toEqual(
      windowByIndex,
    );

    expect(parseComputerStreamTargetKey('window:com.spotify.client:index=abc')).toBeNull();
    expect(parseComputerStreamTargetKey('display:')).toBeNull();
    expect(parseComputerStreamTargetKey('bogus:key')).toBeNull();
    expect(parseComputerStreamTargetKey('window:')).toBeNull();
  });

  it('validates capabilities, doctor report, snapshots, and action verification metadata', () => {
    const capabilities = ComputerCapabilitiesSchema.parse({
      platform: 'darwin',
      provider: 'orca-helper',
      providerVersion: '1.2.3',
      supports: {
        apps: { list: true, bundleIds: true, pids: true, launch: true },
        windows: { list: true, targetById: true, targetByIndex: true, focus: true, moveResize: false },
        observation: {
          screenshot: true,
          annotatedScreenshot: false,
          elementFrames: true,
          ocr: false,
          treeDiff: true,
          disabledState: true,
        },
        actions: {
          click: true,
          typeText: true,
          typeTextElement: true,
          pressKey: true,
          hotkey: true,
          pasteText: true,
          scroll: true,
          drag: true,
          setValue: true,
          performAction: true,
        },
        surfaces: { menus: true, dialogs: true, dock: true, menubar: true },
        input: { background: true },
      },
      directStream: {
        urls: ['ws://127.0.0.1:50000/computer', 'ws://192.168.1.10:50000/computer'],
        token: 'direct-secret',
        webrtc: true,
      },
    });
    expect(capabilities.protocolVersion).toBe(1);
    expect(capabilities.directStream?.webrtc).toBe(true);

    const minimalCapabilities = ComputerCapabilitiesSchema.parse({
      platform: 'linux',
      provider: 'x11-helper',
      providerVersion: '0.1.0',
      supports: {},
    });
    expect(minimalCapabilities.supports.actions.click).toBe(false);

    const doctor = ComputerDoctorReportSchema.parse({
      ok: false,
      platform: 'darwin',
      accessibility: { id: 'accessibility', status: 'not-granted' },
      screenRecording: { status: 'granted' },
      backgroundTransport: {
        available: false,
        mode: 'none',
        supportedActions: [],
        reason: 'Accessibility permission required',
      },
      helper: {
        available: false,
        compiled: true,
        signed: false,
        path: '/Applications/HappyComputerHelper.app',
        reason: 'helper binary is not signed',
      },
      missing: ['accessibility permission', 'helper code signature'],
      recommendations: ['Grant Accessibility permission in System Settings', 'Re-sign the helper'],
      checkedAt: 1700000000000,
    });
    expect(doctor.missing).toHaveLength(2);
    expect(doctor.recommendations).toHaveLength(2);

    const snapshot = ComputerSnapshotSchema.parse({
      id: 'snap-1',
      app: { name: 'Spotify', bundleId: 'com.spotify.client', pid: 1234 },
      window: { id: '42', title: 'Spotify', width: 1280, height: 800, isMinimized: false },
      treeText: '0 Window "Spotify"\n\t1 Button "Play"',
      treeDiff: { baseSnapshotId: 'snap-0', changed: 1, added: 0, removed: 0 },
      elementCount: 2,
      focusedElement: { index: 1, role: 'Button', label: 'Play' },
      truncation: { truncated: false },
      screenshot: {
        format: 'jpeg',
        width: 1280,
        height: 800,
        scale: 1,
        dataBase64: 'ZmFrZQ==',
        capturedAt: 1700000000000,
      },
    });
    expect(snapshot.coordinateSpace).toBe('window');
    expect(snapshot.screenshot?.format).toBe('jpeg');

    const verified = ComputerActionVerificationSchema.parse({
      state: 'verified',
      property: 'value',
    });
    expect(verified.state).toBe('verified');

    for (const reason of COMPUTER_ACTION_VERIFICATION_REASONS) {
      expect(
        ComputerActionVerificationSchema.parse({ state: 'unverified', reason }).state,
      ).toBe('unverified');
    }
    expect(
      ComputerActionVerificationSchema.safeParse({ state: 'unverified', reason: 'nope' }).success,
    ).toBe(false);

    const metadata = ComputerActionMetadataSchema.parse({
      path: 'accessibility',
      actionName: 'Press',
      delivery: 'background',
      scrollPosition: { axis: 'vertical', before: 0.1, after: 0.4 },
      verification: { state: 'verified', property: 'scrollPosition' },
    });
    expect(metadata.delivery).toBe('background');
    expect(metadata.scrollPosition?.after).toBeCloseTo(0.4);
  });

  it('validates all 17 action requests through the unified control envelope', () => {
    const requests = [
      { action: 'capabilities' },
      { action: 'doctor' },
      { action: 'list-apps' },
      { action: 'list-windows', params: { app: 'Spotify' } },
      { action: 'launch-app', params: { app: 'Spotify' } },
      { action: 'get-app-state', params: { app: 'Spotify' } },
      { action: 'click', params: { app: 'Spotify', elementIndex: 42 } },
      {
        action: 'perform-secondary-action',
        params: { app: 'Spotify', elementIndex: 42, action: 'AXShowMenu' },
      },
      { action: 'set-value', params: { app: 'Spotify', elementIndex: 7, value: 'hello' } },
      { action: 'type-text', params: { app: 'Spotify', text: 'hello' } },
      { action: 'press-key', params: { app: 'Spotify', key: 'Return' } },
      { action: 'hotkey', params: { app: 'Spotify', keys: ['CmdOrCtrl', 'A'] } },
      { action: 'paste-text', params: { app: 'Spotify', text: 'pasted' } },
      { action: 'scroll', params: { app: 'Spotify', elementIndex: 3, direction: 'down' } },
      {
        action: 'drag',
        params: {
          app: 'Spotify',
          fromElementIndex: 1,
          toElementIndex: 2,
        },
      },
      { action: 'wait', params: { app: 'Spotify', text: 'Saved' } },
      { action: 'screenshot', params: { app: 'Spotify' } },
    ];
    for (const request of requests) {
      const parsed = ComputerControlRequestSchema.parse(request);
      expect(parsed.action).toBe(request.action);
      expect(COMPUTER_CONTROL_ACTIONS).toContain(parsed.action);
    }

    expect(ComputerListAppsRequestSchema.parse({})).toEqual({ includeSystem: false });
    expect(ComputerListWindowsRequestSchema.parse({ app: 'Spotify' })).toEqual({
      app: 'Spotify',
      includeMinimized: true,
    });
    expect(ComputerLaunchAppRequestSchema.parse({ app: 'Spotify' })).toEqual({
      app: 'Spotify',
      activate: false,
    });

    const state = ComputerGetAppStateRequestSchema.parse({ app: 'Spotify' });
    expect(state.fullTree).toBe(false);
    expect(state.screenshot).toBeUndefined();

    const click = ComputerClickRequestSchema.parse({ app: 'Spotify', x: 100, y: 200 });
    expect(click).toMatchObject({
      app: 'Spotify',
      x: 100,
      y: 200,
      mouseButton: 'left',
      clickCount: 1,
      restoreWindow: false,
    });
    expect(
      ComputerClickRequestSchema.safeParse({ app: 'Spotify', x: 100 }).success,
    ).toBe(false);
    expect(ComputerClickRequestSchema.safeParse({ app: 'Spotify' }).success).toBe(false);

    expect(
      ComputerPerformSecondaryActionRequestSchema.parse({
        app: 'Spotify',
        elementIndex: 1,
        action: 'AXPress',
      }).action,
    ).toBe('AXPress');
    expect(
      ComputerSetValueRequestSchema.parse({
        app: 'Spotify',
        elementIndex: 2,
        value: '',
      }).value,
    ).toBe('');
    expect(
      ComputerTypeTextRequestSchema.parse({
        app: 'Spotify',
        elementIndex: 2,
        text: 'typed',
      }),
    ).toMatchObject({ elementIndex: 2, text: 'typed', restoreWindow: false });
    expect(ComputerPressKeyRequestSchema.parse({ app: 'Spotify', key: 'Escape' })).toEqual({
      app: 'Spotify',
      key: 'Escape',
      restoreWindow: false,
      allowSystemShortcut: false,
    });
    expect(ComputerHotkeyRequestSchema.parse({ app: 'Spotify', keys: ['CmdOrCtrl', 'P'] })).toEqual(
      {
        app: 'Spotify',
        keys: ['CmdOrCtrl', 'P'],
        restoreWindow: false,
        allowSystemShortcut: false,
      },
    );
    expect(
      ComputerHotkeyRequestSchema.safeParse({ app: 'Spotify', keys: [] }).success,
    ).toBe(false);

    expect(
      ComputerScrollRequestSchema.parse({
        app: 'Spotify',
        x: 400,
        y: 400,
        direction: 'down',
        pages: 0.5,
      }).pages,
    ).toBe(0.5);
    expect(
      ComputerScrollRequestSchema.safeParse({ app: 'Spotify', direction: 'down' }).success,
    ).toBe(false);

    expect(
      ComputerDragRequestSchema.parse({
        app: 'Spotify',
        fromX: 1,
        fromY: 2,
        toX: 3,
        toY: 4,
      }),
    ).toMatchObject({ fromX: 1, toY: 4, restoreWindow: false });
    expect(
      ComputerDragRequestSchema.safeParse({
        app: 'Spotify',
        fromX: 1,
        fromY: 2,
        toX: 3,
      }).success,
    ).toBe(false);

    const wait = ComputerWaitRequestSchema.parse({ app: 'Spotify', enabled: 'Continue' });
    expect(wait.timeoutMs).toBe(10_000);
    expect(ComputerWaitRequestSchema.safeParse({ app: 'Spotify' }).success).toBe(false);
    expect(
      ComputerWaitRequestSchema.safeParse({
        app: 'Spotify',
        text: 'x',
        timeoutMs: 120_001,
      }).success,
    ).toBe(false);

    const screenshot = ComputerScreenshotRequestSchema.parse({ app: 'Spotify' });
    expect(screenshot).toMatchObject({ format: 'png', includeData: true });
    expect(COMPUTER_SCREENSHOT_MIME_TYPES.png).toBe('image/png');
  });

  it('validates control success/error responses and peer-control envelopes', () => {
    const okRes = ComputerControlResponseSchema.parse({
      ok: true,
      result: {
        action: 'capabilities',
        data: {
          platform: 'darwin',
          provider: 'helper',
          providerVersion: '1.0.0',
          supports: {},
        },
      },
    });
    expect(okRes.ok).toBe(true);

    const errorRes = ComputerControlResponseSchema.parse({
      ok: false,
      code: 'background_unavailable',
      error: 'Press-key needs the window in front',
      details: { app: 'Spotify' },
    });
    expect(errorRes.ok).toBe(false);

    const request = ComputerPeerControlRequestSchema.parse({
      targetMachineId: 'mac-mini',
      request: { action: 'list-apps' },
    });
    expect(request.request.action).toBe('list-apps');

    const response = ComputerPeerControlResponseSchema.parse({
      response: {
        ok: true,
        result: { action: 'list-apps', data: { apps: [] } },
      },
    });
    expect(response.response.ok).toBe(true);
    expect(
      ComputerPeerControlRequestSchema.safeParse({
        targetMachineId: '   ',
        request: { action: 'doctor' },
      }).success,
    ).toBe(false);
  });

  it('validates Phase 2 stream packets, relay frames, demand, and input events', () => {
    expect(COMPUTER_SUBSCRIBE_EVENT).toBe('computer-subscribe');
    expect(COMPUTER_UNSUBSCRIBE_EVENT).toBe('computer-unsubscribe');
    expect(COMPUTER_FRAME_EVENT).toBe('computer-frame');
    expect(COMPUTER_INPUT_EVENT).toBe('computer-input');
    expect(COMPUTER_STREAM_DEMAND_EVENT).toBe('computer-stream-demand');
    expect(COMPUTER_RTC_SIGNAL_EVENT).toBe('computer-rtc-signal');
    expect(COMPUTER_DIRECT_WS_PATH).toBe('/computer');
    expect(COMPUTER_RTC_DATACHANNEL_LABEL).toBe('computer');
    expect(COMPUTER_RTC_CHUNK_SIZE).toBe(48 * 1024);
    expect(COMPUTER_CAPTURE_ENGINES).toContain('screenCaptureKit');

    const config = ComputerH264ConfigPacketSchema.parse({
      t: 'config',
      codec: 'h264',
      seq: 0,
      timestampMs: 1700000000000,
      ...H264_META,
      dataBase64: 'AAAA',
    });
    expect(config.t).toBe('config');
    const keyFrame = ComputerH264KeyFramePacketSchema.parse({
      t: 'keyFrame',
      codec: 'h264',
      seq: 1,
      timestampMs: 1700000000016,
      ...H264_META,
      dataBase64: 'AAAA',
    });
    expect(keyFrame.t).toBe('keyFrame');
    const delta = ComputerH264DeltaPacketSchema.parse({
      t: 'delta',
      codec: 'h264',
      seq: 2,
      timestampMs: 1700000000033,
      ...H264_META,
      dataBase64: 'AAAA',
    });
    expect(delta.t).toBe('delta');
    const jpeg = ComputerJpegPacketSchema.parse({
      t: 'jpeg',
      codec: 'jpeg',
      seq: 3,
      timestampMs: 1700000000050,
      ...H264_META,
      quality: 'smooth',
      dataBase64: '/9j/4AAQ',
    });
    expect(jpeg.codec).toBe('jpeg');
    const status = ComputerStatusPacketSchema.parse({
      t: 'status',
      state: 'live',
      quality: 'hd',
      targetKey: H264_META.targetKey,
      captureEngine: 'screenCaptureKit',
      deliveryMode: 'background',
    });
    expect(status.state).toBe('live');

    for (const packet of [config, keyFrame, delta, jpeg, status]) {
      expect(ComputerStreamPacketSchema.parse(packet)).toEqual(packet);
    }
    expect(
      ComputerStreamPacketSchema.safeParse({ t: 'config', codec: 'h264' }).success,
    ).toBe(false);

    const encrypted = ComputerEncryptedFrameSchema.parse({
      targetKey: H264_META.targetKey,
      seq: 1,
      codec: 'h264',
      keyFrame: true,
      payload: 'ciphertext',
    });
    expect(encrypted.targetKey).toBe(H264_META.targetKey);
    const relayed = ComputerRelayedFrameSchema.parse({
      machineId: 'mac-1',
      targetKey: H264_META.targetKey,
      seq: 1,
      codec: 'jpeg',
      payload: 'ciphertext',
    });
    expect(relayed.machineId).toBe('mac-1');

    const demand = ComputerStreamDemandSchema.parse({
      target: { kind: 'window', app: 'Spotify' },
      quality: 'hd',
      viewerCount: 2,
      requestKeyFrame: true,
    });
    expect(demand.viewerCount).toBe(2);

    expect(
      ComputerStreamInputEventSchema.parse({
        kind: 'mouse',
        event: 'click',
        x: 0.5,
        y: 0.25,
        restoreWindow: true,
      }),
    ).toMatchObject({ kind: 'mouse', event: 'click', restoreWindow: true });
    expect(
      ComputerStreamInputEventSchema.parse({
        kind: 'mouse',
        event: 'drag',
        fromX: 0.1,
        fromY: 0.1,
        toX: 0.9,
        toY: 0.9,
      }),
    ).toMatchObject({ event: 'drag', toX: 0.9 });
    expect(
      ComputerStreamInputEventSchema.parse({
        kind: 'mouse',
        event: 'scroll',
        x: 0.5,
        y: 0.5,
        deltaY: -120,
      }),
    ).toMatchObject({ event: 'scroll', deltaX: 0, deltaY: -120 });
    expect(
      ComputerStreamInputEventSchema.safeParse({
        kind: 'mouse',
        event: 'click',
        x: 1.2,
        y: 0.5,
      }).success,
    ).toBe(false);

    const keyEvent = ComputerStreamInputEventSchema.parse({
      kind: 'key',
      key: 'Return',
    });
    expect(keyEvent).toEqual({ kind: 'key', key: 'Return', action: 'press' });
    expect(
      ComputerStreamInputEventSchema.parse({
        kind: 'hotkey',
        keys: ['CmdOrCtrl', 'Shift', 'P'],
        restoreWindow: false,
      }),
    ).toMatchObject({ kind: 'hotkey', keys: ['CmdOrCtrl', 'Shift', 'P'] });
    expect(
      ComputerStreamInputEventSchema.parse({ kind: 'text', text: 'hello', restoreWindow: true }),
    ).toMatchObject({ kind: 'text', text: 'hello', restoreWindow: true });
    expect(
      ComputerStreamInputEventSchema.parse({ kind: 'paste', text: 'pasted' }).kind,
    ).toBe('paste');

    const encryptedInput = ComputerEncryptedInputSchema.parse({
      machineId: 'mac-1',
      targetKey: H264_META.targetKey,
      payload: 'ciphertext',
    });
    expect(encryptedInput.machineId).toBe('mac-1');
  });

  it('validates direct-stream WebSocket messages, chunk framing, and WebRTC signaling', () => {
    const endpoint = ComputerDirectStreamEndpointSchema.parse({
      urls: ['ws://127.0.0.1:50000/computer'],
      token: 'secret-token',
      webrtc: true,
    });
    expect(endpoint.webrtc).toBe(true);
    expect(endpoint.version).toBe(1);

    expect(
      ComputerDirectStreamClientMessageSchema.parse({
        type: 'subscribe',
        targetKey: H264_META.targetKey,
        quality: 'hd',
      }).type,
    ).toBe('subscribe');
    expect(
      ComputerDirectStreamClientMessageSchema.parse({
        type: 'input',
        targetKey: H264_META.targetKey,
        payload: 'ciphertext',
      }).type,
    ).toBe('input');
    expect(
      ComputerDirectStreamServerMessageSchema.parse({
        type: 'frame',
        frame: {
          machineId: 'mac-1',
          targetKey: H264_META.targetKey,
          seq: 1,
          codec: 'h264',
          payload: 'ciphertext',
        },
      }).type,
    ).toBe('frame');

    expect(
      ComputerDirectStreamChunkMessageSchema.parse({
        type: 'chunk',
        id: 7,
        index: 0,
        total: 3,
        data: 'payload-slice',
      }).total,
    ).toBe(3);
    expect(
      ComputerDirectStreamChunkMessageSchema.safeParse({
        type: 'chunk',
        id: 7,
        index: 0,
        total: 0,
        data: 'bad',
      }).success,
    ).toBe(false);

    const offer = ComputerRtcClientSignalSchema.parse({
      machineId: 'mac-1',
      peerId: 'rtc-peer-1',
      targetKey: H264_META.targetKey,
      signal: { type: 'offer', sdp: 'v=0\r\n...', token: 'secret-token' },
    });
    expect(offer.signal.type).toBe('offer');
    const answer = ComputerRtcDaemonSignalSchema.parse({
      peerId: 'rtc-peer-1',
      signal: { type: 'answer', sdp: 'v=0\r\n...' },
    });
    expect(answer.signal.type).toBe('answer');
    expect(
      ComputerRtcSignalPayloadSchema.parse({
        type: 'ice',
        candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
      }).type,
    ).toBe('ice');
  });
});
