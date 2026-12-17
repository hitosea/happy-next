/**
 * Real-time `ffmpeg` H.264 transcoder for macOS iOS Simulator streams (`serve-sim` MJPEG -> Annex-B H.264).
 *
 * Implements 3-tier automatic degradation:
 *   1. `h264_videotoolbox` (macOS Apple Silicon / Intel hardware H.264 encoder)
 *   2. `libx264` (ultrafast / zerolatency software H.264 encoder)
 *   3. Direct MJPEG passthrough fallback (zero-crash fallback when ffmpeg/encoders are unavailable)
 */

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { platform as osPlatform } from 'node:os'
import {
    MjpegFrameStream,
    type MjpegFrameStreamCallbacks,
    type MjpegFrameStreamOptions,
} from './mjpeg-stream'
import {
    DEFAULT_IOS_STREAM_QUALITY,
    getIosStreamQualityConfig,
    type IosFfmpegH264Encoder,
    type IosStreamQualityConfig,
    type IosStreamQualityPreset,
} from './types'

export type FfmpegH264Encoder = IosFfmpegH264Encoder

export interface FfmpegH264Capabilities {
    available: boolean
    path?: string
    h264Videotoolbox: boolean
    libx264: boolean
    preferredEncoder: FfmpegH264Encoder | null
}

export type FfmpegExecFileFn = (
    file: string,
    args: readonly string[],
    options: { timeout: number }
) => Promise<{ stdout: string; stderr: string }>

export interface ProbeFfmpegOptions {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    execFileFn?: FfmpegExecFileFn
    bypassCache?: boolean
}

export interface AnnexBH264Packet {
    config: boolean
    keyFrame: boolean
    data: Buffer
}

export interface IosFfmpegH264StreamCallbacks {
    onMeta: (meta: { width: number; height: number }) => void
    onFrame: (frame: AnnexBH264Packet) => void
    onFallbackToMjpeg: (frame: Buffer, reason?: string) => void
    onError: (message: string) => void
}

export type MjpegStreamLike = Pick<MjpegFrameStream, 'start' | 'stop' | 'setQuality'>

export interface IosFfmpegH264StreamOptions {
    quality?: IosStreamQualityPreset
    raw?: boolean
    streamKey?: string
    capabilities?: FfmpegH264Capabilities
    probeCapabilities?: () => Promise<FfmpegH264Capabilities>
    platform?: NodeJS.Platform
    spawnFn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
    createMjpegStream?: (
        streamUrl: string,
        callbacks: MjpegFrameStreamCallbacks,
        options: MjpegFrameStreamOptions
    ) => MjpegStreamLike
    idleFlushMs?: number
    now?: () => number
    /** Skip `ffmpeg` and pass JPEG frames through directly while listeners are LAN-direct only. */
    preferMjpegPassthrough?: boolean
}

const PROBE_TIMEOUT_MS = 3_000
const PROBE_MAX_BUFFER_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_PENDING_H264_BYTES = 8 * 1024 * 1024
const DEFAULT_IDLE_FLUSH_MS = 15
const SIGKILL_FALLBACK_MS = 1_500
const MAX_CAPTURED_STDERR_BYTES = 4_096

const ANNEX_B_4BYTE_START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01])
const H264_VIDEOTOOLBOX_RE = /(?:^|\s)h264_videotoolbox(?:\s|$)/m
const LIBX264_RE = /(?:^|\s)libx264(?:\s|$)/m

let cachedDefaultCapabilities: FfmpegH264Capabilities | null = null

export function clearFfmpegCapabilitiesCache(): void {
    cachedDefaultCapabilities = null
}

function defaultExecFileFn(
    file: string,
    args: readonly string[],
    options: { timeout: number }
): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        execFile(
            file,
            [...args],
            {
                timeout: options.timeout,
                maxBuffer: PROBE_MAX_BUFFER_BYTES,
                encoding: 'utf8',
            },
            (error, stdout, stderr) => {
                if (error) {
                    reject(error)
                    return
                }
                resolve({
                    stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
                    stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
                })
            }
        )
    })
}

function buildFfmpegCandidatePaths(env: NodeJS.ProcessEnv): string[] {
    const rawCandidates = [
        env.HAPPY_FFMPEG_PATH?.trim(),
        '/opt/homebrew/bin/ffmpeg',
        '/usr/local/bin/ffmpeg',
        'ffmpeg',
    ]
    const seen = new Set<string>()
    const result: string[] = []
    for (const candidate of rawCandidates) {
        if (candidate && !seen.has(candidate)) {
            seen.add(candidate)
            result.push(candidate)
        }
    }
    return result
}

/**
 * Probes for a working `ffmpeg` binary and checks support for `h264_videotoolbox` and `libx264`.
 * Cached by default; custom overrides bypass the module cache for deterministic testing.
 */
export async function probeFfmpegH264Capabilities(
    options: ProbeFfmpegOptions = {}
): Promise<FfmpegH264Capabilities> {
    const hasCustomOverrides =
        options.platform !== undefined ||
        options.env !== undefined ||
        options.execFileFn !== undefined ||
        options.bypassCache === true

    if (!hasCustomOverrides && cachedDefaultCapabilities) {
        return cachedDefaultCapabilities
    }

    const hostPlatform = options.platform ?? osPlatform()
    if (hostPlatform !== 'darwin') {
        const unavailable: FfmpegH264Capabilities = {
            available: false,
            h264Videotoolbox: false,
            libx264: false,
            preferredEncoder: null,
        }
        if (!hasCustomOverrides) {
            cachedDefaultCapabilities = unavailable
        }
        return unavailable
    }

    const env = options.env ?? process.env
    const execFn = options.execFileFn ?? defaultExecFileFn
    const candidates = buildFfmpegCandidatePaths(env)

    let firstWorkingWithoutH264: FfmpegH264Capabilities | null = null

    for (const candidate of candidates) {
        try {
            const { stdout, stderr } = await execFn(candidate, ['-hide_banner', '-encoders'], {
                timeout: PROBE_TIMEOUT_MS,
            })
            const combined = `${stdout}\n${stderr}`
            const h264Videotoolbox = H264_VIDEOTOOLBOX_RE.test(combined)
            const libx264 = LIBX264_RE.test(combined)
            const preferredEncoder: FfmpegH264Encoder | null = h264Videotoolbox
                ? 'h264_videotoolbox'
                : libx264
                  ? 'libx264'
                  : null

            const caps: FfmpegH264Capabilities = {
                available: true,
                path: candidate,
                h264Videotoolbox,
                libx264,
                preferredEncoder,
            }

            if (preferredEncoder !== null) {
                if (!hasCustomOverrides) {
                    cachedDefaultCapabilities = caps
                }
                return caps
            }

            firstWorkingWithoutH264 ??= caps
        } catch {
            // Try next candidate path.
        }
    }

    const finalResult: FfmpegH264Capabilities = firstWorkingWithoutH264 ?? {
        available: false,
        h264Videotoolbox: false,
        libx264: false,
        preferredEncoder: null,
    }
    if (!hasCustomOverrides) {
        cachedDefaultCapabilities = finalResult
    }
    return finalResult
}

/**
 * Pure argument builder for real-time MJPEG-pipe -> Annex-B H.264 transcoding.
 */
export function buildFfmpegH264Args(
    config: IosStreamQualityConfig,
    encoder: FfmpegH264Encoder
): string[] {
    const inputArgs = [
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
        String(config.fps),
        '-i',
        'pipe:0',
        '-an',
    ]

    const pixelFormat = encoder === 'h264_videotoolbox' ? 'nv12' : 'yuv420p'
    const scaleFilter =
        config.maxHeight <= 0
            ? `scale=trunc(iw/2)*2:trunc(ih/2)*2,format=${pixelFormat}`
            : `scale=w=${config.maxHeight}:h=${config.maxHeight}:force_original_aspect_ratio=decrease:force_divisible_by=2,format=${pixelFormat}`
    const gopSize = String(Math.max(15, Math.min(30, config.fps)))

    if (encoder === 'h264_videotoolbox') {
        return [
            ...inputArgs,
            '-vf',
            scaleFilter,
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
            String(config.bitRateBps),
            '-g',
            gopSize,
            '-bf',
            '0',
            '-flush_packets',
            '1',
            '-f',
            'h264',
            'pipe:1',
        ]
    }

    return [
        ...inputArgs,
        '-vf',
        scaleFilter,
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-profile:v',
        'baseline',
        '-b:v',
        String(config.bitRateBps),
        '-maxrate',
        String(Math.round(config.bitRateBps * 1.3)),
        '-bufsize',
        String(config.bitRateBps),
        '-g',
        gopSize,
        '-bf',
        '0',
        '-flush_packets',
        '1',
        '-f',
        'h264',
        'pipe:1',
    ]
}

/**
 * Parses JPEG SOF header dimensions (`width`, `height`) without decoding pixel data.
 */
export function parseJpegHeaderDimensions(buf: Buffer): { width: number; height: number } | null {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
        return null
    }
    let offset = 2
    while (offset + 4 <= buf.length) {
        if (buf[offset] !== 0xff) {
            offset += 1
            continue
        }
        while (offset < buf.length && buf[offset] === 0xff) {
            offset += 1
        }
        if (offset >= buf.length) {
            break
        }
        const marker = buf[offset]
        offset += 1
        if (
            marker === 0xd8 ||
            marker === 0xd9 ||
            (marker >= 0xd0 && marker <= 0xd7) ||
            marker === 0x01
        ) {
            continue
        }
        if (offset + 2 > buf.length) {
            break
        }
        const segmentLength = buf.readUInt16BE(offset)
        if (segmentLength < 2 || offset + segmentLength > buf.length) {
            break
        }
        if (
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf)
        ) {
            if (offset + 7 <= buf.length) {
                const height = buf.readUInt16BE(offset + 3)
                const width = buf.readUInt16BE(offset + 5)
                if (width > 0 && height > 0) {
                    return { width, height }
                }
            }
            break
        }
        offset += segmentLength
    }
    return null
}

/**
 * Computes the even output `(width, height)` produced by ffmpeg's scale filter.
 * When `maxSize <= 0` (native preset), preserves the source dimensions truncated to even values.
 */
export function computeScaledEvenDimensions(
    srcWidth: number,
    srcHeight: number,
    maxSize: number
): { width: number; height: number } {
    const safeW = Math.max(2, Math.floor(srcWidth))
    const safeH = Math.max(2, Math.floor(srcHeight))
    if (maxSize <= 0) {
        return {
            width: Math.max(2, Math.floor(safeW / 2) * 2),
            height: Math.max(2, Math.floor(safeH / 2) * 2),
        }
    }
    const safeMax = Math.max(2, Math.floor(maxSize))
    const scale = Math.min(safeMax / safeW, safeMax / safeH)
    const evenMax = Math.max(2, Math.floor(safeMax / 2) * 2)
    const toEven = (value: number): number => Math.max(2, Math.min(evenMax, Math.round(value / 2) * 2))
    return {
        width: toEven(safeW * scale),
        height: toEven(safeH * scale),
    }
}

interface StartCodeMatch {
    offset: number
    length: 3 | 4
}

function findAnnexBStartCodes(buf: Buffer): StartCodeMatch[] {
    const matches: StartCodeMatch[] = []
    const len = buf.length
    let i = 0
    while (i <= len - 3) {
        if (buf[i] === 0x00 && buf[i + 1] === 0x00) {
            if (i + 3 < len && buf[i + 2] === 0x00 && buf[i + 3] === 0x01) {
                matches.push({ offset: i, length: 4 })
                i += 4
                continue
            }
            if (buf[i + 2] === 0x01) {
                matches.push({ offset: i, length: 3 })
                i += 3
                continue
            }
        }
        i += 1
    }
    return matches
}

function normalizeTo4ByteAnnexB(rawNal: Buffer, startCodeLen: 3 | 4): Buffer {
    const body = rawNal.subarray(startCodeLen)
    if (startCodeLen === 4) {
        return Buffer.from(rawNal)
    }
    return Buffer.concat([ANNEX_B_4BYTE_START_CODE, body])
}

/**
 * Incremental Annex-B H.264 byte-stream assembler.
 *
 * Splits continuous `ffmpeg -f h264 pipe:1` output on `00 00 00 01` / `00 00 01` start codes,
 * combines SPS(7) + PPS(8) into `{ config: true, keyFrame: false }` packets, emits IDR(5) as
 * `{ config: false, keyFrame: true }` and non-IDR(1) as `{ config: false, keyFrame: false }`,
 * and drops non-VCL AUD(9) / SEI(6) / filler(12) units.
 */
export class AnnexBH264StreamAssembler {
    private pending: Buffer = Buffer.alloc(0)
    private pendingSps: Buffer | null = null
    private pendingPps: Buffer | null = null
    private lastSps: Buffer | null = null
    private lastPps: Buffer | null = null

    constructor(private readonly maxPendingBytes = DEFAULT_MAX_PENDING_H264_BYTES) {}

    hasPending(): boolean {
        return this.pending.length > 0
    }

    reset(): void {
        this.pending = Buffer.alloc(0)
        this.pendingSps = null
        this.pendingPps = null
        this.lastSps = null
        this.lastPps = null
    }

    push(chunk: Buffer): AnnexBH264Packet[] {
        if (chunk.length === 0) {
            return []
        }

        const buf = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk
        const startCodes = findAnnexBStartCodes(buf)

        if (startCodes.length === 0) {
            // Keep at most the last 3 bytes in case they form the prefix of a split start code.
            const keep = Math.min(buf.length, 3)
            this.pending = Buffer.from(buf.subarray(buf.length - keep))
            return []
        }

        const packets: AnnexBH264Packet[] = []
        for (let i = 0; i < startCodes.length - 1; i += 1) {
            const current = startCodes[i]
            const next = startCodes[i + 1]
            const rawNal = buf.subarray(current.offset, next.offset)
            this.consumeNalUnit(rawNal, current.length, packets)
        }

        const tailStart = startCodes[startCodes.length - 1].offset
        const tail = buf.subarray(tailStart)
        if (tail.length > this.maxPendingBytes) {
            this.pending = Buffer.alloc(0)
        } else {
            this.pending = Buffer.from(tail)
        }

        return packets
    }

    /**
     * Flushes any trailing NAL unit currently buffered in `pending` (e.g. on EOF).
     */
    flush(): AnnexBH264Packet[] {
        if (this.pending.length === 0) {
            return []
        }
        const buf = this.pending
        this.pending = Buffer.alloc(0)
        const startCodes = findAnnexBStartCodes(buf)
        if (startCodes.length === 0) {
            return []
        }
        const packets: AnnexBH264Packet[] = []
        for (let i = 0; i < startCodes.length; i += 1) {
            const current = startCodes[i]
            const end = i + 1 < startCodes.length ? startCodes[i + 1].offset : buf.length
            this.consumeNalUnit(buf.subarray(current.offset, end), current.length, packets)
        }
        this.flushPendingConfigIfPartial(packets)
        return packets
    }

    /**
     * Flushes a trailing complete VCL slice (IDR type 5 or non-IDR type 1) when stdout has gone
     * briefly idle after `-flush_packets 1`, without corrupting partial start codes or incomplete
     * SPS/PPS pairs.
     */
    flushTrailingVcl(): AnnexBH264Packet[] {
        if (this.pending.length < 5) {
            return []
        }
        const startCodes = findAnnexBStartCodes(this.pending)
        if (startCodes.length !== 1 || startCodes[0].offset !== 0) {
            return []
        }
        const scLen = startCodes[0].length
        if (this.pending.length <= scLen + 1) {
            return []
        }
        // Avoid flushing if trailing zero bytes might be a split next start code.
        if (this.pending[this.pending.length - 1] === 0x00) {
            return []
        }
        const nalType = this.pending[scLen] & 0x1f
        if (nalType !== 1 && nalType !== 5) {
            return []
        }

        const buf = this.pending
        this.pending = Buffer.alloc(0)
        const packets: AnnexBH264Packet[] = []
        this.consumeNalUnit(buf, scLen, packets)
        return packets
    }

    private consumeNalUnit(
        rawNal: Buffer,
        startCodeLen: 3 | 4,
        out: AnnexBH264Packet[]
    ): void {
        if (rawNal.length <= startCodeLen) {
            return
        }
        const nalHeader = rawNal[startCodeLen]
        // Ignore forbidden_zero_bit == 1 malformed NALs
        if ((nalHeader & 0x80) !== 0) {
            return
        }
        const nalType = nalHeader & 0x1f

        // Drop non-VCL delimiter / metadata / filler units.
        if (nalType === 6 || nalType === 9 || nalType === 12) {
            return
        }

        if (nalType === 7) {
            const sps = normalizeTo4ByteAnnexB(rawNal, startCodeLen)
            this.pendingSps = sps
            this.lastSps = sps
            this.emitConfigIfComplete(out)
            return
        }

        if (nalType === 8) {
            const pps = normalizeTo4ByteAnnexB(rawNal, startCodeLen)
            this.pendingPps = pps
            this.lastPps = pps
            this.emitConfigIfComplete(out)
            return
        }

        if (nalType === 5) {
            this.flushPendingConfigIfPartial(out)
            out.push({
                config: false,
                keyFrame: true,
                data: normalizeTo4ByteAnnexB(rawNal, startCodeLen),
            })
            return
        }

        if (nalType === 1) {
            out.push({
                config: false,
                keyFrame: false,
                data: normalizeTo4ByteAnnexB(rawNal, startCodeLen),
            })
        }
    }

    private emitConfigIfComplete(out: AnnexBH264Packet[]): void {
        if (this.pendingSps && this.pendingPps) {
            out.push({
                config: true,
                keyFrame: false,
                data: Buffer.concat([this.pendingSps, this.pendingPps]),
            })
            this.pendingSps = null
            this.pendingPps = null
        }
    }

    private flushPendingConfigIfPartial(out: AnnexBH264Packet[]): void {
        if (!this.pendingSps && !this.pendingPps) {
            return
        }
        const sps = this.pendingSps ?? this.lastSps
        const pps = this.pendingPps ?? this.lastPps
        this.pendingSps = null
        this.pendingPps = null
        if (sps && pps) {
            out.push({
                config: true,
                keyFrame: false,
                data: Buffer.concat([sps, pps]),
            })
        } else if (sps) {
            out.push({ config: true, keyFrame: false, data: sps })
        } else if (pps) {
            out.push({ config: true, keyFrame: false, data: pps })
        }
    }
}

/**
 * Manages a `serve-sim` MJPEG source + real-time `ffmpeg` H.264 transcoder with:
 * - Immediate scaled `(width, height)` metadata + double first-frame priming (~140ms startup)
 * - FPS throttling + backpressure-safe latest-frame drop policy
 * - 3-tier automatic degradation (`h264_videotoolbox` -> `libx264` -> raw MJPEG passthrough)
 * - Automatic `ffmpeg` restart on portrait <-> landscape orientation rotation
 * - Zombie-free `stop()` cleanup
 */
export class IosFfmpegH264Stream {
    private readonly baseStreamUrl: string
    private readonly callbacks: IosFfmpegH264StreamCallbacks
    private readonly raw: boolean
    private readonly streamKey?: string
    private readonly hostPlatform: NodeJS.Platform
    private readonly spawnFn: (
        command: string,
        args: readonly string[],
        options: SpawnOptions
    ) => ChildProcess
    private readonly createMjpegStreamFn: (
        streamUrl: string,
        callbacks: MjpegFrameStreamCallbacks,
        options: MjpegFrameStreamOptions
    ) => MjpegStreamLike
    private readonly probeCapabilitiesFn: () => Promise<FfmpegH264Capabilities>
    private readonly idleFlushMs: number
    private readonly now: () => number

    private qualityConfig: IosStreamQualityConfig
    private minFrameIntervalMs: number
    private preferMjpegPassthrough: boolean
    private capabilities: FfmpegH264Capabilities | null
    private probingCapabilities = false
    private activeEncoder: FfmpegH264Encoder | null = null
    private triedEncoders = new Set<FfmpegH264Encoder>()
    private inMjpegFallback = false

    private mjpegStream: MjpegStreamLike | null = null
    private ffmpegProcess: ChildProcess | null = null
    private readonly assembler = new AnnexBH264StreamAssembler()
    private idleFlushTimer: NodeJS.Timeout | null = null

    private started = false
    private stopped = false
    private receivedFirstFrame = false
    private hasEmittedH264Frame = false
    private currentOrientation: 'portrait' | 'landscape' | null = null
    private latestJpeg: Buffer | null = null
    private lastAcceptedAt = 0
    private stdinBackpressured = false
    private pendingFrameForDrain: Buffer | null = null

    constructor(
        streamUrl: string,
        callbacks: IosFfmpegH264StreamCallbacks,
        options: IosFfmpegH264StreamOptions = {}
    ) {
        this.baseStreamUrl = streamUrl
        this.callbacks = callbacks
        this.raw = options.raw ?? true
        this.streamKey = options.streamKey
        this.hostPlatform = options.platform ?? osPlatform()
        this.spawnFn = options.spawnFn ?? spawn
        this.createMjpegStreamFn =
            options.createMjpegStream ??
            ((url, cbs, opts) => new MjpegFrameStream(url, cbs, opts))
        this.probeCapabilitiesFn =
            options.probeCapabilities ??
            (() => probeFfmpegH264Capabilities({ platform: this.hostPlatform }))
        this.idleFlushMs = options.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS
        this.now = options.now ?? (() => Date.now())

        this.qualityConfig = getIosStreamQualityConfig(options.quality ?? DEFAULT_IOS_STREAM_QUALITY)
        this.minFrameIntervalMs = Math.floor(1_000 / this.qualityConfig.fps)
        this.capabilities = options.capabilities ?? null
        this.preferMjpegPassthrough = options.preferMjpegPassthrough === true
    }

    getQuality(): IosStreamQualityConfig {
        return this.qualityConfig
    }

    getActiveEncoder(): FfmpegH264Encoder | null {
        return this.activeEncoder
    }

    isInMjpegFallback(): boolean {
        return this.inMjpegFallback
    }

    start(): void {
        if (this.started && !this.stopped) {
            return
        }
        this.stopped = false
        this.started = true
        this.receivedFirstFrame = false
        this.hasEmittedH264Frame = false
        this.currentOrientation = null
        this.latestJpeg = null
        this.lastAcceptedAt = 0
        this.stdinBackpressured = false
        this.pendingFrameForDrain = null
        this.triedEncoders.clear()
        this.inMjpegFallback = false
        this.activeEncoder = null
        this.probingCapabilities = false
        this.assembler.reset()

        if (this.preferMjpegPassthrough) {
            this.startMjpegSource()
            return
        }

        if (this.capabilities) {
            this.initializeWithCapabilities(this.capabilities)
            return
        }

        this.triggerCapabilitiesProbe()
    }

    setPreferMjpegPassthrough(enabled: boolean): void {
        if (this.preferMjpegPassthrough === enabled) {
            return
        }
        this.preferMjpegPassthrough = enabled

        if (enabled) {
            if (!this.started || this.stopped) {
                return
            }
            this.killFfmpegProcess()
            this.assembler.reset()
            this.hasEmittedH264Frame = false
            this.startMjpegSource()
            if (this.latestJpeg) {
                this.lastAcceptedAt = this.now()
                this.callbacks.onFallbackToMjpeg(this.latestJpeg)
            }
            return
        }

        if (!this.started || this.stopped || this.inMjpegFallback) {
            return
        }

        if (this.capabilities) {
            this.resumeH264WithCapabilities(this.capabilities)
            return
        }

        this.triggerCapabilitiesProbe()
    }

    private triggerCapabilitiesProbe(): void {
        if (this.probingCapabilities) {
            return
        }
        this.probingCapabilities = true
        void this.probeCapabilitiesFn()
            .then((caps) => {
                this.probingCapabilities = false
                if (this.stopped || !this.started) {
                    return
                }
                this.capabilities = caps
                if (this.preferMjpegPassthrough) {
                    this.startMjpegSource()
                    return
                }
                if (!this.mjpegStream) {
                    this.initializeWithCapabilities(caps)
                } else {
                    this.resumeH264WithCapabilities(caps)
                }
            })
            .catch((error) => {
                this.probingCapabilities = false
                if (this.stopped || !this.started) {
                    return
                }
                this.capabilities = {
                    available: false,
                    h264Videotoolbox: false,
                    libx264: false,
                    preferredEncoder: null,
                }
                if (this.preferMjpegPassthrough) {
                    this.startMjpegSource()
                    return
                }
                this.activeEncoder = null
                this.inMjpegFallback = true
                this.startMjpegSource()
                if (error instanceof Error) {
                    this.callbacks.onError(error.message)
                }
            })
    }

    private resumeH264WithCapabilities(caps: FfmpegH264Capabilities): void {
        if (this.stopped || !this.started || this.preferMjpegPassthrough) {
            return
        }
        this.triedEncoders.clear()
        if (!caps.available || !caps.preferredEncoder) {
            this.activeEncoder = null
            this.inMjpegFallback = true
            this.startMjpegSource()
            return
        }
        this.activeEncoder = caps.preferredEncoder
        this.inMjpegFallback = false
        this.startMjpegSource()
        const latest = this.latestJpeg
        if (!latest) {
            this.receivedFirstFrame = false
            return
        }
        const dims = parseJpegHeaderDimensions(latest)
        if (dims) {
            this.currentOrientation = dims.width > dims.height ? 'landscape' : 'portrait'
            this.callbacks.onMeta(
                computeScaledEvenDimensions(
                    dims.width,
                    dims.height,
                    this.qualityConfig.maxHeight
                )
            )
        }
        this.receivedFirstFrame = true
        this.lastAcceptedAt = this.now()
        if (!this.ffmpegProcess) {
            this.spawnFfmpegForEncoder(this.activeEncoder, latest)
        }
    }

    setQuality(preset: IosStreamQualityPreset): IosStreamQualityConfig {
        const nextConfig = getIosStreamQualityConfig(preset)
        const changed = nextConfig.preset !== this.qualityConfig.preset
        this.qualityConfig = nextConfig
        this.minFrameIntervalMs = Math.floor(1_000 / nextConfig.fps)

        if (this.mjpegStream) {
            // `serve-sim` ignores URL quality parameters, so avoid tearing down the HTTP connection.
            this.mjpegStream.setQuality(preset, { reconnect: false })
        }

        if (
            changed &&
            this.started &&
            !this.stopped &&
            !this.preferMjpegPassthrough &&
            !this.inMjpegFallback &&
            this.activeEncoder
        ) {
            const latest = this.latestJpeg
            if (latest) {
                const dims = parseJpegHeaderDimensions(latest)
                if (dims) {
                    const scaled = computeScaledEvenDimensions(
                        dims.width,
                        dims.height,
                        this.qualityConfig.maxHeight
                    )
                    this.callbacks.onMeta(scaled)
                }
                this.restartFfmpegProcess(this.activeEncoder, latest)
            } else {
                this.killFfmpegProcess()
            }
        }

        return this.qualityConfig
    }

    stop(): void {
        this.stopped = true
        this.started = false
        this.probingCapabilities = false
        this.clearIdleFlushTimer()
        if (this.mjpegStream) {
            this.mjpegStream.stop()
            this.mjpegStream = null
        }
        this.killFfmpegProcess()
        this.assembler.reset()
        this.pendingFrameForDrain = null
        this.latestJpeg = null
        this.stdinBackpressured = false
    }

    private initializeWithCapabilities(caps: FfmpegH264Capabilities): void {
        if (caps.available && caps.preferredEncoder) {
            this.activeEncoder = caps.preferredEncoder
            this.inMjpegFallback = false
        } else {
            this.activeEncoder = null
            this.inMjpegFallback = true
        }
        this.startMjpegSource()
    }

    private startMjpegSource(): void {
        if (this.stopped || this.mjpegStream) {
            return
        }
        const stream = this.createMjpegStreamFn(
            this.baseStreamUrl,
            {
                onFrame: (frame) => this.handleInputJpeg(frame),
                onError: (message) => {
                    if (!this.stopped) {
                        this.callbacks.onError(message)
                    }
                },
            },
            {
                quality: this.qualityConfig.preset,
                raw: this.raw,
                streamKey: this.streamKey,
            }
        )
        this.mjpegStream = stream
        stream.start()
    }

    private handleInputJpeg(frame: Buffer): void {
        if (this.stopped || frame.length === 0) {
            return
        }

        this.latestJpeg = frame
        const dims = parseJpegHeaderDimensions(frame)
        const now = this.now()

        if (this.preferMjpegPassthrough) {
            if (this.lastAcceptedAt > 0 && now - this.lastAcceptedAt < this.minFrameIntervalMs) {
                return
            }
            this.lastAcceptedAt = now
            this.callbacks.onFallbackToMjpeg(frame)
            return
        }

        if (this.inMjpegFallback) {
            if (this.lastAcceptedAt > 0 && now - this.lastAcceptedAt < this.minFrameIntervalMs) {
                return
            }
            this.lastAcceptedAt = now
            this.callbacks.onFallbackToMjpeg(frame)
            return
        }

        if (this.probingCapabilities) {
            return
        }

        if (!this.receivedFirstFrame) {
            this.receivedFirstFrame = true
            if (dims) {
                this.currentOrientation = dims.width > dims.height ? 'landscape' : 'portrait'
                const scaled = computeScaledEvenDimensions(
                    dims.width,
                    dims.height,
                    this.qualityConfig.maxHeight
                )
                this.callbacks.onMeta(scaled)
            }

            if (!this.activeEncoder) {
                this.enterMjpegFallback('No ffmpeg H.264 encoder available.', frame)
                return
            }

            this.lastAcceptedAt = now
            this.spawnFfmpegForEncoder(this.activeEncoder, frame)
            return
        }

        // Detect portrait <-> landscape orientation switch and restart ffmpeg cleanly
        // so viewers receive updated SPS/PPS and resolution metadata.
        if (dims) {
            const nextOrientation: 'portrait' | 'landscape' =
                dims.width > dims.height ? 'landscape' : 'portrait'
            if (this.currentOrientation !== null && nextOrientation !== this.currentOrientation) {
                this.currentOrientation = nextOrientation
                const scaled = computeScaledEvenDimensions(
                    dims.width,
                    dims.height,
                    this.qualityConfig.maxHeight
                )
                this.callbacks.onMeta(scaled)
                this.lastAcceptedAt = now
                if (this.activeEncoder) {
                    this.restartFfmpegProcess(this.activeEncoder, frame)
                }
                return
            }
            if (this.currentOrientation === null) {
                this.currentOrientation = nextOrientation
            }
        }

        // FPS rate-limiting
        if (this.lastAcceptedAt > 0 && now - this.lastAcceptedAt < this.minFrameIntervalMs) {
            return
        }
        this.lastAcceptedAt = now

        if (!this.ffmpegProcess) {
            if (this.activeEncoder) {
                this.spawnFfmpegForEncoder(this.activeEncoder, frame)
            }
            return
        }

        if (this.stdinBackpressured) {
            // Retain only the freshest frame while stdin is draining; never queue memory.
            this.pendingFrameForDrain = frame
            return
        }

        this.writeFrameToStdin(frame)
    }

    private restartFfmpegProcess(encoder: FfmpegH264Encoder, seedFrame: Buffer): void {
        this.killFfmpegProcess()
        this.spawnFfmpegForEncoder(encoder, seedFrame)
    }

    private spawnFfmpegForEncoder(encoder: FfmpegH264Encoder, seedFrame: Buffer): void {
        if (this.stopped) {
            return
        }

        const ffmpegPath = this.capabilities?.path ?? 'ffmpeg'
        const args = buildFfmpegH264Args(this.qualityConfig, encoder)

        this.triedEncoders.add(encoder)
        this.activeEncoder = encoder
        this.hasEmittedH264Frame = false
        this.stdinBackpressured = false
        this.pendingFrameForDrain = null
        this.assembler.reset()
        this.clearIdleFlushTimer()

        let child: ChildProcess
        try {
            child = this.spawnFn(ffmpegPath, args, {
                stdio: ['pipe', 'pipe', 'pipe'],
            })
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            this.handleEncoderFailure(encoder, reason)
            return
        }

        this.ffmpegProcess = child
        let failureHandled = false
        let stderrBuffer = ''

        const reportFailure = (reason: string): void => {
            if (failureHandled || this.stopped || this.ffmpegProcess !== child) {
                return
            }
            failureHandled = true
            this.killFfmpegProcess()
            this.handleEncoderFailure(encoder, reason)
        }

        child.stdin?.on('error', () => {
            // Swallow EPIPE when ffmpeg exits early during fallback or stop.
        })

        child.stdin?.on('drain', () => {
            if (this.stopped || this.ffmpegProcess !== child) {
                return
            }
            this.stdinBackpressured = false
            const next = this.pendingFrameForDrain
            this.pendingFrameForDrain = null
            if (next) {
                this.writeFrameToStdin(next)
            }
        })

        child.stdout?.on('data', (chunk: Buffer) => {
            if (this.stopped || this.ffmpegProcess !== child) {
                return
            }
            this.clearIdleFlushTimer()
            const packets = this.assembler.push(chunk)
            for (const packet of packets) {
                this.hasEmittedH264Frame = true
                this.callbacks.onFrame(packet)
            }
            if (this.assembler.hasPending() && this.idleFlushMs > 0) {
                this.idleFlushTimer = setTimeout(() => {
                    this.idleFlushTimer = null
                    if (this.stopped || this.ffmpegProcess !== child) {
                        return
                    }
                    const flushed = this.assembler.flushTrailingVcl()
                    for (const packet of flushed) {
                        this.hasEmittedH264Frame = true
                        this.callbacks.onFrame(packet)
                    }
                }, this.idleFlushMs)
                this.idleFlushTimer.unref?.()
            }
        })

        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderrBuffer.length < MAX_CAPTURED_STDERR_BYTES) {
                stderrBuffer += chunk.toString('utf8')
                if (stderrBuffer.length > MAX_CAPTURED_STDERR_BYTES) {
                    stderrBuffer = stderrBuffer.slice(-MAX_CAPTURED_STDERR_BYTES)
                }
            }
        })

        child.on('error', (error: Error) => {
            reportFailure(`ffmpeg (${encoder}) error: ${error.message}`)
        })

        child.on('exit', (code, signal) => {
            if (this.stopped || this.ffmpegProcess !== child) {
                return
            }
            // Drain any remaining buffered NAL units if the encoder exited after emitting frames.
            if (this.hasEmittedH264Frame) {
                const remaining = this.assembler.flush()
                for (const packet of remaining) {
                    this.callbacks.onFrame(packet)
                }
            }
            const detail = stderrBuffer.trim()
            const suffix = detail ? `: ${detail}` : ''
            reportFailure(
                `ffmpeg (${encoder}) exited unexpectedly (code=${String(code)}, signal=${String(signal)})${suffix}`
            )
        })

        // Prime ffmpeg with 2 copies of the initial JPEG frame so `image2pipe` immediately
        // flushes SPS/PPS + first IDR keyframe (~140ms first-frame latency).
        const ok1 = this.writeFrameToStdin(seedFrame)
        if (ok1) {
            this.writeFrameToStdin(seedFrame)
        } else {
            this.pendingFrameForDrain = seedFrame
        }
    }

    private writeFrameToStdin(frame: Buffer): boolean {
        const proc = this.ffmpegProcess
        const stdin = proc?.stdin
        if (!proc || !stdin || stdin.destroyed || !stdin.writable || proc.killed) {
            return false
        }
        try {
            const canContinue = stdin.write(frame)
            if (!canContinue) {
                this.stdinBackpressured = true
            }
            return canContinue
        } catch {
            return false
        }
    }

    private handleEncoderFailure(failedEncoder: FfmpegH264Encoder, reason: string): void {
        if (this.stopped) {
            return
        }

        // Tier 1 -> Tier 2: fall back from h264_videotoolbox to libx264 when available.
        if (
            failedEncoder === 'h264_videotoolbox' &&
            this.capabilities?.libx264 &&
            !this.triedEncoders.has('libx264')
        ) {
            this.activeEncoder = 'libx264'
            if (this.latestJpeg) {
                this.spawnFfmpegForEncoder('libx264', this.latestJpeg)
            }
            return
        }

        // Tier 2 -> Tier 3: fall back seamlessly to raw MJPEG passthrough.
        this.enterMjpegFallback(reason, this.latestJpeg)
    }

    private enterMjpegFallback(reason: string, initialFrame: Buffer | null): void {
        this.killFfmpegProcess()
        this.activeEncoder = null
        this.inMjpegFallback = true
        this.assembler.reset()
        if (initialFrame && !this.stopped) {
            this.callbacks.onFallbackToMjpeg(initialFrame, reason)
        }
    }

    private clearIdleFlushTimer(): void {
        if (this.idleFlushTimer) {
            clearTimeout(this.idleFlushTimer)
            this.idleFlushTimer = null
        }
    }

    private killFfmpegProcess(): void {
        this.clearIdleFlushTimer()
        const proc = this.ffmpegProcess
        this.ffmpegProcess = null
        this.stdinBackpressured = false
        this.pendingFrameForDrain = null
        if (!proc) {
            return
        }

        try {
            proc.stdin?.end()
        } catch {
            // Ignore write/end errors on already-closed stdin.
        }

        if (proc.exitCode == null && proc.signalCode == null) {
            try {
                proc.kill('SIGTERM')
            } catch {
                // Process already exited.
            }

            const killTimer = setTimeout(() => {
                if (proc.exitCode == null && proc.signalCode == null) {
                    try {
                        proc.kill('SIGKILL')
                    } catch {
                        // Ignore already-exited process.
                    }
                }
            }, SIGKILL_FALLBACK_MS)
            killTimer.unref?.()
            proc.once('exit', () => {
                clearTimeout(killTimer)
            })
        }
    }
}
