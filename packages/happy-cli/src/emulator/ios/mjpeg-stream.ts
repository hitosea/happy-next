/**
 * MJPEG frame parser & streaming client for `serve-sim`.
 *
 * Supports both:
 * 1. HTTP `multipart/x-mixed-replace` boundary streams (with optional `Content-Length`)
 * 2. Raw concatenated JPEG streams (`?raw=1`, SOI `0xff 0xd8` .. EOI `0xff 0xd9`)
 *
 * Includes dynamic quality preset mapping (`smooth`, `standard`, `hd`, `hd60`, `native`)
 * with FPS throttling and stream query parameter updates.
 */

import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { IosEmulatorError } from './errors'
import {
    DEFAULT_IOS_STREAM_QUALITY,
    getIosStreamQualityConfig,
    type IosStreamQualityConfig,
    type IosStreamQualityPreset,
} from './types'

const JPEG_START = Buffer.from([0xff, 0xd8])
const JPEG_END = Buffer.from([0xff, 0xd9])
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n')
const LF_HEADER_SEPARATOR = Buffer.from('\n\n')
const DEFAULT_MAX_PENDING_BYTES = 4 * 1024 * 1024
const RECONNECT_DELAY_MS = 1_000
const REQUEST_TIMEOUT_MS = 10_000

export interface MjpegFrameParseResult {
    frames: Buffer[]
    pending: Buffer
}

export interface MjpegFrameStreamCallbacks {
    onFrame: (frame: Buffer) => void
    onError: (message: string) => void
}

export interface MjpegFrameStreamOptions {
    quality?: IosStreamQualityPreset
    raw?: boolean
    streamKey?: string
    reconnectDelayMs?: number
    requestTimeoutMs?: number
    maxPendingBytes?: number
}

function trimPendingBuffer(buffer: Buffer, maxBytes: number): Buffer {
    if (buffer.length <= maxBytes) {
        return Buffer.from(buffer)
    }
    return Buffer.from(buffer.subarray(buffer.length - maxBytes))
}

/**
 * Extracts boundary token from an HTTP `Content-Type` header such as:
 * `multipart/x-mixed-replace; boundary=--frame` or `multipart/x-mixed-replace; boundary="frame"`.
 */
export function parseMjpegBoundary(contentType: string | undefined): string | null {
    if (!contentType) {
        return null
    }
    const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
    const raw = (match?.[1] ?? match?.[2] ?? '').trim()
    if (!raw) {
        return null
    }
    return raw.startsWith('--') ? raw : `--${raw}`
}

/**
 * Parses raw JPEG frames delimited by SOI (`0xff 0xd8`) and EOI (`0xff 0xd9`).
 * Also skips any multipart boundary header bytes preceding SOI.
 */
export function extractJpegFrames(
    pending: Buffer,
    chunk: Buffer,
    maxPendingBytes = DEFAULT_MAX_PENDING_BYTES
): MjpegFrameParseResult {
    let cursor = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk
    const frames: Buffer[] = []

    while (cursor.length > 0) {
        const frameStart = cursor.indexOf(JPEG_START)
        if (frameStart === -1) {
            const keepLastByte = cursor.at(-1) === 0xff
            return {
                frames,
                pending: keepLastByte ? Buffer.from([0xff]) : Buffer.alloc(0),
            }
        }
        if (frameStart > 0) {
            cursor = cursor.subarray(frameStart)
        }

        const frameEnd = cursor.indexOf(JPEG_END, JPEG_START.length)
        if (frameEnd === -1) {
            return { frames, pending: trimPendingBuffer(cursor, maxPendingBytes) }
        }

        const nextOffset = frameEnd + JPEG_END.length
        frames.push(Buffer.from(cursor.subarray(0, nextOffset)))
        cursor = cursor.subarray(nextOffset)
    }

    return { frames, pending: Buffer.alloc(0) }
}

/**
 * Parses HTTP multipart MJPEG frames delimited by `--<boundary>`.
 * Honors `Content-Length` when present so JPEGs containing embedded APP1/EXIF
 * `0xff 0xd9` markers are never prematurely split; falls back to next boundary
 * when `Content-Length` is omitted.
 */
export function extractMultipartMjpegFrames(
    pending: Buffer,
    chunk: Buffer,
    boundary: string,
    maxPendingBytes = DEFAULT_MAX_PENDING_BYTES
): MjpegFrameParseResult {
    const normalizedBoundary = boundary.startsWith('--') ? boundary : `--${boundary}`
    const boundaryBuf = Buffer.from(normalizedBoundary, 'ascii')
    let cursor = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk
    const frames: Buffer[] = []

    while (cursor.length > 0) {
        const boundaryIdx = cursor.indexOf(boundaryBuf)
        if (boundaryIdx === -1) {
            // Keep tail bytes that might hold a partial boundary prefix.
            const keep = Math.min(cursor.length, boundaryBuf.length)
            return {
                frames,
                pending: Buffer.from(cursor.subarray(cursor.length - keep)),
            }
        }
        if (boundaryIdx > 0) {
            cursor = cursor.subarray(boundaryIdx)
        }

        const afterBoundary = boundaryBuf.length
        if (cursor.length < afterBoundary + 2) {
            return { frames, pending: trimPendingBuffer(cursor, maxPendingBytes) }
        }
        // Final closing boundary `--boundary--`.
        if (cursor[afterBoundary] === 0x2d && cursor[afterBoundary + 1] === 0x2d) {
            cursor = cursor.subarray(afterBoundary + 2)
            continue
        }

        let headerSepIdx = cursor.indexOf(HEADER_SEPARATOR, afterBoundary)
        let headerSepLen = HEADER_SEPARATOR.length
        if (headerSepIdx === -1) {
            headerSepIdx = cursor.indexOf(LF_HEADER_SEPARATOR, afterBoundary)
            headerSepLen = LF_HEADER_SEPARATOR.length
        }
        if (headerSepIdx === -1) {
            return { frames, pending: trimPendingBuffer(cursor, maxPendingBytes) }
        }

        const headersText = cursor.subarray(afterBoundary, headerSepIdx).toString('latin1')
        const bodyStart = headerSepIdx + headerSepLen

        const lengthMatch = /(?:^|\r?\n)content-length\s*:\s*(\d+)/i.exec(headersText)
        if (lengthMatch) {
            const contentLength = Number(lengthMatch[1])
            if (Number.isFinite(contentLength) && contentLength >= 0) {
                const bodyEnd = bodyStart + contentLength
                if (cursor.length < bodyEnd) {
                    return { frames, pending: trimPendingBuffer(cursor, maxPendingBytes) }
                }
                const payload = cursor.subarray(bodyStart, bodyEnd)
                if (payload.length > 0) {
                    frames.push(Buffer.from(payload))
                }
                cursor = cursor.subarray(bodyEnd)
                continue
            }
        }

        // No Content-Length header: read until next boundary delimiter.
        const nextBoundaryIdx = cursor.indexOf(boundaryBuf, bodyStart)
        if (nextBoundaryIdx === -1) {
            return { frames, pending: trimPendingBuffer(cursor, maxPendingBytes) }
        }

        let bodyEnd = nextBoundaryIdx
        if (bodyEnd >= bodyStart + 2 && cursor[bodyEnd - 2] === 0x0d && cursor[bodyEnd - 1] === 0x0a) {
            bodyEnd -= 2
        } else if (bodyEnd >= bodyStart + 1 && cursor[bodyEnd - 1] === 0x0a) {
            bodyEnd -= 1
        }
        const payload = cursor.subarray(bodyStart, bodyEnd)
        if (payload.length > 0) {
            frames.push(Buffer.from(payload))
        }
        cursor = cursor.subarray(nextBoundaryIdx)
    }

    return { frames, pending: Buffer.alloc(0) }
}

/**
 * Incremental MJPEG accumulator that avoids quadratic buffer concatenation
 * while a frame spans multiple TCP chunks.
 */
export class MjpegFrameAccumulator {
    private parts: Buffer[] = []
    private bytes = 0
    private boundary: string | null

    constructor(
        private readonly maxPendingBytes = DEFAULT_MAX_PENDING_BYTES,
        boundary: string | null = null
    ) {
        this.boundary = boundary
    }

    setBoundary(boundary: string | null): void {
        this.boundary = boundary
    }

    push(chunk: Buffer): Buffer[] {
        if (chunk.length === 0) {
            return []
        }

        if (this.boundary) {
            const pending =
                this.parts.length === 0
                    ? Buffer.alloc(0)
                    : this.parts.length === 1
                      ? this.parts[0]
                      : Buffer.concat(this.parts, this.bytes)
            const result = extractMultipartMjpegFrames(
                pending,
                chunk,
                this.boundary,
                this.maxPendingBytes
            )
            this.parts = result.pending.length > 0 ? [result.pending] : []
            this.bytes = result.pending.length
            return result.frames
        }

        const head = this.parts[0]
        if (
            head?.[0] === 0xff &&
            head[1] === 0xd8 &&
            !(this.parts.at(-1)?.at(-1) === 0xff && chunk[0] === 0xd9) &&
            !chunk.includes(JPEG_END) &&
            this.bytes + chunk.length <= this.maxPendingBytes
        ) {
            this.parts.push(Buffer.from(chunk))
            this.bytes += chunk.length
            return []
        }

        const pending =
            this.parts.length === 0
                ? Buffer.alloc(0)
                : this.parts.length === 1
                  ? this.parts[0]
                  : Buffer.concat(this.parts, this.bytes)
        const result = extractJpegFrames(pending, chunk, this.maxPendingBytes)
        this.parts = result.pending.length > 0 ? [result.pending] : []
        this.bytes = result.pending.length
        return result.frames
    }

    reset(): void {
        this.parts = []
        this.bytes = 0
    }
}

/**
 * Builds the `serve-sim` MJPEG stream URL enriched with quality preset parameters.
 */
export function buildServeSimStreamUrl(
    streamUrl: string,
    quality: IosStreamQualityPreset = DEFAULT_IOS_STREAM_QUALITY,
    options: { raw?: boolean; streamKey?: string } = {}
): URL {
    const url = new URL(streamUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new IosEmulatorError('emulator_invalid_argument', 'Simulator stream must use http or https.')
    }
    if (!url.pathname.endsWith('/stream.mjpeg')) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'Simulator stream must target /stream.mjpeg.'
        )
    }

    const config = getIosStreamQualityConfig(quality)
    if (options.raw !== false) {
        url.searchParams.set('raw', '1')
    } else {
        url.searchParams.delete('raw')
    }
    url.searchParams.set('fps', String(config.fps))
    url.searchParams.set('quality', String(config.jpegQuality))
    url.searchParams.set('maxHeight', String(config.maxHeight))
    if (options.streamKey) {
        url.searchParams.set('_happy', options.streamKey)
    }
    return url
}

function requestForUrl(
    url: URL,
    timeoutMs: number,
    onResponse: (res: IncomingMessage) => void
): ClientRequest {
    return (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
            headers: {
                Accept: 'multipart/x-mixed-replace, application/octet-stream, image/jpeg',
            },
            timeout: timeoutMs,
        },
        onResponse
    )
}

export class MjpegFrameStream {
    private readonly accumulator: MjpegFrameAccumulator
    private readonly baseStreamUrl: string
    private readonly callbacks: MjpegFrameStreamCallbacks
    private readonly raw: boolean
    private readonly streamKey?: string
    private readonly reconnectDelayMs: number
    private readonly requestTimeoutMs: number

    private qualityConfig: IosStreamQualityConfig
    private minFrameIntervalMs: number
    private streamUrl: URL
    private reconnectTimer: NodeJS.Timeout | null = null
    private request: ClientRequest | null = null
    private stopped = false
    private started = false
    private lastFrameAt = 0

    constructor(
        streamUrl: string,
        callbacks: MjpegFrameStreamCallbacks,
        options: MjpegFrameStreamOptions = {}
    ) {
        this.baseStreamUrl = streamUrl
        this.callbacks = callbacks
        this.raw = options.raw ?? true
        this.streamKey = options.streamKey
        this.reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS
        this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
        this.accumulator = new MjpegFrameAccumulator(options.maxPendingBytes)
        this.qualityConfig = getIosStreamQualityConfig(options.quality)
        this.minFrameIntervalMs = Math.floor(1_000 / this.qualityConfig.fps)
        this.streamUrl = buildServeSimStreamUrl(streamUrl, this.qualityConfig.preset, {
            raw: this.raw,
            streamKey: this.streamKey,
        })
    }

    getQuality(): IosStreamQualityConfig {
        return this.qualityConfig
    }

    getStreamUrl(): string {
        return this.streamUrl.toString()
    }

    /**
     * Dynamically switches stream quality preset (`smooth`, `standard`, `hd`, `hd60`, `native`),
     * updating both the client-side FPS limiter and stream query parameters.
     */
    setQuality(preset: IosStreamQualityPreset, options: { reconnect?: boolean } = {}): IosStreamQualityConfig {
        const nextConfig = getIosStreamQualityConfig(preset)
        const changed = nextConfig.preset !== this.qualityConfig.preset
        this.qualityConfig = nextConfig
        this.minFrameIntervalMs = Math.floor(1_000 / nextConfig.fps)
        this.streamUrl = buildServeSimStreamUrl(this.baseStreamUrl, nextConfig.preset, {
            raw: this.raw,
            streamKey: this.streamKey,
        })

        if (changed && this.started && !this.stopped && options.reconnect !== false) {
            this.reconnectNow()
        }
        return this.qualityConfig
    }

    start(): void {
        this.stopped = false
        this.started = true
        this.openRequest()
    }

    stop(): void {
        this.stopped = true
        this.started = false
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
        this.request?.destroy()
        this.request = null
        this.accumulator.reset()
    }

    private reconnectNow(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
        const previous = this.request
        this.request = null
        previous?.removeAllListeners()
        previous?.destroy()
        this.openRequest()
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) {
            return
        }
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            this.openRequest()
        }, this.reconnectDelayMs)
    }

    private openRequest(): void {
        if (this.stopped) {
            return
        }

        this.accumulator.reset()
        const req = requestForUrl(this.streamUrl, this.requestTimeoutMs, (res) => {
            if (req !== this.request) {
                res.resume()
                return
            }
            if (res.statusCode && res.statusCode >= 400) {
                this.callbacks.onError(`Simulator stream returned HTTP ${res.statusCode}.`)
                res.resume()
                this.scheduleReconnect()
                return
            }

            const boundary = parseMjpegBoundary(res.headers['content-type'])
            this.accumulator.setBoundary(boundary)

            res.on('data', (chunk: Buffer) => this.handleChunk(chunk))
            res.on('end', () => this.scheduleReconnect())
            res.on('error', (error) => {
                if (this.stopped || req !== this.request) {
                    return
                }
                this.callbacks.onError(error.message)
                this.scheduleReconnect()
            })
        })

        this.request = req
        req.on('timeout', () => req.destroy(new Error('Simulator stream timed out.')))
        req.on('error', (error) => {
            if (this.stopped || req !== this.request) {
                return
            }
            this.callbacks.onError(error.message)
            this.scheduleReconnect()
        })
        req.end()
    }

    private handleChunk(chunk: Buffer): void {
        for (const frame of this.accumulator.push(chunk)) {
            const now = Date.now()
            if (this.lastFrameAt > 0 && now - this.lastFrameAt < this.minFrameIntervalMs) {
                continue
            }
            this.lastFrameAt = now
            this.callbacks.onFrame(frame)
        }
    }
}

/**
 * Captures a single JPEG frame from an active `serve-sim` MJPEG stream endpoint.
 */
export function captureMjpegSnapshot(
    streamUrl: string,
    options: { timeoutMs?: number; quality?: IosStreamQualityPreset } = {}
): Promise<Buffer> {
    const timeoutMs = options.timeoutMs ?? 5_000
    const url = buildServeSimStreamUrl(streamUrl, options.quality ?? DEFAULT_IOS_STREAM_QUALITY)

    return new Promise((resolve, reject) => {
        const accumulator = new MjpegFrameAccumulator()
        let settled = false

        const cleanup = (req?: ClientRequest): void => {
            clearTimeout(timer)
            req?.destroy()
        }

        const fail = (error: Error, req?: ClientRequest): void => {
            if (settled) {
                return
            }
            settled = true
            cleanup(req)
            reject(
                error instanceof IosEmulatorError
                    ? error
                    : new IosEmulatorError('emulator_helper_failed', error.message, { cause: error })
            )
        }

        const timer = setTimeout(() => {
            fail(new Error('Timed out waiting for a JPEG frame from serve-sim stream.'), req)
        }, timeoutMs)

        const req = requestForUrl(url, timeoutMs, (res) => {
            if (res.statusCode && res.statusCode >= 400) {
                res.resume()
                fail(new Error(`Simulator stream returned HTTP ${res.statusCode}.`), req)
                return
            }
            accumulator.setBoundary(parseMjpegBoundary(res.headers['content-type']))
            res.on('data', (chunk: Buffer) => {
                const frames = accumulator.push(chunk)
                if (frames.length > 0 && !settled) {
                    settled = true
                    cleanup(req)
                    resolve(frames[0])
                }
            })
            res.on('end', () => {
                if (!settled) {
                    fail(new Error('Simulator stream ended before yielding a frame.'), req)
                }
            })
            res.on('error', (error) => fail(error, req))
        })

        req.on('timeout', () => fail(new Error('Simulator stream request timed out.'), req))
        req.on('error', (error) => fail(error, req))
        req.end()
    })
}
