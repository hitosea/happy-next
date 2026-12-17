import type { AndroidCommandRunner } from './commandRunner'
import type { ScrcpyClipboardDelivery } from './scrcpyClipboard'
import {
  ScrcpyStreamSession,
  type ConnectSocketFn,
  type SpawnServerFn
} from './scrcpySession'
import type { AndroidSdkPaths } from './sdkDiscovery'
import {
  DEFAULT_ANDROID_QUALITY_PRESET,
  resolveAndroidQualityConfig,
  type AndroidQualityPreset,
  type AndroidSessionInfo
} from './types'
import type { ScrcpyVideoRegistry } from './videoRegistry'

export type AndroidStreamHandle = {
  close: () => void
  readonly quality: AndroidQualityPreset
}

export type StartAndroidStreamParams = {
  runner: AndroidCommandRunner
  sdk: AndroidSdkPaths
  serial: string
  jarPath: string
  quality: AndroidQualityPreset
  registry: ScrcpyVideoRegistry
  clipboardAutosync?: boolean
  onClipboard?: ScrcpyClipboardDelivery
  preserveSubscribers?: boolean
  spawnServer?: SpawnServerFn
  connectSocket?: ConnectSocketFn
}

export type StartAndroidStream = (
  params: StartAndroidStreamParams
) => Promise<{ info: AndroidSessionInfo; handle: AndroidStreamHandle }>

export function buildAndroidSessionInfo(
  serial: string,
  quality: AndroidQualityPreset,
  videoSize?: { width: number; height: number } | null
): AndroidSessionInfo {
  return {
    deviceId: serial,
    platform: 'android',
    streamCodec: 'h264',
    quality,
    qualityConfig: resolveAndroidQualityConfig(quality),
    ...(videoSize ? { videoSize } : {})
  }
}

export const defaultStartAndroidStream: StartAndroidStream = async ({
  runner,
  sdk,
  serial,
  jarPath,
  quality,
  registry,
  clipboardAutosync,
  onClipboard,
  preserveSubscribers,
  spawnServer,
  connectSocket
}) => {
  const qualityConfig = resolveAndroidQualityConfig(quality)
  let session: ScrcpyStreamSession | null = null

  // Register before startup so initial meta, SPS/PPS config, and IDR keyframe enter the replay cache.
  const token = registry.register(
    serial,
    () => session?.close(),
    quality,
    { preserveSubscribers }
  )

  try {
    session = await ScrcpyStreamSession.start(
      {
        runner,
        sdk,
        serial,
        localJarPath: jarPath,
        maxSize: qualityConfig.maxSize,
        maxFps: qualityConfig.maxFps,
        videoBitRate: qualityConfig.videoBitRate,
        clipboardAutosync: clipboardAutosync ?? Boolean(onClipboard),
        spawnServer,
        connectSocket
      },
      {
        onMeta: (meta) => registry.pushMeta(serial, meta, token),
        onFrame: (frame) => registry.pushFrame(serial, frame, token),
        onError: () => registry.stop(serial, token),
        onClose: () => registry.stop(serial, token),
        onClipboard
      }
    )
  } catch (error) {
    registry.stop(serial, token)
    throw error
  }

  registry.attachControl(serial, session, token)

  let closed = false
  return {
    info: buildAndroidSessionInfo(serial, quality, session.videoSize()),
    handle: {
      quality,
      close: () => {
        if (closed) {
          return
        }
        closed = true
        session?.close()
        registry.stop(serial, token)
      }
    }
  }
}

export type AndroidStreamControllerDeps = {
  runner: AndroidCommandRunner
  sdk: () => AndroidSdkPaths
  ensureJar: () => Promise<string>
  registry: ScrcpyVideoRegistry
  startStreamSession?: StartAndroidStream
  defaultQuality?: AndroidQualityPreset
  clipboardAutosync?: boolean
  onClipboard?: ScrcpyClipboardDelivery
  spawnServer?: SpawnServerFn
  connectSocket?: ConnectSocketFn
}

/**
 * Manages active scrcpy sessions per device serial, deduplicating concurrent starts
 * and handling clean stream restarts when switching quality presets.
 */
export class AndroidStreamController {
  private readonly handles = new Map<string, AndroidStreamHandle>()
  private readonly starts = new Map<string, Promise<AndroidSessionInfo>>()
  private readonly qualityByDevice = new Map<string, AndroidQualityPreset>()
  private readonly startStreamSession: StartAndroidStream
  private readonly defaultQuality: AndroidQualityPreset

  constructor(private readonly deps: AndroidStreamControllerDeps) {
    this.startStreamSession = deps.startStreamSession ?? defaultStartAndroidStream
    this.defaultQuality = deps.defaultQuality ?? DEFAULT_ANDROID_QUALITY_PRESET
  }

  getQuality(serial: string): AndroidQualityPreset {
    return this.qualityByDevice.get(serial) ?? this.defaultQuality
  }

  async start(
    serial: string,
    options?: { quality?: AndroidQualityPreset }
  ): Promise<AndroidSessionInfo> {
    const requestedQuality = options?.quality ?? this.getQuality(serial)
    resolveAndroidQualityConfig(requestedQuality)
    this.qualityByDevice.set(serial, requestedQuality)

    const inFlight = this.starts.get(serial)
    if (inFlight) {
      const existingInfo = await inFlight
      if (existingInfo.quality === requestedQuality) {
        return existingInfo
      }
      return this.restartWithQuality(serial, requestedQuality)
    }

    const active = this.handles.get(serial)
    if (active && this.deps.registry.has(serial)) {
      if (active.quality === requestedQuality) {
        const meta = this.deps.registry.meta(serial)
        return buildAndroidSessionInfo(
          serial,
          requestedQuality,
          meta ? { width: meta.width, height: meta.height } : undefined
        )
      }
      return this.restartWithQuality(serial, requestedQuality)
    }

    return this.launch(serial, requestedQuality, false)
  }

  /**
   * Switches the quality preset for `serial`. If a scrcpy stream is currently running
   * at a different preset, cleanly restarts it with the new `max_size`/`max_fps`/`video_bit_rate`
   * while keeping video subscribers attached.
   */
  async setQuality(
    serial: string,
    preset: AndroidQualityPreset
  ): Promise<AndroidSessionInfo | null> {
    resolveAndroidQualityConfig(preset)
    this.qualityByDevice.set(serial, preset)

    const inFlight = this.starts.get(serial)
    if (inFlight) {
      const current = await inFlight
      if (current.quality === preset) {
        return current
      }
      return this.restartWithQuality(serial, preset)
    }

    const active = this.handles.get(serial)
    if (!active || !this.deps.registry.has(serial)) {
      return null
    }
    if (active.quality === preset) {
      const meta = this.deps.registry.meta(serial)
      return buildAndroidSessionInfo(
        serial,
        preset,
        meta ? { width: meta.width, height: meta.height } : undefined
      )
    }
    return this.restartWithQuality(serial, preset)
  }

  stop(serial: string): void {
    const handle = this.handles.get(serial)
    this.handles.delete(serial)
    if (handle) {
      handle.close()
    } else {
      this.deps.registry.stop(serial)
    }
  }

  stopAll(): void {
    for (const serial of Array.from(this.handles.keys())) {
      this.stop(serial)
    }
    this.deps.registry.stopAll()
  }

  private async restartWithQuality(
    serial: string,
    quality: AndroidQualityPreset
  ): Promise<AndroidSessionInfo> {
    // Preserve subscribers while replacing the active scrcpy session with new encoder settings.
    this.handles.delete(serial)
    return this.launch(serial, quality, true)
  }

  private async launch(
    serial: string,
    quality: AndroidQualityPreset,
    preserveSubscribers: boolean
  ): Promise<AndroidSessionInfo> {
    const task = (async () => {
      const jarPath = await this.deps.ensureJar()
      const { info, handle } = await this.startStreamSession({
        runner: this.deps.runner,
        sdk: this.deps.sdk(),
        serial,
        jarPath,
        quality,
        registry: this.deps.registry,
        clipboardAutosync: this.deps.clipboardAutosync,
        onClipboard: this.deps.onClipboard,
        preserveSubscribers,
        spawnServer: this.deps.spawnServer,
        connectSocket: this.deps.connectSocket
      })
      this.handles.set(serial, handle)
      return info
    })()

    this.starts.set(serial, task)
    try {
      return await task
    } finally {
      if (this.starts.get(serial) === task) {
        this.starts.delete(serial)
      }
    }
  }
}
