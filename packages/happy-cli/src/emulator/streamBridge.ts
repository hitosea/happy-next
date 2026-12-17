import type {
  EmulatorOrientation,
  EmulatorQualityPreset,
  EmulatorStreamCodec,
  EmulatorStreamDemand,
  EmulatorStreamInputEvent,
  EmulatorStreamPacket,
  EmulatorStreamState,
} from 'happy-wire';
import type {
  EmulatorActiveStreamSession,
  EmulatorDeviceVideoEvent,
  EmulatorManager,
  EmulatorManagerSessionEvent,
} from './manager';

const DEFAULT_FRAME_WIDTH = 1080;
const DEFAULT_FRAME_HEIGHT = 1920;
const DEFAULT_MAX_QUEUED_FRAMES = 4;
const DEFAULT_BACKPRESSURE_RETRY_MS = 16;

export interface EmulatorOutboundStreamPacket {
  deviceId: string;
  seq: number;
  codec: EmulatorStreamCodec;
  keyFrame?: boolean;
  config?: boolean;
  packet: EmulatorStreamPacket;
}

export interface EmulatorStreamBridgeOptions {
  manager: EmulatorManager;
  /**
   * Emits a plaintext `EmulatorStreamPacket` (plus envelope metadata) to the transport
   * layer, which E2EE-encrypts `packet` and transmits `emulator-frame`.
   */
  sendPacket: (outbound: EmulatorOutboundStreamPacket) => void | Promise<void>;
  /** Optional transport backpressure predicate (e.g., WebSocket bufferedAmount > threshold). */
  isBackpressured?: (deviceId?: string) => boolean;
  /** Maximum queued non-config video frames per device before dropping stale frames. */
  maxQueuedFrames?: number;
  /** Retry delay (ms) when draining queued packets during transport backpressure. */
  backpressureRetryMs?: number;
  /** Clock override for deterministic testing. */
  now?: () => number;
  /** Optional error logger callback. */
  onError?: (context: string, error: unknown) => void;
}

export interface EmulatorStreamChannelStats {
  deviceId: string;
  resolvedDeviceId: string;
  subscriberCount: number;
  active: boolean;
  codec: EmulatorStreamCodec;
  state: EmulatorStreamState;
  quality?: EmulatorQualityPreset;
  width: number;
  height: number;
  orientation: EmulatorOrientation;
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
  orientation: EmulatorOrientation;
  config: boolean;
  keyFrame: boolean;
};

type QueuedPacket =
  | {
      kind: 'state';
      codec: EmulatorStreamCodec;
      state: EmulatorStreamState;
      quality?: EmulatorQualityPreset;
      width?: number;
      height?: number;
      orientation?: EmulatorOrientation;
      error?: string;
    }
  | {
      kind: 'frame';
      codec: EmulatorStreamCodec;
      dataBase64: string;
      timestampMs: number;
      width: number;
      height: number;
      orientation: EmulatorOrientation;
      keyFrame: boolean;
      config: boolean;
    };

type DeviceStreamChannel = {
  /** Room/demand key reported by server (`emulator-stream-demand.deviceId`). */
  deviceId: string;
  /** Canonical backend device id resolved by `EmulatorManager`. */
  resolvedDeviceId: string;
  subscriberCount: number;
  codec: EmulatorStreamCodec;
  quality?: EmulatorQualityPreset;
  width: number;
  height: number;
  orientation: EmulatorOrientation;
  streamState: EmulatorStreamState;
  nextSeq: number;
  droppedFrames: number;
  /** True after an H.264 P-frame drop until the next IDR keyframe arrives. */
  awaitingKeyFrame: boolean;
  unsubscribe: (() => void) | null;
  latestConfig: CachedFrame | null;
  latestKeyFrame: CachedFrame | null;
  latestMjpegFrame: CachedFrame | null;
  queue: QueuedPacket[];
  sending: boolean;
  retryTimer: NodeJS.Timeout | null;
  activating: boolean;
  sawConfigDuringActivate: boolean;
  sawKeyFrameDuringActivate: boolean;
};

function sanitizeDimension(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.round(value);
  }
  return fallback;
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Demand-gated bridge between `EmulatorManager` (Android scrcpy H.264 + iOS serve-sim MJPEG)
 * and the machine's Socket.IO E2EE streaming transport (`ApiMachineClient`).
 */
export class EmulatorStreamBridge {
  private readonly manager: EmulatorManager;
  private readonly sendPacket: (outbound: EmulatorOutboundStreamPacket) => void | Promise<void>;
  private readonly isBackpressured?: (deviceId?: string) => boolean;
  private readonly maxQueuedFrames: number;
  private readonly backpressureRetryMs: number;
  private readonly now: () => number;
  private readonly onError?: (context: string, error: unknown) => void;

  private readonly channels = new Map<string, DeviceStreamChannel>();
  private readonly unsubscribeManagerEvents: () => void;
  private disposed = false;

  constructor(options: EmulatorStreamBridgeOptions) {
    this.manager = options.manager;
    this.sendPacket = options.sendPacket;
    this.isBackpressured = options.isBackpressured;
    this.maxQueuedFrames = Math.max(1, options.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES);
    this.backpressureRetryMs = Math.max(
      1,
      options.backpressureRetryMs ?? DEFAULT_BACKPRESSURE_RETRY_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;

    this.unsubscribeManagerEvents = this.manager.onSessionEvent((event) => {
      this.handleManagerSessionEvent(event);
    });
  }

  /**
   * Handles viewer demand updates (`emulator-stream-demand`) from the relay server.
   * - `subscriberCount === 0`: unsubscribes from device video and emits zero frames.
   * - `0 -> >0`: subscribes to live video and emits initial state + frames.
   * - `>0` with `requestKeyFrame`: replays latest state + config/keyframe (H.264) or JPEG (MJPEG).
   */
  handleDemand(demand: EmulatorStreamDemand): void {
    if (this.disposed) {
      return;
    }
    const deviceId = demand.deviceId.trim();
    if (!deviceId) {
      return;
    }

    const subscriberCount = Math.max(0, Math.floor(demand.subscriberCount));
    const existing = this.channels.get(deviceId);

    if (subscriberCount === 0) {
      if (existing) {
        existing.subscriberCount = 0;
        this.deactivateChannel(existing);
      }
      return;
    }

    const channel = existing ?? this.createChannel(deviceId);
    const wasActive = channel.unsubscribe !== null;
    channel.subscriberCount = subscriberCount;

    if (!wasActive) {
      this.activateChannel(channel, demand.requestKeyFrame === true);
      return;
    }

    if (demand.requestKeyFrame) {
      this.replayForNewViewer(channel);
    }
  }

  /**
   * Dispatches a decrypted fast one-way `EmulatorStreamInputEvent` directly to `EmulatorManager`.
   */
  async handleInput(deviceId: string, event: EmulatorStreamInputEvent): Promise<void> {
    if (this.disposed) {
      return;
    }
    const trimmed = deviceId.trim();
    if (!trimmed) {
      return;
    }
    const channel = this.channels.get(trimmed);
    const targetDeviceId = channel?.resolvedDeviceId || trimmed;
    await this.manager.injectStreamInput(targetDeviceId, event);
  }

  /**
   * Resets all viewer demand (e.g., when the machine Socket.IO connection drops) so
   * background video subscriptions pause cleanly until the server re-establishes demand.
   */
  resetAllDemand(): void {
    for (const channel of this.channels.values()) {
      channel.subscriberCount = 0;
      this.deactivateChannel(channel);
    }
  }

  getChannelStats(deviceId: string): EmulatorStreamChannelStats | null {
    const channel = this.channels.get(deviceId);
    if (!channel) {
      return null;
    }
    return {
      deviceId: channel.deviceId,
      resolvedDeviceId: channel.resolvedDeviceId,
      subscriberCount: channel.subscriberCount,
      active: channel.unsubscribe !== null,
      codec: channel.codec,
      state: channel.streamState,
      ...(channel.quality ? { quality: channel.quality } : {}),
      width: channel.width,
      height: channel.height,
      orientation: channel.orientation,
      nextSeq: channel.nextSeq,
      droppedFrames: channel.droppedFrames,
      queuedPackets: channel.queue.length,
      hasConfig: channel.latestConfig !== null,
      hasKeyFrame: channel.latestKeyFrame !== null || channel.latestMjpegFrame !== null,
    };
  }

  listActiveDeviceIds(): string[] {
    const ids: string[] = [];
    for (const channel of this.channels.values()) {
      if (channel.unsubscribe !== null) {
        ids.push(channel.deviceId);
      }
    }
    return ids;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubscribeManagerEvents();
    for (const channel of this.channels.values()) {
      channel.subscriberCount = 0;
      this.deactivateChannel(channel);
      this.clearCachedFrames(channel);
    }
    this.channels.clear();
  }

  // ─── Channel Lifecycle ───────────────────────────────────────

  private createChannel(deviceId: string): DeviceStreamChannel {
    const session = this.manager.getStreamSession(deviceId);
    const channel: DeviceStreamChannel = {
      deviceId,
      resolvedDeviceId: session?.deviceId ?? deviceId,
      subscriberCount: 0,
      codec: session?.codec ?? 'h264',
      quality: session?.quality,
      width: sanitizeDimension(session?.screenWidth, DEFAULT_FRAME_WIDTH),
      height: sanitizeDimension(session?.screenHeight, DEFAULT_FRAME_HEIGHT),
      orientation: session?.orientation ?? 'portrait',
      streamState: 'stopped',
      nextSeq: 0,
      droppedFrames: 0,
      awaitingKeyFrame: false,
      unsubscribe: null,
      latestConfig: null,
      latestKeyFrame: null,
      latestMjpegFrame: null,
      queue: [],
      sending: false,
      retryTimer: null,
      activating: false,
      sawConfigDuringActivate: false,
      sawKeyFrameDuringActivate: false,
    };
    this.channels.set(deviceId, channel);
    return channel;
  }

  private applySessionMetadata(
    channel: DeviceStreamChannel,
    session: EmulatorActiveStreamSession,
  ): void {
    channel.resolvedDeviceId = session.deviceId;
    channel.codec = session.codec;
    channel.quality = session.quality;
    channel.width = sanitizeDimension(session.screenWidth, channel.width);
    channel.height = sanitizeDimension(session.screenHeight, channel.height);
    channel.orientation = session.orientation;
  }

  private activateChannel(channel: DeviceStreamChannel, requestKeyFrame: boolean): void {
    const session = this.manager.getStreamSession(channel.deviceId);
    if (!session) {
      channel.streamState = 'stopped';
      this.emitStatePacket(channel, 'stopped', 'No active emulator session for device.');
      return;
    }

    this.applySessionMetadata(channel, session);
    channel.awaitingKeyFrame = false;
    channel.activating = true;
    channel.sawConfigDuringActivate = false;
    channel.sawKeyFrameDuringActivate = false;

    this.manager.setSessionStreamActive(session.deviceId, true);
    channel.streamState = 'live';
    this.emitStatePacket(channel, 'live');

    try {
      channel.unsubscribe = this.manager.subscribeDeviceVideo(session.deviceId, (event) => {
        this.handleDeviceVideoEvent(channel, event);
      });
    } catch (error) {
      channel.activating = false;
      channel.unsubscribe = null;
      this.manager.setSessionStreamActive(session.deviceId, false);
      const message = error instanceof Error ? error.message : String(error);
      channel.streamState = 'error';
      this.emitStatePacket(channel, 'error', message);
      this.onError?.(`subscribeDeviceVideo(${channel.deviceId})`, error);
      return;
    }

    channel.activating = false;

    // If the channel ended synchronously during subscribe (e.g. backend had no active stream),
    // skip replaying cached frames.
    if (channel.unsubscribe === null || channel.subscriberCount <= 0) {
      return;
    }

    if (requestKeyFrame) {
      this.replayCachedFramesIfMissing(channel);
    }
  }

  private deactivateChannel(channel: DeviceStreamChannel): void {
    const unsub = channel.unsubscribe;
    channel.unsubscribe = null;
    channel.activating = false;
    channel.awaitingKeyFrame = false;
    channel.queue.length = 0;
    if (channel.retryTimer) {
      clearTimeout(channel.retryTimer);
      channel.retryTimer = null;
    }
    if (unsub) {
      try {
        unsub();
      } catch (error) {
        this.onError?.(`unsubscribe(${channel.deviceId})`, error);
      }
      this.manager.setSessionStreamActive(channel.resolvedDeviceId, false);
    }
    channel.streamState = 'stopped';
  }

  private clearCachedFrames(channel: DeviceStreamChannel): void {
    channel.latestConfig = null;
    channel.latestKeyFrame = null;
    channel.latestMjpegFrame = null;
  }

  private replayForNewViewer(channel: DeviceStreamChannel): void {
    if (channel.subscriberCount <= 0) {
      return;
    }
    this.emitStatePacket(channel, channel.streamState);

    if (channel.codec === 'h264') {
      if (channel.latestConfig) {
        this.enqueueFrame(channel, channel.latestConfig, this.now());
      }
      if (channel.latestKeyFrame) {
        this.enqueueFrame(channel, channel.latestKeyFrame, this.now());
      }
      return;
    }

    if (channel.latestMjpegFrame) {
      this.enqueueFrame(channel, channel.latestMjpegFrame, this.now());
    }
  }

  private replayCachedFramesIfMissing(channel: DeviceStreamChannel): void {
    if (channel.codec === 'h264') {
      if (!channel.sawConfigDuringActivate && channel.latestConfig) {
        this.enqueueFrame(channel, channel.latestConfig, this.now());
      }
      if (!channel.sawKeyFrameDuringActivate && channel.latestKeyFrame) {
        this.enqueueFrame(channel, channel.latestKeyFrame, this.now());
      }
      return;
    }

    if (!channel.sawKeyFrameDuringActivate && channel.latestMjpegFrame) {
      this.enqueueFrame(channel, channel.latestMjpegFrame, this.now());
    }
  }

  // ─── Video & Manager Event Handlers ──────────────────────────

  private handleDeviceVideoEvent(
    channel: DeviceStreamChannel,
    event: EmulatorDeviceVideoEvent,
  ): void {
    if (this.disposed || channel.subscriberCount <= 0) {
      return;
    }
    if (!channel.activating && channel.unsubscribe === null) {
      return;
    }

    let codecChanged = false;
    if (event.type !== 'end' && event.codec !== channel.codec) {
      channel.codec = event.codec;
      this.clearCachedFrames(channel);
      channel.awaitingKeyFrame = false;
      channel.queue = channel.queue.filter(
        (item) => item.kind !== 'frame' || item.codec === event.codec,
      );
      codecChanged = true;
    }

    if (event.type === 'meta') {
      const prevWidth = channel.width;
      const prevHeight = channel.height;
      const prevOrientation = channel.orientation;
      channel.width = sanitizeDimension(event.width, channel.width);
      channel.height = sanitizeDimension(event.height, channel.height);
      channel.orientation = event.orientation;

      const changed =
        codecChanged ||
        channel.streamState !== 'live' ||
        channel.width !== prevWidth ||
        channel.height !== prevHeight ||
        channel.orientation !== prevOrientation;
      if (changed) {
        channel.streamState = 'live';
        this.emitStatePacket(channel, 'live');
      }
      return;
    }

    if (event.type === 'frame') {
      if (event.data.length === 0) {
        return;
      }

      const width = sanitizeDimension(event.width, channel.width);
      const height = sanitizeDimension(event.height, channel.height);
      const orientation = event.orientation ?? channel.orientation;
      channel.width = width;
      channel.height = height;
      channel.orientation = orientation;

      if (channel.streamState !== 'live' || codecChanged) {
        channel.streamState = 'live';
        this.emitStatePacket(channel, 'live');
      }

      if (event.codec === 'h264') {
        const cached: CachedFrame = {
          data: event.data,
          width,
          height,
          orientation,
          config: event.config,
          keyFrame: event.keyFrame,
        };
        if (event.config) {
          channel.latestConfig = cached;
          if (channel.activating) {
            channel.sawConfigDuringActivate = true;
          }
        } else if (event.keyFrame) {
          channel.latestKeyFrame = cached;
          if (channel.activating) {
            channel.sawKeyFrameDuringActivate = true;
          }
        }
        this.enqueueFrame(channel, cached, event.timestampMs);
        return;
      }

      const cachedMjpeg: CachedFrame = {
        data: event.data,
        width,
        height,
        orientation,
        config: false,
        keyFrame: true,
      };
      channel.latestMjpegFrame = cachedMjpeg;
      if (channel.activating) {
        channel.sawKeyFrameDuringActivate = true;
      }
      this.enqueueFrame(channel, cachedMjpeg, event.timestampMs);
      return;
    }

    if (event.type === 'error') {
      channel.streamState = 'reconnecting';
      this.emitStatePacket(channel, 'reconnecting', event.error);
      return;
    }

    // event.type === 'end'
    channel.unsubscribe = null;
    channel.activating = false;
    this.manager.setSessionStreamActive(channel.resolvedDeviceId, false);
    this.clearCachedFrames(channel);
    if (channel.streamState !== 'stopped') {
      channel.streamState = 'stopped';
      this.emitStatePacket(channel, 'stopped');
    }
  }

  private handleManagerSessionEvent(event: EmulatorManagerSessionEvent): void {
    if (this.disposed) {
      return;
    }

    const matchingChannels = this.findChannelsForManagerDevice(event.deviceId);
    if (matchingChannels.length === 0) {
      return;
    }

    for (const channel of matchingChannels) {
      switch (event.type) {
        case 'attached': {
          this.applySessionMetadata(channel, event.session);
          if (channel.subscriberCount > 0 && channel.unsubscribe === null) {
            this.activateChannel(channel, true);
          }
          break;
        }
        case 'detached': {
          const hadSubscribers = channel.subscriberCount > 0;
          this.deactivateChannel(channel);
          this.clearCachedFrames(channel);
          if (hadSubscribers) {
            this.emitStatePacket(channel, 'stopped');
          }
          break;
        }
        case 'quality-changing': {
          // Keep the underlying video subscription alive across quality changes so
          // Android scrcpy, iOS simulator ffmpeg, and iOS physical CoreMediaIO can
          // hot-switch in place without tearing down the capture session (which for
          // CoreMediaIO would race macOS iOSScreenCaptureAssistant teardown).
          channel.quality = event.quality;
          this.clearCachedFrames(channel);
          channel.awaitingKeyFrame = false;
          if (channel.subscriberCount > 0) {
            channel.streamState = 'reconnecting';
            this.emitStatePacket(channel, 'reconnecting');
          }
          break;
        }
        case 'quality-changed': {
          this.applySessionMetadata(channel, event.session);
          if (channel.subscriberCount > 0) {
            if (channel.unsubscribe === null) {
              this.clearCachedFrames(channel);
              this.activateChannel(channel, true);
            } else {
              channel.streamState = 'live';
              this.emitStatePacket(channel, 'live');
            }
          }
          break;
        }
        case 'rotated': {
          this.applySessionMetadata(channel, event.session);
          if (channel.subscriberCount > 0) {
            this.emitStatePacket(channel, channel.streamState);
          }
          break;
        }
        case 'error': {
          channel.quality = event.quality;
          if (channel.subscriberCount > 0) {
            channel.streamState = 'error';
            this.emitStatePacket(channel, 'error', event.error);
          }
          break;
        }
      }
    }
  }

  private findChannelsForManagerDevice(deviceId: string): DeviceStreamChannel[] {
    const matches: DeviceStreamChannel[] = [];
    for (const channel of this.channels.values()) {
      if (channel.deviceId === deviceId || channel.resolvedDeviceId === deviceId) {
        matches.push(channel);
      }
    }
    return matches;
  }

  // ─── Outbound Scheduling & Backpressure / Drop Safety ────────

  private emitStatePacket(
    channel: DeviceStreamChannel,
    state: EmulatorStreamState,
    error?: string,
  ): void {
    if (this.disposed || channel.subscriberCount <= 0) {
      return;
    }
    this.scheduleOutbound(channel, {
      kind: 'state',
      codec: channel.codec,
      state,
      ...(channel.quality ? { quality: channel.quality } : {}),
      width: channel.width,
      height: channel.height,
      orientation: channel.orientation,
      ...(error ? { error } : {}),
    });
  }

  private enqueueFrame(
    channel: DeviceStreamChannel,
    frame: CachedFrame,
    timestampMs: number,
  ): void {
    if (this.disposed || channel.subscriberCount <= 0) {
      return;
    }
    const isPFrame = frame.config === false && frame.keyFrame === false;
    if (isPFrame && channel.awaitingKeyFrame) {
      channel.droppedFrames += 1;
      return;
    }
    if (frame.keyFrame) {
      channel.awaitingKeyFrame = false;
    }

    const backpressured = this.isBackpressured?.(channel.deviceId) === true;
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
      orientation: frame.orientation,
      keyFrame: frame.keyFrame,
      config: frame.config,
    };

    this.scheduleOutbound(channel, item);
  }

  private scheduleOutbound(channel: DeviceStreamChannel, item: QueuedPacket): void {
    const backpressured = this.isBackpressured?.(channel.deviceId) === true;

    // Fast path: transport is ready and nothing is queued.
    if (!channel.sending && channel.queue.length === 0 && !backpressured) {
      this.dispatchNow(channel, item);
      return;
    }

    // Queue with drop safety:
    // - Never drop `config` packets or `state` packets.
    // - Supersede stale queued `state` packets with the latest state.
    // - When a keyframe (H.264 IDR or MJPEG) arrives while frames are backed up, drop older
    //   queued non-config video frames so viewers jump straight to the freshest decodable frame.
    // - Drop non-keyframe P-frames when queued frames reach `maxQueuedFrames`.
    if (item.kind === 'state') {
      const existingIdx = channel.queue.findIndex((queued) => queued.kind === 'state');
      if (existingIdx !== -1) {
        channel.queue.splice(existingIdx, 1);
      }
      channel.queue.push(item);
    } else if (item.config) {
      // Never drop SPS/PPS config packets; keep the latest config ahead of dependent frames.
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
      // Never shed GOP replay frames during channel activation, otherwise a newly
      // re-subscribed viewer gets stuck waiting for the next IDR keyframe.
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

  private scheduleBackpressureDrain(channel: DeviceStreamChannel): void {
    if (channel.retryTimer || this.disposed) {
      return;
    }
    channel.retryTimer = setTimeout(() => {
      channel.retryTimer = null;
      this.drainQueue(channel);
    }, this.backpressureRetryMs);
    channel.retryTimer.unref?.();
  }

  private drainQueue(channel: DeviceStreamChannel): void {
    if (this.disposed || channel.subscriberCount <= 0 || channel.sending) {
      return;
    }

    while (channel.queue.length > 0 && !channel.sending) {
      if (this.isBackpressured?.(channel.deviceId) === true) {
        // Prune any non-keyframe P-frames that may have been queued before backpressure began.
        for (let i = channel.queue.length - 1; i >= 0; i -= 1) {
          const queued = channel.queue[i];
          if (queued.kind === 'frame' && !queued.config && !queued.keyFrame) {
            channel.queue.splice(i, 1);
            channel.droppedFrames += 1;
            channel.awaitingKeyFrame = true;
          }
        }
        if (channel.queue.length > 0) {
          this.scheduleBackpressureDrain(channel);
        }
        return;
      }
      const next = channel.queue.shift()!;
      this.dispatchNow(channel, next);
    }
  }

  private dispatchNow(channel: DeviceStreamChannel, item: QueuedPacket): void {
    const seq = channel.nextSeq++;
    const outbound: EmulatorOutboundStreamPacket =
      item.kind === 'state'
        ? {
            deviceId: channel.deviceId,
            seq,
            codec: item.codec,
            packet: {
              t: 'state',
              state: item.state,
              codec: item.codec,
              ...(item.quality ? { quality: item.quality } : {}),
              ...(item.width ? { width: item.width } : {}),
              ...(item.height ? { height: item.height } : {}),
              ...(item.orientation ? { orientation: item.orientation } : {}),
              ...(item.error ? { error: item.error } : {}),
            },
          }
        : {
            deviceId: channel.deviceId,
            seq,
            codec: item.codec,
            keyFrame: item.keyFrame,
            ...(item.codec === 'h264' ? { config: item.config } : {}),
            packet: {
              t: 'frame',
              codec: item.codec,
              seq,
              timestampMs: item.timestampMs,
              width: item.width,
              height: item.height,
              orientation: item.orientation,
              keyFrame: item.keyFrame,
              ...(item.codec === 'h264' ? { config: item.config } : {}),
              dataBase64: item.dataBase64,
            },
          };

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
            this.onError?.(`sendPacket(${channel.deviceId})`, error);
            this.drainQueue(channel);
          },
        );
      }
    } catch (error) {
      this.onError?.(`sendPacket(${channel.deviceId})`, error);
    }
  }
}
