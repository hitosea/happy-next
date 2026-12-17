import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { homedir as osHomedir } from 'node:os'
import { dirname, join } from 'node:path'
import { AndroidEmulatorError, errorMessage } from './errors'

// Pinned scrcpy-server version; protocol framing and CLI args are coupled to this version.
export const SCRCPY_SERVER_VERSION = '2.4'
export const SCRCPY_SERVER_ENV_VAR = 'HAPPY_SCRCPY_SERVER_PATH'

const DOWNLOAD_URL = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_SERVER_VERSION}/scrcpy-server-v${SCRCPY_SERVER_VERSION}`
const MIN_VALID_BYTES = 10_000
const DOWNLOAD_DEADLINE_MS = 60_000
const MAX_REDIRECTS = 5

export type ScrcpyServerPathOptions = {
  env?: NodeJS.ProcessEnv
  dataDir?: string
  homedir?: string
}

export type EnsureScrcpyServerOptions = ScrcpyServerPathOptions & {
  fetchImpl?: typeof fetch
  downloadUrl?: string
  timeoutMs?: number
}

function expandTilde(filePath: string, home: string): string {
  if (filePath === '~') {
    return home
  }
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return join(home, filePath.slice(2))
  }
  return filePath
}

export function resolveHappyDataDir(options: ScrcpyServerPathOptions = {}): string {
  const home = options.homedir ?? osHomedir()
  if (options.dataDir) {
    return expandTilde(options.dataDir, home)
  }
  const env = options.env ?? process.env
  if (env.HAPPY_HOME_DIR?.trim()) {
    return expandTilde(env.HAPPY_HOME_DIR.trim(), home)
  }
  return join(home, '.happy-next')
}

export function scrcpyServerEnvOverride(options: ScrcpyServerPathOptions = {}): string | null {
  const env = options.env ?? process.env
  const raw = env[SCRCPY_SERVER_ENV_VAR]?.trim()
  if (!raw) {
    return null
  }
  const home = options.homedir ?? osHomedir()
  return expandTilde(raw, home)
}

export function scrcpyServerJarPath(options: ScrcpyServerPathOptions = {}): string {
  const override = scrcpyServerEnvOverride(options)
  if (override) {
    return override
  }
  return join(
    resolveHappyDataDir(options),
    'emulator',
    'scrcpy',
    `scrcpy-server-v${SCRCPY_SERVER_VERSION}.jar`
  )
}

export function isScrcpyServerJarReady(options: ScrcpyServerPathOptions = {}): boolean {
  try {
    const override = scrcpyServerEnvOverride(options)
    const path = override ?? scrcpyServerJarPath(options)
    if (!existsSync(path)) {
      return false
    }
    const size = statSync(path).size
    return override ? size > 0 : size >= MIN_VALID_BYTES
  } catch {
    return false
  }
}

const inFlightDownloads = new Map<string, Promise<string>>()

export async function ensureScrcpyServerJar(
  options: EnsureScrcpyServerOptions = {}
): Promise<string> {
  const override = scrcpyServerEnvOverride(options)
  if (override) {
    if (!existsSync(override)) {
      throw new AndroidEmulatorError(
        'emulator_helper_failed',
        `${SCRCPY_SERVER_ENV_VAR} points to a missing file: ${override}`
      )
    }
    const stats = statSync(override)
    if (!stats.isFile() || stats.size === 0) {
      throw new AndroidEmulatorError(
        'emulator_helper_failed',
        `${SCRCPY_SERVER_ENV_VAR} must point to a non-empty scrcpy-server jar: ${override}`
      )
    }
    return override
  }

  const destPath = scrcpyServerJarPath(options)
  if (isScrcpyServerJarReady(options)) {
    return destPath
  }

  const existing = inFlightDownloads.get(destPath)
  if (existing) {
    return existing
  }

  const download = downloadScrcpyServerJar(destPath, {
    fetchImpl: options.fetchImpl ?? fetch,
    downloadUrl: options.downloadUrl ?? DOWNLOAD_URL,
    timeoutMs: options.timeoutMs ?? DOWNLOAD_DEADLINE_MS
  }).finally(() => {
    inFlightDownloads.delete(destPath)
  })
  inFlightDownloads.set(destPath, download)
  return download
}

async function downloadScrcpyServerJar(
  destPath: string,
  options: { fetchImpl: typeof fetch; downloadUrl: string; timeoutMs: number }
): Promise<string> {
  mkdirSync(dirname(destPath), { recursive: true })
  const tempPath = `${destPath}.${process.pid}.download`
  const signal = AbortSignal.timeout(options.timeoutMs)
  try {
    const bytes = await fetchScrcpyServerBytes(options.downloadUrl, options.fetchImpl, signal)
    if (bytes.byteLength < MIN_VALID_BYTES) {
      throw new AndroidEmulatorError(
        'emulator_helper_failed',
        `Downloaded scrcpy-server jar is unexpectedly small (${bytes.byteLength} bytes).`
      )
    }
    await writeFile(tempPath, bytes)
    renameSync(tempPath, destPath)
    return destPath
  } catch (error) {
    if (error instanceof AndroidEmulatorError) {
      throw error
    }
    throw new AndroidEmulatorError(
      'emulator_helper_failed',
      `Failed to download scrcpy-server v${SCRCPY_SERVER_VERSION}: ${errorMessage(error)}`,
      { cause: error }
    )
  } finally {
    rmSync(tempPath, { force: true })
  }
}

async function cancelUnreadBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Ignore cancellation failures on already-closed bodies.
  }
}

async function fetchScrcpyServerBytes(
  url: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  redirects = 0
): Promise<Uint8Array> {
  const response = await fetchImpl(url, { redirect: 'manual', signal })
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    await cancelUnreadBody(response)
    if (!location) {
      throw new Error(`HTTP ${response.status} without a Location header`)
    }
    const next = new URL(location, url)
    if (next.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS redirect to ${next.protocol}`)
    }
    if (redirects >= MAX_REDIRECTS) {
      throw new Error('Too many redirects while downloading scrcpy-server')
    }
    return fetchScrcpyServerBytes(next.toString(), fetchImpl, signal, redirects + 1)
  }
  if (response.status !== 200) {
    await cancelUnreadBody(response)
    throw new Error(`HTTP ${response.status}`)
  }
  return new Uint8Array(await response.arrayBuffer())
}
