import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AndroidEmulatorError } from './errors'
import {
  SCRCPY_SERVER_ENV_VAR,
  SCRCPY_SERVER_VERSION,
  ensureScrcpyServerJar,
  isScrcpyServerJarReady,
  scrcpyServerJarPath
} from './scrcpyServerDownload'
import {
  AndroidSdkState,
  discoverAndroidSdk,
  findExecutableOnPath
} from './sdkDiscovery'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'happy-android-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('discoverAndroidSdk', () => {
  it('prefers a full SDK (with emulator) over an adb-only root listed first', () => {
    const existing = new Set([
      '/adb-only/platform-tools/adb',
      '/full-sdk/platform-tools/adb',
      '/full-sdk/emulator/emulator'
    ])
    const found = discoverAndroidSdk({
      env: { ANDROID_HOME: '/adb-only', ANDROID_SDK_ROOT: '/full-sdk' },
      platform: 'linux',
      homedir: '/home/tester',
      exists: (p) => existing.has(p),
      findExecutableOnPath: () => null
    })

    expect(found).toEqual({
      sdkRoot: '/full-sdk',
      adb: '/full-sdk/platform-tools/adb',
      emulator: '/full-sdk/emulator/emulator'
    })
  })

  it('uses platform default SDK root on macOS and Windows', () => {
    const macExisting = new Set([
      '/Users/dev/Library/Android/sdk/platform-tools/adb',
      '/Users/dev/Library/Android/sdk/emulator/emulator'
    ])
    expect(
      discoverAndroidSdk({
        env: {},
        platform: 'darwin',
        homedir: '/Users/dev',
        exists: (p) => macExisting.has(p),
        findExecutableOnPath: () => null
      })
    ).toEqual({
      sdkRoot: '/Users/dev/Library/Android/sdk',
      adb: '/Users/dev/Library/Android/sdk/platform-tools/adb',
      emulator: '/Users/dev/Library/Android/sdk/emulator/emulator'
    })

    const winRoot = join('C:\\Users\\dev\\AppData\\Local', 'Android', 'Sdk')
    const winAdb = join(winRoot, 'platform-tools', 'adb.exe')
    const winEmu = join(winRoot, 'emulator', 'emulator.exe')
    const winExisting = new Set([winAdb, winEmu])
    expect(
      discoverAndroidSdk({
        env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
        platform: 'win32',
        homedir: 'C:\\Users\\dev',
        exists: (p) => winExisting.has(p),
        findExecutableOnPath: () => null
      })
    ).toEqual({
      sdkRoot: winRoot,
      adb: winAdb,
      emulator: winEmu
    })
  })

  it('falls back to standalone adb on PATH when no SDK root exists', () => {
    const found = discoverAndroidSdk({
      env: {},
      platform: 'linux',
      homedir: '/home/dev',
      exists: () => false,
      findExecutableOnPath: (cmd) => (cmd === 'adb' ? '/usr/bin/adb' : null)
    })

    expect(found).toEqual({
      sdkRoot: null,
      adb: '/usr/bin/adb',
      emulator: null
    })
  })

  it('returns null when neither SDK nor adb on PATH exists', () => {
    const found = discoverAndroidSdk({
      env: {},
      platform: 'linux',
      homedir: '/home/dev',
      exists: () => false,
      findExecutableOnPath: () => null
    })
    expect(found).toBeNull()
  })
})

describe('findExecutableOnPath', () => {
  it('resolves POSIX PATH entries in order', () => {
    const found = findExecutableOnPath('adb', {
      env: { PATH: '/first/bin:/second/bin' },
      platform: 'linux',
      exists: (p) => p === '/second/bin/adb'
    })
    expect(found).toBe('/second/bin/adb')
  })

  it('unquotes Windows PATH entries and checks .exe extensions', () => {
    const expected = join('C:\\Android\\platform-tools', 'adb.exe')
    const found = findExecutableOnPath('adb', {
      env: { Path: '"C:\\Android\\platform-tools";C:\\Windows\\System32' },
      platform: 'win32',
      exists: (p) => p === expected
    })
    expect(found).toBe(expected)
  })
})

describe('AndroidSdkState', () => {
  it('throws emulator_sdk_missing when required without an SDK', () => {
    const state = new AndroidSdkState(true, null)
    expect(state.resolve()).toBeNull()
    expect(() => state.require()).toThrowError(AndroidEmulatorError)
    try {
      state.require()
    } catch (error) {
      expect((error as AndroidEmulatorError).code).toBe('emulator_sdk_missing')
    }
  })
})

describe('scrcpyServerDownload', () => {
  it('resolves HAPPY_SCRCPY_SERVER_PATH override and validates file existence', async () => {
    const dir = makeTempDir()
    const customJar = join(dir, 'custom-scrcpy.jar')
    writeFileSync(customJar, Buffer.alloc(64, 1))

    const env = { [SCRCPY_SERVER_ENV_VAR]: customJar }
    expect(scrcpyServerJarPath({ env })).toBe(customJar)
    expect(isScrcpyServerJarReady({ env })).toBe(true)
    await expect(ensureScrcpyServerJar({ env })).resolves.toBe(customJar)

    const missingEnv = { [SCRCPY_SERVER_ENV_VAR]: join(dir, 'missing.jar') }
    expect(isScrcpyServerJarReady({ env: missingEnv })).toBe(false)
    await expect(ensureScrcpyServerJar({ env: missingEnv })).rejects.toMatchObject({
      code: 'emulator_helper_failed'
    })
  })

  it('caches downloaded scrcpy-server jar under Happy data dir and follows HTTPS redirects', async () => {
    const dataDir = makeTempDir()
    const payload = Buffer.alloc(16_384, 0x50)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/scrcpy-server' }
        })
      )
      .mockResolvedValueOnce(new Response(payload, { status: 200 }))

    const [path1, path2] = await Promise.all([
      ensureScrcpyServerJar({ dataDir, env: {}, fetchImpl: fetchMock }),
      ensureScrcpyServerJar({ dataDir, env: {}, fetchImpl: fetchMock })
    ])

    const expectedPath = join(
      dataDir,
      'emulator',
      'scrcpy',
      `scrcpy-server-v${SCRCPY_SERVER_VERSION}.jar`
    )
    expect(path1).toBe(expectedPath)
    expect(path2).toBe(expectedPath)
    // Concurrent calls share one download.
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(isScrcpyServerJarReady({ dataDir, env: {} })).toBe(true)

    // Subsequent call uses the cache without fetching again.
    await expect(ensureScrcpyServerJar({ dataDir, env: {}, fetchImpl: fetchMock })).resolves.toBe(
      expectedPath
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('refuses HTTP downgrade redirects and undersized payloads', async () => {
    const dataDir = makeTempDir()
    const downgradeFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'http://insecure.example.com/scrcpy.jar' }
      })
    )
    await expect(
      ensureScrcpyServerJar({ dataDir, env: {}, fetchImpl: downgradeFetch })
    ).rejects.toMatchObject({ code: 'emulator_helper_failed' })

    const tinyFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(Buffer.alloc(100), { status: 200 }))
    await expect(
      ensureScrcpyServerJar({ dataDir, env: {}, fetchImpl: tinyFetch })
    ).rejects.toMatchObject({ code: 'emulator_helper_failed' })
  })
})
