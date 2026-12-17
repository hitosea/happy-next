import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import type { AnnexBH264Packet, MjpegStreamLike } from '../ffmpeg-transcoder'
import type { MjpegFrameStreamCallbacks } from '../mjpeg-stream'
import { getIosStreamQualityConfig, type ProcessRunResult, type ProcessRunner } from '../types'
import type {
    CmioDeviceMatchTarget,
    IosCmioH264StreamCallbacks,
    IosCmioH264StreamOptions,
} from './cmio-capture'
import { IosPhysicalBackend, type IosCmioStreamLike } from './physical-backend'
import type { SpawnChildFn } from './wda-runtime'

const IPAD_UDID = '00008112-001E40440A23C01E'
const IPAD_COREDEVICE_ID = '283EED01-AABB-44CC-88DD-112233445566'

const DEVICECTL_ONE_IPAD = JSON.stringify({
    info: { outcome: 'success', version: '5' },
    result: {
        devices: [
            {
                identifier: IPAD_COREDEVICE_ID,
                properties: {
                    hardware: {
                        udid: IPAD_UDID,
                        deviceType: 'iPad',
                        marketingName: 'iPad Air (5th generation)',
                        productType: 'iPad13,16',
                        platform: 'iOS',
                        reality: 'physical',
                    },
                    connection: {
                        state: 'disconnected',
                        tunnelState: 'disconnected',
                        pairingState: 'paired',
                        transportType: 'wired',
                    },
                    software: { osVersionNumber: '18.3.1', platform: 'iOS' },
                    state: { developerModeStatus: { enabled: true } },
                    device: { name: 'Lab iPad' },
                },
            },
        ],
    },
})

function ok(stdout = ''): ProcessRunResult {
    return { code: 0, signal: null, stdout, stderr: '', timedOut: false }
}

function fail(): ProcessRunResult {
    return { code: 1, signal: null, stdout: '', stderr: '', timedOut: false }
}

class FakeChildProcess extends EventEmitter {
    stdin = Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        write: vi.fn(() => true),
        end: vi.fn(),
    })
    stdout = new EventEmitter()
    stderr = new EventEmitter()
    killed = false
    exitCode: number | null = null
    signalCode: NodeJS.Signals | null = null
    kill = vi.fn(() => {
        this.killed = true
        this.emit('exit', null, 'SIGTERM')
        this.emit('close', null, 'SIGTERM')
        return true
    })
}

function createMinimalJpeg(width: number, height: number): Buffer {
    return Buffer.from([
        0xff,
        0xd8, // SOI
        0xff,
        0xc0, // SOF0
        0x00,
        0x11, // length 17
        0x08, // precision
        (height >> 8) & 0xff,
        height & 0xff,
        (width >> 8) & 0xff,
        width & 0xff,
        0x03,
        0x01,
        0x11,
        0x00,
        0x02,
        0x11,
        0x01,
        0x03,
        0x11,
        0x01,
        0xff,
        0xd9, // EOI
    ])
}

function createFakeSpawn(): { spawnFn: SpawnChildFn; procs: FakeChildProcess[] } {
    const procs: FakeChildProcess[] = []
    const spawnFn: SpawnChildFn = () => {
        const proc = new FakeChildProcess()
        procs.push(proc)
        return proc as unknown as ChildProcess
    }
    return { spawnFn, procs }
}

function createMockRunner(devicesJson = DEVICECTL_ONE_IPAD): ProcessRunner {
    return async (opts) => {
        if (opts.program === 'xcrun' && opts.args[0] === 'devicectl') {
            if (opts.args[1] === '--version') {
                return ok('devicectl 443.1')
            }
            const outIdx = opts.args.indexOf('--json-output')
            if (outIdx >= 0 && opts.args[1] === 'list') {
                await writeFile(opts.args[outIdx + 1], devicesJson, 'utf8')
                return ok()
            }
            if (opts.args[2] === 'process' && opts.args[3] === 'launch') {
                return ok('Launched application com.example.app with PID 555.')
            }
            return ok()
        }
        if (opts.program === 'xcrun' && opts.args[0] === '--find') {
            return ok('/usr/bin/xcodebuild')
        }
        return fail()
    }
}

function createMockWdaFetch(): {
    fetchFn: typeof fetch
    calls: Array<{ method: string; path: string; body?: unknown }>
} {
    const calls: Array<{ method: string; path: string; body?: unknown }> = []
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        const method = (init?.method ?? 'GET').toUpperCase()
        const body =
            typeof init?.body === 'string' && init.body.length > 0
                ? JSON.parse(init.body)
                : undefined
        calls.push({ method, path: `${url.pathname}${url.search}`, body })

        if (url.pathname === '/status') {
            return new Response(
                JSON.stringify({ value: { ready: true, state: 'success' }, sessionId: 'WDA-1' }),
                { status: 200 }
            )
        }
        if (url.pathname.endsWith('/window/size')) {
            return new Response(JSON.stringify({ value: { width: 820, height: 1180 } }), {
                status: 200,
            })
        }
        if (url.pathname.endsWith('/wda/screen')) {
            return new Response(JSON.stringify({ value: { scale: 2 } }), { status: 200 })
        }
        if (url.pathname === '/screenshot') {
            return new Response(
                JSON.stringify({
                    value: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
                }),
                { status: 200 }
            )
        }
        return new Response(JSON.stringify({ value: null }), { status: 200 })
    }) as unknown as typeof fetch

    return { fetchFn, calls }
}

describe('IosPhysicalBackend', () => {
    it('falls back gracefully on Linux and Windows without crashing', async () => {
        const runner = vi.fn<ProcessRunner>()
        for (const nonMac of ['linux', 'win32'] as const) {
            const backend = new IosPhysicalBackend({ platform: nonMac, runner })
            expect(backend.isSupportedOnHost()).toBe(false)
            expect(backend.kind).toBe('physical')
            expect(backend.capabilities.permissions).toBe(false)

            const avail = await backend.checkAvailability()
            expect(avail.available).toBe(false)
            expect(avail.devices).toEqual([])
            expect(avail.devicectlAvailable).toBe(false)
            expect(avail.wdaConfigured).toBe(false)
            expect(avail.ffmpegAvailable).toBe(false)
            expect(avail.cmioCaptureAvailable).toBe(false)

            expect(await backend.listDevices()).toEqual([])
            expect(await backend.ownsDevice(IPAD_UDID)).toBe(false)
            await expect(backend.startSession(IPAD_UDID)).rejects.toMatchObject({
                code: 'emulator_not_macos',
            })
        }
        expect(runner).not.toHaveBeenCalled()
    })

    it('reports structured availability across ready and unconfigured states', async () => {
        const readyBackend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: { HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun' },
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
            readdirSync: () => [],
            probeFfmpeg: async () => ({
                available: true,
                path: '/opt/homebrew/bin/ffmpeg',
                h264Videotoolbox: true,
                libx264: true,
                preferredEncoder: 'h264_videotoolbox',
            }),
            probeCmioCapture: async () => ({
                available: true,
                binaryCached: true,
                binaryPath: '/Users/dev/.happy-next/wda/bin/happy-ios-cmio-capture',
                swiftcAvailable: true,
            }),
        })

        const ready = await readyBackend.checkAvailability()
        expect(ready).toMatchObject({
            available: true,
            devicectlAvailable: true,
            iproxyAvailable: true,
            iproxyPath: '/opt/homebrew/bin/iproxy',
            xcodebuildAvailable: true,
            wdaConfigured: true,
            wdaSource: 'env_xctestrun',
            wdaPath: '/wda/WDA.xctestrun',
            ffmpegAvailable: true,
            ffmpegPath: '/opt/homebrew/bin/ffmpeg',
            h264VideotoolboxAvailable: true,
            h264Encoder: 'h264_videotoolbox',
            cmioCaptureAvailable: true,
        })
        expect(ready.devices).toHaveLength(1)
        expect(ready.devices[0].udid).toBe(IPAD_UDID)
        expect(await readyBackend.ownsDevice(IPAD_UDID)).toBe(true)
        expect(await readyBackend.ownsDevice(IPAD_COREDEVICE_ID)).toBe(true)

        // Missing WDA configuration reports actionable reason
        const unconfiguredBackend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: {},
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy',
            readdirSync: () => [],
            probeFfmpeg: async () => ({
                available: false,
                h264Videotoolbox: false,
                libx264: false,
                preferredEncoder: null,
            }),
        })
        const missingWda = await unconfiguredBackend.checkAvailability()
        expect(missingWda.available).toBe(false)
        expect(missingWda.wdaConfigured).toBe(false)
        expect(missingWda.reason).toMatch(/WebDriverAgent.*setup-wda/i)
    })

    it('manages startSession, createVideoStream, setQuality hot-switching, input actions, stopSession, and dispose', async () => {
        const { spawnFn, procs } = createFakeSpawn()
        const { fetchFn, calls } = createMockWdaFetch()
        let nextPort = 28100

        const backend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: { HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun' },
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
            readdirSync: () => [],
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            initialProbeDelayMs: 0,
            delayFn: async () => {},
            probeFfmpeg: async () => ({
                available: true,
                path: '/opt/homebrew/bin/ffmpeg',
                h264Videotoolbox: true,
                libx264: true,
                preferredEncoder: 'h264_videotoolbox',
            }),
        })

        const session = await backend.startSession('Lab iPad', { quality: 'standard' })
        expect(session).toEqual({
            deviceId: IPAD_UDID,
            udid: IPAD_UDID,
            coreDeviceId: IPAD_COREDEVICE_ID,
            deviceName: 'Lab iPad',
            wdaBaseUrl: 'http://127.0.0.1:28100',
            streamUrl: 'http://127.0.0.1:28101/stream.mjpeg',
            localWdaPort: 28100,
            localMjpegPort: 28101,
            wdaSessionId: 'WDA-1',
            streamCodec: 'mjpeg',
            quality: 'standard',
            screenSizePoints: { width: 820, height: 1180 },
            scaleFactor: 2,
        })
        expect(await backend.isSessionReusable(session)).toBe(true)

        // Create H.264 video stream reusing IosFfmpegH264Stream with fake MJPEG source
        const fakeMjpeg: MjpegStreamLike = {
            start: vi.fn(),
            stop: vi.fn(),
            setQuality: vi.fn((_preset) => backend.getQuality(IPAD_UDID)),
        }
        const videoStream = backend.createVideoStream(
            IPAD_UDID,
            {
                onMeta: vi.fn(),
                onFrame: vi.fn(),
                onFallbackToMjpeg: vi.fn(),
                onError: vi.fn(),
            },
            {
                createMjpegStream: () => fakeMjpeg,
            }
        )
        const setQualitySpy = vi.spyOn(videoStream, 'setQuality')

        // Hot-switch quality -> updates both active stream and WDA settings
        const nextConfig = backend.setQuality(IPAD_UDID, 'hd60')
        expect(nextConfig.preset).toBe('hd60')
        expect(setQualitySpy).toHaveBeenCalledWith('hd60')
        expect(backend.getSession(IPAD_UDID)?.quality).toBe('hd60')

        // Wait a microtask for async WDA settings update
        await Promise.resolve()
        const settingsBodies = calls
            .filter((c) => c.path.endsWith('/appium/settings'))
            .map((c) => c.body as { settings: { mjpegServerFramerate: number } })
        expect(settingsBodies.map((b) => b.settings.mjpegServerFramerate)).toContain(60)

        // Delegate tap, screenshot, and app launch
        await backend.tap(IPAD_UDID, 0.5, 0.5)
        expect(calls.some((c) => c.path.endsWith('/actions'))).toBe(true)

        const shot = await backend.screenshot(IPAD_UDID)
        expect(shot.mimeType).toBe('image/png')
        expect(shot.source).toBe('wda')

        const launched = await backend.app.launch(IPAD_UDID, 'com.example.app')
        expect(launched.pid).toBe(555)

        // stopSession tears down streams, WDA session, and iproxy processes
        const stopSpy = vi.spyOn(videoStream, 'stop')
        await backend.stopSession(IPAD_UDID)
        expect(stopSpy).toHaveBeenCalled()
        expect(backend.getSession(IPAD_UDID)).toBeNull()
        expect(procs[0].kill).toHaveBeenCalled()
        expect(procs[1].kill).toHaveBeenCalled()

        // Start again and verify dispose() cleans up everything
        await backend.startSession(IPAD_UDID)
        expect(backend.getSession(IPAD_UDID)).not.toBeNull()
        await backend.dispose()
        expect(backend.getSession(IPAD_UDID)).toBeNull()
        expect(procs[2].kill).toHaveBeenCalled()
        expect(procs[3].kill).toHaveBeenCalled()
    })

    it('prefers CoreMediaIO native H.264 stream on macOS USB devices without starting ffmpeg or MJPEG', async () => {
        const { spawnFn } = createFakeSpawn()
        const { fetchFn } = createMockWdaFetch()
        let nextPort = 28200

        const captured: {
            target?: CmioDeviceMatchTarget
            callbacks?: IosCmioH264StreamCallbacks
            options?: IosCmioH264StreamOptions
        } = {}
        const fakeCmio: IosCmioStreamLike = {
            start: vi.fn(),
            stop: vi.fn(),
            setQuality: vi.fn((preset) => getIosStreamQualityConfig(preset)),
        }
        const createCmioStream = vi.fn(
            (
                target: CmioDeviceMatchTarget,
                callbacks: IosCmioH264StreamCallbacks,
                options: IosCmioH264StreamOptions
            ) => {
                captured.target = target
                captured.callbacks = callbacks
                captured.options = options
                return fakeCmio
            }
        )

        const backend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: { HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun' },
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
            readdirSync: () => [],
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            initialProbeDelayMs: 0,
            delayFn: async () => {},
            createCmioStream,
        })

        await backend.startSession('Lab iPad', { quality: 'standard' })

        const onMeta = vi.fn()
        const onFrame = vi.fn()
        const onFallbackToMjpeg = vi.fn()
        const onError = vi.fn()
        const createMjpegStream = vi.fn()
        const ffmpegSpawn = vi.fn()

        const videoStream = backend.createVideoStream(
            IPAD_UDID,
            { onMeta, onFrame, onFallbackToMjpeg, onError },
            {
                preferMjpegPassthrough: true,
                createMjpegStream,
                spawnFn: ffmpegSpawn,
            }
        )

        videoStream.start()
        expect(createCmioStream).toHaveBeenCalledTimes(1)
        expect(captured.target).toEqual({
            udid: IPAD_UDID,
            coreDeviceId: IPAD_COREDEVICE_ID,
            name: 'Lab iPad',
        })
        expect(captured.options?.quality).toBe('standard')
        expect(fakeCmio.start).toHaveBeenCalledTimes(1)
        expect(createMjpegStream).not.toHaveBeenCalled()
        expect(ffmpegSpawn).not.toHaveBeenCalled()

        // Toggling preferMjpegPassthrough must never interrupt or replace CoreMediaIO on USB devices.
        videoStream.setPreferMjpegPassthrough?.(true)
        videoStream.setPreferMjpegPassthrough?.(false)
        videoStream.setPreferMjpegPassthrough?.(true)
        expect(fakeCmio.stop).not.toHaveBeenCalled()
        expect(createMjpegStream).not.toHaveBeenCalled()
        expect(ffmpegSpawn).not.toHaveBeenCalled()

        // Emit native H.264 meta & frames from CoreMediaIO
        const spsPacket: AnnexBH264Packet = {
            config: true,
            keyFrame: false,
            data: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42]),
        }
        const idrPacket: AnnexBH264Packet = {
            config: false,
            keyFrame: true,
            data: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]),
        }
        captured.callbacks!.onMeta({ width: 820, height: 1180 })
        captured.callbacks!.onFrame(spsPacket)
        captured.callbacks!.onFrame(idrPacket)

        expect(onMeta).toHaveBeenCalledWith({ width: 820, height: 1180 })
        expect(onFrame).toHaveBeenNthCalledWith(1, spsPacket)
        expect(onFrame).toHaveBeenNthCalledWith(2, idrPacket)
        expect(onFallbackToMjpeg).not.toHaveBeenCalled()
        expect(onError).not.toHaveBeenCalled()
        expect(createMjpegStream).not.toHaveBeenCalled()

        // setQuality and stop forward directly to the active CoreMediaIO stream
        const updatedQuality = backend.setQuality(IPAD_UDID, 'hd60')
        expect(updatedQuality.preset).toBe('hd60')
        expect(fakeCmio.setQuality).toHaveBeenCalledWith('hd60')

        videoStream.stop()
        expect(fakeCmio.stop).toHaveBeenCalledTimes(1)
        await backend.dispose()
    })

    it('silently falls back from CoreMediaIO to WDA MJPEG -> ffmpeg on onUnavailable and forwards setQuality/stop', async () => {
        const { spawnFn } = createFakeSpawn()
        const { fetchFn } = createMockWdaFetch()
        let nextPort = 28300

        let cmioCallbacks: IosCmioH264StreamCallbacks | null = null
        const fakeCmio: IosCmioStreamLike = {
            start: vi.fn(),
            stop: vi.fn(),
            setQuality: vi.fn((preset) => getIosStreamQualityConfig(preset)),
        }
        const createCmioStream = vi.fn(
            (
                _target: CmioDeviceMatchTarget,
                callbacks: IosCmioH264StreamCallbacks,
                _options: IosCmioH264StreamOptions
            ) => {
                cmioCallbacks = callbacks
                return fakeCmio
            }
        )

        const backend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: { HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun' },
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
            readdirSync: () => [],
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            initialProbeDelayMs: 0,
            delayFn: async () => {},
            probeFfmpeg: async () => ({
                available: true,
                path: '/opt/homebrew/bin/ffmpeg',
                h264Videotoolbox: true,
                libx264: true,
                preferredEncoder: 'h264_videotoolbox',
            }),
            createCmioStream,
        })

        await backend.startSession('Lab iPad', { quality: 'standard' })

        let mjpegCallbacks: MjpegFrameStreamCallbacks | null = null
        const fakeMjpeg: MjpegStreamLike = {
            start: vi.fn(),
            stop: vi.fn(),
            setQuality: vi.fn((preset) => getIosStreamQualityConfig(preset)),
        }
        const createMjpegStream = vi.fn((_url: string, cbs: MjpegFrameStreamCallbacks) => {
            mjpegCallbacks = cbs
            return fakeMjpeg
        })

        const ffmpegProcs: FakeChildProcess[] = []
        const ffmpegSpawn = vi.fn(() => {
            const proc = new FakeChildProcess()
            ffmpegProcs.push(proc)
            return proc as unknown as ChildProcess
        })

        const onMeta = vi.fn()
        const onFrame = vi.fn()
        const onFallbackToMjpeg = vi.fn()
        const onError = vi.fn()

        const videoStream = backend.createVideoStream(
            IPAD_UDID,
            { onMeta, onFrame, onFallbackToMjpeg, onError },
            {
                capabilities: {
                    available: true,
                    path: '/opt/homebrew/bin/ffmpeg',
                    h264Videotoolbox: true,
                    libx264: true,
                    preferredEncoder: 'h264_videotoolbox',
                },
                createMjpegStream,
                spawnFn: ffmpegSpawn,
                idleFlushMs: 0,
            }
        )

        videoStream.start()
        expect(fakeCmio.start).toHaveBeenCalledTimes(1)
        expect(createMjpegStream).not.toHaveBeenCalled()

        // Simulate Wi-Fi / non-USB CoreMediaIO unavailability -> silent fallback to MJPEG -> ffmpeg
        cmioCallbacks!.onUnavailable('No matching USB CoreMediaIO device found (Wi-Fi device)')
        expect(onError).not.toHaveBeenCalled()
        expect(fakeCmio.stop).toHaveBeenCalledTimes(1)
        expect(createMjpegStream).toHaveBeenCalledTimes(1)
        expect(fakeMjpeg.start).toHaveBeenCalledTimes(1)

        // Deliver a JPEG frame to trigger ffmpeg spawn and emit Annex-B H.264 frames
        mjpegCallbacks!.onFrame(createMinimalJpeg(640, 480))
        expect(ffmpegSpawn).toHaveBeenCalledTimes(1)
        expect(onMeta).toHaveBeenCalledWith({ width: 1080, height: 810 })

        ffmpegProcs[0].stdout.emit(
            'data',
            Buffer.concat([
                Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e]), // SPS
                Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80]), // PPS
                Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00]), // IDR
                Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x11]), // P-slice (flushes IDR)
            ])
        )
        expect(onFrame).toHaveBeenCalledWith(
            expect.objectContaining({ config: true, keyFrame: false })
        )
        expect(onFrame).toHaveBeenCalledWith(
            expect.objectContaining({ config: false, keyFrame: true })
        )
        expect(onError).not.toHaveBeenCalled()

        // setQuality now forwards to the fallback ffmpeg/MJPEG stream, NOT CoreMediaIO
        const nextQuality = videoStream.setQuality('hd')
        expect(nextQuality.preset).toBe('hd')
        expect(fakeMjpeg.setQuality).toHaveBeenCalledWith('hd', { reconnect: false })
        expect(fakeCmio.setQuality).not.toHaveBeenCalled()

        // stop tears down the fallback MJPEG/ffmpeg stream cleanly
        videoStream.stop()
        expect(fakeMjpeg.stop).toHaveBeenCalledTimes(1)
        expect(ffmpegProcs[0].kill).toHaveBeenCalled()

        await backend.dispose()
    })

    it('forwards preferMjpegPassthrough to the Wi-Fi ffmpeg fallback and supports dynamic toggling', async () => {
        const { spawnFn } = createFakeSpawn()
        const { fetchFn } = createMockWdaFetch()
        let nextPort = 28500

        let cmioCallbacks: IosCmioH264StreamCallbacks | null = null
        const fakeCmio: IosCmioStreamLike = {
            start: vi.fn(),
            stop: vi.fn(),
            setQuality: vi.fn((preset) => getIosStreamQualityConfig(preset)),
        }
        const createCmioStream = vi.fn(
            (
                _target: CmioDeviceMatchTarget,
                callbacks: IosCmioH264StreamCallbacks,
                _options: IosCmioH264StreamOptions
            ) => {
                cmioCallbacks = callbacks
                return fakeCmio
            }
        )

        const backend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: { HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun' },
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
            readdirSync: () => [],
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            initialProbeDelayMs: 0,
            delayFn: async () => {},
            createCmioStream,
        })

        await backend.startSession('Lab iPad', { quality: 'standard' })

        let mjpegCallbacks: MjpegFrameStreamCallbacks | null = null
        const fakeMjpeg: MjpegStreamLike = {
            start: vi.fn(),
            stop: vi.fn(),
            setQuality: vi.fn((preset) => getIosStreamQualityConfig(preset)),
        }
        const createMjpegStream = vi.fn((_url: string, cbs: MjpegFrameStreamCallbacks) => {
            mjpegCallbacks = cbs
            return fakeMjpeg
        })

        const ffmpegProcs: FakeChildProcess[] = []
        const ffmpegSpawn = vi.fn(() => {
            const proc = new FakeChildProcess()
            ffmpegProcs.push(proc)
            return proc as unknown as ChildProcess
        })

        const onFallbackToMjpeg = vi.fn()
        const onMeta = vi.fn()
        const videoStream = backend.createVideoStream(
            IPAD_UDID,
            {
                onMeta,
                onFrame: vi.fn(),
                onFallbackToMjpeg,
                onError: vi.fn(),
            },
            {
                capabilities: {
                    available: true,
                    path: '/opt/homebrew/bin/ffmpeg',
                    h264Videotoolbox: true,
                    libx264: true,
                    preferredEncoder: 'h264_videotoolbox',
                },
                preferMjpegPassthrough: true,
                createMjpegStream,
                spawnFn: ffmpegSpawn,
                idleFlushMs: 0,
            }
        )

        videoStream.start()
        cmioCallbacks!.onUnavailable('Wi-Fi device')
        expect(createMjpegStream).toHaveBeenCalledTimes(1)
        expect(fakeMjpeg.start).toHaveBeenCalledTimes(1)

        // Passthrough enabled: JPEG frames are forwarded directly and ffmpeg is not spawned.
        const jpeg1 = createMinimalJpeg(820, 1180)
        mjpegCallbacks!.onFrame(jpeg1)
        expect(onFallbackToMjpeg).toHaveBeenCalledWith(jpeg1, undefined)
        expect(ffmpegSpawn).not.toHaveBeenCalled()

        // Dynamic switch off -> ffmpeg spawns immediately with latest frame as seed.
        videoStream.setPreferMjpegPassthrough?.(false)
        expect(ffmpegSpawn).toHaveBeenCalledTimes(1)
        expect(onMeta).toHaveBeenCalledWith({ width: 750, height: 1080 })
        expect(fakeMjpeg.stop).not.toHaveBeenCalled()

        // Dynamic switch on -> kills ffmpeg and emits latest JPEG without dropping MJPEG source.
        onFallbackToMjpeg.mockClear()
        videoStream.setPreferMjpegPassthrough?.(true)
        expect(ffmpegProcs[0].kill).toHaveBeenCalled()
        expect(onFallbackToMjpeg).toHaveBeenCalledWith(jpeg1, undefined)
        expect(fakeMjpeg.stop).not.toHaveBeenCalled()

        videoStream.stop()
        expect(fakeMjpeg.stop).toHaveBeenCalledTimes(1)
        await backend.dispose()
    })

    it('skips CoreMediaIO when disabled via HAPPY_IOS_DISABLE_CMIO=1 or preferCmio=false', async () => {
        const { spawnFn } = createFakeSpawn()
        const { fetchFn } = createMockWdaFetch()
        let nextPort = 28400

        const createCmioStream = vi.fn()
        const probeCmioCapture = vi.fn(async () => ({
            available: true,
            binaryCached: true,
            swiftcAvailable: true,
        }))

        const backend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: {
                HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun',
                HAPPY_IOS_DISABLE_CMIO: '1',
            },
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
            readdirSync: () => [],
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            initialProbeDelayMs: 0,
            delayFn: async () => {},
            probeCmioCapture,
            createCmioStream,
        })

        const avail = await backend.checkAvailability()
        expect(avail.cmioCaptureAvailable).toBe(false)
        expect(probeCmioCapture).not.toHaveBeenCalled()

        await backend.startSession('Lab iPad')
        const fakeMjpeg: MjpegStreamLike = {
            start: vi.fn(),
            stop: vi.fn(),
            setQuality: vi.fn((preset) => getIosStreamQualityConfig(preset)),
        }
        const createMjpegStream = vi.fn(() => fakeMjpeg)
        const stream = backend.createVideoStream(
            IPAD_UDID,
            {
                onMeta: vi.fn(),
                onFrame: vi.fn(),
                onFallbackToMjpeg: vi.fn(),
                onError: vi.fn(),
            },
            { createMjpegStream }
        )
        stream.start()
        expect(createCmioStream).not.toHaveBeenCalled()
        expect(createMjpegStream).toHaveBeenCalledTimes(1)
        expect(fakeMjpeg.start).toHaveBeenCalledTimes(1)
        stream.stop()

        await backend.dispose()
    })

    it('silently recovers WDA in background after CoreMediaIO onMeta when WDA exits unexpectedly', async () => {
        vi.useFakeTimers()
        try {
            const spawned: Array<{ cmd: string; args: readonly string[]; proc: FakeChildProcess }> =
                []
            const spawnFn: SpawnChildFn = (cmd, args) => {
                const proc = new FakeChildProcess()
                spawned.push({ cmd, args, proc })
                return proc as unknown as ChildProcess
            }

            let nextPort = 28500
            let activeWdaGeneration = 0
            let deadPort: number | null = null
            const calls: Array<{ port: string; method: string; path: string }> = []

            const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
                const url = new URL(
                    typeof input === 'string'
                        ? input
                        : input instanceof URL
                          ? input.toString()
                          : input.url
                )
                const method = (init?.method ?? 'GET').toUpperCase()
                calls.push({ port: url.port, method, path: url.pathname })

                if (deadPort !== null && url.port === String(deadPort)) {
                    throw new TypeError('fetch failed')
                }

                // Require xcodebuild to be spawned before /status responds ready
                const xcodebuildCount = spawned.filter((s) => s.cmd === 'xcodebuild').length
                if (url.pathname === '/status') {
                    if (xcodebuildCount <= activeWdaGeneration) {
                        throw new Error('ECONNREFUSED')
                    }
                    return new Response(
                        JSON.stringify({
                            value: { ready: true, state: 'success' },
                            sessionId: `WDA-${xcodebuildCount}`,
                        }),
                        { status: 200 }
                    )
                }
                if (url.pathname.endsWith('/window/size')) {
                    return new Response(JSON.stringify({ value: { width: 820, height: 1180 } }), {
                        status: 200,
                    })
                }
                if (url.pathname.endsWith('/wda/screen')) {
                    return new Response(JSON.stringify({ value: { scale: 2 } }), { status: 200 })
                }
                return new Response(JSON.stringify({ value: null }), { status: 200 })
            }) as unknown as typeof fetch

            let cmioCallbacks: IosCmioH264StreamCallbacks | null = null
            const fakeCmio: IosCmioStreamLike = {
                start: vi.fn(),
                stop: vi.fn(),
                setQuality: vi.fn((preset) => getIosStreamQualityConfig(preset)),
            }

            const backend = new IosPhysicalBackend({
                platform: 'darwin',
                runner: createMockRunner(),
                env: { HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun' },
                existsSync: (p) =>
                    p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
                readdirSync: () => [],
                spawnFn,
                fetchFn,
                allocatePort: async () => nextPort++,
                initialProbeDelayMs: 0,
                pollIntervalMs: 1,
                delayFn: async () => {},
                createCmioStream: (_target, callbacks) => {
                    cmioCallbacks = callbacks
                    return fakeCmio
                },
            })

            const initialSession = await backend.startSession('Lab iPad', { quality: 'standard' })
            expect(initialSession.localWdaPort).toBe(28500)
            expect(initialSession.wdaSessionId).toBe('WDA-1')
            expect(spawned.filter((s) => s.cmd === 'xcodebuild')).toHaveLength(1)

            const videoStream = backend.createVideoStream(IPAD_UDID, {
                onMeta: vi.fn(),
                onFrame: vi.fn(),
                onFallbackToMjpeg: vi.fn(),
                onError: vi.fn(),
            })
            videoStream.start()

            // Simulate CoreMediaIO USB descriptor switch kicking xcodebuild #1
            const firstXcodebuild = spawned.find((s) => s.cmd === 'xcodebuild')!
            firstXcodebuild.proc.exitCode = 65
            firstXcodebuild.proc.emit('exit', 65, null)
            deadPort = 28500
            activeWdaGeneration = 1

            // CoreMediaIO delivers first onMeta -> schedules background health check (1500ms)
            cmioCallbacks!.onMeta({ width: 594, height: 1280 })
            expect(spawned.filter((s) => s.cmd === 'xcodebuild')).toHaveLength(1)

            await vi.advanceTimersByTimeAsync(1_500)

            // WDA should have been silently restarted onto new ports with a fresh session
            expect(spawned.filter((s) => s.cmd === 'xcodebuild')).toHaveLength(2)
            const recoveredSession = backend.getSession(IPAD_UDID)
            expect(recoveredSession?.localWdaPort).toBe(28502)
            expect(recoveredSession?.wdaBaseUrl).toBe('http://127.0.0.1:28502')
            expect(recoveredSession?.streamUrl).toBe('http://127.0.0.1:28503/stream.mjpeg')
            expect(recoveredSession?.wdaSessionId).toBe('WDA-2')

            // Subsequent tap goes directly to the recovered WDA without error
            await backend.tap(IPAD_UDID, 0.5, 0.5)
            expect(
                calls.some((c) => c.port === '28502' && c.path === '/session/WDA-2/actions')
            ).toBe(true)

            videoStream.stop()
            await backend.dispose()
        } finally {
            vi.useRealTimers()
        }
    })

    it('auto-recovers WDA and retries once when tap or touch end hits fetch failed', async () => {
        const spawned: Array<{ cmd: string; args: readonly string[]; proc: FakeChildProcess }> = []
        const spawnFn: SpawnChildFn = (cmd, args) => {
            const proc = new FakeChildProcess()
            spawned.push({ cmd, args, proc })
            return proc as unknown as ChildProcess
        }

        let nextPort = 28600
        let activeWdaGeneration = 0
        const deadPorts = new Set<string>()
        const calls: Array<{ port: string; method: string; path: string }> = []

        const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(
                typeof input === 'string'
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url
            )
            const method = (init?.method ?? 'GET').toUpperCase()
            calls.push({ port: url.port, method, path: url.pathname })

            if (deadPorts.has(url.port)) {
                throw new TypeError('fetch failed')
            }

            const xcodebuildCount = spawned.filter((s) => s.cmd === 'xcodebuild').length
            if (url.pathname === '/status') {
                if (xcodebuildCount <= activeWdaGeneration) {
                    throw new Error('ECONNREFUSED')
                }
                return new Response(
                    JSON.stringify({
                        value: { ready: true, state: 'success' },
                        sessionId: `WDA-${xcodebuildCount}`,
                    }),
                    { status: 200 }
                )
            }
            if (url.pathname.endsWith('/window/size')) {
                return new Response(JSON.stringify({ value: { width: 820, height: 1180 } }), {
                    status: 200,
                })
            }
            if (url.pathname.endsWith('/wda/screen')) {
                return new Response(JSON.stringify({ value: { scale: 2 } }), { status: 200 })
            }
            return new Response(JSON.stringify({ value: null }), { status: 200 })
        }) as unknown as typeof fetch

        const backend = new IosPhysicalBackend({
            platform: 'darwin',
            runner: createMockRunner(),
            env: { HAPPY_WDA_XCTESTRUN: '/wda/WDA.xctestrun' },
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/WDA.xctestrun',
            readdirSync: () => [],
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            initialProbeDelayMs: 0,
            pollIntervalMs: 1,
            delayFn: async () => {},
        })

        const session1 = await backend.startSession('Lab iPad', { quality: 'hd' })
        expect(session1.localWdaPort).toBe(28600)
        expect(session1.wdaSessionId).toBe('WDA-1')

        // 1. Kill WDA #1 -> tap hits `fetch failed`, recovers WDA #2, and retries successfully
        const xcodebuild1 = spawned.filter((s) => s.cmd === 'xcodebuild')[0]
        xcodebuild1.proc.exitCode = 65
        xcodebuild1.proc.emit('exit', 65, null)
        deadPorts.add('28600')
        activeWdaGeneration = 1

        await backend.tap(IPAD_UDID, 0.5, 0.5)
        expect(spawned.filter((s) => s.cmd === 'xcodebuild')).toHaveLength(2)
        expect(backend.getSession(IPAD_UDID)?.localWdaPort).toBe(28602)
        expect(backend.getSession(IPAD_UDID)?.wdaSessionId).toBe('WDA-2')
        expect(
            calls.some((c) => c.port === '28602' && c.path === '/session/WDA-2/actions')
        ).toBe(true)

        // 2. Kill WDA #2 -> touch begin/move make no network calls, touch end hits `fetch failed`, recovers WDA #3, and succeeds
        const xcodebuild2 = spawned.filter((s) => s.cmd === 'xcodebuild')[1]
        xcodebuild2.proc.exitCode = 65
        xcodebuild2.proc.emit('exit', 65, null)
        deadPorts.add('28602')
        activeWdaGeneration = 2

        const callsBeforeTouch = calls.length
        await backend.touch(IPAD_UDID, { type: 'begin', x: 0.4, y: 0.5 })
        await backend.touch(IPAD_UDID, { type: 'move', x: 0.405, y: 0.505 })
        expect(calls.length).toBe(callsBeforeTouch)
        expect(spawned.filter((s) => s.cmd === 'xcodebuild')).toHaveLength(2)

        await backend.touch(IPAD_UDID, { type: 'end', x: 0.405, y: 0.505 })
        expect(spawned.filter((s) => s.cmd === 'xcodebuild')).toHaveLength(3)
        expect(backend.getSession(IPAD_UDID)?.localWdaPort).toBe(28604)
        expect(backend.getSession(IPAD_UDID)?.wdaSessionId).toBe('WDA-3')
        expect(
            calls.some((c) => c.port === '28604' && c.path === '/session/WDA-3/actions')
        ).toBe(true)

        await backend.dispose()
    })
})
