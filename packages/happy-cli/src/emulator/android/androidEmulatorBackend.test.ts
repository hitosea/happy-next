import { describe, expect, it, vi } from 'vitest'
import { AndroidEmulatorBackend } from './androidEmulatorBackend'
import type { AndroidBinaryCommandRunner, AndroidCommandRunner } from './commandRunner'
import { startScrcpyServerArgs } from './scrcpyDeploy'
import { SCRCPY_CONTROL_MSG_TYPE } from './scrcpyProtocol'
import type { ScrcpyControlTarget } from './scrcpySession'
import type { AndroidSdkPaths } from './sdkDiscovery'
import { ANDROID_QUALITY_PRESETS, resolveAndroidQualityConfig } from './types'
import { ScrcpyVideoRegistry } from './videoRegistry'

const SDK: AndroidSdkPaths = {
  sdkRoot: '/sdk',
  adb: '/sdk/platform-tools/adb',
  emulator: '/sdk/emulator/emulator'
}

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload')
])

function createMockControl(options: {
  width?: number
  height?: number
  uhidKeyboard?: boolean
  clipboard?: string | null
} = {}): ScrcpyControlTarget & { sent: Buffer[] } {
  const sent: Buffer[] = []
  let clip = options.clipboard ?? null
  return {
    sent,
    uhidKeyboard: options.uhidKeyboard ?? true,
    videoSize: () => ({ width: options.width ?? 1080, height: options.height ?? 1920 }),
    lastClipboardText: () => clip,
    sendControl: (message: Buffer) => {
      sent.push(Buffer.from(message))
      if (message[0] === SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD) {
        clip = message.toString('utf8', 14)
      }
      return true
    }
  }
}

describe('AndroidEmulatorBackend availability & device resolution', () => {
  it('reports unavailable when SDK is missing and ready when devices exist', async () => {
    const disabled = new AndroidEmulatorBackend({ sdk: null })
    expect(disabled.isSupportedOnHost()).toBe(false)
    expect(await disabled.checkAvailability()).toMatchObject({ available: false, devices: [] })

    const runner: AndroidCommandRunner = async (bin, args) => {
      if (bin === SDK.emulator) {
        return { stdout: 'Pixel_8\n', stderr: '', code: 0 }
      }
      if (args[0] === 'devices') {
        return {
          stdout: 'List of devices attached\nemulator-5554 device model:sdk_gphone64\n',
          stderr: '',
          code: 0
        }
      }
      if (args.join(' ').includes('emu avd name')) {
        return { stdout: 'Pixel_8\nOK\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const backend = new AndroidEmulatorBackend({ sdk: SDK, runner })
    expect(backend.isSupportedOnHost()).toBe(true)
    const availability = await backend.checkAvailability()
    expect(availability.available).toBe(true)
    expect(availability.sdkPath).toBe('/sdk')
    expect(availability.devices).toHaveLength(1)
    expect(await backend.ownsDevice('Pixel_8')).toBe(true)
    expect(await backend.resolveDeviceId('Pixel_8')).toBe('emulator-5554')
  })

  it('shuts down running AVD via emu kill and refuses shutting down physical devices', async () => {
    const calls: string[][] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      calls.push([...args])
      if (args[0] === 'devices') {
        return {
          stdout: 'List of devices attached\nemulator-5554 device\nZX1G22 device\n',
          stderr: '',
          code: 0
        }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const backend = new AndroidEmulatorBackend({ sdk: SDK, runner })
    await backend.shutdownDevice('emulator-5554')
    expect(calls).toContainEqual(['-s', 'emulator-5554', 'emu', 'kill'])

    await expect(backend.shutdownDevice('ZX1G22')).rejects.toMatchObject({
      code: 'emulator_unsupported'
    })
  })
})

describe('AndroidEmulatorBackend input routing (scrcpy control vs ADB fallback)', () => {
  it('routes touch, tap, doubleTap, longPress, gesture, type, UHID key, and buttons over scrcpy control', async () => {
    const registry = new ScrcpyVideoRegistry()
    const control = createMockControl({ width: 1000, height: 2000, uhidKeyboard: true })
    registry.register('emulator-5554', () => {}, 'standard')
    registry.attachControl('emulator-5554', control)

    const adbCalls: string[][] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      adbCalls.push([...args])
      return { stdout: '', stderr: '', code: 0 }
    }

    const backend = new AndroidEmulatorBackend({
      sdk: SDK,
      runner,
      registry,
      sleep: async () => {}
    })

    await backend.touch('emulator-5554', 'down', 0.5, 0.25)
    await backend.touch('emulator-5554', 'move', 0.5, 0.5)
    await backend.touch('emulator-5554', 'up', 0.5, 0.5)
    await backend.tap('emulator-5554', 0.2, 0.8)
    await backend.doubleTap('emulator-5554', 0.3, 0.3)
    await backend.longPress('emulator-5554', 0.4, 0.4, { durationMs: 500 })
    await backend.gesture('emulator-5554', [
      { x: 0.1, y: 0.5 },
      { x: 0.5, y: 0.5 },
      { x: 0.9, y: 0.5 }
    ])
    await backend.type('emulator-5554', 'hello')
    await backend.type('emulator-5554', '你好\n')
    await backend.button('emulator-5554', 'menu')
    await backend.button('emulator-5554', 'recents')
    await backend.hidKey('emulator-5554', { usage: 4, shift: true })

    // Zero ADB commands should be needed while scrcpy control socket is active.
    expect(adbCalls).toEqual([])

    const msgTypes = control.sent.map((b) => b.readUInt8(0))
    expect(msgTypes).toContain(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT)
    expect(msgTypes).toContain(SCRCPY_CONTROL_MSG_TYPE.INJECT_TEXT)
    expect(msgTypes).toContain(SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD)
    expect(msgTypes).toContain(SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE)
    expect(msgTypes).toContain(SCRCPY_CONTROL_MSG_TYPE.UHID_CREATE)
    expect(msgTypes).toContain(SCRCPY_CONTROL_MSG_TYPE.UHID_INPUT)

    // Verify menu keycode (82) and recents keycode (187) were encoded properly.
    const keycodes = control.sent
      .filter((b) => b.readUInt8(0) === SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE)
      .map((b) => b.readInt32BE(2))
    expect(keycodes).toContain(82)
    expect(keycodes).toContain(187)
  })

  it('falls back to adb shell input when no scrcpy stream is active', async () => {
    const calls: string[][] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      calls.push([...args])
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nZX1G22 device\n', stderr: '', code: 0 }
      }
      if (args.includes('wm') && args.includes('size')) {
        return { stdout: 'Physical size: 1000x2000\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const backend = new AndroidEmulatorBackend({ sdk: SDK, runner, sleep: async () => {} })

    await backend.tap('ZX1G22', 0.5, 0.5)
    await backend.longPress('ZX1G22', 0.5, 0.5, { durationMs: 700 })
    await backend.swipe('ZX1G22', 0.1, 0.5, 0.9, 0.5, 250)
    await backend.type('ZX1G22', 'hi %s there')
    await backend.button('ZX1G22', 'back')
    await backend.button('ZX1G22', 'menu')
    await backend.button('ZX1G22', 'volume_up')
    await backend.button('ZX1G22', 'volume_down')
    await backend.button('ZX1G22', 'power')
    await backend.button('ZX1G22', 'home')
    await backend.rotate('ZX1G22', 'landscape_left')

    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'tap', '500', '1000'])
    expect(calls).toContainEqual([
      '-s',
      'ZX1G22',
      'shell',
      'input',
      'swipe',
      '500',
      '1000',
      '500',
      '1000',
      '700'
    ])
    expect(calls).toContainEqual([
      '-s',
      'ZX1G22',
      'shell',
      'input',
      'swipe',
      '100',
      '1000',
      '900',
      '1000',
      '250'
    ])
    // "%s" is split across two calls to keep it literal.
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'text', "'hi%s%'"])
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'text', "'s%sthere'"])
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'keyevent', '4'])
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'keyevent', '82'])
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'keyevent', '24'])
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'keyevent', '25'])
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'keyevent', '26'])
    expect(calls).toContainEqual(['-s', 'ZX1G22', 'shell', 'input', 'keyevent', '3'])
    expect(calls).toContainEqual([
      '-s',
      'ZX1G22',
      'shell',
      'settings',
      'put',
      'system',
      'accelerometer_rotation',
      '0'
    ])
    expect(calls).toContainEqual([
      '-s',
      'ZX1G22',
      'shell',
      'settings',
      'put',
      'system',
      'user_rotation',
      '1'
    ])

    // Non-ASCII typing without a scrcpy stream throws emulator_unsupported.
    await expect(backend.type('ZX1G22', '中文')).rejects.toMatchObject({
      code: 'emulator_unsupported'
    })
  })
})

describe('AndroidEmulatorBackend utility actions', () => {
  it('handles screenshot, ax tree, app lifecycle, permissions, openUrl, clipboard, logs, and exec', async () => {
    const calls: string[][] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      calls.push([...args])
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device\n', stderr: '', code: 0 }
      }
      if (args.includes('uiautomator')) {
        return { stdout: 'UI hierchary dumped to: /sdcard/window_dump.xml\n', stderr: '', code: 0 }
      }
      if (args.includes('/sdcard/window_dump.xml') && args.includes('cat')) {
        return {
          stdout: [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<hierarchy rotation="0">',
            '  <node class="android.widget.FrameLayout" package="com.example.app" enabled="true" bounds="[0,0][1080,2400]">',
            '    <node class="android.widget.Button" text="Sign &amp; Continue" resource-id="com.example.app:id/btn" clickable="true" focused="false" bounds="[-10,100][500,220]"/>',
            '  </node>',
            '</hierarchy>'
          ].join('\n'),
          stderr: '',
          code: 0
        }
      }
      if (args.includes('query-activities')) {
        return { stdout: 'com.example.app/.MainActivity\n', stderr: '', code: 0 }
      }
      if (args.includes('packages')) {
        return {
          stdout: 'package:com.zebra.app\npackage:com.alpha.app\n',
          stderr: '',
          code: 0
        }
      }
      if (args.includes('logcat') && args.includes('-d')) {
        return {
          stdout:
            '12-16 09:53:01.123  1234  5678 E ReactNative: Error: failed at line:42\n--------- beginning of main\n',
          stderr: '',
          code: 0
        }
      }
      if (args.includes('get-text')) {
        return { stdout: 'adb clipboard value\n', stderr: '', code: 0 }
      }
      if (args.at(-1) === 'echo ok') {
        return { stdout: 'ok\n', stderr: '', code: 0 }
      }
      if (args.at(-1) === 'exit 7') {
        return { stdout: '', stderr: 'boom', code: 7 }
      }
      return { stdout: 'Success\n', stderr: '', code: 0 }
    }

    const binaryRunner: AndroidBinaryCommandRunner = vi.fn().mockResolvedValue({
      stdout: PNG_BYTES,
      stderr: '',
      code: 0
    })

    const backend = new AndroidEmulatorBackend({ sdk: SDK, runner, binaryRunner })

    // Screenshot
    const png = await backend.screenshot('emulator-5554')
    expect(png.equals(PNG_BYTES)).toBe(true)

    // Accessibility tree
    const tree = await backend.ax('emulator-5554')
    expect(tree.children).toHaveLength(1)
    expect(tree.children[0].children[0]).toEqual({
      className: 'android.widget.Button',
      text: 'Sign & Continue',
      resourceId: 'com.example.app:id/btn',
      clickable: true,
      focused: false,
      bounds: { left: -10, top: 100, right: 500, bottom: 220 },
      children: []
    })

    // App management facade
    await backend.app.install('emulator-5554', '/tmp/app.apk', {
      reinstall: true,
      grantPermissions: true
    })
    expect(calls).toContainEqual(['-s', 'emulator-5554', 'install', '-r', '-g', '/tmp/app.apk'])

    await backend.app.launch('emulator-5554', 'com.example.app')
    expect(calls).toContainEqual([
      '-s',
      'emulator-5554',
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
      '--activity-reset-task-if-needed',
      '-n',
      "'com.example.app/.MainActivity'"
    ])

    await backend.app.terminate('emulator-5554', 'com.example.app')
    expect(calls).toContainEqual([
      '-s',
      'emulator-5554',
      'shell',
      'am',
      'force-stop',
      "'com.example.app'"
    ])

    await backend.app.uninstall('emulator-5554', 'com.example.app', { keepData: true })
    expect(calls).toContainEqual(['-s', 'emulator-5554', 'uninstall', '-k', 'com.example.app'])

    const apps = await backend.app.list('emulator-5554', { thirdPartyOnly: true })
    expect(apps).toEqual(['com.alpha.app', 'com.zebra.app'])

    // Permissions
    await backend.setPermission(
      'emulator-5554',
      'grant',
      'com.example.app',
      'android.permission.CAMERA'
    )
    expect(calls).toContainEqual([
      '-s',
      'emulator-5554',
      'shell',
      'pm',
      'grant',
      'com.example.app',
      'android.permission.CAMERA'
    ])
    await backend.setPermission('emulator-5554', 'reset', 'com.example.app')
    expect(calls).toContainEqual(['-s', 'emulator-5554', 'shell', 'pm', 'reset-permissions'])

    // Open URL with query string safely quoted
    await backend.openUrl('emulator-5554', 'https://example.com/path?a=1&b=2')
    expect(calls).toContainEqual([
      '-s',
      'emulator-5554',
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      "'https://example.com/path?a=1&b=2'"
    ])

    // Clipboard via ADB fallback
    await backend.clipboard.set('emulator-5554', 'hello clipboard')
    expect(await backend.clipboard.get('emulator-5554')).toBe('adb clipboard value')

    // Logcat & clearLogs
    const entries = await backend.logs('emulator-5554', { lines: 50, filters: ['ReactNative:E'] })
    expect(entries[0]).toEqual({
      timestamp: '12-16 09:53:01.123',
      pid: 1234,
      tid: 5678,
      level: 'E',
      tag: 'ReactNative',
      message: 'Error: failed at line:42'
    })
    expect(entries[1]).toEqual({ message: '--------- beginning of main' })
    await backend.clearLogs('emulator-5554')
    expect(calls).toContainEqual(['-s', 'emulator-5554', 'logcat', '-c'])

    // Exec
    expect(await backend.exec('emulator-5554', 'echo ok')).toEqual({
      stdout: 'ok\n',
      stderr: '',
      exitCode: 0
    })
    await expect(backend.exec('emulator-5554', 'exit 7')).rejects.toMatchObject({
      code: 'emulator_error'
    })
    expect(
      await backend.exec('emulator-5554', 'exit 7', { allowNonZeroExit: true })
    ).toEqual({
      stdout: '',
      stderr: 'boom',
      exitCode: 7
    })
  })

  it('rejects invalid PNG output from screenshot and Failure stdout from adb install', async () => {
    const runner: AndroidCommandRunner = async (_bin, args) => {
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device\n', stderr: '', code: 0 }
      }
      if (args.includes('install')) {
        return { stdout: 'Failure [INSTALL_FAILED_OLDER_SDK]\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }
    const binaryRunner: AndroidBinaryCommandRunner = async () => ({
      stdout: Buffer.from('not a png'),
      stderr: '',
      code: 0
    })

    const backend = new AndroidEmulatorBackend({ sdk: SDK, runner, binaryRunner })
    await expect(backend.screenshot('emulator-5554')).rejects.toMatchObject({
      code: 'emulator_error'
    })
    await expect(backend.app.install('emulator-5554', '/tmp/old.apk')).rejects.toMatchObject({
      code: 'emulator_error',
      message: expect.stringContaining('INSTALL_FAILED_OLDER_SDK')
    })
  })

  it('uses scrcpy control for clipboard when active and falls back to monkey launch when query-activities is empty', async () => {
    const registry = new ScrcpyVideoRegistry()
    const control = createMockControl({ clipboard: null })
    registry.register('emulator-5554', () => {}, 'standard')
    registry.attachControl('emulator-5554', control)

    const calls: string[][] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      calls.push([...args])
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device\n', stderr: '', code: 0 }
      }
      if (args.includes('query-activities')) {
        return { stdout: 'No activities found\n', stderr: '', code: 0 }
      }
      if (args.includes('uiautomator')) {
        return { stdout: 'ERROR: could not get idle state.\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const backend = new AndroidEmulatorBackend({ sdk: SDK, runner, registry })
    await backend.clipboard.set('emulator-5554', 'via-scrcpy')
    expect(await backend.clipboard.get('emulator-5554')).toBe('via-scrcpy')
    expect(control.sent.map((b) => b.readUInt8(0))).toContain(SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD)

    await backend.app.launch('emulator-5554', 'com.legacy.app')
    expect(calls).toContainEqual([
      '-s',
      'emulator-5554',
      'shell',
      'monkey',
      '-p',
      "'com.legacy.app'",
      '-c',
      'android.intent.category.LAUNCHER',
      '--pct-syskeys',
      '0',
      '1'
    ])

    await expect(backend.ax('emulator-5554')).rejects.toMatchObject({
      code: 'emulator_error',
      message: expect.stringContaining('could not get idle state')
    })

    await expect(backend.setPermission('emulator-5554', 'grant', 'com.legacy.app')).rejects.toMatchObject({
      code: 'emulator_error'
    })
  })

  it('lists and fetches Android crash blocks from adb logcat -b crash -d -v time', async () => {
    const crashLog = [
      '--------- beginning of crash',
      '12-17 07:10:01.123 E/AndroidRuntime( 1234): FATAL EXCEPTION: main',
      '12-17 07:10:01.123 E/AndroidRuntime( 1234): Process: com.example.first, PID: 1234',
      '12-17 07:10:01.123 E/AndroidRuntime( 1234): java.lang.NullPointerException: boom',
      '12-17 07:12:05.456 F/DEBUG   ( 5678): *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***',
      '12-17 07:12:05.456 F/DEBUG   ( 5678): pid: 5500, tid: 5500, name: main  >>> com.example.nativeapp <<<',
      '12-17 07:12:05.456 F/DEBUG   ( 5678): signal 11 (SIGSEGV), code 1 (SEGV_MAPERR)',
    ].join('\n')

    const calls: string[][] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      calls.push([...args])
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device\n', stderr: '', code: 0 }
      }
      if (args.includes('-b') && args.includes('crash')) {
        return { stdout: crashLog, stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const backend = new AndroidEmulatorBackend({ sdk: SDK, runner })
    const crashes = await backend.listCrashReports('emulator-5554')
    expect(calls).toContainEqual(['-s', 'emulator-5554', 'logcat', '-b', 'crash', '-d', '-v', 'time'])
    expect(crashes).toHaveLength(2)
    expect(crashes[0]).toMatchObject({
      id: 'crash-1',
      processName: 'com.example.nativeapp',
      timestamp: '12-17 07:12:05.456',
    })
    expect(crashes[1]).toMatchObject({
      id: 'crash-2',
      processName: 'com.example.first',
      timestamp: '12-17 07:10:01.123',
    })

    const filtered = await backend.listCrashReports('emulator-5554', { processName: 'first', limit: 5 })
    expect(filtered).toHaveLength(1)
    expect(filtered[0].id).toBe('crash-2')

    const latest = await backend.getCrashReport('emulator-5554', 'latest')
    expect(latest.id).toBe('crash-1')
    expect(latest.processName).toBe('com.example.nativeapp')
    expect(latest.content).toContain('SIGSEGV')
    expect(latest.truncated).toBe(false)

    const truncated = await backend.getCrashReport('emulator-5554', 'crash-2', { maxBytes: 32 })
    expect(truncated.id).toBe('crash-2')
    expect(truncated.truncated).toBe(true)
    expect(Buffer.byteLength(truncated.content, 'utf8')).toBeLessThanOrEqual(32)
  })
})

describe('AndroidEmulatorBackend native quality preset', () => {
  it('resolves native preset with maxSize=0 and passes max_size=0 to scrcpy-server', async () => {
    expect(ANDROID_QUALITY_PRESETS.native).toEqual({
      maxSize: 0,
      maxFps: 60,
      videoBitRate: 8_000_000
    })
    expect(resolveAndroidQualityConfig('native')).toEqual({
      maxSize: 0,
      maxFps: 60,
      videoBitRate: 8_000_000
    })

    const scrcpyArgs = startScrcpyServerArgs('emulator-5554', {
      scid: '12345678',
      maxSize: ANDROID_QUALITY_PRESETS.native.maxSize,
      maxFps: ANDROID_QUALITY_PRESETS.native.maxFps,
      videoBitRate: ANDROID_QUALITY_PRESETS.native.videoBitRate
    })
    expect(scrcpyArgs).toContain('max_size=0')
    expect(scrcpyArgs).toContain('max_fps=60')
    expect(scrcpyArgs).toContain('video_bit_rate=8000000')

    const registry = new ScrcpyVideoRegistry()
    const startedQualities: string[] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      if (args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }
    const backend = new AndroidEmulatorBackend({
      sdk: SDK,
      runner,
      registry,
      ensureJar: async () => '/tmp/scrcpy-server.jar',
      startStreamSession: async ({ serial, quality, registry: reg, preserveSubscribers }) => {
        startedQualities.push(quality)
        const cfg = resolveAndroidQualityConfig(quality)
        const token = reg.register(serial, () => {}, quality, { preserveSubscribers })
        return {
          info: {
            deviceId: serial,
            platform: 'android',
            streamCodec: 'h264',
            quality,
            qualityConfig: cfg,
            videoSize: { width: 1080, height: 2400 }
          },
          handle: {
            quality,
            close: () => reg.stop(serial, token)
          }
        }
      }
    })

    const session = await backend.startSession('emulator-5554', { quality: 'native' })
    expect(session.quality).toBe('native')
    expect(session.qualityConfig).toEqual({
      maxSize: 0,
      maxFps: 60,
      videoBitRate: 8_000_000
    })
    expect(backend.getQuality('emulator-5554')).toBe('native')
    expect(startedQualities).toEqual(['native'])

    const switchedBack = await backend.setQuality('emulator-5554', 'hd60')
    expect(switchedBack?.quality).toBe('hd60')
    const switchedNative = await backend.setQuality('emulator-5554', 'native')
    expect(switchedNative?.quality).toBe('native')
    expect(switchedNative?.qualityConfig.maxSize).toBe(0)
    expect(startedQualities).toEqual(['native', 'hd60', 'native'])
  })
})
