import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { platform as osPlatform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { IOS_EMULATOR_MESSAGES, IosEmulatorError } from './errors'
import { defaultProcessRunner, utf8LocaleEnv } from './process-runner'
import type {
    IosAppLaunchOptions,
    IosAppLaunchResult,
    IosDeviceState,
    IosInstalledApp,
    IosLogOptions,
    IosPrivacyAction,
    IosPrivacyService,
    IosScreenshotOptions,
    IosScreenshotResult,
    IosSimulatorDevice,
    ProcessRunner,
} from './types'

export const SIMULATOR_UDID_RE = /^[0-9A-F]{8}-([0-9A-F]{4}-){3}[0-9A-F]{12}$/i

const DEVICE_HUB_INPUT_KEY = 'com.apple.coredevice.dtuhidd.active'
const DEVICECTL_FLAGS = ['--timeout', '10', '--quiet']

export interface SimctlContextOptions {
    platform?: NodeJS.Platform
    runner?: ProcessRunner
}

export interface ListSimulatorDevicesOptions extends SimctlContextOptions {
    includeUnavailable?: boolean
    iosOnly?: boolean
    timeoutMs?: number
}

export interface BootSimulatorOptions extends SimctlContextOptions {
    bootTimeoutMs?: number
    pollIntervalMs?: number
}

type RawSimctlDevice = {
    name?: unknown
    udid?: unknown
    state?: unknown
    isAvailable?: unknown
    lastBootedAt?: unknown
    lastUsedAt?: unknown
    availabilityError?: unknown
    deviceTypeIdentifier?: unknown
}

type RawSimctlDeviceList = {
    devices?: Record<string, RawSimctlDevice[]>
}

export function isDarwinPlatform(currentPlatform: NodeJS.Platform = osPlatform()): boolean {
    return currentPlatform === 'darwin'
}

export function assertMacOs(currentPlatform: NodeJS.Platform = osPlatform()): void {
    if (!isDarwinPlatform(currentPlatform)) {
        throw new IosEmulatorError('emulator_not_macos', IOS_EMULATOR_MESSAGES.requiresMacos)
    }
}

/**
 * Extracts a clean OS version string from a CoreSimulator runtime identifier.
 *
 * Examples:
 * - `com.apple.CoreSimulator.SimRuntime.iOS-18-2` -> `"18.2"`
 * - `com.apple.CoreSimulator.SimRuntime.iOS-17-5-1` -> `"17.5.1"`
 * - `iOS 18.2` -> `"18.2"`
 */
export function parseOsVersionFromRuntime(runtime: string): string {
    const simRuntimeMatch = /SimRuntime\.[A-Za-z]+-(\d+(?:-\d+)*)$/.exec(runtime)
    if (simRuntimeMatch) {
        return simRuntimeMatch[1].replaceAll('-', '.')
    }
    const plainVersionMatch = /(\d+(?:\.\d+)+)/.exec(runtime)
    if (plainVersionMatch) {
        return plainVersionMatch[1]
    }
    return runtime || 'unknown'
}

export function isIosRuntime(runtime: string): boolean {
    if (/SimRuntime\.(?:tvOS|watchOS|xrOS|visionOS)-/i.test(runtime)) {
        return false
    }
    return true
}

export function mapSimctlState(rawState?: string, isAvailable?: boolean): IosDeviceState {
    if (isAvailable === false) {
        return 'offline'
    }
    const normalized = (rawState ?? '').trim().toLowerCase()
    if (normalized === 'booted') {
        return 'booted'
    }
    if (normalized === 'shutdown') {
        return 'shutdown'
    }
    return 'offline'
}

export function parseSimctlDevicesJson(
    stdout: string,
    options: { includeUnavailable?: boolean; iosOnly?: boolean } = {}
): IosSimulatorDevice[] {
    const includeUnavailable = options.includeUnavailable ?? false
    const iosOnly = options.iosOnly ?? true

    let parsed: RawSimctlDeviceList
    try {
        parsed = JSON.parse(stdout || '{}') as RawSimctlDeviceList
    } catch (error) {
        throw new IosEmulatorError('emulator_error', 'xcrun simctl returned invalid JSON.', {
            cause: error,
        })
    }

    const devices: IosSimulatorDevice[] = []
    for (const [runtime, runtimeDevices] of Object.entries(parsed.devices ?? {})) {
        if (iosOnly && !isIosRuntime(runtime)) {
            continue
        }
        if (!Array.isArray(runtimeDevices)) {
            continue
        }
        const osVersion = parseOsVersionFromRuntime(runtime)
        for (const raw of runtimeDevices) {
            if (!raw || typeof raw.udid !== 'string' || !raw.udid) {
                continue
            }
            const isAvailable = typeof raw.isAvailable === 'boolean' ? raw.isAvailable : true
            if (!includeUnavailable && !isAvailable) {
                continue
            }
            const rawState = typeof raw.state === 'string' ? raw.state : undefined
            const name = typeof raw.name === 'string' && raw.name ? raw.name : raw.udid
            const lastUsedAt =
                typeof raw.lastUsedAt === 'string'
                    ? raw.lastUsedAt
                    : typeof raw.lastBootedAt === 'string'
                      ? raw.lastBootedAt
                      : undefined
            const availabilityError =
                typeof raw.availabilityError === 'string' ? raw.availabilityError : undefined
            const deviceTypeIdentifier =
                typeof raw.deviceTypeIdentifier === 'string' ? raw.deviceTypeIdentifier : undefined

            const device: IosSimulatorDevice = {
                id: raw.udid,
                platform: 'ios',
                kind: 'simulator',
                name,
                osVersion,
                state: mapSimctlState(rawState, isAvailable),
                udid: raw.udid,
                runtime,
                isAvailable,
                ...(lastUsedAt ? { lastUsedAt } : {}),
                ...(availabilityError ? { availabilityError } : {}),
                ...(deviceTypeIdentifier ? { deviceTypeIdentifier } : {}),
            }
            devices.push(device)
        }
    }
    return devices
}

export function mapSimctlError(error: unknown, stderr = ''): IosEmulatorError {
    if (error instanceof IosEmulatorError) {
        return error
    }
    const err = error as NodeJS.ErrnoException | undefined
    const message = err?.message ?? (typeof error === 'string' ? error : '')
    const raw = `${message}\n${stderr}`.trim()
    const lower = raw.toLowerCase()

    if (
        err?.code === 'ENOENT' ||
        (lower.includes('unable to find utility') && lower.includes('simctl')) ||
        lower.includes('not a developer tool') ||
        lower.includes('xcode-select: error')
    ) {
        return new IosEmulatorError(
            'emulator_simctl_unavailable',
            IOS_EMULATOR_MESSAGES.simctlUnavailable,
            { cause: error }
        )
    }

    return new IosEmulatorError('emulator_error', raw || 'xcrun simctl command failed.', {
        cause: error,
    })
}

async function execXcrun(
    args: string[],
    options: SimctlContextOptions & {
        timeoutMs?: number
        env?: NodeJS.ProcessEnv
        input?: string | Buffer
        maxOutputBytes?: number
    } = {}
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
    assertMacOs(options.platform)
    const runner = options.runner ?? defaultProcessRunner
    try {
        return await runner({
            program: 'xcrun',
            args,
            env: options.env,
            input: options.input,
            timeoutMs: options.timeoutMs ?? 30_000,
            maxOutputBytes: options.maxOutputBytes,
        })
    } catch (error) {
        throw mapSimctlError(error)
    }
}

export async function checkSimctlAvailable(options: SimctlContextOptions = {}): Promise<boolean> {
    if (!isDarwinPlatform(options.platform)) {
        return false
    }
    try {
        const result = await execXcrun(['simctl', 'help'], {
            ...options,
            timeoutMs: 10_000,
        })
        return result.code === 0 && !result.timedOut
    } catch {
        return false
    }
}

export async function listSimulatorDevices(
    options: ListSimulatorDevicesOptions = {}
): Promise<IosSimulatorDevice[]> {
    if (!isDarwinPlatform(options.platform)) {
        return []
    }
    const args = options.includeUnavailable
        ? ['simctl', 'list', 'devices', '--json']
        : ['simctl', 'list', 'devices', 'available', '--json']

    const result = await execXcrun(args, {
        ...options,
        timeoutMs: options.timeoutMs ?? 15_000,
    })

    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(
            new Error(result.timedOut ? 'xcrun simctl timed out' : `xcrun simctl exited with code ${result.code}`),
            result.stderr
        )
    }

    return parseSimctlDevicesJson(result.stdout, {
        includeUnavailable: options.includeUnavailable,
        iosOnly: options.iosOnly,
    })
}

export async function resolveSimulatorUdid(
    deviceOrName: string,
    options: ListSimulatorDevicesOptions = {}
): Promise<string> {
    if (SIMULATOR_UDID_RE.test(deviceOrName)) {
        return deviceOrName
    }
    assertMacOs(options.platform)
    const devices = await listSimulatorDevices({ ...options, includeUnavailable: true })
    const needle = deviceOrName.toLowerCase()

    // Exact name wins so `iPhone 16` never resolves to an earlier `iPhone 16 Pro`.
    const exactMatch =
        devices.find((d) => d.udid === deviceOrName) ??
        devices.find((d) => d.name.toLowerCase() === needle)
    if (exactMatch) {
        return exactMatch.udid
    }

    const partialMatch = devices.find((d) => d.name.toLowerCase().includes(needle))
    if (partialMatch) {
        return partialMatch.udid
    }

    throw new IosEmulatorError(
        'emulator_device_not_found',
        `Simulator "${deviceOrName}" not found. Create one via Xcode > Window > Devices and Simulators.`
    )
}

/**
 * Ensures the target simulator is booted.
 * Returns `false` if it was already booted, or `true` if this call initiated the boot.
 */
export async function ensureSimulatorBooted(
    udid: string,
    options: BootSimulatorOptions = {}
): Promise<boolean> {
    assertMacOs(options.platform)
    const devices = await listSimulatorDevices({ ...options, includeUnavailable: true })
    const device = devices.find((candidate) => candidate.udid === udid)
    if (!device) {
        throw new IosEmulatorError(
            'emulator_device_not_found',
            `Simulator ${udid} not found. Create one via Xcode > Window > Devices and Simulators.`
        )
    }
    if (device.state === 'booted') {
        return false
    }

    const bootResult = await execXcrun(['simctl', 'boot', udid], {
        ...options,
        timeoutMs: 45_000,
    })
    if (bootResult.code !== 0 || bootResult.timedOut) {
        const message = `${bootResult.stdout}\n${bootResult.stderr}`.toLowerCase()
        if (!message.includes('booted') && !message.includes('current state')) {
            throw mapSimctlError(new Error(`xcrun simctl boot failed`), bootResult.stderr)
        }
    }

    const bootTimeoutMs = options.bootTimeoutMs ?? 22_000
    const pollIntervalMs = options.pollIntervalMs ?? 700
    const deadline = Date.now() + bootTimeoutMs

    while (Date.now() < deadline) {
        await delay(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())))
        try {
            const fresh = await listSimulatorDevices({ ...options, includeUnavailable: true })
            if (fresh.find((candidate) => candidate.udid === udid)?.state === 'booted') {
                return true
            }
        } catch {
            // Ignore transient simctl failures while CoreSimulator finishes booting.
        }
    }
    return true
}

export async function shutdownSimulatorDevice(
    udid: string,
    options: SimctlContextOptions = {}
): Promise<void> {
    assertMacOs(options.platform)
    const result = await execXcrun(['simctl', 'shutdown', udid], {
        ...options,
        timeoutMs: 30_000,
    })
    if (result.code === 0 && !result.timedOut) {
        return
    }
    const message = `${result.stdout}\n${result.stderr}`.toLowerCase()
    if (/\bcurrent state:\s*shutdown\b/.test(message)) {
        return
    }
    throw mapSimctlError(new Error('xcrun simctl shutdown failed'), result.stderr)
}

/**
 * Tracks simulators booted by this backend instance so teardown can optionally
 * leave user-booted simulators running.
 */
export class SimulatorBootOwnership {
    private readonly bootedByBackend = new Set<string>()

    constructor(private readonly options: BootSimulatorOptions = {}) {}

    hasOwnership(udid: string): boolean {
        return this.bootedByBackend.has(udid)
    }

    async boot(udid: string): Promise<boolean> {
        const didBoot = await ensureSimulatorBooted(udid, this.options)
        if (didBoot) {
            this.bootedByBackend.add(udid)
        }
        return didBoot
    }

    async reboot(udid: string): Promise<void> {
        await shutdownSimulatorDevice(udid, this.options)
        await ensureSimulatorBooted(udid, this.options)
    }

    async shutdown(udid: string, opts: { onlyIfBootedByBackend?: boolean } = {}): Promise<void> {
        if (opts.onlyIfBootedByBackend && !this.bootedByBackend.has(udid)) {
            return
        }
        await shutdownSimulatorDevice(udid, this.options)
        this.bootedByBackend.delete(udid)
    }
}

export async function captureSimctlScreenshot(
    udid: string,
    options: SimctlContextOptions & Pick<IosScreenshotOptions, 'format' | 'timeoutMs'> = {}
): Promise<IosScreenshotResult> {
    assertMacOs(options.platform)
    const format = options.format ?? 'png'
    const ext = format === 'jpeg' ? 'jpg' : 'png'
    const outputPath = join(tmpdir(), `happy-ios-screenshot-${udid}-${randomUUID()}.${ext}`)

    try {
        const result = await execXcrun(
            ['simctl', 'io', udid, 'screenshot', `--type=${format}`, outputPath],
            {
                ...options,
                timeoutMs: options.timeoutMs ?? 15_000,
            }
        )
        if (result.code !== 0 || result.timedOut) {
            throw mapSimctlError(new Error('xcrun simctl io screenshot failed'), result.stderr)
        }
        const data = await readFile(outputPath)
        return {
            data,
            mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
            source: 'simctl',
        }
    } finally {
        await rm(outputPath, { force: true }).catch(() => {})
    }
}

export async function installSimulatorApp(
    udid: string,
    appPath: string,
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    assertMacOs(options.platform)
    if (!appPath.trim()) {
        throw new IosEmulatorError('emulator_invalid_argument', 'appPath must not be empty.')
    }
    const result = await execXcrun(['simctl', 'install', udid, appPath], {
        ...options,
        timeoutMs: options.timeoutMs ?? 120_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl install failed'), result.stderr)
    }
}

export async function launchSimulatorApp(
    udid: string,
    bundleId: string,
    launchOptions: IosAppLaunchOptions = {},
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<IosAppLaunchResult> {
    assertMacOs(options.platform)
    if (!bundleId.trim()) {
        throw new IosEmulatorError('emulator_invalid_argument', 'bundleId must not be empty.')
    }
    const args = ['simctl', 'launch']
    if (launchOptions.terminateRunning) {
        args.push('--terminate-running-process')
    }
    args.push(udid, bundleId)
    if (launchOptions.args && launchOptions.args.length > 0) {
        args.push(...launchOptions.args)
    }

    const env: NodeJS.ProcessEnv = { ...process.env }
    if (launchOptions.env) {
        for (const [key, value] of Object.entries(launchOptions.env)) {
            env[`SIMCTL_CHILD_${key}`] = value
        }
    }

    const result = await execXcrun(args, {
        ...options,
        env,
        timeoutMs: options.timeoutMs ?? 30_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl launch failed'), result.stderr)
    }

    const trimmed = result.stdout.trim()
    const pidMatch = /:\s*(\d+)\s*$/.exec(trimmed)
    const pid = pidMatch ? Number(pidMatch[1]) : undefined

    return {
        bundleId,
        ...(pid !== undefined && Number.isFinite(pid) ? { pid } : {}),
        rawOutput: trimmed,
    }
}

export async function terminateSimulatorApp(
    udid: string,
    bundleId: string,
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    assertMacOs(options.platform)
    if (!bundleId.trim()) {
        throw new IosEmulatorError('emulator_invalid_argument', 'bundleId must not be empty.')
    }
    const result = await execXcrun(['simctl', 'terminate', udid, bundleId], {
        ...options,
        timeoutMs: options.timeoutMs ?? 15_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl terminate failed'), result.stderr)
    }
}

export async function uninstallSimulatorApp(
    udid: string,
    bundleId: string,
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    assertMacOs(options.platform)
    if (!bundleId.trim()) {
        throw new IosEmulatorError('emulator_invalid_argument', 'bundleId must not be empty.')
    }
    const result = await execXcrun(['simctl', 'uninstall', udid, bundleId], {
        ...options,
        timeoutMs: options.timeoutMs ?? 30_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl uninstall failed'), result.stderr)
    }
}

function normalizeInstalledAppsRecord(record: Record<string, unknown>): IosInstalledApp[] {
    const apps: IosInstalledApp[] = []
    for (const [key, rawEntry] of Object.entries(record)) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            continue
        }
        const entry = rawEntry as Record<string, unknown>
        const bundleId =
            typeof entry.CFBundleIdentifier === 'string' && entry.CFBundleIdentifier
                ? entry.CFBundleIdentifier
                : key
        const name =
            (typeof entry.CFBundleDisplayName === 'string' && entry.CFBundleDisplayName) ||
            (typeof entry.CFBundleName === 'string' && entry.CFBundleName) ||
            bundleId
        const version =
            (typeof entry.CFBundleShortVersionString === 'string' && entry.CFBundleShortVersionString) ||
            (typeof entry.CFBundleVersion === 'string' && entry.CFBundleVersion) ||
            undefined
        const applicationType =
            typeof entry.ApplicationType === 'string' ? entry.ApplicationType : undefined
        const bundlePath = typeof entry.Bundle === 'string' ? entry.Bundle : undefined
        const dataContainer =
            typeof entry.DataContainer === 'string' ? entry.DataContainer : undefined

        apps.push({
            bundleId,
            name,
            ...(version ? { version } : {}),
            ...(applicationType ? { applicationType } : {}),
            ...(bundlePath ? { bundlePath } : {}),
            ...(dataContainer ? { dataContainer } : {}),
        })
    }
    return apps
}

/**
 * Lightweight fallback parser for the OpenStep plist format emitted by `xcrun simctl listapps`.
 */
export function parseSimctlListAppsOutput(output: string): IosInstalledApp[] {
    const trimmed = output.trim()
    if (!trimmed) {
        return []
    }

    // Fast path: already converted to JSON (e.g. via plutil).
    try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return normalizeInstalledAppsRecord(parsed as Record<string, unknown>)
        }
    } catch {
        // Fall through to OpenStep plist extraction.
    }

    const apps: IosInstalledApp[] = []
    // Match top-level `"com.example.app" = { ... };` entries using brace depth tracking.
    const entryStartRe = /(?:"([^"]+)"|([A-Za-z0-9_.-]+))\s*=\s*\{/g
    let index = 0
    while (index < trimmed.length) {
        entryStartRe.lastIndex = index
        const match = entryStartRe.exec(trimmed)
        if (!match) {
            break
        }
        const key = match[1] ?? match[2] ?? ''
        const openBracePos = match.index + match[0].length - 1
        // Skip the outer root `{` if we matched inside or before it.
        if (openBracePos === trimmed.indexOf('{')) {
            index = openBracePos + 1
            continue
        }

        let depth = 0
        let inQuotes = false
        let escaped = false
        let closeBracePos = -1

        for (let cursor = openBracePos; cursor < trimmed.length; cursor += 1) {
            const ch = trimmed[cursor]
            if (inQuotes) {
                if (escaped) {
                    escaped = false
                } else if (ch === '\\') {
                    escaped = true
                } else if (ch === '"') {
                    inQuotes = false
                }
                continue
            }
            if (ch === '"') {
                inQuotes = true
            } else if (ch === '{') {
                depth += 1
            } else if (ch === '}') {
                depth -= 1
                if (depth === 0) {
                    closeBracePos = cursor
                    break
                }
            }
        }

        if (closeBracePos === -1) {
            break
        }

        const block = trimmed.slice(openBracePos + 1, closeBracePos)
        const readField = (field: string): string | undefined => {
            const fieldRe = new RegExp(
                `(?:^|[;\\s])"?${field}"?\\s*=\\s*(?:"((?:\\\\.|[^"\\\\])*)"|([^;\\s{}]+))\\s*;`
            )
            const fieldMatch = fieldRe.exec(block)
            if (!fieldMatch) {
                return undefined
            }
            return fieldMatch[1] !== undefined
                ? fieldMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
                : fieldMatch[2]
        }

        const bundleId = readField('CFBundleIdentifier') ?? key
        if (bundleId) {
            const name =
                readField('CFBundleDisplayName') ?? readField('CFBundleName') ?? bundleId
            const version =
                readField('CFBundleShortVersionString') ?? readField('CFBundleVersion')
            const applicationType = readField('ApplicationType')
            const bundlePath = readField('Bundle')
            const dataContainer = readField('DataContainer')

            apps.push({
                bundleId,
                name,
                ...(version ? { version } : {}),
                ...(applicationType ? { applicationType } : {}),
                ...(bundlePath ? { bundlePath } : {}),
                ...(dataContainer ? { dataContainer } : {}),
            })
        }

        index = closeBracePos + 1
    }

    return apps
}

export async function listSimulatorApps(
    udid: string,
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<IosInstalledApp[]> {
    assertMacOs(options.platform)
    const result = await execXcrun(['simctl', 'listapps', udid], {
        ...options,
        timeoutMs: options.timeoutMs ?? 20_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl listapps failed'), result.stderr)
    }

    // Prefer macOS plutil JSON conversion when available for lossless plist parsing.
    const runner = options.runner ?? defaultProcessRunner
    try {
        const plutil = await runner({
            program: 'plutil',
            args: ['-convert', 'json', '-o', '-', '--', '-'],
            input: result.stdout,
            timeoutMs: 10_000,
        })
        if (plutil.code === 0 && !plutil.timedOut && plutil.stdout.trim()) {
            return parseSimctlListAppsOutput(plutil.stdout)
        }
    } catch {
        // Fall back to pure-TypeScript OpenStep plist parser.
    }

    return parseSimctlListAppsOutput(result.stdout)
}

export async function setSimulatorPrivacyPermission(
    udid: string,
    action: IosPrivacyAction,
    service: IosPrivacyService,
    bundleId?: string,
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    assertMacOs(options.platform)
    if (action !== 'grant' && action !== 'revoke' && action !== 'reset') {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `Invalid iOS privacy action "${String(action)}". Expected grant, revoke, or reset.`
        )
    }
    if (!service.trim()) {
        throw new IosEmulatorError('emulator_invalid_argument', 'Privacy service must not be empty.')
    }
    if ((action === 'grant' || action === 'revoke') && (!bundleId || !bundleId.trim())) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `bundleId is required when performing privacy "${action}".`
        )
    }
    const args = ['simctl', 'privacy', udid, action, service]
    if (bundleId && bundleId.trim()) {
        args.push(bundleId)
    }
    const result = await execXcrun(args, {
        ...options,
        timeoutMs: options.timeoutMs ?? 15_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl privacy failed'), result.stderr)
    }
}

export async function openSimulatorUrl(
    udid: string,
    url: string,
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<void> {
    assertMacOs(options.platform)
    if (!url.trim()) {
        throw new IosEmulatorError('emulator_invalid_argument', 'URL must not be empty.')
    }
    const result = await execXcrun(['simctl', 'openurl', udid, url], {
        ...options,
        timeoutMs: options.timeoutMs ?? 15_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl openurl failed'), result.stderr)
    }
}

type PasteboardRoute = 'devicectl' | 'simctl'

function pasteboardArgs(route: PasteboardRoute, verb: 'copy' | 'paste', udid: string): string[] {
    return route === 'devicectl'
        ? ['devicectl', 'device', 'pasteboard', verb, '--device', udid, ...DEVICECTL_FLAGS]
        : ['simctl', verb === 'copy' ? 'pbcopy' : 'pbpaste', udid]
}

// Xcode 26 and older lack devicectl pasteboard for simulators; remember the last working route.
let preferredPasteboardRoutes: PasteboardRoute[] = ['simctl', 'devicectl']

/**
 * Sets simulator clipboard text and verifies read-back so stale CoreSimulator pasteboard
 * bugs are detected immediately (ported from Orca's `stageSimulatorPasteboard`).
 */
export async function setSimulatorClipboard(
    udid: string,
    text: string,
    options: SimctlContextOptions & { verifyReadBack?: boolean; timeoutMs?: number } = {}
): Promise<void> {
    assertMacOs(options.platform)
    const verifyReadBack = options.verifyReadBack ?? true
    const timeoutMs = options.timeoutMs ?? 15_000
    const env = utf8LocaleEnv()

    for (const route of preferredPasteboardRoutes) {
        const copyRes = await execXcrun(pasteboardArgs(route, 'copy', udid), {
            ...options,
            input: text,
            env,
            timeoutMs,
        })
        if (copyRes.code !== 0 || copyRes.timedOut) {
            continue
        }
        if (!verifyReadBack) {
            preferredPasteboardRoutes = [
                route,
                ...preferredPasteboardRoutes.filter((other) => other !== route),
            ]
            return
        }
        const readBack = await execXcrun(pasteboardArgs(route, 'paste', udid), {
            ...options,
            env,
            timeoutMs,
        })
        if (readBack.code === 0 && !readBack.timedOut && readBack.stdout === text) {
            preferredPasteboardRoutes = [
                route,
                ...preferredPasteboardRoutes.filter((other) => other !== route),
            ]
            return
        }
    }

    throw new IosEmulatorError(
        'emulator_error',
        'Could not set the simulator clipboard; neither simctl nor devicectl verified the write.'
    )
}

export async function getSimulatorClipboard(
    udid: string,
    options: SimctlContextOptions & { timeoutMs?: number } = {}
): Promise<string> {
    assertMacOs(options.platform)
    const timeoutMs = options.timeoutMs ?? 15_000
    const env = utf8LocaleEnv()

    let lastStderr = ''
    for (const route of preferredPasteboardRoutes) {
        const res = await execXcrun(pasteboardArgs(route, 'paste', udid), {
            ...options,
            env,
            timeoutMs,
        })
        if (res.code === 0 && !res.timedOut) {
            preferredPasteboardRoutes = [
                route,
                ...preferredPasteboardRoutes.filter((other) => other !== route),
            ]
            return res.stdout
        }
        lastStderr = res.stderr
    }

    throw mapSimctlError(new Error('xcrun simctl pbpaste failed'), lastStderr)
}

export async function getSimulatorLogs(
    udid: string,
    logOptions: IosLogOptions = {},
    options: SimctlContextOptions = {}
): Promise<string> {
    assertMacOs(options.platform)
    const args = ['simctl', 'spawn', udid, 'log', 'show']
    const last = logOptions.last ?? '5m'
    const style = logOptions.style ?? 'compact'

    args.push('--last', last, '--style', style)
    if (logOptions.level === 'info') {
        args.push('--info')
    } else if (logOptions.level === 'debug') {
        args.push('--info', '--debug')
    }
    if (logOptions.predicate) {
        args.push('--predicate', logOptions.predicate)
    }

    const result = await execXcrun(args, {
        ...options,
        timeoutMs: logOptions.timeoutMs ?? 20_000,
    })
    if (result.code !== 0 || result.timedOut) {
        throw mapSimctlError(new Error('xcrun simctl spawn log show failed'), result.stderr)
    }

    if (logOptions.limit !== undefined && logOptions.limit > 0) {
        const lines = result.stdout.split(/\r?\n/)
        const trimmed = lines.length > 0 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
        return trimmed.slice(-logOptions.limit).join('\n')
    }

    return result.stdout
}

export async function isDeviceHubInputActive(
    udid: string,
    options: SimctlContextOptions = {}
): Promise<boolean> {
    if (!isDarwinPlatform(options.platform)) {
        return false
    }
    try {
        const result = await execXcrun(
            ['simctl', 'spawn', udid, 'notifyutil', '-g', DEVICE_HUB_INPUT_KEY],
            {
                ...options,
                timeoutMs: 5_000,
            }
        )
        return result.code === 0 && result.stdout.trim() === `${DEVICE_HUB_INPUT_KEY} 1`
    } catch {
        return false
    }
}

export async function assertSimulatorInputNotShadowedByDeviceHub(
    udid: string,
    options: SimctlContextOptions = {}
): Promise<void> {
    if (await isDeviceHubInputActive(udid, options)) {
        throw new IosEmulatorError('emulator_input_blocked', IOS_EMULATOR_MESSAGES.deviceHubInputBlocked)
    }
}

export async function hideNativeSimulatorApp(options: SimctlContextOptions = {}): Promise<void> {
    if (!isDarwinPlatform(options.platform)) {
        return
    }
    const runner = options.runner ?? defaultProcessRunner
    try {
        await runner({
            program: 'osascript',
            args: [
                '-e',
                'tell application "System Events"',
                '-e',
                'if exists application process "Simulator" then set visible of application process "Simulator" to false',
                '-e',
                'end tell',
            ],
            timeoutMs: 2_000,
        })
    } catch {
        // Best-effort UI polish only.
    }
}
