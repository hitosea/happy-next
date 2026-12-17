/**
 * Canonical types and WDA quality presets for the macOS iOS Physical Device driver
 * (`xcrun devicectl` + `iproxy`/`go-ios` port forwarding + WebDriverAgent REST).
 *
 * Self-contained under `packages/happy-cli/src/emulator/ios/physical/` with zero
 * Electron or native addon dependencies.
 */

import type {
    IosDeviceResolution,
    IosDeviceState,
    IosFfmpegH264Encoder,
    IosStreamQualityPreset,
    IosTypeTextOptions,
} from '../types'

export type IosPhysicalWdaSource =
    | 'env_xctestrun'
    | 'cached_xctestrun'
    | 'env_project'
    | 'cached_project'
    | 'env_bundle_id'
    | 'running'
    | 'none'

export interface IosPhysicalScreenSize {
    width: number
    height: number
}

export interface IosPhysicalDevice {
    id: string
    udid: string
    coreDeviceId?: string
    platform: 'ios'
    kind: 'physical'
    name: string
    osVersion: string
    state: IosDeviceState
    model?: string
    productType?: string
    transportType?: string
    pairingState?: string
    developerModeEnabled?: boolean
    resolution?: IosDeviceResolution
    scaleFactor?: number
}

export interface IosPhysicalSessionInfo {
    deviceId: string
    udid: string
    coreDeviceId?: string
    deviceName?: string
    wdaBaseUrl: string
    streamUrl: string
    localWdaPort: number
    localMjpegPort: number
    wdaSessionId?: string
    streamCodec: 'mjpeg'
    quality: IosStreamQualityPreset
    screenSizePoints?: IosPhysicalScreenSize
    scaleFactor?: number
}

export interface IosPhysicalToolProbe {
    devicectlAvailable: boolean
    iproxyAvailable: boolean
    iproxyPath?: string
    goIosAvailable: boolean
    goIosPath?: string
    xcodebuildAvailable: boolean
    wdaConfigured: boolean
    wdaPath?: string
    wdaSource?: IosPhysicalWdaSource
    wdaBundleId?: string
}

export interface IosPhysicalAvailability {
    available: boolean
    reason?: string
    devices: IosPhysicalDevice[]
    devicectlAvailable: boolean
    iproxyAvailable: boolean
    iproxyPath?: string
    goIosAvailable: boolean
    goIosPath?: string
    xcodebuildAvailable: boolean
    wdaConfigured: boolean
    wdaPath?: string
    wdaSource?: IosPhysicalWdaSource
    ffmpegAvailable?: boolean
    ffmpegPath?: string
    h264VideotoolboxAvailable?: boolean
    h264Encoder?: IosFfmpegH264Encoder | null
    cmioCaptureAvailable?: boolean
}

export interface WdaQualitySettings {
    mjpegServerFramerate: number
    mjpegScalingFactor: number
    mjpegServerScreenshotQuality: number
    waitForIdleTimeout: number
    shouldWaitForQuiescence: boolean
    animationCoolOffTimeout: number
    /**
     * Avoids WDA's `auto` active-application accessibility scan on every touch/action
     * (which can stall 10+ seconds on iPadOS/iOS). SpringBoard stays running in the
     * foreground and dispatches coordinate-based touch synthesis directly to whatever
     * app is on screen.
     */
    defaultActiveApplication: string
}

export const WDA_QUALITY_PRESETS: Readonly<Record<IosStreamQualityPreset, WdaQualitySettings>> = {
    smooth: {
        mjpegServerFramerate: 30,
        mjpegScalingFactor: 30,
        mjpegServerScreenshotQuality: 30,
        waitForIdleTimeout: 0,
        shouldWaitForQuiescence: false,
        animationCoolOffTimeout: 0,
        defaultActiveApplication: 'com.apple.springboard',
    },
    standard: {
        mjpegServerFramerate: 30,
        mjpegScalingFactor: 45,
        mjpegServerScreenshotQuality: 45,
        waitForIdleTimeout: 0,
        shouldWaitForQuiescence: false,
        animationCoolOffTimeout: 0,
        defaultActiveApplication: 'com.apple.springboard',
    },
    hd: {
        mjpegServerFramerate: 30,
        mjpegScalingFactor: 65,
        mjpegServerScreenshotQuality: 65,
        waitForIdleTimeout: 0,
        shouldWaitForQuiescence: false,
        animationCoolOffTimeout: 0,
        defaultActiveApplication: 'com.apple.springboard',
    },
    hd60: {
        mjpegServerFramerate: 60,
        mjpegScalingFactor: 45,
        mjpegServerScreenshotQuality: 50,
        waitForIdleTimeout: 0,
        shouldWaitForQuiescence: false,
        animationCoolOffTimeout: 0,
        defaultActiveApplication: 'com.apple.springboard',
    },
    native: {
        mjpegServerFramerate: 60,
        mjpegScalingFactor: 100,
        mjpegServerScreenshotQuality: 90,
        waitForIdleTimeout: 0,
        shouldWaitForQuiescence: false,
        animationCoolOffTimeout: 0,
        defaultActiveApplication: 'com.apple.springboard',
    },
} as const

export function getWdaQualitySettings(preset: IosStreamQualityPreset): WdaQualitySettings {
    return WDA_QUALITY_PRESETS[preset] ?? WDA_QUALITY_PRESETS.standard
}

export interface IosPhysicalTypeTextOptions extends IosTypeTextOptions {
    submit?: boolean
}

export interface IosPhysicalScreenshotOptions {
    format?: 'png' | 'jpeg'
    preferMjpeg?: boolean
    timeoutMs?: number
}

export interface IosPhysicalScreenshotResult {
    data: Buffer
    mimeType: 'image/png' | 'image/jpeg'
    source: 'wda' | 'mjpeg'
}
