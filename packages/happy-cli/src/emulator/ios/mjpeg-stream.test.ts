import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
    buildServeSimStreamUrl,
    captureMjpegSnapshot,
    extractJpegFrames,
    extractMultipartMjpegFrames,
    MjpegFrameAccumulator,
    MjpegFrameStream,
    parseMjpegBoundary,
} from './mjpeg-stream'
import { getIosStreamQualityConfig, IOS_STREAM_QUALITY_PRESETS } from './types'

const JPEG_A = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9])
const JPEG_B = Buffer.from([0xff, 0xd8, 0x11, 0x22, 0x33, 0xff, 0xd9])
// JPEG with embedded EXIF thumbnail EOI marker inside payload.
const JPEG_WITH_EMBEDDED_EOI = Buffer.from([
    0xff, 0xd8, 0xff, 0xe1, 0x00, 0x06, 0xff, 0xd8, 0xff, 0xd9, 0x42, 0x43, 0xff, 0xd9,
])

describe('MJPEG boundary & raw JPEG frame parsing', () => {
    it('parses multipart Content-Type boundary strings', () => {
        expect(parseMjpegBoundary('multipart/x-mixed-replace; boundary=frame')).toBe('--frame')
        expect(parseMjpegBoundary('multipart/x-mixed-replace; boundary="--frame"')).toBe('--frame')
        expect(parseMjpegBoundary('image/jpeg')).toBeNull()
        expect(parseMjpegBoundary(undefined)).toBeNull()
    })

    it('extracts raw JPEG frames split across arbitrary chunks including split SOI/EOI markers', () => {
        const acc = new MjpegFrameAccumulator()

        // Junk header + first byte of SOI
        expect(acc.push(Buffer.from([0x00, 0x01, 0xff]))).toEqual([])
        // Rest of JPEG_A + first byte of JPEG_B SOI
        expect(acc.push(Buffer.from([0xd8, 0xaa, 0xbb, 0xff]))).toEqual([])
        // Split EOI 0xd9 + full JPEG_B
        const frames = acc.push(Buffer.concat([Buffer.from([0xd9]), JPEG_B]))
        expect(frames).toEqual([JPEG_A, JPEG_B])
    })

    it('caps pending bytes when an incomplete frame exceeds maxPendingBytes', () => {
        const res = extractJpegFrames(Buffer.alloc(0), Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 5]), 4)
        expect(res.frames).toEqual([])
        expect(res.pending.length).toBe(4)
    })

    it('extracts multipart MJPEG frames using Content-Length without breaking on embedded EOI', () => {
        const boundary = '--frame'
        const part1 = Buffer.concat([
            Buffer.from(
                `${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${JPEG_WITH_EMBEDDED_EOI.length}\r\n\r\n`
            ),
            JPEG_WITH_EMBEDDED_EOI,
            Buffer.from('\r\n'),
        ])
        const part2 = Buffer.concat([
            Buffer.from(
                `${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${JPEG_B.length}\r\n\r\n`
            ),
            JPEG_B,
            Buffer.from(`\r\n${boundary}--\r\n`),
        ])

        const payload = Buffer.concat([part1, part2])
        const acc = new MjpegFrameAccumulator(1024 * 1024, boundary)
        const emitted: Buffer[] = []

        // Feed in small 7-byte chunks to exercise boundary splitting across chunk boundaries.
        for (let offset = 0; offset < payload.length; offset += 7) {
            emitted.push(...acc.push(payload.subarray(offset, offset + 7)))
        }
        expect(emitted).toEqual([JPEG_WITH_EMBEDDED_EOI, JPEG_B])
    })

    it('extracts multipart MJPEG frames delimited by next boundary when Content-Length is absent', () => {
        const boundary = '--mjpeg'
        const stream = Buffer.concat([
            Buffer.from(`${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`),
            JPEG_A,
            Buffer.from(`\r\n${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`),
            JPEG_B,
            Buffer.from(`\r\n${boundary}--\r\n`),
        ])
        const result = extractMultipartMjpegFrames(Buffer.alloc(0), stream, boundary)
        expect(result.frames).toEqual([JPEG_A, JPEG_B])
    })
})

describe('Quality preset mapping and live MjpegFrameStream', () => {
    let server: ReturnType<typeof createServer> | undefined

    afterEach(async () => {
        if (server) {
            await new Promise<void>((resolve) => server!.close(() => resolve()))
            server = undefined
        }
    })

    it('maps all 5 canonical quality presets to exact resolution, FPS, bitrate, and JPEG quality', () => {
        expect(IOS_STREAM_QUALITY_PRESETS.smooth).toEqual({
            preset: 'smooth',
            maxHeight: 720,
            fps: 24,
            bitRateBps: 800_000,
            jpegQuality: 55,
        })
        expect(IOS_STREAM_QUALITY_PRESETS.standard).toEqual({
            preset: 'standard',
            maxHeight: 1080,
            fps: 30,
            bitRateBps: 1_800_000,
            jpegQuality: 70,
        })
        expect(IOS_STREAM_QUALITY_PRESETS.hd).toEqual({
            preset: 'hd',
            maxHeight: 1280,
            fps: 30,
            bitRateBps: 3_000_000,
            jpegQuality: 82,
        })
        expect(IOS_STREAM_QUALITY_PRESETS.hd60).toEqual({
            preset: 'hd60',
            maxHeight: 1440,
            fps: 60,
            bitRateBps: 5_000_000,
            jpegQuality: 88,
        })
        expect(IOS_STREAM_QUALITY_PRESETS.native).toEqual({
            preset: 'native',
            maxHeight: 0,
            fps: 60,
            bitRateBps: 8_000_000,
            jpegQuality: 95,
        })
        expect(getIosStreamQualityConfig('hd60').fps).toBe(60)
        expect(getIosStreamQualityConfig('native')).toEqual(IOS_STREAM_QUALITY_PRESETS.native)
    })

    it('encodes quality presets onto serve-sim stream URLs and validates endpoint path', () => {
        const url = buildServeSimStreamUrl('http://127.0.0.1:8100/stream.mjpeg', 'hd60', {
            streamKey: 'abc',
        })
        expect(url.searchParams.get('raw')).toBe('1')
        expect(url.searchParams.get('fps')).toBe('60')
        expect(url.searchParams.get('quality')).toBe('88')
        expect(url.searchParams.get('maxHeight')).toBe('1440')
        expect(url.searchParams.get('_happy')).toBe('abc')

        const nativeUrl = buildServeSimStreamUrl('http://127.0.0.1:8100/stream.mjpeg', 'native')
        expect(nativeUrl.searchParams.get('fps')).toBe('60')
        expect(nativeUrl.searchParams.get('quality')).toBe('95')
        expect(nativeUrl.searchParams.get('maxHeight')).toBe('0')

        expect(() => buildServeSimStreamUrl('http://127.0.0.1:8100/other')).toThrow(
            /stream\.mjpeg/
        )
        expect(() => buildServeSimStreamUrl('ws://127.0.0.1:8100/stream.mjpeg')).toThrow(
            /http or https/
        )
    })

    it('streams multipart frames from HTTP server and supports dynamic setQuality + snapshot capture', async () => {
        const requestedUrls: string[] = []
        server = createServer((req, res) => {
            requestedUrls.push(req.url ?? '')
            res.writeHead(200, {
                'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
                Connection: 'keep-alive',
            })
            res.write(
                Buffer.concat([
                    Buffer.from(
                        `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${JPEG_A.length}\r\n\r\n`
                    ),
                    JPEG_A,
                    Buffer.from('\r\n'),
                ])
            )
            // Keep open briefly so client receives the frame cleanly.
            const timer = setTimeout(() => {
                if (!res.writableEnded) {
                    res.end()
                }
            }, 500)
            req.on('close', () => clearTimeout(timer))
        })

        await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as AddressInfo
        const streamUrl = `http://127.0.0.1:${port}/stream.mjpeg`

        const snapshot = await captureMjpegSnapshot(streamUrl, { quality: 'smooth' })
        expect(snapshot).toEqual(JPEG_A)
        expect(requestedUrls[0]).toContain('maxHeight=720')
        expect(requestedUrls[0]).toContain('quality=55')

        const received: Buffer[] = []
        const firstFrame = new Promise<void>((resolve) => {
            const stream = new MjpegFrameStream(
                streamUrl,
                {
                    onFrame: (frame) => {
                        received.push(frame)
                        if (received.length === 1) {
                            // Dynamically switch quality to hd60 and verify updated URL.
                            const updated = stream.setQuality('hd60', { reconnect: false })
                            expect(updated.fps).toBe(60)
                            expect(stream.getStreamUrl()).toContain('fps=60')
                            expect(stream.getStreamUrl()).toContain('maxHeight=1440')
                            stream.stop()
                            resolve()
                        }
                    },
                    onError: () => {},
                },
                { quality: 'standard' }
            )
            stream.start()
        })

        await firstFrame
        expect(received).toEqual([JPEG_A])
    })
})
