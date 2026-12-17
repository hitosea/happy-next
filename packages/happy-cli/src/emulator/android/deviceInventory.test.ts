import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseAdbDevices, parseWmSize } from './adbDevices'
import { bootAndroidDevice } from './avdBoot'
import { bootAvdArgs, parseAvdList } from './avdManager'
import type { AndroidCommandRunner } from './commandRunner'
import { listAndroidDevices, mergeAndroidDevices } from './deviceInventory'
import type { AndroidSdkPaths } from './sdkDiscovery'

const SDK: AndroidSdkPaths = {
  sdkRoot: '/sdk',
  adb: '/sdk/platform-tools/adb',
  emulator: '/sdk/emulator/emulator'
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'happy-android-inv-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeChild(): ChildProcess & { stdout: PassThrough; stderr: PassThrough } {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough; stderr: PassThrough }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.unref = vi.fn().mockReturnValue(child)
  return child
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('parseAdbDevices & parseWmSize', () => {
  it('parses USB, Wi-Fi, emulator, offline, and no-permissions lines', () => {
    const stdout = [
      '* daemon not running; starting now at tcp:5037',
      '* daemon started successfully',
      'List of devices attached',
      'emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 transport_id:1',
      '192.168.1.42:5555      device product:husky model:Pixel_8_Pro transport_id:2',
      'R5CR123456A            offline transport_id:3',
      '00123456               no permissions (user in plugdev group) usb:1-2'
    ].join('\n')

    expect(parseAdbDevices(stdout)).toEqual([
      {
        serial: 'emulator-5554',
        state: 'device',
        isEmulator: true,
        product: 'sdk_gphone64_arm64',
        model: 'sdk_gphone64_arm64'
      },
      {
        serial: '192.168.1.42:5555',
        state: 'device',
        isEmulator: false,
        product: 'husky',
        model: 'Pixel_8_Pro'
      },
      {
        serial: 'R5CR123456A',
        state: 'offline',
        isEmulator: false
      },
      {
        serial: '00123456',
        state: 'no permissions',
        isEmulator: false
      }
    ])
  })

  it('prefers Override size over Physical size', () => {
    expect(parseWmSize('Physical size: 1080x2400\nOverride size: 720x1600\n')).toEqual({
      width: 720,
      height: 1600
    })
    expect(parseWmSize('Physical size: 1440x3120\n')).toEqual({ width: 1440, height: 3120 })
    expect(parseWmSize('unknown output')).toBeNull()
  })
})

describe('parseAvdList & bootAvdArgs', () => {
  it('filters log lines while preserving AVD names containing WARNING', () => {
    const stdout = [
      'INFO    | Storing crashdata in: /tmp/crash',
      'WARNING | Some warning message',
      'Pixel_8_API_35',
      'PixelWARNINGTest',
      ''
    ].join('\n')
    expect(parseAvdList(stdout)).toEqual(['Pixel_8_API_35', 'PixelWARNINGTest'])
  })

  it('builds emulator boot args cleanly', () => {
    expect(
      bootAvdArgs('Pixel_8', { noWindow: true, noSnapshot: true, noBootAnim: true, gpu: 'swiftshader_indirect' })
    ).toEqual([
      '-avd',
      'Pixel_8',
      '-no-snapshot',
      '-no-window',
      '-no-boot-anim',
      '-gpu',
      'swiftshader_indirect'
    ])
  })
})

describe('listAndroidDevices & metadata enrichment', () => {
  it('merges physical, booted AVD, offline device, and shutdown AVDs with metadata', async () => {
    const avdHome = makeTempDir()
    const avdDir = join(avdHome, 'Pixel_7.avd')
    mkdirSync(avdDir, { recursive: true })
    writeFileSync(join(avdHome, 'Pixel_7.ini'), `path=${avdDir}\n`)
    writeFileSync(
      join(avdDir, 'config.ini'),
      [
        'image.sysdir.1 = system-images/android-34/google_apis/arm64-v8a/',
        'hw.lcd.width = 1080',
        'hw.lcd.height = 2400'
      ].join('\n')
    )

    const runner: AndroidCommandRunner = async (bin, args) => {
      if (bin === SDK.emulator && args[0] === '-list-avds') {
        return { stdout: 'Pixel_8\nPixel_7\n', stderr: '', code: 0 }
      }
      if (args[0] === 'devices') {
        return {
          stdout: [
            'List of devices attached',
            'emulator-5554 device model:sdk_gphone64_arm64',
            'ZX1G22 device model:Pixel_9_Pro',
            'AB999 offline'
          ].join('\n'),
          stderr: '',
          code: 0
        }
      }
      if (args.join(' ') === '-s emulator-5554 emu avd name') {
        return { stdout: 'Pixel_8\nOK\n', stderr: '', code: 0 }
      }
      if (args.join(' ') === '-s emulator-5554 shell getprop') {
        return {
          stdout: '[ro.build.version.release]: [15]\n[ro.build.version.sdk]: [35]\n',
          stderr: '',
          code: 0
        }
      }
      if (args.join(' ') === '-s emulator-5554 shell wm size') {
        return { stdout: 'Physical size: 1080x2400\n', stderr: '', code: 0 }
      }
      if (args.join(' ') === '-s ZX1G22 shell getprop') {
        return {
          stdout: '[ro.build.version.release]: [14]\n[ro.build.version.sdk]: [34]\n',
          stderr: '',
          code: 0
        }
      }
      if (args.join(' ') === '-s ZX1G22 shell wm size') {
        return { stdout: 'Physical size: 1344x2992\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const devices = await listAndroidDevices(runner, SDK, {
      env: { ANDROID_AVD_HOME: avdHome }
    })

    expect(devices).toEqual([
      {
        id: 'emulator-5554',
        platform: 'android',
        kind: 'avd',
        name: 'Pixel_8',
        avdName: 'Pixel_8',
        state: 'booted',
        osVersion: '15',
        apiLevel: '35',
        resolution: { width: 1080, height: 2400 }
      },
      {
        id: 'ZX1G22',
        platform: 'android',
        kind: 'physical',
        name: 'Pixel_9_Pro',
        state: 'booted',
        osVersion: '14',
        apiLevel: '34',
        resolution: { width: 1344, height: 2992 }
      },
      {
        id: 'AB999',
        platform: 'android',
        kind: 'physical',
        name: 'AB999',
        state: 'offline'
      },
      {
        id: 'Pixel_7',
        platform: 'android',
        kind: 'avd',
        name: 'Pixel_7',
        avdName: 'Pixel_7',
        state: 'shutdown',
        apiLevel: '34',
        resolution: { width: 1080, height: 2400 }
      }
    ])
  })

  it('does not duplicate a booted AVD when merging', () => {
    const merged = mergeAndroidDevices(
      [{ serial: 'emulator-5554', state: 'device', isEmulator: true }],
      ['Pixel_8', 'Pixel_7'],
      new Map([['emulator-5554', 'Pixel_8']])
    )
    expect(merged.map((d) => `${d.id}:${d.kind}:${d.state}`)).toEqual([
      'emulator-5554:avd:booted',
      'Pixel_7:avd:shutdown'
    ])
  })
})

describe('bootAndroidDevice', () => {
  it('returns immediately if serial or AVD is already running', async () => {
    const runner: AndroidCommandRunner = async (_bin, args) => {
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device\n', stderr: '', code: 0 }
      }
      if (args.join(' ') === '-s emulator-5554 emu avd name') {
        return { stdout: 'Pixel_8\nOK\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }
    const spawnEmulator = vi.fn()
    await expect(
      bootAndroidDevice(runner, SDK, 'Pixel_8', {
        bootTimeoutMs: 5000,
        pollIntervalMs: 10,
        sleep: async () => {},
        spawnEmulator
      })
    ).resolves.toBe('emulator-5554')
    expect(spawnEmulator).not.toHaveBeenCalled()
  })

  it('boots a shutdown AVD and waits for sys.boot_completed=1', async () => {
    let poll = 0
    const child = makeFakeChild()
    const spawnEmulator = vi.fn().mockReturnValue(child)
    const runner: AndroidCommandRunner = async (bin, args) => {
      if (bin === SDK.emulator && args[0] === '-list-avds') {
        return { stdout: 'Pixel_8\n', stderr: '', code: 0 }
      }
      if (args[0] === 'devices') {
        poll += 1
        if (poll === 1) {
          return { stdout: 'List of devices attached\n', stderr: '', code: 0 }
        }
        return {
          stdout: 'List of devices attached\nemulator-5556 device\n',
          stderr: '',
          code: 0
        }
      }
      if (args.join(' ') === '-s emulator-5556 emu avd name') {
        return { stdout: 'Pixel_8\nOK\n', stderr: '', code: 0 }
      }
      if (args.join(' ') === '-s emulator-5556 shell getprop sys.boot_completed') {
        return { stdout: poll >= 3 ? '1\n' : '\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const serial = await bootAndroidDevice(runner, SDK, 'Pixel_8', {
      bootTimeoutMs: 5000,
      pollIntervalMs: 1,
      sleep: async () => {},
      spawnEmulator
    })
    expect(serial).toBe('emulator-5556')
    expect(spawnEmulator).toHaveBeenCalledWith('/sdk/emulator/emulator', ['-avd', 'Pixel_8', '-no-window'])
  })

  it('fails fast with tail logs when the emulator crashes before boot', async () => {
    const child = makeFakeChild()
    const spawnEmulator = vi.fn().mockImplementation(() => {
      queueMicrotask(() => {
        child.stderr.write('FATAL | Cannot find AVD system path\n')
        child.emit('exit', 1, null)
      })
      return child
    })
    const runner: AndroidCommandRunner = async (bin, _args) => {
      if (bin === SDK.emulator) {
        return { stdout: 'Broken_AVD\n', stderr: '', code: 0 }
      }
      return { stdout: 'List of devices attached\n', stderr: '', code: 0 }
    }

    await expect(
      bootAndroidDevice(runner, SDK, 'Broken_AVD', {
        bootTimeoutMs: 5000,
        pollIntervalMs: 1,
        sleep: async () => {},
        spawnEmulator
      })
    ).rejects.toMatchObject({
      code: 'emulator_helper_failed',
      message: expect.stringContaining('Cannot find AVD system path')
    })
  })

  it('rejects unknown AVD names without spawning emulator', async () => {
    const runner: AndroidCommandRunner = async (bin) =>
      bin === SDK.emulator
        ? { stdout: 'Pixel_8\n', stderr: '', code: 0 }
        : { stdout: 'List of devices attached\n', stderr: '', code: 0 }

    await expect(
      bootAndroidDevice(runner, SDK, 'DoesNotExist', {
        bootTimeoutMs: 1000,
        pollIntervalMs: 1,
        sleep: async () => {}
      })
    ).rejects.toMatchObject({ code: 'emulator_device_not_found' })
  })
})
