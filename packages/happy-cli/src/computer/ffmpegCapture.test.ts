import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { getComputerQualitySpec } from 'happy-wire';
import {
  FfmpegComputerCaptureStream,
  buildFfmpegCaptureCandidates,
  buildFfmpegStreamArgs,
  clearComputerFfmpegCapabilitiesCache,
  probeComputerFfmpegCapabilities,
  type ComputerFfmpegCapabilities,
} from './ffmpegCapture';
import type { ComputerCaptureStreamEvent } from './captureStream';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((_signal?: NodeJS.Signals | number) => {
    this.signalCode = 'SIGTERM';
    this.emit('exit', null, 'SIGTERM');
    return true;
  });

  constructor(
    public readonly command: string,
    public readonly args: readonly string[],
  ) {
    super();
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('computer ffmpegCapture', () => {
  it('probes Windows encoders, ddagrab, and gdigrab in priority order', async () => {
    clearComputerFfmpegCapabilitiesCache();
    const execFileFn = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args.includes('-encoders')) {
        return {
          stdout: [
            ' V....D libx264  libx264 H.264',
            ' V....D h264_mf  H.264 via MediaFoundation',
            ' V....D h264_nvenc NVIDIA NVENC',
          ].join('\n'),
          stderr: '',
        };
      }
      if (args.includes('-filters')) {
        return { stdout: ' .. ddagrab  V->V  Grab Windows Desktop Duplication\n', stderr: '' };
      }
      return { stdout: ' D  gdigrab  GDI API Windows frame grabber\n', stderr: '' };
    });

    const caps = await probeComputerFfmpegCapabilities({
      platform: 'win32',
      execFileFn,
      existsSync: () => false,
    });
    expect(caps.available).toBe(true);
    expect(caps.encoders).toEqual(['h264_nvenc', 'h264_mf', 'libx264']);
    expect(caps.preferredEncoder).toBe('h264_nvenc');
    expect(caps.hasDdagrab).toBe(true);
    expect(caps.hasGdigrab).toBe(true);

    const candidates = buildFfmpegCaptureCandidates('win32', caps);
    expect(candidates.map((c) => `${c.captureMethod}:${c.encoder}`)).toEqual([
      'ddagrab:h264_nvenc',
      'ddagrab:libx264',
      'gdigrab:h264_nvenc',
      'gdigrab:h264_mf',
      'gdigrab:libx264',
    ]);
  });

  it('skips Linux GPU encoders when kernel device nodes are absent', async () => {
    const execFileFn = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args.includes('-encoders')) {
        return {
          stdout: [
            ' V....D libx264    libx264',
            ' V....D h264_nvenc NVENC',
            ' V....D h264_vaapi VAAPI',
            ' V..... h264_qsv   QSV',
          ].join('\n'),
          stderr: '',
        };
      }
      return { stdout: ' D  x11grab  X11 screen capture\n', stderr: '' };
    });

    const caps = await probeComputerFfmpegCapabilities({
      platform: 'linux',
      execFileFn,
      existsSync: () => false,
    });
    expect(caps.available).toBe(true);
    expect(caps.encoders).toEqual(['libx264']);
    expect(caps.preferredEncoder).toBe('libx264');
    expect(caps.hasX11grab).toBe(true);
  });

  it('returns unavailable when ffmpeg is not installed', async () => {
    const caps = await probeComputerFfmpegCapabilities({
      platform: 'win32',
      execFileFn: vi.fn(async () => {
        throw new Error('ENOENT');
      }),
      existsSync: () => false,
    });
    expect(caps).toEqual({
      available: false,
      encoders: [],
      preferredEncoder: null,
      hasDdagrab: false,
      hasGdigrab: false,
      hasX11grab: false,
    });
  });

  it('builds low-latency H.264 args for Linux x11grab and Windows ddagrab/gdigrab', () => {
    const spec = getComputerQualitySpec('standard');
    const linuxArgs = buildFfmpegStreamArgs({
      candidate: { captureMethod: 'x11grab', encoder: 'libx264', captureEngine: 'x11' },
      spec,
      env: { DISPLAY: ':99' },
    });
    expect(linuxArgs).toContain('x11grab');
    expect(linuxArgs).toContain(':99');
    expect(linuxArgs).toContain('libx264');
    expect(linuxArgs).toContain('zerolatency');
    expect(linuxArgs.slice(-3)).toEqual(['-f', 'h264', 'pipe:1']);

    const winArgs = buildFfmpegStreamArgs({
      candidate: { captureMethod: 'ddagrab', encoder: 'h264_mf', captureEngine: 'dxgi' },
      spec,
    });
    expect(winArgs).toContain('d3d11va=dda');
    expect(winArgs).toContain('h264_mf');
  });

  it('automatically degrades to the next encoder when the first candidate exits before first frame', async () => {
    const children: FakeChild[] = [];
    const spawnFn = vi.fn((command: string, args: readonly string[]) => {
      const child = new FakeChild(command, args);
      children.push(child);
      return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
    const caps: ComputerFfmpegCapabilities = {
      available: true,
      path: 'ffmpeg.exe',
      encoders: ['h264_nvenc', 'libx264'],
      preferredEncoder: 'h264_nvenc',
      hasDdagrab: false,
      hasGdigrab: true,
      hasX11grab: false,
    };
    const events: ComputerCaptureStreamEvent[] = [];
    const stream = new FfmpegComputerCaptureStream({
      platform: 'win32',
      target: { kind: 'display' },
      targetKey: 'display:primary',
      quality: 'smooth',
      ffmpegCapabilities: caps,
      spawnFn,
      firstFrameTimeoutMs: 0,
    });
    stream.onEvent((event) => events.push(event));

    await stream.start();
    expect(children).toHaveLength(1);
    expect(children[0].args).toContain('h264_nvenc');

    // First candidate fails before emitting any frame -> auto-fallback to libx264.
    children[0].exitCode = 1;
    children[0].emit('exit', 1, null);
    await flush();

    expect(children).toHaveLength(2);
    expect(children[1].args).toContain('libx264');

    const annexB = Buffer.from([
      0x00, 0x00, 0x00, 0x01, 0x67, 0xaa,
      0x00, 0x00, 0x00, 0x01, 0x68, 0xbb,
      0x00, 0x00, 0x00, 0x01, 0x65, 0xcc,
      0x00, 0x00, 0x00, 0x01,
    ]);
    children[1].stdout.write(annexB);
    await flush();

    expect(stream.codec).toBe('h264');
    expect(events.some((e) => e.type === 'frame' && e.codec === 'h264' && e.keyFrame)).toBe(true);
    expect(events.some((e) => e.type === 'state' && e.state === 'live' && e.codec === 'h264')).toBe(true);

    // Quality switch reuses the known working candidate (libx264) directly.
    await stream.setQuality('hd');
    expect(children).toHaveLength(3);
    expect(children[2].args).toContain('libx264');

    await stream.stop();
  });

  it('falls back seamlessly to JPEG capture when ffmpeg is unavailable', async () => {
    const events: ComputerCaptureStreamEvent[] = [];
    const stream = new FfmpegComputerCaptureStream({
      platform: 'win32',
      target: { kind: 'display' },
      targetKey: 'display:primary',
      quality: 'smooth',
      ffmpegCapabilities: {
        available: false,
        encoders: [],
        preferredEncoder: null,
        hasDdagrab: false,
        hasGdigrab: false,
        hasX11grab: false,
      },
      captureFrame: async () => ({
        data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22]),
        width: 1280,
        height: 720,
        scale: 1,
      }),
    });
    stream.onEvent((event) => events.push(event));

    await stream.start();
    expect(stream.codec).toBe('jpeg');
    expect(events.some((e) => e.type === 'frame' && e.codec === 'jpeg')).toBe(true);
    expect(events.some((e) => e.type === 'state' && e.state === 'live' && e.codec === 'jpeg')).toBe(true);

    await stream.stop();
  });
});
