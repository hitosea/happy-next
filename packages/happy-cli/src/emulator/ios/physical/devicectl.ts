/**
 * `xcrun devicectl` wrapper for macOS physical iOS device (iPhone / iPad) discovery,
 * app lifecycle management, and device log capture.
 *
 * Dual-path compatible with Xcode 27.2 JSON v5 (`properties.*`) as well as
 * legacy Xcode 15/16 top-level `hardwareProperties` / `deviceProperties` /
 * `connectionProperties`.
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { platform as osPlatform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { IOS_EMULATOR_MESSAGES, IosEmulatorError } from '../errors'
import { defaultProcessRunner, utf8LocaleEnv } from '../process-runner'
import type {
    IosAppLaunchOptions,
    IosAppLaunchResult,
    IosCrashReport,
    IosCrashSummary,
    IosDeviceResolution,
    IosDeviceState,
    IosGetCrashReportOptions,
    IosInstalledApp,
    IosListCrashReportsOptions,
    IosLogOptions,
    ProcessRunResult,
    ProcessRunner,
} from '../types'
import type { IosPhysicalDevice } from './types'

const DEFAULT_DEVICECTL_TIMEOUT_MS = 30_000
const DEFAULT_INSTALL_TIMEOUT_MS = 180_000
const DEFAULT_LOG_CAPTURE_TIMEOUT_MS = 3_000
const DEFAULT_LOG_LINE_LIMIT = 500
const DEFAULT_CRASH_LIST_LIMIT = 20
const DEFAULT_CRASH_MAX_BYTES = 128 * 1024
const CRASH_REPORT_EXT_RE = /\.(?:ips|crash)$/i

const EXCLUDED_PLATFORMS = new Set([
    'watchos',
    'tvos',
    'visionos',
    'xros',
    'macos',
    'bridgeos',
    'audioos',
])

const EXCLUDED_DEVICE_TYPES = new Set([
    'applewatch',
    'appletv',
    'realitydevice',
    'mac',
    'homepod',
])

const INCLUDED_IOS_DEVICE_TYPES = new Set(['iphone', 'ipad', 'ipod', 'ipodtouch'])

export interface DevicectlContextOptions {
    platform?: NodeJS.Platform
    runner?: ProcessRunner
    env?: NodeJS.ProcessEnv
    tempDir?: string
    existsSync?: (path: string) => boolean
}

export interface ListPhysicalDevicesOptions extends DevicectlContextOptions {
    timeoutMs?: number
}

export interface ListPhysicalCrashReportsOptions
    extends DevicectlContextOptions,
        IosListCrashReportsOptions {}

export interface GetPhysicalCrashReportOptions
    extends DevicectlContextOptions,
        IosGetCrashReportOptions {}

function isDarwin(currentPlatform: NodeJS.Platform = osPlatform()): boolean {
    return currentPlatform === 'darwin'
}

function assertDarwin(currentPlatform: NodeJS.Platform = osPlatform()): void {
    if (!isDarwin(currentPlatform)) {
        throw new IosEmulatorError(
            'emulator_not_macos',
            'iOS physical device support requires macOS with Xcode Command Line Tools.'
        )
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>
    }
    return undefined
}

function asNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined
    }
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function extractDeveloperModeEnabled(
    stateProps: Record<string, unknown> | undefined,
    deviceProps: Record<string, unknown> | undefined
): boolean | undefined {
    const modern = stateProps?.developerModeStatus
    if (typeof modern === 'boolean') {
        return modern
    }
    const modernObj = asRecord(modern)
    if (modernObj && typeof modernObj.enabled === 'boolean') {
        return modernObj.enabled
    }
    const modernStr = asNonEmptyString(modern)
    if (modernStr) {
        const lower = modernStr.toLowerCase()
        if (lower === 'enabled') {
            return true
        }
        if (lower === 'disabled') {
            return false
        }
    }

    const legacy = deviceProps?.developerModeStatus
    if (typeof legacy === 'boolean') {
        return legacy
    }
    const legacyObj = asRecord(legacy)
    if (legacyObj && typeof legacyObj.enabled === 'boolean') {
        return legacyObj.enabled
    }
    const legacyStr = asNonEmptyString(legacy)
    if (legacyStr) {
        const lower = legacyStr.toLowerCase()
        if (lower === 'enabled') {
            return true
        }
        if (lower === 'disabled') {
            return false
        }
    }

    return undefined
}

function extractScreenMetrics(
    hardware: Record<string, unknown> | undefined,
    legacyHardware: Record<string, unknown> | undefined
): { resolution?: IosDeviceResolution; scaleFactor?: number } {
    const dims = asRecord(hardware?.screenDimensions) ?? asRecord(legacyHardware?.screenDimensions)
    const width =
        asPositiveNumber(dims?.width) ??
        asPositiveNumber(dims?.pixelWidth) ??
        asPositiveNumber(hardware?.screenWidth)
    const height =
        asPositiveNumber(dims?.height) ??
        asPositiveNumber(dims?.pixelHeight) ??
        asPositiveNumber(hardware?.screenHeight)
    const scaleFactor =
        asPositiveNumber(dims?.scaleFactor) ??
        asPositiveNumber(dims?.scale) ??
        asPositiveNumber(hardware?.screenScale) ??
        asPositiveNumber(legacyHardware?.screenScale)

    return {
        ...(width && height ? { resolution: { width, height } } : {}),
        ...(scaleFactor ? { scaleFactor } : {}),
    }
}

/**
 * Maps `devicectl` connection / tunnel / pairing / transport fields to canonical
 * Happy device state (`booted` | `offline`).
 *
 * Verified against real Xcode 27.2 output: a USB-wired paired iPad without an active
 * RSD tunnel reports `disconnected` + `paired` + `wired` and is immediately usable.
 */
export function mapDevicectlDeviceState(params: {
    connState?: string
    tunnelState?: string
    pairingState?: string
    transportType?: string
}): IosDeviceState {
    const connState = params.connState?.trim().toLowerCase()
    const tunnelState = params.tunnelState?.trim().toLowerCase()
    const pairingState = params.pairingState?.trim().toLowerCase()
    const transportType = params.transportType?.trim().toLowerCase()

    if (connState === 'connected' || tunnelState === 'connected') {
        return 'booted'
    }

    if (
        (connState === 'disconnected' || tunnelState === 'disconnected') &&
        pairingState === 'paired' &&
        (transportType === 'wired' || transportType === 'localnetwork')
    ) {
        return 'booted'
    }

    return 'offline'
}

/**
 * Parses `xcrun devicectl list devices --json-output` output (v3/v4/v5) into
 * physical iOS devices only (`iPhone`, `iPad`, `iPod`), filtering out `watchOS`,
 * `tvOS`, `visionOS`, and `simulated` entries.
 */
export function parseDevicectlDevicesJson(jsonText: string): IosPhysicalDevice[] {
    let parsed: unknown
    try {
        parsed = JSON.parse(jsonText)
    } catch (error) {
        throw new IosEmulatorError(
            'emulator_error',
            'Failed to parse `xcrun devicectl list devices` JSON output.',
            { cause: error }
        )
    }

    const root = asRecord(parsed)
    const result = asRecord(root?.result)
    const rawDevices = Array.isArray(result?.devices)
        ? result.devices
        : Array.isArray(root?.devices)
          ? root.devices
          : []

    const devices: IosPhysicalDevice[] = []

    for (const item of rawDevices) {
        const entry = asRecord(item)
        if (!entry) {
            continue
        }

        const props = asRecord(entry.properties)
        const hardware = asRecord(props?.hardware)
        const legacyHardware = asRecord(entry.hardwareProperties)
        const connection = asRecord(props?.connection)
        const legacyConnection = asRecord(entry.connectionProperties)
        const software = asRecord(props?.software)
        const stateProps = asRecord(props?.state)
        const deviceInfo = asRecord(props?.device)
        const legacyDevice = asRecord(entry.deviceProperties)

        const reality = (
            asNonEmptyString(hardware?.reality) ??
            asNonEmptyString(legacyHardware?.reality) ??
            asNonEmptyString(props?.reality) ??
            asNonEmptyString(entry.reality)
        )?.toLowerCase()

        if (reality !== 'physical') {
            continue
        }

        const platform =
            asNonEmptyString(software?.platform) ??
            asNonEmptyString(hardware?.platform) ??
            asNonEmptyString(legacyHardware?.platform) ??
            asNonEmptyString(legacyDevice?.platform)
        const deviceType =
            asNonEmptyString(hardware?.deviceType) ??
            asNonEmptyString(legacyHardware?.deviceType)

        const platformLower = platform?.toLowerCase() ?? ''
        const deviceTypeLower = deviceType?.toLowerCase() ?? ''

        if (
            (platformLower && EXCLUDED_PLATFORMS.has(platformLower)) ||
            (deviceTypeLower && EXCLUDED_DEVICE_TYPES.has(deviceTypeLower))
        ) {
            continue
        }

        const isIos =
            platformLower === 'ios' ||
            platformLower === 'ipados' ||
            INCLUDED_IOS_DEVICE_TYPES.has(deviceTypeLower)

        if (!isIos) {
            continue
        }

        const udid =
            asNonEmptyString(hardware?.udid) ?? asNonEmptyString(legacyHardware?.udid)
        if (!udid) {
            continue
        }

        const coreDeviceId = asNonEmptyString(entry.identifier)
        const model =
            asNonEmptyString(hardware?.marketingName) ??
            asNonEmptyString(legacyHardware?.marketingName)
        const productType =
            asNonEmptyString(hardware?.productType) ??
            asNonEmptyString(legacyHardware?.productType)
        const osVersion =
            asNonEmptyString(software?.osVersionNumber) ??
            asNonEmptyString(legacyDevice?.osVersionNumber) ??
            asNonEmptyString(software?.osBuildUpdate) ??
            'unknown'
        const name =
            asNonEmptyString(deviceInfo?.name) ??
            asNonEmptyString(software?.name) ??
            asNonEmptyString(legacyDevice?.name) ??
            asNonEmptyString(props?.name) ??
            asNonEmptyString(entry.name) ??
            model ??
            udid

        const connState =
            asNonEmptyString(connection?.state) ??
            asNonEmptyString(connection?.connectionState) ??
            asNonEmptyString(legacyConnection?.state)
        const tunnelState =
            asNonEmptyString(connection?.tunnelState) ??
            asNonEmptyString(legacyConnection?.tunnelState)
        const pairingState =
            asNonEmptyString(connection?.pairingState) ??
            asNonEmptyString(legacyConnection?.pairingState)
        const transportType =
            asNonEmptyString(connection?.transportType) ??
            asNonEmptyString(legacyConnection?.transportType)

        const state = mapDevicectlDeviceState({
            connState,
            tunnelState,
            pairingState,
            transportType,
        })

        const developerModeEnabled = extractDeveloperModeEnabled(stateProps, legacyDevice)
        const screen = extractScreenMetrics(hardware, legacyHardware)

        devices.push({
            id: udid,
            udid,
            ...(coreDeviceId ? { coreDeviceId } : {}),
            platform: 'ios',
            kind: 'physical',
            name,
            osVersion,
            state,
            ...(model ? { model } : {}),
            ...(productType ? { productType } : {}),
            ...(transportType ? { transportType } : {}),
            ...(pairingState ? { pairingState } : {}),
            ...(developerModeEnabled !== undefined ? { developerModeEnabled } : {}),
            ...screen,
        })
    }

    return devices
}

function mapDevicectlError(result: ProcessRunResult, action: string): IosEmulatorError {
    const detail = (result.stderr || result.stdout).trim()
    if (result.timedOut) {
        return new IosEmulatorError(
            'emulator_error',
            `xcrun devicectl ${action} timed out.`
        )
    }
    if (/unable to find utility "devicectl"|xcode-select|no developer tools/i.test(detail)) {
        return new IosEmulatorError(
            'emulator_helper_failed',
            'Xcode CoreDevice CLI (`xcrun devicectl`) is unavailable. Install Xcode 15+ and run `sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer`.'
        )
    }
    if (/developer mode/i.test(detail)) {
        return new IosEmulatorError(
            'emulator_helper_failed',
            `Developer Mode is disabled on this iOS device. Enable Settings > Privacy & Security > Developer Mode and restart the device. (${detail})`
        )
    }
    if (/device.*not found|unable to locate device|invalid device/i.test(detail)) {
        return new IosEmulatorError(
            'emulator_device_not_found',
            detail || `Physical iOS device not found during ${action}.`
        )
    }
    return new IosEmulatorError(
        'emulator_error',
        detail || `xcrun devicectl ${action} exited with code ${result.code ?? 'unknown'}.`
    )
}

async function runDevicectl(
    args: string[],
    options: DevicectlContextOptions & { timeoutMs?: number } = {}
): Promise<ProcessRunResult> {
    assertDarwin(options.platform)
    const runner = options.runner ?? defaultProcessRunner
    try {
        return await runner({
            program: 'xcrun',
            args: ['devicectl', ...args],
            env: utf8LocaleEnv(options.env ?? process.env),
            timeoutMs: options.timeoutMs ?? DEFAULT_DEVICECTL_TIMEOUT_MS,
        })
    } catch (error) {
        const err = error as NodeJS.ErrnoException
        if (err?.code === 'ENOENT') {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                IOS_EMULATOR_MESSAGES.simctlUnavailable,
                { cause: error }
            )
        }
        throw new IosEmulatorError(
            'emulator_error',
            `Failed to execute xcrun devicectl: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        )
    }
}

async function runDevicectlJson(
    args: string[],
    action: string,
    options: DevicectlContextOptions & { timeoutMs?: number } = {}
): Promise<string> {
    const dir = options.tempDir ?? tmpdir()
    const tmpPath = join(dir, `happy-devicectl-${action.replace(/[^a-z0-9]+/gi, '-')}-${randomUUID()}.json`)
    try {
        const result = await runDevicectl([...args, '--json-output', tmpPath], options)
        if (result.code !== 0 || result.timedOut) {
            throw mapDevicectlError(result, action)
        }
        try {
            return await readFile(tmpPath, 'utf8')
        } catch (readError) {
            const err = readError as NodeJS.ErrnoException
            // Fallback for test mocks or environments where JSON was printed to stdout.
            if (err?.code === 'ENOENT' && result.stdout.trim().startsWith('{')) {
                return result.stdout
            }
            throw new IosEmulatorError(
                'emulator_error',
                `Failed to read devicectl JSON output for ${action}: ${readError instanceof Error ? readError.message : String(readError)}`,
                { cause: readError }
            )
        }
    } finally {
        await rm(tmpPath, { force: true }).catch(() => {})
    }
}

/**
 * Checks whether `xcrun devicectl` is available on the current macOS host.
 * Always returns `false` on non-macOS hosts without spawning any process.
 */
export async function isDevicectlAvailable(
    options: DevicectlContextOptions = {}
): Promise<boolean> {
    if (!isDarwin(options.platform)) {
        return false
    }
    const runner = options.runner ?? defaultProcessRunner
    try {
        const result = await runner({
            program: 'xcrun',
            args: ['devicectl', '--version'],
            env: utf8LocaleEnv(options.env ?? process.env),
            timeoutMs: 10_000,
        })
        return result.code === 0 && !result.timedOut
    } catch {
        return false
    }
}

/**
 * Lists physical iOS devices (`iPhone` / `iPad` / `iPod`) known to `xcrun devicectl`.
 * Uses a temporary `--json-output` file and always removes it in `finally`.
 */
export async function listPhysicalIosDevices(
    options: ListPhysicalDevicesOptions = {}
): Promise<IosPhysicalDevice[]> {
    const rawJson = await runDevicectlJson(['list', 'devices'], 'list devices', options)
    return parseDevicectlDevicesJson(rawJson)
}

/**
 * Resolves a physical iOS device by hardware UDID, CoreDevice UUID, or display name.
 */
export async function resolvePhysicalDevice(
    deviceIdOrName: string,
    options: DevicectlContextOptions = {}
): Promise<IosPhysicalDevice> {
    const trimmed = deviceIdOrName.trim()
    if (!trimmed) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'Physical iOS device identifier or name must not be empty.'
        )
    }

    const devices = await listPhysicalIosDevices(options)
    const needle = trimmed.toLowerCase()

    const byUdid = devices.find(
        (d) => d.udid.toLowerCase() === needle || d.id.toLowerCase() === needle
    )
    if (byUdid) {
        return byUdid
    }

    const byCoreDeviceId = devices.find((d) => d.coreDeviceId?.toLowerCase() === needle)
    if (byCoreDeviceId) {
        return byCoreDeviceId
    }

    const byName = devices.find((d) => d.name.toLowerCase() === needle)
    if (byName) {
        return byName
    }

    throw new IosEmulatorError(
        'emulator_device_not_found',
        `Physical iOS device "${deviceIdOrName}" not found.`
    )
}

/**
 * Installs an `.ipa` or `.app` bundle onto a physical iOS device via `devicectl`.
 */
export async function installPhysicalApp(
    targetId: string,
    appPath: string,
    options: DevicectlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    if (!targetId.trim() || !appPath.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'targetId and appPath are required to install an iOS app.'
        )
    }
    const result = await runDevicectl(
        ['device', 'install', 'app', '--device', targetId, appPath],
        {
            ...options,
            timeoutMs: options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
        }
    )
    if (result.code !== 0 || result.timedOut) {
        throw mapDevicectlError(result, 'device install app')
    }
}

/**
 * Launches an installed app on a physical iOS device via `devicectl`.
 */
export async function launchPhysicalApp(
    targetId: string,
    bundleId: string,
    launchOptions: IosAppLaunchOptions = {},
    options: DevicectlContextOptions & { timeoutMs?: number } = {}
): Promise<IosAppLaunchResult> {
    if (!targetId.trim() || !bundleId.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'targetId and bundleId are required to launch an iOS app.'
        )
    }

    const args = ['device', 'process', 'launch', '--device', targetId]
    if (launchOptions.terminateRunning) {
        args.push('--terminate-existing')
    }
    if (launchOptions.env && Object.keys(launchOptions.env).length > 0) {
        args.push('--environment-variables', JSON.stringify(launchOptions.env))
    }
    args.push(bundleId)
    if (launchOptions.args && launchOptions.args.length > 0) {
        args.push('--', ...launchOptions.args)
    }

    const result = await runDevicectl(args, options)
    if (result.code !== 0 || result.timedOut) {
        throw mapDevicectlError(result, 'device process launch')
    }

    const combined = `${result.stdout}\n${result.stderr}`.trim()
    const pidMatch =
        /\bwith PID\s+(\d+)\b/i.exec(combined) ??
        /\bprocessIdentifier["']?\s*[:=]\s*(\d+)\b/i.exec(combined) ??
        /\bpid\s*[:=]\s*(\d+)\b/i.exec(combined)
    const pid = pidMatch ? Number.parseInt(pidMatch[1], 10) : undefined

    return {
        bundleId,
        ...(pid !== undefined && Number.isFinite(pid) ? { pid } : {}),
        rawOutput: result.stdout.trim(),
    }
}

export function parseDevicectlAppsJson(jsonText: string): IosInstalledApp[] {
    let parsed: unknown
    try {
        parsed = JSON.parse(jsonText)
    } catch (error) {
        throw new IosEmulatorError(
            'emulator_error',
            'Failed to parse `xcrun devicectl device info apps` JSON output.',
            { cause: error }
        )
    }

    const root = asRecord(parsed)
    const result = asRecord(root?.result)
    const rawApps = Array.isArray(result?.apps)
        ? result.apps
        : Array.isArray(root?.apps)
          ? root.apps
          : []

    const apps: IosInstalledApp[] = []
    for (const item of rawApps) {
        const entry = asRecord(item)
        if (!entry) {
            continue
        }
        const bundleId = asNonEmptyString(entry.bundleIdentifier)
        if (!bundleId) {
            continue
        }
        const name = asNonEmptyString(entry.name) ?? bundleId
        const version =
            asNonEmptyString(entry.version) ?? asNonEmptyString(entry.bundleVersion)
        const bundlePath =
            asNonEmptyString(entry.url) ?? asNonEmptyString(entry.bundlePath)
        const applicationType =
            entry.internal === true
                ? 'System'
                : entry.appClip === true
                  ? 'AppClip'
                  : 'User'

        apps.push({
            bundleId,
            name,
            ...(version ? { version } : {}),
            applicationType,
            ...(bundlePath ? { bundlePath } : {}),
        })
    }

    return apps
}

/**
 * Lists installed apps on a physical iOS device via `devicectl device info apps`.
 */
export async function listPhysicalApps(
    targetId: string,
    options: DevicectlContextOptions & { timeoutMs?: number } = {}
): Promise<IosInstalledApp[]> {
    if (!targetId.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'targetId is required to list installed iOS apps.'
        )
    }
    const rawJson = await runDevicectlJson(
        ['device', 'info', 'apps', '--device', targetId],
        'device info apps',
        options
    )
    return parseDevicectlAppsJson(rawJson)
}

function findProcessPidForBundle(
    processesJson: string,
    bundleId: string,
    bundlePathHint?: string
): number | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(processesJson)
    } catch {
        return null
    }
    const root = asRecord(parsed)
    const result = asRecord(root?.result)
    const rawProcesses = Array.isArray(result?.runningProcesses)
        ? result.runningProcesses
        : Array.isArray(result?.processes)
          ? result.processes
          : []

    const bundleLower = bundleId.toLowerCase()
    const pathHintLower = bundlePathHint?.replace(/^file:\/\//i, '').toLowerCase()

    for (const item of rawProcesses) {
        const proc = asRecord(item)
        if (!proc) {
            continue
        }
        const pid = asPositiveNumber(proc.processIdentifier) ?? asPositiveNumber(proc.pid)
        if (!pid) {
            continue
        }
        const procBundleId = asNonEmptyString(proc.bundleIdentifier)?.toLowerCase()
        if (procBundleId && procBundleId === bundleLower) {
            return pid
        }
        const executable = asNonEmptyString(proc.executable)?.replace(/^file:\/\//i, '').toLowerCase()
        if (executable && pathHintLower && executable.startsWith(pathHintLower)) {
            return pid
        }
        if (executable && executable.includes(bundleLower)) {
            return pid
        }
    }

    return null
}

/**
 * Terminates a running app on a physical iOS device by locating its PID via
 * `devicectl device info processes` and invoking `devicectl device process terminate`.
 */
export async function terminatePhysicalApp(
    targetId: string,
    bundleId: string,
    options: DevicectlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    if (!targetId.trim() || !bundleId.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'targetId and bundleId are required to terminate an iOS app.'
        )
    }

    let bundlePathHint: string | undefined
    try {
        const apps = await listPhysicalApps(targetId, options)
        const matched = apps.find(
            (app) => app.bundleId.toLowerCase() === bundleId.trim().toLowerCase()
        )
        bundlePathHint = matched?.bundlePath
    } catch {
        // Best-effort hint lookup; process list may still contain bundleIdentifier.
    }

    const processesJson = await runDevicectlJson(
        ['device', 'info', 'processes', '--device', targetId],
        'device info processes',
        options
    )
    const pid = findProcessPidForBundle(processesJson, bundleId.trim(), bundlePathHint)
    if (pid === null) {
        return
    }

    const result = await runDevicectl(
        ['device', 'process', 'terminate', '--device', targetId, '--pid', String(pid)],
        options
    )
    if (result.code !== 0 || result.timedOut) {
        throw mapDevicectlError(result, 'device process terminate')
    }
}

/**
 * Uninstalls an app from a physical iOS device via `devicectl`.
 */
export async function uninstallPhysicalApp(
    targetId: string,
    bundleId: string,
    options: DevicectlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    if (!targetId.trim() || !bundleId.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'targetId and bundleId are required to uninstall an iOS app.'
        )
    }
    const result = await runDevicectl(
        ['device', 'uninstall', 'app', '--device', targetId, bundleId],
        options
    )
    if (result.code !== 0 || result.timedOut) {
        throw mapDevicectlError(result, 'device uninstall app')
    }
}

async function resolveOptionalBinary(
    candidates: readonly (string | undefined)[],
    options: DevicectlContextOptions
): Promise<string | null> {
    const checkExists = options.existsSync ?? existsSync
    const runner = options.runner ?? defaultProcessRunner

    for (const raw of candidates) {
        const candidate = raw?.trim()
        if (!candidate) {
            continue
        }
        if (candidate.startsWith('/')) {
            if (checkExists(candidate)) {
                return candidate
            }
            continue
        }
        try {
            const whichRes = await runner({
                program: 'which',
                args: [candidate],
                env: options.env ?? process.env,
                timeoutMs: 3_000,
            })
            const found = whichRes.stdout.trim().split('\n')[0]?.trim()
            if (whichRes.code === 0 && found) {
                return found
            }
        } catch {
            // Ignore lookup errors and continue checking candidates.
        }
    }
    return null
}

function formatCapturedLogs(raw: string, logOptions: IosLogOptions): string {
    let lines = raw.split(/\r?\n/).filter((line) => line.length > 0)
    if (logOptions.predicate) {
        const needle = logOptions.predicate.toLowerCase()
        lines = lines.filter((line) => line.toLowerCase().includes(needle))
    }
    const limit = logOptions.limit ?? DEFAULT_LOG_LINE_LIMIT
    if (limit > 0 && lines.length > limit) {
        lines = lines.slice(lines.length - limit)
    }
    return lines.join('\n')
}

/**
 * Captures recent syslog output from a physical iOS device.
 *
 * Uses `idevicesyslog` (from `libimobiledevice`) if installed, falling back to
 * `go-ios syslog`, or throws a clear actionable error explaining how to install
 * syslog tooling for physical devices.
 */
export async function getPhysicalDeviceLogs(
    udid: string,
    logOptions: IosLogOptions = {},
    options: DevicectlContextOptions = {}
): Promise<string> {
    assertDarwin(options.platform)
    if (!udid.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'Device UDID is required to read physical iOS device logs.'
        )
    }

    const env = options.env ?? process.env
    const runner = options.runner ?? defaultProcessRunner
    const timeoutMs = logOptions.timeoutMs ?? DEFAULT_LOG_CAPTURE_TIMEOUT_MS

    const idevicesyslogPath = await resolveOptionalBinary(
        [
            env.HAPPY_IDEVICESYSLOG_PATH,
            '/opt/homebrew/bin/idevicesyslog',
            '/usr/local/bin/idevicesyslog',
            'idevicesyslog',
        ],
        options
    )
    if (idevicesyslogPath) {
        const args = ['-u', udid]
        if (logOptions.predicate) {
            args.push('-m', logOptions.predicate)
        }
        const res = await runner({
            program: idevicesyslogPath,
            args,
            env: utf8LocaleEnv(env),
            timeoutMs,
        })
        if (res.stdout.trim().length > 0 || res.code === 0 || res.timedOut) {
            return formatCapturedLogs(res.stdout, logOptions)
        }
        throw new IosEmulatorError(
            'emulator_helper_failed',
            `idevicesyslog failed (${res.code ?? 'unknown'}): ${(res.stderr || res.stdout).trim()}`
        )
    }

    const goIosPath = await resolveOptionalBinary(
        [
            env.HAPPY_GO_IOS_PATH,
            '/opt/homebrew/bin/go-ios',
            '/usr/local/bin/go-ios',
            '/opt/homebrew/bin/ios',
            '/usr/local/bin/ios',
            'go-ios',
            'ios',
        ],
        options
    )
    if (goIosPath) {
        const res = await runner({
            program: goIosPath,
            args: ['syslog', '--udid', udid],
            env: utf8LocaleEnv(env),
            timeoutMs,
        })
        if (res.stdout.trim().length > 0 || res.code === 0 || res.timedOut) {
            return formatCapturedLogs(res.stdout, logOptions)
        }
        throw new IosEmulatorError(
            'emulator_helper_failed',
            `go-ios syslog failed (${res.code ?? 'unknown'}): ${(res.stderr || res.stdout).trim()}`
        )
    }

    throw new IosEmulatorError(
        'emulator_helper_failed',
        'Physical iOS device log streaming requires `idevicesyslog` (`brew install libimobiledevice`) or `go-ios` (`xcrun devicectl` does not support one-shot syslog capture).'
    )
}

/**
 * Extracts a human-readable process name from an iOS `.ips` or `.crash` filename
 * (e.g. `Aweme.diskwrites_resource-2026-12-17-073303.ips` -> `Aweme.diskwrites_resource`).
 */
export function parseIosCrashProcessName(fileName: string): string {
    const withoutExt = fileName.replace(CRASH_REPORT_EXT_RE, '')
    const withoutTimestamp = withoutExt.replace(
        /[-_]\d{4}-\d{2}-\d{2}(?:[-_T]\d{2}[-_:]?\d{2}[-_:]?\d{2}(?:\.\d+)?)?(?:[-_].*)?$/,
        ''
    )
    return withoutTimestamp.trim() || withoutExt.trim() || fileName
}

/**
 * Validates that a crash report ID is a safe single filename with no path traversal
 * (`..`, `/`, `\`, or NUL bytes).
 */
export function assertSafeCrashFileName(crashId: string): string {
    const trimmed = crashId.trim()
    if (
        !trimmed ||
        trimmed === '.' ||
        trimmed === '..' ||
        trimmed.includes('..') ||
        trimmed.includes('/') ||
        trimmed.includes('\\') ||
        trimmed.includes('\0')
    ) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `Invalid crash report identifier "${crashId}".`
        )
    }
    return trimmed
}

function sliceBufferUtf8(buf: Buffer, maxBytes: number): { content: string; truncated: boolean } {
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

function normalizeCrashTimestamp(raw: unknown): string | undefined {
    const str = asNonEmptyString(raw)
    if (str) {
        return str
    }
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        const ms = raw > 1e12 ? raw : raw * 1000
        const date = new Date(ms)
        if (!Number.isNaN(date.getTime())) {
            return date.toISOString()
        }
    }
    return undefined
}

function extractTimestampFromIpsContent(content: string): string | undefined {
    const firstLine = content.split(/\r?\n/, 1)[0]?.trim()
    if (!firstLine || !firstLine.startsWith('{')) {
        return undefined
    }
    try {
        const header = asRecord(JSON.parse(firstLine))
        return asNonEmptyString(header?.timestamp)
    } catch {
        return undefined
    }
}

function parseJsonWithNoiseFallback(raw: string, action: string): unknown {
    const trimmed = raw.trim()
    try {
        return JSON.parse(trimmed)
    } catch (firstError) {
        const start = trimmed.indexOf('{')
        const end = trimmed.lastIndexOf('}')
        if (start >= 0 && end > start) {
            try {
                return JSON.parse(trimmed.slice(start, end + 1))
            } catch {
                // Fall through to throw below.
            }
        }
        throw new IosEmulatorError(
            'emulator_error',
            `Failed to parse \`xcrun devicectl ${action}\` JSON output.`,
            { cause: firstError }
        )
    }
}

/**
 * Parses `xcrun devicectl device info files --domain-type systemCrashLogs --json-output -`
 * output into sorted `.ips`/`.crash` crash summaries (newest `lastModDate` first).
 */
export function parseDevicectlCrashFilesJson(jsonText: string): IosCrashSummary[] {
    const parsed = parseJsonWithNoiseFallback(jsonText, 'device info files')
    const root = asRecord(parsed)
    const result = asRecord(root?.result)
    const rawFiles = Array.isArray(result?.files)
        ? result.files
        : Array.isArray(root?.files)
          ? root.files
          : []

    type RankedCrash = IosCrashSummary & { sortTimeMs: number }
    const crashes: RankedCrash[] = []

    for (const item of rawFiles) {
        const entry = asRecord(item)
        if (!entry) {
            continue
        }
        const resources = asRecord(entry.resources)
        const isDirectory =
            resources?.isDirectory === true ||
            entry.isDirectory === true ||
            asNonEmptyString(entry.type)?.toLowerCase() === 'directory'
        if (isDirectory) {
            continue
        }

        const rawName =
            asNonEmptyString(entry.name) ??
            asNonEmptyString(entry.relativePath)?.replace(/^\/+/, '')
        if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
            continue
        }
        if (!CRASH_REPORT_EXT_RE.test(rawName)) {
            continue
        }

        const timestamp =
            normalizeCrashTimestamp(resources?.lastModDate) ??
            normalizeCrashTimestamp(entry.lastModDate) ??
            normalizeCrashTimestamp(resources?.modificationDate) ??
            normalizeCrashTimestamp(entry.modificationDate) ??
            normalizeCrashTimestamp(resources?.creationDate) ??
            normalizeCrashTimestamp(entry.creationDate)

        const rawSize =
            resources?.fileSize ?? entry.fileSize ?? resources?.size ?? entry.size
        const sizeBytes =
            typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
                ? Math.floor(rawSize)
                : undefined

        const parsedMs = timestamp ? Date.parse(timestamp) : Number.NaN
        crashes.push({
            id: rawName,
            processName: parseIosCrashProcessName(rawName),
            ...(timestamp ? { timestamp } : {}),
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
            sortTimeMs: Number.isFinite(parsedMs) ? parsedMs : -1,
        })
    }

    crashes.sort((a, b) => {
        if (a.sortTimeMs !== b.sortTimeMs) {
            return b.sortTimeMs - a.sortTimeMs
        }
        return b.id.localeCompare(a.id)
    })

    return crashes.map(({ sortTimeMs: _sortTimeMs, ...summary }) => summary)
}

/**
 * Lists crash reports (`.ips`/`.crash`) on a physical iOS device via
 * `xcrun devicectl device info files --domain-type systemCrashLogs --json-output -`.
 */
export async function listPhysicalCrashReports(
    targetId: string,
    options: ListPhysicalCrashReportsOptions = {}
): Promise<IosCrashSummary[]> {
    if (!targetId.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'targetId is required to list physical iOS crash reports.'
        )
    }

    const result = await runDevicectl(
        [
            'device',
            'info',
            'files',
            '--device',
            targetId,
            '--domain-type',
            'systemCrashLogs',
            '--json-output',
            '-',
        ],
        options
    )
    if (result.code !== 0 || result.timedOut) {
        throw mapDevicectlError(result, 'device info files')
    }

    let items = parseDevicectlCrashFilesJson(result.stdout)
    const processFilter = options.processName?.trim().toLowerCase()
    if (processFilter) {
        items = items.filter((item) => item.processName.toLowerCase().includes(processFilter))
    }

    const limit =
        typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
            ? Math.floor(options.limit)
            : DEFAULT_CRASH_LIST_LIMIT
    return items.slice(0, limit)
}

/**
 * Copies a single crash report from a physical iOS device's `systemCrashLogs` domain
 * into a temporary directory, reads up to `maxBytes`, and cleans up the temp directory.
 */
export async function getPhysicalCrashReport(
    targetId: string,
    crashId: string,
    options: GetPhysicalCrashReportOptions = {}
): Promise<IosCrashReport> {
    assertDarwin(options.platform)
    if (!targetId.trim()) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'targetId is required to fetch a physical iOS crash report.'
        )
    }

    const safeCrashId = assertSafeCrashFileName(crashId)
    const maxBytes =
        typeof options.maxBytes === 'number' &&
        Number.isFinite(options.maxBytes) &&
        options.maxBytes > 0
            ? Math.floor(options.maxBytes)
            : DEFAULT_CRASH_MAX_BYTES

    const baseTmpDir = options.tempDir ?? tmpdir()
    const tempDir = await mkdtemp(join(baseTmpDir, 'happy-ios-crash-'))
    const destinationPath = join(tempDir, safeCrashId)

    try {
        const result = await runDevicectl(
            [
                'device',
                'copy',
                'from',
                '--device',
                targetId,
                '--domain-type',
                'systemCrashLogs',
                '--source',
                safeCrashId,
                '--destination',
                destinationPath,
            ],
            options
        )
        if (result.code !== 0 || result.timedOut) {
            throw mapDevicectlError(result, 'device copy from')
        }

        const rawBuf = await readFile(destinationPath)
        const { content, truncated } = sliceBufferUtf8(rawBuf, maxBytes)
        const timestamp = extractTimestampFromIpsContent(content)
        return {
            id: safeCrashId,
            processName: parseIosCrashProcessName(safeCrashId),
            ...(timestamp ? { timestamp } : {}),
            content,
            truncated,
        }
    } catch (error) {
        if (error instanceof IosEmulatorError) {
            throw error
        }
        throw new IosEmulatorError(
            'emulator_error',
            `Failed to read copied crash report "${safeCrashId}": ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        )
    } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
}
