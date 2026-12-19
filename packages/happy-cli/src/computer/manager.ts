import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import {
  dirname as pathDirname,
  isAbsolute as pathIsAbsolute,
  join as pathJoin,
  relative as pathRelative,
  resolve as pathResolve,
} from 'node:path';
import { platform as osPlatform, tmpdir as osTmpdir } from 'node:os';
import { promisify } from 'node:util';
import { configuration } from '@/configuration';
import {
  COMPUTER_BATCH_DEFAULT_TIMEOUT_MS,
  COMPUTER_BATCH_MAX_TIMEOUT_MS,
  COMPUTER_CONTROL_ACTIONS,
  COMPUTER_WAIT_DEFAULT_TIMEOUT_MS,
  COMPUTER_WAIT_MAX_TIMEOUT_MS,
  ComputerControlRequestSchema,
  getComputerQualitySpec,
  type ComputerActionMetadata,
  type ComputerActionResult,
  type ComputerAppInfo,
  type ComputerBatchRequest,
  type ComputerBatchResponse,
  type ComputerBatchStep,
  type ComputerBatchStepResult,
  type ComputerBatchStopReason,
  type ComputerCapabilities,
  type ComputerControlError,
  type ComputerControlRequest,
  type ComputerControlResponse,
  type ComputerControlResult,
  type ComputerDirectStreamEndpoint,
  type ComputerDoctorRequest,
  type ComputerElementTarget,
  type ComputerErrorCode,
  type ComputerGetAppStateRequest,
  type ComputerHostPlatform,
  type ComputerListAppsRequest,
  type ComputerListWindowsRequest,
  type ComputerPermissionsRequest,
  type ComputerPermissionsResponse,
  type ComputerPressKeyRequest,
  type ComputerScreenshot,
  type ComputerScreenshotOptions,
  type ComputerSnapshot,
  type ComputerSnapshotResult,
  type ComputerStreamInputEvent,
  type ComputerStreamQualityPreset,
  type ComputerStreamTarget,
  type ComputerWaitRequest,
  type ComputerWaitResponse,
  type ComputerWindowInfo,
  type ComputerWindowListWindow,
} from 'happy-wire';
import { ComputerError, ComputerManagerError, ComputerSafetyError, errorMessage, toComputerControlError } from './errors';
import {
  assertComputerAppAllowed,
  assertComputerKeyComboAllowed,
  isBlockedApp,
  isPasswordLikeField,
  normalizeComputerModifiers,
  parsePidSelector,
  redactComputerTreeText,
  resolveComputerModifierKey,
  REDACTED_VALUE,
} from './safety';
import { ComputerTreeBaselines, joinComputerTreeText, parseComputerTreeText } from './treeDiff';
import {
  buildCapabilities,
  countTreeElements,
  detectImageDimensions,
  ensureSnapshotWindow,
  isRecord,
  normalizeProviderSupports,
  screenshotMimeType,
  type ComputerProvider,
  type ComputerProviderPointerMethod,
} from './provider';
import type {
  ComputerCaptureFrameFn,
  ComputerCaptureStreamHandle,
} from './captureStream';
import type {
  MacOSComputerProviderOptions,
  MacOSHelperEnsureOptions,
} from './macosProvider';
import type { WindowsComputerProviderOptions } from './windowsProvider';
import type { LinuxComputerProviderOptions } from './linuxProvider';
import type { ComputerDoctorOptions } from './doctor';
import type { ComputerOutboundStreamPacket, ComputerStreamInputCall } from './streamBridge';
import type { ComputerResolvedStreamContext } from './provider';
import type { NativeRequestEnvelope } from './nativeBridge';

export { ComputerManagerError, ComputerError, toComputerControlError };

export interface ComputerManagerOptions {
  machineId?: string;
  hostPlatform?: NodeJS.Platform;
  platform?: NodeJS.Platform | ComputerHostPlatform;
  provider?: ComputerProvider;
  createProvider?: () => ComputerProvider | Promise<ComputerProvider>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  getDirectStreamEndpoint?: () => ComputerDirectStreamEndpoint | undefined;
  treeBaselines?: ComputerTreeBaselines;
  waitPollIntervalMs?: number;
  screenshotCaptureEngine?: string;
  macosProviderOptions?: Partial<MacOSComputerProviderOptions>;
  windowsProviderOptions?: Partial<WindowsComputerProviderOptions>;
  linuxProviderOptions?: Partial<LinuxComputerProviderOptions>;
  doctorOptions?: Omit<ComputerDoctorOptions, 'provider' | 'platform' | 'now' | 'env'>;
  /** Force the JPEG fallback capture source even on macOS (useful for tests). */
  forceJpegStream?: boolean;
  /** Optional capture stream factory override (tests). */
  createCaptureStream?: typeof import('./captureStream').createComputerCaptureStream;
  /** Directories where screenshot savePath writes are permitted (defaults to cwd + happyHomeDir). */
  allowedSaveRoots?: string[];
}

export type ComputerControlSource = 'local' | 'peer';

function toNodePlatform(platform: NodeJS.Platform | ComputerHostPlatform | undefined): NodeJS.Platform {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') return platform;
  if (platform === 'unknown') return osPlatform();
  return osPlatform();
}

function toHostPlatform(platform: NodeJS.Platform): ComputerHostPlatform {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') return platform;
  return 'unknown';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function indexLineInfo(line: string): { depth: number; index: number; text: string } | null {
  const match = /^(\t*)(\d+)(?:\s+(.*))?$/u.exec(line);
  if (!match) return null;
  return {
    depth: match[1].length,
    index: Number(match[2]),
    text: match[3] ?? '',
  };
}

function isElementDisabledLine(
  line: string,
  info: { index: number; text: string },
  disabledIndexes?: number[],
): boolean {
  if (disabledIndexes?.includes(info.index)) return true;
  return /\(disabled\)/i.test(info.text) || /\bdisabled\b/i.test(info.text);
}

/**
 * Core desktop control manager dispatching all 17 `computer-control` actions.
 */
export class ComputerManager {
  private readonly machineId?: string;
  private readonly hostPlatform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly getDirectStreamEndpoint?: () => ComputerDirectStreamEndpoint | undefined;
  private readonly baselines: ComputerTreeBaselines;
  private readonly waitPollIntervalMs: number;
  private readonly options: ComputerManagerOptions;
  private providerInstance: ComputerProvider | null = null;
  private providerPromise: Promise<ComputerProvider> | null = null;
  private readonly appLocks = new Map<string, Promise<void>>();
  private readonly streamContexts = new Map<string, ComputerResolvedStreamContext>();
  private readonly captureHandles = new Map<string, ComputerCaptureStreamHandle>();
  private readonly heldStreamModifiers = new Map<string, Set<string>>();
  private disposed = false;

  constructor(options: ComputerManagerOptions = {}) {
    this.options = options;
    this.machineId = options.machineId?.trim() || undefined;
    this.providerInstance = options.provider ?? null;
    const explicit = options.hostPlatform ?? options.platform ?? options.provider?.platform;
    this.hostPlatform = toNodePlatform(explicit);
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? delay;
    this.getDirectStreamEndpoint = options.getDirectStreamEndpoint;
    this.baselines =
      options.treeBaselines ??
      new ComputerTreeBaselines({
        now: this.now,
      });
    this.waitPollIntervalMs = Math.max(1, options.waitPollIntervalMs ?? 250);
  }

  // ─── Provider & Locks ────────────────────────────────────────

  async getProvider(): Promise<ComputerProvider> {
    if (this.providerInstance) return this.providerInstance;
    if (this.providerPromise) return await this.providerPromise;
    const promise = this.createProvider().finally(() => {
      if (this.providerPromise === promise) this.providerPromise = null;
    });
    this.providerPromise = promise;
    const provider = await promise;
    this.providerInstance = provider;
    return provider;
  }

  private async createProvider(): Promise<ComputerProvider> {
    if (this.options.createProvider) {
      return await this.options.createProvider();
    }
    if (this.hostPlatform === 'darwin') {
      const { MacOSComputerProvider } = await import('./macosProvider');
      return new MacOSComputerProvider({
        platform: 'darwin',
        env: this.env,
        now: this.now,
        ...this.options.macosProviderOptions,
      });
    }
    if (this.hostPlatform === 'win32') {
      const { WindowsComputerProvider } = await import('./windowsProvider');
      return new WindowsComputerProvider({
        platform: 'win32',
        env: this.env,
        now: this.now,
        ...this.options.windowsProviderOptions,
      });
    }
    if (this.hostPlatform === 'linux') {
      const { LinuxComputerProvider } = await import('./linuxProvider');
      return new LinuxComputerProvider({
        platform: 'linux',
        env: this.env,
        now: this.now,
        ...this.options.linuxProviderOptions,
      });
    }
    throw new ComputerError(
      'provider_unavailable',
      `Computer use is not supported on platform "${this.hostPlatform}".`,
    );
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.appLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.appLocks.set(key, chained);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.appLocks.get(key) === chained) {
        this.appLocks.delete(key);
      }
    }
  }

  private async withActionLocks<T>(
    keys: string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const unique = Array.from(new Set(keys.filter((key) => key.length > 0))).sort();
    const run = async (position: number): Promise<T> => {
      if (position >= unique.length) {
        return await fn();
      }
      return await this.withLock(unique[position], () => run(position + 1));
    };
    return await run(0);
  }

  private appLockKeys(app: string, restoreWindow: boolean): string[] {
    const keys = [`app:${app.trim().toLowerCase()}`];
    if (restoreWindow) {
      keys.push('global:foreground');
    }
    return keys;
  }

  // ─── Unified Control Request Dispatcher ──────────────────────

  async handleControlRequest(
    rawRequest: unknown,
    options?: { source?: ComputerControlSource },
  ): Promise<ComputerControlResponse> {
    const parsed = ComputerControlRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      const error: ComputerControlError = {
        ok: false,
        code: 'invalid_argument',
        error: parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
          .join('; '),
      };
      return error;
    }

    try {
      const request = this.sanitizeControlRequest(parsed.data, options?.source ?? 'local');
      const result = await this.dispatch(request);
      return { ok: true, result } as ComputerControlResponse;
    } catch (error) {
      return toComputerControlError(error);
    }
  }

  private sanitizeControlRequest(
    request: ComputerControlRequest,
    source: ComputerControlSource,
  ): ComputerControlRequest {
    const params: Record<string, unknown> = { ...(request.params as Record<string, unknown>) };
    let changed = false;
    if (isRecord(params.screenshot)) {
      const screenshot = { ...params.screenshot };
      if (typeof screenshot.savePath === 'string') {
        const safePath = this.sanitizeSavePath(screenshot.savePath, source);
        if (safePath) {
          screenshot.savePath = safePath;
        } else {
          delete screenshot.savePath;
        }
        params.screenshot = screenshot;
        changed = true;
      }
    }
    if (typeof params.savePath === 'string') {
      const safePath = this.sanitizeSavePath(params.savePath, source);
      if (safePath) {
        params.savePath = safePath;
      } else {
        delete params.savePath;
      }
      changed = true;
    }
    return changed
      ? ({ ...request, params: params as ComputerControlRequest['params'] } as ComputerControlRequest)
      : request;
  }

  /**
   * Screenshot writes must stay under an explicit allow-list: the daemon working
   * directory, happyHomeDir or the system temp directory. Cross-machine peer RPC requests never get to write
   * files at all (their savePath is ignored).
   */
  private sanitizeSavePath(
    rawPath: string,
    source: ComputerControlSource = 'local',
  ): string | undefined {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return undefined;
    }
    if (source === 'peer') {
      return undefined;
    }
    if (trimmed.includes('\0')) {
      throw new ComputerManagerError('permission_denied', 'Screenshot savePath contains invalid characters.');
    }
    const resolved = pathResolve(trimmed);
    const roots = (
      this.options.allowedSaveRoots && this.options.allowedSaveRoots.length > 0
        ? this.options.allowedSaveRoots
        : [process.cwd(), configuration.happyHomeDir, osTmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp'])]
    ).map((root) => pathResolve(root));
    const allowed = roots.some((root) => {
      const relative = pathRelative(root, resolved);
      return relative === '' || (!relative.startsWith('..') && !pathIsAbsolute(relative));
    });
    if (!allowed) {
      throw new ComputerManagerError(
        'permission_denied',
        `Refusing to save screenshot outside the allowed directories (${roots.join(', ')}): ${rawPath}`,
      );
    }
    return resolved;
  }

  /**
   * Snapshots and actions skip the screenshot unless the caller opts in: the accessibility tree
   * (plus its diff) is what agents act on, and an unrequested capture costs encode time,
   * cross-machine bandwidth and, in JSON output, context tokens.
   */
  private sanitizeScreenshotOptions(
    screenshot: Partial<ComputerScreenshotOptions> | undefined,
  ): Partial<ComputerScreenshotOptions> {
    if (!screenshot) {
      return { include: false, format: 'png', includeData: false };
    }
    const copy = { ...screenshot };
    if (typeof copy.savePath === 'string') {
      const safePath = this.sanitizeSavePath(copy.savePath, 'local');
      if (safePath) {
        copy.savePath = safePath;
      } else {
        delete copy.savePath;
      }
    }
    return copy;
  }

  private async dispatch(request: ComputerControlRequest): Promise<ComputerControlResult> {
    switch (request.action) {
      case 'capabilities':
        return { action: 'capabilities', data: await this.capabilities() };
      case 'doctor':
        return { action: 'doctor', data: await this.doctor(request.params) };
      case 'permissions':
        return { action: 'permissions', data: await this.permissions(request.params) };
      case 'list-apps':
        return { action: 'list-apps', data: await this.listApps(request.params) };
      case 'list-windows':
        return { action: 'list-windows', data: await this.listWindows(request.params) };
      case 'launch-app':
        return { action: 'launch-app', data: await this.launchApp(request.params) };
      case 'get-app-state':
        return { action: 'get-app-state', data: await this.getAppState(request.params) };
      case 'click':
        return { action: 'click', data: await this.click(request.params) };
      case 'perform-secondary-action':
        return {
          action: 'perform-secondary-action',
          data: await this.performSecondaryAction(request.params),
        };
      case 'set-value':
        return { action: 'set-value', data: await this.setValue(request.params) };
      case 'type-text':
        return { action: 'type-text', data: await this.typeText(request.params) };
      case 'press-key':
        return { action: 'press-key', data: await this.pressKey(request.params) };
      case 'hotkey':
        return { action: 'hotkey', data: await this.hotkey(request.params) };
      case 'paste-text':
        return { action: 'paste-text', data: await this.pasteText(request.params) };
      case 'scroll':
        return { action: 'scroll', data: await this.scroll(request.params) };
      case 'drag':
        return { action: 'drag', data: await this.drag(request.params) };
      case 'wait':
        return { action: 'wait', data: await this.wait(request.params) };
      case 'screenshot':
        return { action: 'screenshot', data: await this.screenshot(request.params) };
      case 'batch':
        return { action: 'batch', data: await this.batch(request.params) };
    }
  }

  // ─── Capabilities & Doctor ───────────────────────────────────

  async capabilities(): Promise<ComputerCapabilities> {
    const provider = await this.getProvider();
    const providerCapabilities = await provider.capabilities();
    const supports = normalizeProviderSupports(providerCapabilities);
    const directStream = this.getDirectStreamEndpoint?.();
    const hostPlatform = toHostPlatform(this.hostPlatform);
    let streaming: ComputerCapabilities['streaming'];
    if (hostPlatform === 'darwin') {
      streaming = {
        h264: true,
        preferredEncoder: 'h264_videotoolbox',
      };
    } else if (hostPlatform === 'win32' || hostPlatform === 'linux') {
      try {
        const { probeComputerFfmpegCapabilities } = await import('./ffmpegCapture');
        const caps = await probeComputerFfmpegCapabilities({
          platform: hostPlatform,
          env: this.env,
        });
        streaming = {
          ffmpeg: caps.available,
          h264: caps.available && caps.preferredEncoder !== null,
          ...(caps.preferredEncoder ? { preferredEncoder: caps.preferredEncoder } : {}),
        };
      } catch {
        streaming = { ffmpeg: false, h264: false };
      }
    }
    return buildCapabilities({
      machineId: this.machineId,
      platform: hostPlatform,
      provider: provider.provider,
      providerVersion: provider.providerVersion,
      protocolVersion: 1,
      supports,
      checkedAt: this.now(),
      ...(directStream ? { directStream } : {}),
      ...(streaming ? { streaming } : {}),
    });
  }

  async doctor(_params: ComputerDoctorRequest = {}): Promise<
    Awaited<ReturnType<typeof import('./doctor').generateComputerDoctorReport>>
  > {
    const provider = await this.getProvider().catch(() => null);
    const { generateComputerDoctorReport } = await import('./doctor');
    return await generateComputerDoctorReport({
      ...(this.options.doctorOptions ?? {}),
      platform: this.hostPlatform,
      provider: provider ?? undefined,
      env: this.env,
      now: this.now,
    });
  }

  async permissions(
    params: ComputerPermissionsRequest = {},
  ): Promise<ComputerPermissionsResponse> {
    const provider = await this.getProvider();
    if (typeof provider.openPermissions === 'function') {
      return await provider.openPermissions({
        ...(params.permission ? { permission: params.permission } : {}),
        ...(params.locale ? { locale: params.locale } : {}),
      });
    }
    return {
      platform: toHostPlatform(this.hostPlatform),
      opened: false,
      alreadyGranted: false,
      supported: false,
      message: `Interactive permission setup is not supported by provider "${provider.provider}".`,
    };
  }

  // ─── Apps & Windows ──────────────────────────────────────────

  private assertAppAllowedSync(selector: string, appInfo?: ComputerAppInfo | null): void {
    if (appInfo) {
      assertComputerAppAllowed(appInfo, this.env);
      if (isBlockedApp(appInfo.name, appInfo, this.env)) {
        assertComputerAppAllowed(appInfo, this.env);
      }
    }
    assertComputerAppAllowed(selector, this.env);
  }

  /**
   * Validates an app selector before any desktop control action. Numeric / `pid:<n>`
   * selectors are resolved to the real running app record so a blocked sensitive app
   * cannot be reached by PID alone. Unresolvable PID selectors fail closed.
   */
  private appListingCache: { at: number; apps: ComputerAppInfo[] } | null = null;

  private async listAppsForSafety(): Promise<ComputerAppInfo[]> {
    const now = Date.now();
    if (this.appListingCache && now - this.appListingCache.at < 2_000) {
      return this.appListingCache.apps;
    }
    const provider = await this.getProvider();
    const listing = await provider.listApps({ includeSystem: true });
    const apps = listing.apps ?? [];
    this.appListingCache = { at: now, apps };
    return apps;
  }

  private async assertAppAllowed(selector: string, appInfo?: ComputerAppInfo | null): Promise<void> {
    this.assertAppAllowedSync(selector, appInfo);
    const pid = parsePidSelector(selector);
    if (pid === null) {
      // Name selectors may be localized ("钥匙串访问") or otherwise absent from the blocklist
      // while the bundle id is listed, so check every running app the selector could resolve to.
      const needle = selector.trim().toLowerCase();
      if (!needle) return;
      let apps: ComputerAppInfo[];
      try {
        apps = await this.listAppsForSafety();
      } catch {
        return; // The provider will fail the action itself; the name-only check already ran.
      }
      for (const app of apps) {
        if (app.name.toLowerCase() === needle || (app.bundleId ?? '').toLowerCase() === needle) {
          this.assertAppAllowedSync(selector, app);
          assertComputerAppAllowed(app, this.env);
        }
      }
      return;
    }
    let resolved: ComputerAppInfo | undefined;
    try {
      const apps = await this.listAppsForSafety();
      resolved = apps.find((app) => app.pid === pid);
    } catch (error) {
      throw new ComputerSafetyError(
        'app_blocked',
        `Could not resolve pid selector "${selector}" to an app (${errorMessage(error)}); refusing for safety.`,
        { details: { app: selector, pid } },
      );
    }
    if (!resolved) {
      throw new ComputerSafetyError(
        'app_blocked',
        `Could not resolve pid selector "${selector}" to a running app; refusing for safety.`,
        { details: { app: selector, pid } },
      );
    }
    this.assertAppAllowedSync(selector, resolved);
    assertComputerAppAllowed(resolved, this.env);
  }

  async listApps(params: ComputerListAppsRequest): Promise<{
    apps: Array<
      ComputerAppInfo & {
        accessory?: boolean | null;
        isRunning: boolean;
        lastUsedAt?: string | null;
        useCount?: number | null;
      }
    >;
    capturedAt?: number;
  }> {
    const provider = await this.getProvider();
    const response = await provider.listApps(params);
    const needle = params.query?.trim().toLowerCase();
    const apps = (response.apps ?? [])
      .filter((app) => !isBlockedApp(app.name, app, this.env))
      .filter((app) => {
        if (!needle) return true;
        return (
          app.name.toLowerCase().includes(needle) ||
          (app.bundleId ?? '').toLowerCase().includes(needle)
        );
      })
      .map((app) => ({
        name: app.name,
        bundleId: app.bundleId ?? null,
        pid: app.pid,
        accessory: app.accessory ?? null,
        isRunning: app.isRunning !== false,
        lastUsedAt: app.lastUsedAt ?? null,
        useCount: app.useCount ?? null,
      }));
    return {
      apps,
      ...(response.capturedAt !== undefined ? { capturedAt: response.capturedAt } : { capturedAt: this.now() }),
    };
  }

  async listWindows(params: ComputerListWindowsRequest): Promise<{
    app: ComputerAppInfo;
    windows: ComputerWindowListWindow[];
    capturedAt?: number;
  }> {
    await this.assertAppAllowed(params.app);
    const provider = await this.getProvider();
    const response = await provider.listWindows(params);
    if (response.app) {
      this.assertAppAllowedSync(params.app, response.app);
    }
    const windows = (response.windows ?? []).filter((window) => {
      if (params.includeMinimized === false && window.isMinimized === true) return false;
      return true;
    });
    return {
      app: response.app,
      windows,
      ...(response.capturedAt !== undefined ? { capturedAt: response.capturedAt } : { capturedAt: this.now() }),
    };
  }

  async launchApp(params: { app: string; activate?: boolean }) {
    await this.assertAppAllowed(params.app);
    const provider = await this.getProvider();
    const response = await provider.launchApp({
      app: params.app,
      activate: params.activate === true,
    });
    if (response.app) {
      this.assertAppAllowedSync(params.app, response.app);
    }
    return {
      app: response.app,
      launched: response.launched === true,
      delivery: response.delivery === 'foreground' ? ('foreground' as const) : ('background' as const),
    };
  }

  // ─── Snapshots & Tree Post-processing ────────────────────────

  private fallbackSnapshotContext(
    snapshot: ComputerSnapshot,
    params: Record<string, unknown>,
  ): ComputerSnapshot {
    const app =
      snapshot.app ??
      (typeof params.app === 'string'
        ? { name: params.app, bundleId: null, pid: 1 }
        : undefined);
    return ensureSnapshotWindow(snapshot, {
      ...(app ? { app } : {}),
      ...(typeof params.windowId === 'string' || typeof params.windowId === 'number'
        ? { window: { title: app?.name ?? '', width: 0, height: 0, id: String(params.windowId) } }
        : {}),
    });
  }

  private redactSnapshotSecrets(snapshot: ComputerSnapshot): ComputerSnapshot {
    const next: ComputerSnapshot = {
      ...snapshot,
      treeText: redactComputerTreeText(snapshot.treeText),
    };
    if (
      next.focusedElement &&
      (isPasswordLikeField(JSON.stringify(next.focusedElement)) ||
        /password|passcode|secure|secret/i.test(
          `${next.focusedElement.role ?? ''} ${next.focusedElement.label ?? ''}`,
        ))
    ) {
      next.focusedElement = {
        ...next.focusedElement,
        ...(next.focusedElement.value !== undefined ? { value: REDACTED_VALUE } : {}),
        ...(next.focusedElement.text !== undefined ? { text: REDACTED_VALUE } : {}),
      };
    }
    return next;
  }

  private applySubtreeFilter(snapshot: ComputerSnapshot, elementIndex: number): ComputerSnapshot {
    if (snapshot.rootElementIndex === elementIndex) {
      return snapshot;
    }
    const parsed = parseComputerTreeText(snapshot.treeText);
    const position = parsed.elements.findIndex((element) => element.index === elementIndex);
    if (position === -1) {
      throw new ComputerManagerError(
        'element_not_found',
        `element ${elementIndex} was not found in the current snapshot`,
      );
    }
    const root = parsed.elements[position];
    const body: string[] = [...root.lines];
    let included = 1;
    for (let index = position + 1; index < parsed.elements.length; index += 1) {
      const element = parsed.elements[index];
      if (element.depth <= root.depth) break;
      body.push(...element.lines);
      included += 1;
    }
    const header = [...parsed.header];
    const notice = `Showing element ${elementIndex} and its descendants.`;
    if (!header.some((line) => line.trim() === notice)) {
      header.push(notice);
    }
    return {
      ...snapshot,
      treeText: joinComputerTreeText(header, body, parsed.footer),
      rootElementIndex: elementIndex,
      elementCount: included,
    };
  }

  private applyQueryFilter(snapshot: ComputerSnapshot, query: string): ComputerSnapshot {
    const needle = query.trim().toLowerCase();
    if (!needle) return snapshot;
    const parsed = parseComputerTreeText(snapshot.treeText);
    const included = new Set<number>();
    for (let position = 0; position < parsed.elements.length; position += 1) {
      const element = parsed.elements[position];
      if (element.lines.some((line) => line.toLowerCase().includes(needle))) {
        included.add(element.index);
        // Include ancestors by walking backwards through depth stack.
        let depth = element.depth;
        for (let ancestorPos = position - 1; ancestorPos >= 0 && depth > 0; ancestorPos -= 1) {
          const ancestor = parsed.elements[ancestorPos];
          if (ancestor.depth < depth) {
            included.add(ancestor.index);
            depth = ancestor.depth;
          }
        }
      }
    }
    if (included.size === 0) {
      return {
        ...snapshot,
        treeText: joinComputerTreeText(
          parsed.header,
          [`No elements matched query "${query}".`],
          parsed.footer,
        ),
        elementCount: 0,
      };
    }
    const body: string[] = [];
    let count = 0;
    for (const element of parsed.elements) {
      if (included.has(element.index)) {
        body.push(...element.lines);
        count += 1;
      }
    }
    return {
      ...snapshot,
      treeText: joinComputerTreeText(parsed.header, body, parsed.footer),
      elementCount: count,
    };
  }

  private applyTreeLimits(
    snapshot: ComputerSnapshot,
    maxElements?: number,
    maxDepth?: number,
  ): ComputerSnapshot {
    if (maxElements === undefined && maxDepth === undefined) return snapshot;
    const parsed = parseComputerTreeText(snapshot.treeText);
    const body: string[] = [];
    let count = 0;
    let truncated = false;
    let maxDepthReached = false;
    for (const element of parsed.elements) {
      if (maxElements !== undefined && count >= maxElements) {
        truncated = true;
        break;
      }
      if (maxDepth !== undefined && element.depth + 1 > maxDepth) {
        truncated = true;
        maxDepthReached = true;
        continue;
      }
      body.push(...element.lines);
      count += 1;
    }
    const truncation = {
      truncated: snapshot.truncation?.truncated === true || truncated,
      ...(maxElements !== undefined
        ? { maxNodes: maxElements }
        : snapshot.truncation?.maxNodes !== undefined
          ? { maxNodes: snapshot.truncation.maxNodes }
          : {}),
      ...(maxDepth !== undefined
        ? { maxDepth }
        : snapshot.truncation?.maxDepth !== undefined
          ? { maxDepth: snapshot.truncation.maxDepth }
          : {}),
      ...(maxDepthReached || snapshot.truncation?.maxDepthReached === true
        ? { maxDepthReached: true }
        : {}),
    };
    return {
      ...snapshot,
      treeText: joinComputerTreeText(parsed.header, body, parsed.footer),
      elementCount: count,
      truncation,
    };
  }

  private async prepareSnapshotScreenshot(
    snapshot: ComputerSnapshot,
    screenshotOptions: Partial<ComputerScreenshotOptions> | undefined,
    defaultInclude: boolean,
  ): Promise<ComputerSnapshot> {
    const now = this.now();
    const include = screenshotOptions?.include ?? defaultInclude;
    const format = screenshotOptions?.format ?? 'png';
    const includeData = screenshotOptions?.includeData ?? true;
    const capturedAt = snapshot.capturedAt ?? now;
    let screenshot = snapshot.screenshot ?? undefined;
    let status = snapshot.screenshotStatus;

    if (!include) {
      screenshot = undefined;
      status = { state: 'skipped', reason: 'not_requested' };
    } else if (screenshot) {
      const normalizedFormat = screenshot.format ?? format;
      let next: ComputerScreenshot = {
        ...screenshot,
        format: normalizedFormat,
        mimeType: screenshot.mimeType ?? screenshotMimeType(normalizedFormat),
        scale: screenshot.scale && screenshot.scale > 0 ? screenshot.scale : 1,
        capturedAt: screenshot.capturedAt ?? capturedAt,
        windowId:
          screenshot.windowId !== undefined
            ? screenshot.windowId
            : snapshot.window.id !== undefined && snapshot.window.id !== null
              ? String(snapshot.window.id)
              : null,
      };
      if (next.dataBase64) {
        const bytes = Buffer.from(next.dataBase64, 'base64');
        if (next.byteLength === undefined) next.byteLength = bytes.length;
        if (screenshotOptions?.savePath) {
          const safeSavePath = this.sanitizeSavePath(screenshotOptions.savePath, 'local');
          if (!safeSavePath) {
            throw new ComputerManagerError(
              'permission_denied',
              'Refusing to write a screenshot without an allowed savePath.',
            );
          }
          try {
            await mkdir(pathDirname(safeSavePath), { recursive: true });
            await writeFile(safeSavePath, bytes);
          } catch (error) {
            throw new ComputerManagerError(
              'screenshot_failed',
              `Failed to save screenshot to "${safeSavePath}": ${errorMessage(error)}`,
            );
          }
          next.path = safeSavePath;
          next.byteLength = bytes.length;
        }
      } else if (screenshotOptions?.savePath && !screenshot.path) {
        // No bytes available to save locally.
        throw new ComputerManagerError(
          'screenshot_failed',
          'Screenshot response did not include image data to save.',
        );
      }
      if (!includeData) {
        delete next.dataBase64;
        next.dataOmitted = true;
      }
      screenshot = next;
      status = {
        state: 'captured',
        metadata: {
          ...(screenshot.engine ? { engine: screenshot.engine } : {}),
          windowId: screenshot.windowId ?? null,
        },
      };
    } else if (!status) {
      status = {
        state: 'failed',
        code: 'screenshot_failed',
        message:
          'Screenshot capture returned no image. Grant Screen Recording permission, or drop --screenshot to inspect accessibility state only.',
      };
    }

    return {
      ...snapshot,
      capturedAt,
      elementCount: snapshot.elementCount ?? countTreeElements(snapshot.treeText),
      focusedElement: snapshot.focusedElement ?? null,
      ...(screenshot ? { screenshot } : { screenshot: undefined }),
      screenshotStatus: status,
    };
  }

  private async buildSnapshotResult(
    provider: ComputerProvider,
    rawResult: ComputerSnapshotResult | ComputerSnapshot,
    params: Record<string, unknown>,
    options: {
      diff: boolean;
      screenshotOptions?: Partial<ComputerScreenshotOptions>;
      defaultScreenshotInclude?: boolean;
      applyFilters?: boolean;
    },
  ): Promise<ComputerSnapshotResult> {
    const rawSnapshot =
      'snapshot' in rawResult && rawResult.snapshot ? rawResult.snapshot : (rawResult as ComputerSnapshot);
    let snapshot = this.fallbackSnapshotContext(rawSnapshot, params);
    snapshot = this.redactSnapshotSecrets(snapshot);

    if (options.applyFilters) {
      const elementIndexParam = params.elementIndex;
      if (typeof elementIndexParam === 'number') {
        snapshot = this.applySubtreeFilter(snapshot, elementIndexParam);
      }
      if (typeof params.query === 'string' && params.query.trim()) {
        snapshot = this.applyQueryFilter(snapshot, params.query);
      }
      if (typeof params.maxElements === 'number' || typeof params.maxDepth === 'number') {
        snapshot = this.applyTreeLimits(
          snapshot,
          typeof params.maxElements === 'number' ? params.maxElements : undefined,
          typeof params.maxDepth === 'number' ? params.maxDepth : undefined,
        );
      }
    }

    if (options.diff) {
      const filtered =
        typeof params.elementIndex === 'number' ||
        (typeof params.query === 'string' && params.query.trim().length > 0) ||
        typeof params.maxElements === 'number' ||
        typeof params.maxDepth === 'number';
      if (!filtered) {
        const diffParams = {
          ...params,
          fullTree: params.fullTree === true,
        };
        snapshot = this.baselines.apply(diffParams, { snapshot }).snapshot;
      }
    }

    snapshot = await this.prepareSnapshotScreenshot(
      snapshot,
      options.screenshotOptions,
      options.defaultScreenshotInclude ?? false,
    );
    return { snapshot };
  }

  async getAppState(params: ComputerGetAppStateRequest): Promise<ComputerSnapshotResult> {
    await this.assertAppAllowed(params.app);
    const provider = await this.getProvider();
    const screenshotOptions = this.sanitizeScreenshotOptions(params.screenshot);
    const safeParams = {
      ...params,
      ...(screenshotOptions ? { screenshot: screenshotOptions } : {}),
    };
    return await this.withActionLocks([`app:${params.app.trim().toLowerCase()}`], async () => {
      const raw = await provider.snapshot({ ...safeParams });
      return await this.buildSnapshotResult(
        provider,
        raw,
        safeParams as unknown as Record<string, unknown>,
        {
          diff: true,
          screenshotOptions,
          defaultScreenshotInclude: false,
          applyFilters: true,
        },
      );
    });
  }

  // ─── Actions ─────────────────────────────────────────────────

  private defaultActionMetadata(
    method: string,
    params: Record<string, unknown>,
    snapshot: ComputerSnapshot,
    durationMs: number,
  ): ComputerActionMetadata {
    const path =
      method === 'pasteText'
        ? 'clipboard'
        : method === 'setValue' || method === 'performSecondaryAction'
          ? 'accessibility'
          : 'synthetic';
    const actionNameMap: Record<string, string> = {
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
    const restoreWindow = params.restoreWindow === true;
    return {
      path,
      actionName: actionNameMap[method] ?? method,
      fallbackReason: null,
      targetWindowId:
        snapshot.window.id !== undefined && snapshot.window.id !== null
          ? String(snapshot.window.id)
          : null,
      targetWindowIndex:
        typeof snapshot.window.index === 'number' ? snapshot.window.index : null,
      delivery: restoreWindow ? 'foreground' : 'background',
      verification:
        path === 'accessibility'
          ? { state: 'unverified', reason: 'accessibility_action_unasserted' }
          : { state: 'unverified', reason: 'synthetic_input' },
      durationMs: Math.max(0, Math.floor(durationMs)),
    };
  }

  private normalizeActionMetadata(
    method: string,
    params: Record<string, unknown>,
    snapshot: ComputerSnapshot,
    rawAction: ComputerActionMetadata | undefined,
    durationMs: number,
  ): ComputerActionMetadata {
    const defaults = this.defaultActionMetadata(method, params, snapshot, durationMs);
    if (!rawAction) return defaults;
    return {
      ...defaults,
      ...rawAction,
      // Preserve provider-supplied read-back verification verbatim.
      verification: rawAction.verification ?? defaults.verification,
      targetWindowId:
        rawAction.targetWindowId !== undefined
          ? rawAction.targetWindowId
          : defaults.targetWindowId,
      targetWindowIndex:
        rawAction.targetWindowIndex !== undefined
          ? rawAction.targetWindowIndex
          : defaults.targetWindowIndex,
      delivery: rawAction.delivery ?? defaults.delivery,
      durationMs: rawAction.durationMs ?? defaults.durationMs,
    };
  }

  private async performProviderAction(
    method: string,
    params: Record<string, unknown>,
    options: {
      checkApp?: string;
      restoreWindow?: boolean;
      screenshotOptions?: Partial<ComputerScreenshotOptions>;
      skipLock?: boolean;
    },
  ): Promise<ComputerActionResult> {
    const appSelector =
      options.checkApp ??
      (typeof params.app === 'string' ? params.app : '');
    if (appSelector) {
      await this.assertAppAllowed(appSelector);
    }
    const screenshotOptions = this.sanitizeScreenshotOptions(
      options.screenshotOptions ??
        (isRecord(params.screenshot)
          ? (params.screenshot as Partial<ComputerScreenshotOptions>)
          : undefined),
    );
    const safeParams = {
      ...params,
      ...(screenshotOptions ? { screenshot: screenshotOptions } : {}),
    };
    params = safeParams;
    const provider = await this.getProvider();
    const startedAt = this.now();
    const run = async (): Promise<ComputerActionResult> => {
      const raw = await provider.action(method, { ...params });
      const started = startedAt;
      const durationMs = Math.max(0, this.now() - started);
      const rawRecord = isRecord(raw) ? (raw as Record<string, unknown>) : {};
      const rawSnapshot =
        rawRecord.snapshot && isRecord(rawRecord.snapshot)
          ? (rawRecord.snapshot as unknown as ComputerSnapshot)
          : (rawRecord as unknown as ComputerSnapshot);
      const snapshotResult = await this.buildSnapshotResult(provider, rawSnapshot, params, {
        diff: false,
        screenshotOptions,
        defaultScreenshotInclude: false,
        applyFilters: false,
      });
      let action = rawRecord.action as ComputerActionMetadata | undefined;
      if (action && typeof action === 'object') {
        action = {
          ...action,
          ...(action.targetWindowId !== undefined && action.targetWindowId !== null
            ? { targetWindowId: String(action.targetWindowId) }
            : {}),
        };
      }
      const normalizedAction = this.normalizeActionMetadata(
        method,
        params,
        snapshotResult.snapshot,
        action,
        durationMs,
      );
      if (params.restoreWindow === true && normalizedAction.delivery === undefined) {
        normalizedAction.delivery = 'foreground';
      }
      return { snapshot: snapshotResult.snapshot, action: normalizedAction };
    };
    if (options.skipLock) {
      return await run();
    }
    const lockKeys = this.appLockKeys(
      appSelector || (typeof params.windowId === 'string' ? `window:${params.windowId}` : 'desktop'),
      options.restoreWindow === true || params.restoreWindow === true,
    );
    return await this.withActionLocks(lockKeys, run);
  }

  async click(params: Record<string, unknown>): Promise<ComputerActionResult> {
    return await this.performProviderAction('click', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async performSecondaryAction(params: Record<string, unknown>): Promise<ComputerActionResult> {
    return await this.performProviderAction('performSecondaryAction', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async setValue(params: Record<string, unknown>): Promise<ComputerActionResult> {
    return await this.performProviderAction('setValue', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async typeText(params: Record<string, unknown>): Promise<ComputerActionResult> {
    return await this.performProviderAction('typeText', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async pressKey(params: Partial<ComputerPressKeyRequest> & Record<string, unknown>): Promise<ComputerActionResult> {
    const key = typeof params.key === 'string' ? params.key : '';
    assertComputerKeyComboAllowed(
      {
        allowSystemShortcut: params.allowSystemShortcut === true,
        platform: this.hostPlatform,
      },
      key,
      this.hostPlatform,
    );
    return await this.performProviderAction('pressKey', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async hotkey(params: Record<string, unknown>): Promise<ComputerActionResult> {
    const keys = Array.isArray(params.keys)
      ? params.keys.filter((key): key is string => typeof key === 'string')
      : typeof params.key === 'string'
        ? [params.key]
        : [];
    assertComputerKeyComboAllowed(
      {
        allowSystemShortcut: params.allowSystemShortcut === true,
        platform: this.hostPlatform,
      },
      keys,
      this.hostPlatform,
    );
    return await this.performProviderAction('hotkey', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async pasteText(params: Record<string, unknown>): Promise<ComputerActionResult> {
    return await this.performProviderAction('pasteText', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async scroll(params: Record<string, unknown>): Promise<ComputerActionResult> {
    return await this.performProviderAction('scroll', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  async drag(params: Record<string, unknown>): Promise<ComputerActionResult> {
    return await this.performProviderAction('drag', params, {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: params.screenshot as Partial<ComputerScreenshotOptions> | undefined,
    });
  }

  // ─── Wait ────────────────────────────────────────────────────

  async wait(params: ComputerWaitRequest): Promise<ComputerWaitResponse> {
    await this.assertAppAllowed(params.app);
    const provider = await this.getProvider();
    const timeoutMs = Math.min(
      COMPUTER_WAIT_MAX_TIMEOUT_MS,
      Math.max(1, params.timeoutMs ?? COMPUTER_WAIT_DEFAULT_TIMEOUT_MS),
    );
    const start = Date.now();
    const deadline = start + timeoutMs;
    const wantedText = params.text;
    const wantedEnabled = params.enabled;
    const wantedTitle = params.windowTitle;
    const screenshotOptions = this.sanitizeScreenshotOptions(params.screenshot);

    const evaluate = async (): Promise<{
      matched: NonNullable<ComputerWaitResponse['matched']>;
      snapshot?: ComputerSnapshot;
      windows?: ComputerWindowListWindow[];
    } | null> => {
      let matchedWindow: ComputerWindowListWindow | undefined;
      let windowsList: ComputerWindowListWindow[] | undefined;
      if (wantedTitle) {
        const list = await provider.listWindows({
          app: params.app,
          includeMinimized: true,
        });
        windowsList = list.windows ?? [];
        const needle = wantedTitle.toLowerCase();
        matchedWindow = windowsList.find((window) =>
          (window.title ?? '').toLowerCase().includes(needle),
        );
        if (!matchedWindow) return null;
      }

      if (!wantedText && !wantedEnabled) {
        return {
          matched: {
            ...(wantedTitle ? { window: matchedWindow } : {}),
          },
          ...(windowsList ? { windows: windowsList } : {}),
        };
      }

      const pollParams: Record<string, unknown> = {
        app: params.app,
        ...(params.windowId ? { windowId: params.windowId } : {}),
        ...(params.windowIndex !== undefined ? { windowIndex: params.windowIndex } : {}),
        ...(matchedWindow?.id ? { windowId: String(matchedWindow.id) } : {}),
        screenshot:
          screenshotOptions ??
          ({ include: false, format: 'png', includeData: true } as ComputerScreenshotOptions),
      };
      const raw = await provider.snapshot(pollParams);
      const built = await this.buildSnapshotResult(provider, raw, pollParams, {
        diff: false,
        screenshotOptions:
          screenshotOptions ??
          ({ include: false, format: 'png', includeData: true } as ComputerScreenshotOptions),
        defaultScreenshotInclude: false,
        applyFilters: false,
      });
      const snapshot = built.snapshot;
      const treeText = snapshot.treeText ?? '';
      const disabledIndexes = snapshot.disabledElementIndexes ?? [];
      const lines = treeText.split('\n');
      const elementLines = lines
        .map((line) => ({ line, info: indexLineInfo(line) }))
        .filter(
          (entry): entry is { line: string; info: { depth: number; index: number; text: string } } =>
            entry.info !== null,
        );
      let textMatched = !wantedText;
      let enabledMatched = !wantedEnabled;
      if (wantedText) {
        const needle = wantedText.toLowerCase();
        textMatched = elementLines.some(({ info }) => info.text.toLowerCase().includes(needle));
      }
      if (wantedEnabled) {
        const needle = wantedEnabled.toLowerCase();
        enabledMatched = elementLines.some(
          ({ info }) =>
            info.text.toLowerCase().includes(needle) &&
            !isElementDisabledLine('', info, disabledIndexes),
        );
      }
      if (!textMatched || !enabledMatched) {
        return null;
      }
      return {
        matched: {
          ...(wantedText ? { text: wantedText } : {}),
          ...(wantedEnabled ? { enabled: wantedEnabled } : {}),
          ...(matchedWindow ? { window: matchedWindow } : {}),
        },
        snapshot,
        ...(windowsList ? { windows: windowsList } : {}),
      };
    };

    const describeCriteria = (): string => {
      const parts: string[] = [];
      if (wantedText) parts.push(`text "${wantedText}"`);
      if (wantedEnabled) parts.push(`enabled element "${wantedEnabled}"`);
      if (wantedTitle) parts.push(`window title "${wantedTitle}"`);
      return parts.join(', ') || 'condition';
    };

    for (;;) {
      const outcome = await evaluate();
      if (outcome) {
        return {
          ...(outcome.snapshot ? { snapshot: outcome.snapshot } : {}),
          ...(outcome.windows ? { windows: outcome.windows } : {}),
          matched: outcome.matched,
          waitedMs: Math.max(0, Math.floor(Date.now() - start)),
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ComputerManagerError(
          'wait_timeout',
          `Timed out after ${timeoutMs}ms waiting for ${describeCriteria()} in app "${params.app}".`,
          { details: { timeoutMs, app: params.app } },
        );
      }
      await this.sleepFn(Math.min(this.waitPollIntervalMs, Math.max(1, remaining)));
    }
  }

  // ─── Batch ───────────────────────────────────────────────────

  private async executeBatchStepUnlocked(
    step: ComputerBatchStep,
    remainingMs: number,
  ): Promise<{ snapshot?: ComputerSnapshot; action?: ComputerActionMetadata }> {
    const noShot: ComputerScreenshotOptions = { include: false, format: 'png', includeData: false };
    const params = step.params as Record<string, unknown>;
    const sharedOptions = {
      checkApp: typeof params.app === 'string' ? params.app : undefined,
      restoreWindow: params.restoreWindow === true,
      screenshotOptions: noShot,
      skipLock: true,
    };

    switch (step.action) {
      case 'click':
        return await this.performProviderAction('click', params, sharedOptions);
      case 'perform-secondary-action':
        return await this.performProviderAction('performSecondaryAction', params, {
          ...sharedOptions,
          restoreWindow: false,
        });
      case 'set-value':
        return await this.performProviderAction('setValue', params, {
          ...sharedOptions,
          restoreWindow: false,
        });
      case 'type-text':
        return await this.performProviderAction('typeText', params, sharedOptions);
      case 'press-key': {
        const key = typeof params.key === 'string' ? params.key : '';
        assertComputerKeyComboAllowed(
          {
            allowSystemShortcut: params.allowSystemShortcut === true,
            platform: this.hostPlatform,
          },
          key,
          this.hostPlatform,
        );
        return await this.performProviderAction('pressKey', params, sharedOptions);
      }
      case 'hotkey': {
        const keys = Array.isArray(params.keys)
          ? params.keys.filter((key): key is string => typeof key === 'string')
          : typeof params.key === 'string'
            ? [params.key]
            : [];
        assertComputerKeyComboAllowed(
          {
            allowSystemShortcut: params.allowSystemShortcut === true,
            platform: this.hostPlatform,
          },
          keys,
          this.hostPlatform,
        );
        return await this.performProviderAction('hotkey', params, sharedOptions);
      }
      case 'paste-text':
        return await this.performProviderAction('pasteText', params, sharedOptions);
      case 'scroll':
        return await this.performProviderAction('scroll', params, sharedOptions);
      case 'drag':
        return await this.performProviderAction('drag', params, sharedOptions);
      case 'wait': {
        const stepTimeout = Math.min(
          COMPUTER_WAIT_MAX_TIMEOUT_MS,
          Math.max(1, step.params.timeoutMs ?? COMPUTER_WAIT_DEFAULT_TIMEOUT_MS),
        );
        const clampedTimeout = Math.max(1, Math.min(stepTimeout, remainingMs));
        const res = await this.wait({
          ...step.params,
          timeoutMs: clampedTimeout,
          screenshot: noShot,
        });
        return { snapshot: res.snapshot };
      }
    }
  }

  async batch(params: ComputerBatchRequest): Promise<ComputerBatchResponse> {
    const targetApp = params.app.trim();
    const targetAppLower = targetApp.toLowerCase();
    await this.assertAppAllowed(targetApp);

    for (let i = 0; i < params.steps.length; i += 1) {
      const stepApp = (params.steps[i]!.params as { app?: string }).app?.trim();
      if (stepApp && stepApp.toLowerCase() !== targetAppLower) {
        throw new ComputerManagerError(
          'invalid_argument',
          `Batch step ${i + 1} targets "${stepApp}", which does not match batch app "${targetApp}".`,
        );
      }
    }

    const stopOnUnverified = params.stopOnUnverified !== false;
    const timeoutMs = Math.min(
      COMPUTER_BATCH_MAX_TIMEOUT_MS,
      Math.max(1, params.timeoutMs ?? COMPUTER_BATCH_DEFAULT_TIMEOUT_MS),
    );
    const finalScreenshotOptions = this.sanitizeScreenshotOptions(params.screenshot);
    const anyRestoreWindow = params.steps.some(
      (step) => (step.params as { restoreWindow?: boolean }).restoreWindow === true,
    );
    const batchStartedAt = this.now();
    const lockKeys = this.appLockKeys(targetApp, anyRestoreWindow);
    const UNVERIFIED_STOP_REASONS = new Set([
      'suspected_noop',
      'text_mismatch',
      'focus_not_text_field',
      'scroll_direction_mismatch',
    ]);

    return await this.withActionLocks(lockKeys, async () => {
      const results: ComputerBatchStepResult[] = [];
      let completedSteps = 0;
      let stoppedAt: number | undefined;
      let stoppedReason: ComputerBatchStopReason | undefined;
      let lastSnapshot: ComputerSnapshot | undefined;

      for (let i = 0; i < params.steps.length; i += 1) {
        const step = params.steps[i]!;
        const elapsed = Math.max(0, this.now() - batchStartedAt);
        const remainingMs = timeoutMs - elapsed;
        if (remainingMs <= 0) {
          stoppedAt = i;
          stoppedReason = 'timeout';
          results.push({
            index: i,
            action: step.action,
            ok: false,
            durationMs: 0,
            errorCode: 'action_timeout',
            error: `Batch timed out after ${timeoutMs}ms before step ${i + 1}.`,
            stoppedReason: 'timeout',
          });
          break;
        }

        const stepStartedAt = this.now();
        try {
          const outcome = await this.executeBatchStepUnlocked(step, remainingMs);
          const stepDurationMs = Math.max(0, this.now() - stepStartedAt);
          if (outcome.snapshot) {
            lastSnapshot = outcome.snapshot;
          }
          const verification = outcome.action?.verification;
          const shouldStopUnverified =
            stopOnUnverified &&
            verification?.state === 'unverified' &&
            UNVERIFIED_STOP_REASONS.has(verification.reason);

          completedSteps += 1;
          results.push({
            index: i,
            action: step.action,
            ok: !shouldStopUnverified,
            durationMs: stepDurationMs,
            ...(outcome.action?.delivery ? { delivery: outcome.action.delivery } : {}),
            ...(outcome.action?.path ? { path: outcome.action.path } : {}),
            ...(verification ? { verification } : {}),
            ...(shouldStopUnverified ? { stoppedReason: 'unverified' as const } : {}),
          });

          if (shouldStopUnverified) {
            stoppedAt = i;
            stoppedReason = 'unverified';
            break;
          }
        } catch (error) {
          const stepDurationMs = Math.max(0, this.now() - stepStartedAt);
          const mapped = toComputerControlError(error);
          stoppedAt = i;
          stoppedReason = mapped.code === 'action_timeout' || mapped.code === 'wait_timeout' ? 'timeout' : 'error';
          results.push({
            index: i,
            action: step.action,
            ok: false,
            durationMs: stepDurationMs,
            errorCode: mapped.code,
            error: mapped.error,
            stoppedReason,
          });
          break;
        }
      }

      const provider = await this.getProvider();
      let finalSnapshot: ComputerSnapshot | undefined;
      if (finalScreenshotOptions?.include === true) {
        const snapParams: Record<string, unknown> = {
          app: targetApp,
          ...(params.windowId ? { windowId: params.windowId } : {}),
          ...(params.windowIndex !== undefined ? { windowIndex: params.windowIndex } : {}),
          screenshot: finalScreenshotOptions,
        };
        const raw = await provider.snapshot(snapParams);
        finalSnapshot = (
          await this.buildSnapshotResult(provider, raw, snapParams, {
            diff: true,
            screenshotOptions: finalScreenshotOptions,
            defaultScreenshotInclude: false,
            applyFilters: false,
          })
        ).snapshot;
      } else if (lastSnapshot) {
        const diffParams: Record<string, unknown> = {
          app: targetApp,
          ...(params.windowId ? { windowId: params.windowId } : {}),
          ...(params.windowIndex !== undefined ? { windowIndex: params.windowIndex } : {}),
        };
        finalSnapshot = (
          await this.buildSnapshotResult(provider, lastSnapshot, diffParams, {
            diff: true,
            screenshotOptions: finalScreenshotOptions,
            defaultScreenshotInclude: false,
            applyFilters: false,
          })
        ).snapshot;
      }

      return {
        ok: stoppedReason === undefined,
        completedSteps,
        totalSteps: params.steps.length,
        ...(stoppedAt !== undefined ? { stoppedAt } : {}),
        ...(stoppedReason !== undefined ? { stoppedReason } : {}),
        durationMs: Math.max(0, this.now() - batchStartedAt),
        steps: results,
        ...(finalSnapshot ? { snapshot: finalSnapshot } : {}),
      };
    });
  }

  // ─── Screenshot ──────────────────────────────────────────────

  async screenshot(params: Record<string, unknown>): Promise<ComputerScreenshot> {
    const app = typeof params.app === 'string' ? params.app : '';
    const trimmedApp = app.trim();
    const lowerApp = trimmedApp.toLowerCase();
    const isDisplayTarget =
      lowerApp === 'display' || lowerApp === 'display:primary' || lowerApp.startsWith('display:');
    const displayId = lowerApp.startsWith('display:')
      ? trimmedApp.slice('display:'.length).trim() || undefined
      : undefined;
    if (app && !isDisplayTarget) await this.assertAppAllowed(app);
    const provider = await this.getProvider();
    const savePath =
      typeof params.savePath === 'string'
        ? this.sanitizeSavePath(params.savePath, 'local')
        : undefined;
    params = {
      ...params,
      ...(savePath ? { savePath } : { savePath: undefined }),
    };
    const format = params.format === 'jpeg' ? 'jpeg' : 'png';
    const includeData = params.includeData !== false;
    const screenshotOptions: ComputerScreenshotOptions = {
      include: true,
      format,
      includeData,
      ...(typeof params.scale === 'number' ? { scale: params.scale } : {}),
      ...(typeof params.maxEdge === 'number' ? { maxEdge: params.maxEdge } : {}),
      ...(savePath ? { savePath } : {}),
    };
    const lockKeys = this.appLockKeys(app || 'desktop', false);
    return await this.withActionLocks(lockKeys, async () => {
      if (isDisplayTarget) {
        return await this.captureDisplayScreenshot(provider, {
          displayId: displayId && displayId.toLowerCase() !== 'primary' ? displayId : undefined,
          format,
          includeData,
          savePath,
        });
      }
      let rawSnapshot: unknown;
      const maybeScreenshotFn = (provider as unknown as {
        screenshot?: (p: Record<string, unknown>) => Promise<unknown> | unknown;
      }).screenshot;
      if (typeof maybeScreenshotFn === 'function') {
        const direct = await maybeScreenshotFn.call(provider, {
          ...params,
          screenshot: screenshotOptions,
        });
        if (
          isRecord(direct) &&
          direct.snapshot === undefined &&
          typeof direct.width === 'number' &&
          typeof direct.height === 'number' &&
          typeof direct.treeText !== 'string'
        ) {
          rawSnapshot = { snapshot: { ...params, screenshot: direct } };
        } else if (isRecord(direct) && isRecord(direct.snapshot)) {
          rawSnapshot = direct;
        } else {
          rawSnapshot = direct;
        }
      } else {
        rawSnapshot = await provider.snapshot({
          ...params,
          screenshot: screenshotOptions,
        });
      }
      let snapshotInput: Partial<ComputerSnapshot>;
      if (isRecord(rawSnapshot) && isRecord(rawSnapshot.snapshot)) {
        snapshotInput = rawSnapshot.snapshot as unknown as Partial<ComputerSnapshot>;
      } else if (
        isRecord(rawSnapshot) &&
        typeof rawSnapshot.width === 'number' &&
        typeof rawSnapshot.height === 'number' &&
        typeof rawSnapshot.treeText !== 'string'
      ) {
        const raw = rawSnapshot as unknown as ComputerScreenshot;
        snapshotInput = {
          window: { title: app || 'Screenshot', width: raw.width, height: raw.height },
          treeText: '',
          elementCount: 0,
          focusedElement: null,
          screenshot: raw,
        };
      } else {
        snapshotInput = (rawSnapshot ?? {}) as Partial<ComputerSnapshot>;
      }
      let snapshot = this.fallbackSnapshotContext(
        snapshotInput as ComputerSnapshot,
        params,
      );
      snapshot = this.redactSnapshotSecrets(snapshot);
      const prepared = await this.prepareSnapshotScreenshot(snapshot, screenshotOptions, true);
      const shot = prepared.screenshot;
      if (!shot) {
        throw new ComputerManagerError(
          'screenshot_failed',
          prepared.screenshotStatus?.state === 'failed'
            ? prepared.screenshotStatus.message
            : 'Screenshot capture returned no image.',
        );
      }
      if (savePath && !shot.path) {
        shot.path = savePath;
      }
      return shot;
    });
  }

  private async captureDisplayScreenshot(
    provider: ComputerProvider,
    options: {
      displayId?: string;
      format: 'png' | 'jpeg';
      includeData: boolean;
      savePath?: string;
    },
  ): Promise<ComputerScreenshot> {
    const { displayId, format, includeData, savePath } = options;
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const maybeCaptureDisplay = (provider as unknown as {
      captureDisplay?: (p: Record<string, unknown>) => Promise<unknown> | unknown;
    }).captureDisplay;
    const hostPlatform = osPlatform();
    if (typeof maybeCaptureDisplay === 'function' && hostPlatform !== 'darwin') {
      const raw = await maybeCaptureDisplay.call(provider, {
        ...(displayId ? { displayId } : {}),
        format,
      });
      if (isRecord(raw) && typeof raw.dataBase64 === 'string' && raw.dataBase64.length > 0) {
        const buf = Buffer.from(raw.dataBase64, 'base64');
        const dims = detectImageDimensions(buf);
        const width = typeof raw.width === 'number' && raw.width > 0 ? Math.round(raw.width) : dims?.width ?? 1;
        const height = typeof raw.height === 'number' && raw.height > 0 ? Math.round(raw.height) : dims?.height ?? 1;
        if (savePath) {
          await mkdir(pathDirname(savePath), { recursive: true });
          await writeFile(savePath, buf);
        }
        return {
          format,
          mimeType,
          width,
          height,
          scale: 1,
          ...(includeData ? { dataBase64: raw.dataBase64 } : {}),
          ...(savePath ? { path: savePath } : {}),
          capturedAt: Date.now(),
        };
      }
    }

    if (hostPlatform === 'darwin') {
      const ext = format === 'jpeg' ? 'jpg' : 'png';
      const tmpPath = pathJoin(osTmpdir(), `happy-computer-display-${randomUUID()}.${ext}`);
      const args = ['-x', '-t', ext];
      if (displayId && /^\d+$/.test(displayId)) {
        args.push('-D', displayId);
      }
      args.push(tmpPath);
      try {
        await promisify(execFile)('screencapture', args, { timeout: 15_000 });
        const buf = await readFile(tmpPath);
        if (buf.length === 0) {
          throw new ComputerManagerError('screenshot_failed', 'Display screenshot returned an empty image.');
        }
        const dims = detectImageDimensions(buf);
        if (savePath) {
          await mkdir(pathDirname(savePath), { recursive: true });
          await writeFile(savePath, buf);
        }
        return {
          format,
          mimeType,
          width: dims?.width ?? 1,
          height: dims?.height ?? 1,
          scale: 1,
          ...(includeData ? { dataBase64: buf.toString('base64') } : {}),
          ...(savePath ? { path: savePath } : {}),
          capturedAt: Date.now(),
        };
      } catch (err) {
        if (err instanceof ComputerError) {
          throw err;
        }
        throw new ComputerManagerError(
          'screenshot_failed',
          `Display screenshot failed: ${errorMessage(err)}`,
        );
      } finally {
        await unlink(tmpPath).catch(() => {});
      }
    }

    throw new ComputerManagerError(
      'unsupported_capability',
      `Full-display screenshot is not supported on ${hostPlatform}.`,
    );
  }

  // ─── Realtime Stream Capture & Input ─────────────────────────

  async resolveStreamContext(
    target: ComputerStreamTarget,
    targetKey: string,
    quality: ComputerStreamQualityPreset = 'smooth',
  ): Promise<ComputerResolvedStreamContext> {
    const existing = this.streamContexts.get(targetKey);
    if (existing) return existing;
    const provider = await this.getProvider();
    let app: ComputerAppInfo | undefined;
    let window: ComputerWindowInfo | undefined;
    let width = 1920;
    let height = 1080;
    let scale = 1;
    if (target.kind === 'window') {
      await this.assertAppAllowed(target.app);
      const listed = await provider.listWindows({ app: target.app, includeMinimized: true });
      if (listed.app) {
        this.assertAppAllowedSync(target.app, listed.app);
      }
      let chosen: ComputerWindowListWindow | undefined;
      if (target.windowId) {
        chosen = listed.windows.find(
          (candidate) =>
            candidate.id !== undefined &&
            candidate.id !== null &&
            String(candidate.id) === target.windowId,
        );
      } else if (typeof target.windowIndex === 'number') {
        chosen = listed.windows.find((candidate) => candidate.index === target.windowIndex);
      } else {
        chosen = listed.windows.find((candidate) => candidate.isMinimized !== true) ?? listed.windows[0];
      }
      if (!chosen) {
        throw new ComputerManagerError(
          'window_not_found',
          `No matching window found for app "${target.app}"${
            target.windowId ? ` (windowId ${target.windowId})` : ''
          }.`,
        );
      }
      app = listed.app ?? chosen.app;
      window = {
        title: chosen.title,
        width: chosen.width,
        height: chosen.height,
        ...(chosen.id !== undefined && chosen.id !== null ? { id: String(chosen.id) } : {}),
        ...(typeof chosen.index === 'number' ? { index: chosen.index } : {}),
        ...(typeof chosen.x === 'number' ? { x: chosen.x } : {}),
        ...(typeof chosen.y === 'number' ? { y: chosen.y } : {}),
        ...(typeof chosen.isMinimized === 'boolean' ? { isMinimized: chosen.isMinimized } : {}),
        ...(typeof chosen.screenIndex === 'number' ? { screenIndex: chosen.screenIndex } : {}),
      };
      width = chosen.width > 0 ? Math.round(chosen.width) : 1920;
      height = chosen.height > 0 ? Math.round(chosen.height) : 1080;
    } else {
      const displaysFn = (provider as unknown as {
        listDisplays?: () => Promise<unknown> | unknown;
      }).listDisplays;
      if (typeof displaysFn === 'function') {
        try {
          const displays = await displaysFn.call(provider);
          if (Array.isArray(displays)) {
            const display = displays.find((entry) => {
              if (!isRecord(entry)) return false;
              if (!target.displayId) return entry.isPrimary === true || entry.primary === true;
              return String(entry.id) === target.displayId;
            }) ?? displays[0];
            if (isRecord(display)) {
              if (typeof display.width === 'number' && display.width > 0) width = Math.round(display.width);
              if (typeof display.height === 'number' && display.height > 0) height = Math.round(display.height);
              if (typeof display.scale === 'number' && display.scale > 0) scale = display.scale;
            }
          }
        } catch {
          // Display enumeration is best effort; fall back to defaults.
        }
      }
    }
    const context: ComputerResolvedStreamContext = {
      targetKey,
      target,
      quality,
      ...(app ? { app } : {}),
      ...(window ? { window } : {}),
      width,
      height,
      scale,
    };
    this.streamContexts.set(targetKey, context);
    return context;
  }

  getStreamContext(targetKey: string): ComputerResolvedStreamContext | undefined {
    return this.streamContexts.get(targetKey);
  }

  updateStreamContextMeta(
    targetKey: string,
    meta: { width: number; height: number; scale: number },
  ): void {
    const context = this.streamContexts.get(targetKey);
    if (!context) return;
    if (meta.scale > 0) {
      context.scale = meta.scale;
    }
    if (meta.width > 0 && meta.height > 0) {
      const divisor = meta.scale > 0 ? meta.scale : 1;
      const pointWidth = Math.round(meta.width / divisor);
      const pointHeight = Math.round(meta.height / divisor);
      if (pointWidth > 0 && pointHeight > 0) {
        context.width = pointWidth;
        context.height = pointHeight;
      }
    }
  }

  async createCaptureStream(params: {
    target: ComputerStreamTarget;
    targetKey: string;
    quality: ComputerStreamQualityPreset;
  }): Promise<ComputerCaptureStreamHandle> {
    const context = await this.resolveStreamContext(params.target, params.targetKey, params.quality);
    context.quality = params.quality;
    const provider = await this.getProvider();
    const existing = this.captureHandles.get(params.targetKey);
    if (existing) {
      try {
        const stopped = existing.stop();
        if (isPromiseLike(stopped)) void Promise.resolve(stopped).catch(() => {});
      } catch {
        // Ignore.
      }
      this.captureHandles.delete(params.targetKey);
    }

    let captureFrame: ComputerCaptureFrameFn | undefined;
    if (this.hostPlatform !== 'darwin' || this.options.forceJpegStream === true) {
      captureFrame = async (request) => {
        const screenshotOptions = {
          include: true,
          format: 'jpeg' as const,
          includeData: true,
          ...(request.spec.maxSize > 0 ? { maxEdge: request.spec.maxSize } : {}),
        };
        const appName = context.app?.name ?? (params.target.kind === 'window' ? params.target.app : undefined);
        const screenshotRequest = {
          ...screenshotOptions,
          maxEdge: request.spec.maxSize > 0 ? request.spec.maxSize : undefined,
        };
        if (params.target.kind === 'display' && provider.captureDisplay) {
          const shot = await provider.captureDisplay({
            ...(params.target.displayId ? { displayId: params.target.displayId } : {}),
            screenshot: screenshotRequest,
            screenshotJpegQuality: request.spec.jpegQuality,
            jpegQuality: request.spec.jpegQuality,
          });
          if (!shot.dataBase64) return null;
          return {
            data: Buffer.from(shot.dataBase64, 'base64'),
            width: shot.width,
            height: shot.height,
            scale: shot.scale,
            timestampMs: shot.capturedAt ?? this.now(),
          };
        }
        const snapshotParams: Record<string, unknown> = {
          ...(appName ? { app: appName } : {}),
          ...(context.window?.id !== undefined && context.window.id !== null
            ? { windowId: String(context.window.id) }
            : {}),
          screenshot: screenshotRequest,
          screenshotJpegQuality: request.spec.jpegQuality,
          jpegQuality: request.spec.jpegQuality,
        };
        const raw = await provider.snapshot(snapshotParams);
        const shot = raw.snapshot?.screenshot;
        if (!shot?.dataBase64) return null;
        return {
          data: Buffer.from(shot.dataBase64, 'base64'),
          width: shot.width,
          height: shot.height,
          scale: shot.scale,
          timestampMs: raw.snapshot.capturedAt,
        };
      };
    }

    const getBinaryPath =
      this.hostPlatform === 'darwin' && this.options.forceJpegStream !== true
        ? async () => {
            const helper = provider as unknown as { ensureBinary?: () => Promise<string> };
            if (typeof helper.ensureBinary === 'function') {
              return await helper.ensureBinary();
            }
            const { ensureMacOSComputerBinary } = await import('./macosProvider');
            return await ensureMacOSComputerBinary({
              platform: 'darwin',
              env: this.env,
              now: this.now,
              ...((this.options.macosProviderOptions ?? {}) as MacOSHelperEnsureOptions),
            });
          }
        : undefined;

    const macTarget =
      this.hostPlatform === 'darwin' && this.options.forceJpegStream !== true
        ? params.target.kind === 'window'
          ? {
              kind: 'window' as const,
              app: params.target.app,
              ...(context.window?.id !== undefined && context.window.id !== null
                ? { windowId: String(context.window.id) }
                : params.target.windowId
                  ? { windowId: params.target.windowId }
                  : {}),
            }
          : {
              kind: 'display' as const,
              ...(params.target.displayId ? { displayId: params.target.displayId } : {}),
            }
        : params.target;

    const factory =
      this.options.createCaptureStream ??
      (await import('./captureStream')).createComputerCaptureStream;
    const handle = factory({
      platform: this.hostPlatform,
      target: macTarget,
      targetKey: params.targetKey,
      quality: params.quality,
      ...(context.window?.id !== undefined && context.window.id !== null
        ? { windowId: String(context.window.id) }
        : params.target.kind === 'window' && params.target.windowId
          ? { windowId: params.target.windowId }
          : {}),
      ...(context.app?.name ? { app: context.app.name } : {}),
      env: this.env,
      now: this.now,
      provider,
      ...(captureFrame ? { captureFrame } : {}),
      ...(getBinaryPath ? { getBinaryPath } : {}),
      forceJpeg: this.options.forceJpegStream === true,
    });
    handle.onEvent((event) => {
      if (event.type === 'meta') {
        this.updateStreamContextMeta(params.targetKey, {
          width: event.width,
          height: event.height,
          scale: event.scale,
        });
      } else if (event.type === 'frame' && event.codec === 'h264') {
        if (
          typeof event.width === 'number' &&
          typeof event.height === 'number' &&
          typeof event.scale === 'number'
        ) {
          this.updateStreamContextMeta(params.targetKey, {
            width: event.width,
            height: event.height,
            scale: event.scale,
          });
        }
      } else if (event.type === 'frame' && event.codec === 'jpeg') {
        this.updateStreamContextMeta(params.targetKey, {
          width: event.width,
          height: event.height,
          scale: event.scale,
        });
      } else if (event.type === 'end') {
        if (this.captureHandles.get(params.targetKey) === handle) {
          this.captureHandles.delete(params.targetKey);
        }
      }
    });
    this.captureHandles.set(params.targetKey, handle);
    return handle;
  }

  async executeStreamInput(call: ComputerStreamInputCall): Promise<void> {
    const { context, target, method } = call;
    const appName =
      (typeof call.params.app === 'string' ? call.params.app : undefined) ??
      context.app?.name ??
      (target.kind === 'window' ? target.app : undefined);
    if (appName) {
      await this.assertAppAllowed(appName);
    }

    // Track held modifiers per target so physical key-down sequences cannot silently bypass
    // blocked system shortcut guardrails unless the interactive viewer explicitly sets
    // `allowSystemShortcut: true`.
    const platform = this.hostPlatform;
    const held = this.heldStreamModifiers.get(call.targetKey) ?? new Set<string>();
    const rawEvent = call.rawEvent;
    if (rawEvent && rawEvent.kind === 'release-keys') {
      this.heldStreamModifiers.delete(call.targetKey);
    }
    const allowSystemShortcut = Boolean(
      rawEvent &&
        (rawEvent.kind === 'key' || rawEvent.kind === 'hotkey') &&
        rawEvent.allowSystemShortcut === true,
    );

    if (rawEvent && rawEvent.kind === 'key') {
      const action = rawEvent.action ?? 'press';
      const eventModifiers = normalizeComputerModifiers(rawEvent.modifiers, platform);
      const modifierKey = resolveComputerModifierKey(rawEvent.key, platform);
      if (action === 'down') {
        if (modifierKey) {
          held.add(modifierKey);
          for (const modifier of eventModifiers) held.add(modifier);
          this.heldStreamModifiers.set(call.targetKey, held);
        } else {
          const combo = [...new Set([...held, ...eventModifiers, rawEvent.key])];
          assertComputerKeyComboAllowed(
            { allowSystemShortcut, platform },
            combo,
            platform,
          );
        }
      } else if (action === 'up') {
        if (modifierKey) {
          held.delete(modifierKey);
          for (const modifier of eventModifiers) held.delete(modifier);
          if (held.size === 0) {
            this.heldStreamModifiers.delete(call.targetKey);
          }
        }
      } else if (!modifierKey) {
        const combo = [...new Set([...held, ...eventModifiers, rawEvent.key])];
        assertComputerKeyComboAllowed(
          { allowSystemShortcut, platform },
          combo,
          platform,
        );
      }
    }

    const heldModifiers = [...held];
    if (method === 'pressKey' && typeof call.params.key === 'string') {
      assertComputerKeyComboAllowed(
        { allowSystemShortcut, platform },
        [...new Set([...heldModifiers, call.params.key])],
        platform,
      );
    }
    if (method === 'hotkey') {
      const keys = Array.isArray(call.params.keys)
        ? call.params.keys.filter((key): key is string => typeof key === 'string')
        : [];
      assertComputerKeyComboAllowed(
        { allowSystemShortcut, platform },
        [...new Set([...heldModifiers, ...keys])],
        platform,
      );
    }

    const provider = await this.getProvider();
    const restoreWindow = call.params.restoreWindow === true;
    const lockKeys = this.appLockKeys(
      appName ?? `window:${String(context.window?.id ?? call.targetKey)}`,
      restoreWindow,
    );

    await this.withActionLocks(lockKeys, async () => {
      if (target.kind === 'display' && call.rawEvent) {
        await provider.action('displayInput', {
          event: call.rawEvent,
          ...(target.displayId ? { displayId: target.displayId } : {}),
        });
        return;
      }
      if (rawEvent && rawEvent.kind === 'release-keys') {
        return;
      }
      if (provider.streamInput) {
        await provider.streamInput({
          targetKey: call.targetKey,
          target,
          ...(context.app ? { app: context.app } : appName ? { app: { name: appName, bundleId: null, pid: 1 } } : {}),
          ...(context.window ? { window: context.window } : {}),
          event: call.rawEvent,
          width: context.width,
          height: context.height,
        });
        return;
      }
      if (
        (method === 'mouseMove' || method === 'mouseDown' || method === 'mouseUp') &&
        provider.pointer
      ) {
        try {
          await provider.pointer(method as ComputerProviderPointerMethod, call.params);
        } catch (error) {
          if (
            method === 'mouseMove' &&
            error instanceof ComputerError &&
            (error.code === 'action_not_supported' ||
              error.code === 'unsupported_capability' ||
              error.code === 'accessibility_error')
          ) {
            return;
          }
          throw error;
        }
        return;
      }
      // Standard provider action path. `keyDown` / `keyUp` are forwarded to the
      // native helper as stream-specific methods; providers may support them via
      // the generic action transport or `streamInput`.
      try {
        await provider.action(method, call.params);
      } catch (error) {
        if (
          (method === 'mouseMove' || method === 'mouseDown' || method === 'mouseUp') &&
          error instanceof ComputerError &&
          (error.code === 'action_not_supported' ||
            error.code === 'unsupported_capability' ||
            error.code === 'accessibility_error')
        ) {
          return;
        }
        throw error;
      }
    });
  }

  async listCaptureStreams(): Promise<ComputerStreamChannelSummary[]> {
    const result: ComputerStreamChannelSummary[] = [];
    for (const [targetKey, handle] of this.captureHandles) {
      result.push({
        targetKey,
        codec: handle.codec,
        quality: handle.getQuality(),
        captureEngine: handle.captureEngine,
        running: handle.isRunning ? handle.isRunning() : undefined,
      });
    }
    return result;
  }

  resetStreamInputState(targetKey: string): void {
    this.heldStreamModifiers.delete(targetKey);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.heldStreamModifiers.clear();
    const handles = Array.from(this.captureHandles.values());
    this.captureHandles.clear();
    for (const handle of handles) {
      try {
        const stopped = handle.stop();
        if (isPromiseLike(stopped)) await Promise.resolve(stopped);
      } catch {
        // Ignore capture teardown errors.
      }
    }
    this.streamContexts.clear();
    this.baselines.clear();
    if (this.providerInstance) {
      const provider = this.providerInstance;
      this.providerInstance = null;
      try {
        if (provider.dispose) {
          const result = provider.dispose();
          if (isPromiseLike(result)) await Promise.resolve(result);
        }
      } catch {
        // Ignore provider teardown errors.
      }
    }
  }
}

export interface ComputerStreamChannelSummary {
  targetKey: string;
  codec: 'h264' | 'jpeg';
  quality: ComputerStreamQualityPreset;
  captureEngine: string;
  running?: boolean;
}

// Keep exports referenced for consumers that import action lists / types from manager.
export { COMPUTER_CONTROL_ACTIONS, getComputerQualitySpec };
export type {
  ComputerElementTarget,
  ComputerOutboundStreamPacket,
  NativeRequestEnvelope,
};
