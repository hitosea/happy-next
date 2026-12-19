/**
 * Realtime desktop capture sources.
 *
 * - macOS: spawns `happy-computer-macos --stream` (ScreenCaptureKit + VideoToolbox
 *   Annex-B H.264), consumes `STREAM_READY width=.. height=.. scale=..` from stderr,
 *   and hot-switches quality via stdin `QUALITY maxSize=.. fps=.. bitrate=..`.
 * - Windows/Linux: controlled JPEG timer capture fallback driven by the provider's
 *   snapshot/screenshot path, honoring the five quality presets.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {
  getComputerQualitySpec,
  type ComputerCaptureEngine,
  type ComputerQualityPresetSpec,
  type ComputerScreenshot,
  type ComputerStreamQualityPreset,
  type ComputerStreamState,
  type ComputerStreamTarget,
} from 'happy-wire';
import { parseH264SpsPictureSize } from '@/emulator/android/h264Sps';
import {
  AnnexBH264StreamAssembler,
  type AnnexBH264Packet,
} from '@/emulator/ios/ffmpeg-transcoder';
import { ComputerError, errorMessage } from './errors';
import { FfmpegComputerCaptureStream } from './ffmpegCapture';
import { maybePromptForMissingPermission } from './macosProvider';
import { detectImageDimensions, type ComputerProvider } from './provider';

const DEFAULT_IDLE_FLUSH_MS = 15;
const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CAPTURED_STDERR_BYTES = 8_192;
const SIGKILL_FALLBACK_MS = 1_500;

const STREAM_READY_RE = /\bSTREAM_READY\s+width=(\d+)\s+height=(\d+)\s+scale=([0-9]+(?:\.[0-9]+)?)\b/;

function buildMacOSCaptureStreamArgs(
  target: { kind: 'display'; displayId?: string } | { kind: 'window'; windowId?: string },
  quality: { maxSize: number; maxFps: number; bitRateBps: number },
): string[] {
  const args = ['--stream', '--target-kind', target.kind];
  if (target.kind === 'display' && target.displayId) {
    args.push('--display-id', target.displayId);
  }
  if (target.kind === 'window' && target.windowId) {
    args.push('--window-id', target.windowId);
  }
  args.push(
    '--max-size',
    String(quality.maxSize),
    '--fps',
    String(quality.maxFps),
    '--bitrate',
    String(quality.bitRateBps),
  );
  return args;
}

export interface ComputerStreamReadyInfo {
  width: number;
  height: number;
  scale: number;
}

export function parseStreamReadyLine(line: string): ComputerStreamReadyInfo | null {
  const match = STREAM_READY_RE.exec(line);
  if (!match) return null;
  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  const scale = Number.parseFloat(match[3]);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    return null;
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    return null;
  }
  return { width, height, scale };
}

export function formatQualityCommand(spec: ComputerQualityPresetSpec): string {
  return `QUALITY maxSize=${spec.maxSize} fps=${spec.maxFps} bitrate=${spec.bitRateBps}\n`;
}

export type ComputerCaptureStreamEvent =
  | {
      type: 'meta';
      width: number;
      height: number;
      scale: number;
      captureEngine: ComputerCaptureEngine;
      timestampMs: number;
    }
  | {
      type: 'frame';
      codec: 'h264';
      data: Buffer;
      config: boolean;
      keyFrame: boolean;
      timestampMs: number;
      width?: number;
      height?: number;
      scale?: number;
    }
  | {
      type: 'frame';
      codec: 'jpeg';
      data: Buffer;
      timestampMs: number;
      width: number;
      height: number;
      scale: number;
    }
  | {
      type: 'state';
      state: ComputerStreamState;
      codec?: 'h264' | 'jpeg';
      error?: string;
      message?: string;
    }
  | {
      type: 'error';
      error: string;
    }
  | {
      type: 'end';
    };

export type ComputerCaptureStreamListener = (event: ComputerCaptureStreamEvent) => void;

export interface ComputerCaptureStreamHandle {
  readonly targetKey: string;
  readonly target: ComputerStreamTarget;
  readonly codec: 'h264' | 'jpeg';
  readonly captureEngine: ComputerCaptureEngine;
  getQuality(): ComputerStreamQualityPreset;
  start(): Promise<void>;
  stop(): Promise<void> | void;
  setQuality(quality: ComputerStreamQualityPreset): Promise<void> | void;
  requestKeyFrame?(): Promise<void> | void;
  onEvent(listener: ComputerCaptureStreamListener): () => void;
  isRunning?(): boolean;
}

export interface ComputerCaptureJpegFrame {
  data: Buffer;
  width?: number;
  height?: number;
  scale?: number;
  timestampMs?: number;
}

export interface ComputerCaptureFrameRequest {
  quality: ComputerStreamQualityPreset;
  spec: ComputerQualityPresetSpec;
  target: ComputerStreamTarget;
  targetKey: string;
}

export type ComputerCaptureFrameFn = (
  request: ComputerCaptureFrameRequest,
) => Promise<ComputerCaptureJpegFrame | ComputerScreenshot | Buffer | null | undefined>;

export interface ComputerCaptureStreamOptions {
  platform?: NodeJS.Platform;
  target: ComputerStreamTarget;
  targetKey: string;
  quality?: ComputerStreamQualityPreset;
  /** Resolved window id for window targets. */
  windowId?: string;
  /** Resolved app selector for window targets (metadata only). */
  app?: string;
  helperBinaryPath?: string;
  getBinaryPath?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
  spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  now?: () => number;
  /** Force JPEG fallback even on macOS. */
  forceJpeg?: boolean;
  /** Capture callback used by the JPEG fallback stream. */
  captureFrame?: ComputerCaptureFrameFn;
  /** Optional provider used to build the default JPEG capture callback. */
  provider?: ComputerProvider;
  idleFlushMs?: number;
  firstFrameTimeoutMs?: number;
  /** Disable or intercept automatic macOS permission prompts (e.g. exit code 77). */
  autoPromptPermissions?: boolean;
  onMissingPermission?: (permission: 'screenshots') => void | Promise<void>;
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

class BaseCaptureStream implements ComputerCaptureStreamHandle {
  readonly targetKey: string;
  readonly target: ComputerStreamTarget;
  readonly codec: 'h264' | 'jpeg';
  readonly captureEngine: ComputerCaptureEngine;
  protected quality: ComputerStreamQualityPreset;
  protected readonly now: () => number;
  private readonly listeners = new Set<ComputerCaptureStreamListener>();

  constructor(params: {
    target: ComputerStreamTarget;
    targetKey: string;
    quality: ComputerStreamQualityPreset;
    codec: 'h264' | 'jpeg';
    captureEngine: ComputerCaptureEngine;
    now?: () => number;
  }) {
    this.target = params.target;
    this.targetKey = params.targetKey;
    this.quality = params.quality;
    this.codec = params.codec;
    this.captureEngine = params.captureEngine;
    this.now = params.now ?? (() => Date.now());
  }

  getQuality(): ComputerStreamQualityPreset {
    return this.quality;
  }

  onEvent(listener: ComputerCaptureStreamListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected emit(event: ComputerCaptureStreamEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures must never break the capture loop.
      }
    }
  }

  async start(): Promise<void> {
    // Implemented by subclasses.
  }

  async stop(): Promise<void> {
    // Implemented by subclasses.
  }

  async setQuality(_quality: ComputerStreamQualityPreset): Promise<void> {
    // Implemented by subclasses.
  }
}

/**
 * macOS ScreenCaptureKit + VideoToolbox H.264 stream helper wrapper.
 */
export class MacOSComputerCaptureStream extends BaseCaptureStream {
  private readonly options: ComputerCaptureStreamOptions;
  private readonly spawnFn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  private readonly assembler: AnnexBH264StreamAssembler;
  private readonly idleFlushMs: number;
  private readonly firstFrameTimeoutMs: number;
  private child: ChildProcess | null = null;
  private started = false;
  private stopped = false;
  private generation = 0;
  private lastMeta: ComputerStreamReadyInfo | null = null;
  private hasEmittedFrame = false;
  private stderrBuffer = '';
  private stderrLinePending = '';
  private idleFlushTimer: NodeJS.Timeout | null = null;
  private firstFrameTimer: NodeJS.Timeout | null = null;
  private resolvedBinaryPath: string | null = null;
  private readonly pendingStartWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(options: ComputerCaptureStreamOptions) {
    const quality = options.quality ?? 'smooth';
    super({
      target: options.target,
      targetKey: options.targetKey,
      quality,
      codec: 'h264',
      captureEngine: 'screenCaptureKit',
      now: options.now,
    });
    this.options = options;
    this.spawnFn = options.spawnFn ?? spawn;
    this.assembler = new AnnexBH264StreamAssembler();
    this.idleFlushMs = options.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS;
    this.firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS;
  }

  isRunning(): boolean {
    return this.started && !this.stopped;
  }

  private getStreamArgs(): string[] {
    const spec = getComputerQualitySpec(this.quality);
    const target =
      this.target.kind === 'window'
        ? {
            kind: 'window' as const,
            ...(this.options.windowId
              ? { windowId: this.options.windowId }
              : this.target.windowId
                ? { windowId: this.target.windowId }
                : {}),
          }
        : {
            kind: 'display' as const,
            ...(this.target.displayId ? { displayId: this.target.displayId } : {}),
          };
    return buildMacOSCaptureStreamArgs(target, spec);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.stopped = false;
    this.started = true;
    this.generation += 1;
    const gen = this.generation;
    this.hasEmittedFrame = false;
    this.lastMeta = null;
    this.assembler.reset();
    this.emit({ type: 'state', state: 'starting', codec: 'h264' });

    let binaryPath: string | undefined = this.options.helperBinaryPath;
    if (!binaryPath && this.options.getBinaryPath) {
      try {
        binaryPath = await this.options.getBinaryPath();
      } catch (error) {
        this.failStart(gen, errorMessage(error));
        return;
      }
    }
    if (this.stopped || gen !== this.generation) return;
    if (!binaryPath) {
      this.failStart(
        gen,
        'macOS H.264 capture requires the Happy Next Computer Use helper binary.',
      );
      return;
    }
    this.resolvedBinaryPath = binaryPath;
    this.spawnHelper(gen, binaryPath);
  }

  private failStart(gen: number, reason: string): void {
    if (gen !== this.generation || this.stopped) return;
    this.started = false;
    this.emit({ type: 'error', error: reason });
    this.emit({ type: 'state', state: 'error', codec: 'h264', error: reason });
  }

  private spawnHelper(gen: number, binaryPath: string): void {
    const args = this.getStreamArgs();
    let child: ChildProcess;
    try {
      child = this.spawnFn(binaryPath, args, {
        env: this.options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.failStart(gen, `Failed to spawn macOS stream helper: ${errorMessage(error)}`);
      return;
    }
    this.child = child;
    this.stderrBuffer = '';
    this.stderrLinePending = '';
    let settled = false;
    child.stdin?.on('error', () => {});

    this.clearFirstFrameTimer();
    if (this.firstFrameTimeoutMs > 0) {
      this.firstFrameTimer = setTimeout(() => {
        this.firstFrameTimer = null;
        if (this.isStale(gen) || this.child !== child || this.hasEmittedFrame) return;
        settled = true;
        this.killChild(child);
        this.failStart(gen, `macOS stream helper produced no H.264 frames within ${this.firstFrameTimeoutMs}ms.`);
      }, this.firstFrameTimeoutMs);
      this.firstFrameTimer.unref?.();
    }

    const emitPacket = (packet: AnnexBH264Packet): void => {
      if (this.isStale(gen) || this.child !== child) return;
      if (packet.config) {
        const spsDims = parseH264SpsPictureSize(packet.data);
        if (spsDims) {
          this.emitMetaIfChanged({
            width: spsDims.width,
            height: spsDims.height,
            scale: this.lastMeta?.scale ?? 1,
          });
        }
      }
      this.hasEmittedFrame = true;
      this.clearFirstFrameTimer();
      this.emit({
        type: 'frame',
        codec: 'h264',
        data: packet.data,
        config: packet.config,
        keyFrame: packet.keyFrame,
        timestampMs: this.now(),
        ...(this.lastMeta
          ? {
              width: this.lastMeta.width,
              height: this.lastMeta.height,
              scale: this.lastMeta.scale,
            }
          : {}),
      });
      if (!packet.config) {
        this.emit({ type: 'state', state: 'live', codec: 'h264' });
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.isStale(gen) || this.child !== child) return;
      this.clearIdleFlushTimer();
      const packets = this.assembler.push(chunk);
      for (const packet of packets) emitPacket(packet);
      if (this.assembler.hasPending() && this.idleFlushMs > 0) {
        this.idleFlushTimer = setTimeout(() => {
          this.idleFlushTimer = null;
          if (this.isStale(gen) || this.child !== child) return;
          const flushed = this.assembler.flushTrailingVcl();
          for (const packet of flushed) emitPacket(packet);
        }, this.idleFlushMs);
        this.idleFlushTimer.unref?.();
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.isStale(gen) || this.child !== child) return;
      const text = chunk.toString('utf8');
      if (this.stderrBuffer.length < DEFAULT_MAX_CAPTURED_STDERR_BYTES) {
        this.stderrBuffer += text;
        if (this.stderrBuffer.length > DEFAULT_MAX_CAPTURED_STDERR_BYTES) {
          this.stderrBuffer = this.stderrBuffer.slice(-DEFAULT_MAX_CAPTURED_STDERR_BYTES);
        }
      }
      this.stderrLinePending += text;
      const lines = this.stderrLinePending.split(/\r?\n/);
      this.stderrLinePending = lines.pop() ?? '';
      for (const line of lines) {
        const ready = parseStreamReadyLine(line);
        if (ready) {
          this.emitMetaIfChanged(ready);
        }
        if (/^STREAM_ERROR\b/i.test(line.trim())) {
          this.emit({ type: 'error', error: line.trim() });
        }
      }
    });

    child.on('error', (error: Error) => {
      if (settled || this.isStale(gen) || this.child !== child) return;
      settled = true;
      this.killChild(child);
      this.emit({ type: 'error', error: `macOS stream helper error: ${error.message}` });
      this.emit({ type: 'state', state: 'error', codec: 'h264', error: error.message });
    });

    child.on('exit', (code, signal) => {
      if (settled || this.isStale(gen) || this.child !== child) return;
      settled = true;
      this.clearIdleFlushTimer();
      this.clearFirstFrameTimer();
      this.child = null;
      if (this.stderrLinePending.trim()) {
        const ready = parseStreamReadyLine(this.stderrLinePending);
        if (ready) this.emitMetaIfChanged(ready);
      }
      if (code === 77 && this.options.autoPromptPermissions !== false) {
        try {
          if (this.options.onMissingPermission) {
            void Promise.resolve(this.options.onMissingPermission('screenshots')).catch(() => {});
          } else {
            void maybePromptForMissingPermission('screenshots', {
              platform: this.options.platform ?? 'darwin',
              env: this.options.env,
              binaryPath: this.resolvedBinaryPath ?? undefined,
              now: this.options.now,
            });
          }
        } catch {
          // Never block or override the stream exit error.
        }
      }
      if (this.hasEmittedFrame) {
        for (const packet of this.assembler.flush()) emitPacket(packet);
        const detail = this.stderrBuffer.trim();
        const message = `macOS stream helper exited unexpectedly (${signal ? `signal ${signal}` : `code ${String(code)}`})${detail ? `: ${detail}` : ''}`;
        this.emit({ type: 'state', state: 'reconnecting', codec: 'h264', error: message });
        this.emit({ type: 'end' });
      } else {
        this.failStart(
          gen,
          `macOS stream helper exited before producing frames (${signal ? `signal ${signal}` : `code ${String(code)}`})${this.stderrBuffer.trim() ? `: ${this.stderrBuffer.trim()}` : ''}`,
        );
      }
    });
  }

  private emitMetaIfChanged(meta: ComputerStreamReadyInfo): void {
    if (
      this.lastMeta &&
      this.lastMeta.width === meta.width &&
      this.lastMeta.height === meta.height &&
      this.lastMeta.scale === meta.scale
    ) {
      return;
    }
    this.lastMeta = { ...meta };
    this.emit({
      type: 'meta',
      width: meta.width,
      height: meta.height,
      scale: meta.scale,
      captureEngine: 'screenCaptureKit',
      timestampMs: this.now(),
    });
  }

  async setQuality(quality: ComputerStreamQualityPreset): Promise<void> {
    if (this.quality === quality) return;
    this.quality = quality;
    const spec = getComputerQualitySpec(quality);
    const command = formatQualityCommand(spec);
    const child = this.child;
    if (child && child.stdin && child.stdin.writable) {
      try {
        child.stdin.write(command);
        return;
      } catch {
        // Fall through to a controlled restart below.
      }
    }
    if (this.started && !this.stopped && this.resolvedBinaryPath) {
      const gens = ++this.generation;
      this.killChild(child);
      this.child = null;
      this.assembler.reset();
      this.lastMeta = null;
      this.hasEmittedFrame = false;
      this.spawnHelper(gens, this.resolvedBinaryPath);
    }
  }

  requestKeyFrame(): void {
    const child = this.child;
    if (child && child.stdin && child.stdin.writable) {
      try {
        child.stdin.write('KEYFRAME\n');
      } catch {
        // Ignore broken pipe; lifecycle handlers handle child exit.
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.generation += 1;
    this.clearIdleFlushTimer();
    this.clearFirstFrameTimer();
    const child = this.child;
    this.child = null;
    if (child) this.killChild(child);
    this.assembler.reset();
    this.lastMeta = null;
  }

  private isStale(gen: number): boolean {
    return this.stopped || !this.started || gen !== this.generation;
  }

  private clearIdleFlushTimer(): void {
    if (this.idleFlushTimer) {
      clearTimeout(this.idleFlushTimer);
      this.idleFlushTimer = null;
    }
  }

  private clearFirstFrameTimer(): void {
    if (this.firstFrameTimer) {
      clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }
  }

  private killChild(child: ChildProcess | null): void {
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }, SIGKILL_FALLBACK_MS);
      killTimer.unref?.();
      child.once('exit', () => clearTimeout(killTimer));
    }
  }
}

/**
 * Timer-driven JPEG capture fallback used on Windows/Linux (and when macOS
 * ScreenCaptureKit streaming is unavailable).
 */
export class JpegComputerCaptureStream extends BaseCaptureStream {
  private readonly options: ComputerCaptureStreamOptions;
  private readonly captureFrame: ComputerCaptureFrameFn;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private inFlight = false;
  private frameCount = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private lastScale = 1;
  private lastCaptureAt = 0;
  private lastError: string | null = null;
  private lastFrameData: Buffer | null = null;
  private forceNextEmit = true;
  private readonly usedProviderFallback: boolean;

  constructor(options: ComputerCaptureStreamOptions) {
    const quality = options.quality ?? 'smooth';
    const platform = options.platform ?? process.platform;
    super({
      target: options.target,
      targetKey: options.targetKey,
      quality,
      codec: 'jpeg',
      captureEngine: platform === 'win32' ? 'gdi' : platform === 'linux' ? 'x11' : 'cgWindowList',
      now: options.now,
    });
    this.options = options;
    if (options.captureFrame) {
      this.captureFrame = options.captureFrame;
      this.usedProviderFallback = false;
    } else if (options.provider) {
      const provider = options.provider;
      this.captureFrame = async (request) => {
        const windowId = options.target.kind === 'window' ? (options.windowId ?? options.target.windowId) : undefined;
        if (options.target.kind === 'window' && !options.target.app) {
          return null;
        }
        const result = await provider.snapshot({
          ...(options.target.kind === 'window' ? { app: options.target.app } : {}),
          ...(windowId ? { windowId } : {}),
          screenshot: {
            include: true,
            format: 'jpeg' as const,
            includeData: true,
            ...(request.spec.maxSize > 0 ? { maxEdge: request.spec.maxSize } : {}),
          },
          screenshotJpegQuality: request.spec.jpegQuality,
        });
        const screenshot = result.snapshot.screenshot;
        if (!screenshot?.dataBase64) return null;
        return {
          data: Buffer.from(screenshot.dataBase64, 'base64'),
          width: screenshot.width,
          height: screenshot.height,
          scale: screenshot.scale,
          timestampMs: result.snapshot.capturedAt,
        };
      };
      this.usedProviderFallback = true;
    } else {
      this.captureFrame = async () => null;
      this.usedProviderFallback = false;
    }
  }

  isRunning(): boolean {
    return this.running && !this.stopped;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.stopped = false;
    this.running = true;
    this.frameCount = 0;
    this.lastError = null;
    this.lastFrameData = null;
    this.forceNextEmit = true;
    this.emit({ type: 'state', state: 'starting', codec: 'jpeg' });
    if (this.usedProviderFallback && !this.options.provider) {
      this.running = false;
      this.emit({ type: 'error', error: 'No JPEG capture source is configured.' });
      this.emit({ type: 'state', state: 'error', codec: 'jpeg', error: 'No JPEG capture source is configured.' });
      return;
    }
    await this.captureOnce();
    if (this.stopped) return;
    this.scheduleNext();
  }

  async setQuality(quality: ComputerStreamQualityPreset): Promise<void> {
    if (this.quality === quality) return;
    this.quality = quality;
    this.forceNextEmit = true;
    if (this.running && !this.stopped) {
      // Apply the new FPS cadence on the next tick; also refresh immediately so
      // viewers see the new resolution/quality without waiting a full period.
      this.clearTimer();
      await this.captureOnce();
      if (!this.stopped) this.scheduleNext();
    }
  }

  async requestKeyFrame(): Promise<void> {
    this.forceNextEmit = true;
    if (this.running && !this.stopped && !this.inFlight) {
      this.clearTimer();
      await this.captureOnce();
      if (!this.stopped) this.scheduleNext();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    this.lastFrameData = null;
    this.forceNextEmit = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(): void {
    this.clearTimer();
    if (this.stopped || !this.running) return;
    const spec = getComputerQualitySpec(this.quality);
    const interval = Math.max(1, Math.round(1000 / Math.max(1, spec.maxFps)));
    const elapsed = Math.max(0, this.now() - this.lastCaptureAt);
    const delay = Math.max(0, interval - elapsed);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.captureOnce().finally(() => {
        if (!this.stopped) this.scheduleNext();
      });
    }, delay);
    this.timer.unref?.();
  }

  private async captureOnce(): Promise<void> {
    if (this.stopped || this.inFlight) return;
    this.inFlight = true;
    this.lastCaptureAt = this.now();
    try {
      const spec = getComputerQualitySpec(this.quality);
      const shot = await this.captureFrame({
        quality: this.quality,
        spec,
        target: this.target,
        targetKey: this.targetKey,
      });
      if (this.stopped) return;
      const frame = normalizeCapturedFrame(shot, this.now());
      if (!frame) {
        const message = 'JPEG capture returned no image data';
        if (this.lastError !== message) {
          this.lastError = message;
          this.emit({ type: 'error', error: message });
        }
        return;
      }
      const dims = detectImageDimensions(frame.data);
      const width = positiveInt(frame.width) ?? dims?.width ?? this.lastWidth;
      const height = positiveInt(frame.height) ?? dims?.height ?? this.lastHeight;
      const scale = typeof frame.scale === 'number' && frame.scale > 0 ? frame.scale : this.lastScale;
      if (width <= 0 || height <= 0) {
        const message = 'JPEG capture returned an image with unknown dimensions';
        this.lastError = message;
        this.emit({ type: 'error', error: message });
        return;
      }
      const dimensionsChanged = width !== this.lastWidth || height !== this.lastHeight;
      const isDuplicateFrame =
        !this.forceNextEmit &&
        !dimensionsChanged &&
        this.lastFrameData !== null &&
        this.lastFrameData.equals(frame.data);
      this.lastError = null;
      if (isDuplicateFrame) {
        return;
      }
      this.forceNextEmit = false;
      this.lastFrameData = frame.data;
      this.lastWidth = width;
      this.lastHeight = height;
      this.lastScale = scale;
      this.frameCount += 1;
      if (this.frameCount === 1 || dimensionsChanged) {
        this.emit({
          type: 'meta',
          width,
          height,
          scale,
          captureEngine: this.captureEngine,
          timestampMs: this.now(),
        });
      }
      this.emit({
        type: 'frame',
        codec: 'jpeg',
        data: frame.data,
        timestampMs: frame.timestampMs ?? this.now(),
        width,
        height,
        scale,
      });
      if (this.frameCount === 1) {
        this.emit({ type: 'state', state: 'live', codec: 'jpeg' });
      }
    } catch (error) {
      if (!this.stopped) {
        const message = errorMessage(error);
        if (this.lastError !== message) {
          this.lastError = message;
          this.emit({ type: 'error', error: message });
          this.emit({ type: 'state', state: 'error', codec: 'jpeg', error: message });
        }
      }
    } finally {
      this.inFlight = false;
    }
  }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.round(value)
    : undefined;
}

function normalizeCapturedFrame(
  value: ComputerCaptureJpegFrame | ComputerScreenshot | Buffer | null | undefined,
  now: number,
): { data: Buffer; width?: number; height?: number; scale?: number; timestampMs?: number } | null {
  if (!value) return null;
  if (Buffer.isBuffer(value)) {
    return { data: value, timestampMs: now };
  }
  if ('dataBase64' in value) {
    if (!value.dataBase64) return null;
    return {
      data: Buffer.from(value.dataBase64, 'base64'),
      width: value.width,
      height: value.height,
      scale: value.scale,
      timestampMs: value.capturedAt ?? now,
    };
  }
  if ('data' in value && Buffer.isBuffer(value.data)) {
    return {
      data: value.data,
      width: value.width,
      height: value.height,
      scale: value.scale,
      timestampMs: value.timestampMs ?? now,
    };
  }
  return null;
}

export function createComputerCaptureStream(
  options: ComputerCaptureStreamOptions,
): ComputerCaptureStreamHandle {
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin' && options.forceJpeg !== true) {
    return new MacOSComputerCaptureStream(options);
  }
  if (
    (platform === 'win32' || platform === 'linux') &&
    options.forceJpeg !== true &&
    options.target.kind === 'display'
  ) {
    return new FfmpegComputerCaptureStream(options);
  }
  return new JpegComputerCaptureStream(options);
}

export function waitForCaptureStart(handle: ComputerCaptureStreamHandle): Promise<void> | void {
  const result = handle.start();
  return isPromiseLike(result) ? result : undefined;
}
