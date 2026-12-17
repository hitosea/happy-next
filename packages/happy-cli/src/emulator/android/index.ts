export {
  AndroidEmulatorBackend,
  type AndroidAppFacade,
  type AndroidClipboardFacade,
  type AndroidEmulatorBackendOptions
} from './androidEmulatorBackend'

export {
  ANDROID_QUALITY_PRESETS,
  DEFAULT_ANDROID_QUALITY_PRESET,
  resolveAndroidQualityConfig,
  type AndroidAxBounds,
  type AndroidAxNode,
  type AndroidBackendAvailability,
  type AndroidBootAvdOptions,
  type AndroidCrashReport,
  type AndroidCrashSummary,
  type AndroidDevice,
  type AndroidDeviceKind,
  type AndroidDeviceResolution,
  type AndroidDeviceState,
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
  type AndroidQualityConfig,
  type AndroidQualityPreset,
  type AndroidSessionInfo,
  type AndroidTouchPhase,
  type AndroidUninstallAppOptions,
  type AndroidVideoEvent,
  type AndroidVideoFrame,
  type AndroidVideoMeta,
  type AndroidVideoSubscriber
} from './types'

export {
  AndroidEmulatorError,
  errorMessage,
  type AndroidEmulatorErrorCode
} from './errors'

export {
  AndroidSdkState,
  discoverAndroidSdk,
  discoverAndroidSdkFromHost,
  findExecutableOnPath,
  isRunnableFile,
  type AndroidSdkPaths,
  type DiscoverAndroidSdkOptions
} from './sdkDiscovery'

export {
  SCRCPY_SERVER_ENV_VAR,
  SCRCPY_SERVER_VERSION,
  ensureScrcpyServerJar,
  isScrcpyServerJarReady,
  resolveHappyDataDir,
  scrcpyServerEnvOverride,
  scrcpyServerJarPath,
  type EnsureScrcpyServerOptions,
  type ScrcpyServerPathOptions
} from './scrcpyServerDownload'

export {
  adbDevicesArgs,
  adbShellArgs,
  bootCompletedArgs,
  isBootCompleted,
  parseAdbDevices,
  parseWmSize,
  wmSizeArgs,
  type AndroidAdbDevice,
  type AndroidAdbDeviceState
} from './adbDevices'

export { bootAvdArgs, emuKillArgs, listAvdsArgs, parseAvdList } from './avdManager'

export {
  findRunningAvdSerial,
  listAndroidDevices,
  listAvdNames,
  listConfirmedAdbDevices,
  listConfirmedAdbSerials,
  listRunningAdbDevices,
  mergeAndroidDevices,
  resolveRunningAvdNames
} from './deviceInventory'

export { readAndroidDeviceMetadata, type AndroidDeviceSystemMetadata } from './deviceMetadata'

export {
  bootAndroidDevice,
  type AndroidBootInternalOptions,
  type SpawnEmulatorFn
} from './avdBoot'

export {
  ensureAdbOk,
  execFileAndroidBinaryCommandRunner,
  execFileAndroidCommandRunner,
  quotePosixShell,
  type AndroidBinaryCommandResult,
  type AndroidBinaryCommandRunner,
  type AndroidCommandOptions,
  type AndroidCommandResult,
  type AndroidCommandRunner
} from './commandRunner'

export { FrameBuffer } from './frameBuffer'
export { parseH264SpsPictureSize } from './h264Sps'
export {
  MAX_PENDING_CHUNKS,
  parseScrcpyVideoFrames,
  parseScrcpyVideoMeta
} from './scrcpyVideoParser'

export {
  SCRCPY_CLIPBOARD_TEXT_MAX_BYTES,
  SCRCPY_CONTROL_MSG_TYPE,
  SCRCPY_INJECT_TEXT_MAX_BYTES,
  SCRCPY_POINTER_ID_GENERIC_FINGER,
  decodeSetClipboardText,
  encodeInjectKeycode,
  encodeInjectText,
  encodeInjectTouchEvent,
  encodeSetClipboard,
  encodeUhidCreate,
  encodeUhidInput,
  splitScrcpyInjectText,
  type ScrcpyKeyAction,
  type ScrcpyTouchAction
} from './scrcpyProtocol'

export {
  SCRCPY_CLIPBOARD_ECHO_WINDOW_MS,
  ScrcpyDeviceClipboard,
  takeScrcpyClipboardTexts,
  type ScrcpyClipboardDelivery
} from './scrcpyClipboard'

export {
  SCRCPY_UHID_KEYBOARD_READY_MS,
  claimScrcpyUhidKeyboard,
  createScrcpyUhidKeyboard,
  pressScrcpyUhidKey
} from './scrcpyUhidKeyboard'

export {
  SCRCPY_DEVICE_JAR_PATH,
  pushScrcpyServerArgs,
  scrcpyForwardArgs,
  scrcpyRemoveForwardArgs,
  startScrcpyServerArgs,
  type ScrcpyServerOptions
} from './scrcpyDeploy'

export {
  ScrcpyStreamSession,
  type ConnectSocketFn,
  type ScrcpyControlTarget,
  type ScrcpyStreamCallbacks,
  type ScrcpyStreamOptions,
  type SpawnServerFn
} from './scrcpySession'

export { MAX_GOP_FRAMES, ScrcpyVideoRegistry } from './videoRegistry'

export {
  AndroidStreamController,
  buildAndroidSessionInfo,
  defaultStartAndroidStream,
  type AndroidStreamControllerDeps,
  type AndroidStreamHandle,
  type StartAndroidStream,
  type StartAndroidStreamParams
} from './streamController'

export {
  androidButtonKeycode,
  normalizedToDevicePixels,
  orientationToUserRotation,
  touchPhaseToScrcpyAction
} from './inputMapping'

export {
  androidButton,
  androidDoubleTap,
  androidExec,
  androidLongPress,
  androidRotate,
  androidSwipe,
  androidTap,
  androidTypeText
} from './inputCommands'

export {
  sendScrcpyButton,
  sendScrcpyDoubleTap,
  sendScrcpyGesture,
  sendScrcpyLongPress,
  sendScrcpyTap,
  sendScrcpyTouch
} from './scrcpyControlInput'

export {
  SCRCPY_PASTE_SETTLE_MS,
  sendScrcpyHidKey,
  sendScrcpyInOrder,
  sendScrcpyKey,
  sendScrcpyText
} from './scrcpyInputQueue'

export { AndroidDeviceInput, type AndroidDeviceInputDeps } from './deviceInput'

export {
  installApkArgs,
  listPackagesArgs,
  monkeyLaunchArgs,
  parseLauncherActivity,
  parsePackageList,
  queryLauncherActivitiesArgs,
  startActivityArgs,
  startLauncherActivityArgs,
  terminateAppArgs,
  uninstallAppArgs
} from './appControl'

export { permissionArgs } from './permissions'
export { clearLogcatArgs, logcatArgs, parseLogcatLine } from './logcat'
export { parseAndroidBounds, parseUiAutomatorXml } from './uiautomatorTree'

export {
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
  parseAndroidCrashLogcat,
  setAndroidClipboard,
  setAndroidPermission,
  terminateAndroidApp,
  uninstallAndroidApp
} from './capabilities'

export {
  isUSKeyboardText,
  lookupUsHidKey,
  planAndroidTextInput,
  type AndroidTextInputPlan
} from './textInputPlan'
