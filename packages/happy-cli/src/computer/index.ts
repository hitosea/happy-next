export {
  ComputerError,
  ComputerManagerError,
  ComputerSafetyError,
  isComputerErrorCode,
  toComputerControlError,
} from './errors';

export {
  ComputerTreeBaselines,
  diffComputerTreeText,
  formatIndexRanges,
  joinComputerTreeText,
  parseComputerTreeText,
  renumberComputerTreeLine,
  type ComputerTreeBaseline,
  type ComputerTreeBaselinesOptions,
  type ComputerTreeDiff,
  type ComputerTreeElement,
  type ComputerTreeText,
} from './treeDiff';

export {
  BLOCKED_APPS_ENV_VAR,
  DEFAULT_BLOCKED_APPS,
  REDACTED_VALUE,
  assertComputerAppAllowed,
  assertComputerKeyComboAllowed,
  findComputerBlockedKeyCombo,
  getBlockedApps,
  isBlockedApp,
  isPasswordLikeField,
  isSensitiveApp,
  isSystemShortcutBlocked,
  normalizeComputerModifiers,
  normalizeKeyCombo,
  parseBlockedApps,
  parsePidSelector,
  resolveComputerModifierKey,
  redactComputerTreeText,
  redactSensitiveText,
  redactSensitiveTreeText,
  sanitizeComputerTreeText,
} from './safety';

export {
  ComputerManager,
  type ComputerManagerOptions,
  type ComputerStreamChannelSummary,
} from './manager';

export {
  buildCapabilities,
  DEFAULT_PROVIDER_SUPPORTS,
  detectImageDimensions,
  parseJpegDimensions,
  parsePngDimensions,
  toComputerHostPlatform,
  type ComputerProvider,
  type ComputerProviderActionMethod,
  type ComputerProviderPointerMethod,
  type ComputerProviderStreamInputParams,
  type ComputerResolvedStreamContext,
} from './provider';

export {
  mapNativeError,
  NativeBridgeProvider,
  normalizeNativeActionResult,
  normalizeNativeSnapshot,
  normalizeNativeSnapshotResult,
  type NativeBridgeProviderOptions,
  type NativeRequestEnvelope,
} from './nativeBridge';

export {
  MACOS_HELPER_APP_NAME,
  MACOS_HELPER_BINARY_NAME,
  MACOS_HELPER_BUNDLE_NAME,
  MACOS_HELPER_CODE_IDENTIFIER,
  MACOS_HELPER_PKG_INFO,
  MACOS_NO_PERMISSION_PROMPT_ENV,
  MACOS_PERMISSION_PROMPT_COOLDOWN_MS,
  MACOS_SIGNING_IDENTITY_NAME,
  MACOS_TOKEN_ENV_NAME,
  MacOSComputerProvider,
  buildMacOSHelperInfoPlist,
  buildMacOSPermissionsArgs,
  buildMacOSStreamArgs,
  buildMacOSSwiftcArgs,
  computeMacOSHelperSourceHash,
  createMacOSComputerProvider,
  ensureMacOSComputerBinary,
  ensureStableSigningIdentity,
  hashSourceDirectory,
  isMacOSHelperSigned,
  maybePromptForMissingPermission,
  probeMacOSComputerHelper,
  probeMacOSPermissions,
  readMacOSHelperSignatureStatus,
  resetMacOSPermissionPromptCooldown,
  resolveMacOSHelperPaths,
  resolveMacOSHelperSourceDir,
  signMacOSHelperBinary,
  verifyMacOSHelperSignature,
  type MacOSComputerProviderOptions,
  type MacOSHelperEnsureOptions,
  type MacOSHelperPaths,
  type MacOSHelperProbeResult,
  type MacOSSigningIdentityResult,
  type MacOSSigningResult,
  type MaybePromptMacOSPermissionOptions,
} from './macosProvider';

export {
  WINDOWS_HELPER_NATIVE_RELATIVE_PATH,
  WINDOWS_RUNTIME_ENV,
  WindowsComputerProvider,
  buildWindowsOperationArgs,
  buildWindowsServeArgs,
  createWindowsComputerProvider,
  probeWindowsComputerHelper,
  resolveWindowsComputerHelperPaths,
  resolveWindowsPowerShellCandidates,
  runWindowsOperation,
  type WindowsComputerProviderOptions,
  type WindowsOperationOptions,
} from './windowsProvider';

export {
  LINUX_HELPER_NATIVE_RELATIVE_PATH,
  LINUX_PYTHON_ENV,
  LINUX_RUNTIME_ENV,
  LinuxComputerProvider,
  buildLinuxServeArgs,
  createLinuxComputerProvider,
  probeLinuxComputerDependencies,
  probeLinuxComputerHelper,
  resolveLinuxComputerHelperPaths,
  resolveLinuxPythonCandidates,
  runLinuxOperation,
  type LinuxComputerProviderOptions,
  type LinuxDependencyProbeResult,
  type LinuxOperationOptions,
} from './linuxProvider';

export {
  buildComputerDoctorReport,
  createComputerDoctorReport,
  generateComputerDoctorReport,
  runComputerDoctor,
  type ComputerDoctorOptions,
} from './doctor';

export {
  JpegComputerCaptureStream,
  MacOSComputerCaptureStream,
  createComputerCaptureStream,
  formatQualityCommand,
  parseStreamReadyLine,
  type ComputerCaptureFrameFn,
  type ComputerCaptureFrameRequest,
  type ComputerCaptureJpegFrame,
  type ComputerCaptureStreamEvent,
  type ComputerCaptureStreamHandle,
  type ComputerCaptureStreamListener,
  type ComputerCaptureStreamOptions,
  type ComputerStreamReadyInfo,
} from './captureStream';

export {
  COMPUTER_DIRECT_DISABLED_ENV,
  COMPUTER_DIRECT_HOST_ENV,
  COMPUTER_DIRECT_PORT_ENV,
  ComputerDirectStreamServer,
  ComputerStreamDemandCoordinator,
  collectDirectStreamUrls,
  isComputerDirectStreamDisabled,
  timingSafeTokenMatches,
  type ComputerDirectStreamServerOptions,
  type ComputerStreamDemandCoordinatorOptions,
  type ComputerTargetDemandCounts,
} from './directStreamServer';

export {
  COMPUTER_ICE_SERVERS_ENV,
  COMPUTER_WEBRTC_DISABLED_ENV,
  ComputerWebRtcStreamServer,
  DEFAULT_COMPUTER_ICE_SERVERS,
  isComputerWebRtcStreamDisabled,
  parseComputerIceServers,
  type ComputerWebRtcStreamServerOptions,
  type WebRtcDataChannelLike,
  type WebRtcEventLike,
  type WebRtcEventUnsubscriber,
  type WebRtcPeerConnectionLike,
} from './webrtcStreamServer';

export {
  ComputerStreamBridge,
  convertStreamInputEvent,
  resolveNormalizedPointer,
  type ComputerOutboundStreamPacket,
  type ComputerStreamBridgeOptions,
  type ComputerStreamChannelStats,
  type ComputerStreamInputCall,
  type ComputerStreamSourceManager,
  type ComputerPointerResolution,
} from './streamBridge';
