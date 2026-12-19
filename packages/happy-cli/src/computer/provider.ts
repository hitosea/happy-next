import type {
  ComputerActionResult,
  ComputerAppInfo,
  ComputerCapabilities,
  ComputerFocusedElement,
  ComputerHostPlatform,
  ComputerLaunchAppRequest,
  ComputerLaunchAppResponse,
  ComputerListAppsRequest,
  ComputerListAppsResponse,
  ComputerListWindowsRequest,
  ComputerListWindowsResponse,
  ComputerPermissionId,
  ComputerPermissionsResponse,
  ComputerProviderCapabilities,
  ComputerScreenshot,
  ComputerScreenshotFormat,
  ComputerSnapshot,
  ComputerSnapshotResult,
  ComputerStreamQualityPreset,
  ComputerStreamTarget,
  ComputerWindowInfo,
} from 'happy-wire';

export type ComputerProviderActionMethod =
  | 'click'
  | 'performSecondaryAction'
  | 'setValue'
  | 'typeText'
  | 'pressKey'
  | 'hotkey'
  | 'pasteText'
  | 'scroll'
  | 'drag';

export type ComputerProviderPointerMethod =
  | 'mouseMove'
  | 'mouseDown'
  | 'mouseUp';

export interface ComputerProviderStreamInputParams {
  targetKey: string;
  target: ComputerStreamTarget;
  app?: ComputerAppInfo;
  window?: ComputerWindowInfo;
  event: unknown;
  width: number;
  height: number;
}

/**
 * Provider abstraction consumed by `ComputerManager`.
 *
 * Built-in providers talk to the platform native helpers while tests (and custom
 * backends) can inject a lightweight mock implementing this interface.
 */
export interface ComputerProvider {
  readonly platform: ComputerHostPlatform;
  readonly provider: string;
  readonly providerVersion: string;

  capabilities(): Promise<ComputerProviderCapabilities>;
  listApps(params: ComputerListAppsRequest): Promise<ComputerListAppsResponse>;
  listWindows(params: ComputerListWindowsRequest): Promise<ComputerListWindowsResponse>;
  launchApp(params: ComputerLaunchAppRequest): Promise<ComputerLaunchAppResponse>;
  snapshot(params: Record<string, unknown>): Promise<ComputerSnapshotResult>;
  /** Optional display-only capture (used by Windows/Linux JPEG stream fallback). */
  captureDisplay?(params: Record<string, unknown>): Promise<ComputerScreenshot>;
  action(
    method: ComputerProviderActionMethod | ComputerProviderPointerMethod | string,
    params: Record<string, unknown>,
  ): Promise<ComputerActionResult>;
  /** Optional low-level pointer extension used by realtime stream input. */
  pointer?(
    method: ComputerProviderPointerMethod,
    params: Record<string, unknown>,
  ): Promise<void>;
  /** Optional escape hatch for providers that implement stream input natively. */
  streamInput?(params: ComputerProviderStreamInputParams): Promise<void>;
  /** Optional native permission dialog / setup helper. */
  openPermissions?(options?: {
    permission?: ComputerPermissionId;
    locale?: string;
  }): Promise<ComputerPermissionsResponse>;
  dispose?(): Promise<void> | void;
}

export interface ComputerResolvedStreamContext {
  targetKey: string;
  target: ComputerStreamTarget;
  quality: ComputerStreamQualityPreset;
  app?: ComputerAppInfo;
  window?: ComputerWindowInfo;
  width: number;
  height: number;
  scale: number;
}

export function toComputerHostPlatform(platform: NodeJS.Platform): ComputerHostPlatform {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') {
    return platform;
  }
  return 'unknown';
}

export const DEFAULT_PROVIDER_SUPPORTS: ComputerProviderCapabilities['supports'] = {
  apps: { list: true, bundleIds: true, pids: true, launch: true },
  windows: {
    list: true,
    targetById: true,
    targetByIndex: true,
    focus: true,
    moveResize: false,
  },
  observation: {
    screenshot: true,
    annotatedScreenshot: false,
    elementFrames: true,
    ocr: false,
    treeDiff: true,
    disabledState: true,
  },
  actions: {
    click: true,
    typeText: true,
    typeTextElement: true,
    pressKey: true,
    hotkey: true,
    pasteText: true,
    scroll: true,
    drag: true,
    setValue: true,
    performAction: true,
  },
  surfaces: { menus: true, dialogs: true, dock: true, menubar: true },
  input: { background: true },
};

const SUPPORT_GROUP_KEYS: Record<string, readonly string[]> = {
  apps: ['list', 'bundleIds', 'pids', 'launch'],
  windows: ['list', 'targetById', 'targetByIndex', 'focus', 'moveResize'],
  observation: [
    'screenshot',
    'annotatedScreenshot',
    'elementFrames',
    'ocr',
    'treeDiff',
    'disabledState',
  ],
  actions: [
    'click',
    'typeText',
    'typeTextElement',
    'pressKey',
    'hotkey',
    'pasteText',
    'scroll',
    'drag',
    'setValue',
    'performAction',
  ],
  surfaces: ['menus', 'dialogs', 'dock', 'menubar'],
  input: ['background'],
};

/**
 * Normalizes a provider handshake `supports` object. Values explicitly advertised by
 * the helper are authoritative (missing booleans default to false, matching the wire
 * Zod schema defaults), while groups absent from a partial handshake stay empty.
 */
export function normalizeProviderSupports(
  raw: unknown,
  fallback?: ComputerProviderCapabilities['supports'],
): ComputerProviderCapabilities['supports'] {
  if (raw === null || raw === undefined) {
    return fallback ?? {
      apps: { list: false, bundleIds: false, pids: false, launch: false },
      windows: { list: false, targetById: false, targetByIndex: false, focus: false, moveResize: false },
      observation: {
        screenshot: false,
        annotatedScreenshot: false,
        elementFrames: false,
        ocr: false,
        treeDiff: false,
        disabledState: false,
      },
      actions: {
        click: false,
        typeText: false,
        typeTextElement: false,
        pressKey: false,
        hotkey: false,
        pasteText: false,
        scroll: false,
        drag: false,
        setValue: false,
        performAction: false,
      },
      surfaces: { menus: false, dialogs: false, dock: false, menubar: false },
      input: { background: false },
    };
  }
  const source =
    isRecord(raw) && 'supports' in raw ? raw.supports : raw;
  if (!isRecord(source)) {
    return normalizeProviderSupports(undefined, fallback);
  }
  // A capabilities wrapper (`{capabilities:{supports}}`) is unwrapped by callers,
  // but tolerate `{supports:{...}}` nested one more level as well.
  const record =
    isRecord(source.supports) && !('apps' in source) ? source.supports : source;
  const pick = (group: keyof ComputerProviderCapabilities['supports']) => {
    const given = isRecord(record[group]) ? (record[group] as Record<string, unknown>) : {};
    const keys = new Set<string>([
      ...(SUPPORT_GROUP_KEYS[group] ?? []),
      ...Object.keys(given),
    ]);
    const output: Record<string, boolean> = {};
    for (const key of keys) {
      output[key] = given[key] === true;
    }
    return output;
  };
  return {
    apps: pick('apps') as ComputerProviderCapabilities['supports']['apps'],
    windows: pick('windows') as ComputerProviderCapabilities['supports']['windows'],
    observation: pick('observation') as ComputerProviderCapabilities['supports']['observation'],
    actions: pick('actions') as ComputerProviderCapabilities['supports']['actions'],
    surfaces: pick('surfaces') as ComputerProviderCapabilities['supports']['surfaces'],
    input: pick('input') as NonNullable<ComputerProviderCapabilities['supports']['input']>,
  } as ComputerProviderCapabilities['supports'];
}

export function buildCapabilities(params: {
  machineId?: string;
  platform: ComputerHostPlatform;
  provider: string;
  providerVersion: string;
  protocolVersion?: number;
  supports: ComputerProviderCapabilities['supports'];
  checkedAt?: number;
  directStream?: ComputerCapabilities['directStream'];
  streaming?: ComputerCapabilities['streaming'];
}): ComputerCapabilities {
  return {
    ...(params.machineId ? { machineId: params.machineId } : {}),
    platform: params.platform,
    provider: params.provider,
    providerVersion: params.providerVersion,
    protocolVersion: params.protocolVersion && params.protocolVersion > 0 ? params.protocolVersion : 1,
    supports: params.supports,
    ...(params.checkedAt !== undefined ? { checkedAt: params.checkedAt } : {}),
    ...(params.directStream ? { directStream: params.directStream } : {}),
    ...(params.streaming ? { streaming: params.streaming } : {}),
  };
}

export interface NormalizedScreenshotInput {
  include?: boolean;
  format?: ComputerScreenshotFormat;
  scale?: number;
  maxEdge?: number;
  captureEngine?: string;
}

export function normalizeScreenshotFromParams(
  params: Record<string, unknown>,
): NormalizedScreenshotInput {
  const screenshot = isRecord(params.screenshot) ? params.screenshot : undefined;
  const include =
    typeof screenshot?.include === 'boolean'
      ? screenshot.include
      : typeof params.noScreenshot === 'boolean'
        ? !params.noScreenshot
        : undefined;
  const formatRaw =
    (typeof screenshot?.format === 'string' ? screenshot.format : undefined) ??
    (typeof params.screenshotFormat === 'string' ? params.screenshotFormat : undefined);
  const format: ComputerScreenshotFormat = formatRaw === 'jpeg' ? 'jpeg' : 'png';
  const scaleRaw = screenshot?.scale ?? params.screenshotScale;
  const maxEdgeRaw = screenshot?.maxEdge ?? params.screenshotMaxEdge;
  const scale = typeof scaleRaw === 'number' && Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : undefined;
  const maxEdge =
    typeof maxEdgeRaw === 'number' && Number.isFinite(maxEdgeRaw) && maxEdgeRaw >= 1
      ? Math.floor(maxEdgeRaw)
      : undefined;
  return { include, format, ...(scale !== undefined ? { scale } : {}), ...(maxEdge !== undefined ? { maxEdge } : {}) };
}

export function buildFocusedElement(
  snapshot: Record<string, unknown>,
  treeText: string,
): ComputerFocusedElement | null {
  const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  const focusedId = snapshot.focusedElementId;
  if (typeof focusedId === 'number' || typeof focusedId === 'string') {
    const match = elements.find((element) => {
      if (!isRecord(element)) return false;
      return element.index === focusedId;
    });
    if (isRecord(match)) {
      return focusedElementFromElement(match);
    }
  }
  if (isRecord(snapshot.focusedElement)) {
    const focused = snapshot.focusedElement;
    const index =
      typeof focused.index === 'number'
        ? focused.index
        : typeof focused.index === 'string' && /^\d+$/.test(focused.index)
          ? Number(focused.index)
          : null;
    return {
      index,
      ...(typeof focused.id === 'string' ? { id: focused.id } : {}),
      ...(typeof focused.role === 'string' ? { role: focused.role } : {}),
      ...(typeof focused.label === 'string' ? { label: focused.label } : {}),
      ...(typeof focused.text === 'string' ? { text: focused.text } : {}),
      ...(typeof focused.value === 'string' ? { value: focused.value } : {}),
    };
  }
  if (typeof focusedId === 'number') {
    const focusedLine = treeText.split('\n').find((line) => {
      const match = /^(\t*)(\d+)\s+(.*)$/u.exec(line);
      return match ? Number(match[2]) === focusedId : false;
    });
    if (focusedLine) {
      const match = /^(\t*)(\d+)\s+(.*)$/u.exec(focusedLine);
      if (match) {
        const parsed = parseElementLineText(match[3]);
        return {
          index: focusedId,
          ...(parsed.role ? { role: parsed.role } : {}),
          ...(parsed.label ? { label: parsed.label } : {}),
          ...(parsed.value !== undefined ? { value: parsed.value } : {}),
        };
      }
    }
  }
  const focusedSummary = snapshot.focusedSummary;
  if (typeof focusedSummary === 'string' && focusedSummary.trim()) {
    const firstLine = treeText.split('\n').find((line) => {
      const match = /^(\t*)(\d+)\s+(.*)$/u.exec(line);
      return match ? focusedSummary.includes(match[2]) || match[3].includes(focusedSummary) : false;
    });
    if (firstLine) {
      const match = /^(\t*)(\d+)\s+(.*)$/u.exec(firstLine);
      if (match) {
        return { index: Number(match[2]), role: match[3].split(/\s+/)[0] };
      }
    }
  }
  return null;
}

function parseElementLineText(text: string): { role?: string; label?: string; value?: string } {
  const withoutTraits = text.replace(/\s*\(disabled\)/g, '');
  const roleMatch = /^([^\s"]+)(?:\s+"([^"]*)")?/.exec(withoutTraits);
  const role = roleMatch?.[1];
  const label = roleMatch?.[2];
  const valueMatch = /\bvalue="((?:\\.|[^"])*)"/.exec(withoutTraits);
  return {
    ...(role ? { role } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(valueMatch ? { value: valueMatch[1].replace(/\\"/g, '"') } : {}),
  };
}

function focusedElementFromElement(element: Record<string, unknown>): ComputerFocusedElement {
  const index = typeof element.index === 'number' ? element.index : null;
  const out: ComputerFocusedElement = { index };
  if (typeof element.id === 'string') out.id = element.id;
  if (typeof element.runtimeId === 'string') out.id = element.runtimeId;
  if (typeof element.role === 'string') out.role = element.role;
  else if (typeof element.controlType === 'string') out.role = element.controlType;
  if (typeof element.label === 'string') out.label = element.label;
  else if (typeof element.name === 'string') out.label = element.name;
  if (typeof element.text === 'string') out.text = element.text;
  if (typeof element.value === 'string') out.value = element.value;
  return out;
}

export function screenshotMimeType(format: ComputerScreenshotFormat): 'image/png' | 'image/jpeg' {
  return format === 'jpeg' ? 'image/jpeg' : 'image/png';
}

export function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) {
    return null;
  }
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
  return width > 0 && height > 0 ? { width, height } : null;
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
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buf.length) break;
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

export function detectImageDimensions(buf: Buffer): { width: number; height: number } | null {
  return parsePngDimensions(buf) ?? parseJpegDimensions(buf);
}

export function normalizeScreenshotObject(
  raw: unknown,
  fallback?: { format?: ComputerScreenshotFormat; windowId?: string | null; capturedAt?: number },
): ComputerScreenshot | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const format: ComputerScreenshotFormat =
    raw.format === 'jpeg' || raw.format === 'jpg' ? 'jpeg' : fallback?.format ?? 'png';
  const base64Candidate =
    typeof raw.dataBase64 === 'string'
      ? raw.dataBase64
      : typeof raw.data === 'string'
        ? raw.data
        : typeof raw.screenshotBase64 === 'string'
          ? raw.screenshotBase64
          : undefined;
  const bytes = base64Candidate ? Buffer.from(base64Candidate, 'base64') : undefined;
  const dims = bytes ? detectImageDimensions(bytes) : null;
  const widthRaw = raw.width ?? raw.screenshotWidth;
  const heightRaw = raw.height ?? raw.screenshotHeight;
  const scaleRaw = raw.scale ?? raw.screenshotScale;
  const width =
    typeof widthRaw === 'number' && Number.isFinite(widthRaw) && widthRaw >= 1
      ? Math.round(widthRaw)
      : dims?.width;
  const height =
    typeof heightRaw === 'number' && Number.isFinite(heightRaw) && heightRaw >= 1
      ? Math.round(heightRaw)
      : dims?.height;
  if (width === undefined || height === undefined) {
    return undefined;
  }
  const scale = typeof scaleRaw === 'number' && Number.isFinite(scaleRaw) && scaleRaw > 0 ? scaleRaw : 1;
  const windowId =
    typeof raw.windowId === 'string'
      ? raw.windowId
      : typeof raw.windowId === 'number'
        ? String(raw.windowId)
        : fallback?.windowId ?? null;
  const screenshot: ComputerScreenshot = {
    format,
    mimeType: screenshotMimeType(format),
    width,
    height,
    scale,
    ...(base64Candidate ? { dataBase64: base64Candidate } : {}),
    ...(typeof raw.path === 'string' && raw.path ? { path: raw.path } : {}),
    ...(typeof raw.byteLength === 'number' && Number.isFinite(raw.byteLength)
      ? { byteLength: Math.max(0, Math.floor(raw.byteLength)) }
      : bytes
        ? { byteLength: bytes.length }
        : {}),
    ...(typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt)
      ? { capturedAt: Math.max(0, Math.floor(raw.capturedAt)) }
      : fallback?.capturedAt !== undefined
        ? { capturedAt: fallback.capturedAt }
        : {}),
    ...(raw.dataOmitted === true ? { dataOmitted: true } : {}),
    ...(typeof raw.engine === 'string' ? { engine: raw.engine } : {}),
    windowId,
  };
  return screenshot;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeWindowInfo(raw: unknown): ComputerWindowInfo | null {
  if (!isRecord(raw)) return null;
  const width = typeof raw.width === 'number' && Number.isFinite(raw.width) ? Math.max(0, raw.width) : 0;
  const height = typeof raw.height === 'number' && Number.isFinite(raw.height) ? Math.max(0, raw.height) : 0;
  const id =
    typeof raw.id === 'string'
      ? raw.id
      : typeof raw.id === 'number'
        ? String(raw.id)
        : undefined;
  const index =
    typeof raw.index === 'number' && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : undefined;
  return {
    title: typeof raw.title === 'string' ? raw.title : '',
    width,
    height,
    ...(id !== undefined ? { id } : {}),
    ...(index !== undefined ? { index } : {}),
    ...(typeof raw.x === 'number' && Number.isFinite(raw.x) ? { x: raw.x } : {}),
    ...(typeof raw.y === 'number' && Number.isFinite(raw.y) ? { y: raw.y } : {}),
    ...(typeof raw.isMinimized === 'boolean' ? { isMinimized: raw.isMinimized } : {}),
    ...(typeof raw.isOffscreen === 'boolean' ? { isOffscreen: raw.isOffscreen } : {}),
    ...(typeof raw.isMain === 'boolean' ? { isMain: raw.isMain } : {}),
    ...(typeof raw.screenIndex === 'number' && Number.isInteger(raw.screenIndex) && raw.screenIndex >= 0
      ? { screenIndex: raw.screenIndex }
      : {}),
    ...(isRecord(raw.platform) ? { platform: raw.platform } : {}),
  };
}

export function normalizeAppInfo(raw: unknown): ComputerAppInfo | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const pid = typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : 0;
  if (!name || !pid) return null;
  const bundleRaw =
    typeof raw.bundleId === 'string'
      ? raw.bundleId
      : typeof raw.bundleIdentifier === 'string'
        ? raw.bundleIdentifier
        : undefined;
  return {
    name,
    ...(bundleRaw ? { bundleId: bundleRaw } : { bundleId: null }),
    pid,
  };
}

export function defaultCapabilitiesForPlatform(platform: ComputerHostPlatform): ComputerCapabilities['supports'] {
  if (platform === 'darwin') {
    return DEFAULT_PROVIDER_SUPPORTS;
  }
  if (platform === 'win32') {
    return {
      ...DEFAULT_PROVIDER_SUPPORTS,
      surfaces: { menus: true, dialogs: true, dock: false, menubar: false },
      observation: { ...DEFAULT_PROVIDER_SUPPORTS.observation, annotatedScreenshot: false },
    };
  }
  return {
    ...DEFAULT_PROVIDER_SUPPORTS,
    surfaces: { menus: true, dialogs: true, dock: false, menubar: false },
    apps: { ...DEFAULT_PROVIDER_SUPPORTS.apps, bundleIds: false },
  };
}

export function ensureSnapshotWindow(
  snapshot: Partial<ComputerSnapshot>,
  fallback: { app?: ComputerAppInfo; window?: ComputerWindowInfo } = {},
): ComputerSnapshot {
  const app = snapshot.app ?? fallback.app;
  if (!app) {
    throw new Error('snapshot is missing app metadata');
  }
  const window = snapshot.window ?? fallback.window ?? {
    title: app.name,
    width: 0,
    height: 0,
  };
  return {
    id: snapshot.id && snapshot.id.length > 0 ? snapshot.id : `${app.bundleId ?? app.name}:${app.pid}:${Date.now()}`,
    app,
    window,
    coordinateSpace: 'window',
    treeText: snapshot.treeText ?? '',
    ...(snapshot.treeDiff ? { treeDiff: snapshot.treeDiff } : {}),
    elementCount: snapshot.elementCount ?? countTreeElements(snapshot.treeText ?? ''),
    focusedElement: snapshot.focusedElement ?? null,
    ...(snapshot.disabledElementIndexes ? { disabledElementIndexes: snapshot.disabledElementIndexes } : {}),
    ...(snapshot.rootElementIndex !== undefined ? { rootElementIndex: snapshot.rootElementIndex } : {}),
    ...(snapshot.truncation ? { truncation: snapshot.truncation } : {}),
    ...(snapshot.screenshot !== undefined ? { screenshot: snapshot.screenshot } : {}),
    ...(snapshot.screenshotStatus ? { screenshotStatus: snapshot.screenshotStatus } : {}),
    ...(snapshot.capturedAt !== undefined ? { capturedAt: snapshot.capturedAt } : {}),
  };
}

export function countTreeElements(treeText: string): number {
  let count = 0;
  for (const line of treeText.split('\n')) {
    if (/^\t*\d+(?=\s|$)/u.test(line)) count += 1;
  }
  return count;
}
