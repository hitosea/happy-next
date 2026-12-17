import { parseWmSize, wmSizeArgs } from './adbDevices'
import type { AndroidCommandRunner } from './commandRunner'
import { AndroidEmulatorError } from './errors'
import {
  androidButton,
  androidDoubleTap,
  androidLongPress,
  androidSwipe,
  androidTap,
  androidTypeText
} from './inputCommands'
import {
  sendScrcpyDoubleTap,
  sendScrcpyGesture,
  sendScrcpyLongPress,
  sendScrcpyTap,
  sendScrcpyTouch
} from './scrcpyControlInput'
import { sendScrcpyHidKey, sendScrcpyInOrder, sendScrcpyKey, sendScrcpyText } from './scrcpyInputQueue'
import type { ScrcpyControlTarget } from './scrcpySession'
import type { AndroidSdkPaths } from './sdkDiscovery'
import type { AndroidDeviceResolution, AndroidGesturePoint, AndroidTouchPhase } from './types'
import type { ScrcpyVideoRegistry } from './videoRegistry'

export type AndroidDeviceInputDeps = {
  runner: AndroidCommandRunner
  sdk: () => AndroidSdkPaths
  resolveSerial: (deviceId: string) => Promise<string>
  registry: ScrcpyVideoRegistry
  sleep: (ms: number) => Promise<void>
}

type ControlSender = (control: ScrcpyControlTarget) => boolean | Promise<boolean>
type AdbSender = (sdk: AndroidSdkPaths, serial: string) => Promise<void>

/**
 * Routes device input preferentially through a live scrcpy control socket and falls back
 * transparently to `adb shell input` when no stream session is active.
 */
export class AndroidDeviceInput {
  private readonly screenSizes = new Map<string, AndroidDeviceResolution>()

  constructor(private readonly deps: AndroidDeviceInputDeps) {}

  async touch(
    deviceId: string,
    phase: AndroidTouchPhase,
    x: number,
    y: number
  ): Promise<void> {
    const control = await this.resolveControl(deviceId)
    if (!control) {
      throw new AndroidEmulatorError(
        'emulator_unsupported',
        'Raw touch down/move/up events require an active scrcpy session.'
      )
    }
    const ok = await sendScrcpyInOrder(control, () => sendScrcpyTouch(control, phase, x, y))
    if (!ok) {
      throw new AndroidEmulatorError(
        'emulator_error',
        'Failed to deliver touch event over scrcpy control socket.'
      )
    }
  }

  async tap(deviceId: string, x: number, y: number): Promise<void> {
    await this.route(
      deviceId,
      (control) => sendScrcpyInOrder(control, () => sendScrcpyTap(control, x, y)),
      async (sdk, serial) =>
        androidTap(this.deps.runner, sdk, serial, x, y, await this.screenSize(sdk, serial))
    )
  }

  async doubleTap(
    deviceId: string,
    x: number,
    y: number,
    options?: { intervalMs?: number }
  ): Promise<void> {
    const intervalMs = options?.intervalMs ?? 80
    await this.route(
      deviceId,
      (control) => sendScrcpyDoubleTap(control, x, y, this.deps.sleep, intervalMs),
      async (sdk, serial) =>
        androidDoubleTap(
          this.deps.runner,
          sdk,
          serial,
          x,
          y,
          await this.screenSize(sdk, serial),
          this.deps.sleep,
          intervalMs
        )
    )
  }

  async longPress(
    deviceId: string,
    x: number,
    y: number,
    options?: { durationMs?: number }
  ): Promise<void> {
    const durationMs = options?.durationMs ?? 600
    await this.route(
      deviceId,
      (control) => sendScrcpyLongPress(control, x, y, this.deps.sleep, durationMs),
      async (sdk, serial) =>
        androidLongPress(
          this.deps.runner,
          sdk,
          serial,
          x,
          y,
          await this.screenSize(sdk, serial),
          durationMs
        )
    )
  }

  async swipe(
    deviceId: string,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs = 300
  ): Promise<void> {
    await this.gesture(
      deviceId,
      [
        { type: 'down', x: fromX, y: fromY },
        { type: 'up', x: toX, y: toY }
      ],
      { durationMs }
    )
  }

  async gesture(
    deviceId: string,
    points: readonly AndroidGesturePoint[],
    options?: { durationMs?: number }
  ): Promise<void> {
    const durationMs = options?.durationMs ?? 300
    await this.route(
      deviceId,
      (control) => sendScrcpyGesture(control, points, this.deps.sleep, durationMs),
      async (sdk, serial) =>
        androidSwipe(
          this.deps.runner,
          sdk,
          serial,
          points,
          await this.screenSize(sdk, serial),
          durationMs
        )
    )
  }

  async type(deviceId: string, text: string, options?: { paste?: boolean }): Promise<void> {
    const paste = options?.paste === true
    await this.route(
      deviceId,
      (control) => sendScrcpyText(control, text, { paste }),
      (sdk, serial) => androidTypeText(this.deps.runner, sdk, serial, text)
    )
  }

  async hidKey(
    deviceId: string,
    key: { usage: number; shift?: boolean },
    fallbackText?: string
  ): Promise<void> {
    const control = await this.resolveControl(deviceId)
    if (!control) {
      if (fallbackText !== undefined) {
        const serial = await this.deps.resolveSerial(deviceId)
        await androidTypeText(this.deps.runner, this.deps.sdk(), serial, fallbackText)
        return
      }
      throw new AndroidEmulatorError(
        'emulator_unsupported',
        'UHID keyboard input requires an active scrcpy session.'
      )
    }
    const ok = await sendScrcpyHidKey(
      control,
      { usage: key.usage, shift: key.shift === true },
      async () =>
        fallbackText !== undefined ? sendScrcpyText(control, fallbackText, { paste: false }) : false
    )
    if (!ok) {
      throw new AndroidEmulatorError(
        'emulator_unsupported',
        'Device does not support UHID keyboard injection on this session.'
      )
    }
  }

  async button(
    deviceId: string,
    name: string,
    modifiers: { shift?: boolean } = {}
  ): Promise<void> {
    await this.route(
      deviceId,
      (control) => sendScrcpyKey(control, name, modifiers),
      (sdk, serial) => androidButton(this.deps.runner, sdk, serial, name)
    )
  }

  forgetScreenSize(serial: string): void {
    this.screenSizes.delete(serial)
  }

  private async resolveControl(deviceId: string): Promise<ScrcpyControlTarget | null> {
    const direct = this.deps.registry.control(deviceId)
    if (direct) {
      return direct
    }
    const serial = await this.deps.resolveSerial(deviceId)
    return this.deps.registry.control(serial)
  }

  private async route(
    deviceId: string,
    viaControl: ControlSender,
    viaAdb: AdbSender
  ): Promise<void> {
    let serial = deviceId
    let control = this.deps.registry.control(deviceId)
    if (!control) {
      serial = await this.deps.resolveSerial(deviceId)
      control = this.deps.registry.control(serial)
    }
    if (control && (await viaControl(control))) {
      return
    }
    await viaAdb(this.deps.sdk(), serial)
  }

  private async screenSize(
    sdk: AndroidSdkPaths,
    serial: string
  ): Promise<AndroidDeviceResolution> {
    const cached = this.screenSizes.get(serial)
    if (cached) {
      return cached
    }
    const result = await this.deps.runner(sdk.adb, wmSizeArgs(serial))
    const size = parseWmSize(result.stdout)
    if (!size) {
      throw new AndroidEmulatorError('emulator_error', `Could not read screen size for ${serial}.`)
    }
    this.screenSizes.set(serial, size)
    return size
  }
}
