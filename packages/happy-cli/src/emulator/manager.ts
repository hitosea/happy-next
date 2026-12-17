import { mkdir, writeFile } from 'node:fs/promises';
import { platform as osPlatform } from 'node:os';
import { dirname } from 'node:path';
import {
  buildEmulatorProjectKey,
  DEFAULT_EMULATOR_QUALITY,
  EmulatorControlRequestSchema,
  getEmulatorQualitySpec,
  isEmulatorQualityPreset,
  normalizeEmulatorProjectPath,
  parseEmulatorProjectKey,
  type EmulatorActionAckResponse,
  type EmulatorAppRequest,
  type EmulatorAppResponse,
  type EmulatorAttachRequest,
  type EmulatorAttachResponse,
  type EmulatorAvailability,
  type EmulatorAxBounds,
  type EmulatorAxNode,
  type EmulatorAxRequest,
  type EmulatorAxResponse,
  type EmulatorButtonRequest,
  type EmulatorButtonResponse,
  type EmulatorClipboardRequest,
  type EmulatorClipboardResponse,
  type EmulatorControlError,
  type EmulatorControlRequest,
  type EmulatorControlResponse,
  type EmulatorCrashesRequest,
  type EmulatorCrashesResponse,
  type EmulatorDetachRequest,
  type EmulatorDetachResponse,
  type EmulatorDevice,
  type EmulatorDevicesRequest,
  type EmulatorDevicesResponse,
  type EmulatorDirectStreamEndpoint,
  type EmulatorDoubleTapRequest,
  type EmulatorDoubleTapResponse,
  type EmulatorErrorCode,
  type EmulatorExecRequest,
  type EmulatorExecResponse,
  type EmulatorGestureRequest,
  type EmulatorGestureResponse,
  type EmulatorHostPlatform,
  type EmulatorInstalledApp,
  type EmulatorLogEntry,
  type EmulatorLogLevel,
  type EmulatorLogsRequest,
  type EmulatorLogsResponse,
  type EmulatorLongPressRequest,
  type EmulatorLongPressResponse,
  type EmulatorOpenUrlRequest,
  type EmulatorOpenUrlResponse,
  type EmulatorOrientation,
  type EmulatorPermissionsRequest,
  type EmulatorPermissionsResponse,
  type EmulatorPlatform,
  type EmulatorProjectScope,
  type EmulatorQualityPreset,
  type EmulatorRotateRequest,
  type EmulatorRotateResponse,
  type EmulatorRotationAngle,
  type EmulatorScreenshotFormat,
  type EmulatorScreenshotMimeType,
  type EmulatorScreenshotRequest,
  type EmulatorScreenshotResponse,
  type EmulatorSessionStatus,
  type EmulatorSessionSummary,
  type EmulatorSetQualityRequest,
  type EmulatorSetQualityResponse,
  type EmulatorShutdownRequest,
  type EmulatorShutdownResponse,
  type EmulatorStatusRequest,
  type EmulatorStatusResponse,
  type EmulatorStreamCodec,
  type EmulatorStreamInputEvent,
  type EmulatorSwipeRequest,
  type EmulatorSwipeResponse,
  type EmulatorTapRequest,
  type EmulatorTapResponse,
  type EmulatorTarget,
  type EmulatorTypeRequest,
  type EmulatorTypeResponse,
} from 'happy-wire';
import {
  AndroidEmulatorBackend,
  AndroidEmulatorError,
  quotePosixShell,
  type AndroidAxNode,
  type AndroidDevice,
  type AndroidOrientation,
  type AndroidSessionInfo,
} from './android';
import {
  IosEmulatorBackend,
  IosEmulatorError,
  IosPhysicalBackend,
  type IosEmulatorSessionInfo,
  type IosLogOptions,
  type IosOrientation,
  type IosPhysicalDevice,
  type IosPhysicalSessionInfo,
  type IosSimulatorDevice,
  type NormalizedAxNode,
} from './ios';

export class EmulatorManagerError extends Error {
  readonly code: EmulatorErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: EmulatorErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'EmulatorManagerError';
    this.code = code;
    this.details = options?.details;
  }
}

export interface EmulatorManagerOptions {
  machineId?: string;
  hostPlatform?: NodeJS.Platform;
  androidBackend?: AndroidEmulatorBackend;
  iosBackend?: IosEmulatorBackend;
  iosPhysicalBackend?: IosPhysicalBackend;
  defaultQuality?: EmulatorQualityPreset;
  now?: () => number;
  getDirectStreamEndpoint?: () => EmulatorDirectStreamEndpoint | undefined;
}

export interface EmulatorActiveStreamSession {
  projectKey: string;
  deviceId: string;
  platform: EmulatorPlatform;
  codec: EmulatorStreamCodec;
  quality: EmulatorQualityPreset;
  orientation: EmulatorOrientation;
  status: EmulatorSessionStatus;
  screenWidth?: number;
  screenHeight?: number;
  iosSession?: IosEmulatorSessionInfo;
  iosPhysicalSession?: IosPhysicalSessionInfo;
  androidSession?: AndroidSessionInfo;
}

export type EmulatorManagerSessionEvent =
  | {
      type: 'attached';
      deviceId: string;
      session: EmulatorActiveStreamSession;
    }
  | {
      type: 'detached';
      deviceId: string;
      platform: EmulatorPlatform;
      codec: EmulatorStreamCodec;
      quality: EmulatorQualityPreset;
    }
  | {
      type: 'quality-changing';
      deviceId: string;
      platform: EmulatorPlatform;
      codec: EmulatorStreamCodec;
      quality: EmulatorQualityPreset;
    }
  | {
      type: 'quality-changed';
      deviceId: string;
      session: EmulatorActiveStreamSession;
    }
  | {
      type: 'rotated';
      deviceId: string;
      session: EmulatorActiveStreamSession;
    }
  | {
      type: 'error';
      deviceId: string;
      platform: EmulatorPlatform;
      codec: EmulatorStreamCodec;
      quality: EmulatorQualityPreset;
      error: string;
    };

export type EmulatorDeviceVideoEvent =
  | {
      type: 'meta';
      codec: EmulatorStreamCodec;
      width: number;
      height: number;
      orientation: EmulatorOrientation;
    }
  | {
      type: 'frame';
      codec: 'h264';
      data: Buffer;
      config: boolean;
      keyFrame: boolean;
      pts?: bigint;
      width?: number;
      height?: number;
      orientation?: EmulatorOrientation;
      timestampMs: number;
    }
  | {
      type: 'frame';
      codec: 'mjpeg';
      data: Buffer;
      width?: number;
      height?: number;
      orientation?: EmulatorOrientation;
      timestampMs: number;
    }
  | {
      type: 'error';
      codec: EmulatorStreamCodec;
      error: string;
    }
  | {
      type: 'end';
      codec: EmulatorStreamCodec;
    };

export type EmulatorDeviceVideoSubscriber = (event: EmulatorDeviceVideoEvent) => void;

type ManagedEmulatorSession = {
  projectKey: string;
  machineId: string;
  projectPath: string;
  deviceId: string;
  requestedDeviceId?: string;
  deviceName?: string;
  platform: EmulatorPlatform;
  kind: EmulatorDevice['kind'];
  quality: EmulatorQualityPreset;
  orientation: EmulatorOrientation;
  status: EmulatorSessionStatus;
  /** Physical device screen dimensions aligned with the current orientation. */
  screenWidth?: number;
  screenHeight?: number;
  /** Encoded video stream dimensions (may be downscaled by quality preset). */
  streamWidth?: number;
  streamHeight?: number;
  streamId?: string;
  attachedAt: number;
  updatedAt: number;
  lastError?: string;
  avdName?: string;
  runtime?: string;
  osVersion?: string;
  apiLevel?: number;
  coreDeviceId?: string;
  iosCodec?: EmulatorStreamCodec;
  androidSession?: AndroidSessionInfo;
  iosSession?: IosEmulatorSessionInfo;
  iosPhysicalSession?: IosPhysicalSessionInfo;
};

function alignDimensionsToOrientation(
  width: number | undefined,
  height: number | undefined,
  orientation: EmulatorOrientation,
): { width?: number; height?: number } {
  if (!width || !height) {
    return { width, height };
  }
  const shouldBeLandscape = orientation === 'landscape';
  const isLandscape = width > height;
  if (shouldBeLandscape !== isLandscape) {
    return { width: height, height: width };
  }
  return { width, height };
}

type ResolvedTarget = {
  platform: EmulatorPlatform;
  deviceId: string;
  kind?: EmulatorDevice['kind'];
  session?: ManagedEmulatorSession;
};

type AttachInput = Omit<EmulatorAttachRequest, 'quality' | 'bootIfNeeded' | 'rebind'> & {
  quality?: EmulatorQualityPreset;
  bootIfNeeded?: boolean;
  rebind?: boolean;
};

const LOG_LEVEL_SEVERITY: Readonly<Record<EmulatorLogLevel, number>> = {
  verbose: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

function toHostPlatform(platform: NodeJS.Platform): EmulatorHostPlatform {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') {
    return platform;
  }
  return 'unknown';
}

function parsePositiveInt(value?: string): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function mapAndroidErrorCode(error: AndroidEmulatorError): EmulatorErrorCode {
  switch (error.code) {
    case 'emulator_sdk_missing':
      return 'unavailable';
    case 'emulator_device_not_found':
      return 'device_not_found';
    case 'emulator_unsupported':
      return 'unsupported_action';
    case 'emulator_timeout':
      return 'timeout';
    case 'emulator_helper_failed':
    case 'emulator_error':
    default:
      return 'command_failed';
  }
}

function mapIosErrorCode(error: IosEmulatorError): EmulatorErrorCode {
  switch (error.code) {
    case 'emulator_not_macos':
      return 'unsupported_platform';
    case 'emulator_simctl_unavailable':
    case 'emulator_serve_sim_unavailable':
      return 'unavailable';
    case 'emulator_device_not_found':
      return 'device_not_found';
    case 'emulator_no_active':
      return 'not_attached';
    case 'emulator_invalid_argument':
      return 'invalid_request';
    case 'emulator_input_blocked':
    case 'emulator_helper_failed':
    case 'emulator_error':
    default:
      return 'command_failed';
  }
}

export function toEmulatorControlError(error: unknown): EmulatorControlError {
  if (error instanceof EmulatorManagerError) {
    return {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }
  if (error instanceof AndroidEmulatorError) {
    return {
      ok: false,
      code: mapAndroidErrorCode(error),
      error: error.message,
      details: { backend: 'android', backendCode: error.code },
    };
  }
  if (error instanceof IosEmulatorError) {
    const isUnsupportedButton =
      error.code === 'emulator_invalid_argument' &&
      /Unsupported iOS hardware button/i.test(error.message);
    return {
      ok: false,
      code: isUnsupportedButton ? 'unsupported_action' : mapIosErrorCode(error),
      error: error.message,
      details: { backend: 'ios', backendCode: error.code },
    };
  }
  return {
    ok: false,
    code: 'internal_error',
    error: error instanceof Error ? error.message : String(error),
  };
}

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) {
    return null;
  }
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width > 0 && height > 0) {
    return { width, height };
  }
  return null;
}

export function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) {
      break;
    }
    const marker = buf[offset];
    offset += 1;
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buf.length) {
      break;
    }
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) {
      break;
    }
    // SOF markers containing image dimensions
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      break;
    }
    offset += segmentLength;
  }
  return null;
}

function detectImageDimensions(
  buf: Buffer,
  format: EmulatorScreenshotFormat,
): { width: number; height: number } | null {
  if (format === 'png') {
    return parsePngDimensions(buf);
  }
  if (format === 'jpeg') {
    return parseJpegDimensions(buf);
  }
  return parsePngDimensions(buf) ?? parseJpegDimensions(buf);
}

function resolveRotationBackendTarget(
  orientation: EmulatorOrientation,
  angle?: EmulatorRotationAngle,
): AndroidOrientation & IosOrientation extends never
  ? AndroidOrientation | IosOrientation
  : AndroidOrientation {
  if (angle === 0) {
    return 'portrait';
  }
  if (angle === 90) {
    return 'landscape_left';
  }
  if (angle === 180) {
    return 'portrait_upside_down';
  }
  if (angle === 270) {
    return 'landscape_right';
  }
  return orientation === 'landscape' ? 'landscape_left' : 'portrait';
}

function findAndroidTreeMaxDimensions(node: AndroidAxNode): { width: number; height: number } {
  let maxWidth = 0;
  let maxHeight = 0;
  const visit = (current: AndroidAxNode): void => {
    if (current.bounds) {
      if (current.bounds.right > maxWidth) {
        maxWidth = current.bounds.right;
      }
      if (current.bounds.bottom > maxHeight) {
        maxHeight = current.bounds.bottom;
      }
    }
    for (const child of current.children) {
      visit(child);
    }
  };
  visit(node);
  return { width: maxWidth, height: maxHeight };
}

function convertAndroidAxNode(
  node: AndroidAxNode,
  screenWidth: number,
  screenHeight: number,
  depth: number,
  maxDepth?: number,
): EmulatorAxNode {
  let bounds: EmulatorAxBounds | undefined;
  if (node.bounds && screenWidth > 0 && screenHeight > 0) {
    const width = Math.max(0, node.bounds.right - node.bounds.left);
    const height = Math.max(0, node.bounds.bottom - node.bounds.top);
    bounds = {
      x: node.bounds.left / screenWidth,
      y: node.bounds.top / screenHeight,
      width: width / screenWidth,
      height: height / screenHeight,
    };
  }
  const canDescend = maxDepth === undefined || depth < maxDepth;
  const children =
    canDescend && node.children.length > 0
      ? node.children.map((child) =>
          convertAndroidAxNode(child, screenWidth, screenHeight, depth + 1, maxDepth),
        )
      : undefined;

  return {
    ...(node.resourceId ? { id: node.resourceId } : {}),
    ...(node.className ? { role: node.className } : {}),
    ...(node.contentDesc ? { label: node.contentDesc } : {}),
    ...(node.text ? { text: node.text } : {}),
    ...(node.enabled !== undefined ? { enabled: node.enabled } : {}),
    ...(node.focused !== undefined ? { focused: node.focused } : {}),
    ...(node.clickable !== undefined ? { clickable: node.clickable } : {}),
    ...(bounds ? { bounds } : {}),
    ...(children && children.length > 0 ? { children } : {}),
  };
}

function convertIosAxNode(
  node: NormalizedAxNode,
  depth: number,
  maxDepth?: number,
): EmulatorAxNode {
  const canDescend = maxDepth === undefined || depth < maxDepth;
  const children =
    canDescend && node.children.length > 0
      ? node.children.map((child) => convertIosAxNode(child, depth + 1, maxDepth))
      : undefined;
  const role = node.role || node.type || undefined;
  const isInteractiveRole =
    role !== undefined &&
    /button|textfield|securetextfield|searchfield|switch|slider|link|tab|cell|menuitem/i.test(role);

  return {
    ...(node.id ? { id: node.id } : {}),
    ...(role ? { role } : {}),
    ...(node.label ? { label: node.label } : {}),
    ...(node.value ? { text: node.value } : {}),
    enabled: node.enabled,
    ...(isInteractiveRole ? { clickable: true } : {}),
    bounds: {
      x: node.frame.x,
      y: node.frame.y,
      width: Math.max(0, node.frame.width),
      height: Math.max(0, node.frame.height),
    },
    ...(children && children.length > 0 ? { children } : {}),
  };
}

function isInteractiveAxNode(node: EmulatorAxNode): boolean {
  if (node.clickable || node.scrollable || node.focused) {
    return true;
  }
  if (node.role && /button|edittext|textfield|switch|checkbox|radiobutton|slider|link|tab/i.test(node.role)) {
    return true;
  }
  return Boolean(node.text || node.label || node.id);
}

function filterAxNodes(nodes: EmulatorAxNode[], includeNonInteractive: boolean): EmulatorAxNode[] {
  if (includeNonInteractive) {
    return nodes;
  }
  const result: EmulatorAxNode[] = [];
  for (const node of nodes) {
    const filteredChildren = node.children
      ? filterAxNodes(node.children, includeNonInteractive)
      : undefined;
    if (isInteractiveAxNode(node)) {
      result.push({
        ...node,
        ...(filteredChildren && filteredChildren.length > 0 ? { children: filteredChildren } : { children: undefined }),
      });
    } else if (filteredChildren && filteredChildren.length > 0) {
      result.push(...filteredChildren);
    }
  }
  return result;
}

function flattenAxNodes(nodes: EmulatorAxNode[]): EmulatorAxNode[] {
  const flat: EmulatorAxNode[] = [];
  const visit = (items: EmulatorAxNode[]): void => {
    for (const item of items) {
      const { children, ...rest } = item;
      flat.push(rest);
      if (children && children.length > 0) {
        visit(children);
      }
    }
  };
  visit(nodes);
  return flat;
}

function mapAndroidLogLevel(raw?: string): EmulatorLogLevel | undefined {
  switch (raw?.trim().toUpperCase()) {
    case 'V':
      return 'verbose';
    case 'D':
      return 'debug';
    case 'I':
      return 'info';
    case 'W':
      return 'warn';
    case 'E':
      return 'error';
    case 'F':
    case 'A':
      return 'fatal';
    default:
      return undefined;
  }
}

function buildExecCommandString(command: string, args?: string[]): string {
  if (!args || args.length === 0) {
    return command;
  }
  return [command, ...args.map((arg) => quotePosixShell(arg))].join(' ');
}

function buildIosExecCommandString(command: string, args?: string[]): string {
  if (!args || args.length === 0) {
    return command;
  }
  const escaped = args.map((arg) =>
    /[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg,
  );
  return [command, ...escaped].join(' ');
}

const ANDROID_KEY_TO_BUTTON: Readonly<Record<string, string>> = {
  enter: 'enter',
  return: 'enter',
  backspace: 'backspace',
  delete: 'forward_delete',
  forwarddelete: 'forward_delete',
  tab: 'tab',
  escape: 'escape',
  esc: 'escape',
  arrowup: 'dpad_up',
  arrowdown: 'dpad_down',
  arrowleft: 'dpad_left',
  arrowright: 'dpad_right',
  home: 'move_home',
  end: 'move_end',
  pageup: 'page_up',
  pagedown: 'page_down',
  goback: 'back',
  browserback: 'back',
};

function clampUnitCoord(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function normalizeScrollDelta(delta: number): number {
  if (!Number.isFinite(delta) || delta === 0) {
    return 0;
  }
  const scaled = Math.abs(delta) > 1 ? delta / 1000 : delta;
  return Math.max(-0.35, Math.min(0.35, scaled));
}

/**
 * Unified, machine-scoped mobile emulator coordinator combining Android and iOS backends.
 *
 * Active sessions are indexed by canonical `deviceId` at the machine level so any project
 * or session on the same machine can share attached emulators without `already_attached`
 * lock conflicts.
 */
export class EmulatorManager {
  private readonly machineId: string;
  private readonly hostPlatform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly getDirectStreamEndpoint?: () => EmulatorDirectStreamEndpoint | undefined;
  private androidBackendInstance?: AndroidEmulatorBackend;
  private iosBackendInstance?: IosEmulatorBackend;
  private iosPhysicalBackendInstance?: IosPhysicalBackend;
  private iosFfmpegH264Available = false;
  private iosCmioCaptureAvailable = false;
  private machineQuality: EmulatorQualityPreset;
  private readonly sessionsByDevice = new Map<string, ManagedEmulatorSession>();
  private readonly directOnlyByDevice = new Map<string, boolean>();
  private readonly activeIosVideoStreams = new Map<
    string,
    Set<{ setPreferMjpegPassthrough?: (enabled: boolean) => void }>
  >();
  private lastActiveDeviceId: string | null = null;
  private readonly sessionEventListeners = new Set<(event: EmulatorManagerSessionEvent) => void>();

  constructor(options: EmulatorManagerOptions = {}) {
    this.machineId = options.machineId?.trim() || 'local';
    this.hostPlatform = options.hostPlatform ?? osPlatform();
    this.now = options.now ?? (() => Date.now());
    this.getDirectStreamEndpoint = options.getDirectStreamEndpoint;
    this.machineQuality =
      options.defaultQuality && isEmulatorQualityPreset(options.defaultQuality)
        ? options.defaultQuality
        : DEFAULT_EMULATOR_QUALITY;
    this.androidBackendInstance = options.androidBackend;
    this.iosBackendInstance = options.iosBackend;
    this.iosPhysicalBackendInstance = options.iosPhysicalBackend;
  }

  get android(): AndroidEmulatorBackend {
    this.androidBackendInstance ??= new AndroidEmulatorBackend({
      defaultQuality: this.machineQuality,
    });
    return this.androidBackendInstance;
  }

  get ios(): IosEmulatorBackend {
    this.iosBackendInstance ??= new IosEmulatorBackend({
      platform: this.hostPlatform,
      defaultQuality: this.machineQuality,
    });
    return this.iosBackendInstance;
  }

  get iosPhysical(): IosPhysicalBackend {
    this.iosPhysicalBackendInstance ??= new IosPhysicalBackend({
      platform: this.hostPlatform,
      defaultQuality: this.machineQuality,
    });
    return this.iosPhysicalBackendInstance;
  }

  private isIosPhysicalTarget(target: ResolvedTarget): boolean {
    return (
      target.platform === 'ios' &&
      (target.session?.kind === 'physical' || target.kind === 'physical')
    );
  }

  getQualityPreset(): EmulatorQualityPreset {
    return this.machineQuality;
  }

  // ─── Streaming State, Subscription & Fast Input APIs ─────────

  onSessionEvent(listener: (event: EmulatorManagerSessionEvent) => void): () => void {
    this.sessionEventListeners.add(listener);
    return () => {
      this.sessionEventListeners.delete(listener);
    };
  }

  getStreamSession(deviceId: string): EmulatorActiveStreamSession | null {
    const session = this.findSessionByDevice(deviceId);
    return session ? this.toActiveStreamSession(session) : null;
  }

  private isDeviceDirectOnly(...deviceIds: Array<string | undefined>): boolean {
    for (const rawId of deviceIds) {
      const id = rawId?.trim();
      if (!id) {
        continue;
      }
      if (this.directOnlyByDevice.has(id)) {
        return this.directOnlyByDevice.get(id) === true;
      }
    }
    return false;
  }

  /**
   * Computes whether an iOS video stream should skip `ffmpeg` and pass raw MJPEG directly.
   *
   * - Physical iOS (Wi-Fi WDA fallback): WDA scales resolution & JPEG quality per preset on-device,
   *   so skipping `ffmpeg` when direct-only preserves all 5 quality tiers while saving 300–500ms.
   *   (USB CoreMediaIO ignores this flag and remains native 60fps H.264.)
   * - iOS Simulator (`serve-sim`): `serve-sim` ignores URL resolution/quality params and always
   *   outputs native full-resolution MJPEG. Skip `ffmpeg` on direct-only connections ONLY when the
   *   selected preset is `'native'`; tiers `smooth` / `standard` / `hd` / `hd60` stay on `ffmpeg`
   *   H.264 so every preset genuinely scales resolution, FPS, and bitrate.
   */
  private shouldPreferIosMjpegPassthrough(
    session: Pick<
      ManagedEmulatorSession,
      'kind' | 'quality' | 'deviceId' | 'requestedDeviceId' | 'coreDeviceId'
    >,
    extraDeviceId?: string,
  ): boolean {
    const directOnly = this.isDeviceDirectOnly(
      session.deviceId,
      extraDeviceId,
      session.requestedDeviceId,
      session.coreDeviceId,
    );
    if (!directOnly) {
      return false;
    }
    return session.kind === 'physical' || session.quality === 'native';
  }

  private applyIosStreamPassthroughMode(deviceId: string, preferPassthrough: boolean): void {
    const streams = this.activeIosVideoStreams.get(deviceId);
    if (!streams) {
      return;
    }
    for (const stream of streams) {
      stream.setPreferMjpegPassthrough?.(preferPassthrough);
    }
  }

  setDeviceDirectOnly(deviceId: string, directOnly: boolean): void {
    const trimmed = deviceId.trim();
    if (!trimmed) {
      return;
    }
    this.directOnlyByDevice.set(trimmed, directOnly);
    const session = this.findSessionByDevice(trimmed);
    const keys = new Set<string>([trimmed]);
    if (session) {
      this.directOnlyByDevice.set(session.deviceId, directOnly);
      keys.add(session.deviceId);
      if (session.requestedDeviceId) {
        this.directOnlyByDevice.set(session.requestedDeviceId, directOnly);
      }
      if (session.coreDeviceId) {
        this.directOnlyByDevice.set(session.coreDeviceId, directOnly);
      }
    }
    const effectivePassthrough = session
      ? this.shouldPreferIosMjpegPassthrough(session, trimmed)
      : directOnly;
    for (const key of keys) {
      this.applyIosStreamPassthroughMode(key, effectivePassthrough);
    }
  }

  setSessionStreamActive(deviceId: string, streaming: boolean): void {
    const session = this.findSessionByDevice(deviceId);
    if (!session) {
      return;
    }
    const nextStatus: EmulatorSessionStatus = streaming ? 'streaming' : 'attached';
    if (session.status !== nextStatus) {
      session.status = nextStatus;
      session.updatedAt = this.now();
    }
  }

  subscribeDeviceVideo(
    deviceId: string,
    subscriber: EmulatorDeviceVideoSubscriber,
  ): () => void {
    const session = this.findSessionByDevice(deviceId);
    if (!session) {
      throw new EmulatorManagerError(
        'not_attached',
        `No attached emulator session found for device "${deviceId}".`,
      );
    }

    if (session.platform === 'android') {
      return this.android.subscribeVideo(session.deviceId, (event) => {
        if (event.type === 'meta') {
          const width = event.meta.width;
          const height = event.meta.height;
          if (width > 0 && height > 0) {
            const nextOrientation: EmulatorOrientation = width > height ? 'landscape' : 'portrait';
            session.streamWidth = width;
            session.streamHeight = height;
            if (!session.screenWidth || !session.screenHeight) {
              session.screenWidth = width;
              session.screenHeight = height;
            } else {
              const aligned = alignDimensionsToOrientation(
                session.screenWidth,
                session.screenHeight,
                nextOrientation,
              );
              session.screenWidth = aligned.width;
              session.screenHeight = aligned.height;
            }
            session.orientation = nextOrientation;
            session.updatedAt = this.now();
            subscriber({
              type: 'meta',
              codec: 'h264',
              width,
              height,
              orientation: session.orientation,
            });
          }
          return;
        }
        if (event.type === 'frame') {
          subscriber({
            type: 'frame',
            codec: 'h264',
            data: event.frame.data,
            config: event.frame.config,
            keyFrame: event.frame.keyFrame,
            pts: event.frame.pts,
            width: session.streamWidth ?? session.screenWidth,
            height: session.streamHeight ?? session.screenHeight,
            orientation: session.orientation,
            timestampMs: this.now(),
          });
          return;
        }
        subscriber({ type: 'end', codec: 'h264' });
      });
    }

    const emitIosMjpegFrame = (frame: Buffer): void => {
      const detected = parseJpegDimensions(frame);
      if (detected) {
        const nextOrientation: EmulatorOrientation =
          detected.width > detected.height ? 'landscape' : 'portrait';
        session.streamWidth = detected.width;
        session.streamHeight = detected.height;
        if (!session.screenWidth || !session.screenHeight) {
          session.screenWidth = detected.width;
          session.screenHeight = detected.height;
        } else {
          const aligned = alignDimensionsToOrientation(
            session.screenWidth,
            session.screenHeight,
            nextOrientation,
          );
          session.screenWidth = aligned.width;
          session.screenHeight = aligned.height;
        }
        session.orientation = nextOrientation;
        session.updatedAt = this.now();
      }
      subscriber({
        type: 'frame',
        codec: 'mjpeg',
        data: frame,
        width: detected?.width ?? session.streamWidth ?? session.screenWidth,
        height: detected?.height ?? session.streamHeight ?? session.screenHeight,
        orientation: session.orientation,
        timestampMs: this.now(),
      });
    };

    const isPhysicalIos = session.kind === 'physical';
    const iosStreamBackend = isPhysicalIos ? this.iosPhysical : this.ios;
    const iosStreamTarget = isPhysicalIos
      ? (session.iosPhysicalSession ?? session.deviceId)
      : (session.iosSession ?? session.deviceId);

    const iosCanUseVideoStream =
      this.resolveIosStreamCodec({ kind: session.kind }) === 'h264' ||
      this.resolveIosStreamCodec(session) === 'h264';
    const useH264VideoStream = isPhysicalIos
      ? typeof this.iosPhysical.createVideoStream === 'function' &&
        (iosCanUseVideoStream || this.iosCmioCaptureAvailable)
      : iosCanUseVideoStream &&
        typeof this.ios.createVideoStream === 'function';

    if (useH264VideoStream) {
      const stream = iosStreamBackend.createVideoStream(
        iosStreamTarget as never,
        {
          onMeta: ({ width, height }) => {
            session.iosCodec = 'h264';
            if (width > 0 && height > 0) {
              const nextOrientation: EmulatorOrientation =
                width > height ? 'landscape' : 'portrait';
              session.streamWidth = width;
              session.streamHeight = height;
              if (!session.screenWidth || !session.screenHeight) {
                session.screenWidth = width;
                session.screenHeight = height;
              } else {
                const aligned = alignDimensionsToOrientation(
                  session.screenWidth,
                  session.screenHeight,
                  nextOrientation,
                );
                session.screenWidth = aligned.width;
                session.screenHeight = aligned.height;
              }
              session.orientation = nextOrientation;
              session.updatedAt = this.now();
              subscriber({
                type: 'meta',
                codec: 'h264',
                width,
                height,
                orientation: session.orientation,
              });
            }
          },
          onFrame: (frame) => {
            session.iosCodec = 'h264';
            subscriber({
              type: 'frame',
              codec: 'h264',
              data: frame.data,
              config: frame.config,
              keyFrame: frame.keyFrame,
              width: session.streamWidth ?? session.screenWidth,
              height: session.streamHeight ?? session.screenHeight,
              orientation: session.orientation,
              timestampMs: this.now(),
            });
          },
          onFallbackToMjpeg: (frame) => {
            session.iosCodec = 'mjpeg';
            emitIosMjpegFrame(frame);
          },
          onError: (message) => {
            subscriber({
              type: 'error',
              codec: this.resolveIosStreamCodec(session),
              error: message,
            });
          },
        },
        {
          quality: session.quality,
          preferMjpegPassthrough: this.shouldPreferIosMjpegPassthrough(session, deviceId),
        },
      );
      const activeStreamKey = session.deviceId;
      let activeStreams = this.activeIosVideoStreams.get(activeStreamKey);
      if (!activeStreams) {
        activeStreams = new Set();
        this.activeIosVideoStreams.set(activeStreamKey, activeStreams);
      }
      activeStreams.add(stream);
      stream.start();
      return () => {
        stream.stop();
        const streams = this.activeIosVideoStreams.get(activeStreamKey);
        if (streams) {
          streams.delete(stream);
          if (streams.size === 0) {
            this.activeIosVideoStreams.delete(activeStreamKey);
          }
        }
      };
    }

    const stream = iosStreamBackend.createFrameStream(
      iosStreamTarget as never,
      {
        onFrame: (frame) => {
          emitIosMjpegFrame(frame);
        },
        onError: (message) => {
          subscriber({
            type: 'error',
            codec: 'mjpeg',
            error: message,
          });
        },
      },
      { quality: session.quality },
    );
    stream.start();
    return () => {
      stream.stop();
    };
  }

  async injectStreamInput(deviceId: string, event: EmulatorStreamInputEvent): Promise<void> {
    const existing = this.findSessionByDevice(deviceId);
    const target: ResolvedTarget = existing
      ? {
          platform: existing.platform,
          deviceId: existing.deviceId,
          kind: existing.kind,
          session: existing,
        }
      : await this.resolveControlTarget({ deviceId });
    const isPhysicalIos = this.isIosPhysicalTarget(target);

    switch (event.kind) {
      case 'touch': {
        if (target.platform === 'android') {
          const phase = event.phase === 'cancel' ? 'up' : event.phase;
          await this.android.touch(target.deviceId, phase, event.x, event.y);
          return;
        }
        const iosType =
          event.phase === 'down' ? 'begin' : event.phase === 'move' ? 'move' : 'end';
        const point = {
          type: iosType as 'begin' | 'move' | 'end',
          x: event.x,
          y: event.y,
          ...(event.edge !== undefined ? { edge: event.edge } : {}),
        };
        if (isPhysicalIos) {
          await this.iosPhysical.touch(target.deviceId, point);
          return;
        }
        const wsUrl = target.session?.iosSession?.wsUrl;
        if (typeof this.ios.touch === 'function') {
          await this.ios.touch(target.deviceId, point, { wsUrl });
        } else {
          await this.ios.gesture(target.deviceId, [{ ...point, delayMs: 0 }], wsUrl);
        }
        return;
      }

      case 'scroll': {
        const dx = normalizeScrollDelta(event.deltaX);
        const dy = normalizeScrollDelta(event.deltaY);
        const toX = clampUnitCoord(event.x - dx);
        const toY = clampUnitCoord(event.y - dy);
        if (toX === event.x && toY === event.y) {
          return;
        }
        if (target.platform === 'android') {
          await this.android.swipe(target.deviceId, event.x, event.y, toX, toY, 120);
        } else if (isPhysicalIos) {
          await this.iosPhysical.swipe(target.deviceId, {
            fromX: event.x,
            fromY: event.y,
            toX,
            toY,
            durationMs: 120,
          });
        } else {
          await this.ios.swipe(target.deviceId, {
            fromX: event.x,
            fromY: event.y,
            toX,
            toY,
            durationMs: 120,
            wsUrl: target.session?.iosSession?.wsUrl,
          });
        }
        return;
      }

      case 'key': {
        if (event.action === 'up') {
          return;
        }
        if (target.platform === 'android') {
          const mappedButton =
            ANDROID_KEY_TO_BUTTON[event.key.toLowerCase()] ??
            (event.code ? ANDROID_KEY_TO_BUTTON[event.code.toLowerCase()] : undefined);
          if (mappedButton) {
            await this.android.button(target.deviceId, mappedButton, {
              shift: event.shiftKey,
            });
            return;
          }
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            await this.android.type(target.deviceId, event.key);
          }
          return;
        }

        const modifiers = {
          ...(event.shiftKey ? { shift: true } : {}),
          ...(event.altKey ? { alt: true } : {}),
          ...(event.metaKey ? { meta: true } : {}),
        };
        const primaryKey = (event.metaKey || event.altKey) && event.code ? event.code : event.key;
        if (isPhysicalIos) {
          try {
            await this.iosPhysical.pressKey(target.deviceId, primaryKey, { modifiers });
          } catch (error) {
            if (
              error instanceof IosEmulatorError &&
              error.code === 'emulator_invalid_argument' &&
              event.code &&
              event.code !== primaryKey
            ) {
              await this.iosPhysical.pressKey(target.deviceId, event.code, { modifiers });
              return;
            }
            if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
              await this.iosPhysical.typeText(target.deviceId, event.key);
              return;
            }
            throw error;
          }
          return;
        }

        const wsUrl = target.session?.iosSession?.wsUrl;
        try {
          await this.ios.pressKey(target.deviceId, primaryKey, { modifiers, wsUrl });
        } catch (error) {
          if (
            error instanceof IosEmulatorError &&
            error.code === 'emulator_invalid_argument' &&
            event.code &&
            event.code !== primaryKey
          ) {
            await this.ios.pressKey(target.deviceId, event.code, { modifiers, wsUrl });
            return;
          }
          if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
            await this.ios.typeText(target.deviceId, event.key, { wsUrl });
            return;
          }
          throw error;
        }
        return;
      }

      case 'text': {
        if (target.platform === 'android') {
          await this.android.type(target.deviceId, event.text, { paste: event.paste });
        } else if (isPhysicalIos) {
          await this.iosPhysical.typeText(target.deviceId, event.text, {
            paste: event.paste,
          });
        } else {
          await this.ios.typeText(target.deviceId, event.text, {
            paste: event.paste,
            wsUrl: target.session?.iosSession?.wsUrl,
          });
        }
        return;
      }

      case 'button': {
        if (target.platform === 'android') {
          await this.android.button(target.deviceId, event.button);
        } else if (isPhysicalIos) {
          await this.iosPhysical.button(target.deviceId, event.button);
        } else {
          await this.ios.button(target.deviceId, event.button);
        }
        return;
      }
    }
  }

  private resolveIosStreamCodec(
    session?: Pick<ManagedEmulatorSession, 'iosCodec' | 'kind'>,
  ): EmulatorStreamCodec {
    if (session?.iosCodec) {
      return session.iosCodec;
    }
    const isPhysical = session?.kind === 'physical';
    const primaryBackend = isPhysical
      ? this.iosPhysicalBackendInstance
      : this.iosBackendInstance;
    const secondaryBackend = isPhysical
      ? this.iosBackendInstance
      : this.iosPhysicalBackendInstance;
    if (primaryBackend && typeof primaryBackend.createVideoStream !== 'function') {
      return 'mjpeg';
    }
    if (isPhysical) {
      if (this.iosCmioCaptureAvailable) {
        return 'h264';
      }
      if (typeof this.iosPhysicalBackendInstance?.getCachedCmioCaptureAvailability === 'function') {
        const cachedCmio = this.iosPhysicalBackendInstance.getCachedCmioCaptureAvailability();
        if (cachedCmio?.available) {
          return 'h264';
        }
      }
    }
    if (typeof primaryBackend?.getCachedFfmpegCapabilities === 'function') {
      const cached = primaryBackend.getCachedFfmpegCapabilities();
      if (cached) {
        return cached.preferredEncoder !== null ? 'h264' : 'mjpeg';
      }
    }
    if (typeof secondaryBackend?.getCachedFfmpegCapabilities === 'function') {
      const cached = secondaryBackend.getCachedFfmpegCapabilities();
      if (cached) {
        return cached.preferredEncoder !== null ? 'h264' : 'mjpeg';
      }
    }
    return this.iosFfmpegH264Available ? 'h264' : 'mjpeg';
  }

  private toActiveStreamSession(session: ManagedEmulatorSession): EmulatorActiveStreamSession {
    return {
      projectKey: session.projectKey,
      deviceId: session.deviceId,
      platform: session.platform,
      codec: session.platform === 'android' ? 'h264' : this.resolveIosStreamCodec(session),
      quality: session.quality,
      orientation: session.orientation,
      status: session.status,
      ...(session.screenWidth ? { screenWidth: session.screenWidth } : {}),
      ...(session.screenHeight ? { screenHeight: session.screenHeight } : {}),
      ...(session.iosSession ? { iosSession: session.iosSession } : {}),
      ...(session.iosPhysicalSession ? { iosPhysicalSession: session.iosPhysicalSession } : {}),
      ...(session.androidSession ? { androidSession: session.androidSession } : {}),
    };
  }

  private emitSessionEvent(event: EmulatorManagerSessionEvent): void {
    for (const listener of this.sessionEventListeners) {
      try {
        listener(event);
      } catch {
        // Never allow stream listeners to break control operations
      }
    }
  }

  // ─── Project Scope & Inventory Helpers ───────────────────────

  resolveProjectScope(target?: EmulatorTarget): EmulatorProjectScope | null {
    if (!target) {
      return null;
    }
    if (target.projectKey) {
      const parsed = parseEmulatorProjectKey(target.projectKey);
      if (!parsed) {
        throw new EmulatorManagerError(
          'invalid_request',
          `Invalid projectKey "${target.projectKey}". Expected "<machineId>:<projectPath>".`,
        );
      }
      const projectPath = normalizeEmulatorProjectPath(parsed.projectPath);
      const projectKey = buildEmulatorProjectKey(parsed.machineId, projectPath);
      return {
        projectKey,
        machineId: parsed.machineId,
        projectPath,
      };
    }
    if (target.projectPath) {
      const machineId = target.machineId?.trim() || this.machineId;
      const projectPath = normalizeEmulatorProjectPath(target.projectPath);
      const projectKey = buildEmulatorProjectKey(machineId, projectPath);
      return {
        projectKey,
        machineId,
        projectPath,
      };
    }
    return null;
  }

  private resolveSummaryScope(target?: EmulatorTarget): EmulatorProjectScope {
    const explicit = this.resolveProjectScope(target);
    if (explicit) {
      return explicit;
    }
    const machineId = target?.machineId?.trim() || this.machineId;
    const projectPath = '/';
    return {
      projectKey: buildEmulatorProjectKey(machineId, projectPath),
      machineId,
      projectPath,
    };
  }

  private findAttachedProjectKey(platform: EmulatorPlatform, ids: (string | undefined)[]): string | null {
    const candidates = new Set(ids.filter((id): id is string => Boolean(id)));
    for (const session of this.sessionsByDevice.values()) {
      if (session.platform !== platform) {
        continue;
      }
      if (
        candidates.has(session.deviceId) ||
        (session.avdName && candidates.has(session.avdName)) ||
        (session.coreDeviceId && candidates.has(session.coreDeviceId)) ||
        (session.requestedDeviceId && candidates.has(session.requestedDeviceId))
      ) {
        return session.projectKey;
      }
    }
    return null;
  }

  private mapAndroidDevice(device: AndroidDevice): EmulatorDevice {
    const attachedProjectKey = this.findAttachedProjectKey('android', [device.id, device.avdName]);
    const apiLevel = parsePositiveInt(device.apiLevel);
    return {
      id: device.id,
      name: device.name,
      platform: 'android',
      kind: device.kind,
      state: device.state,
      ...(device.osVersion ? { osVersion: device.osVersion } : {}),
      ...(apiLevel ? { apiLevel } : {}),
      ...(device.avdName ? { avdName: device.avdName } : {}),
      ...(device.resolution?.width ? { screenWidth: device.resolution.width } : {}),
      ...(device.resolution?.height ? { screenHeight: device.resolution.height } : {}),
      attachedProjectKey,
    };
  }

  private mapIosDevice(device: IosSimulatorDevice): EmulatorDevice {
    const id = device.udid || device.id;
    const attachedProjectKey = this.findAttachedProjectKey('ios', [id, device.id, device.name]);
    return {
      id,
      name: device.name,
      platform: 'ios',
      kind: 'simulator',
      state: device.state,
      ...(device.osVersion ? { osVersion: device.osVersion } : {}),
      ...(device.runtime ? { runtime: device.runtime } : {}),
      ...(device.resolution?.width ? { screenWidth: device.resolution.width } : {}),
      ...(device.resolution?.height ? { screenHeight: device.resolution.height } : {}),
      attachedProjectKey,
    };
  }

  private mapIosPhysicalDevice(device: IosPhysicalDevice): EmulatorDevice {
    const id = device.udid || device.id;
    const attachedProjectKey = this.findAttachedProjectKey('ios', [
      id,
      device.id,
      device.coreDeviceId,
      device.name,
    ]);
    const state: EmulatorDevice['state'] = device.state === 'booted' ? 'booted' : 'offline';
    return {
      id,
      name: device.name,
      platform: 'ios',
      kind: 'physical',
      state,
      ...(device.osVersion ? { osVersion: device.osVersion } : {}),
      ...(device.model ? { model: device.model } : {}),
      ...(device.scaleFactor !== undefined ? { scaleFactor: device.scaleFactor } : {}),
      ...(device.resolution?.width ? { screenWidth: device.resolution.width } : {}),
      ...(device.resolution?.height ? { screenHeight: device.resolution.height } : {}),
      attachedProjectKey,
    };
  }

  private toSessionSummary(session: ManagedEmulatorSession): EmulatorSessionSummary {
    return {
      projectKey: session.projectKey,
      machineId: session.machineId,
      projectPath: session.projectPath,
      deviceId: session.deviceId,
      ...(session.deviceName ? { deviceName: session.deviceName } : {}),
      platform: session.platform,
      kind: session.kind,
      quality: session.quality,
      orientation: session.orientation,
      status: session.status,
      ...(session.screenWidth ? { screenWidth: session.screenWidth } : {}),
      ...(session.screenHeight ? { screenHeight: session.screenHeight } : {}),
      ...(session.streamId ? { streamId: session.streamId } : {}),
      attachedAt: session.attachedAt,
      updatedAt: session.updatedAt,
      ...(session.lastError ? { lastError: session.lastError } : {}),
    };
  }

  private listSessionSummaries(filter?: { platform?: EmulatorPlatform }): EmulatorSessionSummary[] {
    const summaries: EmulatorSessionSummary[] = [];
    for (const session of this.sessionsByDevice.values()) {
      if (filter?.platform && session.platform !== filter.platform) {
        continue;
      }
      summaries.push(this.toSessionSummary(session));
    }
    return summaries;
  }

  private findSessionByDevice(
    deviceId: string,
    platform?: EmulatorPlatform,
  ): ManagedEmulatorSession | undefined {
    const direct = this.sessionsByDevice.get(deviceId);
    if (direct && (!platform || direct.platform === platform)) {
      return direct;
    }
    const lower = deviceId.toLowerCase();
    for (const session of this.sessionsByDevice.values()) {
      if (platform && session.platform !== platform) {
        continue;
      }
      if (
        session.deviceId === deviceId ||
        session.requestedDeviceId === deviceId ||
        session.coreDeviceId === deviceId ||
        session.avdName === deviceId ||
        session.deviceName?.toLowerCase() === lower
      ) {
        return session;
      }
    }
    return undefined;
  }

  private resolveDefaultActiveSession(platform?: EmulatorPlatform): ManagedEmulatorSession | undefined {
    if (this.lastActiveDeviceId) {
      const last = this.sessionsByDevice.get(this.lastActiveDeviceId);
      if (last && (!platform || last.platform === platform)) {
        return last;
      }
    }
    const matching = Array.from(this.sessionsByDevice.values()).filter(
      (session) => !platform || session.platform === platform,
    );
    if (matching.length === 1) {
      return matching[0];
    }
    return undefined;
  }

  private syncLastActiveDeviceAfterRemoval(removedDeviceId: string): void {
    if (this.lastActiveDeviceId !== removedDeviceId) {
      return;
    }
    let newest: ManagedEmulatorSession | undefined;
    for (const session of this.sessionsByDevice.values()) {
      if (!newest || session.updatedAt >= newest.updatedAt) {
        newest = session;
      }
    }
    this.lastActiveDeviceId = newest ? newest.deviceId : null;
  }

  private async collectAvailabilityAndDevices(platformFilter?: EmulatorPlatform): Promise<{
    devices: EmulatorDevice[];
    availability: EmulatorAvailability;
  }> {
    const [androidAvail, iosAvail, iosPhysicalAvail] = await Promise.all([
      this.android.checkAvailability().catch((error) => ({
        available: false,
        devices: [] as AndroidDevice[],
        message: error instanceof Error ? error.message : String(error),
      })),
      this.ios.checkAvailability().catch((error) => ({
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        devices: [] as IosSimulatorDevice[],
        simctlAvailable: false,
        serveSimAvailable: false,
        ffmpegAvailable: false,
        h264VideotoolboxAvailable: false,
        h264Encoder: null,
      })),
      this.iosPhysical.checkAvailability().catch((error) => ({
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        devices: [] as IosPhysicalDevice[],
        devicectlAvailable: false,
        iproxyAvailable: false,
        goIosAvailable: false,
        xcodebuildAvailable: false,
        wdaConfigured: false,
        ffmpegAvailable: false,
        h264VideotoolboxAvailable: false,
        h264Encoder: null,
        cmioCaptureAvailable: false,
      })),
    ]);

    const simH264Available =
      'h264Encoder' in iosAvail && iosAvail.h264Encoder !== undefined
        ? iosAvail.h264Encoder !== null
        : Boolean('ffmpegAvailable' in iosAvail && iosAvail.ffmpegAvailable);
    const physicalH264Available =
      'h264Encoder' in iosPhysicalAvail && iosPhysicalAvail.h264Encoder !== undefined
        ? iosPhysicalAvail.h264Encoder !== null
        : Boolean('ffmpegAvailable' in iosPhysicalAvail && iosPhysicalAvail.ffmpegAvailable);
    this.iosFfmpegH264Available = simH264Available || physicalH264Available;
    this.iosCmioCaptureAvailable = Boolean(
      'cmioCaptureAvailable' in iosPhysicalAvail && iosPhysicalAvail.cmioCaptureAvailable,
    );

    const androidToolPaths: Record<string, string> = {};
    if ('sdkPath' in androidAvail && androidAvail.sdkPath) {
      androidToolPaths.sdk = androidAvail.sdkPath;
    }
    if ('adbPath' in androidAvail && androidAvail.adbPath) {
      androidToolPaths.adb = androidAvail.adbPath;
    }
    if ('emulatorPath' in androidAvail && androidAvail.emulatorPath) {
      androidToolPaths.emulator = androidAvail.emulatorPath;
    }

    const iosToolPaths: Record<string, string> = {};
    const ffmpegPath =
      ('ffmpegPath' in iosAvail && iosAvail.ffmpegPath) ||
      ('ffmpegPath' in iosPhysicalAvail && iosPhysicalAvail.ffmpegPath);
    if (ffmpegPath) {
      iosToolPaths.ffmpeg = ffmpegPath;
    }
    if ('iproxyPath' in iosPhysicalAvail && iosPhysicalAvail.iproxyPath) {
      iosToolPaths.iproxy = iosPhysicalAvail.iproxyPath;
    }
    if ('goIosPath' in iosPhysicalAvail && iosPhysicalAvail.goIosPath) {
      iosToolPaths.goIos = iosPhysicalAvail.goIosPath;
    }
    if ('wdaPath' in iosPhysicalAvail && iosPhysicalAvail.wdaPath) {
      iosToolPaths.wda = iosPhysicalAvail.wdaPath;
    }

    const iosAvailable = iosAvail.available || iosPhysicalAvail.available;
    const iosReason = iosAvailable
      ? undefined
      : iosAvail.reason &&
          iosPhysicalAvail.reason &&
          iosAvail.reason !== iosPhysicalAvail.reason
        ? `${iosAvail.reason} Physical iOS: ${iosPhysicalAvail.reason}`
        : (iosAvail.reason ?? iosPhysicalAvail.reason);

    let directStream: EmulatorDirectStreamEndpoint | undefined;
    try {
      const endpoint = this.getDirectStreamEndpoint?.();
      if (endpoint && endpoint.token && endpoint.urls.length > 0) {
        directStream = endpoint;
      }
    } catch {
      // Non-fatal: omit direct stream metadata if unavailable.
    }

    const availability: EmulatorAvailability = {
      machineId: this.machineId,
      hostPlatform: toHostPlatform(this.hostPlatform),
      android: {
        available: androidAvail.available,
        ...(androidAvail.available ? {} : { reason: androidAvail.message }),
        tools: {
          adb: Boolean('adbPath' in androidAvail && androidAvail.adbPath),
          emulator: Boolean('emulatorPath' in androidAvail && androidAvail.emulatorPath),
        },
        ...(Object.keys(androidToolPaths).length > 0 ? { toolPaths: androidToolPaths } : {}),
        deviceCount: androidAvail.devices.length,
      },
      ios: {
        available: iosAvailable,
        ...(iosReason ? { reason: iosReason } : {}),
        tools: {
          simctl: iosAvail.simctlAvailable,
          serveSim: iosAvail.serveSimAvailable,
          ffmpeg: Boolean(
            ('ffmpegAvailable' in iosAvail && iosAvail.ffmpegAvailable) ||
              ('ffmpegAvailable' in iosPhysicalAvail && iosPhysicalAvail.ffmpegAvailable),
          ),
          h264Videotoolbox: Boolean(
            ('h264VideotoolboxAvailable' in iosAvail && iosAvail.h264VideotoolboxAvailable) ||
              ('h264VideotoolboxAvailable' in iosPhysicalAvail &&
                iosPhysicalAvail.h264VideotoolboxAvailable),
          ),
          devicectl: Boolean(iosPhysicalAvail.devicectlAvailable),
          iproxy: Boolean(iosPhysicalAvail.iproxyAvailable),
          goIos: Boolean(iosPhysicalAvail.goIosAvailable),
          wda: Boolean(iosPhysicalAvail.wdaConfigured),
          cmioCapture: Boolean(iosPhysicalAvail.cmioCaptureAvailable),
        },
        ...(Object.keys(iosToolPaths).length > 0 ? { toolPaths: iosToolPaths } : {}),
        deviceCount: iosAvail.devices.length + iosPhysicalAvail.devices.length,
      },
      checkedAt: this.now(),
      ...(directStream ? { directStream } : {}),
    };

    const devices: EmulatorDevice[] = [];
    if (!platformFilter || platformFilter === 'android') {
      devices.push(...androidAvail.devices.map((device) => this.mapAndroidDevice(device)));
    }
    if (!platformFilter || platformFilter === 'ios') {
      devices.push(...iosAvail.devices.map((device) => this.mapIosDevice(device)));
      devices.push(...iosPhysicalAvail.devices.map((device) => this.mapIosPhysicalDevice(device)));
    }

    return { devices, availability };
  }

  private async resolveControlTarget(target: EmulatorTarget): Promise<ResolvedTarget> {
    // Validate projectKey format if explicitly provided (backwards compatibility)
    this.resolveProjectScope(target);

    if (target.deviceId) {
      const existingSession = this.findSessionByDevice(target.deviceId, target.platform);
      if (existingSession) {
        this.lastActiveDeviceId = existingSession.deviceId;
        return {
          platform: existingSession.platform,
          deviceId: existingSession.deviceId,
          kind: existingSession.kind,
          session: existingSession,
        };
      }

      if (target.platform) {
        const wrongPlatformSession = this.findSessionByDevice(target.deviceId);
        if (wrongPlatformSession && wrongPlatformSession.platform !== target.platform) {
          throw new EmulatorManagerError(
            'device_not_found',
            `Device "${target.deviceId}" is on ${wrongPlatformSession.platform}, not ${target.platform}.`,
          );
        }
      }

      if (target.platform === 'android') {
        const serial = await this.android.resolveDeviceId(target.deviceId);
        return { platform: 'android', deviceId: serial };
      }
      if (target.platform === 'ios') {
        const [ownsIos, ownsIosPhysical] = await Promise.all([
          this.ios.ownsDevice(target.deviceId).catch(() => false),
          this.iosPhysical.ownsDevice(target.deviceId).catch(() => false),
        ]);
        if (ownsIosPhysical && !ownsIos) {
          const udid = await this.iosPhysical.resolveDeviceId(target.deviceId);
          return { platform: 'ios', deviceId: udid, kind: 'physical' };
        }
        const udid = await this.ios.resolveDeviceId(target.deviceId);
        return { platform: 'ios', deviceId: udid, kind: 'simulator' };
      }

      const [ownsAndroid, ownsIos, ownsIosPhysical] = await Promise.all([
        this.android.ownsDevice(target.deviceId).catch(() => false),
        this.ios.ownsDevice(target.deviceId).catch(() => false),
        this.iosPhysical.ownsDevice(target.deviceId).catch(() => false),
      ]);
      if (ownsAndroid) {
        const serial = await this.android.resolveDeviceId(target.deviceId);
        return { platform: 'android', deviceId: serial };
      }
      if (ownsIos) {
        const udid = await this.ios.resolveDeviceId(target.deviceId);
        return { platform: 'ios', deviceId: udid, kind: 'simulator' };
      }
      if (ownsIosPhysical) {
        const udid = await this.iosPhysical.resolveDeviceId(target.deviceId);
        return { platform: 'ios', deviceId: udid, kind: 'physical' };
      }
      throw new EmulatorManagerError(
        'device_not_found',
        `Emulator device "${target.deviceId}" not found. Run "happy emulator devices" to list available devices.`,
      );
    }

    const active = this.resolveDefaultActiveSession(target.platform);
    if (active) {
      this.lastActiveDeviceId = active.deviceId;
      return {
        platform: active.platform,
        deviceId: active.deviceId,
        kind: active.kind,
        session: active,
      };
    }

    if (this.sessionsByDevice.size > 0 && target.platform) {
      throw new EmulatorManagerError(
        'not_attached',
        `No ${target.platform} emulator attached on this machine. Run "happy emulator start --platform ${target.platform}" or pass --device <id>.`,
      );
    }

    throw new EmulatorManagerError(
      'not_attached',
      'No emulator attached. Run "happy emulator start" or pass --device <id>.',
    );
  }

  // ─── Core Lifecycle Actions ──────────────────────────────────

  async getAvailability(platformFilter?: EmulatorPlatform): Promise<EmulatorAvailability> {
    const { availability } = await this.collectAvailabilityAndDevices(platformFilter);
    return availability;
  }

  async devices(request: Partial<EmulatorDevicesRequest> = {}): Promise<EmulatorDevicesResponse> {
    const { devices, availability } = await this.collectAvailabilityAndDevices(request.platform);
    const includeOffline = request.includeOffline !== false;
    const filteredDevices = includeOffline
      ? devices
      : devices.filter((device) => device.state !== 'offline');

    return {
      devices: filteredDevices,
      availability,
      sessions: this.listSessionSummaries({ platform: request.platform }),
    };
  }

  async status(request: Partial<EmulatorStatusRequest> = {}): Promise<EmulatorStatusResponse> {
    this.resolveProjectScope(request);
    let session: ManagedEmulatorSession | undefined;
    if (request.deviceId) {
      session = this.findSessionByDevice(request.deviceId, request.platform);
    } else {
      session = this.resolveDefaultActiveSession(request.platform);
    }

    const { availability } = await this.collectAvailabilityAndDevices(request.platform);
    return {
      session: session ? this.toSessionSummary(session) : null,
      sessions: this.listSessionSummaries({ platform: request.platform }),
      availability,
    };
  }

  async attach(request: AttachInput = {}): Promise<EmulatorAttachResponse> {
    const scope = this.resolveSummaryScope(request);

    const bootIfNeeded = request.bootIfNeeded !== false;
    const explicitQuality = request.quality;
    const quality = explicitQuality ?? this.machineQuality;
    if (!isEmulatorQualityPreset(quality)) {
      throw new EmulatorManagerError(
        'invalid_request',
        `Invalid quality preset "${String(quality)}". Expected one of: smooth, standard, hd, hd60, native.`,
      );
    }
    if (explicitQuality) {
      this.machineQuality = explicitQuality;
    }

    const { devices, availability } = await this.collectAvailabilityAndDevices(request.platform);

    let selected: EmulatorDevice | undefined;
    if (request.deviceId) {
      const needle = request.deviceId.toLowerCase();
      selected =
        devices.find((d) => d.id === request.deviceId) ??
        devices.find((d) => d.avdName === request.deviceId) ??
        devices.find((d) => d.name.toLowerCase() === needle) ??
        devices.find((d) => d.name.toLowerCase().includes(needle));
      if (!selected) {
        throw new EmulatorManagerError(
          'device_not_found',
          `Emulator device "${request.deviceId}" not found. Run "happy emulator devices" to list available devices.`,
        );
      }
    } else {
      const activeDefault = this.resolveDefaultActiveSession(request.platform);
      if (activeDefault) {
        selected = devices.find(
          (d) =>
            d.platform === activeDefault.platform &&
            (d.id === activeDefault.deviceId ||
              (activeDefault.avdName !== undefined && d.avdName === activeDefault.avdName)),
        );
      }
      if (!selected) {
        selected =
          devices.find((d) => d.state === 'booted') ??
          (bootIfNeeded ? devices.find((d) => d.state === 'shutdown') : undefined);
      }
      if (!selected) {
        if (!availability.android.available && !availability.ios.available) {
          throw new EmulatorManagerError(
            'unavailable',
            `No emulator backend available. Android: ${availability.android.reason ?? 'unavailable'}. iOS: ${availability.ios.reason ?? 'unavailable'}.`,
          );
        }
        throw new EmulatorManagerError(
          'device_not_found',
          bootIfNeeded
            ? 'No Android or iOS emulator devices found.'
            : 'No booted emulator device found (pass bootIfNeeded: true to boot one).',
        );
      }
    }

    // Idempotent reuse: if this device already has an active machine-level session,
    // keep the underlying stream alive instead of tearing it down or throwing already_attached.
    const existingSession =
      this.findSessionByDevice(selected.id, selected.platform) ??
      (selected.avdName ? this.findSessionByDevice(selected.avdName, selected.platform) : undefined);

    if (existingSession) {
      this.lastActiveDeviceId = existingSession.deviceId;
      existingSession.updatedAt = this.now();

      if (explicitQuality && explicitQuality !== existingSession.quality) {
        await this.setQuality({
          deviceId: existingSession.deviceId,
          platform: existingSession.platform,
          quality: explicitQuality,
        });
      }
      if (request.orientation && request.orientation !== existingSession.orientation) {
        await this.rotate({
          deviceId: existingSession.deviceId,
          platform: existingSession.platform,
          orientation: request.orientation,
        });
      }

      const finalSession = this.sessionsByDevice.get(existingSession.deviceId) ?? existingSession;
      finalSession.updatedAt = this.now();
      this.lastActiveDeviceId = finalSession.deviceId;

      const updatedDevice: EmulatorDevice = {
        ...selected,
        id: finalSession.deviceId,
        state: 'booted',
        ...(finalSession.screenWidth ? { screenWidth: finalSession.screenWidth } : {}),
        ...(finalSession.screenHeight ? { screenHeight: finalSession.screenHeight } : {}),
        orientation: finalSession.orientation,
        attachedProjectKey: finalSession.projectKey,
      };
      return {
        session: this.toSessionSummary(finalSession),
        device: updatedDevice,
        booted: false,
      };
    }

    if (selected.platform === 'ios' && selected.kind === 'physical' && selected.state !== 'booted') {
      throw new EmulatorManagerError(
        'device_offline',
        `Physical iOS device "${selected.name}" (${selected.id}) is currently ${selected.state}. Check the USB connection, unlock the screen, and trust this computer.`,
      );
    }

    if (!bootIfNeeded && selected.state !== 'booted') {
      throw new EmulatorManagerError(
        'device_offline',
        `Device "${selected.name}" (${selected.id}) is currently ${selected.state} and bootIfNeeded is false.`,
      );
    }

    const wasBooted = selected.state !== 'booted';
    const nowTs = this.now();

    if (selected.platform === 'android') {
      const sessionInfo = await this.android.startSession(selected.id, {
        quality,
        bootOptions: {
          noSnapshot: request.coldBoot,
          noWindow: request.headless,
          bootTimeoutMs: request.waitForReadyMs,
        },
      });
      const resolvedDeviceId = sessionInfo.deviceId;
      let orientation: EmulatorOrientation = request.orientation ?? 'portrait';
      if (request.orientation) {
        await this.android.rotate(resolvedDeviceId, request.orientation);
      }

      let physicalWidth = selected.screenWidth;
      let physicalHeight = selected.screenHeight;
      if (!physicalWidth || !physicalHeight) {
        try {
          const refreshed = await this.android.listDevices();
          const matched = refreshed.find((d) => d.id === resolvedDeviceId);
          if (matched?.resolution?.width && matched?.resolution?.height) {
            physicalWidth = matched.resolution.width;
            physicalHeight = matched.resolution.height;
          }
        } catch {
          // Non-fatal: fall back to stream dimensions if physical resolution query fails.
        }
      }

      const streamWidth = sessionInfo.videoSize?.width;
      const streamHeight = sessionInfo.videoSize?.height;
      const refWidth = streamWidth ?? physicalWidth;
      const refHeight = streamHeight ?? physicalHeight;
      if (!request.orientation && refWidth && refHeight && refWidth > refHeight) {
        orientation = 'landscape';
      }

      const alignedPhysical = alignDimensionsToOrientation(
        physicalWidth ?? streamWidth,
        physicalHeight ?? streamHeight,
        orientation,
      );
      const screenWidth = alignedPhysical.width;
      const screenHeight = alignedPhysical.height;

      const managed: ManagedEmulatorSession = {
        projectKey: scope.projectKey,
        machineId: scope.machineId,
        projectPath: scope.projectPath,
        deviceId: resolvedDeviceId,
        requestedDeviceId: selected.id,
        deviceName: selected.name,
        platform: 'android',
        kind: selected.kind,
        quality: sessionInfo.quality,
        orientation,
        status: 'attached',
        screenWidth,
        screenHeight,
        streamWidth,
        streamHeight,
        attachedAt: nowTs,
        updatedAt: nowTs,
        avdName: selected.avdName ?? (selected.kind === 'avd' ? selected.id : undefined),
        osVersion: selected.osVersion,
        apiLevel: selected.apiLevel,
        androidSession: sessionInfo,
      };
      this.sessionsByDevice.set(managed.deviceId, managed);
      this.lastActiveDeviceId = managed.deviceId;
      this.emitSessionEvent({
        type: 'attached',
        deviceId: managed.deviceId,
        session: this.toActiveStreamSession(managed),
      });

      const updatedDevice: EmulatorDevice = {
        ...selected,
        id: resolvedDeviceId,
        state: 'booted',
        ...(screenWidth ? { screenWidth } : {}),
        ...(screenHeight ? { screenHeight } : {}),
        orientation,
        attachedProjectKey: managed.projectKey,
      };
      return {
        session: this.toSessionSummary(managed),
        device: updatedDevice,
        booted: wasBooted,
      };
    }

    // iOS Physical device path
    if (selected.kind === 'physical') {
      const physicalSession = await this.iosPhysical.startSession(selected.id, {
        quality,
        ...(request.waitForReadyMs !== undefined
          ? { wdaReadyTimeoutMs: request.waitForReadyMs }
          : {}),
      });
      const resolvedUdid = physicalSession.udid;
      let orientation: EmulatorOrientation = request.orientation ?? 'portrait';
      if (request.orientation) {
        await this.iosPhysical.rotate(resolvedUdid, request.orientation);
      }

      const scale = physicalSession.scaleFactor ?? selected.scaleFactor;
      let physScreenWidth = selected.screenWidth;
      let physScreenHeight = selected.screenHeight;
      if (physicalSession.screenSizePoints) {
        if (scale && scale > 0) {
          physScreenWidth = Math.round(physicalSession.screenSizePoints.width * scale);
          physScreenHeight = Math.round(physicalSession.screenSizePoints.height * scale);
        } else if (!physScreenWidth || !physScreenHeight) {
          physScreenWidth = Math.round(physicalSession.screenSizePoints.width);
          physScreenHeight = Math.round(physicalSession.screenSizePoints.height);
        }
      }
      if (!physScreenWidth || !physScreenHeight) {
        try {
          const probe = await this.iosPhysical.screenshot(resolvedUdid, {
            format: 'png',
            preferMjpeg: false,
          });
          const detected = detectImageDimensions(
            probe.data,
            probe.mimeType === 'image/jpeg' ? 'jpeg' : 'png',
          );
          if (detected) {
            physScreenWidth = detected.width;
            physScreenHeight = detected.height;
          }
        } catch {
          // Non-fatal: physical dimensions will be populated on subsequent PNG screenshot if probe fails.
        }
      }
      if (
        !request.orientation &&
        physScreenWidth &&
        physScreenHeight &&
        physScreenWidth > physScreenHeight
      ) {
        orientation = 'landscape';
      }
      const alignedPhys = alignDimensionsToOrientation(
        physScreenWidth,
        physScreenHeight,
        orientation,
      );

      const managed: ManagedEmulatorSession = {
        projectKey: scope.projectKey,
        machineId: scope.machineId,
        projectPath: scope.projectPath,
        deviceId: resolvedUdid,
        requestedDeviceId: selected.id,
        deviceName: selected.name,
        platform: 'ios',
        kind: 'physical',
        quality: physicalSession.quality,
        orientation,
        status: 'attached',
        screenWidth: alignedPhys.width,
        screenHeight: alignedPhys.height,
        attachedAt: nowTs,
        updatedAt: nowTs,
        osVersion: selected.osVersion,
        coreDeviceId: physicalSession.coreDeviceId,
        iosCodec: this.resolveIosStreamCodec({ kind: 'physical' }),
        iosPhysicalSession: physicalSession,
      };
      this.sessionsByDevice.set(managed.deviceId, managed);
      this.lastActiveDeviceId = managed.deviceId;
      this.emitSessionEvent({
        type: 'attached',
        deviceId: managed.deviceId,
        session: this.toActiveStreamSession(managed),
      });

      const updatedDevice: EmulatorDevice = {
        ...selected,
        id: resolvedUdid,
        state: 'booted',
        ...(scale !== undefined ? { scaleFactor: scale } : {}),
        ...(managed.screenWidth ? { screenWidth: managed.screenWidth } : {}),
        ...(managed.screenHeight ? { screenHeight: managed.screenHeight } : {}),
        orientation,
        attachedProjectKey: managed.projectKey,
      };
      return {
        session: this.toSessionSummary(managed),
        device: updatedDevice,
        booted: false,
      };
    }

    // iOS Simulator path
    const iosSession = await this.ios.startSession(selected.id, {
      quality,
      hideSimulatorApp: request.focus ? false : true,
    });
    const resolvedUdid = iosSession.udid;
    let orientation: EmulatorOrientation = request.orientation ?? 'portrait';
    if (request.orientation) {
      await this.ios.rotate(resolvedUdid, request.orientation);
    }

    let iosScreenWidth = selected.screenWidth;
    let iosScreenHeight = selected.screenHeight;
    if (!iosScreenWidth || !iosScreenHeight) {
      try {
        const probe = await this.ios.screenshot(resolvedUdid, {
          format: 'png',
          preferServeSim: false,
        });
        const detected = detectImageDimensions(
          probe.data,
          probe.mimeType === 'image/jpeg' ? 'jpeg' : 'png',
        );
        if (detected) {
          iosScreenWidth = detected.width;
          iosScreenHeight = detected.height;
        }
      } catch {
        // Non-fatal: physical dimensions will be populated on subsequent PNG screenshot if probe fails.
      }
    }
    if (!request.orientation && iosScreenWidth && iosScreenHeight && iosScreenWidth > iosScreenHeight) {
      orientation = 'landscape';
    }
    const alignedIosPhysical = alignDimensionsToOrientation(
      iosScreenWidth,
      iosScreenHeight,
      orientation,
    );

    const managed: ManagedEmulatorSession = {
      projectKey: scope.projectKey,
      machineId: scope.machineId,
      projectPath: scope.projectPath,
      deviceId: resolvedUdid,
      requestedDeviceId: selected.id,
      deviceName: selected.name,
      platform: 'ios',
      kind: 'simulator',
      quality: iosSession.quality,
      orientation,
      status: 'attached',
      screenWidth: alignedIosPhysical.width,
      screenHeight: alignedIosPhysical.height,
      attachedAt: nowTs,
      updatedAt: nowTs,
      runtime: selected.runtime,
      osVersion: selected.osVersion,
      iosCodec: this.resolveIosStreamCodec(),
      iosSession,
    };
    this.sessionsByDevice.set(managed.deviceId, managed);
    this.lastActiveDeviceId = managed.deviceId;
    this.emitSessionEvent({
      type: 'attached',
      deviceId: managed.deviceId,
      session: this.toActiveStreamSession(managed),
    });

    const updatedDevice: EmulatorDevice = {
      ...selected,
      id: resolvedUdid,
      state: 'booted',
      ...(managed.screenWidth ? { screenWidth: managed.screenWidth } : {}),
      ...(managed.screenHeight ? { screenHeight: managed.screenHeight } : {}),
      orientation,
      attachedProjectKey: managed.projectKey,
    };
    return {
      session: this.toSessionSummary(managed),
      device: updatedDevice,
      booted: wasBooted,
    };
  }

  async start(request: AttachInput = {}): Promise<EmulatorAttachResponse> {
    return this.attach(request);
  }

  async detach(request: Partial<EmulatorDetachRequest> = {}): Promise<EmulatorDetachResponse> {
    const scope = this.resolveProjectScope(request);
    let session: ManagedEmulatorSession | undefined;
    if (request.deviceId) {
      session = this.findSessionByDevice(request.deviceId, request.platform);
    } else {
      session = this.resolveDefaultActiveSession(request.platform);
    }

    if (!session) {
      return {
        detached: false,
        ...(request.deviceId ? { deviceId: request.deviceId } : {}),
        ...(scope ? { projectKey: scope.projectKey } : {}),
      };
    }

    this.sessionsByDevice.delete(session.deviceId);
    this.activeIosVideoStreams.delete(session.deviceId);
    this.syncLastActiveDeviceAfterRemoval(session.deviceId);

    const stopStream = request.stopStream !== false;
    this.emitSessionEvent({
      type: 'detached',
      deviceId: session.deviceId,
      platform: session.platform,
      codec: session.platform === 'android' ? 'h264' : this.resolveIosStreamCodec(session),
      quality: session.quality,
    });

    if (stopStream) {
      if (session.platform === 'android') {
        await this.android.stopSession(session.deviceId);
      } else if (session.kind === 'physical') {
        await this.iosPhysical.stopSession(session.deviceId);
      } else {
        await this.ios.stopSession(session.deviceId, {
          helperPid: session.iosSession?.helperPid,
        });
      }
    }

    return {
      detached: true,
      deviceId: session.deviceId,
      projectKey: session.projectKey,
    };
  }

  async shutdown(request: Partial<EmulatorShutdownRequest> = {}): Promise<EmulatorShutdownResponse> {
    const target = await this.resolveControlTarget(request);
    if (this.isIosPhysicalTarget(target)) {
      throw new EmulatorManagerError(
        'unsupported_action',
        `Physical iOS device "${target.deviceId}" does not support shutdown. Use "detach" instead.`,
      );
    }
    const projectKey = target.session?.projectKey;

    for (const [key, session] of this.sessionsByDevice.entries()) {
      if (session.platform === target.platform && session.deviceId === target.deviceId) {
        this.sessionsByDevice.delete(key);
        this.activeIosVideoStreams.delete(key);
        this.syncLastActiveDeviceAfterRemoval(key);
      }
    }
    this.activeIosVideoStreams.delete(target.deviceId);

    this.emitSessionEvent({
      type: 'detached',
      deviceId: target.deviceId,
      platform: target.platform,
      codec: target.platform === 'android' ? 'h264' : this.resolveIosStreamCodec(target.session),
      quality: target.session?.quality ?? this.machineQuality,
    });

    if (target.platform === 'android') {
      await this.android.shutdownDevice(target.deviceId);
    } else {
      await this.ios.stopSession(target.deviceId, {
        helperPid: target.session?.iosSession?.helperPid,
      });
      const onlyIfBootedByBackend =
        request.managedOnly !== undefined ? request.managedOnly : false;
      await this.ios.shutdown(target.deviceId, {
        onlyIfBootedByBackend: request.force ? false : onlyIfBootedByBackend,
      });
    }

    return {
      shutdown: true,
      deviceId: target.deviceId,
      ...(projectKey ? { projectKey } : {}),
    };
  }

  async setQuality(request: EmulatorSetQualityRequest): Promise<EmulatorSetQualityResponse> {
    if (!isEmulatorQualityPreset(request.quality)) {
      throw new EmulatorManagerError(
        'invalid_request',
        `Invalid quality preset "${String(request.quality)}". Expected one of: smooth, standard, hd, hd60, native.`,
      );
    }

    this.resolveProjectScope(request);
    this.machineQuality = request.quality;
    const spec = getEmulatorQualitySpec(request.quality);

    let session: ManagedEmulatorSession | undefined;
    if (request.deviceId) {
      session = this.findSessionByDevice(request.deviceId, request.platform);
    } else {
      session = this.resolveDefaultActiveSession(request.platform);
    }

    if (session) {
      this.lastActiveDeviceId = session.deviceId;
      if (session.platform === 'android') {
        this.emitSessionEvent({
          type: 'quality-changing',
          deviceId: session.deviceId,
          platform: 'android',
          codec: 'h264',
          quality: request.quality,
        });
        let info: AndroidSessionInfo | null;
        try {
          info = await this.android.setQuality(session.deviceId, request.quality);
        } catch (error) {
          this.emitSessionEvent({
            type: 'error',
            deviceId: session.deviceId,
            platform: 'android',
            codec: 'h264',
            quality: session.quality,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        session.quality = request.quality;
        session.updatedAt = this.now();
        if (info?.videoSize) {
          session.streamWidth = info.videoSize.width;
          session.streamHeight = info.videoSize.height;
          if (!session.screenWidth || !session.screenHeight) {
            session.screenWidth = info.videoSize.width;
            session.screenHeight = info.videoSize.height;
          }
        }
        if (info) {
          session.androidSession = info;
        }
        this.emitSessionEvent({
          type: 'quality-changed',
          deviceId: session.deviceId,
          session: this.toActiveStreamSession(session),
        });
      } else {
        const iosCodec = this.resolveIosStreamCodec(session);
        const isPhysicalIos = session.kind === 'physical';
        this.emitSessionEvent({
          type: 'quality-changing',
          deviceId: session.deviceId,
          platform: 'ios',
          codec: iosCodec,
          quality: request.quality,
        });
        const nextPreferPassthrough = this.shouldPreferIosMjpegPassthrough({
          ...session,
          quality: request.quality,
        });
        // When entering MJPEG passthrough (e.g. iOS Simulator direct-only -> 'native'),
        // enable passthrough BEFORE setQuality so ffmpeg is torn down without a throwaway restart.
        if (nextPreferPassthrough) {
          this.applyIosStreamPassthroughMode(session.deviceId, true);
        }
        try {
          if (isPhysicalIos) {
            this.iosPhysical.setQuality(session.deviceId, request.quality);
          } else {
            this.ios.setQuality(session.deviceId, request.quality);
          }
        } catch (error) {
          this.applyIosStreamPassthroughMode(
            session.deviceId,
            this.shouldPreferIosMjpegPassthrough(session),
          );
          this.emitSessionEvent({
            type: 'error',
            deviceId: session.deviceId,
            platform: 'ios',
            codec: iosCodec,
            quality: session.quality,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        session.quality = request.quality;
        session.updatedAt = this.now();
        // When leaving MJPEG passthrough (e.g. iOS Simulator direct-only 'native' -> 'smooth'),
        // disable passthrough AFTER setQuality so ffmpeg spawns directly with the new preset.
        if (!nextPreferPassthrough) {
          this.applyIosStreamPassthroughMode(session.deviceId, false);
        }
        if (session.iosSession) {
          session.iosSession = { ...session.iosSession, quality: request.quality };
        }
        if (session.iosPhysicalSession) {
          session.iosPhysicalSession = {
            ...session.iosPhysicalSession,
            quality: request.quality,
          };
        }
        this.emitSessionEvent({
          type: 'quality-changed',
          deviceId: session.deviceId,
          session: this.toActiveStreamSession(session),
        });
      }
    }

    return {
      quality: request.quality,
      spec,
      ...(session ? { session: this.toSessionSummary(session) } : {}),
    };
  }

  // ─── Phase 1 Control Operations ──────────────────────────────

  async screenshot(request: Partial<EmulatorScreenshotRequest> = {}): Promise<EmulatorScreenshotResponse> {
    const target = await this.resolveControlTarget(request);
    const requestedFormat = request.format ?? 'png';

    let data: Buffer;
    let format: EmulatorScreenshotFormat;
    let mimeType: EmulatorScreenshotMimeType;

    if (target.platform === 'android') {
      data = await this.android.screenshot(target.deviceId);
      format = 'png';
      mimeType = 'image/png';
    } else if (this.isIosPhysicalTarget(target)) {
      const iosFormat = requestedFormat === 'jpeg' ? 'jpeg' : 'png';
      const result = await this.iosPhysical.screenshot(target.deviceId, {
        format: iosFormat,
        preferMjpeg: iosFormat === 'jpeg',
      });
      data = result.data;
      format = result.mimeType === 'image/jpeg' ? 'jpeg' : 'png';
      mimeType = result.mimeType;
    } else {
      const iosFormat = requestedFormat === 'jpeg' ? 'jpeg' : 'png';
      const result = await this.ios.screenshot(target.deviceId, {
        format: iosFormat,
        preferServeSim: iosFormat === 'jpeg',
        streamUrl: target.session?.iosSession?.streamUrl,
      });
      data = result.data;
      format = result.mimeType === 'image/jpeg' ? 'jpeg' : 'png';
      mimeType = result.mimeType;
    }

    const detected = detectImageDimensions(data, format);
    const width = detected?.width ?? target.session?.screenWidth ?? 1080;
    const height = detected?.height ?? target.session?.screenHeight ?? 1920;

    if (target.session && detected && format === 'png') {
      target.session.screenWidth = detected.width;
      target.session.screenHeight = detected.height;
      target.session.orientation = detected.width > detected.height ? 'landscape' : 'portrait';
      target.session.updatedAt = this.now();
    }

    let savedPath: string | undefined;
    if (request.savePath) {
      await mkdir(dirname(request.savePath), { recursive: true });
      await writeFile(request.savePath, data);
      savedPath = request.savePath;
    }

    return {
      format,
      mimeType,
      width,
      height,
      ...(target.session?.orientation ? { orientation: target.session.orientation } : {}),
      ...(savedPath ? { savedPath } : { dataBase64: data.toString('base64') }),
      byteLength: data.length,
      capturedAt: this.now(),
    };
  }

  async tap(request: EmulatorTapRequest): Promise<EmulatorTapResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    if (target.platform === 'android') {
      await this.android.tap(target.deviceId, request.x, request.y);
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.tap(target.deviceId, request.x, request.y);
    } else {
      await this.ios.tap(target.deviceId, request.x, request.y, {
        wsUrl: target.session?.iosSession?.wsUrl,
      });
    }
    return this.ack(start);
  }

  async doubleTap(request: EmulatorDoubleTapRequest): Promise<EmulatorDoubleTapResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    const intervalMs = request.intervalMs ?? 100;
    if (target.platform === 'android') {
      await this.android.doubleTap(target.deviceId, request.x, request.y, { intervalMs });
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.doubleTap(target.deviceId, request.x, request.y, { intervalMs });
    } else {
      await this.ios.doubleTap(target.deviceId, request.x, request.y, {
        intervalMs,
        wsUrl: target.session?.iosSession?.wsUrl,
      });
    }
    return this.ack(start);
  }

  async longPress(request: EmulatorLongPressRequest): Promise<EmulatorLongPressResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    const durationMs = request.durationMs ?? 600;
    if (target.platform === 'android') {
      await this.android.longPress(target.deviceId, request.x, request.y, { durationMs });
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.longPress(target.deviceId, request.x, request.y, { durationMs });
    } else {
      await this.ios.longPress(target.deviceId, request.x, request.y, {
        durationMs,
        wsUrl: target.session?.iosSession?.wsUrl,
      });
    }
    return this.ack(start);
  }

  async swipe(request: EmulatorSwipeRequest): Promise<EmulatorSwipeResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    const durationMs = request.durationMs ?? 300;
    if (target.platform === 'android') {
      await this.android.swipe(
        target.deviceId,
        request.fromX,
        request.fromY,
        request.toX,
        request.toY,
        durationMs,
      );
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.swipe(target.deviceId, {
        fromX: request.fromX,
        fromY: request.fromY,
        toX: request.toX,
        toY: request.toY,
        durationMs,
      });
    } else {
      await this.ios.swipe(target.deviceId, {
        fromX: request.fromX,
        fromY: request.fromY,
        toX: request.toX,
        toY: request.toY,
        durationMs,
        wsUrl: target.session?.iosSession?.wsUrl,
      });
    }
    return this.ack(start);
  }

  async gesture(request: EmulatorGestureRequest): Promise<EmulatorGestureResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    if (target.platform === 'android') {
      await this.android.gesture(
        target.deviceId,
        request.points.map((point) => ({ type: point.type, x: point.x, y: point.y })),
      );
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.gesture(target.deviceId, request.points);
    } else {
      await this.ios.gesture(target.deviceId, request.points, target.session?.iosSession?.wsUrl);
    }
    return this.ack(start);
  }

  async type(request: EmulatorTypeRequest): Promise<EmulatorTypeResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    if (target.platform === 'android') {
      await this.android.type(target.deviceId, request.text, { paste: request.paste });
      if (request.submit) {
        await this.android.button(target.deviceId, 'enter');
      }
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.typeText(target.deviceId, request.text, {
        paste: request.paste,
      });
      if (request.submit) {
        await this.iosPhysical.pressKey(target.deviceId, 'Enter');
      }
    } else {
      await this.ios.typeText(target.deviceId, request.text, {
        paste: request.paste,
        wsUrl: target.session?.iosSession?.wsUrl,
      });
      if (request.submit) {
        await this.ios.pressKey(target.deviceId, 'Enter', {
          wsUrl: target.session?.iosSession?.wsUrl,
        });
      }
    }
    return this.ack(start);
  }

  async button(request: EmulatorButtonRequest): Promise<EmulatorButtonResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    if (target.platform === 'android') {
      await this.android.button(target.deviceId, request.button);
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.button(target.deviceId, request.button);
    } else {
      await this.ios.button(target.deviceId, request.button);
    }
    return this.ack(start);
  }

  async rotate(request: EmulatorRotateRequest): Promise<EmulatorRotateResponse> {
    const target = await this.resolveControlTarget(request);
    const backendOrientation = resolveRotationBackendTarget(request.orientation, request.angle);

    if (target.platform === 'android') {
      await this.android.rotate(target.deviceId, backendOrientation);
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.rotate(target.deviceId, backendOrientation);
    } else {
      await this.ios.rotate(target.deviceId, backendOrientation);
    }

    if (target.session) {
      const orientationChanged = target.session.orientation !== request.orientation;
      target.session.orientation = request.orientation;
      if (orientationChanged && target.session.screenWidth && target.session.screenHeight) {
        const prevW = target.session.screenWidth;
        target.session.screenWidth = target.session.screenHeight;
        target.session.screenHeight = prevW;
      }
      target.session.updatedAt = this.now();
      this.emitSessionEvent({
        type: 'rotated',
        deviceId: target.session.deviceId,
        session: this.toActiveStreamSession(target.session),
      });
    }

    return {
      orientation: request.orientation,
      ...(target.session?.screenWidth ? { screenWidth: target.session.screenWidth } : {}),
      ...(target.session?.screenHeight ? { screenHeight: target.session.screenHeight } : {}),
    };
  }

  async app(request: EmulatorAppRequest): Promise<EmulatorAppResponse> {
    const target = await this.resolveControlTarget(request);

    if (target.platform === 'android') {
      switch (request.op) {
        case 'install':
          await this.android.installApp(target.deviceId, request.path, {
            reinstall: request.reinstall,
            grantPermissions: request.grantPermissions,
          });
          return { op: 'install' };
        case 'launch':
          await this.android.launchApp(target.deviceId, request.appId, request.activity);
          return { op: 'launch', appId: request.appId };
        case 'terminate':
          await this.android.terminateApp(target.deviceId, request.appId);
          return { op: 'terminate', appId: request.appId };
        case 'uninstall':
          await this.android.uninstallApp(target.deviceId, request.appId, {
            keepData: request.keepData,
          });
          return { op: 'uninstall', appId: request.appId };
        case 'list': {
          const packages = await this.android.listApps(target.deviceId, {
            thirdPartyOnly: !request.includeSystem,
          });
          const apps: EmulatorInstalledApp[] = packages.map((appId) => ({ appId }));
          return { op: 'list', apps };
        }
      }
    }

    const iosAppBackend = this.isIosPhysicalTarget(target) ? this.iosPhysical : this.ios;
    switch (request.op) {
      case 'install':
        await iosAppBackend.installApp(target.deviceId, request.path);
        return { op: 'install' };
      case 'launch': {
        const result = await iosAppBackend.launchApp(target.deviceId, request.appId, {
          args: request.args,
          env: request.env,
          terminateRunning: request.clearState,
        });
        return {
          op: 'launch',
          appId: result.bundleId,
          ...(result.pid ? { pid: result.pid } : {}),
          ...(result.rawOutput ? { output: result.rawOutput } : {}),
        };
      }
      case 'terminate':
        await iosAppBackend.terminateApp(target.deviceId, request.appId);
        return { op: 'terminate', appId: request.appId };
      case 'uninstall':
        await iosAppBackend.uninstallApp(target.deviceId, request.appId);
        return { op: 'uninstall', appId: request.appId };
      case 'list': {
        const installed = await iosAppBackend.listApps(target.deviceId);
        const filtered = request.includeSystem
          ? installed
          : installed.filter((app) => app.applicationType?.toLowerCase() !== 'system');
        const apps: EmulatorInstalledApp[] = filtered.map((app) => ({
          appId: app.bundleId,
          ...(app.name ? { name: app.name } : {}),
          ...(app.version ? { versionName: app.version } : {}),
          ...(app.applicationType ? { isSystem: app.applicationType.toLowerCase() === 'system' } : {}),
        }));
        return { op: 'list', apps };
      }
    }
  }

  async permissions(request: EmulatorPermissionsRequest): Promise<EmulatorPermissionsResponse> {
    const target = await this.resolveControlTarget(request);
    if (target.platform === 'android') {
      if (request.op === 'reset') {
        await this.android.setPermission(target.deviceId, 'reset', request.appId ?? '', request.permission);
      } else {
        await this.android.setPermission(target.deviceId, request.op, request.appId, request.permission);
      }
    } else if (this.isIosPhysicalTarget(target)) {
      throw new EmulatorManagerError(
        'unsupported_action',
        'Modifying privacy permissions programmatically is not supported on physical iOS devices.',
      );
    } else {
      await this.ios.setPermission(
        target.deviceId,
        request.op,
        request.permission ?? 'all',
        request.appId,
      );
    }
    return {
      op: request.op,
      ...(request.appId ? { appId: request.appId } : {}),
      ...(request.permission ? { permission: request.permission } : {}),
    };
  }

  async openUrl(request: EmulatorOpenUrlRequest): Promise<EmulatorOpenUrlResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    if (target.platform === 'android') {
      await this.android.openUrl(target.deviceId, request.url);
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.openUrl(target.deviceId, request.url);
    } else {
      await this.ios.openUrl(target.deviceId, request.url);
    }
    return {
      ok: true,
      url: request.url,
      durationMs: Math.max(0, this.now() - start),
    };
  }

  async clipboard(request: EmulatorClipboardRequest): Promise<EmulatorClipboardResponse> {
    const target = await this.resolveControlTarget(request);
    if (request.op === 'get') {
      const text =
        target.platform === 'android'
          ? await this.android.getClipboard(target.deviceId)
          : this.isIosPhysicalTarget(target)
            ? await this.iosPhysical.getClipboard(target.deviceId)
            : await this.ios.getClipboard(target.deviceId);
      return { op: 'get', text };
    }
    if (target.platform === 'android') {
      await this.android.setClipboard(target.deviceId, request.text);
    } else if (this.isIosPhysicalTarget(target)) {
      await this.iosPhysical.setClipboard(target.deviceId, request.text);
    } else {
      await this.ios.setClipboard(target.deviceId, request.text);
    }
    return { op: 'set', text: request.text };
  }

  async ax(request: Partial<EmulatorAxRequest> = {}): Promise<EmulatorAxResponse> {
    const target = await this.resolveControlTarget(request);
    const format = request.format ?? 'tree';
    const includeNonInteractive = request.includeNonInteractive !== false;

    let treeNodes: EmulatorAxNode[];
    if (target.platform === 'android') {
      const root = await this.android.ax(target.deviceId);
      const inferred = findAndroidTreeMaxDimensions(root);
      const screenWidth = target.session?.screenWidth ?? (inferred.width > 0 ? inferred.width : 1);
      const screenHeight = target.session?.screenHeight ?? (inferred.height > 0 ? inferred.height : 1);
      treeNodes = root.children.map((child) =>
        convertAndroidAxNode(child, screenWidth, screenHeight, 1, request.maxDepth),
      );
    } else if (this.isIosPhysicalTarget(target)) {
      const rawNodes = await this.iosPhysical.getAccessibilityTree(
        target.deviceId,
        request.maxDepth !== undefined ? { maxDepth: request.maxDepth } : undefined,
      );
      treeNodes = rawNodes.map((node) => convertIosAxNode(node, 1, request.maxDepth));
    } else {
      const rawNodes = await this.ios.getAccessibilityTree(
        target.deviceId,
        target.session?.iosSession?.axUrl,
      );
      treeNodes = rawNodes.map((node) => convertIosAxNode(node, 1, request.maxDepth));
    }

    const filtered = filterAxNodes(treeNodes, includeNonInteractive);
    const nodes = format === 'flat' ? flattenAxNodes(filtered) : filtered;
    const capturedAt = this.now();

    if (format === 'raw') {
      return {
        format,
        nodes,
        raw: JSON.stringify(nodes, null, 2),
        capturedAt,
      };
    }

    return {
      format,
      nodes,
      capturedAt,
    };
  }

  async logs(request: Partial<EmulatorLogsRequest> = {}): Promise<EmulatorLogsResponse> {
    const target = await this.resolveControlTarget(request);
    const maxLines = request.lines ?? 200;

    if (target.platform === 'android') {
      if (request.clear) {
        await this.android.clearLogs(target.deviceId);
      }
      const rawEntries = await this.android.logs(target.deviceId, {
        lines: maxLines,
        filters: request.filters,
      });
      const minSeverity = request.level ? LOG_LEVEL_SEVERITY[request.level] : 0;
      const appNeedle = request.appId?.toLowerCase();

      const entries: EmulatorLogEntry[] = [];
      for (const item of rawEntries) {
        const level = mapAndroidLogLevel(item.level);
        if (request.level && level && LOG_LEVEL_SEVERITY[level] < minSeverity) {
          continue;
        }
        if (
          appNeedle &&
          !item.message.toLowerCase().includes(appNeedle) &&
          !(item.tag && item.tag.toLowerCase().includes(appNeedle))
        ) {
          continue;
        }
        entries.push({
          ...(item.timestamp ? { timestamp: item.timestamp } : {}),
          ...(level ? { level } : {}),
          ...(item.tag ? { tag: item.tag } : {}),
          ...(item.pid !== undefined ? { pid: item.pid } : {}),
          message: item.message,
        });
      }

      const lines = entries.map((entry) => {
        const prefixParts = [
          entry.timestamp,
          entry.level ? entry.level.toUpperCase()[0] : undefined,
          entry.tag ? `${entry.tag}${entry.pid !== undefined ? `(${entry.pid})` : ''}:` : undefined,
        ].filter(Boolean);
        return prefixParts.length > 0 ? `${prefixParts.join(' ')} ${entry.message}` : entry.message;
      });

      return {
        lines,
        entries,
        truncated: rawEntries.length >= maxLines,
        capturedAt: this.now(),
      };
    }

    const iosOptions: IosLogOptions = {
      limit: maxLines,
    };
    if (request.sinceMs !== undefined) {
      iosOptions.last = `${Math.max(1, Math.ceil(request.sinceMs / 1000))}s`;
    }
    if (request.level === 'verbose' || request.level === 'debug') {
      iosOptions.level = 'debug';
    } else if (request.level === 'info') {
      iosOptions.level = 'info';
    }
    if (request.appId) {
      const escaped = request.appId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      iosOptions.predicate = `subsystem == "${escaped}" OR process == "${escaped}"`;
    }

    const rawOutput = this.isIosPhysicalTarget(target)
      ? await this.iosPhysical.getLogs(target.deviceId, iosOptions)
      : await this.ios.getLogs(target.deviceId, iosOptions);
    const allLines = rawOutput
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    const truncated = allLines.length > maxLines;
    const lines = truncated ? allLines.slice(-maxLines) : allLines;

    return {
      lines,
      truncated,
      capturedAt: this.now(),
    };
  }

  async exec(request: EmulatorExecRequest): Promise<EmulatorExecResponse> {
    const start = this.now();
    const target = await this.resolveControlTarget(request);
    if (target.platform === 'android') {
      const command = buildExecCommandString(request.command, request.args);
      const result = await this.android.exec(target.deviceId, command, {
        timeoutMs: request.timeoutMs,
        allowNonZeroExit: true,
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: false,
        durationMs: Math.max(0, this.now() - start),
      };
    }

    if (this.isIosPhysicalTarget(target)) {
      throw new EmulatorManagerError(
        'unsupported_action',
        'Raw exec commands are not supported on physical iOS devices.',
      );
    }

    const command = buildIosExecCommandString(request.command, request.args);
    const raw = await this.ios.execServeSimRaw(target.deviceId, command);
    const stdout =
      typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : JSON.stringify(raw, null, 2);
    return {
      exitCode: 0,
      stdout,
      stderr: '',
      timedOut: false,
      durationMs: Math.max(0, this.now() - start),
    };
  }

  async crashes(request: Partial<EmulatorCrashesRequest> = {}): Promise<EmulatorCrashesResponse> {
    const target = await this.resolveControlTarget(request);
    const op = request.op ?? 'list';
    const limit = request.limit ?? 20;
    const maxBytes = request.maxBytes ?? 128 * 1024;

    if (op === 'get') {
      const crashId = request.crashId?.trim();
      if (!crashId) {
        throw new EmulatorManagerError(
          'invalid_request',
          'crashId is required when op is "get".',
        );
      }
      const crash =
        target.platform === 'android'
          ? await this.android.getCrashReport(target.deviceId, crashId, { maxBytes })
          : this.isIosPhysicalTarget(target)
            ? await this.iosPhysical.getCrashReport(target.deviceId, crashId, { maxBytes })
            : await this.ios.getCrashReport(target.deviceId, crashId, { maxBytes });
      return {
        op: 'get',
        crash,
        capturedAt: this.now(),
      };
    }

    const listOptions = {
      limit,
      ...(request.processName ? { processName: request.processName } : {}),
    };
    const crashes =
      target.platform === 'android'
        ? await this.android.listCrashReports(target.deviceId, listOptions)
        : this.isIosPhysicalTarget(target)
          ? await this.iosPhysical.listCrashReports(target.deviceId, listOptions)
          : await this.ios.listCrashReports(target.deviceId, listOptions);
    return {
      op: 'list',
      crashes,
      capturedAt: this.now(),
    };
  }

  // ─── Unified RPC / HTTP Control Dispatcher ───────────────────

  async handleControlRequest(rawRequest: unknown): Promise<EmulatorControlResponse> {
    const rawExplicitQuality =
      rawRequest &&
      typeof rawRequest === 'object' &&
      'params' in rawRequest &&
      (rawRequest as { params?: unknown }).params &&
      typeof (rawRequest as { params?: unknown }).params === 'object'
        ? ((rawRequest as { params: Record<string, unknown> }).params.quality as
            | EmulatorQualityPreset
            | undefined)
        : undefined;

    const parsed = EmulatorControlRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      return {
        ok: false,
        code: 'invalid_request',
        error: parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
          .join('; '),
      };
    }

    try {
      const request: EmulatorControlRequest = parsed.data;
      switch (request.action) {
        case 'devices':
          return { ok: true, result: { action: 'devices', data: await this.devices(request.params) } };
        case 'status':
          return { ok: true, result: { action: 'status', data: await this.status(request.params) } };
        case 'attach':
          return {
            ok: true,
            result: {
              action: 'attach',
              data: await this.attach({
                ...request.params,
                quality: rawExplicitQuality,
              }),
            },
          };
        case 'start':
          return {
            ok: true,
            result: {
              action: 'start',
              data: await this.start({
                ...request.params,
                quality: rawExplicitQuality,
              }),
            },
          };
        case 'detach':
          return { ok: true, result: { action: 'detach', data: await this.detach(request.params) } };
        case 'shutdown':
          return { ok: true, result: { action: 'shutdown', data: await this.shutdown(request.params) } };
        case 'setQuality':
          return {
            ok: true,
            result: { action: 'setQuality', data: await this.setQuality(request.params) },
          };
        case 'screenshot':
          return {
            ok: true,
            result: { action: 'screenshot', data: await this.screenshot(request.params) },
          };
        case 'tap':
          return { ok: true, result: { action: 'tap', data: await this.tap(request.params) } };
        case 'doubleTap':
          return {
            ok: true,
            result: { action: 'doubleTap', data: await this.doubleTap(request.params) },
          };
        case 'longPress':
          return {
            ok: true,
            result: { action: 'longPress', data: await this.longPress(request.params) },
          };
        case 'swipe':
          return { ok: true, result: { action: 'swipe', data: await this.swipe(request.params) } };
        case 'gesture':
          return { ok: true, result: { action: 'gesture', data: await this.gesture(request.params) } };
        case 'type':
          return { ok: true, result: { action: 'type', data: await this.type(request.params) } };
        case 'button':
          return { ok: true, result: { action: 'button', data: await this.button(request.params) } };
        case 'rotate':
          return { ok: true, result: { action: 'rotate', data: await this.rotate(request.params) } };
        case 'app':
          return { ok: true, result: { action: 'app', data: await this.app(request.params) } };
        case 'permissions':
          return {
            ok: true,
            result: { action: 'permissions', data: await this.permissions(request.params) },
          };
        case 'openUrl':
          return { ok: true, result: { action: 'openUrl', data: await this.openUrl(request.params) } };
        case 'clipboard':
          return {
            ok: true,
            result: { action: 'clipboard', data: await this.clipboard(request.params) },
          };
        case 'ax':
          return { ok: true, result: { action: 'ax', data: await this.ax(request.params) } };
        case 'logs':
          return { ok: true, result: { action: 'logs', data: await this.logs(request.params) } };
        case 'exec':
          return { ok: true, result: { action: 'exec', data: await this.exec(request.params) } };
        case 'crashes':
          return { ok: true, result: { action: 'crashes', data: await this.crashes(request.params) } };
      }
    } catch (error) {
      return toEmulatorControlError(error);
    }
  }

  // ─── Teardown ────────────────────────────────────────────────

  async dispose(): Promise<void> {
    const sessions = Array.from(this.sessionsByDevice.values());
    this.sessionsByDevice.clear();
    this.lastActiveDeviceId = null;

    const notifiedDetached = new Set<string>();
    for (const session of sessions) {
      const key = `${session.platform}:${session.deviceId}`;
      if (!notifiedDetached.has(key)) {
        notifiedDetached.add(key);
        this.emitSessionEvent({
          type: 'detached',
          deviceId: session.deviceId,
          platform: session.platform,
          codec: session.platform === 'android' ? 'h264' : this.resolveIosStreamCodec(session),
          quality: session.quality,
        });
      }
    }
    this.sessionEventListeners.clear();
    this.activeIosVideoStreams.clear();
    this.directOnlyByDevice.clear();

    const stops: Promise<unknown>[] = [];
    const stoppedIos = new Set<string>();
    for (const session of sessions) {
      if (
        session.platform === 'ios' &&
        session.kind !== 'physical' &&
        !stoppedIos.has(session.deviceId)
      ) {
        stoppedIos.add(session.deviceId);
        if (this.iosBackendInstance) {
          stops.push(
            this.iosBackendInstance
              .stopSession(session.deviceId, { helperPid: session.iosSession?.helperPid })
              .catch(() => {}),
          );
        }
      }
    }
    if (this.iosPhysicalBackendInstance) {
      stops.push(this.iosPhysicalBackendInstance.dispose().catch(() => {}));
    }
    if (stops.length > 0) {
      await Promise.allSettled(stops);
    }
    this.androidBackendInstance?.dispose();
  }

  private ack(startMs: number): EmulatorActionAckResponse {
    return {
      ok: true,
      durationMs: Math.max(0, this.now() - startMs),
    };
  }
}
