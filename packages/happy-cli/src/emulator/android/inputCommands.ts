import { adbShellArgs } from './adbDevices'
import { ensureAdbOk, quotePosixShell, type AndroidCommandRunner } from './commandRunner'
import { AndroidEmulatorError } from './errors'
import {
  androidButtonKeycode,
  normalizedToDevicePixels,
  orientationToUserRotation
} from './inputMapping'
import type { AndroidSdkPaths } from './sdkDiscovery'
import type {
  AndroidDeviceResolution,
  AndroidExecOptions,
  AndroidExecResult,
  AndroidGesturePoint,
  AndroidOrientation
} from './types'

export async function androidTap(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  x: number,
  y: number,
  size: AndroidDeviceResolution
): Promise<void> {
  const pixel = normalizedToDevicePixels(x, y, size)
  ensureAdbOk(
    await runner(sdk.adb, adbShellArgs(serial, ['input', 'tap', String(pixel.x), String(pixel.y)])),
    'adb tap'
  )
}

export async function androidDoubleTap(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  x: number,
  y: number,
  size: AndroidDeviceResolution,
  sleep: (ms: number) => Promise<void>,
  intervalMs = 80
): Promise<void> {
  await androidTap(runner, sdk, serial, x, y, size)
  await sleep(intervalMs)
  await androidTap(runner, sdk, serial, x, y, size)
}

export async function androidLongPress(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  x: number,
  y: number,
  size: AndroidDeviceResolution,
  durationMs = 600
): Promise<void> {
  const pixel = normalizedToDevicePixels(x, y, size)
  ensureAdbOk(
    await runner(
      sdk.adb,
      adbShellArgs(serial, [
        'input',
        'swipe',
        String(pixel.x),
        String(pixel.y),
        String(pixel.x),
        String(pixel.y),
        String(Math.max(100, Math.round(durationMs)))
      ])
    ),
    'adb long-press'
  )
}

export async function androidSwipe(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  points: readonly AndroidGesturePoint[],
  size: AndroidDeviceResolution,
  durationMs = 300
): Promise<void> {
  const first = points[0]
  const last = points.at(-1)
  if (!first || !last || points.length < 2) {
    return
  }
  // `adb shell input swipe` supports only straight segments, so approximate with endpoints.
  const start = normalizedToDevicePixels(first.x, first.y, size)
  const end = normalizedToDevicePixels(last.x, last.y, size)
  ensureAdbOk(
    await runner(
      sdk.adb,
      adbShellArgs(serial, [
        'input',
        'swipe',
        String(start.x),
        String(start.y),
        String(end.x),
        String(end.y),
        String(Math.max(1, Math.round(durationMs)))
      ])
    ),
    'adb swipe'
  )
}

export async function androidTypeText(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  text: string
): Promise<void> {
  // adb input text uses %s for spaces, cannot carry newlines, and fails on non-ASCII.
  if (!/^[\x20-\x7e]*$/.test(text)) {
    throw new AndroidEmulatorError(
      'emulator_unsupported',
      'Without an active scrcpy session, Android typing is limited to single-line US ASCII. Start a stream session first to type arbitrary Unicode or multiline text.'
    )
  }
  if (text.length === 0) {
    return
  }
  // input text has no escape for a literal "%s", so split across calls to keep it literal.
  for (const chunk of text.split(/(?<=%)(?=s)/)) {
    ensureAdbOk(
      await runner(
        sdk.adb,
        adbShellArgs(serial, ['input', 'text', quotePosixShell(chunk.replace(/ /g, '%s'))])
      ),
      'adb type'
    )
  }
}

export async function androidButton(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  name: string
): Promise<void> {
  ensureAdbOk(
    await runner(
      sdk.adb,
      adbShellArgs(serial, ['input', 'keyevent', String(androidButtonKeycode(name))])
    ),
    'adb button'
  )
}

export async function androidRotate(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  orientation: AndroidOrientation | string
): Promise<void> {
  ensureAdbOk(
    await runner(
      sdk.adb,
      adbShellArgs(serial, ['settings', 'put', 'system', 'accelerometer_rotation', '0'])
    ),
    'adb rotate'
  )
  ensureAdbOk(
    await runner(
      sdk.adb,
      adbShellArgs(serial, [
        'settings',
        'put',
        'system',
        'user_rotation',
        String(orientationToUserRotation(orientation))
      ])
    ),
    'adb rotate'
  )
}

export async function androidExec(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  command: string,
  options: AndroidExecOptions = {}
): Promise<AndroidExecResult> {
  // Pass the entire command as a single argument so Android sh preserves quoting and pipes.
  const result = await runner(sdk.adb, adbShellArgs(serial, [command]), {
    timeoutMs: options.timeoutMs
  })
  if (!options.allowNonZeroExit) {
    ensureAdbOk(result, 'adb exec')
  }
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.code
  }
}
