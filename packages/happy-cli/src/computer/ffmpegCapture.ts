/**
 * Realtime H.264 desktop capture for Windows and Linux via `ffmpeg`.
 *
 * - Windows: attempts DXGI Desktop Duplication (`ddagrab`) and falls back to
 *   `gdigrab`, automatically probing hardware H.264 encoders (`h264_nvenc`,
 *   `h264_qsv`, `h264_amf`, `h264_mf`) before falling back to `libx264`
 *   (`ultrafast` + `zerolatency`).
 * - Linux: captures X11 (`x11grab`) with automatic hardware encoder detection
 *   (`h264_nvenc`, `h264_vaapi`, `h264_qsv` when matching GPU device nodes
 *   exist) and `libx264` fallback.
 * - Zero-crash fallback: if `ffmpeg` is missing or every capture/encoder
 *   combination fails before producing a frame, seamlessly delegates to
 *   `JpegComputerCaptureStream` so the viewer still receives live frames.
 */

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync as fsExistsSync, readdirSync as fsReaddirSync } from 'node:fs';
import { join } from 'node:path';
import {
  getComputerQualitySpec,
  type ComputerCaptureEngine,
  type ComputerQualityPresetSpec,
  type ComputerStreamQualityPreset,
  type ComputerStreamTarget,
} from 'happy-wire';
import { parseH264SpsPictureSize } from '@/emulator/android/h264Sps';
import {
  AnnexBH264StreamAssembler,
  type AnnexBH264Packet,
} from '@/emulator/ios/ffmpeg-transcoder';
import { errorMessage } from './errors';
import type {
  ComputerCaptureStreamEvent,
  ComputerCaptureStreamHandle,
  ComputerCaptureStreamListener,
  ComputerCaptureStreamOptions,
} from './captureStream';

export type ComputerFfmpegEncoder =
  | 'h264_nvenc'
  | 'h264_qsv'
  | 'h264_amf'
  | 'h264_mf'
  | 'h264_vaapi'
  | 'libx264';

export type ComputerFfmpegCaptureMethod = 'ddagrab' | 'gdigrab' | 'x11grab';

export interface ComputerFfmpegCapabilities {
  available: boolean;
  path?: string;
  encoders: ComputerFfmpegEncoder[];
  preferredEncoder: ComputerFfmpegEncoder | null;
  hasDdagrab: boolean;
  hasGdigrab: boolean;
  hasX11grab: boolean;
}

export type ComputerFfmpegExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface ProbeComputerFfmpegOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFileFn?: ComputerFfmpegExecFileFn;
  existsSync?: (path: string) => boolean;
  bypassCache?: boolean;
}

export interface FfmpegCaptureCandidate {
  captureMethod: ComputerFfmpegCaptureMethod;
  encoder: ComputerFfmpegEncoder;
  captureEngine: ComputerCaptureEngine;
}

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_IDLE_FLUSH_MS = 15;
const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 6_000;
const SIGKILL_FALLBACK_MS = 1_500;
const MAX_CAPTURED_STDERR_BYTES = 4_096;

const WINDOWS_ENCODER_ORDER: readonly ComputerFfmpegEncoder[] = [
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
  'h264_mf',
  'libx264',
];

const LINUX_ENCODER_ORDER: readonly ComputerFfmpegEncoder[] = [
  'h264_nvenc',
  'h264_vaapi',
  'h264_qsv',
  'libx264',
];

const cachedCapabilitiesByPlatform = new Map<string, ComputerFfmpegCapabilities>();

export function clearComputerFfmpegCapabilitiesCache(): void {
  cachedCapabilitiesByPlatform.clear();
}

function defaultExecFileFn(
  file: string,
  args: readonly string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeout,
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
        encoding: 'utf8',
        env: options.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        });
      },
    );
  });
}

function resolveFfmpegCandidatePaths(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (path: string) => boolean,
): string[] {
  const candidates: string[] = [];
  const pushUnique = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };

  pushUnique(env.HAPPY_COMPUTER_FFMPEG_PATH);
  pushUnique(env.FFMPEG_PATH);
  pushUnique(platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (platform === 'win32') {
    pushUnique('ffmpeg');
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      const wingetLink = join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe');
      if (existsSync(wingetLink)) pushUnique(wingetLink);
      // Portable WinGet packages (such as Gyan.FFmpeg) place ffmpeg.exe under
      // `%LOCALAPPDATA%\Microsoft\WinGet\Packages\<pkg>\<ver>\bin\ffmpeg.exe`
      // and update registry PATH, which long-lived daemons do not inherit until reboot/re-login.
      const wingetPackagesDir = join(localAppData, 'Microsoft', 'WinGet', 'Packages');
      if (existsSync(wingetPackagesDir)) {
        try {
          for (const pkgName of fsReaddirSync(wingetPackagesDir)) {
            if (!/ffmpeg/i.test(pkgName)) continue;
            const pkgDir = join(wingetPackagesDir, pkgName);
            const directBin = join(pkgDir, 'bin', 'ffmpeg.exe');
            if (existsSync(directBin)) pushUnique(directBin);
            try {
              for (const sub of fsReaddirSync(pkgDir)) {
                const nestedBin = join(pkgDir, sub, 'bin', 'ffmpeg.exe');
                if (existsSync(nestedBin)) pushUnique(nestedBin);
              }
            } catch {
              // Ignore unreadable subdirectories.
            }
          }
        } catch {
          // Ignore unreadable WinGet packages directory.
        }
      }
    }
    const commonWinPaths = [
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    ];
    for (const p of commonWinPaths) {
      if (existsSync(p)) pushUnique(p);
    }
  } else if (platform === 'linux') {
    const commonLinuxPaths = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/snap/bin/ffmpeg'];
    for (const p of commonLinuxPaths) {
      if (existsSync(p)) pushUnique(p);
    }
  }
  return candidates;
}

function parseAvailableEncoders(
  output: string,
  platform: NodeJS.Platform,
  existsSync: (path: string) => boolean,
): ComputerFfmpegEncoder[] {
  const order = platform === 'win32' ? WINDOWS_ENCODER_ORDER : LINUX_ENCODER_ORDER;
  const found: ComputerFfmpegEncoder[] = [];
  for (const encoder of order) {
    const re = new RegExp(`(?:^|\\s)${encoder}(?:\\s|$)`, 'm');
    if (!re.test(output)) continue;
    // On Linux, avoid wasting startup attempts on hardware encoders when their
    // kernel device nodes do not exist (e.g. headless VMs / Xvfb).
    if (platform === 'linux') {
      if (encoder === 'h264_nvenc' && !existsSync('/dev/nvidia0')) continue;
      if ((encoder === 'h264_vaapi' || encoder === 'h264_qsv') && !existsSync('/dev/dri/renderD128')) {
        continue;
      }
    }
    found.push(encoder);
  }
  return found;
}

export async function probeComputerFfmpegCapabilities(
  options: ProbeComputerFfmpegOptions = {},
): Promise<ComputerFfmpegCapabilities> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execFileFn = options.execFileFn ?? defaultExecFileFn;
  const existsSync = options.existsSync ?? fsExistsSync;
  const useDefaultCache =
    !options.bypassCache &&
    !options.execFileFn &&
    !options.existsSync &&
    !options.env;

  const cacheKey = `${platform}`;
  if (useDefaultCache) {
    const cached = cachedCapabilitiesByPlatform.get(cacheKey);
    if (cached) return cached;
  }

  const unavailable: ComputerFfmpegCapabilities = {
    available: false,
    encoders: [],
    preferredEncoder: null,
    hasDdagrab: false,
    hasGdigrab: false,
    hasX11grab: false,
  };

  if (platform !== 'win32' && platform !== 'linux') {
    return unavailable;
  }

  const candidates = resolveFfmpegCandidatePaths(platform, env, existsSync);
  let resolvedPath: string | null = null;
  let encodersOutput = '';

  for (const candidate of candidates) {
    try {
      const result = await execFileFn(candidate, ['-hide_banner', '-encoders'], {
        timeout: PROBE_TIMEOUT_MS,
        env,
      });
      resolvedPath = candidate;
      encodersOutput = `${result.stdout}\n${result.stderr}`;
      break;
    } catch {
      // Try next candidate path.
    }
  }

  if (!resolvedPath) {
    if (useDefaultCache) cachedCapabilitiesByPlatform.set(cacheKey, unavailable);
    return unavailable;
  }

  const encoders = parseAvailableEncoders(encodersOutput, platform, existsSync);
  let hasDdagrab = false;
  let hasGdigrab = platform === 'win32';
  let hasX11grab = platform === 'linux';

  if (platform === 'win32') {
    try {
      const filtersResult = await execFileFn(resolvedPath, ['-hide_banner', '-filters'], {
        timeout: PROBE_TIMEOUT_MS,
        env,
      });
      const combined = `${filtersResult.stdout}\n${filtersResult.stderr}`;
      hasDdagrab = /(?:^|\s)ddagrab(?:\s|$)/m.test(combined);
    } catch {
      hasDdagrab = false;
    }
    try {
      const devicesResult = await execFileFn(resolvedPath, ['-hide_banner', '-devices'], {
        timeout: PROBE_TIMEOUT_MS,
        env,
      });
      const combined = `${devicesResult.stdout}\n${devicesResult.stderr}`;
      hasGdigrab = /(?:^|\s)gdigrab(?:\s|$)/m.test(combined);
    } catch {
      hasGdigrab = true;
    }
  } else if (platform === 'linux') {
    try {
      const devicesResult = await execFileFn(resolvedPath, ['-hide_banner', '-devices'], {
        timeout: PROBE_TIMEOUT_MS,
        env,
      });
      const combined = `${devicesResult.stdout}\n${devicesResult.stderr}`;
      hasX11grab = /(?:^|\s)x11grab(?:\s|$)/m.test(combined);
    } catch {
      hasX11grab = true;
    }
  }

  const capabilities: ComputerFfmpegCapabilities = {
    available: true,
    path: resolvedPath,
    encoders,
    preferredEncoder: encoders[0] ?? null,
    hasDdagrab,
    hasGdigrab,
    hasX11grab,
  };
  if (useDefaultCache) {
    cachedCapabilitiesByPlatform.set(cacheKey, capabilities);
  }
  return capabilities;
}

export function buildFfmpegCaptureCandidates(
  platform: NodeJS.Platform,
  caps: ComputerFfmpegCapabilities,
): FfmpegCaptureCandidate[] {
  if (!caps.available || caps.encoders.length === 0) return [];
  const candidates: FfmpegCaptureCandidate[] = [];

  if (platform === 'win32') {
    if (caps.hasDdagrab) {
      // Try DXGI Desktop Duplication first with the top encoder (and libx264 if different).
      const top = caps.encoders[0];
      candidates.push({ captureMethod: 'ddagrab', encoder: top, captureEngine: 'dxgi' });
      if (top !== 'libx264' && caps.encoders.includes('libx264')) {
        candidates.push({ captureMethod: 'ddagrab', encoder: 'libx264', captureEngine: 'dxgi' });
      }
    }
    if (caps.hasGdigrab) {
      for (const encoder of caps.encoders) {
        candidates.push({ captureMethod: 'gdigrab', encoder, captureEngine: 'gdi' });
      }
    }
  } else if (platform === 'linux' && caps.hasX11grab) {
    for (const encoder of caps.encoders) {
      candidates.push({ captureMethod: 'x11grab', encoder, captureEngine: 'x11' });
    }
  }

  return candidates;
}

function buildScaleFilter(maxSize: number): string {
  if (maxSize > 0) {
    return `scale='if(gt(iw,ih),min(iw,${maxSize}),-2)':'if(gt(iw,ih),-2,min(ih,${maxSize}))',scale=trunc(iw/2)*2:trunc(ih/2)*2`;
  }
  return 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
}

function buildEncoderArgs(
  encoder: ComputerFfmpegEncoder,
  spec: ComputerQualityPresetSpec,
): string[] {
  const gop = Math.max(1, spec.maxFps * 5);
  const maxRate = Math.round(spec.bitRateBps * 1.5);
  const bufSize = Math.round(spec.bitRateBps * 2);

  switch (encoder) {
    case 'h264_nvenc':
      return [
        '-c:v',
        'h264_nvenc',
        '-preset',
        'p1',
        '-tune',
        'ull',
        '-profile:v',
        'baseline',
        '-bf',
        '0',
        '-g',
        String(gop),
        '-b:v',
        String(spec.bitRateBps),
        '-maxrate',
        String(maxRate),
        '-bufsize',
        String(bufSize),
      ];
    case 'h264_qsv':
      return [
        '-c:v',
        'h264_qsv',
        '-preset',
        'veryfast',
        '-profile:v',
        'baseline',
        '-bf',
        '0',
        '-g',
        String(gop),
        '-b:v',
        String(spec.bitRateBps),
      ];
    case 'h264_amf':
      return [
        '-c:v',
        'h264_amf',
        '-usage',
        'ultralowlatency',
        '-profile:v',
        'baseline',
        '-bf',
        '0',
        '-g',
        String(gop),
        '-b:v',
        String(spec.bitRateBps),
      ];
    case 'h264_mf':
      return [
        '-c:v',
        'h264_mf',
        '-bf',
        '0',
        '-g',
        String(gop),
        '-b:v',
        String(spec.bitRateBps),
      ];
    case 'h264_vaapi':
      return [
        '-c:v',
        'h264_vaapi',
        '-bf',
        '0',
        '-g',
        String(gop),
        '-b:v',
        String(spec.bitRateBps),
      ];
    case 'libx264':
    default: {
      // Use VBV-capped CRF instead of ABR (-b:v) so static desktop scenes drop to near-zero
      // bitrate (~50 kbps) while active scrolling/motion scales up to the tier's bitrate ceiling.
      const crf =
        spec.preset === 'smooth'
          ? 28
          : spec.preset === 'standard'
            ? 25
            : spec.preset === 'hd'
              ? 23
              : spec.preset === 'hd60'
                ? 21
                : 19;
      return [
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-profile:v',
        'baseline',
        '-bf',
        '0',
        '-g',
        String(gop),
        '-keyint_min',
        String(spec.maxFps),
        '-x264-params',
        'repeat-headers=1:annexb=1:sliced-threads=0:slices=1',
        '-crf',
        String(crf),
        '-maxrate',
        String(maxRate),
        '-bufsize',
        String(bufSize),
      ];
    }
  }
}

export function buildFfmpegStreamArgs(params: {
  candidate: FfmpegCaptureCandidate;
  spec: ComputerQualityPresetSpec;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const { candidate, spec } = params;
  const env = params.env ?? process.env;
  const scaleFilter = buildScaleFilter(spec.maxSize);
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-nostdin'];

  if (candidate.encoder === 'h264_vaapi') {
    args.push('-vaapi_device', '/dev/dri/renderD128');
  }

  if (candidate.captureMethod === 'ddagrab') {
    args.push(
      '-init_hw_device',
      'd3d11va=dda',
      '-filter_hw_device',
      'dda',
      '-f',
      'lavfi',
      '-i',
      `ddagrab=framerate=${spec.maxFps}:draw_mouse=1`,
      '-vf',
      `hwdownload,format=bgra,${scaleFilter},format=yuv420p`,
    );
  } else if (candidate.captureMethod === 'gdigrab') {
    args.push(
      '-f',
      'gdigrab',
      '-framerate',
      String(spec.maxFps),
      '-draw_mouse',
      '1',
      '-i',
      'desktop',
      '-vf',
      `${scaleFilter},format=yuv420p`,
    );
  } else {
    const display = env.DISPLAY?.trim() || ':0';
    args.push(
      '-f',
      'x11grab',
      '-framerate',
      String(spec.maxFps),
      '-draw_mouse',
      '1',
      '-i',
      display,
    );
    if (candidate.encoder === 'h264_vaapi') {
      args.push('-vf', `${scaleFilter},format=nv12,hwupload`);
    } else {
      args.push('-vf', `${scaleFilter},format=yuv420p`);
    }
  }

  args.push(...buildEncoderArgs(candidate.encoder, spec));
  args.push('-an', '-sn', '-dn', '-f', 'h264', 'pipe:1');
  return args;
}

const WINDOWS_KEEP_AWAKE_SCRIPT = [
  "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class HappyWinPower { [DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f); }'",
  '[void][HappyWinPower]::SetThreadExecutionState([uint32]0x00000003)',
  '[void][HappyWinPower]::SetThreadExecutionState([uint32]0x80000003)',
  'try { [void][Console]::In.ReadLine() } finally { [void][HappyWinPower]::SetThreadExecutionState([uint32]0x80000000) }',
].join('; ');

function startWindowsDisplaySleepGuard(): ChildProcess | null {
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WINDOWS_KEEP_AWAKE_SCRIPT],
      {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      },
    );
    child.on('error', () => {
      // Best-effort only.
    });
    return child;
  } catch {
    return null;
  }
}

export interface FfmpegComputerCaptureStreamOptions extends ComputerCaptureStreamOptions {
  ffmpegCapabilities?: ComputerFfmpegCapabilities;
  probeFfmpeg?: () => Promise<ComputerFfmpegCapabilities>;
  createFallbackStream?: (options: ComputerCaptureStreamOptions) => ComputerCaptureStreamHandle;
}

/**
 * Windows/Linux H.264 realtime capture stream backed by `ffmpeg` with
 * automatic encoder/capture degradation and seamless JPEG fallback.
 */
export class FfmpegComputerCaptureStream implements ComputerCaptureStreamHandle {
  readonly targetKey: string;
  readonly target: ComputerStreamTarget;

  private readonly options: FfmpegComputerCaptureStreamOptions;
  private readonly platform: NodeJS.Platform;
  private readonly spawnFn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  private readonly now: () => number;
  private readonly assembler: AnnexBH264StreamAssembler;
  private readonly idleFlushMs: number;
  private readonly firstFrameTimeoutMs: number;
  private readonly listeners = new Set<ComputerCaptureStreamListener>();

  private quality: ComputerStreamQualityPreset;
  private activeCodec: 'h264' | 'jpeg' = 'h264';
  private activeEngine: ComputerCaptureEngine;
  private started = false;
  private stopped = false;
  private generation = 0;

  private ffmpegPath: string | null = null;
  private candidates: FfmpegCaptureCandidate[] = [];
  private candidateIndex = 0;
  private failedCandidateKeys = new Set<string>();
  private workingCandidate: FfmpegCaptureCandidate | null = null;

  private child: ChildProcess | null = null;
  private hasEmittedFrame = false;
  private lastMeta: { width: number; height: number; scale: number } | null = null;
  private stderrBuffer = '';
  private idleFlushTimer: NodeJS.Timeout | null = null;
  private firstFrameTimer: NodeJS.Timeout | null = null;

  private fallbackHandle: ComputerCaptureStreamHandle | null = null;
  private unsubscribeFallback: (() => void) | null = null;
  private winSleepGuard: ChildProcess | null = null;

  constructor(options: FfmpegComputerCaptureStreamOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.targetKey = options.targetKey;
    this.target = options.target;
    this.quality = options.quality ?? 'smooth';
    this.activeEngine = this.platform === 'win32' ? 'gdi' : 'x11';
    this.spawnFn = options.spawnFn ?? spawn;
    this.now = options.now ?? (() => Date.now());
    this.assembler = new AnnexBH264StreamAssembler();
    this.idleFlushMs = options.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS;
    this.firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? DEFAULT_FIRST_FRAME_TIMEOUT_MS;
  }

  get codec(): 'h264' | 'jpeg' {
    return this.activeCodec;
  }

  get captureEngine(): ComputerCaptureEngine {
    return this.activeEngine;
  }

  getQuality(): ComputerStreamQualityPreset {
    return this.quality;
  }

  isRunning(): boolean {
    if (this.fallbackHandle?.isRunning) {
      return this.fallbackHandle.isRunning();
    }
    return this.started && !this.stopped;
  }

  onEvent(listener: ComputerCaptureStreamListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ComputerCaptureStreamEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.stopped = false;
    this.started = true;
    this.generation += 1;
    const gen = this.generation;
    this.hasEmittedFrame = false;
    this.lastMeta = null;
    this.failedCandidateKeys.clear();
    this.workingCandidate = null;
    this.activeCodec = 'h264';
    this.assembler.reset();
    this.ensureWinSleepGuard();
    this.emit({ type: 'state', state: 'starting', codec: 'h264' });

    let caps: ComputerFfmpegCapabilities;
    try {
      if (this.options.ffmpegCapabilities) {
        caps = this.options.ffmpegCapabilities;
      } else if (this.options.probeFfmpeg) {
        caps = await this.options.probeFfmpeg();
      } else {
        caps = await probeComputerFfmpegCapabilities({
          platform: this.platform,
          env: this.options.env,
        });
      }
    } catch {
      caps = {
        available: false,
        encoders: [],
        preferredEncoder: null,
        hasDdagrab: false,
        hasGdigrab: false,
        hasX11grab: false,
      };
    }

    if (this.isStale(gen)) return;

    const candidates = buildFfmpegCaptureCandidates(this.platform, caps);
    if (!caps.available || !caps.path || candidates.length === 0) {
      await this.activateJpegFallback(gen);
      return;
    }

    this.ffmpegPath = caps.path;
    this.candidates = candidates;
    this.candidateIndex = 0;
    this.spawnNextCandidate(gen);
  }

  async setQuality(quality: ComputerStreamQualityPreset): Promise<void> {
    if (this.quality === quality) return;
    this.quality = quality;
    if (!this.started || this.stopped) return;

    if (this.fallbackHandle) {
      await this.fallbackHandle.setQuality(quality);
      return;
    }

    if (!this.ffmpegPath || this.candidates.length === 0) return;

    const gen = ++this.generation;
    this.clearIdleFlushTimer();
    this.clearFirstFrameTimer();
    const prev = this.child;
    this.child = null;
    this.killChild(prev);
    this.assembler.reset();
    this.hasEmittedFrame = false;

    if (this.workingCandidate) {
      this.spawnCandidate(gen, this.workingCandidate);
      return;
    }
    this.spawnNextCandidate(gen);
  }

  async requestKeyFrame(): Promise<void> {
    if (this.fallbackHandle?.requestKeyFrame) {
      await this.fallbackHandle.requestKeyFrame();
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
    this.killChild(child);
    this.assembler.reset();
    this.lastMeta = null;
    if (this.unsubscribeFallback) {
      this.unsubscribeFallback();
      this.unsubscribeFallback = null;
    }
    if (this.fallbackHandle) {
      const fb = this.fallbackHandle;
      this.fallbackHandle = null;
      await fb.stop();
    }
    this.releaseWinSleepGuard();
  }

  private ensureWinSleepGuard(): void {
    if (this.platform !== 'win32' || this.options.spawnFn || this.winSleepGuard) {
      return;
    }
    this.winSleepGuard = startWindowsDisplaySleepGuard();
  }

  private releaseWinSleepGuard(): void {
    const guard = this.winSleepGuard;
    this.winSleepGuard = null;
    if (!guard) return;
    try {
      guard.stdin?.end();
    } catch {
      // ignore
    }
    try {
      if (guard.exitCode === null && !guard.killed) {
        guard.kill();
      }
    } catch {
      // ignore
    }
  }

  private candidateKey(candidate: FfmpegCaptureCandidate): string {
    return `${candidate.captureMethod}:${candidate.encoder}`;
  }

  private spawnNextCandidate(gen: number): void {
    if (this.isStale(gen)) return;
    while (this.candidateIndex < this.candidates.length) {
      const candidate = this.candidates[this.candidateIndex++];
      if (!this.failedCandidateKeys.has(this.candidateKey(candidate))) {
        this.spawnCandidate(gen, candidate);
        return;
      }
    }
    void this.activateJpegFallback(gen);
  }

  private spawnCandidate(gen: number, candidate: FfmpegCaptureCandidate): void {
    if (this.isStale(gen) || !this.ffmpegPath) return;
    this.activeCodec = 'h264';
    this.activeEngine = candidate.captureEngine;
    const spec = getComputerQualitySpec(this.quality);
    const args = buildFfmpegStreamArgs({
      candidate,
      spec,
      env: this.options.env,
    });

    let child: ChildProcess;
    try {
      child = this.spawnFn(this.ffmpegPath, args, {
        env: this.options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      this.failedCandidateKeys.add(this.candidateKey(candidate));
      this.spawnNextCandidate(gen);
      return;
    }

    this.child = child;
    this.stderrBuffer = '';
    this.hasEmittedFrame = false;
    this.assembler.reset();
    let settled = false;

    const failCandidateBeforeFirstFrame = (): void => {
      if (settled || this.isStale(gen) || this.child !== child) return;
      settled = true;
      this.clearFirstFrameTimer();
      this.clearIdleFlushTimer();
      this.child = null;
      this.killChild(child);
      this.failedCandidateKeys.add(this.candidateKey(candidate));
      if (this.workingCandidate && this.candidateKey(this.workingCandidate) === this.candidateKey(candidate)) {
        this.workingCandidate = null;
      }
      this.spawnNextCandidate(gen);
    };

    this.clearFirstFrameTimer();
    if (this.firstFrameTimeoutMs > 0) {
      this.firstFrameTimer = setTimeout(() => {
        this.firstFrameTimer = null;
        if (!this.hasEmittedFrame) {
          failCandidateBeforeFirstFrame();
        }
      }, this.firstFrameTimeoutMs);
      this.firstFrameTimer.unref?.();
    }

    const emitPacket = (packet: AnnexBH264Packet): void => {
      if (this.isStale(gen) || this.child !== child) return;
      if (packet.config) {
        const spsDims = parseH264SpsPictureSize(packet.data);
        if (spsDims) {
          const changed =
            !this.lastMeta ||
            this.lastMeta.width !== spsDims.width ||
            this.lastMeta.height !== spsDims.height;
          if (changed) {
            this.lastMeta = { width: spsDims.width, height: spsDims.height, scale: 1 };
            this.emit({
              type: 'meta',
              width: spsDims.width,
              height: spsDims.height,
              scale: 1,
              captureEngine: candidate.captureEngine,
              timestampMs: this.now(),
            });
          }
        }
      }
      this.hasEmittedFrame = true;
      this.workingCandidate = candidate;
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

    const scheduleIdleFlush = (): void => {
      this.clearIdleFlushTimer();
      if (this.idleFlushMs <= 0) return;
      this.idleFlushTimer = setTimeout(() => {
        this.idleFlushTimer = null;
        if (this.isStale(gen) || this.child !== child) return;
        for (const pkt of this.assembler.flush()) {
          emitPacket(pkt);
        }
      }, this.idleFlushMs);
      this.idleFlushTimer.unref?.();
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.isStale(gen) || this.child !== child) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const packets = this.assembler.push(buf);
      for (const pkt of packets) {
        emitPacket(pkt);
      }
      scheduleIdleFlush();
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (this.stderrBuffer.length < MAX_CAPTURED_STDERR_BYTES) {
        this.stderrBuffer += text.slice(0, MAX_CAPTURED_STDERR_BYTES - this.stderrBuffer.length);
      }
    });

    child.once('error', () => {
      if (!this.hasEmittedFrame) {
        failCandidateBeforeFirstFrame();
        return;
      }
      if (settled || this.isStale(gen) || this.child !== child) return;
      settled = true;
      this.child = null;
      void this.activateJpegFallback(gen);
    });

    child.once('exit', (code, signal) => {
      this.clearFirstFrameTimer();
      this.clearIdleFlushTimer();
      if (!this.hasEmittedFrame) {
        failCandidateBeforeFirstFrame();
        return;
      }
      if (settled || this.isStale(gen) || this.child !== child) return;
      settled = true;
      for (const pkt of this.assembler.flush()) {
        emitPacket(pkt);
      }
      this.child = null;
      const detail = this.stderrBuffer.trim();
      const reason = detail
        ? `ffmpeg stream exited (${code ?? signal ?? 'unknown'}): ${detail}`
        : `ffmpeg stream exited (${code ?? signal ?? 'unknown'})`;
      this.emit({ type: 'error', error: reason });
      this.emit({ type: 'state', state: 'error', codec: 'h264', error: reason });
      this.emit({ type: 'end' });
    });
  }

  private async activateJpegFallback(gen: number): Promise<void> {
    if (this.isStale(gen) || this.fallbackHandle) return;
    this.activeCodec = 'jpeg';
    this.activeEngine = this.platform === 'win32' ? 'gdi' : 'x11';
    const fallbackOptions: ComputerCaptureStreamOptions = {
      ...this.options,
      quality: this.quality,
      forceJpeg: true,
    };
    const handle = this.options.createFallbackStream
      ? this.options.createFallbackStream(fallbackOptions)
      : await this.createDefaultJpegFallback(fallbackOptions);
    if (this.isStale(gen)) {
      await handle.stop();
      return;
    }
    this.fallbackHandle = handle;
    this.unsubscribeFallback = handle.onEvent((event) => {
      if (this.isStale(gen)) return;
      this.emit(event);
    });
    try {
      await handle.start();
    } catch (error) {
      if (!this.isStale(gen)) {
        const msg = errorMessage(error);
        this.emit({ type: 'error', error: msg });
        this.emit({ type: 'state', state: 'error', codec: 'jpeg', error: msg });
      }
    }
  }

  private async createDefaultJpegFallback(
    options: ComputerCaptureStreamOptions,
  ): Promise<ComputerCaptureStreamHandle> {
    const { JpegComputerCaptureStream } = await import('./captureStream');
    return new JpegComputerCaptureStream(options);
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
