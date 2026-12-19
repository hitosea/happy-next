/**
 * Demand-gated bridge between `ComputerManager` desktop capture sources and the
 * machine's E2EE streaming transports (cloud relay Socket.IO, LAN/loopback direct
 * WebSocket, and WebRTC DataChannel P2P).
 *
 * Also translates decrypted `computer-input` events (normalized pointer/keyboard)
 * into window-local provider actions, preferring background delivery unless the
 * client explicitly requests `restoreWindow`.
 */

import {
  DEFAULT_COMPUTER_QUALITY,
  encodeComputerStreamTargetKey,
  parseComputerStreamTargetKey,
  type ComputerAppInfo,
  type ComputerCaptureEngine,
  type ComputerStreamCodec,
  type ComputerStreamDemand,
  type ComputerStreamInputEvent,
  type ComputerStreamMouseInputEvent,
  type ComputerStreamPacket,
  type ComputerStreamQualityPreset,
  type ComputerStreamState,
  type ComputerStreamTarget,
  type ComputerWindowInfo,
} from 'happy-wire';
import type { ComputerCaptureStreamEvent, ComputerCaptureStreamHandle } from './captureStream';
import { ComputerError } from './errors';
import {
  assertComputerKeyComboAllowed,
  normalizeComputerModifiers,
  resolveComputerModifierKey,
} from './safety';
import type { ComputerResolvedStreamContext } from './provider';

const DEFAULT_MAX_QUEUED_FRAMES = 4;
const DEFAULT_BACKPRESSURE_RETRY_MS = 16;
const DEFAULT_FRAME_WIDTH = 1280;
const DEFAULT_FRAME_HEIGHT = 720;

export interface ComputerOutboundStreamPacket {
  targetKey: string;
  seq: number;
  codec: ComputerStreamCodec;
  keyFrame?: boolean;
  config?: boolean;
  packet: ComputerStreamPacket;
}

export interface ComputerStreamInputCall {
  targetKey: string;
  target: ComputerStreamTarget;
  method: string;
  params: Record<string, unknown>;
  rawEvent: ComputerStreamInputEvent;
  context: ComputerResolvedStreamContext;
}

export interface ComputerStreamSourceManager {
  createCaptureStream(params: {
    target: ComputerStreamTarget;
    targetKey: string;
    quality: ComputerStreamQualityPreset;
  }): Promise<ComputerCaptureStreamHandle>;
  getStreamContext(targetKey: string): ComputerResolvedStreamContext | undefined;
  resolveStreamContext?(
    target: ComputerStreamTarget,
    targetKey: string,
    quality?: ComputerStreamQualityPreset,
  ): Promise<ComputerResolvedStreamContext>;
  executeStreamInput(call: ComputerStreamInputCall): Promise<void>;
  updateStreamContextMeta?(
    targetKey: string,
    meta: { width: number; height: number; scale: number },
  ): void;
  resetStreamInputState?(targetKey: string): void;
}

export interface ComputerStreamBridgeOptions {
  manager: ComputerStreamSourceManager;
  /** Emits a plaintext packet to the transport layer, which E2EE-encrypts it. */
  sendPacket: (outbound: ComputerOutboundStreamPacket) => void | Promise<void>;
  isBackpressured?: (targetKey?: string) => boolean;
  maxQueuedFrames?: number;
  backpressureRetryMs?: number;
  now?: () => number;
  platform?: NodeJS.Platform;
  onError?: (context: string, error: unknown) => void;
}

export interface ComputerStreamChannelStats {
  targetKey: string;
  subscriberCount: number;
  active: boolean;
  codec: ComputerStreamCodec;
  state: ComputerStreamState;
  quality?: ComputerStreamQualityPreset;
  width: number;
  height: number;
  captureEngine: ComputerCaptureEngine;
  nextSeq: number;
  droppedFrames: number;
  queuedPackets: number;
  hasConfig: boolean;
  hasKeyFrame: boolean;
}

type CachedFrame = {
  data: Buffer;
  width: number;
  height: number;
  scale: number;
  config: boolean;
  keyFrame: boolean;
};

type QueuedPacket =
  | {
      kind: 'state';
      codec: ComputerStreamCodec;
      state: ComputerStreamState;
      quality?: ComputerStreamQualityPreset;
      width?: number;
      height?: number;
      scale?: number;
      captureEngine?: ComputerCaptureEngine;
      deliveryMode?: 'background' | 'foreground';
      error?: string;
      message?: string;
    }
  | {
      kind: 'frame';
      codec: ComputerStreamCodec;
      dataBase64: string;
      timestampMs: number;
      width: number;
      height: number;
      scale: number;
      keyFrame: boolean;
      config: boolean;
    };

interface StreamChannel {
  targetKey: string;
  target: ComputerStreamTarget;
  subscriberCount: number;
  codec: ComputerStreamCodec;
  quality: ComputerStreamQualityPreset;
  width: number;
  height: number;
  scale: number;
  captureEngine: ComputerCaptureEngine;
  deliveryMode: 'background' | 'foreground';
  streamState: ComputerStreamState;
  nextSeq: number;
  droppedFrames: number;
  awaitingKeyFrame: boolean;
  handle: ComputerCaptureStreamHandle | null;
  unsubscribeHandle: (() => void) | null;
  latestConfig: CachedFrame | null;
  latestKeyFrame: CachedFrame | null;
  latestJpegFrame: CachedFrame | null;
  queue: QueuedPacket[];
  sending: boolean;
  retryTimer: NodeJS.Timeout | null;
  activating: boolean;
  sawConfigDuringActivate: boolean;
  sawKeyFrameDuringActivate: boolean;
}

function sanitizeDimension(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.round(value);
  }
  return fallback;
}

function sanitizeScale(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundPixels(normalized: number, size: number): number {
  const dimension = Number.isFinite(size) && size > 0 ? size : 0;
  return Math.round(clamp(normalized, 0, 1) * dimension);
}

export interface ComputerPointerResolution {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Converts normalized pointer coordinates (0..1) to window/display-local pixels. */
export function resolveNormalizedPointer(
  x: number,
  y: number,
  context: Pick<ComputerResolvedStreamContext, 'width' | 'height' | 'window'>,
): ComputerPointerResolution {
  const width =
    typeof context.width === 'number' && context.width > 0
      ? context.width
      : context.window?.width && context.window.width > 0
        ? context.window.width
        : DEFAULT_FRAME_WIDTH;
  const height =
    typeof context.height === 'number' && context.height > 0
      ? context.height
      : context.window?.height && context.window.height > 0
        ? context.window.height
        : DEFAULT_FRAME_HEIGHT;
  return {
    x: roundPixels(x, width),
    y: roundPixels(y, height),
    width,
    height,
  };
}

function targetBaseParams(context: ComputerResolvedStreamContext): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const app =
    context.app?.name ??
    (context.target.kind === 'window' ? context.target.app : undefined);
  if (app) params.app = app;
  const windowId =
    context.window?.id ??
    (context.target.kind === 'window' ? context.target.windowId : undefined);
  if (windowId !== undefined && windowId !== null) params.windowId = String(windowId);
  const windowIndex =
    context.window?.index ??
    (context.target.kind === 'window' ? context.target.windowIndex : undefined);
  if (typeof windowIndex === 'number') params.windowIndex = windowIndex;
  return params;
}

function modifierList(modifiers?: string[]): string[] | undefined {
  return modifiers && modifiers.length > 0 ? [...modifiers] : undefined;
}

/**
 * Converts a decrypted normalized stream input event into a manager action call
 * using window/display-local pixel coordinates. Background delivery is preserved
 * unless the event explicitly sets `restoreWindow`.
 */
export function convertStreamInputEvent(
  targetKey: string,
  event: ComputerStreamInputEvent,
  context: ComputerResolvedStreamContext,
): ComputerStreamInputCall {
  const base = targetBaseParams(context);
  const makeCall = (method: string, params: Record<string, unknown>): ComputerStreamInputCall => ({
    targetKey,
    target: context.target,
    method,
    params: { ...base, ...params },
    rawEvent: event,
    context,
  });

  if (event.kind === 'mouse') {
    const mouseEvent = event as ComputerStreamMouseInputEvent;
    const restoreWindow = mouseEvent.restoreWindow === true;
    if (mouseEvent.event === 'drag') {
      const from = resolveNormalizedPointer(mouseEvent.fromX, mouseEvent.fromY, context);
      const to = resolveNormalizedPointer(mouseEvent.toX, mouseEvent.toY, context);
      const modifiers = modifierList(mouseEvent.modifiers);
      return makeCall('drag', {
        fromX: from.x,
        fromY: from.y,
        toX: to.x,
        toY: to.y,
        ...(mouseEvent.durationMs !== undefined ? { durationMs: mouseEvent.durationMs } : {}),
        ...(modifiers ? { modifiers } : {}),
        restoreWindow,
      });
    }
    const point = resolveNormalizedPointer(mouseEvent.x, mouseEvent.y, context);
    const modifiers = modifierList(mouseEvent.modifiers);
    switch (mouseEvent.event) {
      case 'move':
        return makeCall('mouseMove', {
          x: point.x,
          y: point.y,
          ...(modifiers ? { modifiers } : {}),
          restoreWindow,
        });
      case 'down':
        return makeCall('mouseDown', {
          x: point.x,
          y: point.y,
          ...(modifiers ? { modifiers } : {}),
          restoreWindow,
        });
      case 'up':
        return makeCall('mouseUp', {
          x: point.x,
          y: point.y,
          ...(modifiers ? { modifiers } : {}),
          restoreWindow,
        });
      case 'click':
      case 'double-click':
      case 'right-click':
      case 'middle-click': {
        const mouseButton =
          mouseEvent.event === 'right-click'
            ? 'right'
            : mouseEvent.event === 'middle-click'
              ? 'middle'
              : 'left';
        const clickCount = mouseEvent.event === 'double-click' ? 2 : 1;
        return makeCall('click', {
          x: point.x,
          y: point.y,
          mouseButton,
          clickCount,
          ...(modifiers ? { modifiers } : {}),
          restoreWindow,
        });
      }
      case 'scroll': {
        const deltaY = typeof mouseEvent.deltaY === 'number' ? mouseEvent.deltaY : 0;
        const deltaX = typeof mouseEvent.deltaX === 'number' ? mouseEvent.deltaX : 0;
        let direction: 'up' | 'down' | 'left' | 'right' = 'down';
        let magnitude = 0;
        if (deltaY !== 0 && Math.abs(deltaY) >= Math.abs(deltaX)) {
          direction = deltaY > 0 ? 'down' : 'up';
          magnitude = Math.abs(deltaY);
        } else if (deltaX !== 0) {
          direction = deltaX > 0 ? 'right' : 'left';
          magnitude = Math.abs(deltaX);
        }
        const pages =
          magnitude <= 0 ? 1 : Math.max(1, Math.min(100, Math.round(magnitude / 400) || 1));
        return makeCall('scroll', {
          x: point.x,
          y: point.y,
          direction,
          pages,
          ...(modifiers ? { modifiers } : {}),
          restoreWindow,
        });
      }
    }
  }

  if (event.kind === 'release-keys') {
    return makeCall('releaseKeys', {
      restoreWindow: event.restoreWindow === true,
    });
  }

  if (event.kind === 'key') {
    const restoreWindow = event.restoreWindow === true;
    const modifiers = modifierList(event.modifiers);
    const action = event.action ?? 'press';
    const allowSystemShortcut = event.allowSystemShortcut === true;
    if (action === 'press' && modifiers) {
      return makeCall('hotkey', {
        keys: [...modifiers, event.key],
        ...(allowSystemShortcut ? { allowSystemShortcut: true } : {}),
        restoreWindow,
      });
    }
    if (action === 'press') {
      return makeCall('pressKey', {
        key: event.key,
        ...(event.code ? { code: event.code } : {}),
        ...(allowSystemShortcut ? { allowSystemShortcut: true } : {}),
        restoreWindow,
      });
    }
    return makeCall(action === 'down' ? 'keyDown' : 'keyUp', {
      key: event.key,
      ...(event.code ? { code: event.code } : {}),
      ...(event.repeat === true ? { repeat: true } : {}),
      ...(modifiers ? { modifiers } : {}),
      ...(allowSystemShortcut ? { allowSystemShortcut: true } : {}),
      restoreWindow,
    });
  }

  if (event.kind === 'hotkey') {
    return makeCall('hotkey', {
      keys: [...event.keys],
      ...(event.allowSystemShortcut === true ? { allowSystemShortcut: true } : {}),
      restoreWindow: event.restoreWindow === true,
    });
  }

  if (event.kind === 'text') {
    return makeCall('typeText', {
      text: event.text,
      restoreWindow: event.restoreWindow === true,
    });
  }

  // paste
  return makeCall('pasteText', {
    text: event.text,
    restoreWindow: event.restoreWindow === true,
  });
}

export class ComputerStreamBridge {
  private readonly manager: ComputerStreamSourceManager;
  private readonly sendPacket: (outbound: ComputerOutboundStreamPacket) => void | Promise<void>;
  private readonly isBackpressured?: (targetKey?: string) => boolean;
  private readonly maxQueuedFrames: number;
  private readonly backpressureRetryMs: number;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly onError?: (context: string, error: unknown) => void;
  private readonly channels = new Map<string, StreamChannel>();
  private readonly heldModifiersByTarget = new Map<string, Set<string>>();
  private disposed = false;

  constructor(options: ComputerStreamBridgeOptions) {
    this.manager = options.manager;
    this.sendPacket = options.sendPacket;
    this.isBackpressured = options.isBackpressured;
    this.maxQueuedFrames = Math.max(1, options.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES);
    this.backpressureRetryMs = Math.max(
      1,
      options.backpressureRetryMs ?? DEFAULT_BACKPRESSURE_RETRY_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.onError = options.onError;
  }

  handleDemand(demand: ComputerStreamDemand): void {
    if (this.disposed) return;
    const targetKey = (demand.targetKey?.trim() || encodeComputerStreamTargetKey(demand.target)).trim();
    if (!targetKey) return;
    const viewerCount = Math.max(0, Math.floor(demand.viewerCount));
    const existing = this.channels.get(targetKey);

    if (viewerCount === 0) {
      if (existing) {
        existing.subscriberCount = 0;
        void this.deactivateChannel(existing, false);
      }
      return;
    }

    const channel = existing ?? this.createChannel(targetKey, demand);
    const previousQuality = channel.quality;
    channel.target = demand.target;
    channel.quality = demand.quality ?? DEFAULT_COMPUTER_QUALITY;
    const wasActive = channel.handle !== null;
    channel.subscriberCount = viewerCount;
    const qualityChanged = previousQuality !== channel.quality;

    if (!wasActive) {
      void this.activateChannel(channel, demand.requestKeyFrame === true);
      return;
    }

    if (qualityChanged) {
      this.clearCachedFrames(channel);
      channel.awaitingKeyFrame = false;
      channel.streamState = 'reconnecting';
      this.emitStatePacket(channel, 'reconnecting');
      const handle = channel.handle;
      if (handle) {
        try {
          const result = handle.setQuality(channel.quality);
          if (isPromiseLike(result)) {
            void Promise.resolve(result).catch((error) => {
              this.onError?.(`setQuality(${targetKey})`, error);
              channel.streamState = 'error';
              this.emitStatePacket(channel, 'error', String(error));
            });
          }
        } catch (error) {
          this.onError?.(`setQuality(${targetKey})`, error);
          channel.streamState = 'error';
          this.emitStatePacket(channel, 'error', String(error));
        }
      }
    }

    if (demand.requestKeyFrame === true) {
      this.replayForNewViewer(channel);
    }
  }

  async handleInput(targetKey: string, event: ComputerStreamInputEvent): Promise<void> {
    if (this.disposed) return;
    const trimmed = targetKey.trim();
    if (!trimmed) return;
    let context = this.manager.getStreamContext(trimmed);
    if (!context) {
      const parsed = parseComputerStreamTargetKey(trimmed);
      if (parsed && this.manager.resolveStreamContext) {
        const channel = this.channels.get(trimmed);
        context = await this.manager.resolveStreamContext(
          parsed,
          trimmed,
          channel?.quality ?? DEFAULT_COMPUTER_QUALITY,
        );
      }
    }
    if (!context) {
      throw new ComputerError(
        'invalid_argument',
        `No active stream target context for "${trimmed}"; subscribe to a stream before sending input.`,
      );
    }
    this.validateAndTrackKeyEvent(trimmed, event);
    const call = convertStreamInputEvent(trimmed, event, context);
    await this.manager.executeStreamInput(call);
  }

  private validateAndTrackKeyEvent(targetKey: string, event: ComputerStreamInputEvent): void {
    if (event.kind === 'release-keys') {
      this.clearHeldModifiers(targetKey);
      return;
    }
    if (event.kind === 'hotkey') {
      const platform = this.platform;
      const held = [...(this.heldModifiersByTarget.get(targetKey) ?? [])];
      assertComputerKeyComboAllowed(
        { allowSystemShortcut: event.allowSystemShortcut === true, platform },
        [...new Set([...held, ...event.keys])],
        platform,
      );
      return;
    }
    if (event.kind !== 'key') {
      return;
    }
    const platform = this.platform;
    const held = this.heldModifiersByTarget.get(targetKey) ?? new Set<string>();
    const action = event.action ?? 'press';
    const allowSystemShortcut = event.allowSystemShortcut === true;
    const eventModifiers = normalizeComputerModifiers(event.modifiers, platform);
    const modifierKey = resolveComputerModifierKey(event.key, platform);
    if (action === 'down') {
      if (modifierKey) {
        held.add(modifierKey);
        for (const modifier of eventModifiers) held.add(modifier);
        this.heldModifiersByTarget.set(targetKey, held);
        return;
      }
      const combo = [...new Set([...held, ...eventModifiers, event.key])];
      assertComputerKeyComboAllowed({ allowSystemShortcut, platform }, combo, platform);
      return;
    }
    if (action === 'up') {
      if (modifierKey) {
        held.delete(modifierKey);
        for (const modifier of eventModifiers) held.delete(modifier);
        if (held.size === 0) {
          this.heldModifiersByTarget.delete(targetKey);
        } else {
          this.heldModifiersByTarget.set(targetKey, held);
        }
      }
      return;
    }
    if (!modifierKey) {
      const combo = [...new Set([...held, ...eventModifiers, event.key])];
      assertComputerKeyComboAllowed({ allowSystemShortcut, platform }, combo, platform);
    }
  }

  private clearHeldModifiers(targetKey: string): void {
    this.heldModifiersByTarget.delete(targetKey);
    this.manager.resetStreamInputState?.(targetKey);
  }

  resetAllDemand(): void {
    for (const channel of this.channels.values()) {
      channel.subscriberCount = 0;
      void this.deactivateChannel(channel, false);
    }
  }

  getChannelStats(targetKey: string): ComputerStreamChannelStats | null {
    const channel = this.channels.get(targetKey);
    if (!channel) return null;
    return {
      targetKey: channel.targetKey,
      subscriberCount: channel.subscriberCount,
      active: channel.handle !== null,
      codec: channel.codec,
      state: channel.streamState,
      quality: channel.quality,
      width: channel.width,
      height: channel.height,
      captureEngine: channel.captureEngine,
      nextSeq: channel.nextSeq,
      droppedFrames: channel.droppedFrames,
      queuedPackets: channel.queue.length,
      hasConfig: channel.latestConfig !== null,
      hasKeyFrame: channel.latestKeyFrame !== null || channel.latestJpegFrame !== null,
    };
  }

  listActiveTargetKeys(): string[] {
    const keys: string[] = [];
    for (const channel of this.channels.values()) {
      if (channel.handle !== null) keys.push(channel.targetKey);
    }
    return keys;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const channel of this.channels.values()) {
      channel.subscriberCount = 0;
      void this.deactivateChannel(channel, false);
      this.clearCachedFrames(channel);
    }
    for (const targetKey of [...this.heldModifiersByTarget.keys()]) {
      this.clearHeldModifiers(targetKey);
    }
    this.heldModifiersByTarget.clear();
    this.channels.clear();
  }

  // ─── Channel Lifecycle ───────────────────────────────────────

  private createChannel(targetKey: string, demand: ComputerStreamDemand): StreamChannel {
    const quality = demand.quality ?? DEFAULT_COMPUTER_QUALITY;
    const context = this.manager.getStreamContext(targetKey);
    const channel: StreamChannel = {
      targetKey,
      target: demand.target,
      subscriberCount: 0,
      codec: context?.target.kind === 'display' && process.platform === 'darwin' ? 'h264' : 'h264',
      quality,
      width: sanitizeDimension(context?.width, DEFAULT_FRAME_WIDTH),
      height: sanitizeDimension(context?.height, DEFAULT_FRAME_HEIGHT),
      scale: sanitizeScale(context?.scale, 1),
      captureEngine: 'unknown',
      deliveryMode: 'background',
      streamState: 'stopped',
      nextSeq: 0,
      droppedFrames: 0,
      awaitingKeyFrame: false,
      handle: null,
      unsubscribeHandle: null,
      latestConfig: null,
      latestKeyFrame: null,
      latestJpegFrame: null,
      queue: [],
      sending: false,
      retryTimer: null,
      activating: false,
      sawConfigDuringActivate: false,
      sawKeyFrameDuringActivate: false,
    };
    this.channels.set(targetKey, channel);
    return channel;
  }

  private async activateChannel(channel: StreamChannel, requestKeyFrame: boolean): Promise<void> {
    channel.activating = true;
    channel.sawConfigDuringActivate = false;
    channel.sawKeyFrameDuringActivate = false;
    channel.streamState = 'starting';
    try {
      const handle = await this.manager.createCaptureStream({
        target: channel.target,
        targetKey: channel.targetKey,
        quality: channel.quality,
      });
      if (this.disposed || channel.subscriberCount <= 0) {
        await handle.stop();
        channel.activating = false;
        return;
      }
      channel.handle = handle;
      channel.codec = handle.codec;
      channel.captureEngine = handle.captureEngine;
      channel.unsubscribeHandle = handle.onEvent((event) => this.handleCaptureEvent(channel, event));
      channel.streamState = 'live';
      this.emitStatePacket(channel, 'live');
      const started = handle.start();
      if (isPromiseLike(started)) {
        await started;
      }
      channel.activating = false;
      if (this.disposed || channel.subscriberCount <= 0 || channel.handle !== handle) {
        return;
      }
      if (requestKeyFrame) {
        this.replayCachedFramesIfMissing(channel);
      }
    } catch (error) {
      channel.activating = false;
      channel.handle = null;
      channel.unsubscribeHandle = null;
      const message = error instanceof Error ? error.message : String(error);
      channel.streamState = 'error';
      this.emitStatePacket(channel, 'error', message);
      this.onError?.(`activateChannel(${channel.targetKey})`, error);
    }
  }

  private async deactivateChannel(channel: StreamChannel, emitStopped = true): Promise<void> {
    this.clearHeldModifiers(channel.targetKey);
    const handle = channel.handle;
    channel.handle = null;
    const unsubscribe = channel.unsubscribeHandle;
    channel.unsubscribeHandle = null;
    channel.activating = false;
    channel.awaitingKeyFrame = false;
    channel.queue.length = 0;
    if (channel.retryTimer) {
      clearTimeout(channel.retryTimer);
      channel.retryTimer = null;
    }
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch (error) {
        this.onError?.(`unsubscribe(${channel.targetKey})`, error);
      }
    }
    if (handle) {
      try {
        await handle.stop();
      } catch (error) {
        this.onError?.(`stopCapture(${channel.targetKey})`, error);
      }
    }
    channel.streamState = 'stopped';
    if (emitStopped && channel.subscriberCount > 0) {
      this.emitStatePacket(channel, 'stopped');
    }
  }

  private clearCachedFrames(channel: StreamChannel): void {
    channel.latestConfig = null;
    channel.latestKeyFrame = null;
    channel.latestJpegFrame = null;
  }

  private replayForNewViewer(channel: StreamChannel): void {
    if (channel.subscriberCount <= 0) return;
    this.emitStatePacket(channel, channel.streamState);
    if (channel.codec === 'h264') {
      if (channel.latestConfig) {
        this.enqueueFrame(channel, channel.latestConfig, this.now());
      }
      if (channel.latestKeyFrame) {
        this.enqueueFrame(channel, channel.latestKeyFrame, this.now());
      }
      if (channel.handle?.requestKeyFrame) {
        void Promise.resolve(channel.handle.requestKeyFrame()).catch(() => {});
      }
      return;
    }
    if (channel.latestJpegFrame) {
      this.enqueueFrame(channel, channel.latestJpegFrame, this.now());
    }
    if (channel.handle?.requestKeyFrame) {
      void Promise.resolve(channel.handle.requestKeyFrame()).catch(() => {});
    }
  }

  private replayCachedFramesIfMissing(channel: StreamChannel): void {
    if (channel.codec === 'h264') {
      if (!channel.sawConfigDuringActivate && channel.latestConfig) {
        this.enqueueFrame(channel, channel.latestConfig, this.now());
      }
      if (!channel.sawKeyFrameDuringActivate && channel.latestKeyFrame) {
        this.enqueueFrame(channel, channel.latestKeyFrame, this.now());
      }
      return;
    }
    if (!channel.sawKeyFrameDuringActivate && channel.latestJpegFrame) {
      this.enqueueFrame(channel, channel.latestJpegFrame, this.now());
    }
  }

  // ─── Capture Event Handling ──────────────────────────────────

  private handleCaptureEvent(channel: StreamChannel, event: ComputerCaptureStreamEvent): void {
    if (this.disposed || channel.subscriberCount <= 0) return;
    if (!channel.activating && channel.handle === null) return;

    switch (event.type) {
      case 'meta': {
        const changed =
          channel.width !== event.width ||
          channel.height !== event.height ||
          channel.scale !== event.scale ||
          channel.captureEngine !== event.captureEngine;
        channel.width = sanitizeDimension(event.width, channel.width);
        channel.height = sanitizeDimension(event.height, channel.height);
        channel.scale = sanitizeScale(event.scale, channel.scale);
        channel.captureEngine = event.captureEngine;
        this.manager.updateStreamContextMeta?.(channel.targetKey, {
          width: channel.width,
          height: channel.height,
          scale: channel.scale,
        });
        if (changed) {
          this.emitStatePacket(channel, channel.streamState === 'live' ? 'live' : channel.streamState);
        }
        return;
      }
      case 'frame': {
        if (event.data.length === 0) return;
        const codecChanged = channel.codec !== event.codec;
        if (codecChanged) {
          channel.codec = event.codec;
          channel.latestConfig = null;
          channel.latestKeyFrame = null;
          channel.latestJpegFrame = null;
        }
        const width = sanitizeDimension(event.width, channel.width);
        const height = sanitizeDimension(event.height, channel.height);
        const scale = sanitizeScale(event.scale, channel.scale);
        channel.width = width;
        channel.height = height;
        channel.scale = scale;
        if (event.codec === 'h264') {
          const cached: CachedFrame = {
            data: event.data,
            width,
            height,
            scale,
            config: event.config,
            keyFrame: event.keyFrame,
          };
          if (event.config) {
            channel.latestConfig = cached;
            if (channel.activating) channel.sawConfigDuringActivate = true;
          } else if (event.keyFrame) {
            channel.latestKeyFrame = cached;
            if (channel.activating) channel.sawKeyFrameDuringActivate = true;
          }
          if (channel.streamState !== 'live' && !event.config) {
            channel.streamState = 'live';
            this.emitStatePacket(channel, 'live');
          }
          this.enqueueFrame(channel, cached, event.timestampMs);
          return;
        }
        const cachedJpeg: CachedFrame = {
          data: event.data,
          width,
          height,
          scale,
          config: false,
          keyFrame: true,
        };
        channel.latestJpegFrame = cachedJpeg;
        if (channel.activating) channel.sawKeyFrameDuringActivate = true;
        if (channel.streamState !== 'live') {
          channel.streamState = 'live';
          this.emitStatePacket(channel, 'live');
        }
        this.enqueueFrame(channel, cachedJpeg, event.timestampMs);
        return;
      }
      case 'state': {
        const codecChanged = event.codec !== undefined && event.codec !== channel.codec;
        if (codecChanged && event.codec) {
          channel.codec = event.codec;
        }
        if (event.state === channel.streamState && !codecChanged) return;
        channel.streamState = event.state;
        this.emitStatePacket(channel, event.state, event.error);
        return;
      }
      case 'error': {
        channel.streamState = 'error';
        this.emitStatePacket(channel, 'error', event.error);
        return;
      }
      case 'end': {
        const handle = channel.handle;
        channel.handle = null;
        const unsubscribe = channel.unsubscribeHandle;
        channel.unsubscribeHandle = null;
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // Ignore.
          }
        }
        if (handle) {
          try {
            const stopped = handle.stop();
            if (isPromiseLike(stopped)) void Promise.resolve(stopped).catch(() => {});
          } catch {
            // Ignore.
          }
        }
        this.clearCachedFrames(channel);
        if (channel.streamState !== 'stopped' && channel.subscriberCount > 0) {
          channel.streamState = 'stopped';
          this.emitStatePacket(channel, 'stopped');
        }
        return;
      }
    }
  }

  // ─── Outbound Scheduling & Backpressure / Drop Safety ────────

  private emitStatePacket(
    channel: StreamChannel,
    state: ComputerStreamState,
    error?: string,
  ): void {
    if (this.disposed || channel.subscriberCount <= 0) return;
    this.scheduleOutbound(channel, {
      kind: 'state',
      codec: channel.codec,
      state,
      quality: channel.quality,
      width: channel.width,
      height: channel.height,
      scale: channel.scale,
      captureEngine: channel.captureEngine,
      deliveryMode: channel.deliveryMode,
      ...(error ? { error } : {}),
    });
  }

  private enqueueFrame(channel: StreamChannel, frame: CachedFrame, timestampMs: number): void {
    if (this.disposed || channel.subscriberCount <= 0) return;
    const isPFrame = !frame.config && !frame.keyFrame;
    if (isPFrame && channel.awaitingKeyFrame) {
      channel.droppedFrames += 1;
      return;
    }
    if (frame.keyFrame) {
      channel.awaitingKeyFrame = false;
    }
    const backpressured = this.isBackpressured?.(channel.targetKey) === true;
    if (isPFrame && backpressured && !channel.activating) {
      channel.droppedFrames += 1;
      channel.awaitingKeyFrame = true;
      return;
    }
    const item: QueuedPacket = {
      kind: 'frame',
      codec: channel.codec,
      dataBase64: frame.data.toString('base64'),
      timestampMs: Math.max(0, Math.floor(timestampMs)),
      width: frame.width,
      height: frame.height,
      scale: frame.scale,
      keyFrame: frame.keyFrame,
      config: frame.config,
    };
    this.scheduleOutbound(channel, item);
  }

  private scheduleOutbound(channel: StreamChannel, item: QueuedPacket): void {
    const backpressured = this.isBackpressured?.(channel.targetKey) === true;
    if (!channel.sending && channel.queue.length === 0 && !backpressured) {
      this.dispatchNow(channel, item);
      return;
    }
    if (item.kind === 'state') {
      const idx = channel.queue.findIndex((queued) => queued.kind === 'state');
      if (idx !== -1) channel.queue.splice(idx, 1);
      channel.queue.push(item);
    } else if (item.config) {
      channel.queue.push(item);
    } else if (item.keyFrame) {
      for (let i = channel.queue.length - 1; i >= 0; i -= 1) {
        const queued = channel.queue[i];
        if (queued.kind === 'frame' && !queued.config) {
          channel.queue.splice(i, 1);
          channel.droppedFrames += 1;
        }
      }
      channel.queue.push(item);
    } else {
      const queuedNonConfigFrames = channel.queue.reduce(
        (count, queued) => count + (queued.kind === 'frame' && !queued.config ? 1 : 0),
        0,
      );
      if (!channel.activating && queuedNonConfigFrames >= this.maxQueuedFrames) {
        channel.droppedFrames += 1;
        channel.awaitingKeyFrame = true;
        return;
      }
      channel.queue.push(item);
    }
    if (backpressured) {
      this.scheduleBackpressureDrain(channel);
    } else if (!channel.sending) {
      this.drainQueue(channel);
    }
  }

  private scheduleBackpressureDrain(channel: StreamChannel): void {
    if (channel.retryTimer || this.disposed) return;
    channel.retryTimer = setTimeout(() => {
      channel.retryTimer = null;
      this.drainQueue(channel);
    }, this.backpressureRetryMs);
    channel.retryTimer.unref?.();
  }

  private drainQueue(channel: StreamChannel): void {
    if (this.disposed || channel.subscriberCount <= 0 || channel.sending) return;
    while (channel.queue.length > 0 && !channel.sending) {
      if (this.isBackpressured?.(channel.targetKey) === true) {
        for (let i = channel.queue.length - 1; i >= 0; i -= 1) {
          const queued = channel.queue[i];
          if (queued.kind === 'frame' && !queued.config && !queued.keyFrame) {
            channel.queue.splice(i, 1);
            channel.droppedFrames += 1;
            channel.awaitingKeyFrame = true;
          }
        }
        if (channel.queue.length > 0) this.scheduleBackpressureDrain(channel);
        return;
      }
      const next = channel.queue.shift()!;
      this.dispatchNow(channel, next);
    }
  }

  private dispatchNow(channel: StreamChannel, item: QueuedPacket): void {
    const seq = channel.nextSeq++;
    const meta = {
      width: item.width ?? channel.width,
      height: item.height ?? channel.height,
      scale: item.scale ?? channel.scale,
      quality: channel.quality,
      targetKey: channel.targetKey,
      captureEngine: channel.captureEngine,
      deliveryMode: channel.deliveryMode,
    };
    let outbound: ComputerOutboundStreamPacket;
    if (item.kind === 'state') {
      outbound = {
        targetKey: channel.targetKey,
        seq,
        codec: item.codec,
        packet: {
          t: 'status',
          state: item.state,
          codec: item.codec,
          quality: item.quality ?? channel.quality,
          targetKey: channel.targetKey,
          ...(item.width !== undefined ? { width: item.width } : {}),
          ...(item.height !== undefined ? { height: item.height } : {}),
          ...(item.scale !== undefined ? { scale: item.scale } : {}),
          captureEngine: item.captureEngine ?? channel.captureEngine,
          deliveryMode: item.deliveryMode ?? channel.deliveryMode,
          timestampMs: this.now(),
          ...(item.error ? { error: item.error } : {}),
          ...(item.message ? { message: item.message } : {}),
        },
      };
    } else if (item.codec === 'h264') {
      const basePacket = {
        codec: 'h264' as const,
        seq,
        timestampMs: item.timestampMs,
        ...meta,
        dataBase64: item.dataBase64,
      };
      const packet: ComputerStreamPacket = item.config
        ? { t: 'config', ...basePacket }
        : item.keyFrame
          ? { t: 'keyFrame', ...basePacket }
          : { t: 'delta', ...basePacket };
      outbound = {
        targetKey: channel.targetKey,
        seq,
        codec: 'h264',
        keyFrame: item.keyFrame,
        config: item.config,
        packet,
      };
    } else {
      outbound = {
        targetKey: channel.targetKey,
        seq,
        codec: 'jpeg',
        keyFrame: true,
        packet: {
          t: 'jpeg',
          codec: 'jpeg',
          seq,
          timestampMs: item.timestampMs,
          ...meta,
          dataBase64: item.dataBase64,
        },
      };
    }

    try {
      const result = this.sendPacket(outbound);
      if (isPromiseLike(result)) {
        channel.sending = true;
        result.then(
          () => {
            channel.sending = false;
            this.drainQueue(channel);
          },
          (error) => {
            channel.sending = false;
            this.onError?.(`sendPacket(${channel.targetKey})`, error);
            this.drainQueue(channel);
          },
        );
      }
    } catch (error) {
      this.onError?.(`sendPacket(${channel.targetKey})`, error);
    }
  }
}

export type { ComputerAppInfo, ComputerWindowInfo };
