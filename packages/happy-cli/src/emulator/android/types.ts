/**
 * Canonical types for the Android emulator & physical device backend.
 * Designed to align with the shared Happy emulator contract so Wave 2 can wire
 * them to `happy-wire` without shape mismatches.
 */

export type AndroidQualityPreset = 'smooth' | 'standard' | 'hd' | 'hd60' | 'native'

export type AndroidQualityConfig = {
  readonly maxSize: number
  readonly maxFps: number
  readonly videoBitRate: number
}

export const ANDROID_QUALITY_PRESETS: Readonly<Record<AndroidQualityPreset, AndroidQualityConfig>> = {
  smooth: { maxSize: 720, maxFps: 24, videoBitRate: 800_000 },
  standard: { maxSize: 1080, maxFps: 30, videoBitRate: 1_800_000 },
  hd: { maxSize: 1280, maxFps: 30, videoBitRate: 3_000_000 },
  hd60: { maxSize: 1440, maxFps: 60, videoBitRate: 5_000_000 },
  native: { maxSize: 0, maxFps: 60, videoBitRate: 8_000_000 }
} as const

export const DEFAULT_ANDROID_QUALITY_PRESET: AndroidQualityPreset = 'standard'

export type AndroidDeviceResolution = {
  width: number
  height: number
}

export type AndroidDeviceKind = 'physical' | 'avd'
export type AndroidDeviceState = 'booted' | 'shutdown' | 'offline'

export type AndroidDevice = {
  id: string
  platform: 'android'
  kind: AndroidDeviceKind
  name: string
  osVersion?: string
  apiLevel?: string
  state: AndroidDeviceState
  resolution?: AndroidDeviceResolution
  avdName?: string
}

export type AndroidBackendAvailability = {
  available: boolean
  devices: AndroidDevice[]
  message: string
  sdkPath?: string
  adbPath?: string
  emulatorPath?: string
}

export type AndroidSessionInfo = {
  deviceId: string
  platform: 'android'
  streamCodec: 'h264'
  quality: AndroidQualityPreset
  qualityConfig: AndroidQualityConfig
  videoSize?: AndroidDeviceResolution
}

export type AndroidTouchPhase = 'down' | 'move' | 'up' | 'begin' | 'end'

export type AndroidGesturePoint = {
  type?: AndroidTouchPhase
  x: number
  y: number
}

export type AndroidOrientation =
  | 'portrait'
  | 'landscape'
  | 'landscape_left'
  | 'portrait_upside_down'
  | 'landscape_right'

export type AndroidHardwareButton =
  | 'back'
  | 'home'
  | 'recents'
  | 'power'
  | 'volume_up'
  | 'volume_down'
  | 'menu'
  | 'enter'
  | 'tab'
  | 'backspace'
  | 'forward_delete'
  | 'escape'
  | 'dpad_up'
  | 'dpad_down'
  | 'dpad_left'
  | 'dpad_right'
  | 'move_home'
  | 'move_end'
  | 'page_up'
  | 'page_down'
  | (string & {})

export type AndroidPermissionOp = 'grant' | 'revoke' | 'reset'

export type AndroidAxBounds = {
  left: number
  top: number
  right: number
  bottom: number
}

export type AndroidAxNode = {
  className?: string
  text?: string
  resourceId?: string
  contentDesc?: string
  packageName?: string
  clickable?: boolean
  enabled?: boolean
  focused?: boolean
  bounds?: AndroidAxBounds
  children: AndroidAxNode[]
}

export type AndroidLogcatEntry = {
  timestamp?: string
  pid?: number
  tid?: number
  level?: string
  tag?: string
  message: string
}

export type AndroidLogcatOptions = {
  lines?: number
  filters?: readonly string[]
}

export type AndroidCrashSummary = {
  id: string
  processName: string
  timestamp?: string
  sizeBytes?: number
}

export type AndroidCrashReport = {
  id: string
  processName?: string
  timestamp?: string
  content: string
  truncated: boolean
}

export type AndroidListCrashReportsOptions = {
  limit?: number
  processName?: string
}

export type AndroidGetCrashReportOptions = {
  maxBytes?: number
}

export type AndroidExecResult = {
  stdout: string
  stderr: string
  exitCode: number
}

export type AndroidExecOptions = {
  timeoutMs?: number
  allowNonZeroExit?: boolean
}

export type AndroidInstallAppOptions = {
  reinstall?: boolean
  grantPermissions?: boolean
}

export type AndroidUninstallAppOptions = {
  keepData?: boolean
}

export type AndroidListAppsOptions = {
  thirdPartyOnly?: boolean
  systemOnly?: boolean
}

export type AndroidBootAvdOptions = {
  noSnapshot?: boolean
  noWindow?: boolean
  noBootAnim?: boolean
  gpu?: string
  bootTimeoutMs?: number
  pollIntervalMs?: number
}

export type AndroidVideoMeta = {
  codecId: string
  width: number
  height: number
}

export type AndroidVideoFrame = {
  config: boolean
  keyFrame: boolean
  pts: bigint
  /** Annex-B H.264 NAL units as emitted by scrcpy-server. */
  data: Buffer
}

export type AndroidVideoEvent =
  | { type: 'meta'; meta: AndroidVideoMeta }
  | { type: 'frame'; frame: AndroidVideoFrame }
  | { type: 'end' }

export type AndroidVideoSubscriber = (event: AndroidVideoEvent) => void

export function resolveAndroidQualityConfig(
  preset: AndroidQualityPreset = DEFAULT_ANDROID_QUALITY_PRESET
): AndroidQualityConfig {
  const config = ANDROID_QUALITY_PRESETS[preset]
  if (!config) {
    throw new Error(`Unknown Android quality preset: ${String(preset)}`)
  }
  return config
}
