import * as z from 'zod';
import {
  normalizeProjectPath,
  normalizeProjectSettingsKey,
  parseProjectSettingsKey,
} from './projectSettings';

/**
 * Shared Mobile Emulator wire contract (Zod schemas, TypeScript types, and quality preset specs)
 * consumed by happy-cli, happy-server, and happy-app.
 *
 * Ownership scope: emulator devices attach to a Project key `<machineId>:<normalizedPath>`
 * (`projectKey`), shared across all sessions within that project rather than bound to a single session.
 */

// ─── Project Ownership Helpers ────────────────────────────────

export const EmulatorProjectScopeSchema = z.object({
  projectKey: z.string().trim().min(1),
  machineId: z.string().trim().min(1),
  projectPath: z.string().trim().min(1),
});
export type EmulatorProjectScope = z.infer<typeof EmulatorProjectScopeSchema>;

/**
 * Builds the canonical `<machineId>:<normalizedPath>` project key used to scope
 * emulator attachment and streaming sessions.
 */
export function buildEmulatorProjectKey(machineId: string, projectPath: string): string {
  return normalizeProjectSettingsKey(machineId, projectPath);
}

/**
 * Parses a canonical `<machineId>:<normalizedPath>` project key back into its components.
 */
export function parseEmulatorProjectKey(
  projectKey: string,
): { machineId: string; projectPath: string } | null {
  const parsed = parseProjectSettingsKey(projectKey);
  if (!parsed) {
    return null;
  }
  return {
    machineId: parsed.machineId,
    projectPath: parsed.path,
  };
}

/**
 * Normalizes a project directory path for emulator ownership matching.
 */
export function normalizeEmulatorProjectPath(rawPath: string): string {
  return normalizeProjectPath(rawPath);
}

// ─── Core Enums & Quality Preset Specs ────────────────────────

export const EMULATOR_PLATFORMS = ['android', 'ios'] as const;
export const EmulatorPlatformSchema = z.enum(EMULATOR_PLATFORMS);
export type EmulatorPlatform = z.infer<typeof EmulatorPlatformSchema>;

export const EMULATOR_DEVICE_KINDS = ['physical', 'avd', 'simulator'] as const;
export const EmulatorDeviceKindSchema = z.enum(EMULATOR_DEVICE_KINDS);
export type EmulatorDeviceKind = z.infer<typeof EmulatorDeviceKindSchema>;

export const EMULATOR_DEVICE_STATES = ['booted', 'shutdown', 'offline'] as const;
export const EmulatorDeviceStateSchema = z.enum(EMULATOR_DEVICE_STATES);
export type EmulatorDeviceState = z.infer<typeof EmulatorDeviceStateSchema>;

export const EMULATOR_ORIENTATIONS = ['portrait', 'landscape'] as const;
export const EmulatorOrientationSchema = z.enum(EMULATOR_ORIENTATIONS);
export type EmulatorOrientation = z.infer<typeof EmulatorOrientationSchema>;

export const EMULATOR_QUALITY_ORDER = ['smooth', 'standard', 'hd', 'hd60', 'native'] as const;
export const EmulatorQualityPresetSchema = z.enum(EMULATOR_QUALITY_ORDER);
export type EmulatorQualityPreset = z.infer<typeof EmulatorQualityPresetSchema>;

/** Default speed-first quality preset. */
export const DEFAULT_EMULATOR_QUALITY: EmulatorQualityPreset = 'smooth';

export const EmulatorAndroidQualitySpecSchema = z.object({
  /** Maximum video dimension target in pixels (720, 1080, 1280, 1440, or 0 for native unscaled). */
  maxSize: z.number().int().nonnegative(),
  /** Maximum encoded frame rate in FPS (24, 30, or 60). */
  maxFps: z.number().int().positive(),
  /** Target video bitrate in bits per second (e.g. 1_000_000 for 1 Mbps). */
  bitRateBps: z.number().int().positive(),
});
export type EmulatorAndroidQualitySpec = z.infer<typeof EmulatorAndroidQualitySpecSchema>;

export const EmulatorIosQualitySpecSchema = z.object({
  /** Maximum frame dimension target in pixels (720, 1080, 1280, 1440, or 0 for native unscaled). */
  maxSize: z.number().int().nonnegative(),
  /** Maximum capture frame rate in FPS (24, 30, or 60). */
  maxFps: z.number().int().positive(),
  /** Target H.264 bitrate in bits per second when ffmpeg transcoding is available. */
  bitRateBps: z.number().int().positive().optional(),
  /** Fallback JPEG compression quality (1-100). */
  jpegQuality: z.number().int().min(1).max(100),
});
export type EmulatorIosQualitySpec = z.infer<typeof EmulatorIosQualitySpecSchema>;

export const EmulatorQualitySpecSchema = z.object({
  preset: EmulatorQualityPresetSchema,
  label: z.string().min(1),
  android: EmulatorAndroidQualitySpecSchema,
  ios: EmulatorIosQualitySpecSchema,
});
export type EmulatorQualitySpec = z.infer<typeof EmulatorQualitySpecSchema>;

export const EMULATOR_QUALITY_SPECS: Readonly<Record<EmulatorQualityPreset, EmulatorQualitySpec>> = {
  smooth: {
    preset: 'smooth',
    label: 'Smooth',
    android: { maxSize: 720, maxFps: 24, bitRateBps: 800_000 },
    ios: { maxSize: 720, maxFps: 24, bitRateBps: 800_000, jpegQuality: 55 },
  },
  standard: {
    preset: 'standard',
    label: 'Standard',
    android: { maxSize: 1080, maxFps: 30, bitRateBps: 1_800_000 },
    ios: { maxSize: 1080, maxFps: 30, bitRateBps: 1_800_000, jpegQuality: 70 },
  },
  hd: {
    preset: 'hd',
    label: 'HD',
    android: { maxSize: 1280, maxFps: 30, bitRateBps: 3_000_000 },
    ios: { maxSize: 1280, maxFps: 30, bitRateBps: 3_000_000, jpegQuality: 82 },
  },
  hd60: {
    preset: 'hd60',
    label: 'Ultra',
    android: { maxSize: 1440, maxFps: 60, bitRateBps: 5_000_000 },
    ios: { maxSize: 1440, maxFps: 60, bitRateBps: 5_000_000, jpegQuality: 88 },
  },
  native: {
    preset: 'native',
    label: 'Native',
    android: { maxSize: 0, maxFps: 60, bitRateBps: 8_000_000 },
    ios: { maxSize: 0, maxFps: 60, bitRateBps: 8_000_000, jpegQuality: 95 },
  },
};

export function isEmulatorQualityPreset(value: string | null | undefined): value is EmulatorQualityPreset {
  return (EMULATOR_QUALITY_ORDER as readonly string[]).includes(value ?? '');
}

export function getEmulatorQualitySpec(
  preset?: EmulatorQualityPreset | null,
): EmulatorQualitySpec {
  if (preset && isEmulatorQualityPreset(preset)) {
    return EMULATOR_QUALITY_SPECS[preset];
  }
  return EMULATOR_QUALITY_SPECS[DEFAULT_EMULATOR_QUALITY];
}

// ─── Core Models ──────────────────────────────────────────────

export const EmulatorDeviceSchema = z.object({
  /** Canonical device identifier (ADB serial, AVD name, or iOS Simulator UDID). */
  id: z.string().trim().min(1),
  /** Human-readable display name (e.g. `Pixel 8 API 35`, `iPhone 16 Pro`). */
  name: z.string().trim().min(1),
  platform: EmulatorPlatformSchema,
  kind: EmulatorDeviceKindSchema,
  state: EmulatorDeviceStateSchema,
  osVersion: z.string().trim().min(1).optional(),
  apiLevel: z.number().int().positive().optional(),
  model: z.string().trim().min(1).optional(),
  /** Android AVD profile name, linking a booted `emulator-5554` serial to its AVD definition. */
  avdName: z.string().trim().min(1).optional(),
  /** iOS simulator runtime identifier (e.g. `com.apple.CoreSimulator.SimRuntime.iOS-18-2`). */
  runtime: z.string().trim().min(1).optional(),
  screenWidth: z.number().int().positive().optional(),
  screenHeight: z.number().int().positive().optional(),
  densityDpi: z.number().positive().optional(),
  scaleFactor: z.number().positive().optional(),
  orientation: EmulatorOrientationSchema.optional(),
  /** Project key currently holding an attachment to this device, if any. */
  attachedProjectKey: z.string().trim().min(1).nullable().optional(),
});
export type EmulatorDevice = z.infer<typeof EmulatorDeviceSchema>;

export const EmulatorPlatformAvailabilitySchema = z.object({
  available: z.boolean(),
  reason: z.string().optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  toolPaths: z.record(z.string(), z.string()).optional(),
  deviceCount: z.number().int().nonnegative().optional(),
});
export type EmulatorPlatformAvailability = z.infer<typeof EmulatorPlatformAvailabilitySchema>;

export const EmulatorHostPlatformSchema = z.enum(['darwin', 'linux', 'win32', 'unknown']);
export type EmulatorHostPlatform = z.infer<typeof EmulatorHostPlatformSchema>;

export const EmulatorIceServerSchema = z.union([
  z.string().trim().min(1),
  z.object({
    urls: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  }),
]);
export type EmulatorIceServer = z.infer<typeof EmulatorIceServerSchema>;

export const EmulatorDirectStreamEndpointSchema = z.object({
  /** Candidate direct WebSocket URLs (loopback + LAN IPv4), e.g. `ws://192.168.1.10:54321/emulator`. */
  urls: z.array(z.string().trim().min(1)).default([]),
  /** Ephemeral per-daemon bearer token delivered only inside E2EE RPC responses. */
  token: z.string().min(1),
  /** Direct stream protocol version. */
  version: z.number().int().positive().default(1),
  /** Whether the daemon supports WebRTC DataChannel P2P direct streaming (enables HTTPS cross-machine LAN & WAN P2P). */
  webrtc: z.boolean().optional(),
  /** Optional ICE servers (STUN/TURN) advertised by the daemon for P2P NAT traversal. */
  iceServers: z.array(EmulatorIceServerSchema).optional(),
});
export type EmulatorDirectStreamEndpoint = z.infer<typeof EmulatorDirectStreamEndpointSchema>;

export const EmulatorAvailabilitySchema = z.object({
  machineId: z.string().trim().min(1).optional(),
  hostPlatform: EmulatorHostPlatformSchema.optional(),
  android: EmulatorPlatformAvailabilitySchema,
  ios: EmulatorPlatformAvailabilitySchema,
  checkedAt: z.number().int().nonnegative().optional(),
  /** Optional LAN/loopback direct WebSocket endpoint for low-latency E2EE video & input. */
  directStream: EmulatorDirectStreamEndpointSchema.optional(),
});
export type EmulatorAvailability = z.infer<typeof EmulatorAvailabilitySchema>;

export const EMULATOR_SESSION_STATUSES = [
  'starting',
  'attached',
  'streaming',
  'paused',
  'error',
  'detached',
] as const;
export const EmulatorSessionStatusSchema = z.enum(EMULATOR_SESSION_STATUSES);
export type EmulatorSessionStatus = z.infer<typeof EmulatorSessionStatusSchema>;

export const EmulatorSessionSummarySchema = z.object({
  projectKey: z.string().trim().min(1),
  machineId: z.string().trim().min(1),
  projectPath: z.string().trim().min(1),
  deviceId: z.string().trim().min(1),
  deviceName: z.string().trim().min(1).optional(),
  platform: EmulatorPlatformSchema,
  kind: EmulatorDeviceKindSchema.optional(),
  quality: EmulatorQualityPresetSchema.default(DEFAULT_EMULATOR_QUALITY),
  orientation: EmulatorOrientationSchema.default('portrait'),
  status: EmulatorSessionStatusSchema,
  screenWidth: z.number().int().positive().optional(),
  screenHeight: z.number().int().positive().optional(),
  streamId: z.string().trim().min(1).optional(),
  attachedAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  lastError: z.string().optional(),
});
export type EmulatorSessionSummary = z.infer<typeof EmulatorSessionSummarySchema>;

// ─── Shared Control Primitives ────────────────────────────────

/** Normalized coordinate in `[0, 1]` with top-left origin `(0, 0)` and bottom-right `(1, 1)`. */
export const EmulatorNormalizedCoordSchema = z.number().finite().min(0).max(1);
export type EmulatorNormalizedCoord = z.infer<typeof EmulatorNormalizedCoordSchema>;

/** Common target scope fields shared by emulator control requests. */
export const EmulatorTargetSchema = z.object({
  projectKey: z.string().trim().min(1).optional(),
  machineId: z.string().trim().min(1).optional(),
  projectPath: z.string().trim().min(1).optional(),
  deviceId: z.string().trim().min(1).optional(),
  platform: EmulatorPlatformSchema.optional(),
});
export type EmulatorTarget = z.infer<typeof EmulatorTargetSchema>;

export const EMULATOR_BUTTONS = [
  'back',
  'home',
  'recents',
  'power',
  'volume_up',
  'volume_down',
  'lock',
  'menu',
] as const;
export const EmulatorButtonSchema = z.enum(EMULATOR_BUTTONS);
export type EmulatorButton = z.infer<typeof EmulatorButtonSchema>;

export const EmulatorActionAckResponseSchema = z.object({
  ok: z.literal(true),
  durationMs: z.number().int().nonnegative().optional(),
});
export type EmulatorActionAckResponse = z.infer<typeof EmulatorActionAckResponseSchema>;

export const EMULATOR_ERROR_CODES = [
  'invalid_request',
  'unavailable',
  'device_not_found',
  'device_offline',
  'not_attached',
  'already_attached',
  'boot_failed',
  'boot_timeout',
  'unsupported_platform',
  'unsupported_action',
  'command_failed',
  'timeout',
  'internal_error',
] as const;
export const EmulatorErrorCodeSchema = z.enum(EMULATOR_ERROR_CODES);
export type EmulatorErrorCode = z.infer<typeof EmulatorErrorCodeSchema>;

// ─── Phase 1 Action Request & Response Schemas ────────────────

// 1. devices
export const EmulatorDevicesRequestSchema = EmulatorTargetSchema.extend({
  includeOffline: z.boolean().default(true),
  refresh: z.boolean().default(false),
});
export type EmulatorDevicesRequest = z.infer<typeof EmulatorDevicesRequestSchema>;

export const EmulatorDevicesResponseSchema = z.object({
  devices: z.array(EmulatorDeviceSchema),
  availability: EmulatorAvailabilitySchema,
  sessions: z.array(EmulatorSessionSummarySchema).default([]),
});
export type EmulatorDevicesResponse = z.infer<typeof EmulatorDevicesResponseSchema>;

// 2. status
export const EmulatorStatusRequestSchema = EmulatorTargetSchema;
export type EmulatorStatusRequest = z.infer<typeof EmulatorStatusRequestSchema>;

export const EmulatorStatusResponseSchema = z.object({
  session: EmulatorSessionSummarySchema.nullable(),
  sessions: z.array(EmulatorSessionSummarySchema).default([]),
  availability: EmulatorAvailabilitySchema.optional(),
});
export type EmulatorStatusResponse = z.infer<typeof EmulatorStatusResponseSchema>;

// 3. attach / start
export const EmulatorAttachRequestSchema = EmulatorTargetSchema.extend({
  bootIfNeeded: z.boolean().default(true),
  rebind: z.boolean().default(false),
  quality: EmulatorQualityPresetSchema.default(DEFAULT_EMULATOR_QUALITY),
  orientation: EmulatorOrientationSchema.optional(),
  headless: z.boolean().optional(),
  coldBoot: z.boolean().optional(),
  focus: z.boolean().optional(),
  waitForReadyMs: z.number().int().positive().max(300_000).optional(),
});
export type EmulatorAttachRequest = z.infer<typeof EmulatorAttachRequestSchema>;

export const EmulatorStartRequestSchema = EmulatorAttachRequestSchema;
export type EmulatorStartRequest = EmulatorAttachRequest;

export const EmulatorAttachResponseSchema = z.object({
  session: EmulatorSessionSummarySchema,
  device: EmulatorDeviceSchema,
  booted: z.boolean().optional(),
});
export type EmulatorAttachResponse = z.infer<typeof EmulatorAttachResponseSchema>;

export const EmulatorStartResponseSchema = EmulatorAttachResponseSchema;
export type EmulatorStartResponse = EmulatorAttachResponse;

// 4. detach
export const EmulatorDetachRequestSchema = EmulatorTargetSchema.extend({
  stopStream: z.boolean().default(true),
});
export type EmulatorDetachRequest = z.infer<typeof EmulatorDetachRequestSchema>;

export const EmulatorDetachResponseSchema = z.object({
  detached: z.boolean(),
  deviceId: z.string().trim().min(1).optional(),
  projectKey: z.string().trim().min(1).optional(),
});
export type EmulatorDetachResponse = z.infer<typeof EmulatorDetachResponseSchema>;

// 5. shutdown
export const EmulatorShutdownRequestSchema = EmulatorTargetSchema.extend({
  force: z.boolean().default(false),
  managedOnly: z.boolean().optional(),
});
export type EmulatorShutdownRequest = z.infer<typeof EmulatorShutdownRequestSchema>;

export const EmulatorShutdownResponseSchema = z.object({
  shutdown: z.boolean(),
  deviceId: z.string().trim().min(1).optional(),
  projectKey: z.string().trim().min(1).optional(),
});
export type EmulatorShutdownResponse = z.infer<typeof EmulatorShutdownResponseSchema>;

// 6. setQuality
export const EmulatorSetQualityRequestSchema = EmulatorTargetSchema.extend({
  quality: EmulatorQualityPresetSchema,
});
export type EmulatorSetQualityRequest = z.infer<typeof EmulatorSetQualityRequestSchema>;

export const EmulatorSetQualityResponseSchema = z.object({
  quality: EmulatorQualityPresetSchema,
  spec: EmulatorQualitySpecSchema,
  session: EmulatorSessionSummarySchema.optional(),
});
export type EmulatorSetQualityResponse = z.infer<typeof EmulatorSetQualityResponseSchema>;

// 7. screenshot
export const EMULATOR_SCREENSHOT_FORMATS = ['png', 'jpeg', 'webp'] as const;
export const EmulatorScreenshotFormatSchema = z.enum(EMULATOR_SCREENSHOT_FORMATS);
export type EmulatorScreenshotFormat = z.infer<typeof EmulatorScreenshotFormatSchema>;

export const EMULATOR_SCREENSHOT_MIME_TYPES = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
} as const satisfies Record<EmulatorScreenshotFormat, string>;

export const EmulatorScreenshotMimeTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp']);
export type EmulatorScreenshotMimeType = z.infer<typeof EmulatorScreenshotMimeTypeSchema>;

export const EmulatorScreenshotRequestSchema = EmulatorTargetSchema.extend({
  format: EmulatorScreenshotFormatSchema.default('png'),
  quality: z.number().int().min(1).max(100).optional(),
  maxSize: z.number().int().positive().max(4096).optional(),
  savePath: z.string().trim().min(1).optional(),
});
export type EmulatorScreenshotRequest = z.infer<typeof EmulatorScreenshotRequestSchema>;

export const EmulatorScreenshotResponseSchema = z.object({
  format: EmulatorScreenshotFormatSchema,
  mimeType: EmulatorScreenshotMimeTypeSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  orientation: EmulatorOrientationSchema.optional(),
  dataBase64: z.string().min(1).optional(),
  savedPath: z.string().trim().min(1).optional(),
  byteLength: z.number().int().nonnegative().optional(),
  capturedAt: z.number().int().nonnegative(),
});
export type EmulatorScreenshotResponse = z.infer<typeof EmulatorScreenshotResponseSchema>;

// 8. tap
export const EmulatorTapRequestSchema = EmulatorTargetSchema.extend({
  x: EmulatorNormalizedCoordSchema,
  y: EmulatorNormalizedCoordSchema,
});
export type EmulatorTapRequest = z.infer<typeof EmulatorTapRequestSchema>;

export const EmulatorTapResponseSchema = EmulatorActionAckResponseSchema;
export type EmulatorTapResponse = EmulatorActionAckResponse;

// 9. doubleTap
export const EmulatorDoubleTapRequestSchema = EmulatorTargetSchema.extend({
  x: EmulatorNormalizedCoordSchema,
  y: EmulatorNormalizedCoordSchema,
  intervalMs: z.number().int().min(10).max(1000).default(100),
});
export type EmulatorDoubleTapRequest = z.infer<typeof EmulatorDoubleTapRequestSchema>;

export const EmulatorDoubleTapResponseSchema = EmulatorActionAckResponseSchema;
export type EmulatorDoubleTapResponse = EmulatorActionAckResponse;

// 10. longPress
export const EmulatorLongPressRequestSchema = EmulatorTargetSchema.extend({
  x: EmulatorNormalizedCoordSchema,
  y: EmulatorNormalizedCoordSchema,
  durationMs: z.number().int().min(100).max(10_000).default(600),
});
export type EmulatorLongPressRequest = z.infer<typeof EmulatorLongPressRequestSchema>;

export const EmulatorLongPressResponseSchema = EmulatorActionAckResponseSchema;
export type EmulatorLongPressResponse = EmulatorActionAckResponse;

// 11. swipe
export const EmulatorSwipeRequestSchema = EmulatorTargetSchema.extend({
  fromX: EmulatorNormalizedCoordSchema,
  fromY: EmulatorNormalizedCoordSchema,
  toX: EmulatorNormalizedCoordSchema,
  toY: EmulatorNormalizedCoordSchema,
  durationMs: z.number().int().min(20).max(10_000).default(300),
});
export type EmulatorSwipeRequest = z.infer<typeof EmulatorSwipeRequestSchema>;

export const EmulatorSwipeResponseSchema = EmulatorActionAckResponseSchema;
export type EmulatorSwipeResponse = EmulatorActionAckResponse;

// 12. gesture
export const EMULATOR_GESTURE_POINT_TYPES = ['begin', 'move', 'end'] as const;
export const EmulatorGesturePointTypeSchema = z.enum(EMULATOR_GESTURE_POINT_TYPES);
export type EmulatorGesturePointType = z.infer<typeof EmulatorGesturePointTypeSchema>;

/** iOS system edge gesture indicator: 0 none, 1 left, 2 top, 3 bottom, 4 right. */
export const EmulatorGestureEdgeSchema = z.number().int().min(0).max(4);
export type EmulatorGestureEdge = z.infer<typeof EmulatorGestureEdgeSchema>;

export const EmulatorGesturePointSchema = z.object({
  type: EmulatorGesturePointTypeSchema,
  x: EmulatorNormalizedCoordSchema,
  y: EmulatorNormalizedCoordSchema,
  edge: EmulatorGestureEdgeSchema.optional(),
  delayMs: z.number().int().min(0).max(10_000).optional(),
});
export type EmulatorGesturePoint = z.infer<typeof EmulatorGesturePointSchema>;

export const EmulatorGestureRequestSchema = EmulatorTargetSchema.extend({
  points: z.array(EmulatorGesturePointSchema).min(2).max(64),
}).superRefine((value, ctx) => {
  const first = value.points[0];
  const last = value.points[value.points.length - 1];
  if (first && first.type !== 'begin') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['points', 0, 'type'],
      message: 'First gesture point must have type "begin"',
    });
  }
  if (last && last.type !== 'end') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['points', value.points.length - 1, 'type'],
      message: 'Last gesture point must have type "end"',
    });
  }
});
export type EmulatorGestureRequest = z.infer<typeof EmulatorGestureRequestSchema>;

export const EmulatorGestureResponseSchema = EmulatorActionAckResponseSchema;
export type EmulatorGestureResponse = EmulatorActionAckResponse;

// 13. type
export const EmulatorTypeRequestSchema = EmulatorTargetSchema.extend({
  text: z.string().min(1),
  paste: z.boolean().default(false),
  submit: z.boolean().default(false),
  clearFirst: z.boolean().default(false),
});
export type EmulatorTypeRequest = z.infer<typeof EmulatorTypeRequestSchema>;

export const EmulatorTypeResponseSchema = EmulatorActionAckResponseSchema;
export type EmulatorTypeResponse = EmulatorActionAckResponse;

// 14. button
export const EmulatorButtonRequestSchema = EmulatorTargetSchema.extend({
  button: EmulatorButtonSchema,
  longPress: z.boolean().default(false),
});
export type EmulatorButtonRequest = z.infer<typeof EmulatorButtonRequestSchema>;

export const EmulatorButtonResponseSchema = EmulatorActionAckResponseSchema;
export type EmulatorButtonResponse = EmulatorActionAckResponse;

// 15. rotate
export const EmulatorRotationAngleSchema = z.union([
  z.literal(0),
  z.literal(90),
  z.literal(180),
  z.literal(270),
]);
export type EmulatorRotationAngle = z.infer<typeof EmulatorRotationAngleSchema>;

export const EmulatorRotateRequestSchema = EmulatorTargetSchema.extend({
  orientation: EmulatorOrientationSchema,
  angle: EmulatorRotationAngleSchema.optional(),
});
export type EmulatorRotateRequest = z.infer<typeof EmulatorRotateRequestSchema>;

export const EmulatorRotateResponseSchema = z.object({
  orientation: EmulatorOrientationSchema,
  screenWidth: z.number().int().positive().optional(),
  screenHeight: z.number().int().positive().optional(),
});
export type EmulatorRotateResponse = z.infer<typeof EmulatorRotateResponseSchema>;

// 16. app (install / launch / terminate / uninstall / list)
export const EMULATOR_APP_OPS = ['install', 'launch', 'terminate', 'uninstall', 'list'] as const;
export const EmulatorAppOpSchema = z.enum(EMULATOR_APP_OPS);
export type EmulatorAppOp = z.infer<typeof EmulatorAppOpSchema>;

export const EmulatorAppInstallRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('install'),
  /** Path to `.apk` (Android) or `.app`/`.ipa` (iOS) on the machine running the emulator. */
  path: z.string().trim().min(1),
  reinstall: z.boolean().default(true),
  grantPermissions: z.boolean().default(false),
});
export type EmulatorAppInstallRequest = z.infer<typeof EmulatorAppInstallRequestSchema>;

export const EmulatorAppLaunchRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('launch'),
  /** Android package name or iOS bundle identifier. */
  appId: z.string().trim().min(1),
  activity: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  clearState: z.boolean().default(false),
});
export type EmulatorAppLaunchRequest = z.infer<typeof EmulatorAppLaunchRequestSchema>;

export const EmulatorAppTerminateRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('terminate'),
  appId: z.string().trim().min(1),
});
export type EmulatorAppTerminateRequest = z.infer<typeof EmulatorAppTerminateRequestSchema>;

export const EmulatorAppUninstallRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('uninstall'),
  appId: z.string().trim().min(1),
  keepData: z.boolean().default(false),
});
export type EmulatorAppUninstallRequest = z.infer<typeof EmulatorAppUninstallRequestSchema>;

export const EmulatorAppListRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('list'),
  includeSystem: z.boolean().default(false),
});
export type EmulatorAppListRequest = z.infer<typeof EmulatorAppListRequestSchema>;

export const EmulatorAppRequestSchema = z.discriminatedUnion('op', [
  EmulatorAppInstallRequestSchema,
  EmulatorAppLaunchRequestSchema,
  EmulatorAppTerminateRequestSchema,
  EmulatorAppUninstallRequestSchema,
  EmulatorAppListRequestSchema,
]);
export type EmulatorAppRequest = z.infer<typeof EmulatorAppRequestSchema>;

export const EmulatorInstalledAppSchema = z.object({
  appId: z.string().trim().min(1),
  name: z.string().optional(),
  versionName: z.string().optional(),
  versionCode: z.string().optional(),
  isSystem: z.boolean().optional(),
  running: z.boolean().optional(),
});
export type EmulatorInstalledApp = z.infer<typeof EmulatorInstalledAppSchema>;

export const EmulatorAppResponseSchema = z.object({
  op: EmulatorAppOpSchema,
  appId: z.string().trim().min(1).optional(),
  pid: z.number().int().positive().optional(),
  apps: z.array(EmulatorInstalledAppSchema).optional(),
  output: z.string().optional(),
});
export type EmulatorAppResponse = z.infer<typeof EmulatorAppResponseSchema>;

// 17. permissions
export const EMULATOR_PERMISSION_OPS = ['grant', 'revoke', 'reset'] as const;
export const EmulatorPermissionOpSchema = z.enum(EMULATOR_PERMISSION_OPS);
export type EmulatorPermissionOp = z.infer<typeof EmulatorPermissionOpSchema>;

export const EmulatorPermissionsGrantRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('grant'),
  appId: z.string().trim().min(1),
  permission: z.string().trim().min(1),
});
export type EmulatorPermissionsGrantRequest = z.infer<typeof EmulatorPermissionsGrantRequestSchema>;

export const EmulatorPermissionsRevokeRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('revoke'),
  appId: z.string().trim().min(1),
  permission: z.string().trim().min(1),
});
export type EmulatorPermissionsRevokeRequest = z.infer<typeof EmulatorPermissionsRevokeRequestSchema>;

export const EmulatorPermissionsResetRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('reset'),
  appId: z.string().trim().min(1).optional(),
  permission: z.string().trim().min(1).optional(),
});
export type EmulatorPermissionsResetRequest = z.infer<typeof EmulatorPermissionsResetRequestSchema>;

export const EmulatorPermissionsRequestSchema = z.discriminatedUnion('op', [
  EmulatorPermissionsGrantRequestSchema,
  EmulatorPermissionsRevokeRequestSchema,
  EmulatorPermissionsResetRequestSchema,
]);
export type EmulatorPermissionsRequest = z.infer<typeof EmulatorPermissionsRequestSchema>;

export const EmulatorPermissionsResponseSchema = z.object({
  op: EmulatorPermissionOpSchema,
  appId: z.string().trim().min(1).optional(),
  permission: z.string().trim().min(1).optional(),
  output: z.string().optional(),
});
export type EmulatorPermissionsResponse = z.infer<typeof EmulatorPermissionsResponseSchema>;

// 18. openUrl
const EMULATOR_URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\r\n]+$/;

export const EmulatorOpenUrlRequestSchema = EmulatorTargetSchema.extend({
  url: z
    .string()
    .trim()
    .min(1)
    .regex(EMULATOR_URL_SCHEME_PATTERN, 'URL must include a valid URI scheme (e.g. https:// or app://)'),
  appId: z.string().trim().min(1).optional(),
});
export type EmulatorOpenUrlRequest = z.infer<typeof EmulatorOpenUrlRequestSchema>;

export const EmulatorOpenUrlResponseSchema = z.object({
  ok: z.literal(true),
  url: z.string().min(1),
  durationMs: z.number().int().nonnegative().optional(),
});
export type EmulatorOpenUrlResponse = z.infer<typeof EmulatorOpenUrlResponseSchema>;

// 19. clipboard
export const EMULATOR_CLIPBOARD_OPS = ['get', 'set'] as const;
export const EmulatorClipboardOpSchema = z.enum(EMULATOR_CLIPBOARD_OPS);
export type EmulatorClipboardOp = z.infer<typeof EmulatorClipboardOpSchema>;

export const EmulatorClipboardGetRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('get'),
});
export type EmulatorClipboardGetRequest = z.infer<typeof EmulatorClipboardGetRequestSchema>;

export const EmulatorClipboardSetRequestSchema = EmulatorTargetSchema.extend({
  op: z.literal('set'),
  text: z.string(),
});
export type EmulatorClipboardSetRequest = z.infer<typeof EmulatorClipboardSetRequestSchema>;

export const EmulatorClipboardRequestSchema = z.discriminatedUnion('op', [
  EmulatorClipboardGetRequestSchema,
  EmulatorClipboardSetRequestSchema,
]);
export type EmulatorClipboardRequest = z.infer<typeof EmulatorClipboardRequestSchema>;

export const EmulatorClipboardResponseSchema = z.object({
  op: EmulatorClipboardOpSchema,
  text: z.string().optional(),
});
export type EmulatorClipboardResponse = z.infer<typeof EmulatorClipboardResponseSchema>;

// 20. ax (accessibility tree)
export const EMULATOR_AX_FORMATS = ['tree', 'flat', 'raw'] as const;
export const EmulatorAxFormatSchema = z.enum(EMULATOR_AX_FORMATS);
export type EmulatorAxFormat = z.infer<typeof EmulatorAxFormatSchema>;

export const EmulatorAxRequestSchema = EmulatorTargetSchema.extend({
  maxDepth: z.number().int().positive().max(64).optional(),
  includeNonInteractive: z.boolean().default(true),
  format: EmulatorAxFormatSchema.default('tree'),
});
export type EmulatorAxRequest = z.infer<typeof EmulatorAxRequestSchema>;

/** Normalized bounding box relative to the device screen (may fall outside `[0, 1]` when scrolled off-screen). */
export const EmulatorAxBoundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
});
export type EmulatorAxBounds = z.infer<typeof EmulatorAxBoundsSchema>;

export interface EmulatorAxNode {
  id?: string;
  role?: string;
  label?: string;
  text?: string;
  hint?: string;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  checked?: boolean;
  clickable?: boolean;
  scrollable?: boolean;
  bounds?: EmulatorAxBounds;
  children?: EmulatorAxNode[];
}

export const EmulatorAxNodeSchema: z.ZodType<EmulatorAxNode> = z.lazy(() =>
  z.object({
    id: z.string().optional(),
    role: z.string().optional(),
    label: z.string().optional(),
    text: z.string().optional(),
    hint: z.string().optional(),
    enabled: z.boolean().optional(),
    focused: z.boolean().optional(),
    selected: z.boolean().optional(),
    checked: z.boolean().optional(),
    clickable: z.boolean().optional(),
    scrollable: z.boolean().optional(),
    bounds: EmulatorAxBoundsSchema.optional(),
    children: z.array(EmulatorAxNodeSchema).optional(),
  }),
);

export const EmulatorAxResponseSchema = z.object({
  format: EmulatorAxFormatSchema,
  nodes: z.array(EmulatorAxNodeSchema).optional(),
  raw: z.string().optional(),
  capturedAt: z.number().int().nonnegative(),
});
export type EmulatorAxResponse = z.infer<typeof EmulatorAxResponseSchema>;

// 21. logs
export const EMULATOR_LOG_LEVELS = ['verbose', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
export const EmulatorLogLevelSchema = z.enum(EMULATOR_LOG_LEVELS);
export type EmulatorLogLevel = z.infer<typeof EmulatorLogLevelSchema>;

export const EmulatorLogsRequestSchema = EmulatorTargetSchema.extend({
  lines: z.number().int().positive().max(10_000).default(200),
  sinceMs: z.number().int().nonnegative().optional(),
  level: EmulatorLogLevelSchema.optional(),
  appId: z.string().trim().min(1).optional(),
  filters: z.array(z.string().trim().min(1)).optional(),
  clear: z.boolean().default(false),
});
export type EmulatorLogsRequest = z.infer<typeof EmulatorLogsRequestSchema>;

export const EmulatorLogEntrySchema = z.object({
  timestamp: z.string().optional(),
  level: EmulatorLogLevelSchema.optional(),
  tag: z.string().optional(),
  pid: z.number().int().nonnegative().optional(),
  message: z.string(),
});
export type EmulatorLogEntry = z.infer<typeof EmulatorLogEntrySchema>;

export const EmulatorLogsResponseSchema = z.object({
  lines: z.array(z.string()),
  entries: z.array(EmulatorLogEntrySchema).optional(),
  truncated: z.boolean().default(false),
  capturedAt: z.number().int().nonnegative(),
});
export type EmulatorLogsResponse = z.infer<typeof EmulatorLogsResponseSchema>;

// 22. exec
export const EmulatorExecRequestSchema = EmulatorTargetSchema.extend({
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().max(300_000).default(30_000),
});
export type EmulatorExecRequest = z.infer<typeof EmulatorExecRequestSchema>;

export const EmulatorExecResponseSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean().default(false),
  durationMs: z.number().int().nonnegative().optional(),
});
export type EmulatorExecResponse = z.infer<typeof EmulatorExecResponseSchema>;

// 23. crashes
export const EMULATOR_CRASHES_OPS = ['list', 'get'] as const;
export const EmulatorCrashesOpSchema = z.enum(EMULATOR_CRASHES_OPS);
export type EmulatorCrashesOp = z.infer<typeof EmulatorCrashesOpSchema>;

export const EmulatorCrashSummarySchema = z.object({
  id: z.string().min(1),
  processName: z.string().min(1),
  timestamp: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export type EmulatorCrashSummary = z.infer<typeof EmulatorCrashSummarySchema>;

export const EmulatorCrashReportSchema = z.object({
  id: z.string().min(1),
  processName: z.string().optional(),
  timestamp: z.string().optional(),
  content: z.string(),
  truncated: z.boolean().default(false),
});
export type EmulatorCrashReport = z.infer<typeof EmulatorCrashReportSchema>;

export const EmulatorCrashesRequestSchema = EmulatorTargetSchema.extend({
  op: EmulatorCrashesOpSchema.default('list'),
  crashId: z.string().trim().min(1).optional(),
  limit: z.number().int().positive().max(200).default(20),
  processName: z.string().trim().min(1).optional(),
  maxBytes: z.number().int().positive().max(512 * 1024).default(128 * 1024),
}).superRefine((value, ctx) => {
  if (value.op === 'get' && !value.crashId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['crashId'],
      message: 'crashId is required when op is "get"',
    });
  }
});
export type EmulatorCrashesRequest = z.infer<typeof EmulatorCrashesRequestSchema>;

export const EmulatorCrashesResponseSchema = z.object({
  op: EmulatorCrashesOpSchema,
  crashes: z.array(EmulatorCrashSummarySchema).optional(),
  crash: EmulatorCrashReportSchema.optional(),
  capturedAt: z.number().int().nonnegative(),
});
export type EmulatorCrashesResponse = z.infer<typeof EmulatorCrashesResponseSchema>;

// ─── Unified Control RPC Envelope ─────────────────────────────

export const EMULATOR_CONTROL_RPC = 'emulator-control' as const;

export const EMULATOR_CONTROL_ACTIONS = [
  'devices',
  'status',
  'attach',
  'start',
  'detach',
  'shutdown',
  'setQuality',
  'screenshot',
  'tap',
  'doubleTap',
  'longPress',
  'swipe',
  'gesture',
  'type',
  'button',
  'rotate',
  'app',
  'permissions',
  'openUrl',
  'clipboard',
  'ax',
  'logs',
  'exec',
  'crashes',
] as const;
export const EmulatorControlActionSchema = z.enum(EMULATOR_CONTROL_ACTIONS);
export type EmulatorControlAction = z.infer<typeof EmulatorControlActionSchema>;

export const EmulatorControlRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('devices'), params: EmulatorDevicesRequestSchema.default({}) }),
  z.object({ action: z.literal('status'), params: EmulatorStatusRequestSchema.default({}) }),
  z.object({ action: z.literal('attach'), params: EmulatorAttachRequestSchema.default({}) }),
  z.object({ action: z.literal('start'), params: EmulatorStartRequestSchema.default({}) }),
  z.object({ action: z.literal('detach'), params: EmulatorDetachRequestSchema.default({}) }),
  z.object({ action: z.literal('shutdown'), params: EmulatorShutdownRequestSchema.default({}) }),
  z.object({ action: z.literal('setQuality'), params: EmulatorSetQualityRequestSchema }),
  z.object({ action: z.literal('screenshot'), params: EmulatorScreenshotRequestSchema.default({}) }),
  z.object({ action: z.literal('tap'), params: EmulatorTapRequestSchema }),
  z.object({ action: z.literal('doubleTap'), params: EmulatorDoubleTapRequestSchema }),
  z.object({ action: z.literal('longPress'), params: EmulatorLongPressRequestSchema }),
  z.object({ action: z.literal('swipe'), params: EmulatorSwipeRequestSchema }),
  z.object({ action: z.literal('gesture'), params: EmulatorGestureRequestSchema }),
  z.object({ action: z.literal('type'), params: EmulatorTypeRequestSchema }),
  z.object({ action: z.literal('button'), params: EmulatorButtonRequestSchema }),
  z.object({ action: z.literal('rotate'), params: EmulatorRotateRequestSchema }),
  z.object({ action: z.literal('app'), params: EmulatorAppRequestSchema }),
  z.object({ action: z.literal('permissions'), params: EmulatorPermissionsRequestSchema }),
  z.object({ action: z.literal('openUrl'), params: EmulatorOpenUrlRequestSchema }),
  z.object({ action: z.literal('clipboard'), params: EmulatorClipboardRequestSchema }),
  z.object({ action: z.literal('ax'), params: EmulatorAxRequestSchema.default({}) }),
  z.object({ action: z.literal('logs'), params: EmulatorLogsRequestSchema.default({}) }),
  z.object({ action: z.literal('exec'), params: EmulatorExecRequestSchema }),
  z.object({ action: z.literal('crashes'), params: EmulatorCrashesRequestSchema.default({}) }),
]);
export type EmulatorControlRequest = z.infer<typeof EmulatorControlRequestSchema>;

export const EmulatorControlResultSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('devices'), data: EmulatorDevicesResponseSchema }),
  z.object({ action: z.literal('status'), data: EmulatorStatusResponseSchema }),
  z.object({ action: z.literal('attach'), data: EmulatorAttachResponseSchema }),
  z.object({ action: z.literal('start'), data: EmulatorStartResponseSchema }),
  z.object({ action: z.literal('detach'), data: EmulatorDetachResponseSchema }),
  z.object({ action: z.literal('shutdown'), data: EmulatorShutdownResponseSchema }),
  z.object({ action: z.literal('setQuality'), data: EmulatorSetQualityResponseSchema }),
  z.object({ action: z.literal('screenshot'), data: EmulatorScreenshotResponseSchema }),
  z.object({ action: z.literal('tap'), data: EmulatorTapResponseSchema }),
  z.object({ action: z.literal('doubleTap'), data: EmulatorDoubleTapResponseSchema }),
  z.object({ action: z.literal('longPress'), data: EmulatorLongPressResponseSchema }),
  z.object({ action: z.literal('swipe'), data: EmulatorSwipeResponseSchema }),
  z.object({ action: z.literal('gesture'), data: EmulatorGestureResponseSchema }),
  z.object({ action: z.literal('type'), data: EmulatorTypeResponseSchema }),
  z.object({ action: z.literal('button'), data: EmulatorButtonResponseSchema }),
  z.object({ action: z.literal('rotate'), data: EmulatorRotateResponseSchema }),
  z.object({ action: z.literal('app'), data: EmulatorAppResponseSchema }),
  z.object({ action: z.literal('permissions'), data: EmulatorPermissionsResponseSchema }),
  z.object({ action: z.literal('openUrl'), data: EmulatorOpenUrlResponseSchema }),
  z.object({ action: z.literal('clipboard'), data: EmulatorClipboardResponseSchema }),
  z.object({ action: z.literal('ax'), data: EmulatorAxResponseSchema }),
  z.object({ action: z.literal('logs'), data: EmulatorLogsResponseSchema }),
  z.object({ action: z.literal('exec'), data: EmulatorExecResponseSchema }),
  z.object({ action: z.literal('crashes'), data: EmulatorCrashesResponseSchema }),
]);
export type EmulatorControlResult = z.infer<typeof EmulatorControlResultSchema>;

export const EmulatorControlErrorSchema = z.object({
  ok: z.literal(false),
  code: EmulatorErrorCodeSchema,
  error: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type EmulatorControlError = z.infer<typeof EmulatorControlErrorSchema>;

export const EmulatorControlResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    result: EmulatorControlResultSchema,
  }),
  EmulatorControlErrorSchema,
]);
export type EmulatorControlResponse = z.infer<typeof EmulatorControlResponseSchema>;

// ─── Phase 2 Socket.IO E2EE Streaming Contract ─────────────────

export const EMULATOR_STREAM_CODECS = ['h264', 'mjpeg'] as const;
export const EmulatorStreamCodecSchema = z.enum(EMULATOR_STREAM_CODECS);
export type EmulatorStreamCodec = z.infer<typeof EmulatorStreamCodecSchema>;

export const EMULATOR_STREAM_STATES = [
  'starting',
  'live',
  'paused',
  'reconnecting',
  'stopped',
  'error',
] as const;
export const EmulatorStreamStateSchema = z.enum(EMULATOR_STREAM_STATES);
export type EmulatorStreamState = z.infer<typeof EmulatorStreamStateSchema>;

export const EmulatorStreamTouchPhaseSchema = z.enum(['down', 'move', 'up', 'cancel']);
export type EmulatorStreamTouchPhase = z.infer<typeof EmulatorStreamTouchPhaseSchema>;

export const EmulatorStreamKeyActionSchema = z.enum(['down', 'up', 'press']);
export type EmulatorStreamKeyAction = z.infer<typeof EmulatorStreamKeyActionSchema>;

export const EmulatorStreamInputEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('touch'),
    phase: EmulatorStreamTouchPhaseSchema,
    x: EmulatorNormalizedCoordSchema,
    y: EmulatorNormalizedCoordSchema,
    pointerId: z.number().int().nonnegative().default(0),
    edge: EmulatorGestureEdgeSchema.optional(),
  }),
  z.object({
    kind: z.literal('scroll'),
    x: EmulatorNormalizedCoordSchema,
    y: EmulatorNormalizedCoordSchema,
    deltaX: z.number().finite(),
    deltaY: z.number().finite(),
  }),
  z.object({
    kind: z.literal('key'),
    action: EmulatorStreamKeyActionSchema,
    key: z.string().min(1),
    code: z.string().optional(),
    metaKey: z.boolean().optional(),
    ctrlKey: z.boolean().optional(),
    altKey: z.boolean().optional(),
    shiftKey: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('text'),
    text: z.string().min(1),
    paste: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal('button'),
    button: EmulatorButtonSchema,
    longPress: z.boolean().default(false),
  }),
]);
export type EmulatorStreamInputEvent = z.infer<typeof EmulatorStreamInputEventSchema>;

export const EMULATOR_SUBSCRIBE_EVENT = 'emulator-subscribe' as const;
export const EMULATOR_UNSUBSCRIBE_EVENT = 'emulator-unsubscribe' as const;
export const EMULATOR_FRAME_EVENT = 'emulator-frame' as const;
export const EMULATOR_INPUT_EVENT = 'emulator-input' as const;
export const EMULATOR_STREAM_DEMAND_EVENT = 'emulator-stream-demand' as const;

export const EmulatorSubscribeRequestSchema = z.object({
  machineId: z.string().trim().min(1),
  deviceId: z.string().trim().min(1),
});
export type EmulatorSubscribeRequest = z.infer<typeof EmulatorSubscribeRequestSchema>;

/** Frame emitted by daemon to server; `payload` is E2EE ciphertext of `EmulatorStreamPacket`. */
export const EmulatorEncryptedFrameSchema = z.object({
  deviceId: z.string().trim().min(1),
  seq: z.number().int().nonnegative(),
  codec: EmulatorStreamCodecSchema,
  keyFrame: z.boolean().optional(),
  config: z.boolean().optional(),
  payload: z.string().min(1),
});
export type EmulatorEncryptedFrame = z.infer<typeof EmulatorEncryptedFrameSchema>;

/** Frame relayed by server to subscribed clients with server-trusted `machineId`. */
export const EmulatorRelayedFrameSchema = EmulatorEncryptedFrameSchema.extend({
  machineId: z.string().trim().min(1),
});
export type EmulatorRelayedFrame = z.infer<typeof EmulatorRelayedFrameSchema>;

/** Fast one-way E2EE input event sent from client -> server -> daemon. */
export const EmulatorEncryptedInputSchema = z.object({
  machineId: z.string().trim().min(1),
  deviceId: z.string().trim().min(1),
  payload: z.string().min(1),
});
export type EmulatorEncryptedInput = z.infer<typeof EmulatorEncryptedInputSchema>;

/** Fast one-way E2EE input delivered from server to the target machine-scoped daemon. */
export const EmulatorDaemonInputSchema = z.object({
  deviceId: z.string().trim().min(1),
  payload: z.string().min(1),
});
export type EmulatorDaemonInput = z.infer<typeof EmulatorDaemonInputSchema>;

/** Demand signal sent by server to daemon when viewer count changes or a new viewer needs a keyframe. */
export const EmulatorStreamDemandSchema = z.object({
  deviceId: z.string().trim().min(1),
  subscriberCount: z.number().int().nonnegative(),
  requestKeyFrame: z.boolean().optional(),
});
export type EmulatorStreamDemand = z.infer<typeof EmulatorStreamDemandSchema>;

/** Plaintext packet carried inside `EmulatorEncryptedFrame.payload` (encrypted with machine E2E key). */
export const EmulatorStreamPacketSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('frame'),
    codec: EmulatorStreamCodecSchema,
    seq: z.number().int().nonnegative(),
    timestampMs: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    orientation: EmulatorOrientationSchema,
    keyFrame: z.boolean().optional(),
    config: z.boolean().optional(),
    dataBase64: z.string().min(1),
  }),
  z.object({
    t: z.literal('state'),
    state: EmulatorStreamStateSchema,
    codec: EmulatorStreamCodecSchema.optional(),
    quality: EmulatorQualityPresetSchema.optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    orientation: EmulatorOrientationSchema.optional(),
    error: z.string().optional(),
  }),
]);
export type EmulatorStreamPacket = z.infer<typeof EmulatorStreamPacketSchema>;

// ─── Direct LAN / Loopback E2EE WebSocket Stream Protocol ─────

export const EMULATOR_DIRECT_WS_PATH = '/emulator' as const;

export const EmulatorDirectStreamClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    deviceId: z.string().trim().min(1),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    deviceId: z.string().trim().min(1),
  }),
  z.object({
    type: z.literal('input'),
    deviceId: z.string().trim().min(1),
    /** E2EE ciphertext of `EmulatorStreamInputEvent`. */
    payload: z.string().min(1),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().int().nonnegative(),
  }),
]);
export type EmulatorDirectStreamClientMessage = z.infer<
  typeof EmulatorDirectStreamClientMessageSchema
>;

export const EmulatorDirectStreamServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribed'),
    deviceId: z.string().trim().min(1),
    ok: z.boolean(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('frame'),
    frame: EmulatorRelayedFrameSchema,
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().int().nonnegative(),
  }),
]);
export type EmulatorDirectStreamServerMessage = z.infer<
  typeof EmulatorDirectStreamServerMessageSchema
>;

// ─── WebRTC DataChannel P2P Signaling & Framing ───────────────

export const EMULATOR_RTC_SIGNAL_EVENT = 'emulator-rtc-signal' as const;
export const EMULATOR_RTC_DATACHANNEL_LABEL = 'emulator' as const;
export const EMULATOR_RTC_CHUNK_SIZE = 48 * 1024;

export const EmulatorRtcSignalPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('offer'),
    sdp: z.string().min(1),
    /** Optional ephemeral daemon token for defense-in-depth verification alongside server machine auth. */
    token: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('answer'),
    sdp: z.string().min(1),
  }),
  z.object({
    type: z.literal('ice'),
    candidate: z.string(),
    sdpMid: z.string().nullable().optional(),
    sdpMLineIndex: z.number().int().nonnegative().nullable().optional(),
  }),
  z.object({
    type: z.literal('close'),
    reason: z.string().optional(),
  }),
]);
export type EmulatorRtcSignalPayload = z.infer<typeof EmulatorRtcSignalPayloadSchema>;

/** Signaling envelope sent from client -> server -> client (carries target `machineId`). */
export const EmulatorRtcClientSignalSchema = z.object({
  machineId: z.string().trim().min(1),
  peerId: z.string().trim().min(1).max(128),
  signal: EmulatorRtcSignalPayloadSchema,
});
export type EmulatorRtcClientSignal = z.infer<typeof EmulatorRtcClientSignalSchema>;

/** Signaling envelope exchanged between server <-> machine-scoped daemon (scoped by connection's `machineId`). */
export const EmulatorRtcDaemonSignalSchema = z.object({
  peerId: z.string().trim().min(1).max(128),
  signal: EmulatorRtcSignalPayloadSchema,
});
export type EmulatorRtcDaemonSignal = z.infer<typeof EmulatorRtcDaemonSignalSchema>;

/** Framing envelope used to split large direct-stream JSON messages (> 48 KB) over WebRTC DataChannels. */
export const EmulatorDirectStreamChunkMessageSchema = z.object({
  type: z.literal('chunk'),
  id: z.number().int().nonnegative(),
  index: z.number().int().nonnegative(),
  total: z.number().int().positive().max(256),
  data: z.string(),
});
export type EmulatorDirectStreamChunkMessage = z.infer<
  typeof EmulatorDirectStreamChunkMessageSchema
>;
