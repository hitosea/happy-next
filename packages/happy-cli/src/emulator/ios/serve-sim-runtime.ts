/**
 * Runtime resolution, process execution, session parsing, endpoint readiness,
 * and helper process cleanup for `serve-sim` (zero Electron dependencies).
 *
 * Wave 2 integration note:
 * Add `"serve-sim": "0.1.47"` to `optionalDependencies` in `packages/happy-cli/package.json`
 * so macOS installs receive `serve-sim` automatically while Linux/Windows installs remain unaffected.
 */

import { execFileSync } from 'node:child_process'
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { connect } from 'node:net'
import { homedir, platform as osPlatform, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { IOS_EMULATOR_MESSAGES, IosEmulatorError } from './errors'
import { defaultProcessRunner } from './process-runner'
import {
    DEFAULT_IOS_STREAM_QUALITY,
    type IosEmulatorSessionInfo,
    type IosStreamQualityPreset,
    type ProcessRunner,
} from './types'

const EXEC_TIMEOUT_MS = 90_000
const DEFAULT_READY_TIMEOUT_MS = 5_000
const CONNECT_TIMEOUT_MS = 500
const RETRY_DELAY_MS = 100
const MJPEG_STREAM_SUFFIX = '/stream.mjpeg'
const SERVE_SIM_DETACHED_HELPER_FLAG = '--exit-on-simulator-shutdown'

const MAC_OPEN_SHIM_DIR = join(tmpdir(), 'happy-serve-sim-open-shim')
const MAC_OPEN_SHIM_PATH = join(MAC_OPEN_SHIM_DIR, 'open')
const MAC_OPEN_SHIM = `#!/bin/sh
has_simulator_target=0
for arg in "$@"; do
  case "$arg" in
    Simulator|Simulator.app|com.apple.iphonesimulator|*Simulator.app*)
      has_simulator_target=1
      ;;
  esac
done
if [ "$has_simulator_target" = "1" ]; then
  # Launch Simulator.app in background without stealing focus (and avoid Xcode 27 Device Hub fallback).
  /usr/bin/open -gj -a Simulator 2>/dev/null
  exit 0
fi
exec /usr/bin/open "$@"
`

export interface ServeSimExecutable {
    command: string
    baseArgs: string[]
    source: 'override' | 'env' | 'optional-dependency' | 'path'
}

export interface ResolveServeSimOptions {
    serveSimPath?: string
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    materialize?: boolean
    materializerRootDir?: string
    runtimeVersion?: string
    resolvePackageJson?: () => string | null
}

export interface ServeSimRuntimeMaterializerOptions {
    bundledPackageDir: string
    targetRootDir: string
    version: string
    arch?: string
    clearQuarantine?: (dir: string) => void
}

export interface ServeSimHelperProcess {
    pid: number
    command: string
}

export interface ServeSimHelperLookupOptions {
    helperPid?: number
    includeOrphaned?: boolean
    platform?: NodeJS.Platform
    runner?: ProcessRunner
}

function defaultClearQuarantine(dir: string): void {
    if (process.platform !== 'darwin') {
        return
    }
    try {
        execFileSync('/usr/bin/xattr', ['-rd', 'com.apple.quarantine', dir], { timeout: 30_000 })
    } catch {
        // Not all installs carry a quarantine xattr; ignore errors from xattr.
    }
}

function pruneStaleServeSimRuntimes(targetRootDir: string, keepKey: string): void {
    let entries: string[]
    try {
        entries = readdirSync(targetRootDir)
    } catch {
        return
    }
    for (const entryName of entries) {
        if (entryName === keepKey) {
            continue
        }
        try {
            rmSync(join(targetRootDir, entryName), { recursive: true, force: true })
        } catch {
            // Best-effort cleanup.
        }
    }
}

function readDependencyNames(packageDir: string): string[] {
    try {
        const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as unknown
        if (!manifest || typeof manifest !== 'object' || !('dependencies' in manifest)) {
            return []
        }
        const { dependencies } = manifest as { dependencies?: unknown }
        return dependencies && typeof dependencies === 'object' ? Object.keys(dependencies) : []
    } catch {
        return []
    }
}

function bundledDependencyLinks(
    bundledPackageDir: string,
    runtimeNodeModulesDir: string
): { linkPath: string; targetPath: string }[] {
    const bundledNodeModulesDir = dirname(realpathSync(bundledPackageDir))
    return readDependencyNames(bundledPackageDir)
        .map((name) => ({
            linkPath: join(runtimeNodeModulesDir, name),
            targetPath: join(bundledNodeModulesDir, name),
        }))
        .filter(({ targetPath }) => existsSync(targetPath))
}

function isMaterializedRuntimeCurrent(bundledPackageDir: string, versionDir: string): boolean {
    const nodeModulesDir = join(versionDir, 'node_modules')
    if (!existsSync(join(nodeModulesDir, 'serve-sim', 'dist', 'serve-sim.js'))) {
        return false
    }
    try {
        return bundledDependencyLinks(bundledPackageDir, nodeModulesDir).every(
            ({ linkPath, targetPath }) => realpathSync(linkPath) === realpathSync(targetPath)
        )
    } catch {
        return false
    }
}

/**
 * Copies `serve-sim` into an unquarantined cache directory on macOS so Gatekeeper
 * accepts injected simulator helper dylibs.
 */
export function materializeServeSimRuntime(
    options: ServeSimRuntimeMaterializerOptions
): string | null {
    const { bundledPackageDir, targetRootDir, version } = options
    const arch = options.arch ?? process.arch
    const runtimeKey = `${version}-${arch}`
    const clearQuarantine = options.clearQuarantine ?? defaultClearQuarantine
    const targetDir = join(targetRootDir, runtimeKey)
    const packageDir = join(targetDir, 'node_modules', 'serve-sim')

    if (isMaterializedRuntimeCurrent(bundledPackageDir, targetDir)) {
        return packageDir
    }

    const stagingDir = join(targetRootDir, `.staging-${runtimeKey}-${process.pid}`)
    const stagingNodeModulesDir = join(stagingDir, 'node_modules')

    try {
        mkdirSync(targetRootDir, { recursive: true })
        pruneStaleServeSimRuntimes(targetRootDir, runtimeKey)
        rmSync(stagingDir, { recursive: true, force: true })
        rmSync(targetDir, { recursive: true, force: true })

        const stagingPackageDir = join(stagingNodeModulesDir, 'serve-sim')
        cpSync(realpathSync(bundledPackageDir), stagingPackageDir, { recursive: true })
        clearQuarantine(stagingPackageDir)

        for (const { linkPath, targetPath } of bundledDependencyLinks(
            bundledPackageDir,
            stagingNodeModulesDir
        )) {
            mkdirSync(dirname(linkPath), { recursive: true })
            symlinkSync(targetPath, linkPath, 'junction')
        }

        try {
            renameSync(stagingDir, targetDir)
        } catch (error) {
            if (!isMaterializedRuntimeCurrent(bundledPackageDir, targetDir)) {
                throw error
            }
        }
        return isMaterializedRuntimeCurrent(bundledPackageDir, targetDir) ? packageDir : null
    } catch {
        return null
    } finally {
        rmSync(stagingDir, { recursive: true, force: true })
    }
}

function defaultResolveServeSimPackageJson(): string | null {
    // 1. Try resolving an explicitly exported subpath (`serve-sim@0.1.47` defines `exports`
    //    without `./package.json`, so `req.resolve('serve-sim/package.json')` throws
    //    ERR_PACKAGE_PATH_NOT_EXPORTED).
    try {
        const req = createRequire(import.meta.url)
        try {
            return req.resolve('serve-sim/package.json')
        } catch {
            // Fall through to exported subpath & ancestor walk.
        }
        try {
            const middlewarePath = req.resolve('serve-sim/middleware')
            const pkgCandidate = join(dirname(dirname(middlewarePath)), 'package.json')
            if (existsSync(pkgCandidate)) {
                return pkgCandidate
            }
        } catch {
            // Fall through to ancestor node_modules walk.
        }
    } catch {
        // Ignore createRequire failure in unusual runtimes.
    }

    // 2. Walk ancestor directories looking for `node_modules/serve-sim/package.json`
    //    (works cleanly for globally installed `happy-next-cli` and monorepo layouts).
    try {
        let dir = dirname(fileURLToPath(import.meta.url))
        for (let i = 0; i < 8; i++) {
            const candidate = join(dir, 'node_modules', 'serve-sim', 'package.json')
            if (existsSync(candidate)) {
                return candidate
            }
            const parent = dirname(dir)
            if (parent === dir) break
            dir = parent
        }
    } catch {
        // Ignore URL conversion failure.
    }

    return null
}

function resolveServeSimEntryFromPackageDir(packageDir: string): string | null {
    const distEntry = join(packageDir, 'dist', 'serve-sim.js')
    if (existsSync(distEntry)) {
        return distEntry
    }
    try {
        const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
            bin?: string | Record<string, string>
        }
        const binPath =
            typeof pkg.bin === 'string'
                ? pkg.bin
                : pkg.bin && typeof pkg.bin === 'object'
                  ? pkg.bin['serve-sim'] ?? Object.values(pkg.bin)[0]
                  : undefined
        if (binPath) {
            const candidate = join(packageDir, binPath)
            if (existsSync(candidate)) {
                return candidate
            }
        }
    } catch {
        // Ignore malformed package.json.
    }
    return null
}

function readPackageVersion(packageDir: string): string {
    try {
        const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
            version?: unknown
        }
        if (typeof pkg.version === 'string' && pkg.version) {
            return pkg.version
        }
    } catch {
        // Fall through.
    }
    return 'unknown'
}

function isJsEntrypoint(filePath: string): boolean {
    return /\.(?:c|m)?js$/i.test(filePath)
}

/**
 * Resolves the `serve-sim` executable for Node.js CLI without any Electron dependency.
 *
 * Resolution order:
 * 1. Explicit `options.serveSimPath`
 * 2. Environment variable `HAPPY_SERVE_SIM_BIN` or `SERVE_SIM_BIN`
 * 3. Optional npm dependency `serve-sim` resolved dynamically via `createRequire`
 * 4. `serve-sim` on `PATH`
 */
export function resolveServeSimExecutable(options: ResolveServeSimOptions = {}): ServeSimExecutable {
    const env = options.env ?? process.env
    const currentPlatform = options.platform ?? osPlatform()

    const explicitPath = options.serveSimPath?.trim()
    if (explicitPath) {
        return isJsEntrypoint(explicitPath)
            ? { command: process.execPath, baseArgs: [explicitPath], source: 'override' }
            : { command: explicitPath, baseArgs: [], source: 'override' }
    }

    const envPath = (env.HAPPY_SERVE_SIM_BIN ?? env.SERVE_SIM_BIN)?.trim()
    if (envPath) {
        return isJsEntrypoint(envPath)
            ? { command: process.execPath, baseArgs: [envPath], source: 'env' }
            : { command: envPath, baseArgs: [], source: 'env' }
    }

    const resolvePkg = options.resolvePackageJson ?? defaultResolveServeSimPackageJson
    const pkgJsonPath = resolvePkg()
    if (pkgJsonPath) {
        const packageDir = dirname(pkgJsonPath)
        const entry = resolveServeSimEntryFromPackageDir(packageDir)
        if (entry) {
            if (currentPlatform === 'darwin' && options.materialize !== false) {
                const version = options.runtimeVersion ?? readPackageVersion(packageDir)
                const targetRootDir =
                    options.materializerRootDir ?? join(homedir(), '.happy', 'cache', 'serve-sim-runtime')
                const materializedDir = materializeServeSimRuntime({
                    bundledPackageDir: packageDir,
                    targetRootDir,
                    version,
                })
                if (materializedDir) {
                    const materializedEntry = resolveServeSimEntryFromPackageDir(materializedDir)
                    if (materializedEntry) {
                        return {
                            command: process.execPath,
                            baseArgs: [materializedEntry],
                            source: 'optional-dependency',
                        }
                    }
                }
            }
            return {
                command: process.execPath,
                baseArgs: [entry],
                source: 'optional-dependency',
            }
        }
    }

    return { command: 'serve-sim', baseArgs: [], source: 'path' }
}

function ensureMacOpenShim(currentPlatform: NodeJS.Platform = osPlatform()): string | null {
    if (currentPlatform !== 'darwin') {
        return null
    }
    try {
        mkdirSync(MAC_OPEN_SHIM_DIR, { recursive: true })
        const current = existsSync(MAC_OPEN_SHIM_PATH)
            ? readFileSync(MAC_OPEN_SHIM_PATH, 'utf8')
            : ''
        if (current !== MAC_OPEN_SHIM) {
            writeFileSync(MAC_OPEN_SHIM_PATH, MAC_OPEN_SHIM, { mode: 0o755 })
        }
        chmodSync(MAC_OPEN_SHIM_PATH, 0o755)
        return MAC_OPEN_SHIM_DIR
    } catch {
        return null
    }
}

export function buildServeSimEnv(
    baseEnv: NodeJS.ProcessEnv = process.env,
    currentPlatform: NodeJS.Platform = osPlatform()
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv }
    const openShimDir = ensureMacOpenShim(currentPlatform)
    if (openShimDir) {
        env.PATH = `${openShimDir}${delimiter}${env.PATH ?? ''}`
    }
    return env
}

/**
 * `--kill [device]` has an optional value in `serve-sim`; passing `--kill=${udid}`
 * prevents a detached udid from being dropped (which would kill every stream).
 */
export function serveSimKillArgs(udid: string): string[] {
    return [`--kill=${udid}`, '-q']
}

export function parseServeSimCommandArgs(input: string): string[] {
    const args: string[] = []
    let current = ''
    let inDouble = false
    let inSingle = false

    for (let index = 0; index < input.length; index += 1) {
        const char = input[index]
        if (char === '"' && !inSingle) {
            inDouble = !inDouble
        } else if (char === "'" && !inDouble) {
            inSingle = !inSingle
        } else if (char === ' ' && !inDouble && !inSingle) {
            if (current) {
                args.push(current)
                current = ''
            }
        } else {
            current += char
        }
    }
    if (current) {
        args.push(current)
    }
    return args
}

export function stripEmulatorTargetArgs(args: string[]): string[] {
    const stripped: string[] = []
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]
        if (arg === '--device' || arg === '-d' || arg === '--emulator' || arg === '--worktree') {
            index += 1
            continue
        }
        if (
            arg.startsWith('--device=') ||
            arg.startsWith('-d=') ||
            arg.startsWith('--emulator=') ||
            arg.startsWith('--worktree=')
        ) {
            continue
        }
        stripped.push(arg)
    }
    return stripped
}

export function serveSimFailureMessage(output: string): string {
    const thrown = /^\w*Error: [\s\S]*?(?=^\s+at |^Node\.js v)/m.exec(output)
    return thrown?.[0].trim() || output.trim() || 'serve-sim command failed'
}

export async function execServeSimCommand(
    executable: ServeSimExecutable,
    args: string[],
    options?: {
        json?: boolean
        timeoutMs?: number
        runner?: ProcessRunner
        platform?: NodeJS.Platform
        env?: NodeJS.ProcessEnv
    }
): Promise<unknown> {
    const timeoutMs = options?.timeoutMs ?? EXEC_TIMEOUT_MS
    const runner = options?.runner ?? defaultProcessRunner
    const finalArgs = [...args]
    if (options?.json && !finalArgs.includes('-q') && !finalArgs.includes('--quiet')) {
        finalArgs.push('-q')
    }

    let result
    try {
        result = await runner({
            program: executable.command,
            args: [...executable.baseArgs, ...finalArgs],
            env: buildServeSimEnv(options?.env, options?.platform),
            maxOutputBytes: 10 * 1024 * 1024,
            timeoutMs,
        })
    } catch (error) {
        const err = error as NodeJS.ErrnoException
        if (err?.code === 'ENOENT') {
            throw new IosEmulatorError(
                'emulator_serve_sim_unavailable',
                IOS_EMULATOR_MESSAGES.serveSimUnavailable,
                { cause: error }
            )
        }
        throw new IosEmulatorError(
            'emulator_error',
            error instanceof Error ? error.message : 'serve-sim command failed',
            { cause: error }
        )
    }

    if (result.code !== 0 || result.timedOut) {
        const message = serveSimFailureMessage(result.stdout || result.stderr)
        if (/^no serve-sim server/im.test(message)) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS simulator serve-sim session — start a session first.'
            )
        }
        throw new IosEmulatorError('emulator_error', message)
    }

    if (options?.json) {
        try {
            return JSON.parse(result.stdout)
        } catch {
            return result.stdout.trim()
        }
    }
    return result.stdout.trim()
}

function streamUrlFromServeSimUrl(url: string): string {
    return url.endsWith(MJPEG_STREAM_SUFFIX)
        ? url
        : `${url.replace(/\/$/, '')}${MJPEG_STREAM_SUFFIX}`
}

export function deriveAxUrlFromStreamUrl(streamUrl: string | undefined): string | undefined {
    if (!streamUrl) {
        return undefined
    }
    try {
        const parsed = new URL(streamUrl)
        if (!parsed.pathname.endsWith(MJPEG_STREAM_SUFFIX)) {
            return undefined
        }
        parsed.pathname = `${parsed.pathname.slice(0, -MJPEG_STREAM_SUFFIX.length)}/ax`
        parsed.search = ''
        parsed.hash = ''
        return parsed.toString()
    } catch {
        if (!streamUrl.endsWith(MJPEG_STREAM_SUFFIX)) {
            return undefined
        }
        return `${streamUrl.slice(0, -MJPEG_STREAM_SUFFIX.length)}/ax`
    }
}

export function readServeSimStateFile(
    udid: string,
    stateDir: string = join(tmpdir(), 'serve-sim')
): { pid?: number; url?: string; streamUrl?: string; wsUrl?: string; axUrl?: string } | null {
    const statePath = join(stateDir, `server-${udid}.json`)
    if (!existsSync(statePath)) {
        return null
    }
    try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
        return {
            ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
            ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
            ...(typeof parsed.streamUrl === 'string' ? { streamUrl: parsed.streamUrl } : {}),
            ...(typeof parsed.wsUrl === 'string' ? { wsUrl: parsed.wsUrl } : {}),
            ...(typeof parsed.axUrl === 'string' ? { axUrl: parsed.axUrl } : {}),
        }
    } catch {
        return null
    }
}

export function parseServeSimDetachedSession(
    raw: unknown,
    udid: string,
    quality: IosStreamQualityPreset = DEFAULT_IOS_STREAM_QUALITY,
    stateDir?: string
): IosEmulatorSessionInfo {
    if (!raw || typeof raw !== 'object') {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            IOS_EMULATOR_MESSAGES.serveSimNoEndpoints
        )
    }
    const json = raw as Record<string, unknown>
    const resolvedUdid = typeof json.device === 'string' && json.device ? json.device : udid
    const wsUrl = typeof json.wsUrl === 'string' ? json.wsUrl : ''
    const streamUrl =
        typeof json.streamUrl === 'string'
            ? json.streamUrl
            : typeof json.url === 'string'
              ? streamUrlFromServeSimUrl(json.url)
              : ''

    if (!streamUrl || !wsUrl) {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            IOS_EMULATOR_MESSAGES.serveSimNoEndpoints
        )
    }

    const axUrl =
        typeof json.axUrl === 'string' ? json.axUrl : deriveAxUrlFromStreamUrl(streamUrl)

    const state = readServeSimStateFile(resolvedUdid, stateDir)
    const helperPid =
        typeof json.pid === 'number' ? json.pid : typeof state?.pid === 'number' ? state.pid : undefined

    return {
        deviceId: resolvedUdid,
        udid: resolvedUdid,
        wsUrl,
        streamUrl,
        ...(axUrl ? { axUrl } : {}),
        ...(helperPid !== undefined ? { helperPid } : {}),
        streamCodec: 'mjpeg',
        quality,
    }
}

interface TcpEndpoint {
    host: string
    port: number
}

function parseTcpEndpoint(endpoint: string): TcpEndpoint | null {
    try {
        const url = new URL(endpoint)
        const fallbackPort = url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80
        const port = url.port ? Number(url.port) : fallbackPort
        if (!url.hostname || !Number.isFinite(port)) {
            return null
        }
        return { host: url.hostname, port }
    } catch {
        return null
    }
}

function canConnectToEndpoint(endpoint: TcpEndpoint): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connect({ host: endpoint.host, port: endpoint.port })
        socket.unref()
        let settled = false
        const finish = (ready: boolean): void => {
            if (settled) {
                return
            }
            settled = true
            socket.removeAllListeners()
            socket.destroy()
            resolve(ready)
        }
        socket.setTimeout(CONNECT_TIMEOUT_MS, () => finish(false))
        socket.once('connect', () => finish(true))
        socket.once('error', () => finish(false))
    })
}

export async function waitForServeSimEndpointReady(
    endpoint: string,
    timeoutMs = DEFAULT_READY_TIMEOUT_MS
): Promise<boolean> {
    const target = parseTcpEndpoint(endpoint)
    if (!target) {
        return false
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() <= deadline) {
        if (await canConnectToEndpoint(target)) {
            return true
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
            return false
        }
        await delay(Math.min(RETRY_DELAY_MS, remaining))
    }
    return false
}

function commandContainsToken(command: string, token: string): boolean {
    if (!token) {
        return false
    }
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(?:^|[\\s="'])${escaped}(?:$|[\\s="'])`)
    return re.test(command)
}

function isServeSimHelperCommand(command: string): boolean {
    if (/(^|\/)serve-sim-bin(?:\s|$)/.test(command)) {
        return true
    }
    return (
        commandContainsToken(command, SERVE_SIM_DETACHED_HELPER_FLAG) &&
        /(^|\/)serve-sim(?:\.js)?\s/.test(command)
    )
}

export function parseServeSimHelperProcesses(psOutput: string): ServeSimHelperProcess[] {
    const helpers: ServeSimHelperProcess[] = []
    for (const rawLine of psOutput.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) {
            continue
        }
        const match = /^(\d+)\s+(.+)$/.exec(line)
        if (!match) {
            continue
        }
        const pid = Number(match[1])
        const command = match[2] ?? ''
        if (!Number.isInteger(pid) || !isServeSimHelperCommand(command)) {
            continue
        }
        helpers.push({ pid, command })
    }
    return helpers
}

export async function listServeSimHelperProcessesForDevice(
    deviceUdid: string,
    options: ServeSimHelperLookupOptions = {}
): Promise<ServeSimHelperProcess[]> {
    if ((options.platform ?? osPlatform()) !== 'darwin') {
        return []
    }
    const args =
        options.includeOrphaned === true
            ? ['-axo', 'pid=,command=']
            : options.helperPid !== undefined
              ? ['-p', String(options.helperPid), '-o', 'pid=,command=']
              : null
    if (!args) {
        return []
    }

    const runner = options.runner ?? defaultProcessRunner
    const result = await runner({
        program: 'ps',
        args,
        timeoutMs: 5_000,
    })

    // `ps -p` exits 1 silently when the PID is already gone.
    if (
        result.code !== 0 &&
        !(result.code === 1 && result.stdout.length === 0 && result.stderr.length === 0)
    ) {
        throw new IosEmulatorError('emulator_error', result.stderr.trim() || 'ps command failed.')
    }

    return parseServeSimHelperProcesses(result.stdout).filter((helper) =>
        commandContainsToken(helper.command, deviceUdid)
    )
}

export async function killServeSimHelperProcessesForDevice(
    deviceUdid: string,
    options: ServeSimHelperLookupOptions = {}
): Promise<void> {
    const helperPids = (await listServeSimHelperProcessesForDevice(deviceUdid, options)).map(
        (helper) => helper.pid
    )
    for (const pid of new Set(helperPids)) {
        try {
            process.kill(pid, 'SIGTERM')
        } catch {
            // Best-effort cleanup; serve-sim --kill remains primary.
        }
    }
}
