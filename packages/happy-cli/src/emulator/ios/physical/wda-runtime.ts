/**
 * Physical iOS tool probing, local TCP port forwarding (`iproxy` / `go-ios`),
 * and WebDriverAgent (WDA) runner lifecycle management.
 *
 * Launch strategy:
 *   1. Forward device ports `8100` (WDA REST) and `9100` (WDA MJPEG) to dynamic
 *      free loopback ports via `iproxy` (preferred) or `go-ios forward`.
 *   2. Probe `http://127.0.0.1:<localWdaPort>/status`; if WDA is already running
 *      on the device, reuse it immediately with zero wait.
 *   3. Otherwise start WDA via `xcodebuild test-without-building -xctestrun`,
 *      `xcodebuild test -project`, or `go-ios runwda` and poll until ready.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync as fsExistsSync, readdirSync as fsReaddirSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir as osHomedir, platform as osPlatform } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { IosEmulatorError } from '../errors'
import { defaultProcessRunner } from '../process-runner'
import type { ProcessRunner } from '../types'
import { isDevicectlAvailable } from './devicectl'
import type { IosPhysicalDevice, IosPhysicalToolProbe, IosPhysicalWdaSource } from './types'

const WDA_REMOTE_REST_PORT = 8100
const WDA_REMOTE_MJPEG_PORT = 9100
const WDA_SERVER_URL_RE = /ServerURLHere->(https?:\/\/[^<\s]+)<-ServerURLHere/g
const DEFAULT_WDA_READY_TIMEOUT_MS = 45_000
const DEFAULT_POLL_INTERVAL_MS = 500
const DEFAULT_INITIAL_PROBE_DELAY_MS = 150
const DEFAULT_STATUS_PROBE_TIMEOUT_MS = 1_500
const TERMINATE_GRACE_MS = 1_500
const MAX_CAPTURED_OUTPUT_BYTES = 8_192

export type SpawnChildFn = (
    command: string,
    args: readonly string[],
    options: SpawnOptions
) => ChildProcess

export interface ProbePhysicalToolsOptions {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    homeDir?: string
    runner?: ProcessRunner
    existsSync?: (path: string) => boolean
    readdirSync?: (path: string) => string[]
}

export interface WdaRuntimeHandle {
    udid: string
    coreDeviceId?: string
    localWdaPort: number
    localMjpegPort: number
    wdaBaseUrl: string
    streamUrl: string
    wdaSource: IosPhysicalWdaSource
    reusedExistingWda: boolean
}

export interface WdaRuntimeManagerOptions {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    homeDir?: string
    runner?: ProcessRunner
    spawnFn?: SpawnChildFn
    fetchFn?: typeof fetch
    allocatePort?: () => Promise<number>
    existsSync?: (path: string) => boolean
    readdirSync?: (path: string) => string[]
    wdaReadyTimeoutMs?: number
    pollIntervalMs?: number
    initialProbeDelayMs?: number
    delayFn?: (ms: number) => Promise<void>
}

interface ManagedDeviceRuntime {
    handle: WdaRuntimeHandle
    forwarders: ChildProcess[]
    wdaProcess: ChildProcess | null
    wdaExited: boolean
}

function defaultSpawnFn(
    command: string,
    args: readonly string[],
    options: SpawnOptions
): ChildProcess {
    return spawn(command, [...args], options)
}

function defaultReaddirNames(path: string): string[] {
    return fsReaddirSync(path)
}

/**
 * Extracts the last `ServerURLHere->...<-ServerURLHere` URL emitted by
 * `xcodebuild` / WebDriverAgentRunner, normalizing away trailing slashes.
 */
export function extractWdaServerUrl(output: string): string | null {
    if (!output) {
        return null
    }
    let lastMatch: string | null = null
    for (const match of output.matchAll(WDA_SERVER_URL_RE)) {
        const candidate = match[1]?.trim()
        if (!candidate) {
            continue
        }
        const normalized = candidate.replace(/\/+$/, '')
        try {
            const parsed = new URL(normalized)
            if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
                lastMatch = normalized
            }
        } catch {
            // Ignore malformed URL matches.
        }
    }
    return lastMatch
}

/**
 * Derives the WDA MJPEG stream URL (`http://<hostname>:<mjpegPort>/stream.mjpeg`)
 * on the same host as `wdaBaseUrl`, handling IPv4, IPv6, and hostnames.
 */
export function deriveWdaMjpegStreamUrl(
    wdaBaseUrl: string,
    mjpegPort = WDA_REMOTE_MJPEG_PORT
): string {
    const parsed = new URL(wdaBaseUrl)
    const hostname =
        parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
            ? `[${parsed.hostname}]`
            : parsed.hostname
    return `http://${hostname}:${mjpegPort}/stream.mjpeg`
}

/**
 * Allocates an ephemeral unused TCP port bound to loopback (`127.0.0.1`).
 */
export function allocateLocalPort(host = '127.0.0.1'): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer()
        server.unref()
        server.on('error', reject)
        server.listen(0, host, () => {
            const addr = server.address()
            if (!addr || typeof addr === 'string') {
                server.close(() => reject(new Error('Failed to allocate local TCP port.')))
                return
            }
            const { port } = addr
            server.close((closeErr) => {
                if (closeErr) {
                    reject(closeErr)
                    return
                }
                resolve(port)
            })
        })
    })
}

async function resolveBinaryPath(
    candidates: readonly (string | undefined)[],
    options: {
        env: NodeJS.ProcessEnv
        runner: ProcessRunner
        existsSync: (path: string) => boolean
    }
): Promise<string | undefined> {
    const seen = new Set<string>()
    for (const raw of candidates) {
        const candidate = raw?.trim()
        if (!candidate || seen.has(candidate)) {
            continue
        }
        seen.add(candidate)

        if (candidate.startsWith('/')) {
            if (options.existsSync(candidate)) {
                return candidate
            }
            continue
        }

        try {
            const result = await options.runner({
                program: 'which',
                args: [candidate],
                env: options.env,
                timeoutMs: 3_000,
            })
            const found = result.stdout.trim().split('\n')[0]?.trim()
            if (result.code === 0 && found) {
                return found
            }
        } catch {
            // Continue searching remaining candidates.
        }
    }
    return undefined
}

async function isXcodebuildAvailable(
    runner: ProcessRunner,
    env: NodeJS.ProcessEnv
): Promise<boolean> {
    try {
        const result = await runner({
            program: 'xcrun',
            args: ['--find', 'xcodebuild'],
            env,
            timeoutMs: 5_000,
        })
        return result.code === 0 && !result.timedOut && result.stdout.trim().length > 0
    } catch {
        return false
    }
}

function findCachedXctestrun(
    homeDir: string,
    existsFn: (path: string) => boolean,
    readdirFn: (path: string) => string[]
): string | undefined {
    const productsDir = join(homeDir, '.happy-next', 'wda', 'derived', 'Build', 'Products')
    if (!existsFn(productsDir)) {
        return undefined
    }
    try {
        const entries = readdirFn(productsDir)
            .filter((name) => name.endsWith('.xctestrun'))
            .sort()
        if (entries.length === 0) {
            return undefined
        }
        // Prefer iPhoneOS xctestrun when multiple exist.
        const preferred =
            entries.find((name) => /iphoneos/i.test(name)) ?? entries[entries.length - 1]
        return join(productsDir, preferred)
    } catch {
        return undefined
    }
}

function resolveLocalWdaConfig(options: {
    env: NodeJS.ProcessEnv
    homeDir: string
    existsSync: (path: string) => boolean
    readdirSync: (path: string) => string[]
}): {
    wdaConfigured: boolean
    wdaPath?: string
    wdaSource: IosPhysicalWdaSource
    wdaBundleId?: string
} {
    const envXctestrun = options.env.HAPPY_WDA_XCTESTRUN?.trim()
    if (envXctestrun && options.existsSync(envXctestrun)) {
        return {
            wdaConfigured: true,
            wdaPath: envXctestrun,
            wdaSource: 'env_xctestrun',
        }
    }

    const cachedXctestrun = findCachedXctestrun(
        options.homeDir,
        options.existsSync,
        options.readdirSync
    )
    if (cachedXctestrun) {
        return {
            wdaConfigured: true,
            wdaPath: cachedXctestrun,
            wdaSource: 'cached_xctestrun',
        }
    }

    const envProject = options.env.HAPPY_WDA_PROJECT?.trim()
    if (envProject && options.existsSync(envProject)) {
        return {
            wdaConfigured: true,
            wdaPath: envProject,
            wdaSource: 'env_project',
        }
    }

    const cachedProject = join(
        options.homeDir,
        '.happy-next',
        'wda',
        'WebDriverAgent',
        'WebDriverAgent.xcodeproj'
    )
    if (options.existsSync(cachedProject)) {
        return {
            wdaConfigured: true,
            wdaPath: cachedProject,
            wdaSource: 'cached_project',
        }
    }

    const envBundleId = options.env.HAPPY_WDA_BUNDLE_ID?.trim()
    if (envBundleId) {
        return {
            wdaConfigured: true,
            wdaPath: envBundleId,
            wdaSource: 'env_bundle_id',
            wdaBundleId: envBundleId,
        }
    }

    return {
        wdaConfigured: false,
        wdaSource: 'none',
    }
}

/**
 * Probes host tooling (`devicectl`, `iproxy`, `go-ios`, `xcodebuild`) and local
 * WebDriverAgent configuration artifacts on macOS.
 */
export async function probePhysicalIosTools(
    options: ProbePhysicalToolsOptions = {}
): Promise<IosPhysicalToolProbe> {
    const hostPlatform = options.platform ?? osPlatform()
    if (hostPlatform !== 'darwin') {
        return {
            devicectlAvailable: false,
            iproxyAvailable: false,
            goIosAvailable: false,
            xcodebuildAvailable: false,
            wdaConfigured: false,
            wdaSource: 'none',
        }
    }

    const env = options.env ?? process.env
    const homeDir = options.homeDir ?? osHomedir()
    const runner = options.runner ?? defaultProcessRunner
    const existsFn = options.existsSync ?? fsExistsSync
    const readdirFn = options.readdirSync ?? defaultReaddirNames

    const [devicectlAvailable, iproxyPath, goIosPath, xcodebuildAvailable] = await Promise.all([
        isDevicectlAvailable({ platform: hostPlatform, runner, env }),
        resolveBinaryPath(
            [
                env.HAPPY_IPROXY_PATH,
                '/opt/homebrew/bin/iproxy',
                '/usr/local/bin/iproxy',
                'iproxy',
            ],
            { env, runner, existsSync: existsFn }
        ),
        resolveBinaryPath(
            [
                env.HAPPY_GO_IOS_PATH,
                '/opt/homebrew/bin/go-ios',
                '/usr/local/bin/go-ios',
                '/opt/homebrew/bin/ios',
                '/usr/local/bin/ios',
                'go-ios',
                'ios',
            ],
            { env, runner, existsSync: existsFn }
        ),
        isXcodebuildAvailable(runner, env),
    ])

    const wda = resolveLocalWdaConfig({
        env,
        homeDir,
        existsSync: existsFn,
        readdirSync: readdirFn,
    })

    return {
        devicectlAvailable,
        iproxyAvailable: Boolean(iproxyPath),
        ...(iproxyPath ? { iproxyPath } : {}),
        goIosAvailable: Boolean(goIosPath),
        ...(goIosPath ? { goIosPath } : {}),
        xcodebuildAvailable,
        wdaConfigured: wda.wdaConfigured,
        ...(wda.wdaPath ? { wdaPath: wda.wdaPath } : {}),
        wdaSource: wda.wdaSource,
        ...(wda.wdaBundleId ? { wdaBundleId: wda.wdaBundleId } : {}),
    }
}

async function probeWdaStatusEndpoint(
    wdaBaseUrl: string,
    fetchFn: typeof fetch,
    timeoutMs = DEFAULT_STATUS_PROBE_TIMEOUT_MS
): Promise<boolean> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const response = await fetchFn(`${wdaBaseUrl}/status`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
        })
        if (!response.ok) {
            return false
        }
        const text = await response.text()
        if (!text.trim()) {
            return true
        }
        try {
            const parsed = JSON.parse(text) as { value?: { ready?: boolean; state?: string } }
            if (typeof parsed?.value?.ready === 'boolean') {
                return parsed.value.ready
            }
            return true
        } catch {
            return false
        }
    } catch {
        return false
    } finally {
        clearTimeout(timer)
    }
}

function appendCapped(current: string, chunk: Buffer | string): string {
    const next = current + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    if (next.length <= MAX_CAPTURED_OUTPUT_BYTES) {
        return next
    }
    return next.slice(next.length - MAX_CAPTURED_OUTPUT_BYTES)
}

async function terminateChildProcess(child: ChildProcess | null | undefined): Promise<void> {
    if (!child) {
        return
    }
    if (child.exitCode !== null || child.signalCode !== null || child.killed) {
        return
    }

    await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
            if (done) {
                return
            }
            done = true
            clearTimeout(forceTimer)
            resolve()
        }

        child.once('exit', finish)
        child.once('close', finish)

        const forceTimer = setTimeout(() => {
            try {
                child.kill('SIGKILL')
            } catch {
                // Ignore errors if already gone.
            }
            finish()
        }, TERMINATE_GRACE_MS)
        forceTimer.unref?.()

        try {
            child.kill('SIGTERM')
        } catch {
            finish()
        }
    })
}

const DEVICE_LOCKED_RE =
    /Unlock\s+.+?\s+to Continue|because the device is locked|com\.apple\.dt\.deviceprep\s+Code=-3/i
const DEVICE_LOCKED_FAIL_FAST_MS = 8_000

function classifyWdaLaunchError(output: string, fallbackMessage: string): IosEmulatorError {
    const trimmed = output.trim()
    if (DEVICE_LOCKED_RE.test(trimmed)) {
        return new IosEmulatorError(
            'emulator_helper_failed',
            `The iOS device is locked. Unlock the iPhone/iPad screen and retry.\n${trimmed}`
        )
    }
    if (/developer mode|enable developer mode/i.test(trimmed)) {
        return new IosEmulatorError(
            'emulator_helper_failed',
            `WebDriverAgent could not start because Developer Mode is disabled on the iOS device. Enable Settings > Privacy & Security > Developer Mode, restart the device, then retry.\n${trimmed}`
        )
    }
    if (
        /code sign|signing|provisioning|no profiles|untrusted developer|verify.*developer app/i.test(
            trimmed
        )
    ) {
        return new IosEmulatorError(
            'emulator_helper_failed',
            `WebDriverAgent signing or provisioning failed. Run \`happy emulator setup-wda\` or sign WebDriverAgentRunner in Xcode and trust the developer certificate on the iOS device.\n${trimmed}`
        )
    }
    return new IosEmulatorError(
        'emulator_helper_failed',
        trimmed ? `${fallbackMessage}\n${trimmed}` : fallbackMessage
    )
}

export class WdaRuntimeManager {
    private readonly hostPlatform: NodeJS.Platform
    private readonly env: NodeJS.ProcessEnv
    private readonly homeDir: string
    private readonly runner: ProcessRunner
    private readonly spawnFn: SpawnChildFn
    private readonly fetchFn: typeof fetch
    private readonly allocatePort: () => Promise<number>
    private readonly existsFn: (path: string) => boolean
    private readonly readdirFn: (path: string) => string[]
    private readonly wdaReadyTimeoutMs: number
    private readonly pollIntervalMs: number
    private readonly initialProbeDelayMs: number
    private readonly delayFn: (ms: number) => Promise<void>

    private readonly runtimes = new Map<string, ManagedDeviceRuntime>()
    private readonly inFlightRestarts = new Map<string, Promise<WdaRuntimeHandle>>()

    constructor(options: WdaRuntimeManagerOptions = {}) {
        this.hostPlatform = options.platform ?? osPlatform()
        this.env = options.env ?? process.env
        this.homeDir = options.homeDir ?? osHomedir()
        this.runner = options.runner ?? defaultProcessRunner
        this.spawnFn = options.spawnFn ?? defaultSpawnFn
        this.fetchFn = options.fetchFn ?? globalThis.fetch
        this.allocatePort = options.allocatePort ?? (() => allocateLocalPort())
        this.existsFn = options.existsSync ?? fsExistsSync
        this.readdirFn = options.readdirSync ?? defaultReaddirNames
        this.wdaReadyTimeoutMs = options.wdaReadyTimeoutMs ?? DEFAULT_WDA_READY_TIMEOUT_MS
        this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
        this.initialProbeDelayMs = options.initialProbeDelayMs ?? DEFAULT_INITIAL_PROBE_DELAY_MS
        this.delayFn = options.delayFn ?? ((ms) => delay(ms))
    }

    async probeTools(): Promise<IosPhysicalToolProbe> {
        return probePhysicalIosTools({
            platform: this.hostPlatform,
            env: this.env,
            homeDir: this.homeDir,
            runner: this.runner,
            existsSync: this.existsFn,
            readdirSync: this.readdirFn,
        })
    }

    getRuntime(udid: string): WdaRuntimeHandle | null {
        return this.runtimes.get(udid)?.handle ?? null
    }

    async isDeviceRuntimeHealthy(udid: string): Promise<boolean> {
        const entry = this.runtimes.get(udid)
        if (!entry) {
            return false
        }
        if (
            entry.wdaProcess &&
            (entry.wdaExited ||
                entry.wdaProcess.exitCode !== null ||
                entry.wdaProcess.signalCode !== null)
        ) {
            return false
        }
        return probeWdaStatusEndpoint(
            entry.handle.wdaBaseUrl,
            this.fetchFn,
            DEFAULT_STATUS_PROBE_TIMEOUT_MS
        )
    }

    async restartForDevice(
        device: Pick<IosPhysicalDevice, 'udid' | 'coreDeviceId' | 'developerModeEnabled'>,
        options: { wdaReadyTimeoutMs?: number } = {}
    ): Promise<WdaRuntimeHandle> {
        const existingRestart = this.inFlightRestarts.get(device.udid)
        if (existingRestart) {
            return existingRestart
        }

        const restartPromise = (async (): Promise<WdaRuntimeHandle> => {
            await this.stopForDevice(device.udid)
            return this.startForDevice(device, options)
        })().finally(() => {
            if (this.inFlightRestarts.get(device.udid) === restartPromise) {
                this.inFlightRestarts.delete(device.udid)
            }
        })

        this.inFlightRestarts.set(device.udid, restartPromise)
        return restartPromise
    }

    private spawnPortForwarder(
        tools: IosPhysicalToolProbe,
        udid: string,
        localPort: number,
        remotePort: number
    ): ChildProcess {
        if (tools.iproxyAvailable && tools.iproxyPath) {
            return this.spawnFn(
                tools.iproxyPath,
                ['-s', '127.0.0.1', '-u', udid, `${localPort}:${remotePort}`],
                { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] }
            )
        }
        if (tools.goIosAvailable && tools.goIosPath) {
            return this.spawnFn(
                tools.goIosPath,
                ['forward', '--udid', udid, String(localPort), String(remotePort)],
                { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] }
            )
        }
        throw new IosEmulatorError(
            'emulator_helper_failed',
            'Neither `iproxy` nor `go-ios` is installed for iOS USB port forwarding. Install `libusbmuxd` (`brew install libusbmuxd`) or `go-ios`.'
        )
    }

    private spawnWdaRunner(
        tools: IosPhysicalToolProbe,
        udid: string
    ): { process: ChildProcess; source: IosPhysicalWdaSource } {
        if (
            (tools.wdaSource === 'env_xctestrun' || tools.wdaSource === 'cached_xctestrun') &&
            tools.wdaPath &&
            tools.xcodebuildAvailable
        ) {
            const child = this.spawnFn(
                'xcodebuild',
                [
                    'test-without-building',
                    '-xctestrun',
                    tools.wdaPath,
                    '-destination',
                    `id=${udid}`,
                ],
                { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] }
            )
            return { process: child, source: tools.wdaSource }
        }

        if (
            (tools.wdaSource === 'env_project' || tools.wdaSource === 'cached_project') &&
            tools.wdaPath &&
            tools.xcodebuildAvailable
        ) {
            const args = [
                'test',
                '-project',
                tools.wdaPath,
                '-scheme',
                'WebDriverAgentRunner',
                '-destination',
                `id=${udid}`,
                '-allowProvisioningUpdates',
            ]
            const teamId = this.env.HAPPY_WDA_TEAM_ID?.trim()
            if (teamId) {
                args.push(`DEVELOPMENT_TEAM=${teamId}`)
            }
            const child = this.spawnFn('xcodebuild', args, {
                env: this.env,
                stdio: ['ignore', 'pipe', 'pipe'],
            })
            return { process: child, source: tools.wdaSource }
        }

        if (tools.goIosAvailable && tools.goIosPath && tools.wdaBundleId) {
            const runnerBundleId =
                this.env.HAPPY_WDA_RUNNER_BUNDLE_ID?.trim() || tools.wdaBundleId
            const child = this.spawnFn(
                tools.goIosPath,
                [
                    'runwda',
                    '--udid',
                    udid,
                    '--bundleid',
                    tools.wdaBundleId,
                    '--testrunnerbundleid',
                    runnerBundleId,
                ],
                { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] }
            )
            return { process: child, source: 'env_bundle_id' }
        }

        throw new IosEmulatorError(
            'emulator_helper_failed',
            'WebDriverAgent is not configured on this Mac and is not currently running on the device. Run `happy emulator setup-wda` (or set `HAPPY_WDA_XCTESTRUN`, `HAPPY_WDA_PROJECT`, or `HAPPY_WDA_BUNDLE_ID`) and ensure Developer Mode is enabled on your iPhone/iPad.'
        )
    }

    /**
     * Starts USB port forwarding (`8100` & `9100`) and ensures WebDriverAgent is
     * reachable for the given physical iOS device.
     */
    async startForDevice(
        device: Pick<IosPhysicalDevice, 'udid' | 'coreDeviceId' | 'developerModeEnabled'>,
        options: { wdaReadyTimeoutMs?: number } = {}
    ): Promise<WdaRuntimeHandle> {
        if (this.hostPlatform !== 'darwin') {
            throw new IosEmulatorError(
                'emulator_not_macos',
                'iOS physical device runtime requires macOS.'
            )
        }

        const existing = this.runtimes.get(device.udid)
        if (existing) {
            const alive = await this.isDeviceRuntimeHealthy(device.udid)
            if (alive) {
                return existing.handle
            }
            await this.stopForDevice(device.udid)
        }

        const tools = await this.probeTools()
        const hasPortForwarder = tools.iproxyAvailable || tools.goIosAvailable
        const canDirectLaunchViaXcodebuild = tools.xcodebuildAvailable && tools.wdaConfigured
        if (!hasPortForwarder && !canDirectLaunchViaXcodebuild) {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                'Neither `iproxy` nor `go-ios` is installed for iOS USB port forwarding, and WebDriverAgent is not configured for Xcode direct launch. Install `libusbmuxd` (`brew install libusbmuxd`) or configure WebDriverAgent (`happy emulator setup-wda`).'
            )
        }

        let localWdaPort = 0
        let localMjpegPort = 0
        let localWdaBaseUrl: string | null = null
        let localStreamUrl: string | null = null

        const forwarders: ChildProcess[] = []
        let wdaProcess: ChildProcess | null = null

        const cleanupAll = async (): Promise<void> => {
            await terminateChildProcess(wdaProcess)
            await Promise.all(forwarders.map((proc) => terminateChildProcess(proc)))
        }

        try {
            if (hasPortForwarder) {
                localWdaPort = await this.allocatePort()
                localMjpegPort = await this.allocatePort()
                if (localMjpegPort === localWdaPort) {
                    localMjpegPort = await this.allocatePort()
                }

                localWdaBaseUrl = `http://127.0.0.1:${localWdaPort}`
                localStreamUrl = `http://127.0.0.1:${localMjpegPort}/stream.mjpeg`

                forwarders.push(
                    this.spawnPortForwarder(tools, device.udid, localWdaPort, WDA_REMOTE_REST_PORT)
                )
                forwarders.push(
                    this.spawnPortForwarder(
                        tools,
                        device.udid,
                        localMjpegPort,
                        WDA_REMOTE_MJPEG_PORT
                    )
                )

                // Allow port forwarder listeners a brief moment to bind locally.
                if (this.initialProbeDelayMs > 0) {
                    await this.delayFn(this.initialProbeDelayMs)
                }

                // Step 1: Reuse an already-running WDA instance with zero wait.
                if (await probeWdaStatusEndpoint(localWdaBaseUrl, this.fetchFn)) {
                    const handle: WdaRuntimeHandle = {
                        udid: device.udid,
                        ...(device.coreDeviceId ? { coreDeviceId: device.coreDeviceId } : {}),
                        localWdaPort,
                        localMjpegPort,
                        wdaBaseUrl: localWdaBaseUrl,
                        streamUrl: localStreamUrl,
                        wdaSource: 'running',
                        reusedExistingWda: true,
                    }
                    this.runtimes.set(device.udid, {
                        handle,
                        forwarders,
                        wdaProcess: null,
                        wdaExited: false,
                    })
                    return handle
                }
            }

            // Step 2: Check Developer Mode before attempting to launch WDA.
            if (device.developerModeEnabled === false) {
                throw new IosEmulatorError(
                    'emulator_helper_failed',
                    'Developer Mode is disabled on this iOS device. Enable Settings > Privacy & Security > Developer Mode, restart the device, then run `happy emulator setup-wda` or retry.'
                )
            }

            // Step 3: Spawn WDA runner (`xcodebuild` or `go-ios runwda`).
            const launched = this.spawnWdaRunner(tools, device.udid)
            wdaProcess = launched.process

            let runnerOutput = ''
            let detectedDirectWdaUrl: string | null = null
            let runnerExited = false
            let runnerExitCode: number | null = null
            let runnerSpawnError: Error | null = null

            const onRunnerOutput = (chunk: Buffer): void => {
                runnerOutput = appendCapped(runnerOutput, chunk)
                const parsedUrl = extractWdaServerUrl(runnerOutput)
                if (parsedUrl) {
                    detectedDirectWdaUrl = parsedUrl
                }
            }

            wdaProcess.stdout?.on('data', onRunnerOutput)
            wdaProcess.stderr?.on('data', onRunnerOutput)
            wdaProcess.on('error', (err: Error) => {
                runnerSpawnError = err
                runnerExited = true
            })
            wdaProcess.on('exit', (code) => {
                runnerExitCode = code
                runnerExited = true
            })

            const timeoutMs = options.wdaReadyTimeoutMs ?? this.wdaReadyTimeoutMs
            const deadline = Date.now() + timeoutMs
            let lockedDetectedAt: number | null = null

            while (Date.now() < deadline) {
                if (runnerSpawnError) {
                    throw new IosEmulatorError(
                        'emulator_helper_failed',
                        `Failed to launch WebDriverAgent runner: ${(runnerSpawnError as Error).message}`,
                        { cause: runnerSpawnError }
                    )
                }

                // Prefer USB loopback forwarding for lowest latency when available.
                if (
                    localWdaBaseUrl &&
                    localStreamUrl &&
                    (await probeWdaStatusEndpoint(localWdaBaseUrl, this.fetchFn))
                ) {
                    const handle: WdaRuntimeHandle = {
                        udid: device.udid,
                        ...(device.coreDeviceId ? { coreDeviceId: device.coreDeviceId } : {}),
                        localWdaPort,
                        localMjpegPort,
                        wdaBaseUrl: localWdaBaseUrl,
                        streamUrl: localStreamUrl,
                        wdaSource: launched.source,
                        reusedExistingWda: false,
                    }
                    const entry: ManagedDeviceRuntime = {
                        handle,
                        forwarders,
                        wdaProcess,
                        wdaExited: runnerExited,
                    }
                    wdaProcess.once('exit', () => {
                        entry.wdaExited = true
                    })
                    this.runtimes.set(device.udid, entry)
                    return handle
                }

                // Fallback / race with direct LAN URL reported by WDA (`ServerURLHere->...<-ServerURLHere`)
                // for Wi-Fi connected devices or hosts without `iproxy`.
                const directWdaUrl = extractWdaServerUrl(runnerOutput) ?? detectedDirectWdaUrl
                if (directWdaUrl && (await probeWdaStatusEndpoint(directWdaUrl, this.fetchFn))) {
                    const directStreamUrl = deriveWdaMjpegStreamUrl(directWdaUrl)
                    await Promise.all(forwarders.map((proc) => terminateChildProcess(proc)))
                    forwarders.length = 0

                    const handle: WdaRuntimeHandle = {
                        udid: device.udid,
                        ...(device.coreDeviceId ? { coreDeviceId: device.coreDeviceId } : {}),
                        localWdaPort: 0,
                        localMjpegPort: 0,
                        wdaBaseUrl: directWdaUrl,
                        streamUrl: directStreamUrl,
                        wdaSource: launched.source,
                        reusedExistingWda: false,
                    }
                    const entry: ManagedDeviceRuntime = {
                        handle,
                        forwarders: [],
                        wdaProcess,
                        wdaExited: runnerExited,
                    }
                    wdaProcess.once('exit', () => {
                        entry.wdaExited = true
                    })
                    this.runtimes.set(device.udid, entry)
                    return handle
                }

                if (runnerExited) {
                    throw classifyWdaLaunchError(
                        runnerOutput,
                        `WebDriverAgent runner exited prematurely with code ${runnerExitCode ?? 'unknown'} before /status became ready.`
                    )
                }

                if (DEVICE_LOCKED_RE.test(runnerOutput)) {
                    lockedDetectedAt ??= Date.now()
                    if (Date.now() - lockedDetectedAt >= DEVICE_LOCKED_FAIL_FAST_MS) {
                        throw classifyWdaLaunchError(
                            runnerOutput,
                            'The iOS device is locked. Unlock the iPhone/iPad screen and retry.'
                        )
                    }
                }

                await this.delayFn(this.pollIntervalMs)
            }

            const lastDirectWdaUrl = extractWdaServerUrl(runnerOutput) ?? detectedDirectWdaUrl
            const probedTargets = [
                ...(localWdaBaseUrl ? [`${localWdaBaseUrl}/status`] : []),
                ...(lastDirectWdaUrl ? [`${lastDirectWdaUrl}/status`] : []),
            ]
            const targetDesc = probedTargets.length > 0 ? probedTargets.join(' or ') : 'WDA /status'

            throw classifyWdaLaunchError(
                runnerOutput,
                `Timed out after ${timeoutMs}ms waiting for WebDriverAgent at ${targetDesc}. Ensure the device is unlocked, Developer Mode is enabled, and WebDriverAgent is properly signed (\`happy emulator setup-wda\`).`
            )
        } catch (error) {
            await cleanupAll()
            throw error
        }
    }

    async stopForDevice(udid: string): Promise<void> {
        const entry = this.runtimes.get(udid)
        if (!entry) {
            return
        }
        this.runtimes.delete(udid)
        await terminateChildProcess(entry.wdaProcess)
        await Promise.all(entry.forwarders.map((proc) => terminateChildProcess(proc)))
    }

    async dispose(): Promise<void> {
        const udids = Array.from(this.runtimes.keys())
        await Promise.all(udids.map((udid) => this.stopForDevice(udid)))
    }
}
