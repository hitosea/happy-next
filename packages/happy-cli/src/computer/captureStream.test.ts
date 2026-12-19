import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { COMPUTER_QUALITY_ORDER, getComputerQualitySpec } from 'happy-wire';
import {
  JpegComputerCaptureStream,
  MacOSComputerCaptureStream,
  createComputerCaptureStream,
  formatQualityCommand,
  parseStreamReadyLine,
  type ComputerCaptureStreamEvent,
} from './captureStream';

class FakeChild extends EventEmitter {
  stdin: PassThrough & { writable: boolean };
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((_signal?: NodeJS.Signals | number) => {
    this.signalCode = 'SIGTERM';
    this.emit('exit', null, 'SIGTERM');
    return true;
  });

  constructor(public readonly command: string, public readonly args: readonly string[]) {
    super();
    this.stdin = new PassThrough() as PassThrough & { writable: boolean };
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

describe('computer captureStream', () => {
  it('parses STREAM_READY lines and formats QUALITY commands', () => {
    expect(parseStreamReadyLine('STREAM_READY width=1280 height=720 scale=2')).toEqual({
      width: 1280,
      height: 720,
      scale: 2,
    });
    expect(parseStreamReadyLine('noise STREAM_READY width=640 height=480 scale=1.5')).toEqual({
      width: 640,
      height: 480,
      scale: 1.5,
    });
    expect(parseStreamReadyLine('STREAM_READY width=0 height=480 scale=1')).toBeNull();
    expect(parseStreamReadyLine('STREAM_READY width=10 height=10 scale=0')).toBeNull();
    expect(parseStreamReadyLine('nothing')).toBeNull();
    expect(formatQualityCommand(getComputerQualitySpec('hd'))).toBe(
      'QUALITY maxSize=1280 fps=30 bitrate=3000000\n',
    );
  });

  it('streams H.264 Annex-B config/key frames from the macOS helper with STREAM_READY metadata and QUALITY hot-switch', async () => {
    const children: FakeChild[] = [];
    const spawnFn = vi.fn((command: string, args: readonly string[]) => {
      const child = new FakeChild(command, args);
      children.push(child);
      return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
    const events: ComputerCaptureStreamEvent[] = [];
    const stream = new MacOSComputerCaptureStream({
      platform: 'darwin',
      target: { kind: 'display' },
      targetKey: 'display:primary',
      quality: 'smooth',
      helperBinaryPath: '/opt/happy-computer-macos',
      spawnFn,
      firstFrameTimeoutMs: 0,
    });
    stream.onEvent((event) => events.push(event));
    await stream.start();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const child = children[0];
    expect(child.command).toBe('/opt/happy-computer-macos');
    expect(child.args).toEqual([
      '--stream',
      '--target-kind',
      'display',
      '--max-size',
      '720',
      '--fps',
      '24',
      '--bitrate',
      '800000',
    ]);

    child.stderr.write('STREAM_READY width=1280 height=720 scale=2\n');
    await flush();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'meta',
        width: 1280,
        height: 720,
        scale: 2,
        captureEngine: 'screenCaptureKit',
      }),
    );

    const annexB = Buffer.from([
      0x00, 0x00, 0x00, 0x01, 0x67, 0xaa,
      0x00, 0x00, 0x00, 0x01, 0x68, 0xbb,
      0x00, 0x00, 0x00, 0x01, 0x65, 0xcc,
      0x00, 0x00, 0x00, 0x01, 0x41, 0xdd,
      0x00, 0x00, 0x00, 0x01,
    ]);
    child.stdout.write(annexB);
    await flush();

    const frames = events.filter(
      (event): event is Extract<ComputerCaptureStreamEvent, { type: 'frame' }> =>
        event.type === 'frame',
    );
    expect(frames.some((frame) => frame.codec === 'h264' && frame.config)).toBe(true);
    expect(frames.some((frame) => frame.codec === 'h264' && frame.keyFrame)).toBe(true);
    expect(frames.some((frame) => frame.codec === 'h264' && !frame.config && !frame.keyFrame)).toBe(true);
    expect(frames[0]).toMatchObject({ width: 1280, height: 720, scale: 2 });

    const writeSpy = vi.spyOn(child.stdin, 'write');
    await stream.setQuality('hd');
    expect(writeSpy).toHaveBeenCalledWith('QUALITY maxSize=1280 fps=30 bitrate=3000000\n');
    expect(stream.getQuality()).toBe('hd');

    stream.requestKeyFrame();
    expect(writeSpy).toHaveBeenCalledWith('KEYFRAME\n');

    await stream.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it('uses window target args and restarts if stdin quality write fails', async () => {
    const children: FakeChild[] = [];
    const spawnFn = vi.fn((command: string, args: readonly string[]) => {
      const child = new FakeChild(command, args);
      children.push(child);
      return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
    const stream = new MacOSComputerCaptureStream({
      platform: 'darwin',
      target: { kind: 'window', app: 'Safari' },
      windowId: 'win-42',
      targetKey: 'window:Safari:id=win-42',
      quality: 'standard',
      helperBinaryPath: '/opt/happy-computer-macos',
      spawnFn,
      firstFrameTimeoutMs: 0,
    });
    await stream.start();
    expect(children[0].args).toEqual([
      '--stream',
      '--target-kind',
      'window',
      '--window-id',
      'win-42',
      '--max-size',
      '1080',
      '--fps',
      '30',
      '--bitrate',
      '1800000',
    ]);
    // Simulate a broken stdin so the stream performs a controlled restart.
    Object.defineProperty(children[0].stdin, 'writable', { value: false, configurable: true });
    await stream.setQuality('native');
    expect(children).toHaveLength(2);
    expect(children[1].args).toContain('--max-size');
    expect(children[1].args[children[1].args.indexOf('--max-size') + 1]).toBe('0');
    expect(children[1].args[children[1].args.indexOf('--fps') + 1]).toBe('60');
    await stream.stop();
  });

  it('triggers onMissingPermission when macOS --stream exits with code 77', async () => {
    const child = new FakeChild('/opt/Happy Next Computer Use', ['--stream']);
    const spawnFn = vi.fn(() => child as unknown as ReturnType<typeof import('node:child_process').spawn>);
    const onMissingPermission = vi.fn();
    const events: ComputerCaptureStreamEvent[] = [];
    const stream = new MacOSComputerCaptureStream({
      platform: 'darwin',
      target: { kind: 'display' },
      targetKey: 'display:primary',
      helperBinaryPath: '/opt/Happy Next Computer Use',
      spawnFn,
      onMissingPermission,
      firstFrameTimeoutMs: 0,
    });
    stream.onEvent((event) => events.push(event));
    await stream.start();
    child.stderr.write('STREAM_ERROR screen recording permission is not granted\n');
    child.exitCode = 77;
    child.emit('exit', 77, null);
    expect(onMissingPermission).toHaveBeenCalledWith('screenshots');
    expect(events.some((e) => e.type === 'state' && e.state === 'error')).toBe(true);
    await stream.stop();
  });

  it('captures JPEG frames on a controlled timer and maps all five quality presets', async () => {
    const requests: Array<{ quality: string; spec: unknown }> = [];
    let counter = 0;
    const stream = new JpegComputerCaptureStream({
      platform: 'linux',
      target: { kind: 'window', app: 'Safari' },
      targetKey: 'window:Safari:active',
      quality: 'smooth',
      captureFrame: async (request) => {
        requests.push({ quality: request.quality, spec: request.spec });
        counter += 1;
        return {
          data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, counter]),
          width: 640,
          height: 480,
          scale: 1,
        };
      },
    });
    const events: ComputerCaptureStreamEvent[] = [];
    stream.onEvent((event) => events.push(event));
    expect(stream.codec).toBe('jpeg');
    expect(stream.captureEngine).toBe('x11');
    await stream.start();
    expect(requests[0].quality).toBe('smooth');
    expect(requests[0].spec).toEqual(getComputerQualitySpec('smooth'));
    expect(events.some((e) => e.type === 'meta')).toBe(true);
    expect(events.some((e) => e.type === 'frame' && e.codec === 'jpeg')).toBe(true);
    expect(events.some((e) => e.type === 'state' && e.state === 'live')).toBe(true);

    for (const preset of COMPUTER_QUALITY_ORDER) {
      await stream.setQuality(preset);
      const last = requests[requests.length - 1];
      expect(last.quality).toBe(preset);
      expect(last.spec).toEqual(getComputerQualitySpec(preset));
    }
    await stream.stop();
    const count = requests.length;
    await flush();
    expect(requests.length).toBe(count);
  });

  it('emits an error when no JPEG capture source is available and selects streams by platform', async () => {
    const jpeg = createComputerCaptureStream({
      platform: 'win32',
      target: { kind: 'window', app: 'Safari' },
      targetKey: 'window:Safari:active',
    });
    expect(jpeg.codec).toBe('jpeg');
    const events: ComputerCaptureStreamEvent[] = [];
    jpeg.onEvent((event) => events.push(event));
    await jpeg.start();
    expect(events.some((e) => e.type === 'error')).toBe(true);

    const mac = createComputerCaptureStream({
      platform: 'darwin',
      target: { kind: 'display' },
      targetKey: 'display:primary',
      helperBinaryPath: '/nonexistent',
      firstFrameTimeoutMs: 0,
    });
    expect(mac.codec).toBe('h264');
    const forcedJpeg = createComputerCaptureStream({
      platform: 'darwin',
      target: { kind: 'display' },
      targetKey: 'display:primary',
      forceJpeg: true,
    });
    expect(forcedJpeg.codec).toBe('jpeg');
  });

  it('deduplicates identical JPEG frames while still emitting on quality change or requestKeyFrame', async () => {
    const identicalPayload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]);
    let payload = identicalPayload;
    const stream = new JpegComputerCaptureStream({
      platform: 'linux',
      target: { kind: 'display' },
      targetKey: 'display:primary',
      quality: 'hd60',
      captureFrame: async () => ({
        data: payload,
        width: 800,
        height: 600,
        scale: 1,
      }),
    });
    const frames: ComputerCaptureStreamEvent[] = [];
    stream.onEvent((event) => {
      if (event.type === 'frame') frames.push(event);
    });
    await stream.start();
    expect(frames).toHaveLength(1);

    // Wait for several 60fps polling ticks with identical bytes — should stay at 1 emitted frame.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(frames).toHaveLength(1);

    // Explicit keyframe request forces an immediate emit even if bytes are unchanged.
    await stream.requestKeyFrame();
    expect(frames).toHaveLength(2);

    // Quality switch also forces an immediate emit.
    await stream.setQuality('hd');
    expect(frames).toHaveLength(3);

    // Changing frame bytes resumes normal emission.
    payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x09, 0x08, 0x07]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(frames.length).toBeGreaterThanOrEqual(4);

    await stream.stop();
  });
});
