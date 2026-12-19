import * as z from 'zod';

/**
 * Shared Computer Use wire contract (Zod schemas, TypeScript types, and quality preset specs)
 * consumed by happy-cli, happy-server, and happy-app.
 *
 * Phase 1: cross-machine background desktop GUI control (`computer-control` RPC + E2EE
 * peer-control RPC), including accessibility-tree snapshots, action verification metadata,
 * doctor diagnostics, and capabilities.
 *
 * Phase 2: realtime desktop streaming (H.264 / JPEG / status packets), normalized input
 * events, Socket.IO relay events, LAN/loopback direct WebSocket endpoints, and WebRTC
 * DataChannel P2P signaling & chunk framing.
 */

// ─── Core Enums & Constants ───────────────────────────────────

export const COMPUTER_HOST_PLATFORMS = ['darwin', 'linux', 'win32', 'unknown'] as const;
export const ComputerHostPlatformSchema = z.enum(COMPUTER_HOST_PLATFORMS);
export type ComputerHostPlatform = z.infer<typeof ComputerHostPlatformSchema>;

export const COMPUTER_PERMISSION_IDS = ['accessibility', 'screenshots'] as const;
export const ComputerPermissionIdSchema = z.enum(COMPUTER_PERMISSION_IDS);
export type ComputerPermissionId = z.infer<typeof ComputerPermissionIdSchema>;

export const COMPUTER_PERMISSION_STATUSES = [
  'granted',
  'not-granted',
  'unsupported',
  'unknown',
] as const;
export const ComputerPermissionStatusSchema = z.enum(COMPUTER_PERMISSION_STATUSES);
export type ComputerPermissionStatus = z.infer<typeof ComputerPermissionStatusSchema>;

export const ComputerPermissionStateSchema = z.object({
  id: ComputerPermissionIdSchema.optional(),
  status: ComputerPermissionStatusSchema,
  detail: z.string().optional(),
});
export type ComputerPermissionState = z.infer<typeof ComputerPermissionStateSchema>;

export const COMPUTER_DELIVERY_MODES = ['background', 'foreground'] as const;
export const ComputerDeliveryModeSchema = z.enum(COMPUTER_DELIVERY_MODES);
export type ComputerDeliveryMode = z.infer<typeof ComputerDeliveryModeSchema>;
export const ComputerActionDeliverySchema = ComputerDeliveryModeSchema;
export type ComputerActionDelivery = ComputerDeliveryMode;

export const COMPUTER_ERROR_CODES = [
  'app_not_found',
  'app_blocked',
  'app_launch_failed',
  'system_shortcut_blocked',
  'window_not_found',
  'window_stale',
  'background_unavailable',
  'window_not_focused',
  'element_not_found',
  'unsupported_capability',
  'action_not_supported',
  'value_not_settable',
  'element_not_clickable',
  'element_not_enabled',
  'invalid_argument',
  'action_timeout',
  'wait_timeout',
  'verification_failed',
  'screenshot_failed',
  'accessibility_error',
  'permission_denied',
  'provider_incompatible',
  'provider_unavailable',
  'screen_locked',
  'internal_error',
] as const;
export const ComputerErrorCodeSchema = z.enum(COMPUTER_ERROR_CODES);
export type ComputerErrorCode = z.infer<typeof ComputerErrorCodeSchema>;

export const COMPUTER_ACTION_VERIFICATION_REASONS = [
  'accessibility_action_unasserted',
  'suspected_noop',
  'synthetic_input',
  'text_mismatch',
  'focus_not_text_field',
  'scroll_direction_mismatch',
] as const;
export const ComputerActionVerificationReasonSchema = z.enum(
  COMPUTER_ACTION_VERIFICATION_REASONS,
);
export type ComputerActionVerificationReason = z.infer<
  typeof ComputerActionVerificationReasonSchema
>;

export const COMPUTER_ACTION_VERIFICATION_PROPERTIES = [
  'focusedText',
  'elementText',
  'selection',
  'value',
  'scrollPosition',
] as const;
export const ComputerActionVerificationPropertySchema = z.enum(
  COMPUTER_ACTION_VERIFICATION_PROPERTIES,
);
export type ComputerActionVerificationProperty = z.infer<
  typeof ComputerActionVerificationPropertySchema
>;

export const ComputerActionVerificationSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('verified'),
    property: ComputerActionVerificationPropertySchema.optional(),
  }),
  z.object({
    state: z.literal('unverified'),
    reason: ComputerActionVerificationReasonSchema,
    /** Redacted preview of the value read back, when safe to report. */
    actualPreview: z.string().nullable().optional(),
  }),
]);
export type ComputerActionVerification = z.infer<typeof ComputerActionVerificationSchema>;

export const ComputerScrollPositionSchema = z.object({
  axis: z.enum(['vertical', 'horizontal']),
  before: z.number().finite(),
  after: z.number().finite(),
});
export type ComputerScrollPosition = z.infer<typeof ComputerScrollPositionSchema>;

// ─── Quality Presets & Stream Targets ─────────────────────────

export const COMPUTER_QUALITY_ORDER = ['smooth', 'standard', 'hd', 'hd60', 'native'] as const;
export const ComputerStreamQualityPresetSchema = z.enum(COMPUTER_QUALITY_ORDER);
export type ComputerStreamQualityPreset = z.infer<typeof ComputerStreamQualityPresetSchema>;

/** Default speed-first quality preset. */
export const DEFAULT_COMPUTER_QUALITY: ComputerStreamQualityPreset = 'smooth';

export const ComputerQualityPresetSpecSchema = z.object({
  preset: ComputerStreamQualityPresetSchema,
  label: z.string().min(1),
  /** Maximum frame dimension target in pixels (0 means native unscaled). */
  maxSize: z.number().int().nonnegative(),
  /** Maximum capture/encode frame rate in FPS (24, 30, or 60). */
  maxFps: z.number().int().positive(),
  /** Target video bitrate in bits per second. */
  bitRateBps: z.number().int().positive(),
  /** JPEG fallback compression quality (1-100). */
  jpegQuality: z.number().int().min(1).max(100),
});
export type ComputerQualityPresetSpec = z.infer<typeof ComputerQualityPresetSpecSchema>;

export const COMPUTER_QUALITY_PRESETS: Readonly<
  Record<ComputerStreamQualityPreset, ComputerQualityPresetSpec>
> = {
  smooth: {
    preset: 'smooth',
    label: 'Smooth',
    maxSize: 720,
    maxFps: 24,
    bitRateBps: 800_000,
    jpegQuality: 55,
  },
  standard: {
    preset: 'standard',
    label: 'Standard',
    maxSize: 1080,
    maxFps: 30,
    bitRateBps: 1_800_000,
    jpegQuality: 70,
  },
  hd: {
    preset: 'hd',
    label: 'HD',
    maxSize: 1280,
    maxFps: 30,
    bitRateBps: 3_000_000,
    jpegQuality: 82,
  },
  hd60: {
    preset: 'hd60',
    label: 'Ultra',
    maxSize: 1440,
    maxFps: 60,
    bitRateBps: 5_000_000,
    jpegQuality: 88,
  },
  native: {
    preset: 'native',
    label: 'Native',
    maxSize: 0,
    maxFps: 60,
    bitRateBps: 8_000_000,
    jpegQuality: 95,
  },
};

export function isComputerQualityPreset(
  value: string | null | undefined,
): value is ComputerStreamQualityPreset {
  return (COMPUTER_QUALITY_ORDER as readonly string[]).includes(value ?? '');
}

export function getComputerQualitySpec(
  preset?: ComputerStreamQualityPreset | null,
): ComputerQualityPresetSpec {
  if (preset && isComputerQualityPreset(preset)) {
    return COMPUTER_QUALITY_PRESETS[preset];
  }
  return COMPUTER_QUALITY_PRESETS[DEFAULT_COMPUTER_QUALITY];
}

export const ComputerStreamTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('display'),
    /** Omit to target the primary display. */
    displayId: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal('window'),
    /** Desktop app selector (bundle ID, app name, or `pid:<n>`). */
    app: z.string().trim().min(1),
    windowId: z.string().trim().min(1).optional(),
    windowIndex: z.number().int().nonnegative().optional(),
  }),
]);
export type ComputerStreamTarget = z.infer<typeof ComputerStreamTargetSchema>;

const COMPUTER_DISPLAY_PRIMARY_KEY = 'primary';

/**
 * Encodes a stream target into a stable, URL-safe subscription key shared across
 * server/cli/app (`display:primary`, `display:<id>`, `window:<app>:id=<windowId>`,
 * `window:<app>:index=<n>`, or `window:<app>:active`).
 */
export function encodeComputerStreamTargetKey(target: ComputerStreamTarget): string {
  if (target.kind === 'display') {
    const displayId = target.displayId?.trim();
    return `display:${encodeURIComponent(displayId || COMPUTER_DISPLAY_PRIMARY_KEY)}`;
  }
  const app = encodeURIComponent(target.app.trim());
  if (target.windowId) {
    return `window:${app}:id=${encodeURIComponent(target.windowId.trim())}`;
  }
  if (typeof target.windowIndex === 'number') {
    return `window:${app}:index=${target.windowIndex}`;
  }
  return `window:${app}:active`;
}

/** Parses a key produced by {@link encodeComputerStreamTargetKey}; returns null on malformed keys. */
export function parseComputerStreamTargetKey(key: string): ComputerStreamTarget | null {
  const trimmed = key.trim();
  if (trimmed.startsWith('display:')) {
    const encodedId = trimmed.slice('display:'.length);
    if (!encodedId) {
      return null;
    }
    let displayId: string;
    try {
      displayId = decodeURIComponent(encodedId);
    } catch {
      return null;
    }
    if (displayId === COMPUTER_DISPLAY_PRIMARY_KEY) {
      return { kind: 'display' };
    }
    return displayId ? { kind: 'display', displayId } : null;
  }
  if (trimmed.startsWith('window:')) {
    const rest = trimmed.slice('window:'.length);
    const separator = rest.indexOf(':');
    if (separator <= 0) {
      return null;
    }
    const encodedApp = rest.slice(0, separator);
    const selector = rest.slice(separator + 1);
    let app: string;
    try {
      app = decodeURIComponent(encodedApp);
    } catch {
      return null;
    }
    if (!app) {
      return null;
    }
    if (selector === 'active') {
      return { kind: 'window', app };
    }
    if (selector.startsWith('id=')) {
      const encodedId = selector.slice('id='.length);
      if (!encodedId) {
        return null;
      }
      let windowId: string;
      try {
        windowId = decodeURIComponent(encodedId);
      } catch {
        return null;
      }
      return windowId ? { kind: 'window', app, windowId } : null;
    }
    if (selector.startsWith('index=')) {
      const rawIndex = selector.slice('index='.length);
      if (!/^\d+$/.test(rawIndex)) {
        return null;
      }
      const windowIndex = Number(rawIndex);
      if (!Number.isSafeInteger(windowIndex)) {
        return null;
      }
      return { kind: 'window', app, windowIndex };
    }
    return null;
  }
  return null;
}

export const ComputerIceServerSchema = z.union([
  z.string().trim().min(1),
  z.object({
    urls: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  }),
]);
export type ComputerIceServer = z.infer<typeof ComputerIceServerSchema>;

export const ComputerDirectStreamEndpointSchema = z.object({
  /** Candidate direct WebSocket URLs (loopback + LAN IPv4), e.g. `ws://192.168.1.10:54321/computer`. */
  urls: z.array(z.string().trim().min(1)).default([]),
  /** Ephemeral per-daemon bearer token delivered only inside E2EE RPC responses. */
  token: z.string().min(1),
  /** Direct stream protocol version. */
  version: z.number().int().positive().default(1),
  /** Whether the daemon supports WebRTC DataChannel P2P direct streaming. */
  webrtc: z.boolean().optional(),
  /** Optional ICE servers (STUN/TURN) advertised by the daemon for P2P NAT traversal. */
  iceServers: z.array(ComputerIceServerSchema).optional(),
});
export type ComputerDirectStreamEndpoint = z.infer<typeof ComputerDirectStreamEndpointSchema>;

// ─── Phase 1 Desktop Models ───────────────────────────────────

export const ComputerAppInfoSchema = z.object({
  name: z.string().trim().min(1),
  bundleId: z.string().trim().min(1).nullable().optional(),
  pid: z.number().int().positive(),
});
export type ComputerAppInfo = z.infer<typeof ComputerAppInfoSchema>;

export const ComputerListedAppSchema = ComputerAppInfoSchema.extend({
  /** macOS: the app has no Dock icon; it is listed only while it shows a window. */
  accessory: z.boolean().nullable().optional(),
  isRunning: z.boolean().default(true),
  lastUsedAt: z.string().nullable().optional(),
  useCount: z.number().int().nonnegative().nullable().optional(),
});
export type ComputerListedApp = z.infer<typeof ComputerListedAppSchema>;

/** Window identifier may be numeric on native platforms or an opaque string. */
export const ComputerWindowIdSchema = z
  .union([z.string().trim().min(1), z.number().int()])
  .transform((value) => String(value));
export type ComputerWindowId = z.infer<typeof ComputerWindowIdSchema>;

export const ComputerWindowInfoSchema = z.object({
  id: ComputerWindowIdSchema.nullable().optional(),
  index: z.number().int().nonnegative().nullable().optional(),
  title: z.string(),
  x: z.number().finite().nullable().optional(),
  y: z.number().finite().nullable().optional(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  isMinimized: z.boolean().nullable().optional(),
  isOffscreen: z.boolean().nullable().optional(),
  isMain: z.boolean().nullable().optional(),
  screenIndex: z.number().int().nonnegative().nullable().optional(),
  platform: z.record(z.string(), z.unknown()).optional(),
});
export type ComputerWindowInfo = z.infer<typeof ComputerWindowInfoSchema>;

export const ComputerWindowListWindowSchema = ComputerWindowInfoSchema.extend({
  app: ComputerAppInfoSchema.optional(),
  index: z.number().int().nonnegative(),
});
export type ComputerWindowListWindow = z.infer<typeof ComputerWindowListWindowSchema>;

export const ComputerFocusedElementSchema = z.object({
  index: z.number().int().nonnegative().nullable(),
  id: z.string().nullable().optional(),
  role: z.string().optional(),
  label: z.string().optional(),
  text: z.string().optional(),
  value: z.string().optional(),
});
export type ComputerFocusedElement = z.infer<typeof ComputerFocusedElementSchema>;

export const ComputerSnapshotTreeDiffSchema = z.object({
  baseSnapshotId: z.string().min(1),
  changed: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
});
export type ComputerSnapshotTreeDiff = z.infer<typeof ComputerSnapshotTreeDiffSchema>;

export const ComputerSnapshotTruncationSchema = z.object({
  truncated: z.boolean(),
  maxNodes: z.number().int().positive().optional(),
  maxDepth: z.number().int().positive().optional(),
  maxDepthReached: z.boolean().optional(),
});
export type ComputerSnapshotTruncation = z.infer<typeof ComputerSnapshotTruncationSchema>;

export const COMPUTER_SCREENSHOT_FORMATS = ['png', 'jpeg'] as const;
export const ComputerScreenshotFormatSchema = z.enum(COMPUTER_SCREENSHOT_FORMATS);
export type ComputerScreenshotFormat = z.infer<typeof ComputerScreenshotFormatSchema>;

export const COMPUTER_SCREENSHOT_MIME_TYPES = {
  png: 'image/png',
  jpeg: 'image/jpeg',
} as const satisfies Record<ComputerScreenshotFormat, string>;

export const ComputerScreenshotMimeTypeSchema = z.enum(['image/png', 'image/jpeg']);
export type ComputerScreenshotMimeType = z.infer<typeof ComputerScreenshotMimeTypeSchema>;

export const ComputerScreenshotSchema = z.object({
  format: ComputerScreenshotFormatSchema.default('png'),
  mimeType: ComputerScreenshotMimeTypeSchema.optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Screenshot pixels per window point; divide visual pixels by this before acting by coordinates. */
  scale: z.number().positive().default(1),
  dataBase64: z.string().min(1).optional(),
  path: z.string().trim().min(1).optional(),
  byteLength: z.number().int().nonnegative().optional(),
  capturedAt: z.number().int().nonnegative().optional(),
  expiresAt: z.string().optional(),
  dataOmitted: z.boolean().optional(),
  engine: z.string().optional(),
  windowId: z.string().nullable().optional(),
});
export type ComputerScreenshot = z.infer<typeof ComputerScreenshotSchema>;

export const ComputerScreenshotStatusSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('captured'),
    metadata: z
      .object({
        engine: z.string().optional(),
        windowId: z.string().nullable().optional(),
      })
      .optional(),
  }),
  z.object({
    state: z.literal('skipped'),
    reason: z.literal('not_requested'),
  }),
  z.object({
    state: z.literal('failed'),
    code: ComputerErrorCodeSchema,
    message: z.string(),
    metadata: z
      .object({
        engine: z.string().optional(),
        windowId: z.string().nullable().optional(),
      })
      .optional(),
  }),
]);
export type ComputerScreenshotStatus = z.infer<typeof ComputerScreenshotStatusSchema>;

export const ComputerSnapshotSchema = z.object({
  id: z.string().min(1),
  app: ComputerAppInfoSchema,
  window: ComputerWindowInfoSchema,
  coordinateSpace: z.literal('window').default('window'),
  treeText: z.string(),
  /** Present only when `treeText` is a diff against the previous snapshot of the same window. */
  treeDiff: ComputerSnapshotTreeDiffSchema.optional(),
  elementCount: z.number().int().nonnegative(),
  focusedElement: ComputerFocusedElementSchema.nullable().default(null),
  /** Elements rendered with the `(disabled)` trait. */
  disabledElementIndexes: z.array(z.number().int().nonnegative()).optional(),
  /** Present only when `treeText` is the subtree of this element. */
  rootElementIndex: z.number().int().nonnegative().optional(),
  truncation: ComputerSnapshotTruncationSchema.optional(),
  screenshot: ComputerScreenshotSchema.nullable().optional(),
  screenshotStatus: ComputerScreenshotStatusSchema.optional(),
  capturedAt: z.number().int().nonnegative().optional(),
});
export type ComputerSnapshot = z.infer<typeof ComputerSnapshotSchema>;

export const ComputerSnapshotResultSchema = z.object({
  snapshot: ComputerSnapshotSchema,
});
export type ComputerSnapshotResult = z.infer<typeof ComputerSnapshotResultSchema>;

export const ComputerActionMetadataSchema = z.object({
  path: z.enum(['accessibility', 'synthetic', 'clipboard']),
  actionName: z.string().nullable().optional(),
  fallbackReason: z.string().nullable().optional(),
  targetWindowId: z.string().nullable().optional(),
  targetWindowIndex: z.number().int().nonnegative().nullable().optional(),
  delivery: ComputerActionDeliverySchema.optional(),
  scrollPosition: ComputerScrollPositionSchema.optional(),
  verification: ComputerActionVerificationSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type ComputerActionMetadata = z.infer<typeof ComputerActionMetadataSchema>;

export const ComputerActionResultSchema = z.object({
  snapshot: ComputerSnapshotSchema,
  action: ComputerActionMetadataSchema.optional(),
});
export type ComputerActionResult = z.infer<typeof ComputerActionResultSchema>;

// ─── Capabilities & Doctor Diagnostics ────────────────────────

export const ComputerProviderCapabilitiesSchema = z.object({
  supports: z.object({
    apps: z
      .object({
        list: z.boolean().default(false),
        bundleIds: z.boolean().default(false),
        pids: z.boolean().default(false),
        launch: z.boolean().default(false),
      })
      .default({}),
    windows: z
      .object({
        list: z.boolean().default(false),
        targetById: z.boolean().default(false),
        targetByIndex: z.boolean().default(false),
        focus: z.boolean().default(false),
        moveResize: z.boolean().default(false),
      })
      .default({}),
    observation: z
      .object({
        screenshot: z.boolean().default(false),
        annotatedScreenshot: z.boolean().default(false),
        elementFrames: z.boolean().default(false),
        ocr: z.boolean().default(false),
        treeDiff: z.boolean().default(false),
        disabledState: z.boolean().default(false),
      })
      .default({}),
    actions: z
      .object({
        click: z.boolean().default(false),
        typeText: z.boolean().default(false),
        typeTextElement: z.boolean().default(false),
        pressKey: z.boolean().default(false),
        hotkey: z.boolean().default(false),
        pasteText: z.boolean().default(false),
        scroll: z.boolean().default(false),
        drag: z.boolean().default(false),
        setValue: z.boolean().default(false),
        performAction: z.boolean().default(false),
      })
      .default({}),
    surfaces: z
      .object({
        menus: z.boolean().default(false),
        dialogs: z.boolean().default(false),
        dock: z.boolean().default(false),
        menubar: z.boolean().default(false),
      })
      .default({}),
    input: z
      .object({
        background: z.boolean().default(false),
      })
      .optional(),
  }),
});
export type ComputerProviderCapabilities = z.infer<typeof ComputerProviderCapabilitiesSchema>;

export const ComputerStreamingCapabilitiesSchema = z.object({
  /** Whether `ffmpeg` is installed on platforms that use it for H.264 desktop streaming (Windows/Linux). */
  ffmpeg: z.boolean().optional(),
  /** Whether hardware/low-latency H.264 desktop streaming is available. */
  h264: z.boolean().optional(),
  /** Preferred H.264 encoder name (e.g. `h264_videotoolbox`, `h264_nvenc`, `h264_mf`, `libx264`). */
  preferredEncoder: z.string().min(1).optional(),
});
export type ComputerStreamingCapabilities = z.infer<typeof ComputerStreamingCapabilitiesSchema>;

export const ComputerCapabilitiesSchema = z.object({
  machineId: z.string().trim().min(1).optional(),
  platform: ComputerHostPlatformSchema,
  provider: z.string().min(1),
  providerVersion: z.string().min(1),
  protocolVersion: z.number().int().positive().default(1),
  supports: ComputerProviderCapabilitiesSchema.shape.supports,
  checkedAt: z.number().int().nonnegative().optional(),
  /** Optional LAN/loopback/WebRTC direct desktop streaming endpoint (Phase 2). */
  directStream: ComputerDirectStreamEndpointSchema.optional(),
  /** Optional desktop video streaming encoder/tool availability (Phase 2). */
  streaming: ComputerStreamingCapabilitiesSchema.optional(),
});
export type ComputerCapabilities = z.infer<typeof ComputerCapabilitiesSchema>;

export const COMPUTER_BACKGROUND_TRANSPORT_MODES = [
  'accessibility',
  'synthetic',
  'none',
  'unknown',
] as const;
export const ComputerBackgroundTransportModeSchema = z.enum(
  COMPUTER_BACKGROUND_TRANSPORT_MODES,
);
export type ComputerBackgroundTransportMode = z.infer<
  typeof ComputerBackgroundTransportModeSchema
>;

export const ComputerBackgroundTransportSchema = z.object({
  available: z.boolean(),
  mode: ComputerBackgroundTransportModeSchema.optional(),
  supportedActions: z.array(z.string().min(1)).optional(),
  reason: z.string().optional(),
});
export type ComputerBackgroundTransport = z.infer<typeof ComputerBackgroundTransportSchema>;

export const ComputerHelperDiagnosticSchema = z.object({
  available: z.boolean(),
  compiled: z.boolean(),
  signed: z.boolean(),
  path: z.string().nullable().optional(),
  version: z.string().nullable().optional(),
  reason: z.string().optional(),
  compileOutput: z.string().optional(),
  signatureStatus: z.string().optional(),
});
export type ComputerHelperDiagnostic = z.infer<typeof ComputerHelperDiagnosticSchema>;

export const ComputerDoctorReportSchema = z.object({
  ok: z.boolean(),
  platform: ComputerHostPlatformSchema,
  platformVersion: z.string().optional(),
  accessibility: ComputerPermissionStateSchema,
  screenRecording: ComputerPermissionStateSchema,
  backgroundTransport: ComputerBackgroundTransportSchema,
  helper: ComputerHelperDiagnosticSchema,
  /** Human-readable names of missing dependencies, permissions, or capabilities. */
  missing: z.array(z.string().min(1)).default([]),
  /** Ordered repair suggestions for the user. */
  recommendations: z.array(z.string().min(1)).default([]),
  checkedAt: z.number().int().nonnegative(),
});
export type ComputerDoctorReport = z.infer<typeof ComputerDoctorReportSchema>;

// ─── Phase 1 Action Request & Response Schemas ────────────────

export const COMPUTER_WAIT_DEFAULT_TIMEOUT_MS = 10_000;
export const COMPUTER_WAIT_MAX_TIMEOUT_MS = 120_000;

export const ComputerScreenshotOptionsSchema = z.object({
  include: z.boolean().default(true),
  format: ComputerScreenshotFormatSchema.default('png'),
  scale: z.number().positive().optional(),
  maxEdge: z.number().int().positive().optional(),
  savePath: z.string().trim().min(1).optional(),
  includeData: z.boolean().default(true),
});
export type ComputerScreenshotOptions = z.infer<typeof ComputerScreenshotOptionsSchema>;

/** Common app + window selector fields shared by desktop control requests. */
export const ComputerWindowTargetSchema = z.object({
  /** Desktop app selector: bundle ID, app name, or `pid:<number>`. */
  app: z.string().trim().min(1),
  windowId: z.string().trim().min(1).optional(),
  windowIndex: z.number().int().nonnegative().optional(),
});
export type ComputerWindowTarget = z.infer<typeof ComputerWindowTargetSchema>;

/** Common app + window selector plus a short-lived element index from a fresh snapshot. */
export const ComputerElementTargetSchema = ComputerWindowTargetSchema.extend({
  elementIndex: z.number().int().nonnegative(),
});
export type ComputerElementTarget = z.infer<typeof ComputerElementTargetSchema>;

export const COMPUTER_MOUSE_BUTTONS = ['left', 'right', 'middle'] as const;
export const ComputerMouseButtonSchema = z.enum(COMPUTER_MOUSE_BUTTONS);
export type ComputerMouseButton = z.infer<typeof ComputerMouseButtonSchema>;

export const COMPUTER_SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
export const ComputerScrollDirectionSchema = z.enum(COMPUTER_SCROLL_DIRECTIONS);
export type ComputerScrollDirection = z.infer<typeof ComputerScrollDirectionSchema>;

// 1. capabilities
export const ComputerCapabilitiesRequestSchema = z.object({});
export type ComputerCapabilitiesRequest = z.infer<typeof ComputerCapabilitiesRequestSchema>;
export const ComputerCapabilitiesResponseSchema = ComputerCapabilitiesSchema;
export type ComputerCapabilitiesResponse = ComputerCapabilities;

// 2. doctor
export const ComputerDoctorRequestSchema = z.object({});
export type ComputerDoctorRequest = z.infer<typeof ComputerDoctorRequestSchema>;
export const ComputerDoctorResponseSchema = ComputerDoctorReportSchema;
export type ComputerDoctorResponse = ComputerDoctorReport;

// 3. list-apps
export const ComputerListAppsRequestSchema = z.object({
  query: z.string().trim().min(1).optional(),
  includeSystem: z.boolean().default(false),
});
export type ComputerListAppsRequest = z.infer<typeof ComputerListAppsRequestSchema>;

export const ComputerListAppsResponseSchema = z.object({
  apps: z.array(ComputerListedAppSchema),
  capturedAt: z.number().int().nonnegative().optional(),
});
export type ComputerListAppsResponse = z.infer<typeof ComputerListAppsResponseSchema>;

// 4. list-windows
export const ComputerListWindowsRequestSchema = z.object({
  app: z.string().trim().min(1),
  includeMinimized: z.boolean().default(true),
});
export type ComputerListWindowsRequest = z.infer<typeof ComputerListWindowsRequestSchema>;

export const ComputerListWindowsResponseSchema = z.object({
  app: ComputerAppInfoSchema,
  windows: z.array(ComputerWindowListWindowSchema),
  capturedAt: z.number().int().nonnegative().optional(),
});
export type ComputerListWindowsResponse = z.infer<typeof ComputerListWindowsResponseSchema>;

// 5. launch-app
export const ComputerLaunchAppRequestSchema = z.object({
  app: z.string().trim().min(1),
  /** Bring the launched app to the foreground (requires explicit user consent). */
  activate: z.boolean().default(false),
});
export type ComputerLaunchAppRequest = z.infer<typeof ComputerLaunchAppRequestSchema>;

export const ComputerLaunchAppResponseSchema = z.object({
  app: ComputerAppInfoSchema,
  /** False when the app was already running and was left alone. */
  launched: z.boolean(),
  delivery: ComputerActionDeliverySchema,
});
export type ComputerLaunchAppResponse = z.infer<typeof ComputerLaunchAppResponseSchema>;

// 6. get-app-state
export const ComputerGetAppStateRequestSchema = ComputerWindowTargetSchema.extend({
  /** Read only this element and its descendants (subtree). */
  elementIndex: z.number().int().nonnegative().optional(),
  /** Case-insensitive text filter; prints matching elements with their ancestors. */
  query: z.string().trim().min(1).optional(),
  maxElements: z.number().int().positive().max(10_000).optional(),
  maxDepth: z.number().int().positive().max(64).optional(),
  fullTree: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerGetAppStateRequest = z.infer<typeof ComputerGetAppStateRequestSchema>;
export const ComputerGetAppStateResponseSchema = ComputerSnapshotResultSchema;
export type ComputerGetAppStateResponse = ComputerSnapshotResult;

// 7. click
export const ComputerClickRequestSchema = ComputerWindowTargetSchema.extend({
  elementIndex: z.number().int().nonnegative().optional(),
  /** Window-local coordinates in pixels (screenshot pixels divided by screenshot.scale). */
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  mouseButton: ComputerMouseButtonSchema.default('left'),
  clickCount: z.number().int().min(1).max(3).default(1),
  modifiers: z.array(z.string().trim().min(1)).max(4).optional(),
  /** Bring the window forward before clicking (requires explicit user consent). */
  restoreWindow: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
}).superRefine((value, ctx) => {
  const hasElement = value.elementIndex !== undefined;
  const hasPoint = value.x !== undefined || value.y !== undefined;
  if (!hasElement && value.x === undefined && value.y === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['elementIndex'],
      message: 'click requires elementIndex or window-local x/y coordinates',
    });
    return;
  }
  if (hasPoint && (value.x === undefined || value.y === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['x'],
      message: 'click requires both x and y when targeting a point',
    });
  }
});
export type ComputerClickRequest = z.infer<typeof ComputerClickRequestSchema>;
export const ComputerClickResponseSchema = ComputerActionResultSchema;
export type ComputerClickResponse = ComputerActionResult;

// 8. perform-secondary-action
export const ComputerPerformSecondaryActionRequestSchema = ComputerElementTargetSchema.extend({
  action: z.string().trim().min(1),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerPerformSecondaryActionRequest = z.infer<
  typeof ComputerPerformSecondaryActionRequestSchema
>;
export const ComputerPerformSecondaryActionResponseSchema = ComputerActionResultSchema;
export type ComputerPerformSecondaryActionResponse = ComputerActionResult;

// 9. set-value
export const ComputerSetValueRequestSchema = ComputerElementTargetSchema.extend({
  value: z.string(),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerSetValueRequest = z.infer<typeof ComputerSetValueRequestSchema>;
export const ComputerSetValueResponseSchema = ComputerActionResultSchema;
export type ComputerSetValueResponse = ComputerActionResult;

// 10. type-text
export const ComputerTypeTextRequestSchema = ComputerWindowTargetSchema.extend({
  text: z.string(),
  /** Insert at this text field's caret without focusing it; requires `actions.typeTextElement`. */
  elementIndex: z.number().int().nonnegative().optional(),
  restoreWindow: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerTypeTextRequest = z.infer<typeof ComputerTypeTextRequestSchema>;
export const ComputerTypeTextResponseSchema = ComputerActionResultSchema;
export type ComputerTypeTextResponse = ComputerActionResult;

// 11. press-key
export const ComputerPressKeyRequestSchema = ComputerWindowTargetSchema.extend({
  key: z.string().trim().min(1),
  restoreWindow: z.boolean().default(false),
  allowSystemShortcut: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerPressKeyRequest = z.infer<typeof ComputerPressKeyRequestSchema>;
export const ComputerPressKeyResponseSchema = ComputerActionResultSchema;
export type ComputerPressKeyResponse = ComputerActionResult;

// 12. hotkey
export const ComputerHotkeyRequestSchema = ComputerWindowTargetSchema.extend({
  /** Modifier chord plus one key, e.g. `['CmdOrCtrl', 'Shift', 'P']`. */
  keys: z.array(z.string().trim().min(1)).min(1).max(8),
  restoreWindow: z.boolean().default(false),
  allowSystemShortcut: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerHotkeyRequest = z.infer<typeof ComputerHotkeyRequestSchema>;
export const ComputerHotkeyResponseSchema = ComputerActionResultSchema;
export type ComputerHotkeyResponse = ComputerActionResult;

// 13. paste-text
export const ComputerPasteTextRequestSchema = ComputerWindowTargetSchema.extend({
  text: z.string(),
  restoreWindow: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerPasteTextRequest = z.infer<typeof ComputerPasteTextRequestSchema>;
export const ComputerPasteTextResponseSchema = ComputerActionResultSchema;
export type ComputerPasteTextResponse = ComputerActionResult;

// 14. scroll
export const ComputerScrollRequestSchema = ComputerWindowTargetSchema.extend({
  elementIndex: z.number().int().nonnegative().optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  direction: ComputerScrollDirectionSchema,
  pages: z.number().finite().positive().max(100).default(1),
  restoreWindow: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
}).superRefine((value, ctx) => {
  const hasElement = value.elementIndex !== undefined;
  const hasPoint = value.x !== undefined || value.y !== undefined;
  if (!hasElement && value.x === undefined && value.y === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['elementIndex'],
      message: 'scroll requires elementIndex or window-local x/y coordinates',
    });
    return;
  }
  if (hasPoint && (value.x === undefined || value.y === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['x'],
      message: 'scroll requires both x and y when targeting a point',
    });
  }
});
export type ComputerScrollRequest = z.infer<typeof ComputerScrollRequestSchema>;
export const ComputerScrollResponseSchema = ComputerActionResultSchema;
export type ComputerScrollResponse = ComputerActionResult;

// 15. drag
export const ComputerDragRequestSchema = ComputerWindowTargetSchema.extend({
  fromElementIndex: z.number().int().nonnegative().optional(),
  toElementIndex: z.number().int().nonnegative().optional(),
  fromX: z.number().finite().optional(),
  fromY: z.number().finite().optional(),
  toX: z.number().finite().optional(),
  toY: z.number().finite().optional(),
  durationMs: z.number().int().positive().max(30_000).optional(),
  restoreWindow: z.boolean().default(false),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
}).superRefine((value, ctx) => {
  const hasElementPair =
    value.fromElementIndex !== undefined && value.toElementIndex !== undefined;
  const hasPointPair =
    value.fromX !== undefined &&
    value.fromY !== undefined &&
    value.toX !== undefined &&
    value.toY !== undefined;
  const hasAnyPointField =
    value.fromX !== undefined ||
    value.fromY !== undefined ||
    value.toX !== undefined ||
    value.toY !== undefined;
  if (!hasElementPair && !hasPointPair) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['fromX'],
      message:
        'drag requires both fromElementIndex/toElementIndex or complete fromX/fromY/toX/toY coordinates',
    });
    return;
  }
  if (
    hasAnyPointField &&
    !hasPointPair &&
    !(value.fromX === undefined && value.fromY === undefined && value.toX === undefined && value.toY === undefined)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['fromX'],
      message: 'drag requires all of fromX, fromY, toX and toY when targeting points',
    });
  }
});
export type ComputerDragRequest = z.infer<typeof ComputerDragRequestSchema>;
export const ComputerDragResponseSchema = ComputerActionResultSchema;
export type ComputerDragResponse = ComputerActionResult;

// 16. wait
export const ComputerWaitRequestSchema = z
  .object({
    app: z.string().trim().min(1),
    windowId: z.string().trim().min(1).optional(),
    windowIndex: z.number().int().nonnegative().optional(),
    /** Wait until an element line contains this text (case-insensitive). */
    text: z.string().min(1).optional(),
    /** Wait until an element containing this text is not disabled. */
    enabled: z.string().min(1).optional(),
    /** Wait until one of the app's windows has this text in its title. */
    windowTitle: z.string().min(1).optional(),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(COMPUTER_WAIT_MAX_TIMEOUT_MS)
      .default(COMPUTER_WAIT_DEFAULT_TIMEOUT_MS),
    screenshot: ComputerScreenshotOptionsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.text && !value.enabled && !value.windowTitle) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text'],
        message: 'wait requires at least one of text, enabled, or windowTitle',
      });
    }
  });
export type ComputerWaitRequest = z.infer<typeof ComputerWaitRequestSchema>;

export const ComputerWaitResponseSchema = z.object({
  snapshot: ComputerSnapshotSchema.optional(),
  windows: z.array(ComputerWindowListWindowSchema).optional(),
  matched: z
    .object({
      text: z.string().optional(),
      enabled: z.string().optional(),
      window: ComputerWindowListWindowSchema.optional(),
    })
    .optional(),
  waitedMs: z.number().int().nonnegative(),
});
export type ComputerWaitResponse = z.infer<typeof ComputerWaitResponseSchema>;

// 17. screenshot
export const ComputerScreenshotRequestSchema = ComputerWindowTargetSchema.extend({
  format: ComputerScreenshotFormatSchema.default('png'),
  scale: z.number().positive().optional(),
  maxEdge: z.number().int().positive().optional(),
  savePath: z.string().trim().min(1).optional(),
  includeData: z.boolean().default(true),
});
export type ComputerScreenshotRequest = z.infer<typeof ComputerScreenshotRequestSchema>;
export const ComputerScreenshotResponseSchema = ComputerScreenshotSchema;
export type ComputerScreenshotResponse = ComputerScreenshot;

// 18. permissions
export const ComputerPermissionsRequestSchema = z.object({
  /** Optional specific permission to guide the user to grant ('accessibility' | 'screenshots'). */
  permission: ComputerPermissionIdSchema.optional(),
  /** Optional UI locale hint for the native permissions dialog (e.g. 'zh-Hans', 'en'). */
  locale: z.string().trim().min(1).max(32).optional(),
});
export type ComputerPermissionsRequest = z.infer<typeof ComputerPermissionsRequestSchema>;

export const ComputerPermissionsResponseSchema = z.object({
  platform: ComputerHostPlatformSchema,
  /** Whether a native permission dialog or setup helper was opened on the target machine. */
  opened: z.boolean(),
  /** Whether all requested permissions were already granted (so no prompt was needed). */
  alreadyGranted: z.boolean(),
  /** Whether this host platform supports an interactive permission prompt. */
  supported: z.boolean(),
  /** Human-readable status or repair guidance. */
  message: z.string(),
  /** Latest known permission states when available. */
  permissions: z
    .object({
      accessibility: ComputerPermissionStateSchema,
      screenshots: ComputerPermissionStateSchema,
    })
    .optional(),
});
export type ComputerPermissionsResponse = z.infer<typeof ComputerPermissionsResponseSchema>;

// 19. batch
export const COMPUTER_BATCH_MAX_STEPS = 20;
export const COMPUTER_BATCH_DEFAULT_TIMEOUT_MS = 60_000;
export const COMPUTER_BATCH_MAX_TIMEOUT_MS = 120_000;

export const ComputerBatchStopReasonSchema = z.enum(['error', 'unverified', 'timeout']);
export type ComputerBatchStopReason = z.infer<typeof ComputerBatchStopReasonSchema>;

export const ComputerBatchStepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), params: ComputerClickRequestSchema }),
  z.object({
    action: z.literal('perform-secondary-action'),
    params: ComputerPerformSecondaryActionRequestSchema,
  }),
  z.object({ action: z.literal('set-value'), params: ComputerSetValueRequestSchema }),
  z.object({ action: z.literal('type-text'), params: ComputerTypeTextRequestSchema }),
  z.object({ action: z.literal('press-key'), params: ComputerPressKeyRequestSchema }),
  z.object({ action: z.literal('hotkey'), params: ComputerHotkeyRequestSchema }),
  z.object({ action: z.literal('paste-text'), params: ComputerPasteTextRequestSchema }),
  z.object({ action: z.literal('scroll'), params: ComputerScrollRequestSchema }),
  z.object({ action: z.literal('drag'), params: ComputerDragRequestSchema }),
  z.object({ action: z.literal('wait'), params: ComputerWaitRequestSchema }),
]);
export type ComputerBatchStep = z.infer<typeof ComputerBatchStepSchema>;

export const ComputerBatchRequestSchema = ComputerWindowTargetSchema.extend({
  steps: z.array(ComputerBatchStepSchema).min(1).max(COMPUTER_BATCH_MAX_STEPS),
  stopOnUnverified: z.boolean().default(true),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(COMPUTER_BATCH_MAX_TIMEOUT_MS)
    .default(COMPUTER_BATCH_DEFAULT_TIMEOUT_MS),
  screenshot: ComputerScreenshotOptionsSchema.optional(),
});
export type ComputerBatchRequest = z.infer<typeof ComputerBatchRequestSchema>;

export const ComputerBatchStepResultSchema = z.object({
  index: z.number().int().nonnegative(),
  action: z.string(),
  ok: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  delivery: ComputerActionDeliverySchema.optional(),
  path: z.enum(['accessibility', 'synthetic', 'clipboard']).optional(),
  verification: ComputerActionVerificationSchema.optional(),
  errorCode: ComputerErrorCodeSchema.optional(),
  error: z.string().optional(),
  stoppedReason: ComputerBatchStopReasonSchema.optional(),
});
export type ComputerBatchStepResult = z.infer<typeof ComputerBatchStepResultSchema>;

export const ComputerBatchResponseSchema = z.object({
  ok: z.boolean(),
  completedSteps: z.number().int().nonnegative(),
  totalSteps: z.number().int().positive(),
  stoppedAt: z.number().int().nonnegative().optional(),
  stoppedReason: ComputerBatchStopReasonSchema.optional(),
  durationMs: z.number().int().nonnegative(),
  steps: z.array(ComputerBatchStepResultSchema),
  snapshot: ComputerSnapshotSchema.optional(),
});
export type ComputerBatchResponse = z.infer<typeof ComputerBatchResponseSchema>;

// ─── Unified Control RPC Envelope ─────────────────────────────

export const COMPUTER_RPC_METHOD = 'computer-control' as const;
export const COMPUTER_PEER_RPC_METHOD = 'computer-peer-control' as const;
export const COMPUTER_PEER_PURPOSE = 'computer-peer-control' as const;

export const COMPUTER_CONTROL_ACTIONS = [
  'capabilities',
  'doctor',
  'permissions',
  'list-apps',
  'list-windows',
  'launch-app',
  'get-app-state',
  'click',
  'perform-secondary-action',
  'set-value',
  'type-text',
  'press-key',
  'hotkey',
  'paste-text',
  'scroll',
  'drag',
  'wait',
  'screenshot',
  'batch',
] as const;
export const ComputerControlActionSchema = z.enum(COMPUTER_CONTROL_ACTIONS);
export type ComputerControlAction = z.infer<typeof ComputerControlActionSchema>;

export const ComputerControlRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('capabilities'),
    params: ComputerCapabilitiesRequestSchema.default({}),
  }),
  z.object({
    action: z.literal('doctor'),
    params: ComputerDoctorRequestSchema.default({}),
  }),
  z.object({
    action: z.literal('permissions'),
    params: ComputerPermissionsRequestSchema.default({}),
  }),
  z.object({
    action: z.literal('list-apps'),
    params: ComputerListAppsRequestSchema.default({}),
  }),
  z.object({ action: z.literal('list-windows'), params: ComputerListWindowsRequestSchema }),
  z.object({ action: z.literal('launch-app'), params: ComputerLaunchAppRequestSchema }),
  z.object({ action: z.literal('get-app-state'), params: ComputerGetAppStateRequestSchema }),
  z.object({ action: z.literal('click'), params: ComputerClickRequestSchema }),
  z.object({
    action: z.literal('perform-secondary-action'),
    params: ComputerPerformSecondaryActionRequestSchema,
  }),
  z.object({ action: z.literal('set-value'), params: ComputerSetValueRequestSchema }),
  z.object({ action: z.literal('type-text'), params: ComputerTypeTextRequestSchema }),
  z.object({ action: z.literal('press-key'), params: ComputerPressKeyRequestSchema }),
  z.object({ action: z.literal('hotkey'), params: ComputerHotkeyRequestSchema }),
  z.object({ action: z.literal('paste-text'), params: ComputerPasteTextRequestSchema }),
  z.object({ action: z.literal('scroll'), params: ComputerScrollRequestSchema }),
  z.object({ action: z.literal('drag'), params: ComputerDragRequestSchema }),
  z.object({ action: z.literal('wait'), params: ComputerWaitRequestSchema }),
  z.object({ action: z.literal('screenshot'), params: ComputerScreenshotRequestSchema }),
  z.object({ action: z.literal('batch'), params: ComputerBatchRequestSchema }),
]);
export type ComputerControlRequest = z.infer<typeof ComputerControlRequestSchema>;

export const ComputerControlResultSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('capabilities'), data: ComputerCapabilitiesResponseSchema }),
  z.object({ action: z.literal('doctor'), data: ComputerDoctorResponseSchema }),
  z.object({ action: z.literal('permissions'), data: ComputerPermissionsResponseSchema }),
  z.object({ action: z.literal('list-apps'), data: ComputerListAppsResponseSchema }),
  z.object({ action: z.literal('list-windows'), data: ComputerListWindowsResponseSchema }),
  z.object({ action: z.literal('launch-app'), data: ComputerLaunchAppResponseSchema }),
  z.object({ action: z.literal('get-app-state'), data: ComputerGetAppStateResponseSchema }),
  z.object({ action: z.literal('click'), data: ComputerClickResponseSchema }),
  z.object({
    action: z.literal('perform-secondary-action'),
    data: ComputerPerformSecondaryActionResponseSchema,
  }),
  z.object({ action: z.literal('set-value'), data: ComputerSetValueResponseSchema }),
  z.object({ action: z.literal('type-text'), data: ComputerTypeTextResponseSchema }),
  z.object({ action: z.literal('press-key'), data: ComputerPressKeyResponseSchema }),
  z.object({ action: z.literal('hotkey'), data: ComputerHotkeyResponseSchema }),
  z.object({ action: z.literal('paste-text'), data: ComputerPasteTextResponseSchema }),
  z.object({ action: z.literal('scroll'), data: ComputerScrollResponseSchema }),
  z.object({ action: z.literal('drag'), data: ComputerDragResponseSchema }),
  z.object({ action: z.literal('wait'), data: ComputerWaitResponseSchema }),
  z.object({ action: z.literal('screenshot'), data: ComputerScreenshotResponseSchema }),
  z.object({ action: z.literal('batch'), data: ComputerBatchResponseSchema }),
]);
export type ComputerControlResult = z.infer<typeof ComputerControlResultSchema>;

export const ComputerControlErrorSchema = z.object({
  ok: z.literal(false),
  code: ComputerErrorCodeSchema,
  error: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ComputerControlError = z.infer<typeof ComputerControlErrorSchema>;

export const ComputerControlResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    result: ComputerControlResultSchema,
  }),
  ComputerControlErrorSchema,
]);
export type ComputerControlResponse = z.infer<typeof ComputerControlResponseSchema>;

// ─── Cross-Machine E2EE Peer Control Envelope ─────────────────

/** Account-key sealed payload for `computer-peer-control` RPC calls between machines. */
export const ComputerPeerControlRequestSchema = z.object({
  targetMachineId: z.string().trim().min(1),
  request: ComputerControlRequestSchema,
});
export type ComputerPeerControlRequest = z.infer<typeof ComputerPeerControlRequestSchema>;

export const ComputerPeerControlResponseSchema = z.object({
  response: ComputerControlResponseSchema,
});
export type ComputerPeerControlResponse = z.infer<typeof ComputerPeerControlResponseSchema>;

// ─── Phase 2 Socket.IO E2EE Streaming Contract ─────────────────

export const COMPUTER_SUBSCRIBE_EVENT = 'computer-subscribe' as const;
export const COMPUTER_UNSUBSCRIBE_EVENT = 'computer-unsubscribe' as const;
export const COMPUTER_FRAME_EVENT = 'computer-frame' as const;
export const COMPUTER_INPUT_EVENT = 'computer-input' as const;
export const COMPUTER_STREAM_DEMAND_EVENT = 'computer-stream-demand' as const;
export const COMPUTER_RTC_SIGNAL_EVENT = 'computer-rtc-signal' as const;
export const COMPUTER_DIRECT_WS_PATH = '/computer' as const;
export const COMPUTER_RTC_DATACHANNEL_LABEL = 'computer' as const;
export const COMPUTER_RTC_CHUNK_SIZE = 48 * 1024;

export const COMPUTER_STREAM_CODECS = ['h264', 'jpeg'] as const;
export const ComputerStreamCodecSchema = z.enum(COMPUTER_STREAM_CODECS);
export type ComputerStreamCodec = z.infer<typeof ComputerStreamCodecSchema>;

export const COMPUTER_STREAM_STATES = [
  'starting',
  'live',
  'paused',
  'reconnecting',
  'stopped',
  'error',
] as const;
export const ComputerStreamStateSchema = z.enum(COMPUTER_STREAM_STATES);
export type ComputerStreamState = z.infer<typeof ComputerStreamStateSchema>;

export const COMPUTER_CAPTURE_ENGINES = [
  'screenCaptureKit',
  'cgWindowList',
  'x11',
  'pipewire',
  'dxgi',
  'wgc',
  'gdi',
  'wayland',
  'unknown',
] as const;
export const ComputerCaptureEngineSchema = z.enum(COMPUTER_CAPTURE_ENGINES);
export type ComputerCaptureEngine = z.infer<typeof ComputerCaptureEngineSchema>;

export const ComputerStreamDeliveryModeSchema = ComputerDeliveryModeSchema;
export type ComputerStreamDeliveryMode = ComputerDeliveryMode;

export const ComputerStreamFrameMetaSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Captured pixels per window/display point. */
  scale: z.number().positive(),
  quality: ComputerStreamQualityPresetSchema,
  targetKey: z.string().trim().min(1),
  captureEngine: ComputerCaptureEngineSchema,
  deliveryMode: ComputerStreamDeliveryModeSchema,
});
export type ComputerStreamFrameMeta = z.infer<typeof ComputerStreamFrameMetaSchema>;

export const ComputerH264ConfigPacketSchema = ComputerStreamFrameMetaSchema.extend({
  t: z.literal('config'),
  codec: z.literal('h264'),
  seq: z.number().int().nonnegative(),
  timestampMs: z.number().int().nonnegative(),
  dataBase64: z.string().min(1),
});
export type ComputerH264ConfigPacket = z.infer<typeof ComputerH264ConfigPacketSchema>;

export const ComputerH264KeyFramePacketSchema = ComputerStreamFrameMetaSchema.extend({
  t: z.literal('keyFrame'),
  codec: z.literal('h264'),
  seq: z.number().int().nonnegative(),
  timestampMs: z.number().int().nonnegative(),
  dataBase64: z.string().min(1),
});
export type ComputerH264KeyFramePacket = z.infer<typeof ComputerH264KeyFramePacketSchema>;

export const ComputerH264DeltaPacketSchema = ComputerStreamFrameMetaSchema.extend({
  t: z.literal('delta'),
  codec: z.literal('h264'),
  seq: z.number().int().nonnegative(),
  timestampMs: z.number().int().nonnegative(),
  dataBase64: z.string().min(1),
});
export type ComputerH264DeltaPacket = z.infer<typeof ComputerH264DeltaPacketSchema>;

export const ComputerJpegPacketSchema = ComputerStreamFrameMetaSchema.extend({
  t: z.literal('jpeg'),
  codec: z.literal('jpeg'),
  seq: z.number().int().nonnegative(),
  timestampMs: z.number().int().nonnegative(),
  dataBase64: z.string().min(1),
});
export type ComputerJpegPacket = z.infer<typeof ComputerJpegPacketSchema>;

export const ComputerStatusPacketSchema = z.object({
  t: z.literal('status'),
  state: ComputerStreamStateSchema,
  codec: ComputerStreamCodecSchema.optional(),
  quality: ComputerStreamQualityPresetSchema.optional(),
  targetKey: z.string().trim().min(1).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  scale: z.number().positive().optional(),
  captureEngine: ComputerCaptureEngineSchema.optional(),
  deliveryMode: ComputerStreamDeliveryModeSchema.optional(),
  timestampMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  message: z.string().optional(),
});
export type ComputerStatusPacket = z.infer<typeof ComputerStatusPacketSchema>;

export const ComputerStreamPacketSchema = z.discriminatedUnion('t', [
  ComputerH264ConfigPacketSchema,
  ComputerH264KeyFramePacketSchema,
  ComputerH264DeltaPacketSchema,
  ComputerJpegPacketSchema,
  ComputerStatusPacketSchema,
]);
export type ComputerStreamPacket = z.infer<typeof ComputerStreamPacketSchema>;

// ─── Phase 2 Stream Input Events ──────────────────────────────

/** Normalized coordinate in `[0, 1]` relative to the target window/display, top-left origin. */
export const ComputerNormalizedCoordSchema = z.number().finite().min(0).max(1);
export type ComputerNormalizedCoord = z.infer<typeof ComputerNormalizedCoordSchema>;

export const COMPUTER_MOUSE_EVENT_TYPES = [
  'move',
  'down',
  'up',
  'click',
  'double-click',
  'right-click',
  'middle-click',
  'drag',
  'scroll',
] as const;
export const ComputerMouseEventTypeSchema = z.enum(COMPUTER_MOUSE_EVENT_TYPES);
export type ComputerMouseEventType = z.infer<typeof ComputerMouseEventTypeSchema>;

const computerStreamMousePointerFields = {
  x: ComputerNormalizedCoordSchema,
  y: ComputerNormalizedCoordSchema,
  modifiers: z.array(z.string().trim().min(1)).max(4).optional(),
  /** Bring the target window forward before delivering input (requires explicit consent). */
  restoreWindow: z.boolean().optional(),
};

export const ComputerStreamMouseInputEventSchema = z.discriminatedUnion('event', [
  z.object({ kind: z.literal('mouse'), event: z.literal('move'), ...computerStreamMousePointerFields }),
  z.object({ kind: z.literal('mouse'), event: z.literal('down'), ...computerStreamMousePointerFields }),
  z.object({ kind: z.literal('mouse'), event: z.literal('up'), ...computerStreamMousePointerFields }),
  z.object({ kind: z.literal('mouse'), event: z.literal('click'), ...computerStreamMousePointerFields }),
  z.object({
    kind: z.literal('mouse'),
    event: z.literal('double-click'),
    ...computerStreamMousePointerFields,
  }),
  z.object({
    kind: z.literal('mouse'),
    event: z.literal('right-click'),
    ...computerStreamMousePointerFields,
  }),
  z.object({
    kind: z.literal('mouse'),
    event: z.literal('middle-click'),
    ...computerStreamMousePointerFields,
  }),
  z.object({
    kind: z.literal('mouse'),
    event: z.literal('drag'),
    fromX: ComputerNormalizedCoordSchema,
    fromY: ComputerNormalizedCoordSchema,
    toX: ComputerNormalizedCoordSchema,
    toY: ComputerNormalizedCoordSchema,
    durationMs: z.number().int().positive().max(30_000).optional(),
    modifiers: z.array(z.string().trim().min(1)).max(4).optional(),
    restoreWindow: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('mouse'),
    event: z.literal('scroll'),
    x: ComputerNormalizedCoordSchema,
    y: ComputerNormalizedCoordSchema,
    deltaX: z.number().finite().default(0),
    deltaY: z.number().finite().default(0),
    modifiers: z.array(z.string().trim().min(1)).max(4).optional(),
    restoreWindow: z.boolean().optional(),
  }),
]);
export type ComputerStreamMouseInputEvent = z.infer<typeof ComputerStreamMouseInputEventSchema>;

export const COMPUTER_STREAM_KEY_ACTIONS = ['press', 'down', 'up'] as const;
export const ComputerStreamKeyActionSchema = z.enum(COMPUTER_STREAM_KEY_ACTIONS);
export type ComputerStreamKeyAction = z.infer<typeof ComputerStreamKeyActionSchema>;

export const ComputerStreamInputEventSchema = z.union([
  ComputerStreamMouseInputEventSchema,
  z.object({
    kind: z.literal('key'),
    key: z.string().min(1),
    /** Optional standard DOM `KeyboardEvent.code` (e.g. `KeyA`, `ControlLeft`, `F5`, `NumpadEnter`). */
    code: z.string().trim().min(1).optional(),
    action: ComputerStreamKeyActionSchema.default('press'),
    repeat: z.boolean().optional(),
    modifiers: z.array(z.string().trim().min(1)).max(4).optional(),
    allowSystemShortcut: z.boolean().optional(),
    restoreWindow: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('release-keys'),
    restoreWindow: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('hotkey'),
    /** Modifier chord plus one key, e.g. `['CmdOrCtrl', 'Shift', 'P']`. */
    keys: z.array(z.string().trim().min(1)).min(1).max(8),
    allowSystemShortcut: z.boolean().optional(),
    restoreWindow: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('text'),
    text: z.string().min(1),
    restoreWindow: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('paste'),
    text: z.string(),
    restoreWindow: z.boolean().optional(),
  }),
]);
export type ComputerStreamInputEvent = z.infer<typeof ComputerStreamInputEventSchema>;

// ─── Phase 2 Relay Subscription, Demand & Encrypted Payloads ──

export const ComputerSubscribeRequestSchema = z.object({
  machineId: z.string().trim().min(1),
  targetKey: z.string().trim().min(1),
  target: ComputerStreamTargetSchema.optional(),
  quality: ComputerStreamQualityPresetSchema.optional(),
});
export type ComputerSubscribeRequest = z.infer<typeof ComputerSubscribeRequestSchema>;

export const ComputerUnsubscribeRequestSchema = z.object({
  machineId: z.string().trim().min(1),
  targetKey: z.string().trim().min(1),
});
export type ComputerUnsubscribeRequest = z.infer<typeof ComputerUnsubscribeRequestSchema>;

/** Frame emitted by daemon to server; `payload` is E2EE ciphertext of `ComputerStreamPacket`. */
export const ComputerEncryptedFrameSchema = z.object({
  targetKey: z.string().trim().min(1),
  seq: z.number().int().nonnegative(),
  codec: ComputerStreamCodecSchema,
  keyFrame: z.boolean().optional(),
  config: z.boolean().optional(),
  payload: z.string().min(1),
});
export type ComputerEncryptedFrame = z.infer<typeof ComputerEncryptedFrameSchema>;

/** Frame relayed by server to subscribed clients with server-trusted `machineId`. */
export const ComputerRelayedFrameSchema = ComputerEncryptedFrameSchema.extend({
  machineId: z.string().trim().min(1),
});
export type ComputerRelayedFrame = z.infer<typeof ComputerRelayedFrameSchema>;

/** Fast one-way E2EE input event sent from client -> server -> daemon. */
export const ComputerEncryptedInputSchema = z.object({
  machineId: z.string().trim().min(1),
  targetKey: z.string().trim().min(1),
  payload: z.string().min(1),
});
export type ComputerEncryptedInput = z.infer<typeof ComputerEncryptedInputSchema>;

/** Fast one-way E2EE input delivered from server to the target machine-scoped daemon. */
export const ComputerDaemonInputSchema = z.object({
  targetKey: z.string().trim().min(1),
  payload: z.string().min(1),
});
export type ComputerDaemonInput = z.infer<typeof ComputerDaemonInputSchema>;

/** Demand signal sent by server to daemon when viewer count changes or a new viewer needs a keyframe. */
export const ComputerStreamDemandSchema = z.object({
  target: ComputerStreamTargetSchema,
  quality: ComputerStreamQualityPresetSchema,
  viewerCount: z.number().int().nonnegative(),
  targetKey: z.string().trim().min(1).optional(),
  requestKeyFrame: z.boolean().optional(),
});
export type ComputerStreamDemand = z.infer<typeof ComputerStreamDemandSchema>;

// ─── Phase 2 Direct LAN / Loopback E2EE WebSocket Protocol ────

export const ComputerDirectStreamClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    targetKey: z.string().trim().min(1),
    target: ComputerStreamTargetSchema.optional(),
    quality: ComputerStreamQualityPresetSchema.optional(),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    targetKey: z.string().trim().min(1),
  }),
  z.object({
    type: z.literal('input'),
    targetKey: z.string().trim().min(1),
    /** E2EE ciphertext of `ComputerStreamInputEvent`. */
    payload: z.string().min(1),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().int().nonnegative(),
  }),
]);
export type ComputerDirectStreamClientMessage = z.infer<
  typeof ComputerDirectStreamClientMessageSchema
>;

export const ComputerDirectStreamServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribed'),
    targetKey: z.string().trim().min(1),
    ok: z.boolean(),
    quality: ComputerStreamQualityPresetSchema.optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('frame'),
    frame: ComputerRelayedFrameSchema,
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().int().nonnegative(),
  }),
]);
export type ComputerDirectStreamServerMessage = z.infer<
  typeof ComputerDirectStreamServerMessageSchema
>;

/** Framing envelope used to split large direct-stream JSON messages (> 48 KB) over WebRTC DataChannels. */
export const ComputerDirectStreamChunkMessageSchema = z.object({
  type: z.literal('chunk'),
  id: z.number().int().nonnegative(),
  index: z.number().int().nonnegative(),
  total: z.number().int().positive().max(256),
  data: z.string(),
});
export type ComputerDirectStreamChunkMessage = z.infer<
  typeof ComputerDirectStreamChunkMessageSchema
>;

// ─── Phase 2 WebRTC DataChannel P2P Signaling ─────────────────

export const ComputerRtcSignalPayloadSchema = z.discriminatedUnion('type', [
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
export type ComputerRtcSignalPayload = z.infer<typeof ComputerRtcSignalPayloadSchema>;

/** Signaling envelope sent from client -> server -> client (carries target `machineId`). */
export const ComputerRtcClientSignalSchema = z.object({
  machineId: z.string().trim().min(1),
  peerId: z.string().trim().min(1).max(128),
  /** Optional stream target key when a peer session is scoped to one desktop target. */
  targetKey: z.string().trim().min(1).optional(),
  signal: ComputerRtcSignalPayloadSchema,
});
export type ComputerRtcClientSignal = z.infer<typeof ComputerRtcClientSignalSchema>;

/** Signaling envelope exchanged between server <-> machine-scoped daemon (scoped by connection's `machineId`). */
export const ComputerRtcDaemonSignalSchema = z.object({
  peerId: z.string().trim().min(1).max(128),
  targetKey: z.string().trim().min(1).optional(),
  signal: ComputerRtcSignalPayloadSchema,
});
export type ComputerRtcDaemonSignal = z.infer<typeof ComputerRtcDaemonSignalSchema>;
