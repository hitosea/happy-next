/**
 * `IosPhysicalBackend` facade uniting `xcrun devicectl`, `iproxy`/`go-ios` port
 * forwarding, WebDriverAgent REST control, and the shared MJPEG -> ffmpeg H.264
 * streaming pipeline into a clean macOS-guarded API symmetrical with `IosEmulatorBackend`.
 */

import { platform as osPlatform } from 'node:os'
import { IosEmulatorError } from '../errors'
import {
    IosFfmpegH264Stream,
    probeFfmpegH264Capabilities,
    type FfmpegH264Capabilities,
    type IosFfmpegH264StreamCallbacks,
    type IosFfmpegH264StreamOptions,
} from '../ffmpeg-transcoder'
import {
    captureMjpegSnapshot,
    MjpegFrameStream,
    type MjpegFrameStreamCallbacks,
    type MjpegFrameStreamOptions,
} from '../mjpeg-stream'
import { defaultProcessRunner } from '../process-runner'
import {
    DEFAULT_IOS_STREAM_QUALITY,
    getIosStreamQualityConfig,
    isIosStreamQualityPreset,
    type IosAppLaunchOptions,
    type IosAppLaunchResult,
    type IosBackendCapabilities,
    type IosCrashReport,
    type IosCrashSummary,
    type IosDoubleTapOptions,
    type IosGetCrashReportOptions,
    type IosHardwareButton,
    type IosInstalledApp,
    type IosKeyInputOptions,
    type IosListCrashReportsOptions,
    type IosLogOptions,
    type IosLongPressOptions,
    type IosOrientation,
    type IosStreamQualityConfig,
    type IosStreamQualityPreset,
    type IosSwipeOptions,
    type IosTouchPoint,
    type NormalizedAxNode,
    type ProcessRunner,
} from '../types'
import {
    IosCmioH264Stream,
    probeCmioCaptureAvailability,
    type CmioCaptureAvailability,
    type CmioDeviceMatchTarget,
    type IosCmioH264StreamCallbacks,
    type IosCmioH264StreamOptions,
} from './cmio-capture'
import {
    getPhysicalCrashReport,
    getPhysicalDeviceLogs,
    installPhysicalApp,
    launchPhysicalApp,
    listPhysicalApps,
    listPhysicalCrashReports,
    listPhysicalIosDevices,
    resolvePhysicalDevice,
    terminatePhysicalApp,
    uninstallPhysicalApp,
    type DevicectlContextOptions,
} from './devicectl'
import type {
    IosPhysicalAvailability,
    IosPhysicalDevice,
    IosPhysicalScreenshotOptions,
    IosPhysicalScreenshotResult,
    IosPhysicalSessionInfo,
    IosPhysicalTypeTextOptions,
} from './types'
import { WdaClient } from './wda-client'
import { WdaRuntimeManager, type SpawnChildFn } from './wda-runtime'

const PHYSICAL_REQUIRES_MACOS =
    'iOS physical device support requires macOS with Xcode Command Line Tools.'
const DEFAULT_CMIO_WDA_HEALTH_CHECK_DELAY_MS = 1_500
const WDA_NETWORK_DISCONNECT_RE =
    /fetch failed|ECONNRESET|ECONNREFUSED|socket hang up|terminated/i

function isWdaNetworkDisconnectError(error: unknown, depth = 0): boolean {
    if (!error || depth > 4) {
        return false
    }
    if (typeof error === 'string') {
        return WDA_NETWORK_DISCONNECT_RE.test(error)
    }
    if (typeof error === 'object') {
        const record = error as { message?: unknown; code?: unknown; cause?: unknown }
        if (typeof record.message === 'string' && WDA_NETWORK_DISCONNECT_RE.test(record.message)) {
            return true
        }
        if (typeof record.code === 'string' && WDA_NETWORK_DISCONNECT_RE.test(record.code)) {
            return true
        }
        if (record.cause && record.cause !== error) {
            return isWdaNetworkDisconnectError(record.cause, depth + 1)
        }
    }
    return false
}

export interface IosCmioStreamLike {
    start: () => void
    stop: () => void
    setQuality: (preset: IosStreamQualityPreset) => IosStreamQualityConfig
}

export interface IosPhysicalVideoStream {
    start: () => void
    stop: () => void
    setQuality: (preset: IosStreamQualityPreset) => IosStreamQualityConfig
    getQuality: () => IosStreamQualityConfig
    setPreferMjpegPassthrough?: (enabled: boolean) => void
}

export interface IosPhysicalVideoStreamOptions extends IosFfmpegH264StreamOptions {
    preferCmio?: boolean
    preferMjpegPassthrough?: boolean
    createCmioStream?: (
        target: CmioDeviceMatchTarget,
        callbacks: IosCmioH264StreamCallbacks,
        options: IosCmioH264StreamOptions
    ) => IosCmioStreamLike
}

export interface IosPhysicalBackendOptions {
    platform?: NodeJS.Platform
    runner?: ProcessRunner
    env?: NodeJS.ProcessEnv
    homeDir?: string
    tempDir?: string
    defaultQuality?: IosStreamQualityPreset
    preferCmio?: boolean
    fetchFn?: typeof fetch
    spawnFn?: SpawnChildFn
    allocatePort?: () => Promise<number>
    existsSync?: (path: string) => boolean
    readdirSync?: (path: string) => string[]
    wdaReadyTimeoutMs?: number
    wdaRequestTimeoutMs?: number
    pollIntervalMs?: number
    initialProbeDelayMs?: number
    cmioWdaHealthCheckDelayMs?: number
    delayFn?: (ms: number) => Promise<void>
    probeFfmpeg?: () => Promise<FfmpegH264Capabilities>
    probeCmioCapture?: () => Promise<CmioCaptureAvailability>
    createCmioStream?: (
        target: CmioDeviceMatchTarget,
        callbacks: IosCmioH264StreamCallbacks,
        options: IosCmioH264StreamOptions
    ) => IosCmioStreamLike
    runtimeManager?: WdaRuntimeManager
    createWdaClient?: (baseUrl: string) => WdaClient
}

type IosManagedStream = {
    stop: () => void
    setQuality: (preset: IosStreamQualityPreset) => IosStreamQualityConfig
    refreshStreamUrl?: (newStreamUrl: string) => void
}

export class IosPhysicalBackend {
    readonly platform = 'ios' as const
    readonly kind = 'physical' as const
    readonly streamCodec = 'mjpeg' as const
    readonly capabilities: IosBackendCapabilities = {
        install: true,
        launch: true,
        terminate: true,
        uninstall: true,
        listApps: true,
        permissions: false,
        openUrl: true,
        clipboard: true,
        logs: true,
        screenshot: true,
        accessibilityTree: true,
        streaming: true,
    }

    private readonly hostPlatform: NodeJS.Platform
    private readonly runner: ProcessRunner
    private readonly env?: NodeJS.ProcessEnv
    private readonly homeDir?: string
    private readonly tempDir?: string
    private readonly existsSyncFn?: (path: string) => boolean
    private readonly defaultQuality: IosStreamQualityPreset
    private readonly preferCmio: boolean
    private readonly fetchFn?: typeof fetch
    private readonly wdaRequestTimeoutMs?: number
    private readonly cmioWdaHealthCheckDelayMs: number
    private readonly probeFfmpeg?: () => Promise<FfmpegH264Capabilities>
    private readonly probeCmioCapture?: () => Promise<CmioCaptureAvailability>
    private readonly createCmioStreamFn?: (
        target: CmioDeviceMatchTarget,
        callbacks: IosCmioH264StreamCallbacks,
        options: IosCmioH264StreamOptions
    ) => IosCmioStreamLike
    private readonly runtime: WdaRuntimeManager
    private readonly createWdaClientFn: (baseUrl: string) => WdaClient

    private cachedFfmpegCapabilities: FfmpegH264Capabilities | null = null
    private cachedCmioAvailability: CmioCaptureAvailability | null = null
    private readonly sessions = new Map<string, IosPhysicalSessionInfo>()
    private readonly sessionDevices = new Map<string, IosPhysicalDevice>()
    private readonly wdaClients = new Map<string, WdaClient>()
    private readonly qualityByDevice = new Map<string, IosStreamQualityPreset>()
    private readonly activeStreams = new Map<string, Set<IosManagedStream>>()
    private readonly inFlightRecoveries = new Map<string, Promise<WdaClient>>()
    private readonly cmioRecoveryTimers = new Map<string, Set<NodeJS.Timeout>>()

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

    constructor(options: IosPhysicalBackendOptions = {}) {
        this.hostPlatform = options.platform ?? osPlatform()
        this.runner = options.runner ?? defaultProcessRunner
        this.env = options.env
        this.homeDir = options.homeDir
        this.tempDir = options.tempDir
        this.existsSyncFn = options.existsSync
        this.defaultQuality = options.defaultQuality ?? DEFAULT_IOS_STREAM_QUALITY
        this.preferCmio = options.preferCmio !== false
        this.fetchFn = options.fetchFn
        this.wdaRequestTimeoutMs = options.wdaRequestTimeoutMs
        this.cmioWdaHealthCheckDelayMs =
            options.cmioWdaHealthCheckDelayMs ?? DEFAULT_CMIO_WDA_HEALTH_CHECK_DELAY_MS
        this.probeFfmpeg = options.probeFfmpeg
        this.probeCmioCapture = options.probeCmioCapture
        this.createCmioStreamFn = options.createCmioStream

        this.runtime =
            options.runtimeManager ??
            new WdaRuntimeManager({
                platform: this.hostPlatform,
                env: options.env,
                homeDir: options.homeDir,
                runner: this.runner,
                spawnFn: options.spawnFn,
                fetchFn: options.fetchFn,
                allocatePort: options.allocatePort,
                existsSync: options.existsSync,
                readdirSync: options.readdirSync,
                wdaReadyTimeoutMs: options.wdaReadyTimeoutMs,
                pollIntervalMs: options.pollIntervalMs,
                initialProbeDelayMs: options.initialProbeDelayMs,
                delayFn: options.delayFn,
            })

        this.createWdaClientFn =
            options.createWdaClient ??
            ((baseUrl: string) =>
                new WdaClient(baseUrl, {
                    fetchFn: this.fetchFn,
                    timeoutMs: this.wdaRequestTimeoutMs,
                }))

        this.app = {
            install: (deviceId, appPath) => this.installApp(deviceId, appPath),
            launch: (deviceId, bundleId, launchOptions) =>
                this.launchApp(deviceId, bundleId, launchOptions),
            terminate: (deviceId, bundleId) => this.terminateApp(deviceId, bundleId),
            uninstall: (deviceId, bundleId) => this.uninstallApp(deviceId, bundleId),
            list: (deviceId) => this.listApps(deviceId),
        }
    }

    private get devicectlOptions(): DevicectlContextOptions {
        return {
            platform: this.hostPlatform,
            runner: this.runner,
            env: this.env,
            tempDir: this.tempDir,
            existsSync: this.existsSyncFn,
        }
    }

    private assertMacOsHost(): void {
        if (!this.isSupportedOnHost()) {
            throw new IosEmulatorError('emulator_not_macos', PHYSICAL_REQUIRES_MACOS)
        }
    }

    isSupportedOnHost(): boolean {
        return this.hostPlatform === 'darwin'
    }

    private isCmioDisabled(overridePreferCmio?: boolean): boolean {
        if (overridePreferCmio === false || !this.preferCmio) {
            return true
        }
        const env = this.env ?? process.env
        return env.HAPPY_IOS_DISABLE_CMIO === '1'
    }

    getCachedFfmpegCapabilities(): FfmpegH264Capabilities | null {
        return this.cachedFfmpegCapabilities
    }

    getCachedCmioCaptureAvailability(): CmioCaptureAvailability | null {
        return this.cachedCmioAvailability
    }

    async getCmioCaptureAvailability(
        options: { refresh?: boolean } = {}
    ): Promise<CmioCaptureAvailability> {
        if (!this.isSupportedOnHost()) {
            const unavailable: CmioCaptureAvailability = {
                available: false,
                reason: PHYSICAL_REQUIRES_MACOS,
                binaryCached: false,
                swiftcAvailable: false,
            }
            this.cachedCmioAvailability = unavailable
            return unavailable
        }

        if (this.isCmioDisabled()) {
            const disabled: CmioCaptureAvailability = {
                available: false,
                reason: 'CoreMediaIO USB capture is disabled.',
                binaryCached: false,
                swiftcAvailable: false,
            }
            this.cachedCmioAvailability = disabled
            return disabled
        }

        if (!options.refresh && this.cachedCmioAvailability) {
            return this.cachedCmioAvailability
        }

        const availability = this.probeCmioCapture
            ? await this.probeCmioCapture()
            : await probeCmioCaptureAvailability({
                  platform: this.hostPlatform,
                  homeDir: this.homeDir,
                  env: this.env,
                  runner: this.runner,
                  existsSync: this.existsSyncFn,
              })
        this.cachedCmioAvailability = availability
        return availability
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
                  env: this.env,
                  bypassCache: options.refresh,
              })
        this.cachedFfmpegCapabilities = caps
        return caps
    }

    /**
     * Checks macOS host support, `devicectl`, port-forwarding tools (`iproxy` / `go-ios`),
     * `xcodebuild`, local WDA configuration, connected physical iOS devices, and `ffmpeg`.
     * Never throws on non-macOS hosts.
     */
    async checkAvailability(): Promise<IosPhysicalAvailability> {
        if (!this.isSupportedOnHost()) {
            return {
                available: false,
                reason: PHYSICAL_REQUIRES_MACOS,
                devices: [],
                devicectlAvailable: false,
                iproxyAvailable: false,
                goIosAvailable: false,
                xcodebuildAvailable: false,
                wdaConfigured: false,
                wdaSource: 'none',
                ffmpegAvailable: false,
                h264VideotoolboxAvailable: false,
                h264Encoder: null,
                cmioCaptureAvailable: false,
            }
        }

        const [tools, ffmpeg, cmio] = await Promise.all([
            this.runtime.probeTools(),
            this.getFfmpegCapabilities().catch(
                (): FfmpegH264Capabilities => ({
                    available: false,
                    h264Videotoolbox: false,
                    libx264: false,
                    preferredEncoder: null,
                })
            ),
            this.getCmioCaptureAvailability().catch(
                (): CmioCaptureAvailability => ({
                    available: false,
                    binaryCached: false,
                    swiftcAvailable: false,
                })
            ),
        ])

        const ffmpegFields = {
            ffmpegAvailable: ffmpeg.available,
            ...(ffmpeg.path ? { ffmpegPath: ffmpeg.path } : {}),
            h264VideotoolboxAvailable: ffmpeg.h264Videotoolbox,
            h264Encoder: ffmpeg.preferredEncoder,
            cmioCaptureAvailable: cmio.available,
        }

        const baseFields = {
            devicectlAvailable: tools.devicectlAvailable,
            iproxyAvailable: tools.iproxyAvailable,
            ...(tools.iproxyPath ? { iproxyPath: tools.iproxyPath } : {}),
            goIosAvailable: tools.goIosAvailable,
            ...(tools.goIosPath ? { goIosPath: tools.goIosPath } : {}),
            xcodebuildAvailable: tools.xcodebuildAvailable,
            wdaConfigured: tools.wdaConfigured,
            ...(tools.wdaPath ? { wdaPath: tools.wdaPath } : {}),
            ...(tools.wdaSource ? { wdaSource: tools.wdaSource } : {}),
            ...ffmpegFields,
        }

        if (!tools.devicectlAvailable) {
            return {
                available: false,
                reason: 'Xcode CoreDevice CLI (`xcrun devicectl`) is unavailable. Install Xcode 15+ and run `sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer`.',
                devices: [],
                ...baseFields,
            }
        }

        let devices: IosPhysicalDevice[] = []
        try {
            devices = await this.listDevices()
        } catch (error) {
            return {
                available: false,
                reason:
                    error instanceof Error
                        ? error.message
                        : 'Failed to list physical iOS devices via `xcrun devicectl`.',
                devices: [],
                ...baseFields,
            }
        }

        if (!tools.iproxyAvailable && !tools.goIosAvailable) {
            return {
                available: false,
                reason: 'No USB port-forwarding tool found (`iproxy` or `go-ios`). Install `libusbmuxd` (`brew install libusbmuxd`) or `go-ios`.',
                devices,
                ...baseFields,
            }
        }

        if (devices.length === 0) {
            return {
                available: false,
                reason: 'No physical iPhone or iPad found. Connect a device via USB, unlock it, and trust this Mac.',
                devices: [],
                ...baseFields,
            }
        }

        const hasOnlineDevice = devices.some((d) => d.state === 'booted')
        if (!hasOnlineDevice) {
            return {
                available: false,
                reason: 'Physical iOS devices were detected, but none are currently paired and connected. Connect via USB, unlock the device, and trust this Mac.',
                devices,
                ...baseFields,
            }
        }

        if (!tools.wdaConfigured) {
            return {
                available: false,
                reason: 'WebDriverAgent is not configured. Run `happy emulator setup-wda` (or set `HAPPY_WDA_XCTESTRUN`, `HAPPY_WDA_PROJECT`, or `HAPPY_WDA_BUNDLE_ID`) to control physical iOS devices.',
                devices,
                ...baseFields,
            }
        }

        return {
            available: true,
            devices,
            ...baseFields,
        }
    }

    async listDevices(): Promise<IosPhysicalDevice[]> {
        if (!this.isSupportedOnHost()) {
            return []
        }
        return listPhysicalIosDevices(this.devicectlOptions)
    }

    async resolveDevice(deviceIdOrName: string): Promise<IosPhysicalDevice> {
        return resolvePhysicalDevice(deviceIdOrName, this.devicectlOptions)
    }

    async resolveDeviceId(deviceIdOrName: string): Promise<string> {
        const device = await this.resolveDevice(deviceIdOrName)
        return device.udid
    }

    async ownsDevice(id: string): Promise<boolean> {
        if (!this.isSupportedOnHost()) {
            return false
        }
        try {
            const needle = id.trim().toLowerCase()
            if (!needle) {
                return false
            }
            const devices = await this.listDevices()
            return devices.some(
                (d) =>
                    d.udid.toLowerCase() === needle ||
                    d.id.toLowerCase() === needle ||
                    d.coreDeviceId?.toLowerCase() === needle ||
                    d.name.toLowerCase() === needle
            )
        } catch {
            return false
        }
    }

    private resolveSessionUdid(deviceId: string): string | null {
        if (this.sessions.has(deviceId)) {
            return deviceId
        }
        const needle = deviceId.trim().toLowerCase()
        for (const [udid, session] of this.sessions.entries()) {
            if (
                udid.toLowerCase() === needle ||
                session.coreDeviceId?.toLowerCase() === needle
            ) {
                return udid
            }
        }
        return null
    }

    getSession(deviceId: string): IosPhysicalSessionInfo | null {
        const udid = this.resolveSessionUdid(deviceId)
        return udid ? (this.sessions.get(udid) ?? null) : null
    }

    getWdaClient(deviceId: string): WdaClient | null {
        const udid = this.resolveSessionUdid(deviceId)
        return udid ? (this.wdaClients.get(udid) ?? null) : null
    }

    private requireActiveClient(deviceId: string): { udid: string; client: WdaClient } {
        this.assertMacOsHost()
        const udid = this.resolveSessionUdid(deviceId)
        const client = udid ? this.wdaClients.get(udid) : undefined
        if (!udid || !client) {
            throw new IosEmulatorError(
                'emulator_no_active',
                `No active iOS physical device session for "${deviceId}". Start a session first.`
            )
        }
        return { udid, client }
    }

    private clearCmioRecoveryTimers(udid?: string): void {
        if (udid !== undefined) {
            const timers = this.cmioRecoveryTimers.get(udid)
            if (timers) {
                for (const timer of timers) {
                    clearTimeout(timer)
                }
                this.cmioRecoveryTimers.delete(udid)
            }
            return
        }
        for (const timers of this.cmioRecoveryTimers.values()) {
            for (const timer of timers) {
                clearTimeout(timer)
            }
        }
        this.cmioRecoveryTimers.clear()
    }

    private cancelCmioRecoveryTimer(udid: string, timer: NodeJS.Timeout | null): void {
        if (!timer) {
            return
        }
        clearTimeout(timer)
        const timers = this.cmioRecoveryTimers.get(udid)
        if (timers) {
            timers.delete(timer)
            if (timers.size === 0) {
                this.cmioRecoveryTimers.delete(udid)
            }
        }
    }

    private schedulePostCmioWdaHealthCheck(udid: string): NodeJS.Timeout | null {
        if (!this.sessions.has(udid)) {
            return null
        }

        const timer = setTimeout(() => {
            this.cancelCmioRecoveryTimer(udid, timer)
            if (!this.sessions.has(udid)) {
                return
            }
            void this.runtime
                .isDeviceRuntimeHealthy(udid)
                .then((healthy) => {
                    if (!healthy && this.sessions.has(udid)) {
                        return this.ensureWdaSessionHealthy(udid)
                    }
                    return undefined
                })
                .catch(() => {
                    // Silent background recovery — subsequent WDA commands will retry if needed.
                })
        }, this.cmioWdaHealthCheckDelayMs)
        timer.unref?.()

        let timers = this.cmioRecoveryTimers.get(udid)
        if (!timers) {
            timers = new Set()
            this.cmioRecoveryTimers.set(udid, timers)
        }
        timers.add(timer)
        return timer
    }

    private async ensureWdaSessionHealthy(udid: string): Promise<WdaClient> {
        const existingRecovery = this.inFlightRecoveries.get(udid)
        if (existingRecovery) {
            return existingRecovery
        }

        const recoveryPromise = (async (): Promise<WdaClient> => {
            const currentSession = this.sessions.get(udid)
            const currentClient = this.wdaClients.get(udid)
            if (!currentSession) {
                throw new IosEmulatorError(
                    'emulator_no_active',
                    `No active iOS physical device session for "${udid}". Start a session first.`
                )
            }

            const healthy = await this.runtime.isDeviceRuntimeHealthy(udid)
            if (healthy && currentClient) {
                return currentClient
            }

            if (!this.sessions.has(udid)) {
                throw new IosEmulatorError(
                    'emulator_no_active',
                    `No active iOS physical device session for "${udid}". Start a session first.`
                )
            }

            const device: Pick<
                IosPhysicalDevice,
                'udid' | 'coreDeviceId' | 'developerModeEnabled'
            > = this.sessionDevices.get(udid) ?? {
                udid: currentSession.udid,
                ...(currentSession.coreDeviceId
                    ? { coreDeviceId: currentSession.coreDeviceId }
                    : {}),
                developerModeEnabled: true,
            }

            const handle = await this.runtime.restartForDevice(device)
            const newClient = this.createWdaClientFn(handle.wdaBaseUrl)
            const quality =
                this.qualityByDevice.get(udid) ?? currentSession.quality ?? this.defaultQuality

            try {
                const wdaSessionId = await newClient.ensureSession()
                await newClient.applyQualityPreset(quality)

                const latestSession = this.sessions.get(udid)
                if (!latestSession) {
                    await newClient.deleteSession().catch(() => {})
                    await this.runtime.stopForDevice(udid).catch(() => {})
                    throw new IosEmulatorError(
                        'emulator_no_active',
                        `iOS physical device session for "${udid}" was stopped during WDA recovery.`
                    )
                }

                const [screenSizePoints, scaleFactor] = await Promise.all([
                    newClient.getWindowSizePoints().catch(() => latestSession.screenSizePoints),
                    newClient.getScreenScale().catch(() => latestSession.scaleFactor),
                ])

                this.wdaClients.set(udid, newClient)
                const prevStreamUrl = latestSession.streamUrl
                this.sessions.set(udid, {
                    ...latestSession,
                    wdaBaseUrl: handle.wdaBaseUrl,
                    streamUrl: handle.streamUrl,
                    localWdaPort: handle.localWdaPort,
                    localMjpegPort: handle.localMjpegPort,
                    wdaSessionId,
                    ...(screenSizePoints ? { screenSizePoints } : {}),
                    ...(scaleFactor !== undefined ? { scaleFactor } : {}),
                })
                if (handle.streamUrl !== prevStreamUrl) {
                    const streams = this.activeStreams.get(udid)
                    if (streams) {
                        for (const stream of streams) {
                            stream.refreshStreamUrl?.(handle.streamUrl)
                        }
                    }
                }
                return newClient
            } catch (error) {
                await newClient.deleteSession().catch(() => {})
                throw error
            }
        })().finally(() => {
            if (this.inFlightRecoveries.get(udid) === recoveryPromise) {
                this.inFlightRecoveries.delete(udid)
            }
        })

        this.inFlightRecoveries.set(udid, recoveryPromise)
        return recoveryPromise
    }

    private async withWdaRecovery<T>(
        deviceId: string,
        fn: (client: WdaClient, udid: string) => Promise<T>
    ): Promise<T> {
        const { udid, client } = this.requireActiveClient(deviceId)
        try {
            return await fn(client, udid)
        } catch (error) {
            if (!isWdaNetworkDisconnectError(error)) {
                throw error
            }
            const recoveredClient = await this.ensureWdaSessionHealthy(udid)
            return await fn(recoveredClient, udid)
        }
    }

    getQuality(deviceId?: string): IosStreamQualityConfig {
        const key = deviceId ? (this.resolveSessionUdid(deviceId) ?? deviceId) : undefined
        const preset = (key ? this.qualityByDevice.get(key) : undefined) ?? this.defaultQuality
        return getIosStreamQualityConfig(preset)
    }

    /**
     * Hot-switches stream quality for a physical iOS device: updates both active
     * MJPEG/ffmpeg transcoding pipelines and WDA's MJPEG server settings in sync.
     */
    setQuality(deviceId: string, preset: IosStreamQualityPreset): IosStreamQualityConfig {
        if (!isIosStreamQualityPreset(preset)) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                `Invalid quality preset "${String(preset)}". Expected smooth, standard, hd, hd60, or native.`
            )
        }

        const key = this.resolveSessionUdid(deviceId) ?? deviceId
        const config = getIosStreamQualityConfig(preset)
        this.qualityByDevice.set(key, preset)

        const session = this.sessions.get(key)
        if (session) {
            this.sessions.set(key, { ...session, quality: preset })
        }

        const streams = this.activeStreams.get(key)
        if (streams) {
            for (const stream of streams) {
                stream.setQuality(preset)
            }
        }

        const client = this.wdaClients.get(key)
        if (client) {
            void client.applyQualityPreset(preset).catch(() => {})
        }

        return config
    }

    async startSession(
        deviceId: string,
        options: { quality?: IosStreamQualityPreset; wdaReadyTimeoutMs?: number } = {}
    ): Promise<IosPhysicalSessionInfo> {
        this.assertMacOsHost()
        const device = await this.resolveDevice(deviceId)
        if (device.state !== 'booted') {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                `Physical iOS device "${device.name}" (${device.udid}) is currently offline. Connect it via USB, unlock it, and trust this Mac.`
            )
        }

        const quality =
            options.quality ?? this.qualityByDevice.get(device.udid) ?? this.defaultQuality
        if (!isIosStreamQualityPreset(quality)) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                `Invalid quality preset "${String(quality)}".`
            )
        }

        const handle = await this.runtime.startForDevice(device, {
            wdaReadyTimeoutMs: options.wdaReadyTimeoutMs,
        })

        const client = this.createWdaClientFn(handle.wdaBaseUrl)
        try {
            const wdaSessionId = await client.ensureSession()
            await client.applyQualityPreset(quality)

            const [screenSizePoints, scaleFactor] = await Promise.all([
                client.getWindowSizePoints().catch(() => undefined),
                client.getScreenScale().catch(() => device.scaleFactor),
            ])

            const sessionInfo: IosPhysicalSessionInfo = {
                deviceId: device.udid,
                udid: device.udid,
                ...(device.coreDeviceId ? { coreDeviceId: device.coreDeviceId } : {}),
                deviceName: device.name,
                wdaBaseUrl: handle.wdaBaseUrl,
                streamUrl: handle.streamUrl,
                localWdaPort: handle.localWdaPort,
                localMjpegPort: handle.localMjpegPort,
                wdaSessionId,
                streamCodec: 'mjpeg',
                quality,
                ...(screenSizePoints ? { screenSizePoints } : {}),
                ...(scaleFactor !== undefined ? { scaleFactor } : {}),
            }

            this.qualityByDevice.set(device.udid, quality)
            this.sessionDevices.set(device.udid, device)
            this.wdaClients.set(device.udid, client)
            this.sessions.set(device.udid, sessionInfo)
            return sessionInfo
        } catch (error) {
            await client.deleteSession().catch(() => {})
            await this.runtime.stopForDevice(device.udid).catch(() => {})
            throw error
        }
    }

    async stopSession(deviceId: string): Promise<void> {
        const knownKey = this.resolveSessionUdid(deviceId)
        const udid =
            knownKey ??
            (this.isSupportedOnHost()
                ? await this.resolveDeviceId(deviceId).catch(() => deviceId)
                : deviceId)

        this.clearCmioRecoveryTimers(udid)

        const streams = this.activeStreams.get(udid)
        if (streams) {
            for (const stream of streams) {
                stream.stop()
            }
            this.activeStreams.delete(udid)
        }

        const client = this.wdaClients.get(udid)
        this.wdaClients.delete(udid)
        this.sessions.delete(udid)
        this.sessionDevices.delete(udid)
        this.inFlightRecoveries.delete(udid)

        if (client) {
            await client.deleteSession().catch(() => {})
        }

        await this.runtime.stopForDevice(udid)
    }

    async isSessionReusable(info: IosPhysicalSessionInfo): Promise<boolean> {
        try {
            const client = this.createWdaClientFn(info.wdaBaseUrl)
            const status = await client.getStatus(2_000)
            return status.ready
        } catch {
            return false
        }
    }

    createFrameStream(
        deviceIdOrSession: string | IosPhysicalSessionInfo,
        callbacks: MjpegFrameStreamCallbacks,
        options: MjpegFrameStreamOptions = {}
    ): MjpegFrameStream {
        const session =
            typeof deviceIdOrSession === 'string'
                ? this.getSession(deviceIdOrSession)
                : deviceIdOrSession
        if (!session) {
            throw new IosEmulatorError(
                'emulator_no_active',
                `No active iOS physical device session for "${String(deviceIdOrSession)}". Start a session first.`
            )
        }
        const quality =
            options.quality ?? this.qualityByDevice.get(session.udid) ?? session.quality
        const stream = new MjpegFrameStream(session.streamUrl, callbacks, {
            ...options,
            raw: options.raw ?? false,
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
        deviceIdOrSession: string | IosPhysicalSessionInfo,
        callbacks: IosFfmpegH264StreamCallbacks,
        options: IosPhysicalVideoStreamOptions = {}
    ): IosPhysicalVideoStream {
        const session =
            typeof deviceIdOrSession === 'string'
                ? this.getSession(deviceIdOrSession)
                : deviceIdOrSession
        if (!session) {
            throw new IosEmulatorError(
                'emulator_no_active',
                `No active iOS physical device session for "${String(deviceIdOrSession)}". Start a session first.`
            )
        }

        const effectivePlatform = options.platform ?? this.hostPlatform
        const shouldTryCmio =
            effectivePlatform === 'darwin' && !this.isCmioDisabled(options.preferCmio)
        const createCmioStreamFn =
            options.createCmioStream ??
            this.createCmioStreamFn ??
            ((
                target: CmioDeviceMatchTarget,
                cmioCallbacks: IosCmioH264StreamCallbacks,
                cmioOptions: IosCmioH264StreamOptions
            ) => new IosCmioH264Stream(target, cmioCallbacks, cmioOptions))

        let currentQuality: IosStreamQualityPreset =
            options.quality ?? this.qualityByDevice.get(session.udid) ?? session.quality
        let started = false
        let stopped = false
        let activeEngine: 'cmio' | 'ffmpeg' | null = null
        let cmioStream: IosCmioStreamLike | null = null
        let ffmpegStream: IosFfmpegH264Stream | null = null
        let preferMjpegPassthrough = options.preferMjpegPassthrough === true
        let postCmioHealthTimer: NodeJS.Timeout | null = null
        let cmioPostMetaHealthCheckScheduled = false
        let generation = 0

        const clearStreamHealthTimer = (): void => {
            this.cancelCmioRecoveryTimer(session.udid, postCmioHealthTimer)
            postCmioHealthTimer = null
        }

        const registerActiveStream = (handle: IosManagedStream): void => {
            let set = this.activeStreams.get(session.udid)
            if (!set) {
                set = new Set()
                this.activeStreams.set(session.udid, set)
            }
            set.add(handle)
        }

        const startFfmpegFallback = (gen: number, overrideStreamUrl?: string): void => {
            if (stopped || !started || gen !== generation) {
                return
            }
            if (activeEngine === 'ffmpeg' && !overrideStreamUrl) {
                return
            }

            activeEngine = 'ffmpeg'
            clearStreamHealthTimer()
            const prevCmio = cmioStream
            cmioStream = null
            if (prevCmio) {
                try {
                    prevCmio.stop()
                } catch {
                    // Ignore teardown errors during fallback
                }
            }
            const prevFfmpeg = ffmpegStream
            ffmpegStream = null
            if (prevFfmpeg) {
                try {
                    prevFfmpeg.stop()
                } catch {
                    // Ignore teardown errors when refreshing streamUrl
                }
            }

            const { preferCmio: _preferCmio, createCmioStream: _createCmioStream, ...ffmpegOpts } =
                options
            const streamUrl =
                overrideStreamUrl ?? this.sessions.get(session.udid)?.streamUrl ?? session.streamUrl
            const fallback = new IosFfmpegH264Stream(
                streamUrl,
                {
                    onMeta: (meta) => {
                        if (stopped || gen !== generation || ffmpegStream !== fallback) {
                            return
                        }
                        callbacks.onMeta(meta)
                    },
                    onFrame: (frame) => {
                        if (stopped || gen !== generation || ffmpegStream !== fallback) {
                            return
                        }
                        callbacks.onFrame(frame)
                    },
                    onFallbackToMjpeg: (frame, reason) => {
                        if (stopped || gen !== generation || ffmpegStream !== fallback) {
                            return
                        }
                        callbacks.onFallbackToMjpeg(frame, reason)
                    },
                    onError: (message) => {
                        if (stopped || gen !== generation || ffmpegStream !== fallback) {
                            return
                        }
                        callbacks.onError(message)
                    },
                },
                {
                    ...ffmpegOpts,
                    raw: options.raw ?? false,
                    quality: currentQuality,
                    platform: effectivePlatform,
                    capabilities: options.capabilities ?? this.cachedFfmpegCapabilities ?? undefined,
                    probeCapabilities:
                        options.probeCapabilities ?? (() => this.getFfmpegCapabilities()),
                    preferMjpegPassthrough,
                }
            )
            ffmpegStream = fallback
            fallback.start()
        }

        const managedStream: IosPhysicalVideoStream & {
            refreshStreamUrl?: (newStreamUrl: string) => void
        } = {
            refreshStreamUrl: (newStreamUrl: string) => {
                if (!stopped && started && activeEngine === 'ffmpeg') {
                    startFfmpegFallback(generation, newStreamUrl)
                }
            },
            start: () => {
                if (started && !stopped) {
                    return
                }
                stopped = false
                started = true
                activeEngine = null
                cmioPostMetaHealthCheckScheduled = false
                clearStreamHealthTimer()
                const gen = ++generation
                registerActiveStream(managedStream)

                if (!shouldTryCmio) {
                    startFfmpegFallback(gen)
                    return
                }

                const target: CmioDeviceMatchTarget = {
                    udid: session.udid,
                    ...(session.coreDeviceId ? { coreDeviceId: session.coreDeviceId } : {}),
                    ...(session.deviceName ? { name: session.deviceName } : {}),
                }
                const cmioCallbacks: IosCmioH264StreamCallbacks = {
                    onMeta: (meta) => {
                        if (stopped || gen !== generation || activeEngine !== 'cmio') {
                            return
                        }
                        if (!cmioPostMetaHealthCheckScheduled) {
                            cmioPostMetaHealthCheckScheduled = true
                            postCmioHealthTimer = this.schedulePostCmioWdaHealthCheck(session.udid)
                        }
                        callbacks.onMeta(meta)
                    },
                    onFrame: (frame) => {
                        if (stopped || gen !== generation || activeEngine !== 'cmio') {
                            return
                        }
                        callbacks.onFrame(frame)
                    },
                    onUnavailable: () => {
                        if (stopped || gen !== generation || activeEngine !== 'cmio') {
                            return
                        }
                        startFfmpegFallback(gen)
                    },
                    onError: (message) => {
                        if (stopped || gen !== generation || activeEngine !== 'cmio') {
                            return
                        }
                        callbacks.onError(message)
                    },
                }
                const cmioOptions: IosCmioH264StreamOptions = {
                    quality: currentQuality,
                    platform: effectivePlatform,
                    homeDir: this.homeDir,
                    env: this.env,
                    runner: this.runner,
                    existsSync: this.existsSyncFn,
                    ...(options.idleFlushMs !== undefined
                        ? { idleFlushMs: options.idleFlushMs }
                        : {}),
                }

                try {
                    const cmio = createCmioStreamFn(target, cmioCallbacks, cmioOptions)
                    cmioStream = cmio
                    activeEngine = 'cmio'
                    cmio.start()
                } catch {
                    startFfmpegFallback(gen)
                }
            },
            setQuality: (preset: IosStreamQualityPreset) => {
                currentQuality = preset
                if (activeEngine === 'cmio' && cmioStream) {
                    return cmioStream.setQuality(preset)
                }
                if (activeEngine === 'ffmpeg' && ffmpegStream) {
                    return ffmpegStream.setQuality(preset)
                }
                return getIosStreamQualityConfig(preset)
            },
            getQuality: () => getIosStreamQualityConfig(currentQuality),
            setPreferMjpegPassthrough: (enabled: boolean) => {
                preferMjpegPassthrough = enabled
                if (activeEngine === 'ffmpeg' && ffmpegStream) {
                    ffmpegStream.setPreferMjpegPassthrough(enabled)
                }
            },
            stop: () => {
                stopped = true
                started = false
                generation += 1
                activeEngine = null
                clearStreamHealthTimer()

                const prevCmio = cmioStream
                cmioStream = null
                prevCmio?.stop()

                const prevFfmpeg = ffmpegStream
                ffmpegStream = null
                prevFfmpeg?.stop()

                this.activeStreams.get(session.udid)?.delete(managedStream)
            },
        }

        registerActiveStream(managedStream)
        return managedStream
    }

    async screenshot(
        deviceId: string,
        options: IosPhysicalScreenshotOptions = {}
    ): Promise<IosPhysicalScreenshotResult> {
        const { udid } = this.requireActiveClient(deviceId)
        const session = this.sessions.get(udid)

        if (options.preferMjpeg && session?.streamUrl && options.format !== 'png') {
            const data = await captureMjpegSnapshot(session.streamUrl, {
                timeoutMs: options.timeoutMs,
                quality: this.getQuality(udid).preset,
            })
            return {
                data,
                mimeType: 'image/jpeg',
                source: 'mjpeg',
            }
        }

        const data = await this.withWdaRecovery(deviceId, (client) =>
            client.screenshot(options.timeoutMs)
        )
        return {
            data,
            mimeType: 'image/png',
            source: 'wda',
        }
    }

    async touch(deviceId: string, point: IosTouchPoint): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) => client.touch(point))
    }

    async tap(deviceId: string, x: number, y: number): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) => client.tap(x, y))
    }

    async doubleTap(
        deviceId: string,
        x: number,
        y: number,
        options: IosDoubleTapOptions = {}
    ): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) =>
            client.doubleTap(x, y, options.intervalMs)
        )
    }

    async longPress(
        deviceId: string,
        x: number,
        y: number,
        options: IosLongPressOptions = {}
    ): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) =>
            client.longPress(x, y, options.durationMs)
        )
    }

    async swipe(deviceId: string, options: IosSwipeOptions): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) =>
            client.swipe(
                options.fromX,
                options.fromY,
                options.toX,
                options.toY,
                options.durationMs
            )
        )
    }

    async gesture(deviceId: string, points: readonly IosTouchPoint[]): Promise<void> {
        if (points.length === 0) {
            return
        }
        await this.withWdaRecovery(deviceId, (client) => client.gesture(points))
    }

    async typeText(
        deviceId: string,
        text: string,
        options: IosPhysicalTypeTextOptions = {}
    ): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) => client.typeText(text, options))
    }

    async pressKey(
        deviceId: string,
        key: string,
        options: IosKeyInputOptions = {}
    ): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) =>
            client.pressKey(key, options.modifiers)
        )
    }

    async button(deviceId: string, button: IosHardwareButton | string): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) => client.button(button))
    }

    async rotate(deviceId: string, orientation: IosOrientation | string): Promise<void> {
        await this.withWdaRecovery(deviceId, async (client, udid) => {
            await client.rotate(orientation)
            const refreshed = client.getCachedWindowSizePoints()
            const session = this.sessions.get(udid)
            if (session && refreshed) {
                this.sessions.set(udid, { ...session, screenSizePoints: refreshed })
            }
        })
    }

    async getAccessibilityTree(
        deviceId: string,
        options: { maxNodes?: number; maxDepth?: number; timeoutMs?: number } = {}
    ): Promise<NormalizedAxNode[]> {
        return this.withWdaRecovery(deviceId, (client) => client.getAccessibilityTree(options))
    }

    async openUrl(deviceId: string, url: string): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) => client.openUrl(url))
    }

    async setClipboard(deviceId: string, text: string): Promise<void> {
        await this.withWdaRecovery(deviceId, (client) => client.setClipboard(text))
    }

    async getClipboard(deviceId: string): Promise<string> {
        return this.withWdaRecovery(deviceId, (client) => client.getClipboard())
    }

    private async resolveDevicectlTarget(deviceId: string): Promise<string> {
        const session = this.getSession(deviceId)
        if (session) {
            return session.coreDeviceId ?? session.udid
        }
        const device = await this.resolveDevice(deviceId)
        return device.coreDeviceId ?? device.udid
    }

    async installApp(deviceId: string, appPath: string): Promise<void> {
        this.assertMacOsHost()
        const target = await this.resolveDevicectlTarget(deviceId)
        await installPhysicalApp(target, appPath, this.devicectlOptions)
    }

    async launchApp(
        deviceId: string,
        bundleId: string,
        options?: IosAppLaunchOptions
    ): Promise<IosAppLaunchResult> {
        this.assertMacOsHost()
        const target = await this.resolveDevicectlTarget(deviceId)
        try {
            return await launchPhysicalApp(target, bundleId, options, this.devicectlOptions)
        } catch (error) {
            const client = this.getWdaClient(deviceId)
            if (client) {
                await client.launchApp(bundleId, options)
                return { bundleId, rawOutput: '' }
            }
            throw error
        }
    }

    async terminateApp(deviceId: string, bundleId: string): Promise<void> {
        this.assertMacOsHost()
        const client = this.getWdaClient(deviceId)
        if (client) {
            await client.terminateApp(bundleId)
            return
        }
        const target = await this.resolveDevicectlTarget(deviceId)
        await terminatePhysicalApp(target, bundleId, this.devicectlOptions)
    }

    async uninstallApp(deviceId: string, bundleId: string): Promise<void> {
        this.assertMacOsHost()
        const target = await this.resolveDevicectlTarget(deviceId)
        await uninstallPhysicalApp(target, bundleId, this.devicectlOptions)
    }

    async listApps(deviceId: string): Promise<IosInstalledApp[]> {
        this.assertMacOsHost()
        const target = await this.resolveDevicectlTarget(deviceId)
        return listPhysicalApps(target, this.devicectlOptions)
    }

    async getLogs(deviceId: string, options?: IosLogOptions): Promise<string> {
        this.assertMacOsHost()
        const session = this.getSession(deviceId)
        const udid = session ? session.udid : await this.resolveDeviceId(deviceId)
        return getPhysicalDeviceLogs(udid, options, this.devicectlOptions)
    }

    async listCrashReports(
        deviceId: string,
        options?: IosListCrashReportsOptions
    ): Promise<IosCrashSummary[]> {
        this.assertMacOsHost()
        const target = await this.resolveDevicectlTarget(deviceId)
        return listPhysicalCrashReports(target, {
            ...this.devicectlOptions,
            ...options,
        })
    }

    async getCrashReport(
        deviceId: string,
        crashId: string,
        options?: IosGetCrashReportOptions
    ): Promise<IosCrashReport> {
        this.assertMacOsHost()
        const target = await this.resolveDevicectlTarget(deviceId)
        return getPhysicalCrashReport(target, crashId, {
            ...this.devicectlOptions,
            ...options,
        })
    }

    async dispose(): Promise<void> {
        this.clearCmioRecoveryTimers()

        for (const streams of this.activeStreams.values()) {
            for (const stream of streams) {
                stream.stop()
            }
        }
        this.activeStreams.clear()

        const clients = Array.from(this.wdaClients.values())
        this.wdaClients.clear()
        this.sessions.clear()
        this.sessionDevices.clear()
        this.inFlightRecoveries.clear()

        await Promise.all(clients.map((client) => client.deleteSession().catch(() => {})))
        await this.runtime.dispose()
    }
}
