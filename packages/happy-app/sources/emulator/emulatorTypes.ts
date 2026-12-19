import {
    EMULATOR_QUALITY_ORDER,
    EMULATOR_QUALITY_SPECS as WIRE_EMULATOR_QUALITY_SPECS,
    type EmulatorAvailability,
    type EmulatorButton,
    type EmulatorDevice as WireEmulatorDevice,
    type EmulatorDeviceKind,
    type EmulatorDeviceState,
    type EmulatorOrientation,
    type EmulatorPlatform,
    type EmulatorQualityPreset,
    type EmulatorQualitySpec,
    type EmulatorScreenshotFormat,
    type EmulatorScreenshotMimeType,
    type EmulatorSessionSummary,
} from 'happy-wire';

export {
    EMULATOR_QUALITY_ORDER,
    type EmulatorAvailability,
    type EmulatorButton,
    type EmulatorOrientation,
    type EmulatorPlatform,
    type EmulatorQualityPreset,
    type EmulatorSessionSummary,
};

/**
 * Unified visual health tier shared by the header status dot and quality telemetry:
 * - 'excellent' (green):  connected & latency <= 100ms
 * - 'good'      (blue):   connected & 100ms < latency <= 500ms
 * - 'fair'      (yellow): connected & 500ms < latency <= 1000ms
 * - 'warn'      (orange): connected & latency > 1000ms, or transitional/degraded (switching quality, reconnecting, paused, polling)
 * - 'poor'      (red):    error / stopped / machine offline (never triggered by latency)
 */
export type EmulatorStreamHealth = 'excellent' | 'good' | 'fair' | 'warn' | 'poor';

export const EMULATOR_LATENCY_THRESHOLDS = {
    excellentMaxMs: 100,
    goodMaxMs: 500,
    fairMaxMs: 1000,
} as const;

const LATENCY_HYSTERESIS_MS = {
    excellent: 15,
    good: 30,
    fair: 50,
} as const;

export function classifyEmulatorStreamHealth(input: {
    hasError: boolean;
    isTransitional: boolean;
    latencyMs: number;
    hasLatencySample: boolean;
    previousHealth?: EmulatorStreamHealth;
}): EmulatorStreamHealth {
    if (input.hasError) {
        return 'poor';
    }
    if (input.isTransitional) {
        return 'warn';
    }
    if (!input.hasLatencySample) {
        return 'excellent';
    }

    const ms = Math.max(0, input.latencyMs);
    const prev = input.previousHealth;

    // Escalation uses exact thresholds (<=100 green, 100-500 blue, 500-1000 yellow, >1000 orange).
    if (ms > EMULATOR_LATENCY_THRESHOLDS.fairMaxMs) {
        return 'warn';
    }
    if (ms > EMULATOR_LATENCY_THRESHOLDS.goodMaxMs) {
        if (prev === 'warn' && ms > EMULATOR_LATENCY_THRESHOLDS.fairMaxMs - LATENCY_HYSTERESIS_MS.fair) {
            return 'warn';
        }
        return 'fair';
    }
    if (ms > EMULATOR_LATENCY_THRESHOLDS.excellentMaxMs) {
        if (prev === 'fair' && ms > EMULATOR_LATENCY_THRESHOLDS.goodMaxMs - LATENCY_HYSTERESIS_MS.good) {
            return 'fair';
        }
        return 'good';
    }
    if (prev === 'good' && ms > EMULATOR_LATENCY_THRESHOLDS.excellentMaxMs - LATENCY_HYSTERESIS_MS.excellent) {
        return 'good';
    }
    return 'excellent';
}

export function isMacLikeWebPlatform(): boolean {
    if (typeof navigator === 'undefined') {
        return false;
    }
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const platform = [nav.userAgentData?.platform, navigator.platform, navigator.userAgent]
        .filter(Boolean)
        .join(' ');
    return /Mac|iPhone|iPad/i.test(platform);
}

/**
 * Matches the emulator panel toggle shortcut per OS/runtime:
 * - macOS Tauri desktop: Cmd+Shift+M or Control+Shift+M
 * - macOS web browser:   Control+Shift+M (avoids Chrome's Cmd+Shift+M profile switcher)
 * - Windows / Linux:     Ctrl+Shift+M
 */
export function isEmulatorToggleShortcut(
    event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>,
    options?: { isMac?: boolean; isDesktop?: boolean },
): boolean {
    if (event.code !== 'KeyM' || !event.shiftKey || event.altKey) {
        return false;
    }
    const isMac = options?.isMac ?? isMacLikeWebPlatform();
    if (isMac) {
        if (event.ctrlKey && !event.metaKey) {
            return true;
        }
        if (options?.isDesktop && event.metaKey && !event.ctrlKey) {
            return true;
        }
        return false;
    }
    return event.ctrlKey && !event.metaKey;
}

export type EmulatorTransportMode = 'ws-webcodecs' | 'ws-mjpeg' | 'rpc-polling';

export const IOS_WDA_SETUP_COMMAND = 'happy emulator setup-wda';

export type IosPhysicalSetupHintKind = 'device-locked' | 'wda' | 'developer-mode' | 'wda-and-developer-mode';

export interface IosPhysicalSetupHint {
    kind: IosPhysicalSetupHintKind;
    command?: string;
}

const DEVICE_LOCKED_ERROR_PATTERN =
    /device is locked|Unlock\s+.+?\s+to Continue|com\.apple\.dt\.deviceprep\s+Code=-3|已锁屏/i;
const WDA_ERROR_PATTERN = /webdriver\s*agent|setup-wda|\bwda\b/i;
const DEVELOPER_MODE_ERROR_PATTERN =
    /developer\s*mode|开发者模式|開發者模式|trust\s+this\s+computer|信任此电脑|信任此電腦|信任电脑|信任電腦/i;

export function isIosPhysicalDevice(
    device: Pick<EmulatorDevice, 'platform' | 'kind'> | null | undefined,
): boolean {
    return device?.platform === 'ios' && device?.kind === 'physical';
}

export function canShutdownEmulatorDevice(
    device: Pick<EmulatorDevice, 'kind'> | null | undefined,
): boolean {
    return Boolean(device && device.kind !== 'physical');
}

export function formatEmulatorDeviceSubtitle(
    device: Pick<EmulatorDevice, 'name' | 'osVersion' | 'model'>,
    kindLabel: string,
): string {
    const parts: string[] = [];
    const trimmedModel = device.model?.trim();
    const normalizedName = device.name.trim().toLowerCase();
    if (
        trimmedModel &&
        trimmedModel.toLowerCase() !== normalizedName &&
        !normalizedName.includes(trimmedModel.toLowerCase())
    ) {
        parts.push(trimmedModel);
    }
    const trimmedOs = device.osVersion?.trim();
    if (trimmedOs) {
        parts.push(trimmedOs);
    }
    const trimmedKind = kindLabel.trim();
    if (trimmedKind) {
        parts.push(trimmedKind);
    }
    return parts.join(' · ');
}

export interface IosToolchainStatus {
    /** Overall iOS availability (true if simulator OR physical iOS toolchain/device is available). */
    available: boolean;
    /** Whether iOS Simulator tooling (`simctl`) is available. */
    simulatorAvailable: boolean;
    /** Whether physical iOS tooling (`devicectl`, `goIos`, `iproxy`, `wda`) or a physical iOS device is present. */
    physicalAvailable: boolean;
    /** Whether physical iOS tooling exists while daemon explicitly reports `wda === false`. */
    wdaMissing: boolean;
}

/**
 * Evaluates iOS availability across both Simulators and physical iOS devices while remaining
 * backward-compatible with older daemons that do not report `devicectl` / `iproxy` / `goIos` / `wda`.
 * A Mac with physical iOS devices/tools is never treated as iOS-unavailable solely because `simctl` is false.
 */
export function resolveIosToolchainStatus(
    availability: EmulatorAvailability | null | undefined,
    devices?: readonly Pick<EmulatorDevice, 'platform' | 'kind'>[],
): IosToolchainStatus {
    const ios = availability?.ios;
    const tools = ios?.tools;
    const hasDiscoveredIosDevice = Boolean(devices?.some((d) => d.platform === 'ios'));
    const hasDiscoveredPhysicalIos = Boolean(
        devices?.some((d) => d.platform === 'ios' && d.kind === 'physical'),
    );
    const hasDiscoveredSimulatorIos = Boolean(
        devices?.some((d) => d.platform === 'ios' && d.kind === 'simulator'),
    );

    const physicalToolsPresent = Boolean(
        tools?.devicectl === true ||
        tools?.goIos === true ||
        tools?.iproxy === true ||
        tools?.wda === true,
    );
    const physicalAvailable = hasDiscoveredPhysicalIos || physicalToolsPresent;

    const simulatorAvailable =
        hasDiscoveredSimulatorIos ||
        tools?.simctl === true ||
        (tools?.simctl === undefined && Boolean(ios?.available) && !physicalAvailable);

    const available = Boolean(ios?.available) || hasDiscoveredIosDevice || physicalAvailable;
    const wdaMissing = physicalAvailable && tools?.wda === false;

    return {
        available,
        simulatorAvailable,
        physicalAvailable,
        wdaMissing,
    };
}

/**
 * Detects actionable setup guidance when attaching or streaming a physical iOS device fails
 * due to WebDriverAgent signing/installation or iOS Developer Mode / computer trust requirements.
 */
export function resolveIosPhysicalSetupHint(
    device: Pick<EmulatorDevice, 'platform' | 'kind'> | null | undefined,
    errorMessage: string | null | undefined,
): IosPhysicalSetupHint | null {
    if (!isIosPhysicalDevice(device) || !errorMessage) {
        return null;
    }
    if (DEVICE_LOCKED_ERROR_PATTERN.test(errorMessage)) {
        return {
            kind: 'device-locked',
        };
    }
    const hasWda = WDA_ERROR_PATTERN.test(errorMessage);
    const hasDevMode = DEVELOPER_MODE_ERROR_PATTERN.test(errorMessage);
    if (!hasWda && !hasDevMode) {
        return null;
    }
    if (hasWda && hasDevMode) {
        return {
            kind: 'wda-and-developer-mode',
            command: IOS_WDA_SETUP_COMMAND,
        };
    }
    if (hasWda) {
        return {
            kind: 'wda',
            command: IOS_WDA_SETUP_COMMAND,
        };
    }
    return {
        kind: 'developer-mode',
    };
}

export type EmulatorAvailabilityReasonKey = 'android-no-sdk' | 'ios-requires-macos';

const ANDROID_NO_SDK_REASON_PATTERN = /android sdk.*adb.*not found|adb.*not found on host/i;
const IOS_REQUIRES_MACOS_REASON_PATTERN = /requires macos/i;

/**
 * Classifies known English daemon toolchain availability reasons into stable i18n keys
 * while returning `null` for unknown/custom messages so raw diagnostics remain visible.
 */
export function resolveEmulatorAvailabilityReasonKey(
    platform: EmulatorPlatform,
    reason: string | undefined,
): EmulatorAvailabilityReasonKey | null {
    if (!reason) {
        return null;
    }
    if (platform === 'android' && ANDROID_NO_SDK_REASON_PATTERN.test(reason)) {
        return 'android-no-sdk';
    }
    if (platform === 'ios' && IOS_REQUIRES_MACOS_REASON_PATTERN.test(reason)) {
        return 'ios-requires-macos';
    }
    return null;
}

/**
 * Returns true only when targeting an iOS device whose host daemon explicitly reports
 * `availability.ios.tools.ffmpeg === false`. Leaves `undefined` unlocked for backward
 * compatibility with older daemons that do not report the `ffmpeg` tool flag.
 */
export function isIosQualityLockedByMissingFfmpeg(
    platform: EmulatorPlatform | null | undefined,
    availability: EmulatorAvailability | null | undefined,
): boolean {
    return platform === 'ios' && availability?.ios?.tools?.ffmpeg === false;
}

/**
 * Computes the best initial transport mode before the first stream state/frame packet arrives.
 * Once packets arrive, `LiveEmulatorCanvas` updates transport from the actual packet codec.
 */
export function resolveInitialEmulatorTransport(
    platform: EmulatorPlatform,
    webCodecsSupported: boolean,
    iosFfmpegAvailable?: boolean,
): EmulatorTransportMode {
    if (platform === 'android') {
        return webCodecsSupported ? 'ws-webcodecs' : 'rpc-polling';
    }
    if (iosFfmpegAvailable === false) {
        return 'ws-mjpeg';
    }
    if (iosFfmpegAvailable === true) {
        return webCodecsSupported ? 'ws-webcodecs' : 'rpc-polling';
    }
    return webCodecsSupported ? 'ws-webcodecs' : 'ws-mjpeg';
}

/**
 * Returns whether the canvas should immediately enter JPEG RPC polling before receiving
 * H.264 packets (when WebCodecs is unavailable and the target stream is known to be H.264).
 */
export function shouldStartFallbackPolling(
    platform: EmulatorPlatform,
    webCodecsSupported: boolean,
    iosFfmpegAvailable?: boolean,
): boolean {
    if (webCodecsSupported) {
        return false;
    }
    return platform === 'android' || (platform === 'ios' && iosFfmpegAvailable === true);
}

export interface EmulatorQualityUiSpec {
    id: EmulatorQualityPreset;
    androidLabel: string;
    iosLabel: string;
    androidFps: number;
    iosFps: number;
}

function formatQualitySpecLabel(maxSize: number, maxFps: number): string {
    return maxSize > 0 ? `${maxSize}p · ${maxFps}fps` : `${maxFps}fps`;
}

export function buildQualityUiSpec(
    preset: EmulatorQualityPreset,
    wireSpec: EmulatorQualitySpec = WIRE_EMULATOR_QUALITY_SPECS[preset],
): EmulatorQualityUiSpec {
    return {
        id: preset,
        androidLabel: formatQualitySpecLabel(wireSpec.android.maxSize, wireSpec.android.maxFps),
        iosLabel: formatQualitySpecLabel(wireSpec.ios.maxSize, wireSpec.ios.maxFps),
        androidFps: wireSpec.android.maxFps,
        iosFps: wireSpec.ios.maxFps,
    };
}

export const EMULATOR_QUALITY_SPECS: Record<EmulatorQualityPreset, EmulatorQualityUiSpec> = {
    smooth: buildQualityUiSpec('smooth'),
    standard: buildQualityUiSpec('standard'),
    hd: buildQualityUiSpec('hd'),
    hd60: buildQualityUiSpec('hd60'),
    native: buildQualityUiSpec('native'),
};

export interface EmulatorDevice {
    id: string;
    machineId: string;
    platform: EmulatorPlatform;
    kind: EmulatorDeviceKind;
    name: string;
    osVersion: string;
    state: EmulatorDeviceState;
    resolution: { width: number; height: number };
    avdName?: string;
    model?: string;
}

export type EmulatorAttachedSessionStatus =
    | 'booting'
    | 'attaching'
    | 'switching-quality'
    | 'connected'
    | 'error';

export type EmulatorDeviceDisplayState = 'shutting-down' | 'connected' | 'connecting' | EmulatorDeviceState;

/**
 * Resolves the effective display state of an emulator device on the active machine:
 * - 'shutting-down': shutdown RPC is currently in flight (highest priority)
 * - 'connected':     attached session is 'connected' or 'switching-quality'
 * - 'connecting':    attached session is 'booting' or 'attaching'
 * - otherwise:       the device's own reported state ('booted' | 'offline' | 'shutdown')
 */
export function resolveEmulatorDeviceDisplayState(
    device: Pick<EmulatorDevice, 'state'>,
    sessionStatus?: EmulatorAttachedSessionStatus | null,
    isShuttingDown?: boolean,
): EmulatorDeviceDisplayState {
    if (isShuttingDown) {
        return 'shutting-down';
    }
    if (sessionStatus === 'connected' || sessionStatus === 'switching-quality') {
        return 'connected';
    }
    if (sessionStatus === 'booting' || sessionStatus === 'attaching') {
        return 'connecting';
    }
    return device.state;
}

function bootedDeviceSortRank(state: EmulatorDeviceDisplayState): number {
    if (state === 'connected') return 0;
    if (state === 'connecting') return 1;
    return 2;
}

/**
 * Stably sorts booted devices so connected devices appear first, followed by connecting devices,
 * while preserving the original relative order within each priority tier.
 */
export function sortBootedEmulatorDevices<T extends Pick<EmulatorDevice, 'id' | 'state'>>(
    devices: readonly T[],
    getDisplayState: (device: T) => EmulatorDeviceDisplayState,
): T[] {
    return [...devices].sort(
        (a, b) => bootedDeviceSortRank(getDisplayState(a)) - bootedDeviceSortRank(getDisplayState(b)),
    );
}

export interface PartitionedEmulatorDevices<T extends Pick<EmulatorDevice, 'id' | 'state'> = EmulatorDevice> {
    booted: T[];
    offline: T[];
    shutdown: T[];
}

/**
 * Partitions devices into the standard booted / offline / shutdown groups and floats connected
 * and connecting devices to the top of the booted group without disturbing relative order.
 */
export function partitionEmulatorDevicesByState<T extends Pick<EmulatorDevice, 'id' | 'state'>>(
    devices: readonly T[],
    getSessionStatus: (device: T) => EmulatorAttachedSessionStatus | null | undefined,
    isShuttingDown?: (device: T) => boolean,
): PartitionedEmulatorDevices<T> {
    const booted: T[] = [];
    const offline: T[] = [];
    const shutdown: T[] = [];
    for (const dev of devices) {
        if (dev.state === 'booted') {
            booted.push(dev);
        } else if (dev.state === 'offline') {
            offline.push(dev);
        } else {
            shutdown.push(dev);
        }
    }
    return {
        booted: sortBootedEmulatorDevices(booted, (dev) =>
            resolveEmulatorDeviceDisplayState(dev, getSessionStatus(dev), isShuttingDown?.(dev)),
        ),
        offline,
        shutdown,
    };
}

export function mapWireEmulatorDevice(machineId: string, device: WireEmulatorDevice): EmulatorDevice {
    const defaultResolution = device.platform === 'ios'
        ? { width: 1179, height: 2556 }
        : { width: 1080, height: 2400 };

    const fallbackOs = device.apiLevel
        ? `Android API ${device.apiLevel}`
        : device.platform === 'ios'
            ? 'iOS'
            : 'Android';

    const rawOsVersion = device.osVersion?.trim();
    const normalizedOsVersion = rawOsVersion
        ? (device.platform === 'ios' && /^\d/.test(rawOsVersion) ? `iOS ${rawOsVersion}` : rawOsVersion)
        : fallbackOs;

    return {
        id: device.id,
        machineId,
        platform: device.platform,
        kind: device.kind,
        name: device.name,
        osVersion: normalizedOsVersion,
        state: device.state,
        resolution: {
            width: device.screenWidth ?? defaultResolution.width,
            height: device.screenHeight ?? defaultResolution.height,
        },
        avdName: device.avdName,
        model: device.model,
    };
}

export interface EmulatorStreamStats {
    fps: number;
    targetFps: number;
    kbps: number;
    latencyMs: number;
    health: EmulatorStreamHealth;
    transport: EmulatorTransportMode;
    frameWidth?: number;
    frameHeight?: number;
}

export type EmulatorActionActor = 'user' | 'agent';

export interface EmulatorActionLog {
    id: string;
    timestamp: number;
    actor: EmulatorActionActor;
    summary: string;
    detail?: string;
}

export const DESKTOP_DEVICE_ID = '__desktop__' as const;

export function isDesktopDeviceId(deviceId: string | null | undefined): boolean {
    return deviceId === DESKTOP_DEVICE_ID;
}

export interface EmulatorScreenshotPreview {
    id: string;
    deviceId: string;
    deviceName: string;
    platform: EmulatorPlatform;
    format: EmulatorScreenshotFormat;
    mimeType: EmulatorScreenshotMimeType;
    width: number;
    height: number;
    resolution: string;
    dataUrl: string | null;
    savedPath?: string;
    capturedAt: number;
    copied?: boolean;
}
