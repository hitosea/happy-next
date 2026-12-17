/**
 * `IosEmulatorBackend` facade uniting `xcrun simctl` and `serve-sim` into a single
 * clean, macOS-guarded TypeScript API with zero Electron or native addon dependencies.
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir, platform as osPlatform } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { IOS_EMULATOR_MESSAGES, IosEmulatorError } from './errors'
import { assertSafeCrashFileName, parseIosCrashProcessName } from './physical/devicectl'
import {
    buildDoubleTapFrames,
    buildGestureFrames,
    buildLongPressFrames,
    buildServeSimKeyboardFramesForKey,
    buildSwipeFrames,
    buildTapFrames,
    encodeServeSimKeyboardFrame,
    encodeServeSimTouchFrame,
    normalizeIosHardwareButton,
    normalizeIosOrientation,
    PersistentServeSimInputSocket,
    sendServeSimFrameSequence,
    type ServeSimFrameSender,
    typeSimulatorText,
} from './input'
import {
    captureMjpegSnapshot,
    MjpegFrameStream,
    type MjpegFrameStreamCallbacks,
    type MjpegFrameStreamOptions,
} from './mjpeg-stream'
import {
    IosFfmpegH264Stream,
    probeFfmpegH264Capabilities,
    type FfmpegH264Capabilities,
    type IosFfmpegH264StreamCallbacks,
    type IosFfmpegH264StreamOptions,
} from './ffmpeg-transcoder'
import { defaultProcessRunner } from './process-runner'
import { requestServeSimAccessibilityTree } from './serve-sim-ax'
import {
    deriveAxUrlFromStreamUrl,
    execServeSimCommand,
    killServeSimHelperProcessesForDevice,
    listServeSimHelperProcessesForDevice,
    parseServeSimCommandArgs,
    parseServeSimDetachedSession,
    readServeSimStateFile,
    resolveServeSimExecutable,
    serveSimKillArgs,
    stripEmulatorTargetArgs,
    waitForServeSimEndpointReady,
    type ServeSimExecutable,
} from './serve-sim-runtime'
import {
    assertMacOs,
    assertSimulatorInputNotShadowedByDeviceHub,
    captureSimctlScreenshot,
    getSimulatorClipboard,
    getSimulatorLogs,
    hideNativeSimulatorApp,
    installSimulatorApp,
    isDarwinPlatform,
    launchSimulatorApp,
    listSimulatorApps,
    listSimulatorDevices,
    openSimulatorUrl,
    resolveSimulatorUdid,
    setSimulatorClipboard,
    setSimulatorPrivacyPermission,
    SimulatorBootOwnership,
    terminateSimulatorApp,
    uninstallSimulatorApp,
    type SimctlContextOptions,
} from './simctl'
import {
    DEFAULT_IOS_STREAM_QUALITY,
    getIosStreamQualityConfig,
    isIosStreamQualityPreset,
    type IosAppLaunchOptions,
    type IosAppLaunchResult,
    type IosBackendAvailability,
    type IosBackendCapabilities,
    type IosCrashReport,
    type IosCrashSummary,
    type IosDoubleTapOptions,
    type IosEmulatorSessionInfo,
    type IosGetCrashReportOptions,
    type IosHardwareButton,
    type IosInstalledApp,
    type IosKeyInputOptions,
    type IosListCrashReportsOptions,
    type IosLogOptions,
    type IosLongPressOptions,
    type IosOrientation,
    type IosPrivacyAction,
    type IosPrivacyService,
    type IosScreenshotOptions,
    type IosScreenshotResult,
    type IosSimulatorDevice,
    type IosStreamQualityConfig,
    type IosStreamQualityPreset,
    type IosSwipeOptions,
    type IosTouchPoint,
    type IosTypeTextOptions,
    type NormalizedAxNode,
    type ProcessRunner,
} from './types'

const MISSING_FRAMEBUFFER_RE = /No framebuffer display descriptor found/i
const SIMULATOR_CRASH_EXT_RE = /\.(?:ips|crash)$/i
const DEFAULT_SIMULATOR_CRASH_LIMIT = 20
const DEFAULT_SIMULATOR_CRASH_MAX_BYTES = 128 * 1024

function sliceUtf8Buffer(buf: Buffer, maxBytes: number): { content: string; truncated: boolean } {
    const limit = Math.max(1, Math.floor(maxBytes))
    if (buf.length <= limit) {
        return { content: buf.toString('utf8'), truncated: false }
    }
    let end = limit
    while (end > 0 && (buf[end] & 0xc0) === 0x80) {
        end -= 1
    }
    if (end === 0) {
        end = limit
    }
    return {
        content: buf.subarray(0, end).toString('utf8'),
        truncated: true,
    }
}

function isMissingFramebufferError(error: unknown): error is IosEmulatorError {
    return (
        error instanceof IosEmulatorError &&
        error.code === 'emulator_error' &&
        MISSING_FRAMEBUFFER_RE.test(error.message)
    )
}

export interface IosEmulatorBackendOptions {
    platform?: NodeJS.Platform
    runner?: ProcessRunner
    serveSimPath?: string
    defaultQuality?: IosStreamQualityPreset
    waitForEndpointReady?: (endpoint: string) => Promise<boolean>
    sendFrames?: ServeSimFrameSender
    fetchFn?: typeof fetch
    stateDir?: string
    resolveServeSimPackageJson?: () => string | null
    materializeServeSim?: boolean
    bootTimeoutMs?: number
    bootPollIntervalMs?: number
    probeFfmpeg?: () => Promise<FfmpegH264Capabilities>
    diagnosticReportsDir?: string
}

type IosManagedStream = {
    stop: () => void
    setQuality: (preset: IosStreamQualityPreset) => IosStreamQualityConfig
}

export class IosEmulatorBackend {
    readonly platform = 'ios' as const
    readonly kind = 'simulator' as const
    readonly streamCodec = 'mjpeg' as const
    readonly capabilities: IosBackendCapabilities = {
        install: true,
        launch: true,
        terminate: true,
        uninstall: true,
        listApps: true,
        permissions: true,
        openUrl: true,
        clipboard: true,
        logs: true,
        screenshot: true,
        accessibilityTree: true,
        streaming: true,
    }

    private readonly hostPlatform: NodeJS.Platform
    private readonly runner: ProcessRunner
    private readonly serveSimPath?: string
    private readonly defaultQuality: IosStreamQualityPreset
    private readonly waitForEndpointReady: (endpoint: string) => Promise<boolean>
    private readonly sendFrames: ServeSimFrameSender
    private readonly fetchFn?: typeof fetch
    private readonly stateDir?: string
    private readonly resolveServeSimPackageJson?: () => string | null
    private readonly materializeServeSim?: boolean
    private readonly probeFfmpeg?: () => Promise<FfmpegH264Capabilities>
    private readonly diagnosticReportsDir?: string

    private cachedServeSimExecutable: ServeSimExecutable | undefined
    private cachedFfmpegCapabilities: FfmpegH264Capabilities | null = null
    private readonly bootOwnership: SimulatorBootOwnership
    private readonly sessions = new Map<string, IosEmulatorSessionInfo>()
    private readonly qualityByDevice = new Map<string, IosStreamQualityPreset>()
    private readonly activeStreams = new Map<string, Set<IosManagedStream>>()
    private readonly inputSockets = new Map<string, PersistentServeSimInputSocket>()
    private readonly customSendFrames: boolean

    readonly app: {
        install: (deviceId: string, appPath: string) => Promise<void>
        launch: (
            deviceId: string,
            bundleId: string,
            options?: IosAppLaunchOptions
        ) => Promise<IosAppLaunchResult>
        terminate: (deviceId: string, bundleId: string) => Promise<void>
        uninstall: (deviceId: string, bundleId: string) => Promise<void>
        list: (deviceId: string) => Promise<IosInstalledApp[]>
    }

    constructor(options: IosEmulatorBackendOptions = {}) {
        this.hostPlatform = options.platform ?? osPlatform()
        this.runner = options.runner ?? defaultProcessRunner
        this.serveSimPath = options.serveSimPath
        this.defaultQuality = options.defaultQuality ?? DEFAULT_IOS_STREAM_QUALITY
        this.waitForEndpointReady = options.waitForEndpointReady ?? waitForServeSimEndpointReady
        this.sendFrames = options.sendFrames ?? sendServeSimFrameSequence
        this.customSendFrames = options.sendFrames !== undefined
        this.fetchFn = options.fetchFn
        this.stateDir = options.stateDir
        this.resolveServeSimPackageJson = options.resolveServeSimPackageJson
        this.materializeServeSim = options.materializeServeSim
        this.probeFfmpeg = options.probeFfmpeg
        this.diagnosticReportsDir = options.diagnosticReportsDir

        this.bootOwnership = new SimulatorBootOwnership({
            platform: this.hostPlatform,
            runner: this.runner,
            bootTimeoutMs: options.bootTimeoutMs,
            pollIntervalMs: options.bootPollIntervalMs,
        })

        this.app = {
            install: (deviceId, appPath) => this.installApp(deviceId, appPath),
            launch: (deviceId, bundleId, launchOptions) =>
                this.launchApp(deviceId, bundleId, launchOptions),
            terminate: (deviceId, bundleId) => this.terminateApp(deviceId, bundleId),
            uninstall: (deviceId, bundleId) => this.uninstallApp(deviceId, bundleId),
            list: (deviceId) => this.listApps(deviceId),
        }
    }

    private get simctlOptions(): SimctlContextOptions {
        return {
            platform: this.hostPlatform,
            runner: this.runner,
        }
    }

    private get serveSimExecutable(): ServeSimExecutable {
        this.cachedServeSimExecutable ??= resolveServeSimExecutable({
            serveSimPath: this.serveSimPath,
            platform: this.hostPlatform,
            materialize: this.materializeServeSim,
            resolvePackageJson: this.resolveServeSimPackageJson,
        })
        return this.cachedServeSimExecutable
    }

    isSupportedOnHost(): boolean {
        return isDarwinPlatform(this.hostPlatform)
    }

    async checkServeSimAvailable(): Promise<void> {
        assertMacOs(this.hostPlatform)
        await this.execServeSim(['--help'], { timeoutMs: 10_000 })
    }

    getCachedFfmpegCapabilities(): FfmpegH264Capabilities | null {
        return this.cachedFfmpegCapabilities
    }

    async getFfmpegCapabilities(
        options: { refresh?: boolean } = {}
    ): Promise<FfmpegH264Capabilities> {
        if (!this.isSupportedOnHost()) {
            const unavailable: FfmpegH264Capabilities = {
                available: false,
                h264Videotoolbox: false,
                libx264: false,
                preferredEncoder: null,
            }
            this.cachedFfmpegCapabilities = unavailable
            return unavailable
        }

        if (!options.refresh && this.cachedFfmpegCapabilities) {
            return this.cachedFfmpegCapabilities
        }

        const caps = this.probeFfmpeg
            ? await this.probeFfmpeg()
            : await probeFfmpegH264Capabilities({
                  platform: this.hostPlatform,
                  bypassCache: options.refresh,
              })
        this.cachedFfmpegCapabilities = caps
        return caps
    }

    /**
     * Checks macOS host support, `xcrun simctl`, available simulators, `serve-sim`, and `ffmpeg`.
     * Always returns a structured availability report and never throws on Linux/Windows.
     */
    async checkAvailability(): Promise<IosBackendAvailability> {
        if (!this.isSupportedOnHost()) {
            return {
                available: false,
                reason: IOS_EMULATOR_MESSAGES.requiresMacos,
                devices: [],
                simctlAvailable: false,
                serveSimAvailable: false,
                ffmpegAvailable: false,
                h264VideotoolboxAvailable: false,
                h264Encoder: null,
            }
        }

        const ffmpegPromise = this.getFfmpegCapabilities().catch(
            (): FfmpegH264Capabilities => ({
                available: false,
                h264Videotoolbox: false,
                libx264: false,
                preferredEncoder: null,
            })
        )

        let devices: IosSimulatorDevice[] = []
        try {
            devices = await this.listDevices()
        } catch (error) {
            const ffmpeg = await ffmpegPromise
            return {
                available: false,
                reason:
                    error instanceof Error ? error.message : IOS_EMULATOR_MESSAGES.simctlUnavailable,
                devices: [],
                simctlAvailable: false,
                serveSimAvailable: false,
                ffmpegAvailable: ffmpeg.available,
                ...(ffmpeg.path ? { ffmpegPath: ffmpeg.path } : {}),
                h264VideotoolboxAvailable: ffmpeg.h264Videotoolbox,
                h264Encoder: ffmpeg.preferredEncoder,
            }
        }

        let serveSimAvailable = true
        let serveSimReason: string | undefined
        try {
            await this.checkServeSimAvailable()
        } catch (error) {
            serveSimAvailable = false
            serveSimReason =
                error instanceof Error ? error.message : IOS_EMULATOR_MESSAGES.serveSimUnavailable
        }

        const ffmpeg = await ffmpegPromise
        const ffmpegFields = {
            ffmpegAvailable: ffmpeg.available,
            ...(ffmpeg.path ? { ffmpegPath: ffmpeg.path } : {}),
            h264VideotoolboxAvailable: ffmpeg.h264Videotoolbox,
            h264Encoder: ffmpeg.preferredEncoder,
        }

        if (devices.length === 0) {
            return {
                available: false,
                reason: IOS_EMULATOR_MESSAGES.noSimulatorsFound,
                devices: [],
                simctlAvailable: true,
                serveSimAvailable,
                ...ffmpegFields,
            }
        }

        if (!serveSimAvailable) {
            return {
                available: false,
                reason: serveSimReason ?? IOS_EMULATOR_MESSAGES.serveSimUnavailable,
                devices,
                simctlAvailable: true,
                serveSimAvailable: false,
                ...ffmpegFields,
            }
        }

        return {
            available: true,
            devices,
            simctlAvailable: true,
            serveSimAvailable: true,
            ...ffmpegFields,
        }
    }

    async listDevices(
        options: { includeUnavailable?: boolean; iosOnly?: boolean } = {}
    ): Promise<IosSimulatorDevice[]> {
        if (!this.isSupportedOnHost()) {
            return []
        }
        return listSimulatorDevices({
            ...this.simctlOptions,
            includeUnavailable: options.includeUnavailable,
            iosOnly: options.iosOnly,
        })
    }

    async resolveDeviceId(deviceOrName: string): Promise<string> {
        return resolveSimulatorUdid(deviceOrName, this.simctlOptions)
    }

    async ownsDevice(id: string): Promise<boolean> {
        if (!this.isSupportedOnHost()) {
            return false
        }
        try {
            const needle = id.toLowerCase()
            const devices = await this.listDevices({ includeUnavailable: true })
            return devices.some(
                (device) => device.udid === id || device.name.toLowerCase() === needle
            )
        } catch {
            return false
        }
    }

    async boot(deviceId: string): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await this.bootOwnership.boot(udid)
    }

    async shutdown(
        deviceId: string,
        options?: { onlyIfBootedByBackend?: boolean }
    ): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await this.bootOwnership.shutdown(udid, options)
    }

    getSession(deviceId: string): IosEmulatorSessionInfo | null {
        return this.sessions.get(deviceId) ?? null
    }

    getQuality(deviceId?: string): IosStreamQualityConfig {
        const preset =
            (deviceId ? this.qualityByDevice.get(deviceId) : undefined) ?? this.defaultQuality
        return getIosStreamQualityConfig(preset)
    }

    setQuality(deviceId: string, preset: IosStreamQualityPreset): IosStreamQualityConfig {
        if (!isIosStreamQualityPreset(preset)) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                `Invalid quality preset "${String(preset)}". Expected smooth, standard, hd, hd60, or native.`
            )
        }
        const config = getIosStreamQualityConfig(preset)
        this.qualityByDevice.set(deviceId, preset)

        const session = this.sessions.get(deviceId)
        if (session) {
            this.sessions.set(deviceId, { ...session, quality: preset })
        }

        const streams = this.activeStreams.get(deviceId)
        if (streams) {
            for (const stream of streams) {
                stream.setQuality(preset)
            }
        }
        return config
    }

    async startSession(
        deviceId: string,
        options: { quality?: IosStreamQualityPreset; hideSimulatorApp?: boolean } = {}
    ): Promise<IosEmulatorSessionInfo> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        const quality = options.quality ?? this.qualityByDevice.get(udid) ?? this.defaultQuality
        if (!isIosStreamQualityPreset(quality)) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                `Invalid quality preset "${String(quality)}".`
            )
        }

        await this.bootOwnership.boot(udid)

        const startDetachedHelper = async (): Promise<IosEmulatorSessionInfo> => {
            const raw = await this.execServeSim(['--detach', '-q', udid], { json: true })
            return parseServeSimDetachedSession(raw, udid, quality, this.stateDir)
        }

        const waitForReadyOrKill = async (info: IosEmulatorSessionInfo): Promise<boolean> => {
            if (
                (await this.waitForEndpointReady(info.streamUrl)) &&
                (await this.hasHelperForSession(info))
            ) {
                return true
            }
            await this.stopSession(info.udid, {
                helperPid: info.helperPid,
                includeOrphaned: true,
            })
            return false
        }

        const throwPersistentMissingFramebuffer = (error: IosEmulatorError): never => {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                `Simulator ${udid} keeps booting without a working display (no framebuffer descriptor), even after a reboot. Erase it with \`xcrun simctl erase ${udid}\` or recreate it in Xcode > Window > Devices and Simulators.\n\n${error.message}`
            )
        }

        let didRecycleWedgedBoot = false
        const startHelperRecyclingWedgedBoot = async (): Promise<IosEmulatorSessionInfo> => {
            try {
                return await startDetachedHelper()
            } catch (error) {
                if (!isMissingFramebufferError(error)) {
                    throw error
                }
                if (didRecycleWedgedBoot) {
                    return throwPersistentMissingFramebuffer(error)
                }
                didRecycleWedgedBoot = true
                await this.bootOwnership.reboot(udid)
                try {
                    return await startDetachedHelper()
                } catch (retryError) {
                    if (!isMissingFramebufferError(retryError)) {
                        throw retryError
                    }
                    return throwPersistentMissingFramebuffer(retryError)
                }
            }
        }

        let info = await startHelperRecyclingWedgedBoot()
        if (!(await waitForReadyOrKill(info))) {
            info = await startHelperRecyclingWedgedBoot()
            if (!(await waitForReadyOrKill(info))) {
                throw new IosEmulatorError(
                    'emulator_helper_failed',
                    IOS_EMULATOR_MESSAGES.serveSimEndpointUnreachable
                )
            }
        }

        if (options.hideSimulatorApp !== false) {
            await hideNativeSimulatorApp(this.simctlOptions).catch(() => {})
        }

        this.qualityByDevice.set(udid, quality)
        this.sessions.set(udid, info)
        return info
    }

    async stopSession(
        deviceId: string,
        options: { helperPid?: number; includeOrphaned?: boolean } = {}
    ): Promise<void> {
        const udid = this.isSupportedOnHost()
            ? await this.resolveDeviceId(deviceId).catch(() => deviceId)
            : deviceId

        const streams = this.activeStreams.get(udid)
        if (streams) {
            for (const stream of streams) {
                stream.stop()
            }
            this.activeStreams.delete(udid)
        }

        const existing = this.sessions.get(udid)
        this.sessions.delete(udid)
        this.closeInputSocket(udid)

        if (!this.isSupportedOnHost()) {
            return
        }

        await this.execServeSim(serveSimKillArgs(udid)).catch(() => {})
        await killServeSimHelperProcessesForDevice(udid, {
            helperPid: options.helperPid ?? existing?.helperPid,
            includeOrphaned: options.includeOrphaned,
            platform: this.hostPlatform,
            runner: this.runner,
        }).catch(() => {})
    }

    async isSessionReusable(info: IosEmulatorSessionInfo): Promise<boolean> {
        if (!(await this.waitForEndpointReady(info.streamUrl))) {
            return false
        }
        return this.hasHelperForSession(info)
    }

    createFrameStream(
        deviceIdOrSession: string | IosEmulatorSessionInfo,
        callbacks: MjpegFrameStreamCallbacks,
        options: MjpegFrameStreamOptions = {}
    ): MjpegFrameStream {
        const session =
            typeof deviceIdOrSession === 'string'
                ? this.sessions.get(deviceIdOrSession)
                : deviceIdOrSession
        if (!session) {
            throw new IosEmulatorError(
                'emulator_no_active',
                `No active iOS simulator session for "${String(deviceIdOrSession)}". Start a session first.`
            )
        }
        const quality =
            options.quality ?? this.qualityByDevice.get(session.udid) ?? session.quality
        const stream = new MjpegFrameStream(session.streamUrl, callbacks, {
            ...options,
            quality,
        })

        let set = this.activeStreams.get(session.udid)
        if (!set) {
            set = new Set()
            this.activeStreams.set(session.udid, set)
        }
        set.add(stream)

        const originalStop = stream.stop.bind(stream)
        stream.stop = () => {
            originalStop()
            this.activeStreams.get(session.udid)?.delete(stream)
        }

        return stream
    }

    createVideoStream(
        deviceIdOrSession: string | IosEmulatorSessionInfo,
        callbacks: IosFfmpegH264StreamCallbacks,
        options: IosFfmpegH264StreamOptions = {}
    ): IosFfmpegH264Stream {
        const session =
            typeof deviceIdOrSession === 'string'
                ? this.sessions.get(deviceIdOrSession)
                : deviceIdOrSession
        if (!session) {
            throw new IosEmulatorError(
                'emulator_no_active',
                `No active iOS simulator session for "${String(deviceIdOrSession)}". Start a session first.`
            )
        }
        const quality =
            options.quality ?? this.qualityByDevice.get(session.udid) ?? session.quality
        const stream = new IosFfmpegH264Stream(session.streamUrl, callbacks, {
            ...options,
            quality,
            platform: options.platform ?? this.hostPlatform,
            capabilities: options.capabilities ?? this.cachedFfmpegCapabilities ?? undefined,
            probeCapabilities:
                options.probeCapabilities ?? (() => this.getFfmpegCapabilities()),
        })

        let set = this.activeStreams.get(session.udid)
        if (!set) {
            set = new Set()
            this.activeStreams.set(session.udid, set)
        }
        set.add(stream)

        const originalStop = stream.stop.bind(stream)
        stream.stop = () => {
            originalStop()
            this.activeStreams.get(session.udid)?.delete(stream)
        }

        return stream
    }

    async screenshot(
        deviceId: string,
        options: IosScreenshotOptions = {}
    ): Promise<IosScreenshotResult> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        const streamUrl = options.streamUrl ?? this.resolveActiveStreamUrl(udid)

        if (options.preferServeSim && streamUrl && options.format !== 'png') {
            const data = await captureMjpegSnapshot(streamUrl, {
                timeoutMs: options.timeoutMs,
                quality: this.getQuality(udid).preset,
            })
            return {
                data,
                mimeType: 'image/jpeg',
                source: 'serve-sim',
            }
        }

        return captureSimctlScreenshot(udid, {
            ...this.simctlOptions,
            format: options.format,
            timeoutMs: options.timeoutMs,
        })
    }

    async touch(
        deviceId: string,
        point: IosTouchPoint,
        options: { wsUrl?: string | null } = {}
    ): Promise<void> {
        assertMacOs(this.hostPlatform)
        const activeSession = this.sessions.get(deviceId)
        const udid = activeSession ? activeSession.udid : await this.resolveDeviceId(deviceId)
        const targetWsUrl = options.wsUrl ?? activeSession?.wsUrl ?? this.resolveActiveWsUrl(udid)
        if (!targetWsUrl) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS emulator WebSocket stream for touch input.'
            )
        }
        const clamp = (value: number): number =>
            Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
        const frame = encodeServeSimTouchFrame({
            type: point.type,
            x: clamp(point.x),
            y: clamp(point.y),
            ...(point.edge !== undefined ? { edge: point.edge } : {}),
        })
        if (this.customSendFrames) {
            await this.sendFrames(targetWsUrl, [{ frame, delayAfterMs: 0 }])
            return
        }
        let socket = this.inputSockets.get(udid)
        if (!socket) {
            socket = new PersistentServeSimInputSocket(targetWsUrl)
            this.inputSockets.set(udid, socket)
        }
        await socket.send(frame)
    }

    async tap(
        deviceId: string,
        x: number,
        y: number,
        options: { wsUrl?: string | null } = {}
    ): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        await assertSimulatorInputNotShadowedByDeviceHub(udid, this.simctlOptions)

        if (options.wsUrl) {
            await this.sendFrames(options.wsUrl, buildTapFrames(x, y))
            return
        }

        await this.execServeSim(['tap', x.toString(), y.toString(), '-d', udid])
    }

    async doubleTap(
        deviceId: string,
        x: number,
        y: number,
        options: IosDoubleTapOptions = {}
    ): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        await assertSimulatorInputNotShadowedByDeviceHub(udid, this.simctlOptions)

        const wsUrl = options.wsUrl ?? this.resolveActiveWsUrl(udid)
        if (wsUrl) {
            await this.sendFrames(wsUrl, buildDoubleTapFrames(x, y, options.intervalMs))
            return
        }

        await this.execServeSim(['tap', x.toString(), y.toString(), '-d', udid])
        await delay(Math.max(20, options.intervalMs ?? 80))
        await this.execServeSim(['tap', x.toString(), y.toString(), '-d', udid])
    }

    async longPress(
        deviceId: string,
        x: number,
        y: number,
        options: IosLongPressOptions = {}
    ): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        await assertSimulatorInputNotShadowedByDeviceHub(udid, this.simctlOptions)

        const wsUrl = options.wsUrl ?? this.resolveActiveWsUrl(udid)
        if (!wsUrl) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS emulator WebSocket stream for long-press input.'
            )
        }
        await this.sendFrames(wsUrl, buildLongPressFrames(x, y, options.durationMs))
    }

    async swipe(deviceId: string, options: IosSwipeOptions): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        await assertSimulatorInputNotShadowedByDeviceHub(udid, this.simctlOptions)

        const wsUrl = options.wsUrl ?? this.resolveActiveWsUrl(udid)
        if (!wsUrl) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS emulator WebSocket stream for swipe input.'
            )
        }
        await this.sendFrames(wsUrl, buildSwipeFrames(options))
    }

    async gesture(
        deviceId: string,
        points: readonly IosTouchPoint[],
        wsUrl?: string | null
    ): Promise<void> {
        if (points.length === 0) {
            return
        }
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        await assertSimulatorInputNotShadowedByDeviceHub(udid, this.simctlOptions)

        const targetWsUrl = wsUrl ?? this.resolveActiveWsUrl(udid)
        if (!targetWsUrl) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS emulator WebSocket stream for gesture input.'
            )
        }
        await this.sendFrames(targetWsUrl, buildGestureFrames(points))
    }

    async typeText(
        deviceId: string,
        text: string,
        options: IosTypeTextOptions = {}
    ): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        await assertSimulatorInputNotShadowedByDeviceHub(udid, this.simctlOptions)

        await typeSimulatorText({
            udid,
            text,
            paste: options.paste ?? false,
            wsUrl: options.wsUrl ?? this.resolveActiveWsUrl(udid),
            // `--` prevents text like "--help" from being interpreted as a serve-sim flag.
            typeKeys: () => this.execServeSim(['type', '-d', udid, '--', text]),
            sendFrames: this.sendFrames,
            simctlOptions: this.simctlOptions,
        })
    }

    async pressKey(
        deviceId: string,
        keyOrCode: string,
        options: IosKeyInputOptions = {}
    ): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        await assertSimulatorInputNotShadowedByDeviceHub(udid, this.simctlOptions)

        const frames = buildServeSimKeyboardFramesForKey(keyOrCode, options.modifiers)
        if (!frames || frames.length === 0) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                `Unsupported keyboard key or code "${keyOrCode}".`
            )
        }
        const wsUrl = options.wsUrl ?? this.resolveActiveWsUrl(udid)
        if (!wsUrl) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS emulator WebSocket stream for key input.'
            )
        }
        await this.sendFrames(wsUrl, frames.map(encodeServeSimKeyboardFrame))
    }

    async button(deviceId: string, button: IosHardwareButton | string): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        const mapped = normalizeIosHardwareButton(button)
        await this.execServeSim(['button', mapped, '-d', udid])
    }

    async rotate(deviceId: string, orientation: IosOrientation | string): Promise<void> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        const mapped = normalizeIosOrientation(orientation)
        await this.execServeSim(['rotate', mapped, '-d', udid])
    }

    async execServeSimRaw(deviceId: string, command: string): Promise<unknown> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        const rawArgs = stripEmulatorTargetArgs(parseServeSimCommandArgs(command.trim()))
        return this.execServeSim([...rawArgs, '-d', udid], { json: true })
    }

    async getAccessibilityTree(deviceId: string, axUrl?: string): Promise<NormalizedAxNode[]> {
        assertMacOs(this.hostPlatform)
        const udid = await this.resolveDeviceId(deviceId)
        const resolvedAxUrl = axUrl ?? this.resolveActiveAxUrl(udid)
        if (!resolvedAxUrl) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS emulator AX endpoint — start a serve-sim session first.'
            )
        }
        return requestServeSimAccessibilityTree(resolvedAxUrl, { fetchFn: this.fetchFn })
    }

    async installApp(deviceId: string, appPath: string): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await installSimulatorApp(udid, appPath, this.simctlOptions)
    }

    async launchApp(
        deviceId: string,
        bundleId: string,
        options?: IosAppLaunchOptions
    ): Promise<IosAppLaunchResult> {
        const udid = await this.resolveDeviceId(deviceId)
        return launchSimulatorApp(udid, bundleId, options, this.simctlOptions)
    }

    async terminateApp(deviceId: string, bundleId: string): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await terminateSimulatorApp(udid, bundleId, this.simctlOptions)
    }

    async uninstallApp(deviceId: string, bundleId: string): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await uninstallSimulatorApp(udid, bundleId, this.simctlOptions)
    }

    async listApps(deviceId: string): Promise<IosInstalledApp[]> {
        const udid = await this.resolveDeviceId(deviceId)
        return listSimulatorApps(udid, this.simctlOptions)
    }

    async setPermission(
        deviceId: string,
        action: IosPrivacyAction,
        service: IosPrivacyService,
        bundleId?: string
    ): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await setSimulatorPrivacyPermission(udid, action, service, bundleId, this.simctlOptions)
    }

    async openUrl(deviceId: string, url: string): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await openSimulatorUrl(udid, url, this.simctlOptions)
    }

    async setClipboard(deviceId: string, text: string): Promise<void> {
        const udid = await this.resolveDeviceId(deviceId)
        await setSimulatorClipboard(udid, text, this.simctlOptions)
    }

    async getClipboard(deviceId: string): Promise<string> {
        const udid = await this.resolveDeviceId(deviceId)
        return getSimulatorClipboard(udid, this.simctlOptions)
    }

    async getLogs(deviceId: string, options?: IosLogOptions): Promise<string> {
        const udid = await this.resolveDeviceId(deviceId)
        return getSimulatorLogs(udid, options, this.simctlOptions)
    }

    private resolveDiagnosticReportsDir(): string {
        return this.diagnosticReportsDir ?? join(homedir(), 'Library', 'Logs', 'DiagnosticReports')
    }

    async listCrashReports(
        _deviceId: string,
        options: IosListCrashReportsOptions = {}
    ): Promise<IosCrashSummary[]> {
        assertMacOs(this.hostPlatform)
        const dir = this.resolveDiagnosticReportsDir()
        let entries
        try {
            entries = await readdir(dir, { withFileTypes: true })
        } catch (error) {
            const err = error as NodeJS.ErrnoException
            if (err?.code === 'ENOENT') {
                return []
            }
            throw new IosEmulatorError(
                'emulator_error',
                `Failed to read DiagnosticReports directory "${dir}": ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            )
        }

        const processFilter = options.processName?.trim().toLowerCase()
        const ranked: Array<IosCrashSummary & { mtimeMs: number }> = []

        for (const entry of entries) {
            if (!entry.isFile() || !SIMULATOR_CRASH_EXT_RE.test(entry.name)) {
                continue
            }
            const processName = parseIosCrashProcessName(entry.name)
            if (processFilter && !processName.toLowerCase().includes(processFilter)) {
                continue
            }
            try {
                const fileStat = await stat(join(dir, entry.name))
                if (!fileStat.isFile()) {
                    continue
                }
                ranked.push({
                    id: entry.name,
                    processName,
                    timestamp: fileStat.mtime.toISOString(),
                    sizeBytes: fileStat.size,
                    mtimeMs: fileStat.mtimeMs,
                })
            } catch {
                // Skip files removed concurrently while scanning.
            }
        }

        ranked.sort((a, b) => {
            if (a.mtimeMs !== b.mtimeMs) {
                return b.mtimeMs - a.mtimeMs
            }
            return b.id.localeCompare(a.id)
        })

        const limit =
            typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
                ? Math.floor(options.limit)
                : DEFAULT_SIMULATOR_CRASH_LIMIT
        return ranked.slice(0, limit).map(({ mtimeMs: _mtimeMs, ...summary }) => summary)
    }

    async getCrashReport(
        _deviceId: string,
        crashId: string,
        options: IosGetCrashReportOptions = {}
    ): Promise<IosCrashReport> {
        assertMacOs(this.hostPlatform)
        const safeCrashId = assertSafeCrashFileName(crashId)
        const dir = this.resolveDiagnosticReportsDir()
        const filePath = join(dir, safeCrashId)
        const maxBytes =
            typeof options.maxBytes === 'number' &&
            Number.isFinite(options.maxBytes) &&
            options.maxBytes > 0
                ? Math.floor(options.maxBytes)
                : DEFAULT_SIMULATOR_CRASH_MAX_BYTES

        try {
            const fileStat = await stat(filePath)
            if (!fileStat.isFile()) {
                throw new IosEmulatorError(
                    'emulator_invalid_argument',
                    `Crash report "${safeCrashId}" is not a regular file.`
                )
            }
            const rawBuf = await readFile(filePath)
            const { content, truncated } = sliceUtf8Buffer(rawBuf, maxBytes)
            return {
                id: safeCrashId,
                processName: parseIosCrashProcessName(safeCrashId),
                timestamp: fileStat.mtime.toISOString(),
                content,
                truncated,
            }
        } catch (error) {
            if (error instanceof IosEmulatorError) {
                throw error
            }
            const err = error as NodeJS.ErrnoException
            if (err?.code === 'ENOENT') {
                throw new IosEmulatorError(
                    'emulator_error',
                    `Crash report "${safeCrashId}" not found in DiagnosticReports.`
                )
            }
            throw new IosEmulatorError(
                'emulator_error',
                `Failed to read crash report "${safeCrashId}": ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            )
        }
    }

    private closeInputSocket(udid: string): void {
        const socket = this.inputSockets.get(udid)
        if (socket) {
            this.inputSockets.delete(udid)
            socket.close()
        }
    }

    private resolveActiveStreamUrl(udid: string): string | null {
        const session = this.sessions.get(udid)
        if (session?.streamUrl) {
            return session.streamUrl
        }
        const state = readServeSimStateFile(udid, this.stateDir)
        if (state?.streamUrl) {
            return state.streamUrl
        }
        if (state?.url) {
            return state.url.endsWith('/stream.mjpeg')
                ? state.url
                : `${state.url.replace(/\/$/, '')}/stream.mjpeg`
        }
        return null
    }

    private resolveActiveWsUrl(udid: string): string | null {
        const session = this.sessions.get(udid)
        if (session?.wsUrl) {
            return session.wsUrl
        }
        const state = readServeSimStateFile(udid, this.stateDir)
        return state?.wsUrl ?? null
    }

    private resolveActiveAxUrl(udid: string): string | null {
        const session = this.sessions.get(udid)
        if (session?.axUrl) {
            return session.axUrl
        }
        if (session?.streamUrl) {
            return deriveAxUrlFromStreamUrl(session.streamUrl) ?? null
        }
        const state = readServeSimStateFile(udid, this.stateDir)
        if (state?.axUrl) {
            return state.axUrl
        }
        const streamUrl = this.resolveActiveStreamUrl(udid)
        return deriveAxUrlFromStreamUrl(streamUrl ?? undefined) ?? null
    }

    private async hasHelperForSession(info: IosEmulatorSessionInfo): Promise<boolean> {
        try {
            const helpers = await listServeSimHelperProcessesForDevice(info.udid, {
                helperPid: info.helperPid,
                includeOrphaned: info.helperPid === undefined,
                platform: this.hostPlatform,
                runner: this.runner,
            })
            return helpers.length > 0
        } catch {
            // Endpoint readiness already proves the helper is serving.
            return true
        }
    }

    private async execServeSim(
        args: string[],
        options?: { json?: boolean; timeoutMs?: number }
    ): Promise<unknown> {
        return execServeSimCommand(this.serveSimExecutable, args, {
            ...options,
            runner: this.runner,
            platform: this.hostPlatform,
        })
    }
}
