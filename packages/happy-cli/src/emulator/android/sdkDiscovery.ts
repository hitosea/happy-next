import { accessSync, constants, existsSync } from 'node:fs'
import { homedir as osHomedir, platform as osPlatform } from 'node:os'
import { delimiter, join } from 'node:path'
import { AndroidEmulatorError } from './errors'

export type AndroidSdkPaths = {
  /** Null when only a standalone `adb` (e.g. distro `android-tools`) was found. */
  sdkRoot: string | null
  adb: string
  /** Null without the SDK `emulator` package: physical devices work, AVDs are unavailable. */
  emulator: string | null
}

export type DiscoverAndroidSdkOptions = {
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  homedir: string
  exists: (path: string) => boolean
  findExecutableOnPath: (command: string) => string | null
}

export function isRunnableFile(filePath: string, platform: NodeJS.Platform = osPlatform()): boolean {
  try {
    if (!existsSync(filePath)) {
      return false
    }
    if (platform === 'win32') {
      accessSync(filePath, constants.F_OK)
      return true
    }
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findExecutableOnPath(
  command: string,
  options: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    exists?: (filePath: string) => boolean
  } = {}
): string | null {
  const plat = options.platform ?? osPlatform()
  const env = options.env ?? process.env
  const pathEnv = env.PATH ?? env.Path ?? ''
  if (!pathEnv) {
    return null
  }
  const pathDelim = plat === 'win32' ? ';' : delimiter
  const names =
    plat === 'win32' ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, command] : [command]
  const check = options.exists ?? ((p: string) => isRunnableFile(p, plat))

  for (const rawEntry of pathEnv.split(pathDelim)) {
    const entry =
      plat === 'win32' ? rawEntry.trim().replace(/^"(.*)"$/, '$1').trim() : rawEntry.trim()
    if (!entry) {
      continue
    }
    for (const name of names) {
      const candidate = join(entry, name)
      if (check(candidate)) {
        return candidate
      }
    }
  }
  return null
}

export function discoverAndroidSdk(options: DiscoverAndroidSdkOptions): AndroidSdkPaths | null {
  const { env, platform, homedir, exists, findExecutableOnPath: findOnPath } = options
  const win32 = platform === 'win32'

  const rootsWithAdb = candidateSdkRoots(env, platform, homedir)
    .map((sdkRoot) => resolveToolPaths(sdkRoot, win32))
    .filter((paths) => exists(paths.adb))

  // Prefer a full SDK so AVDs stay available when an adb-only root comes first.
  const full = rootsWithAdb.find((paths) => paths.emulator && exists(paths.emulator))
  if (full) {
    return full
  }
  if (rootsWithAdb[0]) {
    const fallbackEmulator = findOnPath('emulator')
    return { ...rootsWithAdb[0], emulator: fallbackEmulator }
  }
  const adb = findOnPath('adb')
  if (!adb) {
    return null
  }
  const emulator = findOnPath('emulator')
  return { sdkRoot: null, adb, emulator }
}

function candidateSdkRoots(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homedir: string
): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  const pushUnique = (value?: string): void => {
    const trimmed = value?.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      roots.push(trimmed)
    }
  }
  pushUnique(env.ANDROID_HOME)
  pushUnique(env.ANDROID_SDK_ROOT)
  pushUnique(defaultSdkRoot(env, platform, homedir))
  return roots
}

function defaultSdkRoot(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homedir: string
): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? join(homedir, 'AppData', 'Local')
    return join(localAppData, 'Android', 'Sdk')
  }
  if (platform === 'darwin') {
    return join(homedir, 'Library', 'Android', 'sdk')
  }
  return join(homedir, 'Android', 'Sdk')
}

function resolveToolPaths(sdkRoot: string, win32: boolean): AndroidSdkPaths {
  return {
    sdkRoot,
    adb: join(sdkRoot, 'platform-tools', win32 ? 'adb.exe' : 'adb'),
    emulator: join(sdkRoot, 'emulator', win32 ? 'emulator.exe' : 'emulator')
  }
}

export function discoverAndroidSdkFromHost(configuredSdkPath?: string | null): AndroidSdkPaths | null {
  const trimmed = configuredSdkPath?.trim()
  const env = trimmed ? { ...process.env, ANDROID_HOME: trimmed } : process.env
  const plat = osPlatform()
  try {
    return discoverAndroidSdk({
      env,
      platform: plat,
      homedir: osHomedir(),
      exists: existsSync,
      findExecutableOnPath: (cmd) => findExecutableOnPath(cmd, { env, platform: plat })
    })
  } catch {
    return null
  }
}

/**
 * Resolves Android SDK tool paths dynamically per call unless explicitly injected.
 */
export class AndroidSdkState {
  private configuredSdkPath: string | null

  constructor(
    private readonly injected: boolean,
    private readonly injectedSdk: AndroidSdkPaths | null,
    configuredSdkPath: string | null = null
  ) {
    this.configuredSdkPath = configuredSdkPath?.trim() || null
  }

  setConfiguredSdkPath(path: string | null): void {
    this.configuredSdkPath = path?.trim() || null
  }

  resolve(): AndroidSdkPaths | null {
    return this.injected ? this.injectedSdk : discoverAndroidSdkFromHost(this.configuredSdkPath)
  }

  require(): AndroidSdkPaths {
    const sdk = this.resolve()
    if (!sdk) {
      throw new AndroidEmulatorError(
        'emulator_sdk_missing',
        'Android SDK / adb not found. Set ANDROID_HOME or install Android platform-tools on PATH.'
      )
    }
    return sdk
  }
}
