import {
  type ComputerActionMetadata,
  type ComputerErrorCode,
  type ComputerActionResult,
  type ComputerAppInfo,
  type ComputerCapabilities,
  type ComputerFocusedElement,
  type ComputerHostPlatform,
  type ComputerLaunchAppRequest,
  type ComputerLaunchAppResponse,
  type ComputerListAppsRequest,
  type ComputerListAppsResponse,
  type ComputerListWindowsRequest,
  type ComputerListWindowsResponse,
  type ComputerProviderCapabilities,
  type ComputerScreenshot,
  type ComputerScreenshotOptions,
  type ComputerSnapshot,
  type ComputerSnapshotResult,
  type ComputerWindowInfo,
  type ComputerWindowListWindow,
} from 'happy-wire';
import { ComputerError, errorMessage, isComputerErrorCode } from './errors';
import {
  buildCapabilities,
  buildFocusedElement,
  countTreeElements,
  defaultCapabilitiesForPlatform,
  detectImageDimensions,
  ensureSnapshotWindow,
  isRecord,
  normalizeAppInfo,
  normalizeProviderSupports,
  normalizeScreenshotFromParams,
  normalizeScreenshotObject,
  normalizeWindowInfo,
  type ComputerProvider,
  type ComputerProviderActionMethod,
  type ComputerProviderPointerMethod,
} from './provider';

export const NATIVE_PROTOCOL_VERSION = 1;

export interface NativeRequestEnvelope {
  id: number;
  method: string;
  tool: string;
  params: Record<string, unknown>;
  token?: string;
  requestId: number;
  /** Flattened parameters for the orca-style `tool` bridge protocol. */
  [key: string]: unknown;
}

export type NativeTransport = (request: NativeRequestEnvelope) => Promise<unknown>;

export function bridgeToolForMethod(method: string): string {
  switch (method) {
    case 'handshake':
    case 'capabilities':
      return 'handshake';
    case 'listApps':
    case 'list_apps':
      return 'list_apps';
    case 'launchApp':
    case 'launch_app':
      return 'launch_app';
    case 'listWindows':
    case 'list_windows':
      return 'list_windows';
    case 'getAppState':
    case 'get_app_state':
    case 'snapshot':
      return 'get_app_state';
    case 'click':
      return 'click';
    case 'performSecondaryAction':
    case 'perform_secondary_action':
      return 'perform_secondary_action';
    case 'setValue':
    case 'set_value':
      return 'set_value';
    case 'typeText':
    case 'type_text':
      return 'type_text';
    case 'pressKey':
    case 'press_key':
      return 'press_key';
    case 'hotkey':
      return 'hotkey';
    case 'pasteText':
    case 'paste_text':
      return 'paste_text';
    case 'scroll':
      return 'scroll';
    case 'drag':
      return 'drag';
    case 'mouseMove':
    case 'mouse_move':
      return 'mouse_move';
    case 'mouseDown':
    case 'mouse_down':
      return 'mouse_down';
    case 'mouseUp':
    case 'mouse_up':
      return 'mouse_up';
    case 'captureDisplay':
    case 'capture_display':
      return 'capture_display';
    default:
      return method
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/-/g, '_')
        .toLowerCase();
  }
}

function normalizeModifiers(modifiers: unknown): string | undefined {
  if (typeof modifiers === 'string') {
    const trimmed = modifiers.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(modifiers)) {
    const parts = modifiers
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter(Boolean);
    return parts.length > 0 ? parts.join('+') : undefined;
  }
  return undefined;
}

export function buildNativeParams(
  method: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params };
  const screenshot = isRecord(params.screenshot)
    ? (params.screenshot as Record<string, unknown>)
    : undefined;
  if (screenshot) {
    out.noScreenshot = screenshot.include === false || params.noScreenshot === true;
    if (typeof screenshot.format === 'string') {
      out.screenshotFormat = screenshot.format;
    }
    if (typeof screenshot.scale === 'number') {
      out.screenshotScale = screenshot.scale;
    }
    if (typeof screenshot.maxEdge === 'number') {
      out.screenshotMaxEdge = screenshot.maxEdge;
    }
  } else if (typeof params.noScreenshot === 'boolean') {
    out.noScreenshot = params.noScreenshot;
  }

  if (typeof params.windowId === 'string' && /^\d+$/.test(params.windowId.trim())) {
    out.windowId = Number(params.windowId.trim());
  }

  if (typeof params.elementIndex === 'number' && out.element === undefined) {
    out.element = { index: params.elementIndex };
  }
  if (typeof params.fromElementIndex === 'number' && out.fromElement === undefined) {
    out.fromElement = { index: params.fromElementIndex };
  }
  if (typeof params.toElementIndex === 'number' && out.toElement === undefined) {
    out.toElement = { index: params.toElementIndex };
  }

  for (const [camel, snake] of [
    ['fromX', 'from_x'],
    ['fromY', 'from_y'],
    ['toX', 'to_x'],
    ['toY', 'to_y'],
  ] as const) {
    if (typeof params[camel] === 'number') {
      out[snake] = params[camel];
    }
  }

  const modifiers = normalizeModifiers(params.modifiers);
  if (modifiers) {
    out.modifiers = modifiers;
  }
  if (Array.isArray(params.keys)) {
    out.keys = params.keys;
    out.key = params.keys.filter((k): k is string => typeof k === 'string').join('+');
  }
  if (method === 'getAppState' || method === 'get_app_state' || method === 'snapshot') {
    if (params.elementIndex !== undefined && params.rootElementIndex === undefined) {
      out.rootElementIndex = params.elementIndex;
    }
    if (params.elementIndex !== undefined && out.root === undefined) {
      out.root = { index: params.elementIndex };
    }
  }
  if (method === 'click') {
    if (out.click_count === undefined) {
      out.click_count = typeof params.clickCount === 'number' ? params.clickCount : 1;
    }
    if (out.mouse_button === undefined) {
      out.mouse_button = typeof params.mouseButton === 'string' ? params.mouseButton : 'left';
    }
  }
  return out;
}

export function createNativeRequestEnvelope(
  id: number,
  method: string,
  params: Record<string, unknown>,
  token?: string,
): NativeRequestEnvelope {
  const tool = bridgeToolForMethod(method);
  const flat = buildNativeParams(method, params);
  return {
    id,
    requestId: id,
    method,
    tool,
    params: flat,
    ...flat,
    ...(token ? { token } : {}),
  };
}

export function unwrapNativeResponse(raw: unknown): unknown {
  if (raw === null || raw === undefined) {
    return raw;
  }
  if (!isRecord(raw)) {
    return raw;
  }
  if (raw.ok === false) {
    const errorValue = raw.error;
    if (isRecord(errorValue)) {
      throw mapNativeError(errorValue);
    }
    throw mapNativeError(typeof errorValue === 'string' ? errorValue : 'native provider error');
  }
  if (raw.ok === true && 'result' in raw && raw.result !== undefined) {
    return raw.result;
  }
  return raw;
}

export function mapNativeError(input: unknown): ComputerError {
  if (input instanceof ComputerError) {
    return input;
  }
  let codeCandidate: unknown;
  let message = '';
  if (isRecord(input)) {
    codeCandidate = input.code;
    const msg = input.message ?? input.error;
    message = typeof msg === 'string' ? msg : JSON.stringify(input);
  } else {
    message = typeof input === 'string' ? input : input instanceof Error ? input.message : String(input);
  }
  const text = message.trim() || 'desktop provider failed';
  if (isComputerErrorCode(codeCandidate)) {
    return new ComputerError(codeCandidate, text);
  }
  // Coded prefix (`background_unavailable: ...`)
  const prefixMatch = /^([a-z_]+):\s*(.*)$/.exec(text);
  if (prefixMatch && isComputerErrorCode(prefixMatch[1])) {
    return new ComputerError(prefixMatch[1], prefixMatch[2] || text);
  }
  const lower = text.toLowerCase();
  const coded = (code: ComputerErrorCode) => new ComputerError(code, text);

  if (/target_elevated|elevated|secure input|secure event/i.test(text)) {
    return coded('permission_denied');
  }
  if (/system_shortcut_blocked|system shortcut/i.test(text)) return coded('system_shortcut_blocked');
  if (/unknown tool|unknown method/i.test(text)) return coded('unsupported_capability');
  if (/appBlocked|app blocked|blocked app|sensitive app/i.test(text)) return coded('app_blocked');
  if (/app_launch_failed|failed to launch app/i.test(text)) return coded('app_launch_failed');
  if (/appNotFound|app not found|unknown app|no running app/i.test(text)) return coded('app_not_found');
  if (/text_input_incomplete|window_not_responding/i.test(text)) return coded('action_timeout');
  if (/screen locked|session locked|locked screen/i.test(text)) return coded('screen_locked');
  if (/provider incompatible|protocol .*incompatible|unsupported protocol/i.test(text)) {
    return coded('provider_incompatible');
  }
  if (/provider unavailable|helper unavailable|not installed|not found: helper/i.test(text)) {
    return coded('provider_unavailable');
  }
  if (/background_unavailable|background.*not available/i.test(text)) {
    return coded('background_unavailable');
  }
  if (
    /unsupported capability|not supported|requires xdotool|missing dependency|ModuleNotFoundError|PyGObject/i.test(
      text,
    )
  ) {
    return coded('unsupported_capability');
  }
  if (/value is not settable|not settable/i.test(text)) return coded('value_not_settable');
  if (/not clickable|cannot click/i.test(text)) return coded('element_not_clickable');
  if (/not enabled|disabled/i.test(text)) return coded('element_not_enabled');
  if (/not a valid secondary action|action.*not supported|unsupported action/i.test(text)) {
    return coded('action_not_supported');
  }
  if (/stale element|fresh element index|element.*not in the current cached snapshot/i.test(text)) {
    return coded('element_not_found');
  }
  if (/windowStale|window stale/i.test(text)) return coded('window_stale');
  if (/window_not_focused|keyboard input requires.*focused|target window.*focused/i.test(text)) {
    return coded('window_not_focused');
  }
  if (/screenshot_failed|screenshot.*failed|screen recording|screen capture/i.test(text)) {
    return coded('screenshot_failed');
  }
  if (/window_not_found|windowNotFound|No top-level|has no window|could not match.*window|unknown window/i.test(text)) {
    return coded('window_not_found');
  }
  if (/element_not_found|unknown element_index|element \d+ (?:is stale|changed|not found)/i.test(text)) {
    return coded('element_not_found');
  }
  if (/permission|accessibility|access denied|desktop session|DBUS|XDG_RUNTIME_DIR|AT-SPI/i.test(text)) {
    return coded('permission_denied');
  }
  if (
    /unsupported mouse button|unsupported scroll direction|outside the target window|unsupported key|unsupported modifier|windowId is not supported|must be a positive|must be a finite number|is required/i.test(
      text,
    )
  ) {
    return coded('invalid_argument');
  }
  if (/timed out|timeout/i.test(text)) return coded('action_timeout');
  if (/verification|did not take effect/i.test(text)) return coded('verification_failed');
  if (/accessibility|AX|helper error/i.test(lower)) return coded('accessibility_error');
  return coded('accessibility_error');
}

export interface NormalizeSnapshotOptions {
  app?: ComputerAppInfo;
  window?: ComputerWindowInfo;
  screenshotOptions?: ComputerScreenshotOptions;
  now?: () => number;
  captureEngine?: string;
  targetWindowId?: string | null;
}

export function normalizeNativeSnapshot(
  rawSnapshot: unknown,
  options: NormalizeSnapshotOptions = {},
): ComputerSnapshot {
  const raw = isRecord(rawSnapshot) ? rawSnapshot : {};
  const now = (options.now ?? (() => Date.now()))();
  const appRecord = isRecord(raw.app) ? raw.app : undefined;
  const app =
    normalizeAppInfo(appRecord) ??
    options.app ?? {
      name: typeof raw.app === 'string' ? raw.app : 'Unknown App',
      bundleId: null,
      pid: 1,
    };

  const bounds = isRecord(raw.windowBounds)
    ? raw.windowBounds
    : isRecord(raw.bounds)
      ? raw.bounds
      : undefined;
  const rawWindow = isRecord(raw.window) ? raw.window : undefined;
  const rawWindowId = raw.windowId ?? rawWindow?.id;
  const windowId =
    typeof rawWindowId === 'string'
      ? rawWindowId
      : typeof rawWindowId === 'number'
        ? String(rawWindowId)
        : options.window?.id ?? null;
  const windowIndex =
    typeof raw.windowIndex === 'number'
      ? raw.windowIndex
      : typeof rawWindow?.index === 'number'
        ? rawWindow.index
        : options.window?.index;
  const width =
    firstFiniteNumber(
      bounds?.width,
      rawWindow?.width,
      raw.screenshotWidth,
      options.window?.width,
    ) ?? 0;
  const height =
    firstFiniteNumber(
      bounds?.height,
      rawWindow?.height,
      raw.screenshotHeight,
      options.window?.height,
    ) ?? 0;
  const windowTitle =
    typeof raw.windowTitle === 'string'
      ? raw.windowTitle
      : typeof rawWindow?.title === 'string'
        ? rawWindow.title
        : options.window?.title ?? app.name;
  const window: ComputerWindowInfo = {
    title: windowTitle,
    id: windowId,
    index: windowIndex ?? null,
    x: firstFiniteNumber(bounds?.x, rawWindow?.x, options.window?.x) ?? null,
    y: firstFiniteNumber(bounds?.y, rawWindow?.y, options.window?.y) ?? null,
    width,
    height,
    isMinimized: boolOrNullable(raw.isMinimized, options.window?.isMinimized),
    isOffscreen: boolOrNullable(raw.isOffscreen, options.window?.isOffscreen),
    isMain: boolOrNullable(raw.isMain, options.window?.isMain),
    screenIndex:
      typeof raw.screenIndex === 'number'
        ? raw.screenIndex
        : options.window?.screenIndex ?? null,
    ...(isRecord(raw.platform ?? rawWindow?.platform)
      ? { platform: (raw.platform ?? rawWindow?.platform) as Record<string, unknown> }
      : {}),
  };

  const treeText = renderNativeTreeText(raw, app, window);
  const focused = buildFocusedElement(raw, treeText);
  const elements = Array.isArray(raw.elements) ? raw.elements : [];
  const disabledElementIndexes = elements
    .filter((element) => isRecord(element) && element.isDisabled === true)
    .map((element) => (isRecord(element) && typeof element.index === 'number' ? element.index : -1))
    .filter((index) => index >= 0);

  const screenshotRaw = raw.screenshot;
  let screenshot = normalizeScreenshotObject(screenshotRaw, {
    format: options.screenshotOptions?.format,
    windowId: windowId ?? null,
    capturedAt: now,
  });
  if (!screenshot && typeof raw.screenshotBase64 === 'string' && raw.screenshotBase64.length > 0) {
    const format =
      raw.screenshotFormat === 'jpeg' || raw.screenshotFormat === 'jpg'
        ? 'jpeg'
        : options.screenshotOptions?.format ?? 'png';
    const bytes = Buffer.from(raw.screenshotBase64, 'base64');
    const dims = detectImageDimensions(bytes);
    const sWidth = firstFiniteNumber(raw.screenshotWidth, dims?.width, width);
    const sHeight = firstFiniteNumber(raw.screenshotHeight, dims?.height, height);
    if (sWidth !== undefined && sHeight !== undefined && sWidth >= 1 && sHeight >= 1) {
      screenshot = normalizeScreenshotObject(
        {
          format,
          width: sWidth,
          height: sHeight,
          scale: raw.screenshotScale ?? 1,
          dataBase64: raw.screenshotBase64,
          byteLength: bytes.length,
          capturedAt: now,
          engine: options.captureEngine,
          windowId: windowId ?? null,
        },
        { format: options.screenshotOptions?.format, windowId: windowId ?? null, capturedAt: now },
      );
    }
  }

  const wantsScreenshot = options.screenshotOptions?.include !== false;
  let screenshotStatus = normalizeScreenshotStatus(raw.screenshotStatus);
  if (!wantsScreenshot) {
    screenshot = undefined;
    screenshotStatus = { state: 'skipped', reason: 'no_screenshot_flag' };
  } else if (screenshot) {
    const existingEngine =
      screenshotStatus?.state === 'captured' ? screenshotStatus.metadata?.engine : undefined;
    screenshotStatus = {
      state: 'captured',
      metadata: {
        ...(existingEngine || options.captureEngine
          ? { engine: existingEngine ?? options.captureEngine }
          : {}),
        windowId: windowId ?? null,
      },
    };
  } else if (isRecord(raw.screenshotError) && !screenshotStatus) {
    const msg =
      typeof raw.screenshotError.message === 'string'
        ? raw.screenshotError.message
        : 'Screenshot failed';
    screenshotStatus = {
      state: 'failed',
      code: 'screenshot_failed',
      message: msg,
      ...(options.captureEngine || windowId
        ? {
            metadata: {
              ...(options.captureEngine ? { engine: options.captureEngine } : {}),
              windowId: windowId ?? null,
            },
          }
        : {}),
    };
  }

  const truncationRaw = isRecord(raw.truncation) ? raw.truncation : undefined;
  const truncation = truncationRaw
    ? {
        truncated: truncationRaw.truncated === true,
        ...(typeof truncationRaw.maxNodes === 'number' ? { maxNodes: truncationRaw.maxNodes } : {}),
        ...(typeof truncationRaw.maxDepth === 'number' ? { maxDepth: truncationRaw.maxDepth } : {}),
        ...(typeof truncationRaw.maxDepthReached === 'boolean'
          ? { maxDepthReached: truncationRaw.maxDepthReached }
          : {}),
      }
    : undefined;

  const snapshotId =
    typeof raw.snapshotId === 'string' && raw.snapshotId.length > 0
      ? raw.snapshotId
      : typeof raw.id === 'string' && raw.id.length > 0
        ? raw.id
        : `${app.bundleId ?? app.name}:${app.pid}:${windowId ?? windowIndex ?? 'window'}:${now}`;
  const rootElementIndex =
    typeof raw.rootElementIndex === 'number' && raw.rootElementIndex >= 0
      ? raw.rootElementIndex
      : undefined;

  return {
    id: snapshotId,
    app,
    window,
    coordinateSpace: 'window',
    treeText,
    ...(rootElementIndex !== undefined ? { rootElementIndex } : {}),
    elementCount:
      typeof raw.elementCount === 'number'
        ? Math.max(0, Math.floor(raw.elementCount))
        : elements.length > 0
          ? elements.length
          : countTreeElements(treeText),
    focusedElement: focused,
    ...(disabledElementIndexes.length > 0 ? { disabledElementIndexes } : {}),
    ...(truncation ? { truncation } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(screenshotStatus ? { screenshotStatus } : {}),
    capturedAt:
      typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt)
        ? Math.max(0, Math.floor(raw.capturedAt))
        : now,
  };
}

function normalizeScreenshotStatus(raw: unknown): ComputerSnapshot['screenshotStatus'] {
  if (!isRecord(raw)) return undefined;
  if (raw.state === 'skipped' && raw.reason === 'no_screenshot_flag') {
    return { state: 'skipped', reason: 'no_screenshot_flag' };
  }
  if (raw.state === 'captured') {
    const metadata = isRecord(raw.metadata)
      ? {
          ...(typeof raw.metadata.engine === 'string' ? { engine: raw.metadata.engine } : {}),
          ...(typeof raw.metadata.windowId === 'string'
            ? { windowId: raw.metadata.windowId }
            : typeof raw.metadata.windowId === 'number'
              ? { windowId: String(raw.metadata.windowId) }
              : raw.metadata.windowId === null
                ? { windowId: null }
                : {}),
        }
      : undefined;
    return { state: 'captured', ...(metadata ? { metadata } : {}) };
  }
  if (raw.state === 'failed') {
    const code = isComputerErrorCode(raw.code) ? raw.code : 'screenshot_failed';
    const message = typeof raw.message === 'string' ? raw.message : 'Screenshot failed';
    const metadata = isRecord(raw.metadata)
      ? {
          ...(typeof raw.metadata.engine === 'string' ? { engine: raw.metadata.engine } : {}),
          ...(typeof raw.metadata.windowId === 'string'
            ? { windowId: raw.metadata.windowId }
            : typeof raw.metadata.windowId === 'number'
              ? { windowId: String(raw.metadata.windowId) }
              : raw.metadata.windowId === null
                ? { windowId: null }
                : {}),
        }
      : undefined;
    return { state: 'failed', code, message, ...(metadata ? { metadata } : {}) };
  }
  return undefined;
}

function renderNativeTreeText(
  raw: Record<string, unknown>,
  app: ComputerAppInfo,
  window: ComputerWindowInfo,
): string {
  if (typeof raw.treeText === 'string' && raw.treeText.length > 0) {
    return raw.treeText;
  }
  const appRef = app.bundleId ?? app.name;
  const header = [
    `App=${appRef} (pid ${app.pid})`,
    `Window: "${sanitizeTreeInline(window.title)}", App: ${sanitizeTreeInline(app.name)}.`,
  ];
  if (typeof raw.rootElementIndex === 'number') {
    header.push(`Showing element ${raw.rootElementIndex} and its descendants.`);
  }
  const lines =
    Array.isArray(raw.treeLines) && raw.treeLines.length > 0
      ? raw.treeLines.filter((line): line is string => typeof line === 'string')
      : [];
  const body = [...header, '', ...lines];
  if (typeof raw.selectedText === 'string' && raw.selectedText.length > 0) {
    body.push('', `Selected text: [${sanitizeTreeInline(raw.selectedText)}]`);
  } else if (typeof raw.focusedSummary === 'string' && raw.focusedSummary.length > 0) {
    body.push('', `The focused UI element is ${sanitizeTreeInline(raw.focusedSummary)}.`);
  }
  return body.join('\n');
}

function sanitizeTreeInline(value: string): string {
  return value.replaceAll('\n', ' ').replaceAll('\r', ' ');
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function boolOrNullable(value: unknown, fallback: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof fallback === 'boolean') return fallback;
  return null;
}

export function normalizeNativeSnapshotResult(
  raw: unknown,
  options: NormalizeSnapshotOptions = {},
): ComputerSnapshotResult {
  if (isRecord(raw)) {
    if (isRecord(raw.snapshot)) {
      const merged: Record<string, unknown> = { ...raw.snapshot };
      if ('screenshot' in raw) merged.screenshot = raw.screenshot;
      if ('screenshotStatus' in raw) merged.screenshotStatus = raw.screenshotStatus;
      if ('screenshotError' in raw && !('screenshotError' in merged)) {
        merged.screenshotError = raw.screenshotError;
      }
      const snapshot = normalizeNativeSnapshot(merged, options);
      return { snapshot };
    }
    if (typeof raw.treeText === 'string' && isRecord(raw.app) && typeof raw.app.pid === 'number') {
      const snapshot = normalizeNativeSnapshot(raw, options);
      return { snapshot };
    }
    if (isRecord(raw.snapshotResult) && isRecord(raw.snapshotResult.snapshot)) {
      return normalizeNativeSnapshotResult(raw.snapshotResult, options);
    }
  }
  const snapshot = normalizeNativeSnapshot(raw, options);
  return { snapshot };
}

const ACTION_NAME_MAP: Record<string, string> = {
  click: 'click',
  performSecondaryAction: 'performSecondaryAction',
  setValue: 'setValue',
  typeText: 'typeText',
  pressKey: 'pressKey',
  hotkey: 'hotkey',
  pasteText: 'paste',
  scroll: 'scroll',
  drag: 'drag',
};

export function normalizeNativeActionMetadata(
  rawAction: unknown,
  method: string,
  fallback: { targetWindowId?: string | null; targetWindowIndex?: number | null; durationMs?: number } = {},
): ComputerActionMetadata {
  const raw = isRecord(rawAction) ? rawAction : {};
  const defaultPath =
    method === 'pasteText'
      ? 'clipboard'
      : method === 'setValue' || method === 'performSecondaryAction'
        ? 'accessibility'
        : 'synthetic';
  const path =
    raw.path === 'accessibility' || raw.path === 'synthetic' || raw.path === 'clipboard'
      ? raw.path
      : defaultPath;
  const actionName =
    typeof raw.actionName === 'string'
      ? raw.actionName
      : ACTION_NAME_MAP[method] ?? method;
  const targetWindowId =
    raw.targetWindowId !== undefined && raw.targetWindowId !== null
      ? String(raw.targetWindowId)
      : fallback.targetWindowId ?? null;
  const targetWindowIndex =
    typeof raw.targetWindowIndex === 'number'
      ? raw.targetWindowIndex
      : fallback.targetWindowIndex ?? null;
  const delivery =
    raw.delivery === 'foreground' || raw.delivery === 'background' ? raw.delivery : undefined;
  const verification = normalizeVerification(raw.verification);
  const scrollPosition = isRecord(raw.scrollPosition)
    ? {
        axis: raw.scrollPosition.axis === 'horizontal' ? ('horizontal' as const) : ('vertical' as const),
        before: typeof raw.scrollPosition.before === 'number' ? raw.scrollPosition.before : 0,
        after: typeof raw.scrollPosition.after === 'number' ? raw.scrollPosition.after : 0,
      }
    : undefined;
  const durationMs =
    typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
      ? Math.max(0, Math.floor(raw.durationMs))
      : fallback.durationMs;

  return {
    path,
    actionName,
    fallbackReason: typeof raw.fallbackReason === 'string' ? raw.fallbackReason : null,
    targetWindowId,
    targetWindowIndex,
    ...(delivery ? { delivery } : {}),
    ...(scrollPosition ? { scrollPosition } : {}),
    ...(verification ? { verification } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function normalizeVerification(raw: unknown): ComputerActionMetadata['verification'] {
  if (!isRecord(raw)) return undefined;
  if (raw.state === 'verified') {
    const property = [
      'focusedText',
      'elementText',
      'selection',
      'value',
      'scrollPosition',
    ] as const;
    const matched = property.find((item) => item === raw.property);
    return {
      state: 'verified',
      ...(matched ? { property: matched } : {}),
    };
  }
  if (raw.state === 'unverified') {
    const reasons = [
      'accessibility_action_unasserted',
      'suspected_noop',
      'synthetic_input',
      'text_mismatch',
      'focus_not_text_field',
      'scroll_direction_mismatch',
    ] as const;
    const rawReason = typeof raw.reason === 'string' ? raw.reason : '';
    const reason: (typeof reasons)[number] =
      reasons.find((item) => item === rawReason) ??
      (rawReason === 'value_mismatch' || rawReason === 'text_mismatch'
        ? 'text_mismatch'
        : rawReason === 'scroll_direction_mismatch'
          ? 'scroll_direction_mismatch'
          : rawReason === 'suspected_noop'
            ? 'suspected_noop'
            : rawReason === 'focus_not_text_field'
              ? 'focus_not_text_field'
              : rawReason === 'synthetic_input' || rawReason === 'clipboard_paste'
                ? 'synthetic_input'
                : 'accessibility_action_unasserted');
    return {
      state: 'unverified',
      reason,
      ...(typeof raw.actualPreview === 'string' || raw.actualPreview === null
        ? { actualPreview: raw.actualPreview as string | null }
        : {}),
    };
  }
  return undefined;
}

export function normalizeNativeActionResult(
  raw: unknown,
  method: string,
  params: Record<string, unknown>,
  startedAt: number,
  now: () => number,
): ComputerActionResult {
  const rawRecord = isRecord(raw) ? raw : {};
  const durationMs = Math.max(0, Math.floor(now() - startedAt));
  const snapshotInput =
    rawRecord.snapshot ?? rawRecord.snapshotResult ?? (typeof rawRecord.treeText === 'string' ? rawRecord : undefined);
  if (snapshotInput === undefined) {
    throw new ComputerError('accessibility_error', `${method} response did not include a snapshot`);
  }
  const appContext = normalizeAppInfo(rawRecord.app ?? (isRecord(snapshotInput) ? snapshotInput.app : undefined));
  const windowContext = normalizeWindowInfo(
    rawRecord.window ?? (isRecord(snapshotInput) ? snapshotInput.window : undefined),
  );
  const screenshotOptions =
    isRecord(params.screenshot) ? (params.screenshot as unknown as ComputerScreenshotOptions) : undefined;
  const result = normalizeNativeSnapshotResult(rawRecord.snapshot ? rawRecord : { snapshot: snapshotInput }, {
    ...(appContext ? { app: appContext } : {}),
    ...(windowContext ? { window: windowContext } : {}),
    ...(screenshotOptions ? { screenshotOptions } : {}),
    now,
  });
  const rawAction = rawRecord.action ?? (isRecord(rawRecord.result) ? rawRecord.result.action : undefined);
  const action = normalizeNativeActionMetadata(rawAction, method, {
    targetWindowId: result.snapshot.window.id ?? null,
    targetWindowIndex: result.snapshot.window.index ?? null,
    durationMs,
  });
  if (!action.verification) {
    action.verification =
      method === 'pasteText'
        ? { state: 'unverified', reason: 'synthetic_input' }
        : action.path === 'synthetic'
          ? { state: 'unverified', reason: 'synthetic_input' }
          : action.path === 'accessibility'
            ? { state: 'unverified', reason: 'accessibility_action_unasserted' }
            : undefined;
  }
  return { snapshot: result.snapshot, action };
}

export interface NativeBridgeProviderOptions {
  platform: ComputerHostPlatform;
  provider: string;
  providerVersion?: string;
  transport: NativeTransport;
  now?: () => number;
  token?: string;
  captureEngine?: string;
  defaultSupports?: ComputerProviderCapabilities['supports'];
}

/**
 * Base implementation for platform providers speaking the unified JSON-line
 * native helper protocol. Handles request shaping, response normalization,
 * capabilities caching, and error mapping.
 */
export abstract class NativeBridgeProvider implements ComputerProvider {
  readonly platform: ComputerHostPlatform;
  provider: string;
  providerVersion: string;
  protected readonly transport: NativeTransport;
  protected readonly token?: string;
  protected readonly captureEngine?: string;
  protected readonly now: () => number;
  protected readonly defaultSupports?: ComputerProviderCapabilities['supports'];
  protected capabilitiesCache: ComputerProviderCapabilities | null = null;
  protected negotiatedProtocolVersion = NATIVE_PROTOCOL_VERSION;
  protected negotiatedProviderVersion?: string;
  private nextRequestId = 1;
  private readonly snapshotElementCache = new Map<string, Map<number, Record<string, unknown>>>();
  private lastElements: Map<number, Record<string, unknown>> | null = null;

  constructor(options: NativeBridgeProviderOptions) {
    this.platform = options.platform;
    this.provider = options.provider;
    this.providerVersion = options.providerVersion ?? '1.0.0';
    this.transport = options.transport;
    this.now = options.now ?? (() => Date.now());
    this.token = options.token;
    this.captureEngine = options.captureEngine;
    this.defaultSupports = options.defaultSupports;
  }

  protected allocateRequestId(): number {
    const id = this.nextRequestId++;
    if (this.nextRequestId > 0x7fffffff) this.nextRequestId = 1;
    return id;
  }

  protected async requestRaw(
    method: string,
    params: Record<string, unknown>,
    token: string | undefined = this.token,
  ): Promise<unknown> {
    const envelope = createNativeRequestEnvelope(this.allocateRequestId(), method, params, token);
    try {
      const raw = await this.transport(envelope);
      return unwrapNativeResponse(raw);
    } catch (error) {
      throw mapNativeError(error);
    }
  }

  async capabilities(): Promise<ComputerProviderCapabilities> {
    if (this.capabilitiesCache) {
      return this.capabilitiesCache;
    }
    const raw = await this.requestRaw('handshake', {});
    const record = isRecord(raw) ? raw : {};
    const nested = isRecord(record.capabilities) ? record.capabilities : record;
    const supportsSource =
      record.supports !== undefined
        ? record.supports
        : nested.supports !== undefined
          ? nested.supports
          : undefined;
    const supports = supportsSource !== undefined
      ? normalizeProviderSupports(supportsSource)
      : normalizeProviderSupports(
          this.defaultSupports ?? defaultCapabilitiesForPlatform(this.platform),
        );
    const protocolVersion = nested.protocolVersion ?? record.protocolVersion;
    if (typeof protocolVersion === 'number' && protocolVersion > 0) {
      this.negotiatedProtocolVersion = protocolVersion;
    }
    const providerVersion = nested.providerVersion ?? record.providerVersion;
    if (typeof providerVersion === 'string' && providerVersion) {
      this.negotiatedProviderVersion = providerVersion;
      this.providerVersion = providerVersion;
    }
    const providerName = nested.provider ?? record.provider;
    if (typeof providerName === 'string' && providerName.trim()) {
      this.provider = providerName.trim();
    }
    const normalized: ComputerProviderCapabilities = { supports };
    this.capabilitiesCache = normalized;
    return normalized;
  }

  private snapshotCacheKey(params: Record<string, unknown>): string {
    const app = typeof params.app === 'string' ? params.app.trim() : '';
    const windowId =
      typeof params.windowId === 'string' || typeof params.windowId === 'number'
        ? String(params.windowId)
        : '';
    const windowIndex =
      typeof params.windowIndex === 'number' ? String(params.windowIndex) : '';
    return `${app}\u0000${windowId}\u0000${windowIndex}`;
  }

  private storeSnapshotElements(params: Record<string, unknown>, raw: unknown): void {
    if (!isRecord(raw)) return;
    let snapshot: Record<string, unknown> | undefined;
    if (isRecord(raw.snapshot)) snapshot = raw.snapshot;
    else if (Array.isArray(raw.elements)) snapshot = raw;
    else if (isRecord(raw.snapshotResult) && isRecord(raw.snapshotResult.snapshot)) {
      snapshot = raw.snapshotResult.snapshot;
    }
    const elements = snapshot && Array.isArray(snapshot.elements) ? snapshot.elements : null;
    if (!elements) return;
    const map = new Map<number, Record<string, unknown>>();
    for (const element of elements) {
      if (!isRecord(element)) continue;
      const index = typeof element.index === 'number' ? element.index : undefined;
      if (index === undefined) continue;
      map.set(index, { ...element });
    }
    if (map.size === 0) return;
    const key = this.snapshotCacheKey(params);
    if (key) {
      this.snapshotElementCache.set(key, map);
      if (this.snapshotElementCache.size > 32) {
        const oldest = this.snapshotElementCache.keys().next().value;
        if (oldest !== undefined) this.snapshotElementCache.delete(oldest);
      }
    }
    const appKey = this.snapshotCacheKey({ app: params.app });
    if (appKey) this.snapshotElementCache.set(appKey, map);
    const snapshotApp = snapshot?.app;
    if (isRecord(snapshotApp) && typeof snapshotApp.name === 'string' && snapshotApp.name.trim()) {
      this.snapshotElementCache.set(this.snapshotCacheKey({ app: snapshotApp.name }), map);
    }
    this.lastElements = map;
  }

  private cachedElementsFor(params: Record<string, unknown>): Map<number, Record<string, unknown>> | null {
    const direct = this.snapshotElementCache.get(this.snapshotCacheKey(params));
    if (direct) return direct;
    const byApp = this.snapshotElementCache.get(this.snapshotCacheKey({ app: params.app }));
    if (byApp) return byApp;
    return this.lastElements;
  }

  private enrichElementParams(
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...params };
    const map = this.cachedElementsFor(params);
    if (map) {
      if (typeof params.elementIndex === 'number') {
        const element = map.get(params.elementIndex);
        if (element) copy.element = { ...element };
      }
      if (typeof params.fromElementIndex === 'number') {
        const element = map.get(params.fromElementIndex);
        if (element) copy.fromElement = { ...element };
      }
      if (typeof params.toElementIndex === 'number') {
        const element = map.get(params.toElementIndex);
        if (element) copy.toElement = { ...element };
      }
    }
    const isGetAppState =
      method === 'getAppState' || method === 'get_app_state' || method === 'snapshot';
    if (isGetAppState && typeof params.elementIndex === 'number' && map) {
      const root = map.get(params.elementIndex);
      if (root) copy.root = { ...root };
    }
    return copy;
  }

  async listApps(params: ComputerListAppsRequest): Promise<ComputerListAppsResponse> {
    const raw = await this.requestRaw('listApps', {
      ...(params.query ? { query: params.query } : {}),
      includeSystem: params.includeSystem === true,
    });
    const record = isRecord(raw) ? raw : {};
    const appsRaw = Array.isArray(record.apps)
      ? record.apps
      : Array.isArray(raw)
        ? raw
        : [];
    const apps = appsRaw
      .map((entry) => (isRecord(entry) ? entry : undefined))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
      .map((entry) => {
        const app = normalizeAppInfo(entry);
        if (!app) return null;
        const accessory = typeof entry.accessory === 'boolean' ? entry.accessory : null;
        return {
          ...app,
          accessory,
          isRunning: entry.isRunning !== false,
          lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null,
          useCount:
            typeof entry.useCount === 'number' && Number.isInteger(entry.useCount) && entry.useCount >= 0
              ? entry.useCount
              : null,
        };
      })
      .filter((app): app is NonNullable<typeof app> => app !== null);
    return {
      apps,
      ...(typeof record.capturedAt === 'number' ? { capturedAt: record.capturedAt } : { capturedAt: this.now() }),
    };
  }

  async listWindows(params: ComputerListWindowsRequest): Promise<ComputerListWindowsResponse> {
    const raw = await this.requestRaw('listWindows', {
      app: params.app,
      includeMinimized: params.includeMinimized !== false,
    });
    const record = isRecord(raw) ? raw : {};
    const app = normalizeAppInfo(record.app) ?? { name: params.app, bundleId: null, pid: 1 };
    const windowsRaw = Array.isArray(record.windows) ? record.windows : [];
    const windows: ComputerWindowListWindow[] = [];
    for (const [position, entry] of windowsRaw.entries()) {
      if (!isRecord(entry)) continue;
      const info = normalizeWindowInfo({ ...entry, index: entry.index ?? position });
      if (!info) continue;
      const appInfo = normalizeAppInfo(entry.app) ?? app;
      windows.push({
        ...info,
        index: typeof info.index === 'number' ? info.index : position,
        app: appInfo,
      });
    }
    return {
      app,
      windows,
      ...(typeof record.capturedAt === 'number' ? { capturedAt: record.capturedAt } : { capturedAt: this.now() }),
    };
  }

  async launchApp(params: ComputerLaunchAppRequest): Promise<ComputerLaunchAppResponse> {
    const raw = await this.requestRaw('launchApp', {
      app: params.app,
      activate: params.activate === true,
    });
    const record = isRecord(raw) ? raw : {};
    const app = normalizeAppInfo(record.app);
    if (!app) {
      const nested = isRecord(record.result) ? normalizeAppInfo(record.result.app) : null;
      if (!nested) throw new ComputerError('app_launch_failed', `Failed to launch "${params.app}"`);
      return {
        app: nested,
        launched: record.launched !== false,
        delivery: record.delivery === 'foreground' ? 'foreground' : 'background',
      };
    }
    return {
      app,
      launched: record.launched !== false,
      delivery: record.delivery === 'foreground' ? 'foreground' : 'background',
    };
  }

  async snapshot(params: Record<string, unknown>): Promise<ComputerSnapshotResult> {
    const enriched = this.enrichElementParams('getAppState', params);
    const raw = await this.requestRaw('getAppState', enriched);
    this.storeSnapshotElements(params, raw);
    const screenshotOptions = isRecord(params.screenshot)
      ? (params.screenshot as unknown as ComputerScreenshotOptions)
      : undefined;
    const result = normalizeNativeSnapshotResult(raw, {
      screenshotOptions,
      now: this.now,
      captureEngine: this.captureEngine,
    });
    const requestedRoot =
      typeof params.elementIndex === 'number' ? params.elementIndex : undefined;
    if (
      requestedRoot !== undefined &&
      result.snapshot.rootElementIndex === undefined &&
      this.platform !== 'darwin'
    ) {
      result.snapshot.rootElementIndex = requestedRoot;
    }
    return result;
  }

  async captureDisplay(params: Record<string, unknown>): Promise<ComputerScreenshot> {
    const requestParams: Record<string, unknown> = { ...params };
    if (!isRecord(requestParams.screenshot)) {
      requestParams.screenshot = {
        include: true,
        format: 'jpeg',
        includeData: true,
        ...(typeof params.maxEdge === 'number' ? { maxEdge: params.maxEdge } : {}),
        ...(typeof params.scale === 'number' ? { scale: params.scale } : {}),
      };
    }
    const raw = await this.requestRaw('captureDisplay', requestParams);
    const record = isRecord(raw) ? raw : {};
    const screenshotRaw = isRecord(record.screenshot) ? record.screenshot : record;
    const shot = normalizeScreenshotObject(screenshotRaw, {
      format:
        isRecord(requestParams.screenshot) &&
        (requestParams.screenshot as { format?: unknown }).format === 'jpeg'
          ? 'jpeg'
          : 'png',
      capturedAt: this.now(),
    });
    if (!shot) {
      const error =
        isRecord(record.error) && typeof record.error.message === 'string'
          ? record.error.message
          : 'Display capture returned no image';
      throw new ComputerError('screenshot_failed', error);
    }
    return shot;
  }

  async action(method: string, params: Record<string, unknown>): Promise<ComputerActionResult> {
    const startedAt = this.now();
    const enrichedParams = this.enrichElementParams(method, params);
    const raw = await this.requestRaw(method, enrichedParams);
    const screenshotOptions = isRecord(params.screenshot)
      ? (params.screenshot as unknown as ComputerScreenshotOptions)
      : undefined;
    const result = normalizeNativeActionResult(raw, method, enrichedParams, startedAt, this.now);
    if (screenshotOptions?.include === false) {
      const { screenshot: _dropped, ...rest } = result.snapshot;
      return {
        ...result,
        snapshot: {
          ...rest,
          screenshotStatus: { state: 'skipped', reason: 'no_screenshot_flag' },
        },
      };
    }
    return result;
  }

  async pointer(method: ComputerProviderPointerMethod, params: Record<string, unknown>): Promise<void> {
    await this.requestRaw(method, params);
  }

  getCapabilitiesSnapshot(): ComputerCapabilities | null {
    if (!this.capabilitiesCache) return null;
    return buildCapabilities({
      platform: this.platform,
      provider: this.provider,
      providerVersion: this.negotiatedProviderVersion ?? this.providerVersion,
      protocolVersion: this.negotiatedProtocolVersion,
      supports: this.capabilitiesCache.supports,
    });
  }

  abstract dispose(): Promise<void> | void;
}

export function isSupportedActionMethod(method: string): method is ComputerProviderActionMethod {
  return (
    method === 'click' ||
    method === 'performSecondaryAction' ||
    method === 'setValue' ||
    method === 'typeText' ||
    method === 'pressKey' ||
    method === 'hotkey' ||
    method === 'pasteText' ||
    method === 'scroll' ||
    method === 'drag'
  );
}

export { errorMessage };
