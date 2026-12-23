import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeComputerStreamTargetKey, type ComputerStreamTarget } from 'happy-wire';
import { ComputerError } from './errors';
import {
  NativeBridgeProvider,
  createNativeRequestEnvelope,
  mapNativeError,
  type NativeRequestEnvelope,
} from './nativeBridge';
import {
  buildMacOSHelperInfoPlist,
  computeMacOSHelperSourceHash,
  ensureMacOSApplicationsShortcut,
  ensureMacOSComputerBinary,
  ensureStableSigningIdentity,
  MACOS_HELPER_APP_NAME,
  MACOS_HELPER_BUNDLE_NAME,
  MACOS_HELPER_CODE_IDENTIFIER,
  MACOS_HELPER_PKG_INFO,
  MACOS_NO_PERMISSION_PROMPT_ENV,
  MACOS_PERMISSION_PROMPT_COOLDOWN_MS,
  MacOSComputerProvider,
  maybePromptForMissingPermission,
  parseKeychainSearchList,
  parseSigningIdentityHash,
  resetMacOSPermissionPromptCooldown,
  shouldRefreshHelperSignature,
  hashSourceDirectory,
  probeMacOSComputerHelper,
  resolveMacOSHelperPaths,
  signMacOSHelperBinary,
} from './macosProvider';
import { configuration } from '@/configuration';
import { WindowsComputerProvider, runWindowsOperation } from './windowsProvider';
import { LinuxComputerProvider, runLinuxOperation } from './linuxProvider';
import type { ComputerProcessRunner } from './process';
import { parseJpegDimensions, parsePngDimensions } from './provider';

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(20);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[18] = 0xff;
  buf[19] = 0xd9;
  return buf;
}

class TestBridgeProvider extends NativeBridgeProvider {
  constructor(transport: (request: NativeRequestEnvelope) => Promise<unknown>) {
    super({
      platform: 'linux',
      provider: 'test-helper',
      providerVersion: '9.9.9',
      transport,
      now: () => 1_700_000_000_000,
      captureEngine: 'x11',
    });
  }
  disposed = false;
  dispose(): void {
    this.disposed = true;
  }
}

describe('native bridge provider', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('shapes native envelopes with both method/tool/params and flattened bridge fields', () => {
    const envelope = createNativeRequestEnvelope(
      7,
      'click',
      {
        app: 'Safari',
        elementIndex: 3,
        clickCount: 2,
        modifiers: ['Cmd', 'Shift'],
        mouseButton: 'right',
        screenshot: { include: false, format: 'jpeg' },
      },
      'tok',
    );
    expect(envelope).toMatchObject({
      id: 7,
      requestId: 7,
      method: 'click',
      tool: 'click',
      token: 'tok',
      app: 'Safari',
      elementIndex: 3,
      element: { index: 3 },
      click_count: 2,
      modifiers: 'Cmd+Shift',
      mouse_button: 'right',
      noScreenshot: true,
      screenshotFormat: 'jpeg',
    });
    expect(envelope.params).toMatchObject({ app: 'Safari', click_count: 2 });

    const state = createNativeRequestEnvelope(8, 'getAppState', { app: 'Safari', elementIndex: 2 });
    expect(state).toMatchObject({
      tool: 'get_app_state',
      method: 'getAppState',
      rootElementIndex: 2,
      root: { index: 2 },
    });
    const hotkey = createNativeRequestEnvelope(9, 'hotkey', { app: 'Safari', keys: ['Cmd', 'P'] });
    expect(hotkey.key).toBe('Cmd+P');
  });

  it('maps native capability, app/window, launch, snapshot, and action responses', async () => {
    const snapshotPayload = (id: string) => ({
      app: { name: 'Safari', bundleIdentifier: 'com.apple.Safari', pid: 55 },
      windowTitle: 'Example',
      windowId: 42,
      windowIndex: 0,
      windowBounds: { x: 1, y: 2, width: 800, height: 600 },
      screenshotBase64: makePng(800, 600).toString('base64'),
      screenshotFormat: 'png',
      screenshotWidth: 800,
      screenshotHeight: 600,
      screenshotScale: 1,
      treeLines: ['0 Window "Example"', '\t1 Button "OK"'],
      focusedElementId: 1,
      elements: [
        { index: 0, controlType: 'Window', name: 'Example' },
        { index: 1, controlType: 'Button', name: 'OK', isDisabled: true },
      ],
      snapshotId: id,
    });
    const transport = vi.fn(async (request: NativeRequestEnvelope): Promise<unknown> => {
      switch (request.tool) {
        case 'handshake':
          return {
            ok: true,
            result: { protocolVersion: 1, providerVersion: '2.0.0', supports: { actions: { click: true, scroll: false } } },
          };
        case 'list_apps':
          return {
            apps: [
              { name: 'Safari', bundleIdentifier: 'com.apple.Safari', pid: 55 },
              { name: 'Bad', pid: 0 },
            ],
            capturedAt: 123,
          };
        case 'list_windows':
          return {
            app: { name: 'Safari', bundleIdentifier: 'com.apple.Safari', pid: 55 },
            windows: [{ id: 42, index: 0, title: 'Example', x: 1, y: 2, width: 800, height: 600, app: { name: 'Safari', pid: 55 } }],
          };
        case 'launch_app':
          return {
            ok: true,
            result: {
              app: { name: 'Safari', bundleIdentifier: 'com.apple.Safari', pid: 55 },
              launched: true,
              delivery: 'foreground',
            },
          };
        case 'get_app_state':
          return { ok: true, snapshot: snapshotPayload('snap-bridge') };
        case 'click':
          return {
            snapshot: snapshotPayload('snap-action'),
            action: {
              path: 'synthetic',
              delivery: 'foreground',
              verification: { state: 'verified', property: 'value' },
            },
          };
        case 'error_case':
          return { ok: false, error: { code: 'app_not_found', message: 'No such app' } };
        default:
          return { ok: false, error: 'unexpected tool' };
      }
    });
    const provider = new TestBridgeProvider(transport);
    const caps = await provider.capabilities();
    expect(caps.supports.actions.click).toBe(true);
    expect(caps.supports.actions.scroll).toBe(false); // explicit false is preserved
    expect(caps.supports.actions.drag).toBe(false); // missing capability defaults to false
    expect(provider.getCapabilitiesSnapshot()).toMatchObject({
      provider: 'test-helper',
      providerVersion: '2.0.0',
      platform: 'linux',
    });

    const apps = await provider.listApps({ includeSystem: false });
    expect(apps.apps).toHaveLength(1);
    expect(apps.apps[0]).toMatchObject({
      name: 'Safari',
      bundleId: 'com.apple.Safari',
      pid: 55,
      isRunning: true,
      accessory: null,
    });
    expect(apps.capturedAt).toBe(123);

    const windows = await provider.listWindows({ app: 'Safari', includeMinimized: true });
    expect(windows.windows[0]).toMatchObject({
      id: '42',
      index: 0,
      title: 'Example',
      width: 800,
      height: 600,
    });

    const launch = await provider.launchApp({ app: 'Safari', activate: true });
    expect(launch).toMatchObject({ launched: true, delivery: 'foreground' });

    const snapshot = await provider.snapshot({ app: 'Safari' });
    expect(snapshot.snapshot.app).toEqual({ name: 'Safari', bundleId: 'com.apple.Safari', pid: 55 });
    expect(snapshot.snapshot.window).toMatchObject({
      id: '42',
      title: 'Example',
      width: 800,
      height: 600,
    });
    expect(snapshot.snapshot.treeText).toContain('Button "OK"');
    expect(snapshot.snapshot.elementCount).toBe(2);
    expect(snapshot.snapshot.disabledElementIndexes).toEqual([1]);
    expect(snapshot.snapshot.focusedElement).toMatchObject({ index: 1, role: 'Button', label: 'OK' });
    expect(snapshot.snapshot.screenshot).toMatchObject({
      format: 'png',
      width: 800,
      height: 600,
      scale: 1,
      dataBase64: expect.any(String),
    });
    expect(snapshot.snapshot.screenshotStatus?.state).toBe('captured');

    const action = await provider.action('click', {
      app: 'Safari',
      elementIndex: 1,
      screenshot: { include: false, format: 'png', includeData: true },
    });
    expect(action.snapshot.id).toBe('snap-action');
    expect(action.action).toMatchObject({
      path: 'synthetic',
      delivery: 'foreground',
      verification: { state: 'verified', property: 'value' },
      durationMs: 0,
    });
    expect(action.snapshot.screenshot).toBeUndefined();
    expect(action.snapshot.screenshotStatus).toEqual({
      state: 'skipped',
      reason: 'not_requested',
    });

    await expect(provider.action('error_case', { app: 'Safari' })).rejects.toMatchObject({
      code: 'app_not_found',
      message: 'No such app',
    });
  });


  it('normalizes Linux/Windows top-level capabilities and caches element records for action requests', async () => {
    const state: { latest: NativeRequestEnvelope | null } = { latest: null };
    const transport = vi.fn(async (request: NativeRequestEnvelope): Promise<unknown> => {
      state.latest = request;
      switch (request.tool) {
        case 'handshake':
          return {
            ok: true,
            capabilities: {
              platform: 'linux',
              provider: 'happy-computer-use-linux',
              providerVersion: '1.0.0',
              protocolVersion: 1,
              supports: {
                apps: { list: true, bundleIds: false, pids: true },
                windows: { list: true, targetById: false, targetByIndex: true, focus: false, moveResize: false },
                observation: { screenshot: true, annotatedScreenshot: false, elementFrames: true, ocr: false, disabledState: true },
                actions: { click: true, typeText: true, typeTextElement: true, pressKey: true, hotkey: false, pasteText: true, scroll: true, drag: true, setValue: true, performAction: true },
                surfaces: { menus: false, dialogs: false, dock: false, menubar: false },
              },
            },
          };
        case 'get_app_state':
          return {
            ok: true,
            snapshot: {
              snapshotId: 'snap-linux',
              app: { name: 'Safari', bundleIdentifier: 'Safari', pid: 77 },
              windowTitle: 'Example',
              windowId: null,
              windowIndex: 0,
              windowBounds: { x: 0, y: 0, width: 800, height: 600 },
              screenshotBase64: makePng(800, 600).toString('base64'),
              screenshotFormat: 'png',
              screenshotWidth: 800,
              screenshotHeight: 600,
              screenshotScale: 1,
              coordinateSpace: 'window',
              treeLines: ['0 Window "Example"', '\t1 Button "OK"'],
              focusedSummary: 'Button OK',
              selectedText: null,
              elements: [
                {
                  index: 1,
                  runtimeId: [0, 2],
                  automationId: 'ok',
                  name: 'OK',
                  controlType: 'push button',
                  actions: ['click'],
                  frame: null,
                },
              ],
            },
          };
        case 'click':
          return {
            ok: true,
            action: {
              path: 'accessibility',
              actionName: 'click',
              fallbackReason: null,
              verification: { state: 'unverified', reason: 'value_mismatch', actualPreview: 'other' },
              delivery: 'background',
            },
            snapshot: {
              snapshotId: 'snap-after',
              app: { name: 'Safari', bundleIdentifier: 'Safari', pid: 77 },
              windowTitle: 'Example',
              windowId: null,
              windowIndex: 0,
              windowBounds: { x: 0, y: 0, width: 800, height: 600 },
              treeLines: ['0 Window "Example"', '\t1 Button "OK"'],
              elements: [],
            },
          };
        case 'drag':
          return {
            ok: true,
            action: { path: 'synthetic', actionName: 'drag', fallbackReason: null, delivery: 'foreground' },
            snapshot: {
              snapshotId: 'snap-after-drag',
              app: { name: 'Safari', bundleIdentifier: 'Safari', pid: 77 },
              windowTitle: 'Example',
              windowId: null,
              windowIndex: 0,
              windowBounds: { x: 0, y: 0, width: 800, height: 600 },
              treeLines: ['0 Window "Example"'],
              elements: [],
            },
          };
        default:
          return { ok: false, error: 'unexpected tool' };
      }
    });
    const provider = new TestBridgeProvider(transport);
    const caps = await provider.capabilities();
    expect(caps.supports.apps.launch).toBe(false);
    expect(caps.supports.actions.click).toBe(true);
    expect(caps.supports.actions.hotkey).toBe(false);
    expect(provider.getCapabilitiesSnapshot()).toMatchObject({
      provider: 'happy-computer-use-linux',
      providerVersion: '1.0.0',
    });

    const snapshot = await provider.snapshot({ app: 'Safari' });
    expect(snapshot.snapshot.window.id ?? null).toBeNull();
    expect(snapshot.snapshot.window.index).toBe(0);
    expect(snapshot.snapshot.screenshot?.width).toBe(800);

    const clicked = await provider.action('click', {
      app: 'Safari',
      elementIndex: 1,
      x: 10,
      y: 20,
    });
    expect(state.latest?.tool).toBe('click');
    expect(state.latest?.element).toEqual(
      expect.objectContaining({
        index: 1,
        runtimeId: [0, 2],
        automationId: 'ok',
        controlType: 'push button',
      }),
    );
    expect(clicked.action?.verification).toEqual({
      state: 'unverified',
      reason: 'text_mismatch',
      actualPreview: 'other',
    });

    await provider.action('drag', {
      app: 'Safari',
      fromX: 10,
      fromY: 20,
      toX: 30,
      toY: 40,
    });
    expect(state.latest?.tool).toBe('drag');
    expect(state.latest?.from_x).toBe(10);
    expect(state.latest?.from_y).toBe(20);
    expect(state.latest?.to_x).toBe(30);
    expect(state.latest?.to_y).toBe(40);
    expect(state.latest?.fromX).toBe(10);
    expect(state.latest?.windowId).toBeUndefined();
  });

  it('merges macOS sibling screenshot/status fields and derives focused element metadata from the tree', async () => {
    const transport = vi.fn(async (request: NativeRequestEnvelope): Promise<unknown> => {
      if (request.method !== 'getAppState') {
        return { ok: false, error: { code: 'invalid_argument', message: 'unexpected' } };
      }
      return {
        id: request.id,
        ok: true,
        result: {
          snapshot: {
            id: 'snap-mac',
            app: { name: 'Notes', bundleId: 'com.apple.Notes', pid: 99 },
            window: {
              id: 42,
              title: 'Note',
              x: 1,
              y: 2,
              width: 500,
              height: 400,
              isMinimized: false,
              isOffscreen: false,
              screenIndex: 0,
            },
            coordinateSpace: 'window',
            treeText: 'App=com.apple.Notes (pid 99)\nWindow: "Note", App: Notes.\n\n0 Window "Note"\n\t1 TextField "Search" value="hello"',
            elementCount: 2,
            focusedElementId: 1,
            disabledElementIndexes: [],
            truncation: { truncated: false, maxNodes: 1200, maxDepth: 64, maxDepthReached: false },
          },
          screenshot: {
            data: makeJpeg(250, 200).toString('base64'),
            format: 'jpeg',
            width: 250,
            height: 200,
            scale: 0.5,
          },
          screenshotStatus: {
            state: 'captured',
            metadata: { engine: 'screenCaptureKit', windowId: 42 },
          },
        },
      };
    });
    const provider = new TestBridgeProvider(transport);
    const result = await provider.snapshot({ app: 'Notes' });
    expect(result.snapshot.screenshot).toMatchObject({
      format: 'jpeg',
      width: 250,
      height: 200,
      scale: 0.5,
      windowId: '42',
    });
    expect(result.snapshot.screenshotStatus).toEqual({
      state: 'captured',
      metadata: { engine: 'screenCaptureKit', windowId: '42' },
    });
    expect(result.snapshot.focusedElement).toMatchObject({
      index: 1,
      role: 'TextField',
      label: 'Search',
      value: 'hello',
    });
    // mac request envelope should convert numeric windowId string to a number inside params
    await provider.snapshot({ app: 'Notes', windowId: '42' });
    const lastCall = (transport as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as NativeRequestEnvelope;
    expect((lastCall.params as Record<string, unknown>).windowId).toBe(42);
  });

  it('maps common native error messages to computer error codes', () => {
    expect(mapNativeError('appNotFound: nope').code).toBe('app_not_found');
    expect(mapNativeError({ code: 'window_stale', message: 'gone' }).code).toBe('window_stale');
    expect(mapNativeError('window_not_focused: focus the window').code).toBe('window_not_focused');
    expect(mapNativeError('value is not settable').code).toBe('value_not_settable');
    expect(mapNativeError('stale element: run get-app-state').code).toBe('element_not_found');
    expect(mapNativeError('screenshot_failed: no permission').code).toBe('screenshot_failed');
    expect(mapNativeError('timed out waiting').code).toBe('action_timeout');
    expect(mapNativeError(new ComputerError('invalid_argument', 'bad')).code).toBe('invalid_argument');
  });

  it('detects PNG and JPEG dimensions from image headers', () => {
    expect(parsePngDimensions(makePng(640, 480))).toEqual({ width: 640, height: 480 });
    expect(parseJpegDimensions(makeJpeg(320, 200))).toEqual({ width: 320, height: 200 });
    expect(parsePngDimensions(Buffer.from('not-an-image'))).toBeNull();
    expect(parseJpegDimensions(Buffer.from([0xff, 0xd8]))).toBeNull();
  });
});

describe('macOS provider compilation and signing helpers', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('hashes source trees deterministically and compiles via SHA-256 cache', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-mac-'));
    tempDirs.push(dir);
    const sourceDir = join(dir, 'computer-use-macos');
    const binDir = join(dir, 'bin');
    const binaryPath = join(binDir, 'happy-computer-macos');
    await writeFile(join(dir, 'placeholder'), '', 'utf8');
    // Create source directory with two Swift files.
    const { mkdir } = await import('node:fs/promises');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(sourceDir, 'main.swift'), 'print("hi")\n', 'utf8');
    await writeFile(join(sourceDir, 'Helper.swift'), 'struct Helper {}\n', 'utf8');
    const hash1 = hashSourceDirectory(sourceDir);
    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(computeMacOSHelperSourceHash(sourceDir)).toBe(hash1);
    await writeFile(join(sourceDir, 'Helper.swift'), 'struct Helper { let x = 1 }\n', 'utf8');
    expect(computeMacOSHelperSourceHash(sourceDir)).not.toBe(hash1);

    const runner = vi.fn<ComputerProcessRunner>(async (request) => {
      const outIndex = request.args.indexOf('-o');
      const outputPath = request.args[outIndex + 1];
      writeFileSync(outputPath, '#!/bin/sh\nexit 0\n', 'utf8');
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });
    const first = await ensureMacOSComputerBinary({
      platform: 'darwin',
      sourceDir,
      binaryPath,
      runner,
      sign: false,
    });
    expect(first).toBe(binaryPath);
    expect(existsSync(binaryPath)).toBe(true);
    expect(existsSync(`${binaryPath}.sha256`)).toBe(true);
    expect(readFileSync(`${binaryPath}.sha256`, 'utf8').trim()).toBe(
      computeMacOSHelperSourceHash(sourceDir),
    );
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner.mock.calls[0][0].program).toMatch(/\/usr\/bin\/swiftc|swiftc/);
    expect(runner.mock.calls[0][0].args).toEqual(
      expect.arrayContaining(['-O', '-swift-version', '5', join(sourceDir, 'main.swift'), join(sourceDir, 'Helper.swift'), '-o', binaryPath]),
    );

    // Second call reuses cache without invoking the compiler.
    await ensureMacOSComputerBinary({ platform: 'darwin', sourceDir, binaryPath, runner, sign: false });
    expect(runner).toHaveBeenCalledTimes(1);

    // Source change invalidates the cache.
    await writeFile(join(sourceDir, 'main.swift'), 'print("v2")\n', 'utf8');
    await ensureMacOSComputerBinary({ platform: 'darwin', sourceDir, binaryPath, runner, sign: false });
    expect(runner).toHaveBeenCalledTimes(2);

    const report = await probeMacOSComputerHelper({
      platform: 'darwin',
      sourceDir,
      binaryPath,
      runner: vi.fn(async () => ({
        code: 0,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: 'Identifier=happy-computer-macos\nSignature=adhoc',
      })),
    });
    expect(report).toMatchObject({
      available: true,
      compiled: true,
      signed: true,
      path: binaryPath,
    });
    expect(report.reason).toContain('ad-hoc');
  });

  it('signs with a stable local identity when available and falls back to ad-hoc with a reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-sign-'));
    tempDirs.push(dir);
    const binaryPath = join(dir, 'happy-computer-macos');
    const keychainPath = join(dir, 'signing.keychain-db');
    await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
    await writeFile(keychainPath, 'keychain', 'utf8');

    const stableRunner: ComputerProcessRunner = vi.fn(async (request) => {
      if (request.program.endsWith('security') && request.args[0] === 'find-identity') {
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '  1) 7AC7F10D69A05A137F8808CB0548E54E019BDFA7 "Happy Computer Local Signing" (CSSMERR_TP_NOT_TRUSTED)\n',
          stderr: '',
        };
      }
      if (request.program.endsWith('codesign') && request.args[0] === '-dv') {
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'Identifier=happy-computer-macos\nSignature=Local\nAuthority=Happy Computer Local Signing',
        };
      }
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });
    const signed = await signMacOSHelperBinary(binaryPath, {
      platform: 'darwin',
      homeDir: dir,
      keychainPath,
      runner: stableRunner,
    });
    expect(signed).toMatchObject({
      signed: true,
      adHoc: false,
      identity: 'Happy Computer Local Signing',
    });
    const signCall = (stableRunner as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0].args[0] === '--force' && call[0].args[1] === '--sign',
    );
    expect(signCall?.[0].args).toEqual(
      expect.arrayContaining([
        '--sign',
        '7AC7F10D69A05A137F8808CB0548E54E019BDFA7',
        '--identifier',
        MACOS_HELPER_CODE_IDENTIFIER,
        '--keychain',
        keychainPath,
      ]),
    );
    const signTarget = signCall?.[0].args[signCall![0].args.length - 1];
    expect(signTarget).not.toBe(binaryPath);
    expect(signTarget.startsWith(`${binaryPath}.signing-`)).toBe(true);
    expect(existsSync(binaryPath)).toBe(true);

    const adHocRunner: ComputerProcessRunner = vi.fn(async (request) => {
      if (request.program.endsWith('security') && request.args[0] === 'find-identity') {
        return { code: 1, signal: null, timedOut: false, stdout: '', stderr: 'no identity' };
      }
      if (request.program.endsWith('codesign') && request.args[0] === '-dv') {
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'Identifier=happy-computer-macos\nSignature=adhoc',
        };
      }
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });
    const adHoc = await signMacOSHelperBinary(binaryPath, {
      platform: 'darwin',
      homeDir: dir,
      keychainPath: join(dir, 'missing.keychain-db'),
      createSigningIdentity: false,
      runner: adHocRunner,
    });
    expect(adHoc.signed).toBe(true);
    expect(adHoc.adHoc).toBe(true);
    expect(adHoc.identity).toBeNull();
    expect(adHoc.reason).toMatch(/ad-hoc/i);
    const adHocCall = (adHocRunner as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) => call[0].program === '/usr/bin/codesign' && call[0].args[0] === '--force' && call[0].args[1] === '--sign' && call[0].args[2] === '-',
    );
    expect(adHocCall).toBeDefined();
    const adHocTarget = adHocCall![0].args[adHocCall![0].args.length - 1];
    expect(adHocTarget).not.toBe(binaryPath);
    expect(adHocTarget.startsWith(`${binaryPath}.signing-`)).toBe(true);

    const nonMac = await signMacOSHelperBinary(binaryPath, { platform: 'linux' });
    expect(nonMac.signed).toBe(false);
  });

  it('only re-signs a cached helper when verification fails and replaces the binary atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-resign-'));
    tempDirs.push(dir);
    const sourceDir = join(dir, 'computer-use-macos');
    const binaryPath = join(dir, 'happy-computer-macos');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(sourceDir, 'main.swift'), 'print("v1")\n', 'utf8');
    await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
    const sourceHash = computeMacOSHelperSourceHash(sourceDir);
    writeFileSync(`${binaryPath}.sha256`, `${sourceHash}\n`, 'utf8');
    writeFileSync(
      `${binaryPath}.signature`,
      `${JSON.stringify({ adHoc: false, identifier: MACOS_HELPER_CODE_IDENTIFIER, signedAt: Date.now() })}\n`,
      'utf8',
    );

    // Cached binary whose signature verifies: no signing commands run.
    const verifyOkRunner: ComputerProcessRunner = vi.fn(async (request) => {
      expect(request.program).toBe('/usr/bin/codesign');
      expect(request.args).toEqual(['--verify', '--strict', binaryPath]);
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });
    await ensureMacOSComputerBinary({
      platform: 'darwin',
      sourceDir,
      binaryPath,
      runner: verifyOkRunner,
    });
    expect(verifyOkRunner).toHaveBeenCalledTimes(1);
    expect(
      (verifyOkRunner as ReturnType<typeof vi.fn>).mock.calls.some((call) =>
        call[0].args.includes('--force'),
      ),
    ).toBe(false);

    // Cached binary whose signature fails verification is re-signed via a temp copy.
    const resignRunner: ComputerProcessRunner = vi.fn(async (request) => {
      if (request.program === '/usr/bin/codesign' && request.args[0] === '--verify') {
        const target = request.args[request.args.length - 1];
        const isTemp = target.includes('.signing-');
        return {
          code: isTemp ? 0 : 1,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: isTemp ? '' : 'invalid signature',
        };
      }
      if (request.program === '/usr/bin/codesign' && request.args[0] === '-dv') {
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'Identifier=happy-computer-macos\nSignature=adhoc',
        };
      }
      if (request.program === '/usr/bin/codesign' && request.args[0] === '--force') {
        const target = request.args[request.args.length - 1];
        expect(target).not.toBe(binaryPath);
        expect(target.startsWith(`${binaryPath}.signing-`)).toBe(true);
        return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });
    await ensureMacOSComputerBinary({
      platform: 'darwin',
      sourceDir,
      binaryPath,
      homeDir: dir,
      keychainPath: join(dir, 'missing.keychain-db'),
      createSigningIdentity: false,
      runner: resignRunner,
    });
    expect(existsSync(binaryPath)).toBe(true);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(dir).filter((name) => name.includes('.signing-'))).toEqual([]);
    expect(
      (resignRunner as ReturnType<typeof vi.fn>).mock.calls.some((call) =>
        call[0].program === '/usr/bin/codesign' && call[0].args.includes('--force'),
      ),
    ).toBe(true);
  });

  it('creates a stable signing identity without trust prompts and degrades when security commands fail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-identity-'));
    tempDirs.push(dir);
    const runner: ComputerProcessRunner = vi.fn(async (request) => {
      if (request.program === '/usr/bin/security' && request.args[0] === 'set-key-partition-list') {
        return { code: 1, signal: null, timedOut: false, stdout: '', stderr: 'partition denied' };
      }
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });
    const result = await ensureStableSigningIdentity({
      platform: 'darwin',
      homeDir: dir,
      env: {},
      runner,
    });
    expect(result.available).toBe(false);
    expect(result.reason).toContain('authorize signing key');
    const commands = (runner as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0].args);
    expect(commands.some((args) => args.includes('add-trusted-cert'))).toBe(false);
    expect(commands.some((args) => args[0] === 'set-key-partition-list')).toBe(true);
    // Every security/openssl invocation carried a timeout.
    for (const call of (runner as ReturnType<typeof vi.fn>).mock.calls) {
      expect(call[0].timeoutMs).toBeGreaterThan(0);
    }
  });

  it('unlocks an existing dedicated signing keychain using its saved password before signing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-unlock-'));
    tempDirs.push(dir);
    const signingDir = join(dir, '.happy-next', 'computer', 'signing');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(signingDir, { recursive: true });
    const keychainPath = join(signingDir, 'signing.keychain-db');
    const passwordPath = join(signingDir, 'signing.password');
    await writeFile(keychainPath, 'keychain', 'utf8');
    await writeFile(passwordPath, 'saved-secret-password\n', 'utf8');

    const calls: string[][] = [];
    const runner: ComputerProcessRunner = vi.fn(async (request) => {
      calls.push([request.program, ...request.args]);
      if (request.program === '/usr/bin/security' && request.args[0] === 'find-identity') {
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '  1) 7AC7F10D69A05A137F8808CB0548E54E019BDFA7 "Happy Computer Local Signing" (CSSMERR_TP_NOT_TRUSTED)\n',
          stderr: '',
        };
      }
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });

    const result = await ensureStableSigningIdentity({
      platform: 'darwin',
      homeDir: dir,
      env: {},
      runner,
    });

    expect(result).toMatchObject({
      available: true,
      identity: 'Happy Computer Local Signing',
      signingHash: '7AC7F10D69A05A137F8808CB0548E54E019BDFA7',
      keychainPath,
    });
    const unlockIndex = calls.findIndex(
      (cmd) => cmd[0] === '/usr/bin/security' && cmd[1] === 'unlock-keychain',
    );
    const findIndex = calls.findIndex(
      (cmd) => cmd[0] === '/usr/bin/security' && cmd[1] === 'find-identity',
    );
    expect(unlockIndex).toBeGreaterThanOrEqual(0);
    expect(findIndex).toBeGreaterThan(unlockIndex);
    expect(calls[unlockIndex]).toEqual([
      '/usr/bin/security',
      'unlock-keychain',
      '-p',
      'saved-secret-password',
      keychainPath,
    ]);
  });

  it('creates a Spotlight-indexable ~/Applications launcher bundle pointing to the cached .app bundle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-shortcut-'));
    tempDirs.push(dir);
    const { lstatSync, mkdirSync, readFileSync, symlinkSync } = await import('node:fs');
    const paths = resolveMacOSHelperPaths({ homeDir: dir, env: {} });
    mkdirSync(paths.appBundlePath, { recursive: true });

    // Legacy symlink is migrated to a real launcher bundle.
    mkdirSync(join(dir, 'Applications'), { recursive: true });
    symlinkSync(paths.appBundlePath, join(dir, 'Applications', MACOS_HELPER_BUNDLE_NAME));

    const first = await ensureMacOSApplicationsShortcut(paths, { platform: 'darwin' });
    expect(first.linked).toBe(true);
    expect(first.shortcutPath).toBe(join(dir, 'Applications', MACOS_HELPER_BUNDLE_NAME));
    expect(lstatSync(first.shortcutPath!).isDirectory()).toBe(true);
    expect(lstatSync(first.shortcutPath!).isSymbolicLink()).toBe(false);
    const script = readFileSync(
      join(first.shortcutPath!, 'Contents', 'MacOS', MACOS_HELPER_APP_NAME),
      'utf8',
    );
    expect(script).toContain(paths.appBundlePath);
    expect(script).toContain('--permissions');

    // Idempotent when already created.
    const second = await ensureMacOSApplicationsShortcut(paths, { platform: 'darwin' });
    expect(second.linked).toBe(true);

    // Non-macOS skips shortcut creation.
    const nonMac = await ensureMacOSApplicationsShortcut(paths, { platform: 'linux' });
    expect(nonMac.linked).toBe(false);
  });

  it('resolves default helper paths as a standard .app bundle under ~/.happy-next/computer/', () => {
    expect(MACOS_HELPER_APP_NAME).toBe('Happy Next Computer Use');
    expect(MACOS_HELPER_BUNDLE_NAME).toBe('Happy Next Computer Use.app');
    expect(MACOS_HELPER_CODE_IDENTIFIER).toBe('com.happy-next.computer-use');

    const paths = resolveMacOSHelperPaths({ homeDir: '/Users/tester', env: {} });
    expect(paths.isAppBundle).toBe(true);
    expect(paths.appBundlePath).toBe(
      '/Users/tester/.happy-next/computer/Happy Next Computer Use.app',
    );
    expect(paths.binaryPath).toBe(
      '/Users/tester/.happy-next/computer/Happy Next Computer Use.app/Contents/MacOS/Happy Next Computer Use',
    );
    expect(paths.infoPlistPath).toBe(
      '/Users/tester/.happy-next/computer/Happy Next Computer Use.app/Contents/Info.plist',
    );
    expect(paths.pkgInfoPath).toBe(
      '/Users/tester/.happy-next/computer/Happy Next Computer Use.app/Contents/PkgInfo',
    );
    expect(paths.hashPath).toBe(
      '/Users/tester/.happy-next/computer/Happy Next Computer Use.app.sha256',
    );
    expect(paths.sourceDir.endsWith('/native/computer-use-macos')).toBe(true);

    const configured = resolveMacOSHelperPaths({ env: {} });
    expect(configured.appBundlePath).toBe(
      join(configuration.happyHomeDir, 'computer', 'Happy Next Computer Use.app'),
    );
    expect(configured.binaryPath).toBe(
      join(
        configuration.happyHomeDir,
        'computer',
        'Happy Next Computer Use.app',
        'Contents',
        'MacOS',
        'Happy Next Computer Use',
      ),
    );
    expect(configured.keychainPath).toBe(
      join(configuration.happyHomeDir, 'computer', 'signing', 'signing.keychain-db'),
    );
  });

  it('builds a complete .app bundle with Info.plist, PkgInfo, and --deep codesign', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-bundle-'));
    tempDirs.push(dir);
    const sourceDir = join(dir, 'computer-use-macos');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(sourceDir, 'main.swift'), 'print("bundle")\n', 'utf8');

    const appBundlePath = join(dir, 'Happy Next Computer Use.app');
    const expectedBinary = join(appBundlePath, 'Contents', 'MacOS', 'Happy Next Computer Use');

    const runner = vi.fn<ComputerProcessRunner>(async (request) => {
      if (request.program.endsWith('swiftc')) {
        const outIndex = request.args.indexOf('-o');
        writeFileSync(request.args[outIndex + 1], '#!/bin/sh\nexit 0\n', 'utf8');
        return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      if (request.program === '/usr/bin/codesign' && request.args[0] === '-dv') {
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: 'Identifier=com.happy-next.computer-use\nSignature=adhoc',
        };
      }
      return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    });

    const compiledBinary = await ensureMacOSComputerBinary({
      platform: 'darwin',
      homeDir: dir,
      sourceDir,
      appBundlePath,
      keychainPath: join(dir, 'missing.keychain-db'),
      createSigningIdentity: false,
      runner,
    });

    expect(compiledBinary).toBe(expectedBinary);
    expect(existsSync(expectedBinary)).toBe(true);
    const plistPath = join(appBundlePath, 'Contents', 'Info.plist');
    const pkgInfoPath = join(appBundlePath, 'Contents', 'PkgInfo');
    expect(existsSync(plistPath)).toBe(true);
    expect(existsSync(pkgInfoPath)).toBe(true);
    expect(readFileSync(pkgInfoPath, 'utf8')).toBe(MACOS_HELPER_PKG_INFO);

    const plist = readFileSync(plistPath, 'utf8');
    expect(plist).toBe(buildMacOSHelperInfoPlist());
    expect(plist).toContain('<key>CFBundleName</key>\n  <string>Happy Next Computer Use</string>');
    expect(plist).toContain('<key>CFBundleDisplayName</key>\n  <string>Happy Next Computer Use</string>');
    expect(plist).toContain('<key>CFBundleExecutable</key>\n  <string>Happy Next Computer Use</string>');
    expect(plist).toContain('<key>CFBundleIdentifier</key>\n  <string>com.happy-next.computer-use</string>');
    expect(plist).toContain('<key>LSUIElement</key>\n  <true/>');
    expect(plist).toContain('<key>NSPrincipalClass</key>\n  <string>NSApplication</string>');
    expect(plist).toContain('<key>NSHighResolutionCapable</key>\n  <true/>');

    const codesignCalls = runner.mock.calls.filter((call) => call[0].program === '/usr/bin/codesign');
    const signCall = codesignCalls.find((call) => call[0].args.includes('--force'));
    expect(signCall?.[0].args).toEqual(
      expect.arrayContaining(['--force', '--deep', '--sign', '-', '--identifier', 'com.happy-next.computer-use']),
    );
    expect(signCall?.[0].args[signCall[0].args.length - 1]).toMatch(/\.app$/);
    const verifyCall = codesignCalls.find((call) => call[0].args.includes('--verify'));
    expect(verifyCall?.[0].args).toEqual(
      expect.arrayContaining(['--verify', '--deep', '--strict']),
    );
  });
});

describe('computer permissions helpers', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    resetMacOSPermissionPromptCooldown();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('opens macOS permissions window both when already granted and when missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-perms-'));
    tempDirs.push(dir);
    const binaryPath = join(dir, 'Happy Next Computer Use');
    await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });

    const unref = vi.fn();
    const spawnFn = vi.fn(() => ({ on: vi.fn(), unref })) as unknown as typeof import('node:child_process').spawn;

    const grantedRunner: ComputerProcessRunner = vi.fn(async () => ({
      code: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({ accessibility: 'granted', screenshots: 'granted' }),
      stderr: '',
    }));
    const grantedProvider = new MacOSComputerProvider({
      platform: 'darwin',
      binaryPath,
      runner: grantedRunner,
      spawnFn,
    });
    const grantedRes = await grantedProvider.openPermissions({ locale: 'zh-Hans' });
    expect(grantedRes).toMatchObject({
      platform: 'darwin',
      opened: true,
      alreadyGranted: true,
      supported: true,
    });
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    (spawnFn as unknown as ReturnType<typeof vi.fn>).mockClear();
    unref.mockClear();

    const missingRunner: ComputerProcessRunner = vi.fn(async () => ({
      code: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({ accessibility: 'not-granted', screenshots: 'granted' }),
      stderr: '',
    }));
    const missingProvider = new MacOSComputerProvider({
      platform: 'darwin',
      binaryPath,
      runner: missingRunner,
      spawnFn,
    });
    const openedRes = await missingProvider.openPermissions({
      permission: 'accessibility',
      locale: 'zh-Hans',
    });
    expect(openedRes).toMatchObject({
      platform: 'darwin',
      opened: true,
      alreadyGranted: false,
      supported: true,
      message: 'Opened Happy Next Computer Use permissions window on this Mac.',
    });
    expect(spawnFn).toHaveBeenCalledWith(
      binaryPath,
      ['--permissions', '--permission', 'accessibility', '--locale', 'zh-Hans'],
      expect.objectContaining({ stdio: 'ignore', detached: true }),
    );
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('enforces cooldown and env opt-out in maybePromptForMissingPermission', async () => {
    const unref = vi.fn();
    const spawnFn = vi.fn(() => ({ on: vi.fn(), unref })) as unknown as typeof import('node:child_process').spawn;
    let now = 1_000_000;

    // Disabled by env var
    const disabled = await maybePromptForMissingPermission('accessibility', {
      platform: 'darwin',
      binaryPath: '/tmp/helper',
      existsSync: () => true,
      env: { [MACOS_NO_PERMISSION_PROMPT_ENV]: '1' },
      now: () => now,
      spawnFn,
    });
    expect(disabled).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();

    // First prompt succeeds
    const first = await maybePromptForMissingPermission('screenshots', {
      platform: 'darwin',
      binaryPath: '/tmp/helper',
      existsSync: () => true,
      env: {},
      now: () => now,
      spawnFn,
    });
    expect(first).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawnFn).toHaveBeenLastCalledWith(
      '/tmp/helper',
      ['--permissions', '--permission', 'screenshots'],
      expect.objectContaining({ stdio: 'ignore', detached: true }),
    );

    // Second prompt within cooldown is suppressed
    now += MACOS_PERMISSION_PROMPT_COOLDOWN_MS - 1_000;
    const suppressed = await maybePromptForMissingPermission('screenshots', {
      platform: 'darwin',
      binaryPath: '/tmp/helper',
      existsSync: () => true,
      env: {},
      now: () => now,
      spawnFn,
    });
    expect(suppressed).toBe(false);
    expect(spawnFn).toHaveBeenCalledTimes(1);

    // After cooldown expires, prompt fires again
    now += 2_000;
    const afterCooldown = await maybePromptForMissingPermission('accessibility', {
      platform: 'darwin',
      binaryPath: '/tmp/helper',
      existsSync: () => true,
      env: {},
      now: () => now,
      spawnFn,
    });
    expect(afterCooldown).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(2);
  });

  it('implements openPermissions on Windows and Linux providers', async () => {
    const winProvider = new WindowsComputerProvider({ platform: 'win32' });
    const winRes = await winProvider.openPermissions();
    expect(winRes).toMatchObject({
      platform: 'win32',
      opened: false,
      alreadyGranted: true,
      supported: false,
    });
    expect(winRes.message).toContain('Happy Next Computer Use');

    const linuxRunner = vi.fn<ComputerProcessRunner>(async () => ({
      code: 0,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
    }));
    const linuxProvider = new LinuxComputerProvider({ platform: 'linux', runner: linuxRunner });
    const linuxRes = await linuxProvider.openPermissions();
    expect(linuxRes).toMatchObject({
      platform: 'linux',
      opened: true,
      supported: true,
    });
    expect(linuxRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        program: 'gsettings',
        args: ['set', 'org.gnome.desktop.interface', 'toolkit-accessibility', 'true'],
      }),
    );
    expect(linuxRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        program: 'notify-send',
        args: ['Happy Next Computer Use', expect.any(String)],
      }),
    );
  });
});

describe('Windows and Linux one-shot helpers', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('writes an operation file and invokes Windows runtime.ps1 -OperationPath', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-winop-'));
    tempDirs.push(dir);
    const runtimePath = join(dir, 'runtime.ps1');
    await writeFile(runtimePath, '# runtime', 'utf8');
    let seenOperation: unknown;
    const runner: ComputerProcessRunner = vi.fn(async (request) => {
      const opIndex = request.args.indexOf('-OperationPath');
      const opPath = request.args[opIndex + 1];
      seenOperation = JSON.parse(readFileSync(opPath, 'utf8'));
      expect(existsSync(opPath)).toBe(true);
      return {
        code: 0,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({ ok: true, result: { apps: [] } }),
        stderr: '',
      };
    });
    const envelope = createNativeRequestEnvelope(1, 'listApps', { query: 'safe' });
    const result = await runWindowsOperation(envelope, {
      platform: 'win32',
      runtimePath,
      powershellPath: 'powershell.exe',
      runner,
    });
    expect(result).toEqual({ apps: [] });
    const call = (runner as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.program).toBe('powershell.exe');
    expect(call.args).toEqual(
      expect.arrayContaining(['-File', runtimePath, '-OperationPath']),
    );
    expect(seenOperation).toMatchObject({
      id: 1,
      method: 'listApps',
      tool: 'list_apps',
      params: expect.objectContaining({ query: 'safe' }),
    });
  });

  it('runs Linux runtime.py with an operation file and honors python fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-linuxop-'));
    tempDirs.push(dir);
    const runtimePath = join(dir, 'runtime.py');
    await writeFile(runtimePath, '# runtime', 'utf8');
    const runner: ComputerProcessRunner = vi.fn(async (request) => {
      if (request.program === 'python3') {
        return {
          code: 1,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: "PyGObject unavailable in interpreter: python3: ModuleNotFoundError: No module named 'gi'",
        };
      }
      const opPath = request.args[1];
      const operation = JSON.parse(readFileSync(opPath, 'utf8'));
      expect(operation.tool).toBe('list_windows');
      return {
        code: 0,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({ windows: [{ id: 1, title: 'W', width: 10, height: 10 }] }),
        stderr: '',
      };
    });
    const envelope = createNativeRequestEnvelope(2, 'listWindows', { app: 'Safari' });
    const result = await runLinuxOperation(envelope, {
      platform: 'linux',
      runtimePath,
      env: { HAPPY_COMPUTER_PYTHON: 'python3' },
      runner,
    });
    expect(result).toEqual({ windows: [{ id: 1, title: 'W', width: 10, height: 10 }] });
    expect((runner as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2);
    expect((runner as ReturnType<typeof vi.fn>).mock.calls[1][0].program).toBe('/usr/bin/python3');
    expect((runner as ReturnType<typeof vi.fn>).mock.calls[1][0].args).toEqual([
      runtimePath,
      expect.any(String),
    ]);
  });

  it('keeps stream target key helpers available alongside providers', () => {
    const target: ComputerStreamTarget = { kind: 'window', app: 'Safari', windowId: 'w1' };
    expect(encodeComputerStreamTargetKey(target)).toBe('window:Safari:id=w1');
  });
});

describe('macOS stable signing helpers', () => {
  it('parses untrusted self-signed identity hashes by name', () => {
    const output = [
      'Policy: Code Signing',
      '  Matching identities',
      '  1) 7AC7F10D69A05A137F8808CB0548E54E019BDFA7 "Happy Computer Local Signing" (CSSMERR_TP_NOT_TRUSTED)',
      '  2) 3D7969757F5B9BEB051D240A6A97CC9BC2A4A8A8 "Apple Development: someone"',
      '     2 identities found',
    ].join('\n');
    expect(parseSigningIdentityHash(output, 'Happy Computer Local Signing')).toBe(
      '7AC7F10D69A05A137F8808CB0548E54E019BDFA7',
    );
    expect(parseSigningIdentityHash(output, 'Missing')).toBeNull();
  });

  it('parses keychain search lists without splitting or keeping quotes', () => {
    expect(
      parseKeychainSearchList(
        '    "/Users/me/Library/Keychains/login.keychain-db"\n    "/Library/Keychains/System.keychain-db"\n',
      ),
    ).toEqual(['/Users/me/Library/Keychains/login.keychain-db', '/Library/Keychains/System.keychain-db']);
    expect(parseKeychainSearchList('')).toEqual([]);
  });

  it('refreshes signatures only for legacy metadata or stale ad-hoc fallbacks', () => {
    const now = 1_000_000_000;
    expect(shouldRefreshHelperSignature(null, now)).toBe(true);
    expect(shouldRefreshHelperSignature('not json', now)).toBe(true);
    expect(shouldRefreshHelperSignature(JSON.stringify({ adHoc: false }), now)).toBe(true);
    expect(
      shouldRefreshHelperSignature(
        JSON.stringify({ adHoc: false, identifier: MACOS_HELPER_CODE_IDENTIFIER, signedAt: 0 }),
        now,
      ),
    ).toBe(false);
    expect(
      shouldRefreshHelperSignature(
        JSON.stringify({ adHoc: true, identifier: MACOS_HELPER_CODE_IDENTIFIER, signedAt: now - 1000 }),
        now,
      ),
    ).toBe(false);
    expect(
      shouldRefreshHelperSignature(
        JSON.stringify({ adHoc: true, identifier: MACOS_HELPER_CODE_IDENTIFIER, signedAt: now - 7 * 3600_000 }),
        now,
      ),
    ).toBe(true);
  });
});
