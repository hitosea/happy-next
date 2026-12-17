/**
 * Canonical types and quality presets for the macOS iOS Simulator emulator backend.
 *
 * Designed to stay self-contained inside `packages/happy-cli/src/emulator/ios/`
 * while aligning with Happy's shared emulator wire contract.
 */

export type IosStreamQualityPreset = 'smooth' | 'standard' | 'hd' | 'hd60' | 'native'

export interface IosStreamQualityConfig {
    preset: IosStreamQualityPreset
    maxHeight: number
    fps: number
    bitRateBps: number
    jpegQuality: number
}

export const IOS_STREAM_QUALITY_PRESETS: Readonly<Record<IosStreamQualityPreset, IosStreamQualityConfig>> = {
    smooth: {
        preset: 'smooth',
        maxHeight: 720,
        fps: 24,
        bitRateBps: 800_000,
        jpegQuality: 55,
    },
    standard: {
        preset: 'standard',
        maxHeight: 1080,
        fps: 30,
        bitRateBps: 1_800_000,
        jpegQuality: 70,
    },
    hd: {
        preset: 'hd',
        maxHeight: 1280,
        fps: 30,
        bitRateBps: 3_000_000,
        jpegQuality: 82,
    },
    hd60: {
        preset: 'hd60',
        maxHeight: 1440,
        fps: 60,
        bitRateBps: 5_000_000,
        jpegQuality: 88,
    },
    native: {
        preset: 'native',
        maxHeight: 0,
        fps: 60,
        bitRateBps: 8_000_000,
        jpegQuality: 95,
    },
} as const

export const DEFAULT_IOS_STREAM_QUALITY: IosStreamQualityPreset = 'standard'

export function isIosStreamQualityPreset(value: unknown): value is IosStreamQualityPreset {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(IOS_STREAM_QUALITY_PRESETS, value)
}

export function getIosStreamQualityConfig(
    preset: IosStreamQualityPreset = DEFAULT_IOS_STREAM_QUALITY
): IosStreamQualityConfig {
    return IOS_STREAM_QUALITY_PRESETS[preset] ?? IOS_STREAM_QUALITY_PRESETS[DEFAULT_IOS_STREAM_QUALITY]
}

export type IosDeviceState = 'booted' | 'shutdown' | 'offline'

export interface IosDeviceResolution {
    width: number
    height: number
}

export interface IosSimulatorDevice {
    id: string
    platform: 'ios'
    kind: 'simulator'
    name: string
    osVersion: string
    state: IosDeviceState
    resolution?: IosDeviceResolution
    udid: string
    runtime?: string
    isAvailable?: boolean
    lastUsedAt?: string
    availabilityError?: string
    deviceTypeIdentifier?: string
}

export type IosFfmpegH264Encoder = 'h264_videotoolbox' | 'libx264'

export interface IosBackendAvailability {
    available: boolean
    reason?: string
    devices: IosSimulatorDevice[]
    simctlAvailable: boolean
    serveSimAvailable: boolean
    ffmpegAvailable?: boolean
    ffmpegPath?: string
    h264VideotoolboxAvailable?: boolean
    h264Encoder?: IosFfmpegH264Encoder | null
}

export interface IosEmulatorSessionInfo {
    deviceId: string
    udid: string
    streamUrl: string
    wsUrl: string
    axUrl?: string
    helperPid?: number
    streamCodec: 'mjpeg'
    quality: IosStreamQualityPreset
}

export type IosHardwareButton =
    | 'home'
    | 'recents'
    | 'app_switcher'
    | 'lock'
    | 'volume_up'
    | 'volume_down'
    | 'siri'
    | 'side_button'

export type IosOrientation =
    | 'portrait'
    | 'landscape_left'
    | 'landscape_right'
    | 'portrait_upside_down'

export interface IosTouchPoint {
    type: 'begin' | 'move' | 'end'
    x: number
    y: number
    edge?: number
    delayMs?: number
}

export interface IosDoubleTapOptions {
    intervalMs?: number
    wsUrl?: string | null
}

export interface IosLongPressOptions {
    durationMs?: number
    wsUrl?: string | null
}

export interface IosSwipeOptions {
    fromX: number
    fromY: number
    toX: number
    toY: number
    durationMs?: number
    steps?: number
    wsUrl?: string | null
}

export interface IosKeyModifiers {
    shift?: boolean
    alt?: boolean
    meta?: boolean
}

export interface IosKeyInputOptions {
    modifiers?: IosKeyModifiers
    wsUrl?: string | null
}

export interface IosTypeTextOptions {
    paste?: boolean
    wsUrl?: string | null
}

export interface IosScreenshotOptions {
    format?: 'png' | 'jpeg'
    preferServeSim?: boolean
    streamUrl?: string
    timeoutMs?: number
}

export interface IosScreenshotResult {
    data: Buffer
    mimeType: 'image/png' | 'image/jpeg'
    source: 'simctl' | 'serve-sim'
}

export interface IosInstalledApp {
    bundleId: string
    name: string
    version?: string
    applicationType?: string
    bundlePath?: string
    dataContainer?: string
}

export interface IosAppLaunchOptions {
    args?: string[]
    env?: Record<string, string>
    terminateRunning?: boolean
}

export interface IosAppLaunchResult {
    bundleId: string
    pid?: number
    rawOutput: string
}

export type IosPrivacyAction = 'grant' | 'revoke' | 'reset'

export type IosPrivacyService =
    | 'all'
    | 'calendar'
    | 'contacts-limited'
    | 'contacts'
    | 'location'
    | 'location-always'
    | 'photos-add'
    | 'photos'
    | 'media-library'
    | 'microphone'
    | 'motion'
    | 'reminders'
    | 'siri'
    | 'camera'
    | (string & {})

export interface IosLogOptions {
    last?: string
    predicate?: string
    style?: 'compact' | 'json' | 'ndjson' | 'syslog'
    level?: 'default' | 'info' | 'debug'
    limit?: number
    timeoutMs?: number
}

export interface IosCrashSummary {
    id: string
    processName: string
    timestamp?: string
    sizeBytes?: number
}

export interface IosCrashReport {
    id: string
    processName?: string
    timestamp?: string
    content: string
    truncated: boolean
}

export interface IosListCrashReportsOptions {
    limit?: number
    processName?: string
    timeoutMs?: number
}

export interface IosGetCrashReportOptions {
    maxBytes?: number
    timeoutMs?: number
}

export interface NormalizedAxFrame {
    x: number
    y: number
    width: number
    height: number
}

export interface NormalizedAxNode {
    role: string
    type: string
    label: string
    value: string
    enabled: boolean
    id?: string
    frame: NormalizedAxFrame
    children: NormalizedAxNode[]
    truncated?: true
}

export interface ProcessRunOptions {
    program: string
    args: string[]
    env?: NodeJS.ProcessEnv
    input?: string | Buffer
    timeoutMs?: number
    maxOutputBytes?: number
}

export interface ProcessRunResult {
    code: number | null
    signal: NodeJS.Signals | null
    stdout: string
    stderr: string
    timedOut: boolean
}

export type ProcessRunner = (options: ProcessRunOptions) => Promise<ProcessRunResult>

export interface IosBackendCapabilities {
    install: boolean
    launch: boolean
    terminate: boolean
    uninstall: boolean
    listApps: boolean
    permissions: boolean
    openUrl: boolean
    clipboard: boolean
    logs: boolean
    screenshot: boolean
    accessibilityTree: boolean
    streaming: boolean
}
