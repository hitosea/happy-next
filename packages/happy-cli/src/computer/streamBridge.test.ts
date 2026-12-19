import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  encodeComputerStreamTargetKey,
  type ComputerActionMetadata,
  type ComputerActionResult,
  type ComputerAppInfo,
  type ComputerWindowInfo,
  type ComputerSnapshot,
  type ComputerSnapshotResult,
  type ComputerStreamDemand,
  type ComputerStreamInputEvent,
  type ComputerStreamPacket,
  type ComputerStreamQualityPreset,
  type ComputerStreamTarget,
} from 'happy-wire';
import type {
  ComputerCaptureStreamEvent,
  ComputerCaptureStreamHandle,
  ComputerCaptureStreamListener,
} from './captureStream';
import {
  ComputerStreamBridge,
  convertStreamInputEvent,
  resolveNormalizedPointer,
  type ComputerOutboundStreamPacket,
  type ComputerStreamInputCall,
  type ComputerStreamSourceManager,
} from './streamBridge';
import type { ComputerResolvedStreamContext } from './provider';

const APP: ComputerAppInfo = { name: 'Safari', bundleId: 'com.apple.Safari', pid: 100 };
const WINDOW: ComputerWindowInfo = {
  id: 'win-1',
  index: 0,
  title: 'Example Domain',
  width: 1000,
  height: 500,
};

function makeContext(
  target: ComputerStreamTarget = { kind: 'window', app: 'Safari' },
  targetKey = encodeComputerStreamTargetKey(target),
): ComputerResolvedStreamContext {
  return {
    targetKey,
    target,
    quality: 'smooth',
    app: APP,
    window: target.kind === 'window' ? WINDOW : undefined,
    width: 1000,
    height: 500,
    scale: 1,
  };
}

class FakeCaptureHandle implements ComputerCaptureStreamHandle {
  readonly targetKey: string;
  readonly target: ComputerStreamTarget;
  codec: 'h264' | 'jpeg';
  captureEngine: 'screenCaptureKit' | 'x11' | 'unknown';
  private quality: ComputerStreamQualityPreset;
  private readonly listeners = new Set<ComputerCaptureStreamListener>();
  start = vi.fn(async () => {});
  stop = vi.fn(async () => {});
  setQuality = vi.fn(async (quality: ComputerStreamQualityPreset) => {
    this.quality = quality;
  });
  private running = false;

  constructor(options: {
    targetKey: string;
    target: ComputerStreamTarget;
    quality: ComputerStreamQualityPreset;
    codec?: 'h264' | 'jpeg';
    captureEngine?: 'screenCaptureKit' | 'x11' | 'unknown';
  }) {
    this.targetKey = options.targetKey;
    this.target = options.target;
    this.quality = options.quality;
    this.codec = options.codec ?? 'h264';
    this.captureEngine = options.captureEngine ?? 'screenCaptureKit';
  }

  getQuality(): ComputerStreamQualityPreset {
    return this.quality;
  }

  isRunning(): boolean {
    return this.running;
  }

  onEvent(listener: ComputerCaptureStreamListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: ComputerCaptureStreamEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

}

function createFakeManager(options: { codec?: 'h264' | 'jpeg' } = {}) {
  const handles: FakeCaptureHandle[] = [];
  const inputCalls: ComputerStreamInputCall[] = [];
  const contexts = new Map<string, ComputerResolvedStreamContext>();
  const manager: ComputerStreamSourceManager & {
    handles: FakeCaptureHandle[];
    inputCalls: ComputerStreamInputCall[];
    contexts: Map<string, ComputerResolvedStreamContext>;
  } = {
    handles,
    inputCalls,
    contexts,
    createCaptureStream: vi.fn(async ({ target, targetKey, quality }) => {
      const handle = new FakeCaptureHandle({
        targetKey,
        target,
        quality,
        codec: options.codec ?? 'h264',
        captureEngine: options.codec === 'jpeg' ? 'x11' : 'screenCaptureKit',
      });
      handles.push(handle);
      return handle;
    }),
    getStreamContext: vi.fn((targetKey: string) => contexts.get(targetKey)),
    resolveStreamContext: vi.fn(async (target, targetKey, quality = 'smooth') => {
      const context = makeContext(target, targetKey);
      context.quality = quality;
      contexts.set(targetKey, context);
      return context;
    }),
    executeStreamInput: vi.fn(async (call: ComputerStreamInputCall) => {
      inputCalls.push(call);
    }),
    updateStreamContextMeta: vi.fn(),
  };
  return manager;
}

function createBridge(manager = createFakeManager(), sendPacket = vi.fn(), backpressured?: (key?: string) => boolean) {
  const bridge = new ComputerStreamBridge({
    manager,
    sendPacket,
    ...(backpressured ? { isBackpressured: backpressured } : {}),
  });
  return { bridge, manager, sendPacket };
}

function makeDemand(overrides: Partial<ComputerStreamDemand> = {}): ComputerStreamDemand {
  const target = overrides.target ?? { kind: 'window' as const, app: 'Safari' };
  return {
    target,
    quality: overrides.quality ?? 'smooth',
    viewerCount: overrides.viewerCount ?? 1,
    ...(overrides.targetKey ? { targetKey: overrides.targetKey } : {}),
    ...(overrides.requestKeyFrame !== undefined ? { requestKeyFrame: overrides.requestKeyFrame } : {}),
  };
}

function packetsOf(sendPacket: ReturnType<typeof vi.fn>): ComputerOutboundStreamPacket[] {
  return sendPacket.mock.calls.map((call) => call[0] as ComputerOutboundStreamPacket);
}

function packetKind(packet: ComputerOutboundStreamPacket): string {
  return packet.packet.t;
}

describe('ComputerStreamBridge', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('activates capture on demand, emits status/config/keyFrame/delta packets with metadata', async () => {
    const manager = createFakeManager();
    const context = makeContext();
    manager.contexts.set(context.targetKey, context);
    const { bridge, sendPacket } = createBridge(manager);
    const demand = makeDemand({ targetKey: context.targetKey, requestKeyFrame: true });
    bridge.handleDemand(demand);
    await vi.waitFor(() => expect(manager.handles).toHaveLength(1));
    const handle = manager.handles[0];
    expect(handle.start).toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(packetsOf(sendPacket).some((p) => p.packet.t === 'status')).toBe(true),
    );

    handle.emit({
      type: 'meta',
      width: 1280,
      height: 720,
      scale: 2,
      captureEngine: 'screenCaptureKit',
      timestampMs: 100,
    });
    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x67]),
      config: true,
      keyFrame: false,
      timestampMs: 101,
      width: 1280,
      height: 720,
      scale: 2,
    });
    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x65]),
      config: false,
      keyFrame: true,
      timestampMs: 102,
      width: 1280,
      height: 720,
      scale: 2,
    });
    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x41]),
      config: false,
      keyFrame: false,
      timestampMs: 103,
      width: 1280,
      height: 720,
      scale: 2,
    });

    const packets = packetsOf(sendPacket);
    const kinds = packets.map(packetKind);
    expect(kinds).toContain('status');
    expect(kinds).toEqual(expect.arrayContaining(['config', 'keyFrame', 'delta']));
    for (const packet of packets) {
      expect(packet.targetKey).toBe(context.targetKey);
      expect(packet.seq).toBeGreaterThanOrEqual(0);
    }
    const config = packets.find((p) => p.packet.t === 'config')!;
    expect(config.codec).toBe('h264');
    expect(config.config).toBe(true);
    expect(config.packet).toMatchObject({
      t: 'config',
      codec: 'h264',
      width: 1280,
      height: 720,
      scale: 2,
      quality: 'smooth',
      targetKey: context.targetKey,
      captureEngine: 'screenCaptureKit',
      deliveryMode: 'background',
    });
    const key = packets.find((p) => p.packet.t === 'keyFrame')!;
    expect(key.keyFrame).toBe(true);
    expect(key.packet.t).toBe('keyFrame');
    const delta = packets.find((p) => p.packet.t === 'delta')!;
    expect(delta.config).toBe(false);
    expect(delta.keyFrame).toBe(false);
    expect(Buffer.from((delta.packet as { dataBase64: string }).dataBase64, 'base64')).toEqual(
      Buffer.from([0, 0, 0, 1, 0x41]),
    );
    expect(bridge.getChannelStats(context.targetKey)).toMatchObject({
      targetKey: context.targetKey,
      subscriberCount: 1,
      active: true,
      codec: 'h264',
      quality: 'smooth',
      width: 1280,
      height: 720,
      hasConfig: true,
      hasKeyFrame: true,
    });
    expect(bridge.listActiveTargetKeys()).toEqual([context.targetKey]);
    expect(manager.updateStreamContextMeta).toHaveBeenCalled();
  });

  it('stops capture when viewer demand drops to zero and cleans up on dispose', async () => {
    const manager = createFakeManager();
    const context = makeContext();
    manager.contexts.set(context.targetKey, context);
    const { bridge, sendPacket } = createBridge(manager);
    bridge.handleDemand(makeDemand({ targetKey: context.targetKey }));
    await vi.waitFor(() => expect(manager.handles).toHaveLength(1));
    const handle = manager.handles[0];
    await vi.waitFor(() => expect(sendPacket).toHaveBeenCalled());
    const before = sendPacket.mock.calls.length;

    bridge.handleDemand(makeDemand({ targetKey: context.targetKey, viewerCount: 0 }));
    await vi.waitFor(() => expect(handle.stop).toHaveBeenCalled());
    expect(bridge.getChannelStats(context.targetKey)?.active).toBe(false);
    expect(bridge.listActiveTargetKeys()).toEqual([]);
    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x41]),
      config: false,
      keyFrame: false,
      timestampMs: 5,
    });
    expect(sendPacket.mock.calls.length).toBe(before);

    // New demand can reactivate a new capture handle.
    bridge.handleDemand(makeDemand({ targetKey: context.targetKey, requestKeyFrame: true }));
    await vi.waitFor(() => expect(manager.handles).toHaveLength(2));
    bridge.dispose();
    expect(manager.handles[1].stop).toHaveBeenCalled();
    const countAfterDispose = sendPacket.mock.calls.length;
    bridge.handleDemand(makeDemand({ targetKey: context.targetKey }));
    expect(sendPacket.mock.calls.length).toBe(countAfterDispose);
  });

  it('hot-switches quality, replays cached frames for new keyframe requests, and emits JPEG packets', async () => {
    const manager = createFakeManager({ codec: 'jpeg' });
    const context = makeContext();
    manager.contexts.set(context.targetKey, context);
    const { bridge, sendPacket } = createBridge(manager);
    bridge.handleDemand(makeDemand({ targetKey: context.targetKey, quality: 'smooth' }));
    await vi.waitFor(() => expect(manager.handles).toHaveLength(1));
    const handle = manager.handles[0];
    await vi.waitFor(() => expect(packetsOf(sendPacket).some((p) => p.packet.t === 'status')).toBe(true));

    const jpegData = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    handle.emit({
      type: 'frame',
      codec: 'jpeg',
      data: jpegData,
      width: 640,
      height: 480,
      scale: 1,
      timestampMs: 10,
    });
    let packets = packetsOf(sendPacket);
    const jpeg = packets.find((p) => p.packet.t === 'jpeg');
    expect(jpeg).toBeDefined();
    expect(jpeg!.codec).toBe('jpeg');
    expect(jpeg!.keyFrame).toBe(true);
    expect(jpeg!.packet).toMatchObject({
      t: 'jpeg',
      codec: 'jpeg',
      quality: 'smooth',
      targetKey: context.targetKey,
      captureEngine: 'x11',
      width: 640,
      height: 480,
      dataBase64: jpegData.toString('base64'),
    });

    // New keyframe request replays latest state + cached JPEG frame.
    const beforeReplay = sendPacket.mock.calls.length;
    bridge.handleDemand(
      makeDemand({ targetKey: context.targetKey, quality: 'smooth', viewerCount: 2, requestKeyFrame: true }),
    );
    const replayPackets = packetsOf(sendPacket).slice(beforeReplay);
    expect(replayPackets.some((p) => p.packet.t === 'status')).toBe(true);
    expect(replayPackets.some((p) => p.packet.t === 'jpeg')).toBe(true);

    // Same viewer count with quality change -> handle.setQuality + reconnecting status,
    // and old cached frames are cleared until the capture source emits a fresh frame.
    bridge.handleDemand(makeDemand({ targetKey: context.targetKey, quality: 'hd', viewerCount: 2 }));
    expect(handle.setQuality).toHaveBeenCalledWith('hd');
    packets = packetsOf(sendPacket);
    const reconnecting = packets.filter((p) => p.packet.t === 'status').at(-1)!;
    expect(reconnecting.packet).toMatchObject({ state: 'reconnecting', quality: 'hd' });
    const beforeFresh = sendPacket.mock.calls.length;
    handle.emit({
      type: 'frame',
      codec: 'jpeg',
      data: jpegData,
      width: 1280,
      height: 960,
      scale: 1,
      timestampMs: 20,
    });
    const fresh = packetsOf(sendPacket).slice(beforeFresh);
    expect(fresh.some((p) => p.packet.t === 'jpeg' && p.packet.quality === 'hd')).toBe(true);
  });

  it('drops H.264 delta frames under transport backpressure and recovers after keyframe', async () => {
    const manager = createFakeManager();
    const context = makeContext();
    manager.contexts.set(context.targetKey, context);
    let backpressured = false;
    const { bridge, sendPacket } = createBridge(manager, undefined, () => backpressured);
    bridge.handleDemand(makeDemand({ targetKey: context.targetKey }));
    await vi.waitFor(() => expect(manager.handles).toHaveLength(1));
    const handle = manager.handles[0];
    await vi.waitFor(() => expect(sendPacket).toHaveBeenCalled());

    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x65]),
      config: false,
      keyFrame: true,
      timestampMs: 1,
      width: 100,
      height: 100,
      scale: 1,
    });
    const beforeDelta = sendPacket.mock.calls.length;
    backpressured = true;
    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x41]),
      config: false,
      keyFrame: false,
      timestampMs: 2,
      width: 100,
      height: 100,
      scale: 1,
    });
    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x41]),
      config: false,
      keyFrame: false,
      timestampMs: 3,
      width: 100,
      height: 100,
      scale: 1,
    });
    expect(sendPacket.mock.calls.length).toBe(beforeDelta);
    expect(bridge.getChannelStats(context.targetKey)?.droppedFrames).toBeGreaterThanOrEqual(2);

    backpressured = false;
    handle.emit({
      type: 'frame',
      codec: 'h264',
      data: Buffer.from([0, 0, 0, 1, 0x65]),
      config: false,
      keyFrame: true,
      timestampMs: 4,
      width: 100,
      height: 100,
      scale: 1,
    });
    const after = packetsOf(sendPacket).slice(beforeDelta);
    expect(after.some((p) => p.packet.t === 'keyFrame')).toBe(true);
  });

  it('converts normalized pointer, wheel, drag, keyboard, text, and paste input events', () => {
    const context = makeContext();
    expect(resolveNormalizedPointer(0.25, 0.5, context)).toEqual({
      x: 250,
      y: 250,
      width: 1000,
      height: 500,
    });

    const click = convertStreamInputEvent(
      context.targetKey,
      { kind: 'mouse', event: 'click', x: 0.25, y: 0.5, modifiers: ['Shift'], restoreWindow: true },
      context,
    );
    expect(click.method).toBe('click');
    expect(click.params).toMatchObject({
      app: 'Safari',
      windowId: 'win-1',
      windowIndex: 0,
      x: 250,
      y: 250,
      mouseButton: 'left',
      clickCount: 1,
      modifiers: ['Shift'],
      restoreWindow: true,
    });

    const doubleClick = convertStreamInputEvent(
      context.targetKey,
      { kind: 'mouse', event: 'double-click', x: 0, y: 1 },
      context,
    );
    expect(doubleClick.params).toMatchObject({ clickCount: 2, mouseButton: 'left', x: 0, y: 500, restoreWindow: false });

    expect(
      convertStreamInputEvent(context.targetKey, { kind: 'mouse', event: 'right-click', x: 1, y: 0 }, context).params,
    ).toMatchObject({ mouseButton: 'right', restoreWindow: false });
    expect(
      convertStreamInputEvent(context.targetKey, { kind: 'mouse', event: 'middle-click', x: 0.5, y: 0.5 }, context).params,
    ).toMatchObject({ mouseButton: 'middle' });

    const move = convertStreamInputEvent(
      context.targetKey,
      { kind: 'mouse', event: 'move', x: 0.1, y: 0.2 },
      context,
    );
    expect(move.method).toBe('mouseMove');
    expect(move.params).toMatchObject({ x: 100, y: 100 });

    const drag = convertStreamInputEvent(
      context.targetKey,
      {
        kind: 'mouse',
        event: 'drag',
        fromX: 0.1,
        fromY: 0.2,
        toX: 0.9,
        toY: 0.8,
        durationMs: 350,
      },
      context,
    );
    expect(drag.method).toBe('drag');
    expect(drag.params).toMatchObject({
      fromX: 100,
      fromY: 100,
      toX: 900,
      toY: 400,
      durationMs: 350,
    });

    const scrollDown = convertStreamInputEvent(
      context.targetKey,
      { kind: 'mouse', event: 'scroll', x: 0.5, y: 0.5, deltaX: 0, deltaY: 800 },
      context,
    );
    expect(scrollDown.params).toMatchObject({ direction: 'down', pages: 2, x: 500, y: 250 });
    const scrollLeft = convertStreamInputEvent(
      context.targetKey,
      { kind: 'mouse', event: 'scroll', x: 0.5, y: 0.5, deltaX: -400, deltaY: 0 },
      context,
    );
    expect(scrollLeft.params).toMatchObject({ direction: 'left', pages: 1 });

    const pressWithModifier = convertStreamInputEvent(
      context.targetKey,
      { kind: 'key', key: 'P', action: 'press', modifiers: ['CmdOrCtrl', 'Shift'] },
      context,
    );
    expect(pressWithModifier.method).toBe('hotkey');
    expect(pressWithModifier.params.keys).toEqual(['CmdOrCtrl', 'Shift', 'P']);

    const press = convertStreamInputEvent(context.targetKey, { kind: 'key', key: 'Escape', action: 'press' } as unknown as ComputerStreamInputEvent, context);
    expect(press.method).toBe('pressKey');
    expect(press.params).toMatchObject({ key: 'Escape', restoreWindow: false });

    const down = convertStreamInputEvent(
      context.targetKey,
      { kind: 'key', key: 'Shift', action: 'down', restoreWindow: true },
      context,
    );
    expect(down.method).toBe('keyDown');
    expect(down.params).toMatchObject({ key: 'Shift', restoreWindow: true });

    const hotkey = convertStreamInputEvent(
      context.targetKey,
      { kind: 'hotkey', keys: ['CmdOrCtrl', 'Shift', 'T'] },
      context,
    );
    expect(hotkey.method).toBe('hotkey');
    expect(hotkey.params).toMatchObject({ keys: ['CmdOrCtrl', 'Shift', 'T'] });

    const text = convertStreamInputEvent(context.targetKey, { kind: 'text', text: 'hello' }, context);
    expect(text.method).toBe('typeText');
    expect(text.params).toMatchObject({ text: 'hello' });

    const paste = convertStreamInputEvent(
      context.targetKey,
      { kind: 'paste', text: 'clipboard', restoreWindow: true },
      context,
    );
    expect(paste.method).toBe('pasteText');
    expect(paste.params).toMatchObject({ text: 'clipboard', restoreWindow: true });
  });

  it('tracks held modifiers per target and blocks key-down system shortcuts for window and display targets', async () => {
    const manager = createFakeManager();
    const targetKey = encodeComputerStreamTargetKey({ kind: 'window', app: 'Safari' });
    manager.contexts.set(targetKey, makeContext({ kind: 'window', app: 'Safari' }, targetKey));
    const displayTarget: ComputerStreamTarget = { kind: 'display' };
    const displayKey = encodeComputerStreamTargetKey(displayTarget);
    const displayContext: ComputerResolvedStreamContext = {
      targetKey: displayKey,
      target: displayTarget,
      quality: 'smooth',
      width: 1000,
      height: 500,
      scale: 1,
    };
    manager.contexts.set(displayKey, displayContext);
    const bridge = new ComputerStreamBridge({
      manager,
      sendPacket: vi.fn(),
      platform: 'linux',
    });

    await bridge.handleInput(targetKey, {
      kind: 'key',
      key: 'Ctrl',
      action: 'down',
    } as ComputerStreamInputEvent);
    await expect(
      bridge.handleInput(targetKey, {
        kind: 'key',
        key: 'Q',
        action: 'down',
      } as ComputerStreamInputEvent),
    ).rejects.toMatchObject({ code: 'system_shortcut_blocked' });
    expect(manager.inputCalls).toHaveLength(1);

    await bridge.handleInput(targetKey, {
      kind: 'key',
      key: 'Ctrl',
      action: 'up',
    } as ComputerStreamInputEvent);
    await bridge.handleInput(targetKey, {
      kind: 'key',
      key: 'Q',
      action: 'down',
    } as ComputerStreamInputEvent);
    expect(manager.inputCalls).toHaveLength(3);

    // Event modifiers are checked without needing a modifier keyDown first.
    await expect(
      bridge.handleInput(targetKey, {
        kind: 'key',
        key: 'F4',
        action: 'down',
        modifiers: ['Alt'],
      } as ComputerStreamInputEvent),
    ).rejects.toMatchObject({ code: 'system_shortcut_blocked' });

    // Display targets enforce the same shortcut guardrails.
    await bridge.handleInput(displayKey, {
      kind: 'key',
      key: 'Ctrl',
      action: 'down',
    } as ComputerStreamInputEvent);
    await expect(
      bridge.handleInput(displayKey, {
        kind: 'key',
        key: 'Q',
        action: 'down',
      } as ComputerStreamInputEvent),
    ).rejects.toMatchObject({ code: 'system_shortcut_blocked' });
    expect(manager.inputCalls).toHaveLength(4);

    await bridge.handleInput(displayKey, {
      kind: 'key',
      key: 'Ctrl',
      action: 'up',
    } as ComputerStreamInputEvent);
    await bridge.handleInput(displayKey, {
      kind: 'key',
      key: 'Q',
      action: 'down',
    } as ComputerStreamInputEvent);
    expect(manager.inputCalls).toHaveLength(6);

    bridge.dispose();
  });

  it('dispatches input events through manager and resolves contexts lazily for parsed target keys', async () => {
    const manager = createFakeManager();
    const target: ComputerStreamTarget = { kind: 'window', app: 'Safari', windowId: 'win-9' };
    const targetKey = encodeComputerStreamTargetKey(target);
    const context = makeContext(target, targetKey);
    manager.contexts.set(targetKey, context);
    const { bridge } = createBridge(manager);

    const event: ComputerStreamInputEvent = {
      kind: 'mouse',
      event: 'click',
      x: 0.5,
      y: 0.5,
      restoreWindow: false,
    };
    await bridge.handleInput(targetKey, event);
    expect(manager.inputCalls).toHaveLength(1);
    expect(manager.inputCalls[0]).toMatchObject({
      targetKey,
      method: 'click',
      params: expect.objectContaining({ x: 500, y: 250, restoreWindow: false }),
      rawEvent: event,
    });

    // Lazy resolution when context has not been cached yet.
    const lazyTarget: ComputerStreamTarget = { kind: 'window', app: 'Notes' };
    const lazyKey = encodeComputerStreamTargetKey(lazyTarget);
    await bridge.handleInput(lazyKey, { kind: 'text', text: 'hi' });
    expect(manager.resolveStreamContext).toHaveBeenCalledWith(
      lazyTarget,
      lazyKey,
      'smooth',
    );
    expect(manager.inputCalls[1]).toMatchObject({ targetKey: lazyKey, method: 'typeText' });

    // Malformed key with no context rejects with invalid_argument.
    await expect(
      bridge.handleInput('bogus:key', { kind: 'text', text: 'x' }),
    ).rejects.toMatchObject({ code: 'invalid_argument' });

    bridge.dispose();
    await bridge.handleInput(targetKey, event);
    expect(manager.inputCalls).toHaveLength(2);
  });
});
