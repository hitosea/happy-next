export {
  EmulatorManager,
  EmulatorManagerError,
  parseJpegDimensions,
  toEmulatorControlError,
  type EmulatorActiveStreamSession,
  type EmulatorDeviceVideoEvent,
  type EmulatorDeviceVideoSubscriber,
  type EmulatorManagerOptions,
  type EmulatorManagerSessionEvent,
} from './manager';

export {
  EmulatorStreamBridge,
  type EmulatorOutboundStreamPacket,
  type EmulatorStreamBridgeOptions,
  type EmulatorStreamChannelStats,
} from './streamBridge';

export {
  collectDirectStreamUrls,
  EMULATOR_DIRECT_DISABLED_ENV,
  EMULATOR_DIRECT_HOST_ENV,
  EMULATOR_DIRECT_PORT_ENV,
  EmulatorDirectStreamServer,
  EmulatorStreamDemandCoordinator,
  isEmulatorDirectStreamDisabled,
  type EmulatorDeviceDemandCounts,
  type EmulatorDirectStreamServerOptions,
  type EmulatorStreamDemandCoordinatorOptions,
} from './directStreamServer';

export {
  DEFAULT_EMULATOR_ICE_SERVERS,
  EMULATOR_ICE_SERVERS_ENV,
  EMULATOR_WEBRTC_DISABLED_ENV,
  EmulatorWebRtcStreamServer,
  isEmulatorWebRtcStreamDisabled,
  parseEmulatorIceServers,
  type EmulatorWebRtcStreamServerOptions,
  type WebRtcDataChannelLike,
  type WebRtcEventLike,
  type WebRtcEventUnsubscriber,
  type WebRtcPeerConnectionLike,
} from './webrtcStreamServer';

export {
  AndroidEmulatorBackend,
  AndroidEmulatorError,
  type AndroidEmulatorBackendOptions,
} from './android';

export {
  IosEmulatorBackend,
  IosEmulatorError,
  IosPhysicalBackend,
  setupWda,
  type IosEmulatorBackendOptions,
  type IosPhysicalBackendOptions,
  type WdaSetupOptions,
  type WdaSetupResult,
} from './ios';

export * as androidEmulator from './android';
export * as iosEmulator from './ios';
