import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
    AnnexBH264StreamAssembler,
    buildFfmpegH264Args,
    computeScaledEvenDimensions,
    IosFfmpegH264Stream,
    probeFfmpegH264Capabilities,
    type AnnexBH264Packet,
    type FfmpegH264Capabilities,
    type MjpegStreamLike,
} from './ffmpeg-transcoder'
import type { MjpegFrameStreamCallbacks, MjpegFrameStreamOptions } from './mjpeg-stream'
import { IOS_STREAM_QUALITY_PRESETS, type IosStreamQualityPreset } from './types'

function buildMinimalJpeg(width: number, height: number, fillByte = 0x42): Buffer {
    const buf = Buffer.alloc(18, fillByte)
    buf[0] = 0xff
    buf[1] = 0xd8 // SOI
    buf[2] = 0xff
    buf[3] = 0xc0 // SOF0
    buf.writeUInt16BE(11, 4)
    buf[6] = 8
    buf.writeUInt16BE(height, 7)
    buf.writeUInt16BE(width, 9)
    buf[16] = 0xff
    buf[17] = 0xd9 // EOI
    return buf
}

interface FakeFfmpegChild extends EventEmitter {
    stdin: PassThrough & {
        writtenChunks: Buffer[]
        setBackpressure: (bp: boolean) => void
        ended: boolean
    }
    stdout: PassThrough
    stderr: PassThrough
    killed: boolean
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    kill: ReturnType<typeof vi.fn>
}

function createFakeFfmpegChild(): FakeFfmpegChild {
    const child = new EventEmitter() as FakeFfmpegChild
    const stdin = new PassThrough() as FakeFfmpegChild['stdin']
    stdin.writtenChunks = []
    stdin.ended = false
    let backpressured = false
    stdin.setBackpressure = (bp: boolean) => {
        backpressured = bp
    }
    const origWrite = stdin.write.bind(stdin)
    stdin.write = ((chunk: Buffer | Uint8Array | string) => {
        stdin.writtenChunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk))
        origWrite(chunk)
        return !backpressured
    }) as typeof stdin.write
    const origEnd = stdin.end.bind(stdin)
    stdin.end = ((...args: unknown[]) => {
        stdin.ended = true
        return (origEnd as (...a: unknown[]) => PassThrough)(...args)
    }) as typeof stdin.end

    child.stdin = stdin
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.exitCode = null
    child.signalCode = null
    child.kill = vi.fn((signal?: NodeJS.Signals | number) => {
        child.killed = true
        child.signalCode = typeof signal === 'string' ? signal : 'SIGTERM'
        child.emit('exit', null, child.signalCode)
        return true
    })
    return child
}

interface FakeMjpegSource extends MjpegStreamLike {
    callbacks: MjpegFrameStreamCallbacks
    options: MjpegFrameStreamOptions
    started: boolean
    stopped: boolean
}

function createFakeMjpegFactory() {
    const sources: FakeMjpegSource[] = []
    const factory = vi.fn(
        (
            _streamUrl: string,
            callbacks: MjpegFrameStreamCallbacks,
            options: MjpegFrameStreamOptions
        ): FakeMjpegSource => {
            const source: FakeMjpegSource = {
                callbacks,
                options,
                started: false,
                stopped: false,
                start: vi.fn(() => {
                    source.started = true
                    source.stopped = false
                }),
                stop: vi.fn(() => {
                    source.stopped = true
                    source.started = false
                }),
                setQuality: vi.fn(
                    (preset: IosStreamQualityPreset) => IOS_STREAM_QUALITY_PRESETS[preset]
                ),
            }
            sources.push(source)
            return source
        }
    )
    return { sources, factory }
}

describe('probeFfmpegH264Capabilities', () => {
    it('returns unavailable immediately on non-macOS platforms without spawning', async () => {
        const execFileFn = vi.fn()
        const caps = await probeFfmpegH264Capabilities({
            platform: 'linux',
            execFileFn,
        })
        expect(caps).toEqual({
            available: false,
            h264Videotoolbox: false,
            libx264: false,
            preferredEncoder: null,
        })
        expect(execFileFn).not.toHaveBeenCalled()
    })

    it('probes candidate paths in priority order and prefers h264_videotoolbox over libx264', async () => {
        const probed: string[] = []
        const caps = await probeFfmpegH264Capabilities({
            platform: 'darwin',
            env: { HAPPY_FFMPEG_PATH: '/custom/bin/ffmpeg' },
            execFileFn: async (file, args) => {
                probed.push(file)
                expect(args).toEqual(['-hide_banner', '-encoders'])
                if (file === '/custom/bin/ffmpeg') {
                    throw new Error('ENOENT')
                }
                if (file === '/opt/homebrew/bin/ffmpeg') {
                    return {
                        stdout: [
                            ' V....D libx264              libx264 H.264 / AVC',
                            ' V..... h264_videotoolbox    VideoToolbox H.264 Encoder',
                        ].join('\n'),
                        stderr: '',
                    }
                }
                throw new Error('unexpected')
            },
        })

        expect(probed).toEqual(['/custom/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg'])
        expect(caps).toEqual({
            available: true,
            path: '/opt/homebrew/bin/ffmpeg',
            h264Videotoolbox: true,
            libx264: true,
            preferredEncoder: 'h264_videotoolbox',
        })
    })

    it('falls back to libx264 when h264_videotoolbox is absent, and reports null when neither exists', async () => {
        const libx264Only = await probeFfmpegH264Capabilities({
            platform: 'darwin',
            env: {},
            execFileFn: async (file) => {
                if (file === '/usr/local/bin/ffmpeg') {
                    return { stdout: ' V....D libx264  libx264 H.264\n', stderr: '' }
                }
                throw new Error('ENOENT')
            },
        })
        expect(libx264Only).toEqual({
            available: true,
            path: '/usr/local/bin/ffmpeg',
            h264Videotoolbox: false,
            libx264: true,
            preferredEncoder: 'libx264',
        })

        const noH264 = await probeFfmpegH264Capabilities({
            platform: 'darwin',
            env: {},
            execFileFn: async (file) => {
                if (file === 'ffmpeg') {
                    return { stdout: ' V..... mjpeg  MJPEG\n', stderr: '' }
                }
                throw new Error('ENOENT')
            },
        })
        expect(noH264).toEqual({
            available: true,
            path: 'ffmpeg',
            h264Videotoolbox: false,
            libx264: false,
            preferredEncoder: null,
        })
    })
})

describe('buildFfmpegH264Args & computeScaledEvenDimensions', () => {
    it('builds exact h264_videotoolbox arguments for smooth and hd60 presets', () => {
        const smoothArgs = buildFfmpegH264Args(IOS_STREAM_QUALITY_PRESETS.smooth, 'h264_videotoolbox')
        expect(smoothArgs).toEqual([
            '-hide_banner',
            '-loglevel',
            'error',
            '-fflags',
            'nobuffer+flush_packets',
            '-flags',
            'low_delay',
            '-probesize',
            '32',
            '-analyzeduration',
            '0',
            '-fpsprobesize',
            '0',
            '-threads',
            '1',
            '-f',
            'image2pipe',
            '-vcodec',
            'mjpeg',
            '-r',
            '24',
            '-i',
            'pipe:0',
            '-an',
            '-vf',
            'scale=w=720:h=720:force_original_aspect_ratio=decrease:force_divisible_by=2,format=nv12',
            '-c:v',
            'h264_videotoolbox',
            '-realtime',
            'true',
            '-prio_speed',
            'true',
            '-allow_sw',
            '1',
            '-profile:v',
            'baseline',
            '-b:v',
            '800000',
            '-g',
            '24',
            '-bf',
            '0',
            '-flush_packets',
            '1',
            '-f',
            'h264',
            'pipe:1',
        ])

        const hd60Args = buildFfmpegH264Args(IOS_STREAM_QUALITY_PRESETS.hd60, 'h264_videotoolbox')
        expect(hd60Args).toContain('-r')
        expect(hd60Args[hd60Args.indexOf('-r') + 1]).toBe('60')
        expect(hd60Args[hd60Args.indexOf('-vf') + 1]).toBe(
            'scale=w=1440:h=1440:force_original_aspect_ratio=decrease:force_divisible_by=2,format=nv12'
        )
        expect(hd60Args[hd60Args.indexOf('-b:v') + 1]).toBe('5000000')
        expect(hd60Args[hd60Args.indexOf('-g') + 1]).toBe('30')

        const lowFpsArgs = buildFfmpegH264Args(
            { ...IOS_STREAM_QUALITY_PRESETS.smooth, fps: 10 },
            'h264_videotoolbox'
        )
        expect(lowFpsArgs[lowFpsArgs.indexOf('-g') + 1]).toBe('15')
    })

    it('builds unscaled even-dimension arguments for the native preset (maxHeight <= 0)', () => {
        const vtArgs = buildFfmpegH264Args(IOS_STREAM_QUALITY_PRESETS.native, 'h264_videotoolbox')
        expect(vtArgs[vtArgs.indexOf('-r') + 1]).toBe('60')
        expect(vtArgs[vtArgs.indexOf('-vf') + 1]).toBe(
            'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=nv12'
        )
        expect(vtArgs[vtArgs.indexOf('-b:v') + 1]).toBe('8000000')
        expect(vtArgs[vtArgs.indexOf('-g') + 1]).toBe('30')

        const x264Args = buildFfmpegH264Args(IOS_STREAM_QUALITY_PRESETS.native, 'libx264')
        expect(x264Args[x264Args.indexOf('-r') + 1]).toBe('60')
        expect(x264Args[x264Args.indexOf('-vf') + 1]).toBe(
            'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
        )
        expect(x264Args[x264Args.indexOf('-b:v') + 1]).toBe('8000000')
        expect(x264Args[x264Args.indexOf('-maxrate') + 1]).toBe('10400000')
        expect(x264Args[x264Args.indexOf('-bufsize') + 1]).toBe('8000000')
        expect(x264Args[x264Args.indexOf('-g') + 1]).toBe('30')
    })

    it('builds exact libx264 arguments with ultrafast/zerolatency and yuv420p', () => {
        const standardArgs = buildFfmpegH264Args(IOS_STREAM_QUALITY_PRESETS.standard, 'libx264')
        expect(standardArgs).toEqual([
            '-hide_banner',
            '-loglevel',
            'error',
            '-fflags',
            'nobuffer+flush_packets',
            '-flags',
            'low_delay',
            '-probesize',
            '32',
            '-analyzeduration',
            '0',
            '-fpsprobesize',
            '0',
            '-threads',
            '1',
            '-f',
            'image2pipe',
            '-vcodec',
            'mjpeg',
            '-r',
            '30',
            '-i',
            'pipe:0',
            '-an',
            '-vf',
            'scale=w=1080:h=1080:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-tune',
            'zerolatency',
            '-profile:v',
            'baseline',
            '-b:v',
            '1800000',
            '-maxrate',
            '2340000',
            '-bufsize',
            '1800000',
            '-g',
            '30',
            '-bf',
            '0',
            '-flush_packets',
            '1',
            '-f',
            'h264',
            'pipe:1',
        ])
    })

    it('computes even aspect-preserving dimensions for both portrait and landscape', () => {
        const portrait = computeScaledEvenDimensions(1320, 2868, 720)
        expect(portrait.height).toBe(720)
        expect(portrait.width % 2).toBe(0)
        expect(portrait.width).toBeGreaterThan(320)
        expect(portrait.width).toBeLessThan(340)

        const landscape = computeScaledEvenDimensions(2868, 1320, 1080)
        expect(landscape.width).toBe(1080)
        expect(landscape.height % 2).toBe(0)
        expect(landscape.height).toBeGreaterThan(490)
        expect(landscape.height).toBeLessThan(510)

        // Native preset (maxHeight <= 0): never downscale, only truncate odd dimensions to even
        expect(computeScaledEvenDimensions(1320, 2868, 0)).toEqual({ width: 1320, height: 2868 })
        expect(computeScaledEvenDimensions(1179, 2557, 0)).toEqual({ width: 1178, height: 2556 })
        expect(computeScaledEvenDimensions(2868, 1320, -1)).toEqual({ width: 2868, height: 1320 })
        expect(computeScaledEvenDimensions(1, 1, 0)).toEqual({ width: 2, height: 2 })
    })
})

describe('AnnexBH264StreamAssembler', () => {
    const AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0x10])
    const SEI = Buffer.from([0x00, 0x00, 0x01, 0x06, 0x05, 0x01, 0xaa])
    const SPS = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f])
    const PPS_3BYTE = Buffer.from([0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80])
    const PPS_4BYTE = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80])
    const IDR = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21])
    const PFRAME = Buffer.from([0x00, 0x00, 0x01, 0x41, 0x9a, 0x02, 0x03])
    const PFRAME_4BYTE = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x02, 0x03])
    const FILLER = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x0c, 0xff])

    it('reassembles SPS+PPS, IDR, and P-frames across arbitrary chunk boundaries while dropping AUD/SEI/filler', () => {
        const assembler = new AnnexBH264StreamAssembler()
        const fullStream = Buffer.concat([
            Buffer.from([0xde, 0xad]), // leading noise before first start code
            AUD,
            SEI,
            SPS,
            PPS_3BYTE,
            IDR,
            FILLER,
            PFRAME,
        ])

        const emitted: AnnexBH264Packet[] = []
        // Feed 3 bytes at a time to exercise split start codes & split NAL payloads.
        for (let offset = 0; offset < fullStream.length; offset += 3) {
            emitted.push(...assembler.push(fullStream.subarray(offset, offset + 3)))
        }
        emitted.push(...assembler.flush())

        expect(emitted).toHaveLength(3)
        expect(emitted[0]).toEqual({
            config: true,
            keyFrame: false,
            data: Buffer.concat([SPS, PPS_4BYTE]),
        })
        expect(emitted[1]).toEqual({
            config: false,
            keyFrame: true,
            data: IDR,
        })
        expect(emitted[2]).toEqual({
            config: false,
            keyFrame: false,
            data: PFRAME_4BYTE,
        })
    })

    it('flushes a trailing complete VCL slice via flushTrailingVcl without corrupting pending SPS', () => {
        const assembler = new AnnexBH264StreamAssembler()
        // Only SPS received so far -> flushTrailingVcl must NOT flush SPS prematurely.
        expect(assembler.push(SPS)).toEqual([])
        expect(assembler.flushTrailingVcl()).toEqual([])

        // Now PPS + IDR arrive in one chunk -> config emits immediately, IDR is pending.
        const firstBatch = assembler.push(Buffer.concat([PPS_4BYTE, IDR]))
        expect(firstBatch).toEqual([
            {
                config: true,
                keyFrame: false,
                data: Buffer.concat([SPS, PPS_4BYTE]),
            },
        ])
        expect(assembler.flushTrailingVcl()).toEqual([
            {
                config: false,
                keyFrame: true,
                data: IDR,
            },
        ])
    })
})

describe('IosFfmpegH264Stream', () => {
    const ALL_CAPS: FfmpegH264Capabilities = {
        available: true,
        path: '/opt/homebrew/bin/ffmpeg',
        h264Videotoolbox: true,
        libx264: true,
        preferredEncoder: 'h264_videotoolbox',
    }

    const SPS = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f])
    const PPS = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80])
    const IDR = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84])
    const PFRAME = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x01])

    it('emits scaled meta, primes ffmpeg with 2 copies of first JPEG, handles backpressure, orientation rotation, and stop cleanup', () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawned: Array<{ cmd: string; args: readonly string[]; child: FakeFfmpegChild }> = []
        let clock = 1_000

        const metas: Array<{ width: number; height: number }> = []
        const h264Frames: AnnexBH264Packet[] = []
        const mjpegFallbacks: Buffer[] = []
        const errors: string[] = []

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: (m) => metas.push(m),
                onFrame: (f) => h264Frames.push(f),
                onFallbackToMjpeg: (f) => mjpegFallbacks.push(f),
                onError: (e) => errors.push(e),
            },
            {
                quality: 'smooth',
                capabilities: ALL_CAPS,
                createMjpegStream: factory,
                spawnFn: (cmd: string, args: readonly string[], _opts: SpawnOptions) => {
                    const child = createFakeFfmpegChild()
                    spawned.push({ cmd, args, child })
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
                now: () => clock,
            }
        )

        stream.start()
        expect(sources).toHaveLength(1)
        expect(sources[0].started).toBe(true)

        // First portrait JPEG frame -> emits scaled even meta + spawns h264_videotoolbox + writes 2 priming copies.
        const portrait1 = buildMinimalJpeg(1320, 2868, 0x11)
        sources[0].callbacks.onFrame(portrait1)

        expect(metas).toHaveLength(1)
        expect(metas[0]).toEqual(computeScaledEvenDimensions(1320, 2868, 720))
        expect(spawned).toHaveLength(1)
        expect(spawned[0].cmd).toBe('/opt/homebrew/bin/ffmpeg')
        expect(spawned[0].args).toContain('h264_videotoolbox')
        expect(spawned[0].child.stdin.writtenChunks).toHaveLength(2)

        // ffmpeg outputs SPS + PPS + IDR + P-frame.
        spawned[0].child.stdout.write(Buffer.concat([SPS, PPS, IDR, PFRAME]))
        expect(h264Frames).toHaveLength(2) // config + IDR (PFRAME pending next start code)
        expect(h264Frames[0].config).toBe(true)
        expect(h264Frames[1].keyFrame).toBe(true)

        // FPS throttling: smooth = 24fps (min interval 41ms). Frame 10ms later must be skipped.
        clock += 10
        sources[0].callbacks.onFrame(buildMinimalJpeg(1320, 2868, 0x12))
        expect(spawned[0].child.stdin.writtenChunks).toHaveLength(2)

        // Backpressure: stdin returns false -> subsequent frames overwrite pendingFrameForDrain instead of piling up.
        clock += 50
        spawned[0].child.stdin.setBackpressure(true)
        const bpFrame1 = buildMinimalJpeg(1320, 2868, 0x21)
        const bpFrame2 = buildMinimalJpeg(1320, 2868, 0x22)
        const bpFrame3 = buildMinimalJpeg(1320, 2868, 0x23)
        sources[0].callbacks.onFrame(bpFrame1)
        clock += 50
        sources[0].callbacks.onFrame(bpFrame2)
        clock += 50
        sources[0].callbacks.onFrame(bpFrame3)
        expect(spawned[0].child.stdin.writtenChunks).toHaveLength(3) // only bpFrame1 written so far

        spawned[0].child.stdin.setBackpressure(false)
        spawned[0].child.stdin.emit('drain')
        expect(spawned[0].child.stdin.writtenChunks).toHaveLength(4)
        expect(spawned[0].child.stdin.writtenChunks[3]).toEqual(bpFrame3) // bpFrame2 dropped, freshest bpFrame3 written

        // Orientation rotation (portrait -> landscape): emits new landscape meta and restarts ffmpeg cleanly.
        clock += 50
        const landscape1 = buildMinimalJpeg(2868, 1320, 0x31)
        sources[0].callbacks.onFrame(landscape1)

        expect(metas).toHaveLength(2)
        expect(metas[1]).toEqual(computeScaledEvenDimensions(2868, 1320, 720))
        expect(spawned[0].child.kill).toHaveBeenCalledWith('SIGTERM')
        expect(spawned).toHaveLength(2)
        expect(spawned[1].child.stdin.writtenChunks).toHaveLength(2)

        // Stop cleans up both MJPEG source and active ffmpeg process.
        stream.stop()
        expect(sources[0].stopped).toBe(true)
        expect(spawned[1].child.stdin.ended).toBe(true)
        expect(spawned[1].child.kill).toHaveBeenCalledWith('SIGTERM')
        expect(mjpegFallbacks).toEqual([])
        expect(errors).toEqual([])
    })

    it('performs 3-tier automatic degradation: h264_videotoolbox -> libx264 -> MJPEG passthrough', () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawned: Array<{ args: readonly string[]; child: FakeFfmpegChild }> = []
        let clock = 5_000

        const h264Frames: AnnexBH264Packet[] = []
        const mjpegFallbacks: Array<{ frame: Buffer; reason?: string }> = []

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: () => {},
                onFrame: (f) => h264Frames.push(f),
                onFallbackToMjpeg: (frame, reason) => mjpegFallbacks.push({ frame, reason }),
                onError: () => {},
            },
            {
                quality: 'standard',
                capabilities: ALL_CAPS,
                createMjpegStream: factory,
                spawnFn: (_cmd: string, args: readonly string[]) => {
                    const child = createFakeFfmpegChild()
                    spawned.push({ args, child })
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
                now: () => clock,
            }
        )

        stream.start()
        const frame1 = buildMinimalJpeg(1206, 2622, 0xaa)
        sources[0].callbacks.onFrame(frame1)

        // Tier 1 started with h264_videotoolbox.
        expect(spawned).toHaveLength(1)
        expect(spawned[0].args).toContain('h264_videotoolbox')
        expect(stream.getActiveEncoder()).toBe('h264_videotoolbox')

        // Tier 1 fails before emitting any H.264 frame -> automatically falls back to Tier 2 (libx264).
        spawned[0].child.stderr.write('VTCompressionSessionCreate failed')
        spawned[0].child.exitCode = 1
        spawned[0].child.emit('exit', 1, null)

        expect(spawned).toHaveLength(2)
        expect(spawned[1].args).toContain('libx264')
        expect(spawned[1].child.stdin.writtenChunks).toHaveLength(2)
        expect(stream.getActiveEncoder()).toBe('libx264')
        expect(stream.isInMjpegFallback()).toBe(false)
        expect(mjpegFallbacks).toHaveLength(0)

        // Tier 2 (libx264) also fails before emitting -> automatically falls back to Tier 3 (MJPEG).
        spawned[1].child.stderr.write('libx264 initialization failed')
        spawned[1].child.exitCode = 1
        spawned[1].child.emit('exit', 1, null)

        expect(stream.getActiveEncoder()).toBeNull()
        expect(stream.isInMjpegFallback()).toBe(true)
        expect(mjpegFallbacks).toHaveLength(1)
        expect(mjpegFallbacks[0].frame).toEqual(frame1)
        expect(mjpegFallbacks[0].reason).toContain('libx264')

        // Subsequent JPEG frames pass directly through MJPEG fallback without spawning ffmpeg again.
        clock += 100
        const frame2 = buildMinimalJpeg(1206, 2622, 0xbb)
        sources[0].callbacks.onFrame(frame2)
        expect(spawned).toHaveLength(2)
        expect(mjpegFallbacks).toHaveLength(2)
        expect(mjpegFallbacks[1].frame).toEqual(frame2)
        expect(h264Frames).toHaveLength(0)

        stream.stop()
    })

    it('recovers seamlessly on Tier 2 (libx264) when Tier 1 fails and Tier 2 succeeds', () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawned: Array<{ args: readonly string[]; child: FakeFfmpegChild }> = []
        const h264Frames: AnnexBH264Packet[] = []
        const mjpegFallbacks: Buffer[] = []

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: () => {},
                onFrame: (f) => h264Frames.push(f),
                onFallbackToMjpeg: (f) => mjpegFallbacks.push(f),
                onError: () => {},
            },
            {
                quality: 'hd',
                capabilities: ALL_CAPS,
                createMjpegStream: factory,
                spawnFn: (_cmd: string, args: readonly string[]) => {
                    const child = createFakeFfmpegChild()
                    spawned.push({ args, child })
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
            }
        )

        stream.start()
        sources[0].callbacks.onFrame(buildMinimalJpeg(1206, 2622))

        // Tier 1 crashes -> Tier 2 starts and outputs SPS+PPS+IDR+P.
        spawned[0].child.emit('error', new Error('videotoolbox unavailable'))
        expect(spawned).toHaveLength(2)
        expect(spawned[1].args).toContain('libx264')

        spawned[1].child.stdout.write(Buffer.concat([SPS, PPS, IDR, PFRAME]))
        expect(h264Frames).toHaveLength(2)
        expect(h264Frames[0].config).toBe(true)
        expect(h264Frames[1].keyFrame).toBe(true)
        expect(mjpegFallbacks).toHaveLength(0)
        expect(stream.isInMjpegFallback()).toBe(false)

        stream.stop()
    })

    it('skips probe and ffmpeg when started with preferMjpegPassthrough, rate-limits JPEG frames, and keeps inMjpegFallback false', () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawnFn = vi.fn()
        const probeCapabilities = vi.fn(async () => ALL_CAPS)
        let clock = 1_000

        const h264Frames: AnnexBH264Packet[] = []
        const mjpegFallbacks: Buffer[] = []

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: () => {},
                onFrame: (f) => h264Frames.push(f),
                onFallbackToMjpeg: (f) => mjpegFallbacks.push(f),
                onError: () => {},
            },
            {
                quality: 'smooth',
                preferMjpegPassthrough: true,
                probeCapabilities,
                createMjpegStream: factory,
                spawnFn,
                idleFlushMs: 0,
                now: () => clock,
            }
        )

        stream.start()
        expect(probeCapabilities).not.toHaveBeenCalled()
        expect(spawnFn).not.toHaveBeenCalled()
        expect(sources).toHaveLength(1)
        expect(sources[0].started).toBe(true)
        expect(stream.isInMjpegFallback()).toBe(false)

        const frame1 = buildMinimalJpeg(1320, 2868, 0x11)
        sources[0].callbacks.onFrame(frame1)
        expect(mjpegFallbacks).toEqual([frame1])
        expect(spawnFn).not.toHaveBeenCalled()
        expect(stream.isInMjpegFallback()).toBe(false)

        // Within smooth 24fps interval (~41ms) -> throttled.
        clock += 10
        const frame2 = buildMinimalJpeg(1320, 2868, 0x12)
        sources[0].callbacks.onFrame(frame2)
        expect(mjpegFallbacks).toHaveLength(1)

        clock += 50
        const frame3 = buildMinimalJpeg(1320, 2868, 0x13)
        sources[0].callbacks.onFrame(frame3)
        expect(mjpegFallbacks).toHaveLength(2)
        expect(mjpegFallbacks[1]).toEqual(frame3)
        expect(h264Frames).toHaveLength(0)

        stream.stop()
    })

    it('hot-switches preferMjpegPassthrough true <-> false without interrupting the MJPEG source', async () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawned: Array<{ args: readonly string[]; child: FakeFfmpegChild }> = []
        let clock = 2_000

        const metas: Array<{ width: number; height: number }> = []
        const h264Frames: AnnexBH264Packet[] = []
        const mjpegFallbacks: Buffer[] = []

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: (m) => metas.push(m),
                onFrame: (f) => h264Frames.push(f),
                onFallbackToMjpeg: (f) => mjpegFallbacks.push(f),
                onError: () => {},
            },
            {
                quality: 'smooth',
                capabilities: ALL_CAPS,
                createMjpegStream: factory,
                spawnFn: (_cmd: string, args: readonly string[]) => {
                    const child = createFakeFfmpegChild()
                    spawned.push({ args, child })
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
                now: () => clock,
            }
        )

        stream.start()
        const frame1 = buildMinimalJpeg(1320, 2868, 0x21)
        sources[0].callbacks.onFrame(frame1)
        expect(spawned).toHaveLength(1)
        expect(metas).toHaveLength(1)
        expect(h264Frames).toHaveLength(0)

        // Switch to passthrough while ffmpeg is running.
        clock += 100
        stream.setPreferMjpegPassthrough(true)
        expect(spawned[0].child.kill).toHaveBeenCalledWith('SIGTERM')
        expect(sources[0].stopped).toBe(false)
        expect(sources[0].started).toBe(true)
        expect(mjpegFallbacks).toEqual([frame1])
        expect(stream.isInMjpegFallback()).toBe(false)

        // Incoming JPEG frames pass straight through without spawning ffmpeg.
        clock += 100
        const frame2 = buildMinimalJpeg(1320, 2868, 0x22)
        sources[0].callbacks.onFrame(frame2)
        expect(mjpegFallbacks).toEqual([frame1, frame2])
        expect(spawned).toHaveLength(1)

        // Switch back to H.264: emits fresh meta and respawns ffmpeg seeded with latest JPEG.
        clock += 100
        stream.setPreferMjpegPassthrough(false)
        expect(sources[0].stopped).toBe(false)
        expect(metas).toHaveLength(2)
        expect(metas[1]).toEqual(computeScaledEvenDimensions(1320, 2868, 720))
        expect(spawned).toHaveLength(2)
        expect(spawned[1].args).toContain('h264_videotoolbox')
        expect(spawned[1].child.stdin.writtenChunks).toHaveLength(2)
        expect(spawned[1].child.stdin.writtenChunks[0]).toEqual(frame2)
        expect(stream.getActiveEncoder()).toBe('h264_videotoolbox')
        expect(stream.isInMjpegFallback()).toBe(false)

        // New H.264 frames flow again after switching back.
        spawned[1].child.stdout.write(
            Buffer.concat([
                SPS,
                PPS,
                IDR,
                PFRAME,
            ])
        )
        expect(h264Frames.length).toBeGreaterThanOrEqual(2)
        expect(h264Frames[0].config).toBe(true)
        expect(h264Frames[1].keyFrame).toBe(true)

        stream.stop()
        expect(sources[0].stopped).toBe(true)
    })

    it('probes capabilities asynchronously when switching off passthrough with no cached capabilities', async () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawned: Array<{ args: readonly string[]; child: FakeFfmpegChild }> = []
        const probeCapabilities = vi.fn(async () => ALL_CAPS)
        let clock = 3_000

        const metas: Array<{ width: number; height: number }> = []
        const mjpegFallbacks: Buffer[] = []

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: (m) => metas.push(m),
                onFrame: () => {},
                onFallbackToMjpeg: (f) => mjpegFallbacks.push(f),
                onError: () => {},
            },
            {
                quality: 'smooth',
                preferMjpegPassthrough: true,
                probeCapabilities,
                createMjpegStream: factory,
                spawnFn: (_cmd: string, args: readonly string[]) => {
                    const child = createFakeFfmpegChild()
                    spawned.push({ args, child })
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
                now: () => clock,
            }
        )

        stream.start()
        const frame = buildMinimalJpeg(1206, 2622, 0x31)
        sources[0].callbacks.onFrame(frame)
        expect(mjpegFallbacks).toHaveLength(1)
        expect(probeCapabilities).not.toHaveBeenCalled()
        expect(spawned).toHaveLength(0)

        stream.setPreferMjpegPassthrough(false)
        expect(probeCapabilities).toHaveBeenCalledTimes(1)
        await vi.waitFor(() => {
            expect(spawned).toHaveLength(1)
        })
        expect(metas).toHaveLength(1)
        expect(stream.getActiveEncoder()).toBe('h264_videotoolbox')
        expect(stream.isInMjpegFallback()).toBe(false)

        stream.stop()

        // Unavailable capabilities -> stays in true MJPEG fallback.
        const { sources: sources2, factory: factory2 } = createFakeMjpegFactory()
        const stream2 = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: () => {},
                onFrame: () => {},
                onFallbackToMjpeg: () => {},
                onError: () => {},
            },
            {
                quality: 'smooth',
                preferMjpegPassthrough: true,
                probeCapabilities: async () => ({
                    available: false,
                    h264Videotoolbox: false,
                    libx264: false,
                    preferredEncoder: null,
                }),
                createMjpegStream: factory2,
                spawnFn: vi.fn(),
                idleFlushMs: 0,
                now: () => 1_000,
            }
        )
        stream2.start()
        sources2[0].callbacks.onFrame(buildMinimalJpeg(1206, 2622))
        stream2.setPreferMjpegPassthrough(false)
        await vi.waitFor(() => {
            expect(stream2.isInMjpegFallback()).toBe(true)
        })
        stream2.stop()
    })

    it('updates quality and MJPEG stream in passthrough mode without spawning or restarting ffmpeg', () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawnFn = vi.fn()
        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: () => {},
                onFrame: () => {},
                onFallbackToMjpeg: () => {},
                onError: () => {},
            },
            {
                quality: 'smooth',
                capabilities: ALL_CAPS,
                preferMjpegPassthrough: true,
                createMjpegStream: factory,
                spawnFn,
                idleFlushMs: 0,
                now: () => 1_000,
            }
        )

        stream.start()
        sources[0].callbacks.onFrame(buildMinimalJpeg(1320, 2868))
        const prevQuality = stream.getQuality()
        const updated = stream.setQuality('hd')
        expect(updated.preset).toBe('hd')
        expect(prevQuality.preset).toBe('smooth')
        expect(sources[0].setQuality).toHaveBeenCalledWith('hd', { reconnect: false })
        expect(spawnFn).not.toHaveBeenCalled()

        stream.stop()
    })

    it('waits cleanly for the next frame when switching off passthrough before any frame arrives, including during async capability probe', async () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawned: Array<{ args: readonly string[]; child: FakeFfmpegChild }> = []
        const errors: string[] = []
        const metas: Array<{ width: number; height: number }> = []
        const mjpegFallbacks: Buffer[] = []

        let resolveProbe!: (caps: FfmpegH264Capabilities) => void
        const probeCapabilities = vi.fn(
            () =>
                new Promise<FfmpegH264Capabilities>((resolve) => {
                    resolveProbe = resolve
                })
        )

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: (m) => metas.push(m),
                onFrame: () => {},
                onFallbackToMjpeg: (f) => mjpegFallbacks.push(f),
                onError: (e) => errors.push(e),
            },
            {
                quality: 'smooth',
                preferMjpegPassthrough: true,
                probeCapabilities,
                createMjpegStream: factory,
                spawnFn: (_cmd: string, args: readonly string[]) => {
                    const child = createFakeFfmpegChild()
                    spawned.push({ args, child })
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
                now: () => 1_000,
            }
        )

        stream.start()
        // Switch off passthrough before any frame arrives -> triggers async probe without error.
        stream.setPreferMjpegPassthrough(false)
        expect(probeCapabilities).toHaveBeenCalledTimes(1)
        expect(spawned).toHaveLength(0)
        expect(errors).toEqual([])

        // A JPEG frame arrives while probe is still in flight -> must NOT falsely enter MJPEG fallback.
        const earlyFrame = buildMinimalJpeg(1206, 2622, 0x51)
        sources[0].callbacks.onFrame(earlyFrame)
        expect(stream.isInMjpegFallback()).toBe(false)
        expect(mjpegFallbacks).toHaveLength(0)
        expect(spawned).toHaveLength(0)

        // Probe completes -> immediately emits meta and spawns ffmpeg seeded with the buffered frame.
        resolveProbe(ALL_CAPS)
        await vi.waitFor(() => {
            expect(spawned).toHaveLength(1)
        })
        expect(metas).toHaveLength(1)
        expect(spawned[0].child.stdin.writtenChunks[0]).toEqual(earlyFrame)
        expect(stream.isInMjpegFallback()).toBe(false)
        stream.stop()

        // Cached capabilities + switch off before any frame -> waits for next frame to spawn.
        const { sources: sources2, factory: factory2 } = createFakeMjpegFactory()
        const spawned2: FakeFfmpegChild[] = []
        const metas2: Array<{ width: number; height: number }> = []
        const stream2 = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: (m) => metas2.push(m),
                onFrame: () => {},
                onFallbackToMjpeg: () => {},
                onError: (e) => errors.push(e),
            },
            {
                quality: 'smooth',
                capabilities: ALL_CAPS,
                preferMjpegPassthrough: true,
                createMjpegStream: factory2,
                spawnFn: () => {
                    const child = createFakeFfmpegChild()
                    spawned2.push(child)
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
                now: () => 2_000,
            }
        )
        stream2.start()
        stream2.setPreferMjpegPassthrough(false)
        expect(spawned2).toHaveLength(0)
        expect(metas2).toHaveLength(0)

        const firstFrame = buildMinimalJpeg(1206, 2622, 0x52)
        sources2[0].callbacks.onFrame(firstFrame)
        expect(metas2).toHaveLength(1)
        expect(spawned2).toHaveLength(1)
        expect(spawned2[0].stdin.writtenChunks).toHaveLength(2)
        expect(errors).toEqual([])
        stream2.stop()
    })

    it('clears triedEncoders when switching back from passthrough so Tier 2 libx264 fallback remains available', () => {
        const { sources, factory } = createFakeMjpegFactory()
        const spawned: Array<{ args: readonly string[]; child: FakeFfmpegChild }> = []

        const stream = new IosFfmpegH264Stream(
            'http://127.0.0.1:8100/stream.mjpeg',
            {
                onMeta: () => {},
                onFrame: () => {},
                onFallbackToMjpeg: () => {},
                onError: () => {},
            },
            {
                quality: 'standard',
                capabilities: ALL_CAPS,
                createMjpegStream: factory,
                spawnFn: (_cmd: string, args: readonly string[]) => {
                    const child = createFakeFfmpegChild()
                    spawned.push({ args, child })
                    return child as unknown as ChildProcess
                },
                idleFlushMs: 0,
                now: () => 1_000,
            }
        )

        stream.start()
        sources[0].callbacks.onFrame(buildMinimalJpeg(1206, 2622, 0x61))
        expect(spawned[0].args).toContain('h264_videotoolbox')

        // Tier 1 fails -> falls back to Tier 2 (libx264), recording both encoders as tried.
        spawned[0].child.emit('error', new Error('vt init failed'))
        expect(spawned).toHaveLength(2)
        expect(spawned[1].args).toContain('libx264')

        // Switch to passthrough and back to H.264 -> triedEncoders is cleared.
        stream.setPreferMjpegPassthrough(true)
        stream.setPreferMjpegPassthrough(false)
        expect(spawned).toHaveLength(3)
        expect(spawned[2].args).toContain('h264_videotoolbox')

        // If Tier 1 fails again, Tier 2 (libx264) is still tried instead of dropping straight to MJPEG.
        spawned[2].child.emit('error', new Error('vt init failed again'))
        expect(spawned).toHaveLength(4)
        expect(spawned[3].args).toContain('libx264')
        expect(stream.isInMjpegFallback()).toBe(false)

        stream.stop()
    })
})
