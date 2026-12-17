import { bootAndroidDevice, type SpawnEmulatorFn } from './avdBoot'
import { emuKillArgs } from './avdManager'
import {
  captureAndroidLogcat,
  captureAndroidScreenshot,
  clearAndroidLogcat,
  dumpAndroidAccessibilityTree,
  getAndroidClipboard,
  getAndroidCrashReport,
  installAndroidApk,
  launchAndroidApp,
  listAndroidApps,
  listAndroidCrashReports,
  openAndroidUrl,
  setAndroidClipboard,
  setAndroidPermission,
  terminateAndroidApp,
  uninstallAndroidApp
} from './capabilities'
import {
  ensureAdbOk,
  execFileAndroidBinaryCommandRunner,
  execFileAndroidCommandRunner,
  type AndroidBinaryCommandRunner,
  type AndroidCommandRunner
} from './commandRunner'
import { AndroidDeviceInput } from './deviceInput'
import {
  findRunningAvdSerial,
  listAndroidDevices,
  listConfirmedAdbSerials,
  listRunningAdbDevices
} from './deviceInventory'
import { AndroidEmulatorError, errorMessage } from './errors'
import { androidExec, androidRotate } from './inputCommands'
import type { ScrcpyClipboardDelivery } from './scrcpyClipboard'
import { ensureScrcpyServerJar } from './scrcpyServerDownload'
import type { ConnectSocketFn, SpawnServerFn } from './scrcpySession'
import { AndroidSdkState, type AndroidSdkPaths } from './sdkDiscovery'
import { AndroidStreamController, type StartAndroidStream } from './streamController'
import {
  DEFAULT_ANDROID_QUALITY_PRESET,
  type AndroidAxNode,
  type AndroidBackendAvailability,
  type AndroidBootAvdOptions,
  type AndroidCrashReport,
  type AndroidCrashSummary,
  type AndroidDevice,
  type AndroidDeviceResolution,
  type AndroidExecOptions,
  type AndroidExecResult,
  type AndroidGesturePoint,
  type AndroidGetCrashReportOptions,
  type AndroidHardwareButton,
  type AndroidInstallAppOptions,
  type AndroidListAppsOptions,
  type AndroidListCrashReportsOptions,
  type AndroidLogcatEntry,
  type AndroidLogcatOptions,
  type AndroidOrientation,
  type AndroidPermissionOp,
  type AndroidQualityPreset,
  type AndroidSessionInfo,
  type AndroidTouchPhase,
  type AndroidUninstallAppOptions,
  type AndroidVideoSubscriber
} from './types'
import { ScrcpyVideoRegistry } from './videoRegistry'

const DEFAULT_AVD_BOOT_TIMEOUT_MS = 120_000
const DEFAULT_POLL_INTERVAL_MS = 2_000

export type AndroidEmulatorBackendOptions = {
  runner?: AndroidCommandRunner
  binaryRunner?: AndroidBinaryCommandRunner
  /** Undefined discovers the host SDK dynamically; null explicitly disables Android support. */
  sdk?: AndroidSdkPaths | null
  configuredSdkPath?: string | null
  bootTimeoutMs?: number
  pollIntervalMs?: number
  sleep?: (ms: number) => Promise<void>
  ensureJar?: () => Promise<string>
  startStreamSession?: StartAndroidStream
  defaultQuality?: AndroidQualityPreset
  registry?: ScrcpyVideoRegistry
  clipboardAutosync?: boolean
  onClipboard?: ScrcpyClipboardDelivery
  spawnEmulator?: SpawnEmulatorFn
  spawnServer?: SpawnServerFn
  connectSocket?: ConnectSocketFn
  env?: NodeJS.ProcessEnv
}

export type AndroidAppFacade = {
  install: (
    deviceId: string,
    apkPath: string,
    options?: AndroidInstallAppOptions
  ) => Promise<void>
  launch: (deviceId: string, packageName: string, activity?: string) => Promise<void>
  terminate: (deviceId: string, packageName: string) => Promise<void>
  uninstall: (
    deviceId: string,
    packageName: string,
    options?: AndroidUninstallAppOptions
  ) => Promise<void>
  list: (deviceId: string, options?: AndroidListAppsOptions) => Promise<string[]>
}

export type AndroidClipboardFacade = {
  get: (deviceId: string) => Promise<string>
  set: (deviceId: string, text: string, options?: { paste?: boolean }) => Promise<void>
}

/**
 * Facade for Android AVD & physical device automation, scrcpy H.264 streaming,
 * input injection, and ADB device utilities.
 */
export class AndroidEmulatorBackend {
  readonly platform = 'android' as const
  readonly streamCodec = 'h264' as const
  readonly app: AndroidAppFacade
  readonly clipboard: AndroidClipboardFacade

  private readonly runner: AndroidCommandRunner
  private readonly binaryRunner: AndroidBinaryCommandRunner
  private readonly sdkState: AndroidSdkState
  private readonly bootTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly ensureJar: () => Promise<string>
  private readonly registry: ScrcpyVideoRegistry
  private readonly streams: AndroidStreamController
  private readonly input: AndroidDeviceInput
  private readonly spawnEmulator?: SpawnEmulatorFn
  private readonly env?: NodeJS.ProcessEnv
  // Concurrent attaches to the same booting AVD share one launch to avoid emulator lock conflicts.
  private readonly bootsInFlight = new Map<string, Promise<string>>()

  constructor(options: AndroidEmulatorBackendOptions = {}) {
    this.runner = options.runner ?? execFileAndroidCommandRunner
    this.binaryRunner = options.binaryRunner ?? execFileAndroidBinaryCommandRunner
    this.sdkState = new AndroidSdkState(
      options.sdk !== undefined,
      options.sdk ?? null,
      options.configuredSdkPath ?? null
    )
    this.bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_AVD_BOOT_TIMEOUT_MS
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.sleep = options.sleep ?? defaultSleep
    this.ensureJar = options.ensureJar ?? (() => ensureScrcpyServerJar({ env: options.env }))
    this.registry = options.registry ?? new ScrcpyVideoRegistry()
    this.spawnEmulator = options.spawnEmulator
    this.env = options.env

    this.streams = new AndroidStreamController({
      runner: this.runner,
      sdk: () => this.requireSdk(),
      ensureJar: this.ensureJar,
      registry: this.registry,
      startStreamSession: options.startStreamSession,
      defaultQuality: options.defaultQuality ?? DEFAULT_ANDROID_QUALITY_PRESET,
      clipboardAutosync: options.clipboardAutosync,
      onClipboard: options.onClipboard,
      spawnServer: options.spawnServer,
      connectSocket: options.connectSocket
    })

    this.input = new AndroidDeviceInput({
      runner: this.runner,
      sdk: () => this.requireSdk(),
      resolveSerial: (deviceId) => this.resolveDeviceId(deviceId),
      registry: this.registry,
      sleep: this.sleep
    })

    this.app = {
      install: (deviceId, apkPath, opts) => this.installApp(deviceId, apkPath, opts),
      launch: (deviceId, packageName, activity) => this.launchApp(deviceId, packageName, activity),
      terminate: (deviceId, packageName) => this.terminateApp(deviceId, packageName),
      uninstall: (deviceId, packageName, opts) => this.uninstallApp(deviceId, packageName, opts),
      list: (deviceId, opts) => this.listApps(deviceId, opts)
    }

    this.clipboard = {
      get: (deviceId) => this.getClipboard(deviceId),
      set: (deviceId, text, opts) => this.setClipboard(deviceId, text, opts)
    }
  }

  // ---- Discovery & inventory ----

  isSupportedOnHost(): boolean {
    return this.sdkState.resolve() !== null
  }

  setConfiguredSdkPath(path: string | null): void {
    this.sdkState.setConfiguredSdkPath(path)
  }

  async checkAvailability(): Promise<AndroidBackendAvailability> {
    const sdk = this.sdkState.resolve()
    if (!sdk) {
      return {
        available: false,
        devices: [],
        message: 'Android SDK / adb not found on host.'
      }
    }
    const sdkPath = sdk.sdkRoot ?? sdk.adb
    let devices: AndroidDevice[]
    try {
      devices = await this.listDevices()
    } catch (error) {
      return {
        available: false,
        devices: [],
        message: `ADB unavailable: ${errorMessage(error)}`,
        sdkPath,
        adbPath: sdk.adb,
        emulatorPath: sdk.emulator ?? undefined
      }
    }
    if (devices.length === 0) {
      return {
        available: false,
        devices,
        message: 'No Android devices or AVDs found.',
        sdkPath,
        adbPath: sdk.adb,
        emulatorPath: sdk.emulator ?? undefined
      }
    }
    return {
      available: true,
      devices,
      message: 'Ready',
      sdkPath,
      adbPath: sdk.adb,
      emulatorPath: sdk.emulator ?? undefined
    }
  }

  async listDevices(options?: { includeSystemMetadata?: boolean }): Promise<AndroidDevice[]> {
    const sdk = this.sdkState.resolve()
    if (!sdk) {
      return []
    }
    return listAndroidDevices(this.runner, sdk, {
      includeSystemMetadata: options?.includeSystemMetadata,
      env: this.env
    })
  }

  async listRunningDeviceIds(): Promise<string[] | null> {
    const sdk = this.sdkState.resolve()
    return sdk ? listConfirmedAdbSerials(this.runner, sdk) : null
  }

  async ownsDevice(id: string): Promise<boolean> {
    const sdk = this.sdkState.resolve()
    if (!sdk) {
      return false
    }
    const devices = await listAndroidDevices(this.runner, sdk, {
      includeSystemMetadata: false,
      env: this.env
    })
    return devices.some(
      (device) => device.id === id || device.name === id || device.avdName === id
    )
  }

  async resolveDeviceId(deviceOrName: string): Promise<string> {
    const sdk = this.requireSdk()
    const running = await listRunningAdbDevices(this.runner, sdk)
    if (running.some((device) => device.serial === deviceOrName)) {
      return deviceOrName
    }
    const serial = await findRunningAvdSerial(this.runner, sdk, deviceOrName, running)
    if (serial) {
      return serial
    }
    throw new AndroidEmulatorError(
      'emulator_device_not_found',
      `Android device "${deviceOrName}" is not running.`
    )
  }

  // ---- AVD boot / shutdown lifecycle ----

  async bootAvd(avdName: string, options?: AndroidBootAvdOptions): Promise<string> {
    return this.ensureBooted(avdName, options)
  }

  async ensureBooted(deviceOrName: string, options?: AndroidBootAvdOptions): Promise<string> {
    const inFlight = this.bootsInFlight.get(deviceOrName)
    if (inFlight) {
      return inFlight
    }
    const boot = bootAndroidDevice(this.runner, this.requireSdk(), deviceOrName, {
      ...options,
      bootTimeoutMs: options?.bootTimeoutMs ?? this.bootTimeoutMs,
      pollIntervalMs: options?.pollIntervalMs ?? this.pollIntervalMs,
      sleep: this.sleep,
      spawnEmulator: this.spawnEmulator
    }).finally(() => {
      this.bootsInFlight.delete(deviceOrName)
    })
    this.bootsInFlight.set(deviceOrName, boot)
    return boot
  }

  async shutdownAvd(deviceId: string): Promise<void> {
    await this.shutdownDevice(deviceId)
  }

  async shutdownDevice(deviceId: string): Promise<void> {
    const sdk = this.requireSdk()
    const serial = await this.resolveDeviceId(deviceId)
    if (!serial.startsWith('emulator-')) {
      throw new AndroidEmulatorError(
        'emulator_unsupported',
        `Cannot shut down physical Android device "${serial}" via emu kill.`
      )
    }
    this.streams.stop(serial)
    this.input.forgetScreenSize(serial)
    ensureAdbOk(await this.runner(sdk.adb, emuKillArgs(serial)), 'adb emulator shutdown')
  }

  // ---- scrcpy stream & quality lifecycle ----

  async startSession(
    deviceId: string,
    options?: { quality?: AndroidQualityPreset; bootOptions?: AndroidBootAvdOptions }
  ): Promise<AndroidSessionInfo> {
    const serial = await this.ensureBooted(deviceId, options?.bootOptions)
    return this.streams.start(serial, { quality: options?.quality })
  }

  async stopSession(deviceId: string): Promise<void> {
    if (this.registry.has(deviceId)) {
      this.streams.stop(deviceId)
      return
    }
    try {
      const serial = await this.resolveDeviceId(deviceId)
      this.streams.stop(serial)
    } catch {
      this.streams.stop(deviceId)
    }
  }

  isSessionActive(deviceId: string): boolean {
    return this.registry.has(deviceId)
  }

  getQuality(deviceId: string): AndroidQualityPreset {
    return this.streams.getQuality(deviceId)
  }

  async setQuality(
    deviceId: string,
    preset: AndroidQualityPreset
  ): Promise<AndroidSessionInfo | null> {
    const serial = this.registry.has(deviceId)
      ? deviceId
      : await this.resolveDeviceId(deviceId).catch(() => deviceId)
    return this.streams.setQuality(serial, preset)
  }

  subscribeVideo(deviceId: string, subscriber: AndroidVideoSubscriber): () => void {
    return this.registry.subscribe(deviceId, subscriber)
  }

  getVideoSize(deviceId: string): AndroidDeviceResolution | null {
    return this.registry.control(deviceId)?.videoSize() ?? null
  }

  // ---- Input & hardware control ----

  async touch(
    deviceId: string,
    phase: AndroidTouchPhase,
    x: number,
    y: number
  ): Promise<void> {
    await this.input.touch(deviceId, phase, x, y)
  }

  async tap(deviceId: string, x: number, y: number): Promise<void> {
    await this.input.tap(deviceId, x, y)
  }

  async doubleTap(
    deviceId: string,
    x: number,
    y: number,
    options?: { intervalMs?: number }
  ): Promise<void> {
    await this.input.doubleTap(deviceId, x, y, options)
  }

  async longPress(
    deviceId: string,
    x: number,
    y: number,
    options?: { durationMs?: number }
  ): Promise<void> {
    await this.input.longPress(deviceId, x, y, options)
  }

  async swipe(
    deviceId: string,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs = 300
  ): Promise<void> {
    await this.input.swipe(deviceId, fromX, fromY, toX, toY, durationMs)
  }

  async gesture(
    deviceId: string,
    points: readonly AndroidGesturePoint[],
    options?: { durationMs?: number }
  ): Promise<void> {
    await this.input.gesture(deviceId, points, options)
  }

  async type(deviceId: string, text: string, options?: { paste?: boolean }): Promise<void> {
    await this.input.type(deviceId, text, options)
  }

  async hidKey(
    deviceId: string,
    key: { usage: number; shift?: boolean },
    fallbackText?: string
  ): Promise<void> {
    await this.input.hidKey(deviceId, key, fallbackText)
  }

  async button(
    deviceId: string,
    name: AndroidHardwareButton,
    modifiers?: { shift?: boolean }
  ): Promise<void> {
    await this.input.button(deviceId, name, modifiers)
  }

  async rotate(deviceId: string, orientation: AndroidOrientation): Promise<void> {
    const serial = await this.resolveDeviceId(deviceId)
    this.input.forgetScreenSize(serial)
    await androidRotate(this.runner, this.requireSdk(), serial, orientation)
  }

  // ---- Utility actions ----

  async screenshot(deviceId: string): Promise<Buffer> {
    return this.withSerial(deviceId, (sdk, serial) =>
      captureAndroidScreenshot(this.binaryRunner, sdk, serial)
    )
  }

  async ax(deviceId: string): Promise<AndroidAxNode> {
    return this.withSerial(deviceId, (sdk, serial) =>
      dumpAndroidAccessibilityTree(this.runner, sdk, serial)
    )
  }

  async accessibilityTree(deviceId: string): Promise<AndroidAxNode> {
    return this.ax(deviceId)
  }

  async installApp(
    deviceId: string,
    apkPath: string,
    options?: AndroidInstallAppOptions
  ): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) =>
      installAndroidApk(this.runner, sdk, serial, apkPath, options)
    )
  }

  async launchApp(deviceId: string, packageName: string, activity?: string): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) =>
      launchAndroidApp(this.runner, sdk, serial, packageName, activity)
    )
  }

  async terminateApp(deviceId: string, packageName: string): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) =>
      terminateAndroidApp(this.runner, sdk, serial, packageName)
    )
  }

  async uninstallApp(
    deviceId: string,
    packageName: string,
    options?: AndroidUninstallAppOptions
  ): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) =>
      uninstallAndroidApp(this.runner, sdk, serial, packageName, options)
    )
  }

  async listApps(deviceId: string, options?: AndroidListAppsOptions): Promise<string[]> {
    return this.withSerial(deviceId, (sdk, serial) =>
      listAndroidApps(this.runner, sdk, serial, options)
    )
  }

  async setPermission(
    deviceId: string,
    op: AndroidPermissionOp,
    packageName: string,
    permission?: string
  ): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) =>
      setAndroidPermission(this.runner, sdk, serial, op, packageName, permission)
    )
  }

  async openUrl(deviceId: string, url: string): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) =>
      openAndroidUrl(this.runner, sdk, serial, url)
    )
  }

  async getClipboard(deviceId: string): Promise<string> {
    return this.withSerial(deviceId, (sdk, serial) =>
      getAndroidClipboard(this.runner, sdk, serial, this.registry.control(serial))
    )
  }

  async setClipboard(
    deviceId: string,
    text: string,
    options?: { paste?: boolean }
  ): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) =>
      setAndroidClipboard(this.runner, sdk, serial, text, this.registry.control(serial), options)
    )
  }

  async logs(deviceId: string, options?: AndroidLogcatOptions): Promise<AndroidLogcatEntry[]> {
    return this.withSerial(deviceId, (sdk, serial) =>
      captureAndroidLogcat(this.runner, sdk, serial, options)
    )
  }

  async logcat(deviceId: string, options?: AndroidLogcatOptions): Promise<AndroidLogcatEntry[]> {
    return this.logs(deviceId, options)
  }

  async clearLogs(deviceId: string): Promise<void> {
    await this.withSerial(deviceId, (sdk, serial) => clearAndroidLogcat(this.runner, sdk, serial))
  }

  async listCrashReports(
    deviceId: string,
    options?: AndroidListCrashReportsOptions
  ): Promise<AndroidCrashSummary[]> {
    return this.withSerial(deviceId, (sdk, serial) =>
      listAndroidCrashReports(this.runner, sdk, serial, options)
    )
  }

  async getCrashReport(
    deviceId: string,
    crashId: string,
    options?: AndroidGetCrashReportOptions
  ): Promise<AndroidCrashReport> {
    return this.withSerial(deviceId, (sdk, serial) =>
      getAndroidCrashReport(this.runner, sdk, serial, crashId, options)
    )
  }

  async exec(
    deviceId: string,
    command: string,
    options?: AndroidExecOptions
  ): Promise<AndroidExecResult> {
    return this.withSerial(deviceId, (sdk, serial) =>
      androidExec(this.runner, sdk, serial, command, options)
    )
  }

  dispose(): void {
    this.streams.stopAll()
  }

  private async withSerial<T>(
    deviceId: string,
    run: (sdk: AndroidSdkPaths, serial: string) => Promise<T>
  ): Promise<T> {
    return run(this.requireSdk(), await this.resolveDeviceId(deviceId))
  }

  private requireSdk(): AndroidSdkPaths {
    return this.sdkState.require()
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
