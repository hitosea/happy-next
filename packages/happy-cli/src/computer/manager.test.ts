import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ComputerControlRequestSchema,
  type ComputerActionResult,
  type ComputerAppInfo,
  type ComputerControlRequest,
  type ComputerControlResponse,
  type ComputerProviderCapabilities,
  type ComputerSnapshot,
  type ComputerSnapshotResult,
  type ComputerScreenshot,
  type ComputerStreamInputEvent,
} from 'happy-wire';
import { ComputerError } from './errors';
import { ComputerManager } from './manager';
import { DEFAULT_PROVIDER_SUPPORTS, type ComputerProvider, type ComputerProviderActionMethod } from './provider';
import type { ComputerStreamInputCall } from './streamBridge';

const APP: ComputerAppInfo = { name: 'Safari', bundleId: 'com.apple.Safari', pid: 4321 };

function makeSnapshot(overrides: Partial<ComputerSnapshot> = {}): ComputerSnapshot {
  return {
    id: overrides.id ?? 'snap-1',
    app: overrides.app ?? APP,
    window: overrides.window ?? {
      id: 'win-1',
      index: 0,
      title: 'Example Domain',
      x: 10,
      y: 20,
      width: 1000,
      height: 800,
      isMinimized: false,
      isOffscreen: false,
      isMain: true,
      screenIndex: 0,
    },
    coordinateSpace: 'window',
    treeText:
      overrides.treeText ??
      [
        'App=com.apple.Safari (pid 4321)',
        'Window: "Example Domain", App: Safari.',
        '',
        '0 Window "Example Domain"',
        '\t1 Button "Reload"',
        '\t2 TextField "Address" value="https://example.com"',
        '\t3 SecureTextField "Password" value="hunter2"',
        ...Array.from({ length: 30 }, (_, index) => `\t${index + 4} StaticText "Row ${index + 4} content"`),
      ].join('\n'),
    elementCount: overrides.elementCount ?? 34,
    focusedElement: overrides.focusedElement ?? {
      index: 2,
      role: 'TextField',
      label: 'Address',
      value: 'https://example.com',
    },
    ...(overrides.treeDiff ? { treeDiff: overrides.treeDiff } : {}),
    ...(overrides.screenshot !== undefined ? { screenshot: overrides.screenshot } : {}),
    ...(overrides.screenshotStatus ? { screenshotStatus: overrides.screenshotStatus } : {}),
    ...(overrides.truncation ? { truncation: overrides.truncation } : {}),
    ...(overrides.disabledElementIndexes ? { disabledElementIndexes: overrides.disabledElementIndexes } : {}),
    ...(overrides.rootElementIndex !== undefined ? { rootElementIndex: overrides.rootElementIndex } : {}),
    capturedAt: overrides.capturedAt ?? 1_700_000_000_000,
  };
}

function makePng(width = 2, height = 3): string {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
}

function makeScreenshot(overrides: Partial<ComputerScreenshot> = {}): ComputerScreenshot {
  const dataBase64 = overrides.dataBase64 ?? makePng(1280, 800);
  return {
    format: 'png',
    mimeType: 'image/png',
    width: 1280,
    height: 800,
    scale: 1,
    dataBase64,
    byteLength: Buffer.from(dataBase64, 'base64').length,
    capturedAt: 1_700_000_000_000,
    windowId: 'win-1',
    ...overrides,
  };
}

class MockProvider implements ComputerProvider {
  readonly platform = 'darwin' as const;
  readonly provider = 'mock-provider';
  readonly providerVersion = '1.2.3';
  capabilities = vi.fn(async (): Promise<ComputerProviderCapabilities> => ({
    supports: DEFAULT_PROVIDER_SUPPORTS,
  }));
  listApps = vi.fn(async () => ({
    apps: [
      { ...APP, isRunning: true },
      { name: '1Password', bundleId: 'com.1password.1password', pid: 999, isRunning: true },
      { name: '钥匙串访问', bundleId: 'com.apple.keychainaccess', pid: 777, isRunning: true },
    ],
    capturedAt: 1_700_000_000_000,
  }));
  listWindows = vi.fn(async () => ({
    app: APP,
    windows: [
      { id: 'win-1', index: 0, title: 'Example Domain', width: 1000, height: 800, isMinimized: false, app: APP },
      { id: 'win-2', index: 1, title: 'Hidden', width: 400, height: 300, isMinimized: true, app: APP },
    ],
    capturedAt: 1_700_000_000_000,
  }));
  launchApp = vi.fn(async (params: { app: string; activate?: boolean }) => ({
    app: APP,
    launched: true,
    delivery: params.activate ? ('foreground' as const) : ('background' as const),
  }));
  snapshot = vi.fn(async (params: Record<string, unknown>): Promise<ComputerSnapshotResult> => {
    const include = params.screenshot
      ? (params.screenshot as { include?: boolean }).include !== false
      : true;
    const screenshot = include
      ? makeScreenshot({ format: (params.screenshot as { format?: 'png' | 'jpeg' } | undefined)?.format ?? 'png' })
      : undefined;
    return { snapshot: makeSnapshot({ screenshot }) };
  });
  action = vi.fn(
    async (method: string, params: Record<string, unknown>): Promise<ComputerActionResult> => {
      void method;
      const include = (params.screenshot as { include?: boolean } | undefined)?.include !== false;
      const shot = include ? makeScreenshot() : undefined;
      return {
        snapshot: makeSnapshot({ id: `after-${String(method)}`, screenshot: shot }),
        action: {
          path: method === 'setValue' ? 'accessibility' : method === 'pasteText' ? 'clipboard' : 'synthetic',
          actionName: method,
          delivery: params.restoreWindow === true ? 'foreground' : 'background',
          verification:
            method === 'setValue'
              ? { state: 'verified', property: 'value' }
              : { state: 'unverified', reason: 'synthetic_input' },
          durationMs: 7,
        },
      };
    },
  );
  pointer = vi.fn(async () => {});
  dispose = vi.fn(async () => {});
}

function createHarness(provider = new MockProvider(), options: Partial<ConstructorParameters<typeof ComputerManager>[0]> = {}) {
  const manager = new ComputerManager({
    provider,
    hostPlatform: 'darwin',
    machineId: 'machine-1',
    now: () => 1_700_000_000_000,
    getDirectStreamEndpoint: () => ({
      urls: ['ws://127.0.0.1:5555/computer'],
      token: 'secret-token',
      version: 1,
      webrtc: true,
    }),
    ...options,
  });
  return { manager, provider };
}

describe('ComputerManager', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('reports capabilities with directStream endpoint and machineId', async () => {
    const { manager } = createHarness();
    const res = await manager.handleControlRequest({ action: 'capabilities', params: {} });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.action).toBe('capabilities');
    if (res.result.action !== 'capabilities') return;
    const caps = res.result.data;
    expect(caps).toMatchObject({
      machineId: 'machine-1',
      platform: 'darwin',
      provider: 'mock-provider',
      providerVersion: '1.2.3',
      protocolVersion: 1,
      directStream: {
        urls: ['ws://127.0.0.1:5555/computer'],
        token: 'secret-token',
        webrtc: true,
      },
    });
    expect(caps.supports.actions.click).toBe(true);
  });

  it('returns invalid_argument for malformed control requests', async () => {
    const { manager } = createHarness();
    const response = await manager.handleControlRequest({ action: 'click', params: { app: 'Safari' } });
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.code).toBe('invalid_argument');
  });

  it('filters blocked sensitive apps from list-apps and blocks launch/state/actions', async () => {
    const { manager, provider } = createHarness();
    const list = await manager.handleControlRequest({ action: 'list-apps', params: {} });
    expect(list.ok).toBe(true);
    if (list.ok && list.result.action === 'list-apps') {
      expect(list.result.data.apps.map((app) => app.name)).toEqual(['Safari']);
    }

    const queried = await manager.handleControlRequest({
      action: 'list-apps',
      params: { query: 'saf', includeSystem: false },
    });
    expect(queried.ok).toBe(true);
    if (queried.ok && queried.result.action === 'list-apps') {
      expect(queried.result.data.apps).toHaveLength(1);
    }

    const launched = await manager.handleControlRequest({
      action: 'launch-app',
      params: { app: '1Password', activate: false },
    });
    expect(launched).toMatchObject({ ok: false, code: 'app_blocked' });
    expect(provider.launchApp).not.toHaveBeenCalled();

    const blockedState = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Keychain Access', fullTree: false },
    });
    expect(blockedState).toMatchObject({ ok: false, code: 'app_blocked' });
    expect(provider.snapshot).not.toHaveBeenCalled();
  });

  it('lists windows and respects includeMinimized', async () => {
    const { manager } = createHarness();
    const all = await manager.handleControlRequest({
      action: 'list-windows',
      params: { app: 'Safari', includeMinimized: true },
    });
    expect(all.ok).toBe(true);
    if (all.ok && all.result.action === 'list-windows') {
      expect(all.result.data.windows).toHaveLength(2);
    }
    const visible = await manager.handleControlRequest({
      action: 'list-windows',
      params: { app: 'Safari', includeMinimized: false },
    });
    if (visible.ok && visible.result.action === 'list-windows') {
      expect(visible.result.data.windows.map((w) => w.id)).toEqual(['win-1']);
    }
  });

  it('redacts password fields, filters queries/subtrees, and diffs consecutive snapshots', async () => {
    const { manager, provider } = createHarness();
    const first = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Safari', fullTree: false },
    });
    expect(first.ok).toBe(true);
    if (!first.ok || first.result.action !== 'get-app-state') return;
    const firstSnapshot = first.result.data.snapshot;
    expect(firstSnapshot.treeText).toContain('SecureTextField "Password" value="[redacted]"');
    expect(firstSnapshot.treeText).not.toContain('hunter2');
    expect(firstSnapshot.treeDiff).toBeUndefined();
    // Snapshots skip the screenshot unless asked, and tell the provider not to capture one.
    expect(firstSnapshot.screenshot).toBeUndefined();
    expect(firstSnapshot.screenshotStatus).toEqual({ state: 'skipped', reason: 'not_requested' });
    expect(provider.snapshot).toHaveBeenLastCalledWith(
      expect.objectContaining({ screenshot: expect.objectContaining({ include: false }) }),
    );

    // Same tree again -> diff with "no change" message and zero counts.
    const second = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Safari', fullTree: false },
    });
    expect(second.ok).toBe(true);
    if (!second.ok || second.result.action !== 'get-app-state') return;
    const secondSnapshot = second.result.data.snapshot;
    expect(secondSnapshot.treeDiff).toEqual({
      baseSnapshotId: 'snap-1',
      changed: 0,
      added: 0,
      removed: 0,
    });
    expect(secondSnapshot.treeText).toContain('No change in the accessibility tree');

    // Changed tree -> '~' changed lines.
    provider.snapshot.mockResolvedValueOnce({
      snapshot: makeSnapshot({
        id: 'snap-2',
        treeText: [
          'App=com.apple.Safari (pid 4321)',
          'Window: "Example Domain", App: Safari.',
          '',
          '0 Window "Example Domain"',
          '\t1 Button "Stop"',
          '\t2 TextField "Address" value="https://example.com/new"',
          '\t3 SecureTextField "Password" value="hunter2"',
          ...Array.from({ length: 30 }, (_, index) => `\t${index + 4} StaticText "Row ${index + 4} content"`),
        ].join('\n'),
      }),
    });
    const third = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Safari', fullTree: false },
    });
    expect(third.ok).toBe(true);
    if (!third.ok || third.result.action !== 'get-app-state') return;
    expect(third.result.data.snapshot.treeDiff).toMatchObject({
      baseSnapshotId: 'snap-1',
      changed: 2,
      added: 0,
      removed: 0,
    });
    expect(third.result.data.snapshot.treeText).toContain('~ \t1 Button "Stop"');

    // fullTree bypasses diff
    const full = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Safari', fullTree: true, screenshot: { include: false, format: 'png', includeData: true } },
    });
    if (full.ok && full.result.action === 'get-app-state') {
      expect(full.result.data.snapshot.treeDiff).toBeUndefined();
      expect(full.result.data.snapshot.treeText).toContain('0 Window');
      expect(full.result.data.snapshot.screenshot).toBeUndefined();
      expect(full.result.data.snapshot.screenshotStatus).toEqual({
        state: 'skipped',
        reason: 'not_requested',
      });
    }

    // query keeps matching elements + ancestors
    const queried = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Safari', query: 'reload', fullTree: true },
    });
    if (queried.ok && queried.result.action === 'get-app-state') {
      const text = queried.result.data.snapshot.treeText;
      expect(text).toContain('Button "Reload"');
      expect(text).toContain('0 Window "Example Domain"');
      expect(text).not.toContain('SecureTextField');
    }

    // subtree filter
    const subtree = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Safari', elementIndex: 1, fullTree: true },
    });
    if (subtree.ok && subtree.result.action === 'get-app-state') {
      const snap = subtree.result.data.snapshot;
      expect(snap.rootElementIndex).toBe(1);
      expect(snap.treeText).toContain('Button "Reload"');
      expect(snap.treeText).toContain('Showing element 1 and its descendants.');
      expect(snap.treeText).not.toContain('SecureTextField');
    }
  });

  it('saves screenshots, honors includeData=false, and supports the screenshot action', async () => {
    const { manager, provider } = createHarness();
    const dir = await mkdtemp(join(process.cwd(), '.tmp-computer-manager-'));
    tempDirs.push(dir);
    const savePath = join(dir, 'nested', 'shot.png');
    const result = await manager.handleControlRequest({
      action: 'screenshot',
      params: { app: 'Safari', format: 'png', savePath, includeData: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok || result.result.action !== 'screenshot') return;
    expect(result.result.data.path).toBe(savePath);
    expect(result.result.data.width).toBe(1280);
    expect(result.result.data.byteLength).toBe((await readFile(savePath)).length);
    expect(provider.snapshot).toHaveBeenCalled();

    const noData = await manager.screenshot({
      app: 'Safari',
      format: 'jpeg',
      includeData: false,
    });
    expect(noData.dataBase64).toBeUndefined();
    expect(noData.dataOmitted).toBe(true);
    expect(noData.format).toBe('jpeg');

    // direct provider.screenshot path
    const directProvider = new MockProvider() as MockProvider & {
      screenshot?: (params: Record<string, unknown>) => Promise<ComputerScreenshot>;
    };
    directProvider.screenshot = vi.fn(async () => makeScreenshot({ format: 'jpeg', dataBase64: makePng(10, 20) }));
    const harness = createHarness(directProvider);
    const direct = await harness.manager.screenshot({ app: 'Safari', format: 'jpeg', includeData: false });
    expect(direct.format).toBe('jpeg');
    expect(direct.dataBase64).toBeUndefined();
  });

  it('dispatches provider actions, preserves read-back verification metadata, and enforces shortcut guardrails', async () => {
    const { manager, provider } = createHarness();
    const clicked = await manager.handleControlRequest({
      action: 'click',
      params: { app: 'Safari', elementIndex: 1, restoreWindow: true },
    });
    expect(clicked.ok).toBe(true);
    if (clicked.ok && clicked.result.action === 'click') {
      expect(clicked.result.data.action).toMatchObject({
        path: 'synthetic',
        delivery: 'foreground',
        durationMs: 7,
        verification: { state: 'unverified', reason: 'synthetic_input' },
      });
      expect(clicked.result.data.snapshot.screenshot).toBeUndefined();
    }
    expect(provider.action).toHaveBeenCalledWith(
      'click',
      expect.objectContaining({
        app: 'Safari',
        elementIndex: 1,
        screenshot: expect.objectContaining({ include: false }),
      }),
    );

    const clickedWithShot = await manager.handleControlRequest({
      action: 'click',
      params: { app: 'Safari', elementIndex: 1, screenshot: { include: true, format: 'png', includeData: true } },
    });
    if (clickedWithShot.ok && clickedWithShot.result.action === 'click') {
      expect(clickedWithShot.result.data.snapshot.screenshot).toBeDefined();
      expect(clickedWithShot.result.data.snapshot.screenshotStatus?.state).toBe('captured');
    }

    const set = await manager.handleControlRequest({
      action: 'set-value',
      params: { app: 'Safari', elementIndex: 2, value: 'hello', screenshot: { include: false, format: 'png', includeData: true } },
    });
    expect(set.ok).toBe(true);
    if (set.ok && set.result.action === 'set-value') {
      expect(set.result.data.action?.verification).toEqual({ state: 'verified', property: 'value' });
      expect(set.result.data.snapshot.screenshotStatus).toEqual({
        state: 'skipped',
        reason: 'not_requested',
      });
    }

    const blockedPress = await manager.handleControlRequest({
      action: 'press-key',
      params: { app: 'Safari', key: 'Q', allowSystemShortcut: false },
    });
    expect(blockedPress.ok).toBe(true); // Q alone is fine
    const blockedCmdQ = await manager.handleControlRequest({
      action: 'hotkey',
      params: { app: 'Safari', keys: ['CmdOrCtrl', 'Q'] },
    });
    expect(blockedCmdQ).toMatchObject({ ok: false, code: 'system_shortcut_blocked' });
    const allowedCmdQ = await manager.handleControlRequest({
      action: 'hotkey',
      params: { app: 'Safari', keys: ['CmdOrCtrl', 'Q'], allowSystemShortcut: true },
    });
    expect(allowedCmdQ.ok).toBe(true);
    expect(provider.action).toHaveBeenCalledWith('hotkey', expect.objectContaining({ keys: ['CmdOrCtrl', 'Q'] }));

    // Windows Alt+F4 and Linux Ctrl+Q
    for (const [hostPlatform, key] of [
      ['win32', 'Alt+F4'],
      ['linux', 'Ctrl+Q'],
    ] as const) {
      const platformProvider = new MockProvider();
      (platformProvider as unknown as { platform: string }).platform = hostPlatform;
      const harness = createHarness(platformProvider, { hostPlatform });
      const res = await harness.manager.handleControlRequest({
        action: 'press-key',
        params: { app: 'Safari', key },
      });
      expect(res).toMatchObject({ ok: false, code: 'system_shortcut_blocked' });
    }
  });

  it('dispatches all remaining actions with normalized metadata', async () => {
    const { manager } = createHarness();
    const requests = [
      { action: 'perform-secondary-action', params: { app: 'Safari', elementIndex: 1, action: 'AXShowMenu' } },
      { action: 'type-text', params: { app: 'Safari', text: 'hello' } },
      { action: 'press-key', params: { app: 'Safari', key: 'Return' } },
      { action: 'paste-text', params: { app: 'Safari', text: 'pasted' } },
      { action: 'scroll', params: { app: 'Safari', x: 100, y: 200, direction: 'down', pages: 1 } },
      { action: 'drag', params: { app: 'Safari', fromX: 1, fromY: 2, toX: 3, toY: 4 } },
    ];
    for (const rawRequest of requests) {
      const parsed = ComputerControlRequestSchema.parse(rawRequest);
      const res: ComputerControlResponse = await manager.handleControlRequest(parsed);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.result.action).toBe(rawRequest.action);
        if ('snapshot' in res.result.data) {
          expect((res.result.data as { action?: unknown }).action).toBeDefined();
        }
      }
    }
  });

  it('serializes actions for the same app while allowing cross-app concurrency', async () => {
    const provider = new MockProvider();
    const activeByApp = new Map<string, number>();
    const maxByApp = new Map<string, number>();
    let globalActive = 0;
    let maxGlobal = 0;
    provider.action.mockImplementation(async (_method, params) => {
      const app = String(params.app);
      activeByApp.set(app, (activeByApp.get(app) ?? 0) + 1);
      maxByApp.set(app, Math.max(maxByApp.get(app) ?? 0, activeByApp.get(app)!));
      globalActive += 1;
      maxGlobal = Math.max(maxGlobal, globalActive);
      await new Promise((resolve) => setTimeout(resolve, 25));
      globalActive -= 1;
      activeByApp.set(app, (activeByApp.get(app) ?? 1) - 1);
      return {
        snapshot: makeSnapshot({ screenshot: makeScreenshot() }),
        action: { path: 'synthetic', actionName: 'click' },
      };
    });
    const { manager } = createHarness(provider);
    await Promise.all([
      manager.click({ app: 'Safari', elementIndex: 1 }),
      manager.click({ app: 'Safari', elementIndex: 2 }),
      manager.click({ app: 'Notes', elementIndex: 1 }),
    ]);
    expect(maxByApp.get('Safari')).toBe(1);
    expect(maxByApp.get('Notes')).toBe(1);
    expect(maxGlobal).toBeGreaterThanOrEqual(2);
  });

  it('waits for text, enabled elements, and window titles with timeout', async () => {
    const provider = new MockProvider();
    const { manager: _m } = createHarness(provider);
    let attempts = 0;
    provider.snapshot.mockImplementation(async () => {
      attempts += 1;
      const tree =
        attempts < 2
          ? 'App=com.apple.Safari (pid 4321)\n\n0 Window "Example Domain"\n\t1 Button "Reload"'
          : 'App=com.apple.Safari (pid 4321)\n\n0 Window "Example Domain"\n\t1 Button "Reload"\n\t2 Text "Saved"';
      return {
        snapshot: makeSnapshot({
          treeText: tree,
          screenshot: undefined,
        }),
      };
    });
    const manager = new ComputerManager({
      provider,
      hostPlatform: 'darwin',
      waitPollIntervalMs: 5,
    });
    const res = await manager.handleControlRequest({
      action: 'wait',
      params: { app: 'Safari', text: 'Saved', timeoutMs: 1_000, screenshot: { include: false, format: 'png', includeData: true } },
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.result.action === 'wait') {
      expect(res.result.data.matched?.text).toBe('Saved');
      expect(res.result.data.snapshot?.treeText).toContain('Saved');
      expect(res.result.data.waitedMs).toBeGreaterThanOrEqual(0);
    }
    expect(attempts).toBeGreaterThanOrEqual(2);

    // enabled condition respects disabled state
    provider.snapshot.mockResolvedValue({
      snapshot: makeSnapshot({
        treeText: 'App=com.apple.Safari (pid 4321)\n\n0 Window "Example Domain"\n\t1 Button "Save" (disabled)',
        disabledElementIndexes: [1],
        screenshot: undefined,
      }),
    });
    const timeout = await manager
      .handleControlRequest({
        action: 'wait',
        params: { app: 'Safari', enabled: 'Save', timeoutMs: 30, screenshot: { include: false, format: 'png', includeData: true } },
      });
    expect(timeout).toMatchObject({ ok: false, code: 'wait_timeout' });

    provider.snapshot.mockResolvedValue({
      snapshot: makeSnapshot({
        treeText: 'App=com.apple.Safari (pid 4321)\n\n0 Window "Example Domain"\n\t1 Button "Save"',
        disabledElementIndexes: [],
        screenshot: undefined,
      }),
    });
    const enabled = await manager.handleControlRequest({
      action: 'wait',
      params: { app: 'Safari', enabled: 'Save', timeoutMs: 200, screenshot: { include: false, format: 'png', includeData: true } },
    });
    expect(enabled.ok).toBe(true);
    if (enabled.ok && enabled.result.action === 'wait') {
      expect(enabled.result.data.matched?.enabled).toBe('Save');
    }

    provider.listWindows.mockResolvedValue({
      app: APP,
      windows: [
        { id: 'win-1', index: 0, title: 'Untitled', width: 100, height: 100, isMinimized: false, app: APP },
        { id: 'win-2', index: 1, title: 'Download Complete', width: 100, height: 100, isMinimized: false, app: APP },
      ],
      capturedAt: 1_700_000_000_000,
    });
    const title = await manager.handleControlRequest({
      action: 'wait',
      params: { app: 'Safari', windowTitle: 'Download', timeoutMs: 200 },
    });
    expect(title.ok).toBe(true);
    if (title.ok && title.result.action === 'wait') {
      expect(title.result.data.matched?.window?.id).toBe('win-2');
      expect(title.result.data.windows).toHaveLength(2);
    }
  });

  it('resolves stream contexts, captures JPEG frames, and executes stream input', async () => {
    const provider = new MockProvider();
    provider.snapshot.mockResolvedValue({
      snapshot: makeSnapshot({
        screenshot: makeScreenshot({ format: 'jpeg', dataBase64: makePng(640, 480), width: 640, height: 480 }),
      }),
    });
    const { manager } = createHarness(provider, { hostPlatform: 'linux' });
    const handle = await manager.createCaptureStream({
      target: { kind: 'window', app: 'Safari' },
      targetKey: 'window:Safari:active',
      quality: 'smooth',
    });
    expect(handle.codec).toBe('jpeg');
    expect(manager.getStreamContext('window:Safari:active')).toMatchObject({
      width: 1000,
      height: 800,
      window: { id: 'win-1' },
      app: { name: 'Safari' },
    });
    const events: unknown[] = [];
    handle.onEvent((event) => events.push(event));
    await handle.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await handle.stop();
    expect(events.some((e) => (e as { type: string }).type === 'frame')).toBe(true);
    const context = manager.getStreamContext('window:Safari:active');
    expect(context).toMatchObject({
      width: 640,
      height: 480,
      window: { id: 'win-1' },
      app: { name: 'Safari' },
    });

    const executeSpy = vi.fn(async (_call: ComputerStreamInputCall) => {});
    const originalExecute = manager.executeStreamInput.bind(manager);
    manager.executeStreamInput = async (call: ComputerStreamInputCall) => {
      await executeSpy(call);
      return await originalExecute(call);
    };
    // Direct manager.executeStreamInput with converted-style call executes pointer/action
    await manager.executeStreamInput({
      targetKey: 'window:Safari:active',
      target: { kind: 'window', app: 'Safari' },
      method: 'mouseMove',
      params: { app: 'Safari', windowId: 'win-1', x: 10, y: 20, restoreWindow: false },
      rawEvent: { kind: 'mouse', event: 'move', x: 0.01, y: 0.025 } as ComputerStreamInputEvent,
      context: context!,
    });
    expect(provider.pointer).toHaveBeenCalledWith(
      'mouseMove',
      expect.objectContaining({ app: 'Safari', x: 10, y: 20 }),
    );

    await manager.executeStreamInput({
      targetKey: 'window:Safari:active',
      target: { kind: 'window', app: 'Safari' },
      method: 'hotkey',
      params: { app: 'Safari', windowId: 'win-1', keys: ['CmdOrCtrl', 'Q'], restoreWindow: false },
      rawEvent: { kind: 'hotkey', keys: ['CmdOrCtrl', 'Q'] },
      context: context!,
    }).catch((error) => {
      expect(error).toBeInstanceOf(ComputerError);
      expect((error as ComputerError).code).toBe('system_shortcut_blocked');
    });
    expect(executeSpy).toHaveBeenCalled();
  });

  it('blocks localized app names whose running bundle id is on the blocklist', async () => {
    const { manager, provider } = createHarness();
    for (const request of [
      { action: 'get-app-state', params: { app: '钥匙串访问', fullTree: false } },
      { action: 'screenshot', params: { app: '钥匙串访问' } },
      { action: 'click', params: { app: '钥匙串访问', x: 1, y: 1 } },
    ]) {
      const res = await manager.handleControlRequest(request);
      expect(res).toMatchObject({ ok: false, code: 'app_blocked' });
    }
    expect(provider.snapshot).not.toHaveBeenCalled();
    expect(provider.action).not.toHaveBeenCalled();
  });

  it('resolves pid and numeric app selectors before applying the sensitive app blocklist', async () => {
    const { manager, provider } = createHarness();
    const blockedRequests = [
      { action: 'click', params: { app: 'pid:999', elementIndex: 1 } },
      { action: 'click', params: { app: '999', x: 10, y: 20 } },
      { action: 'type-text', params: { app: 'pid:999', text: 'hello' } },
      { action: 'set-value', params: { app: '999', elementIndex: 1, value: 'x' } },
      { action: 'hotkey', params: { app: 'pid:999', keys: ['CmdOrCtrl', 'A'] } },
      { action: 'scroll', params: { app: 'pid:999', elementIndex: 1, direction: 'down' } },
      { action: 'drag', params: { app: 'pid:999', fromX: 1, fromY: 1, toX: 2, toY: 2 } },
      { action: 'get-app-state', params: { app: 'pid:999', fullTree: false } },
      { action: 'screenshot', params: { app: '999' } },
      { action: 'list-windows', params: { app: 'pid:999' } },
      { action: 'launch-app', params: { app: 'pid:999' } },
      { action: 'wait', params: { app: '999', text: 'Save', timeoutMs: 50 } },
    ];
    for (const request of blockedRequests) {
      const res = await manager.handleControlRequest(request);
      expect(res).toMatchObject({ ok: false, code: 'app_blocked' });
    }
    expect(provider.action).not.toHaveBeenCalled();
    expect(provider.snapshot).not.toHaveBeenCalled();
    expect(provider.listWindows).not.toHaveBeenCalled();
    expect(provider.launchApp).not.toHaveBeenCalled();

    // Unresolvable pid selector fails closed.
    provider.listApps.mockClear();
    const missing = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'pid:424242', fullTree: false },
    });
    expect(missing).toMatchObject({ ok: false, code: 'app_blocked' });
    expect(provider.snapshot).not.toHaveBeenCalled();

    // Resolution failure fails closed as well.
    provider.listApps.mockRejectedValueOnce(new Error('list failed'));
    const failedLookup = await manager.handleControlRequest({
      action: 'click',
      params: { app: 'pid:999', elementIndex: 1 },
    });
    expect(failedLookup).toMatchObject({ ok: false, code: 'app_blocked' });
    expect(provider.action).not.toHaveBeenCalled();

    // A resolvable non-sensitive pid selector is allowed through to the provider.
    const allowed = await manager.handleControlRequest({
      action: 'click',
      params: {
        app: '4321',
        elementIndex: 1,
        screenshot: { include: false, format: 'png', includeData: true },
      },
    });
    expect(allowed.ok).toBe(true);
    expect(provider.action).toHaveBeenCalledWith(
      'click',
      expect.objectContaining({ app: '4321', elementIndex: 1 }),
    );
  });

  it('restricts screenshot savePath to cwd, happyHomeDir or tmp and ignores it for peer RPC calls', async () => {
    const { manager } = createHarness();
    const dir = await mkdtemp(join(process.cwd(), '.tmp-computer-save-'));
    tempDirs.push(dir);

    const outside = join('/usr', `happy-computer-outside-${Date.now()}.png`);
    await expect(
      manager.screenshot({ app: 'Safari', format: 'png', savePath: outside }),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(existsSync(outside)).toBe(false);

    // The system temp directory is allowed for local CLI callers.
    const tmpDir = await mkdtemp(join(tmpdir(), 'happy-computer-tmp-save-'));
    tempDirs.push(tmpDir);
    const tmpPath = join(tmpDir, 'shot.png');
    const tmpSaved = await manager.screenshot({ app: 'Safari', format: 'png', savePath: tmpPath });
    expect(tmpSaved.path).toBe(tmpPath);

    const traversal = resolve(process.cwd(), '..', '..', 'etc', 'happy-evil.png');
    await expect(
      manager.handleControlRequest({
        action: 'screenshot',
        params: { app: 'Safari', format: 'png', savePath: traversal },
      }),
    ).resolves.toMatchObject({ ok: false, code: 'permission_denied' });

    const allowedPath = join(dir, 'allowed.png');
    const saved = await manager.screenshot({ app: 'Safari', format: 'png', savePath: allowedPath });
    expect(saved.path).toBe(allowedPath);
    expect(existsSync(allowedPath)).toBe(true);

    // Peer RPC requests ignore savePath (no file is written).
    const peerPath = join(dir, 'peer.png');
    const peerShot = await manager.handleControlRequest(
      {
        action: 'screenshot',
        params: { app: 'Safari', format: 'png', savePath: peerPath },
      },
      { source: 'peer' },
    );
    expect(peerShot.ok).toBe(true);
    if (peerShot.ok && peerShot.result.action === 'screenshot') {
      expect(peerShot.result.data.path).toBeUndefined();
    }
    expect(existsSync(peerPath)).toBe(false);

    const peerState = await manager.handleControlRequest(
      {
        action: 'get-app-state',
        params: {
          app: 'Safari',
          fullTree: true,
          screenshot: {
            include: true,
            format: 'png',
            includeData: true,
            savePath: peerPath,
          },
        },
      },
      { source: 'peer' },
    );
    expect(peerState.ok).toBe(true);
    if (peerState.ok && peerState.result.action === 'get-app-state') {
      expect(peerState.result.data.snapshot.screenshot?.path).toBeUndefined();
    }
    expect(existsSync(peerPath)).toBe(false);
  });

  it('blocks held-modifier stream key-down shortcuts on display targets and ignores allowSystemShortcut', async () => {
    const { manager, provider } = createHarness();
    const context = {
      targetKey: 'display:primary',
      target: { kind: 'display' as const },
      quality: 'smooth' as const,
      width: 1000,
      height: 500,
      scale: 1,
    };
    const call = (event: ComputerStreamInputEvent, params: Record<string, unknown> = {}) => ({
      targetKey: 'display:primary',
      target: { kind: 'display' as const },
      method: event.kind === 'key' && event.action === 'down' ? 'keyDown' : 'keyUp',
      params: {
        key: event.kind === 'key' ? event.key : '',
        restoreWindow: false,
        allowSystemShortcut: true,
        ...params,
      },
      rawEvent: event,
      context,
    });
    await manager.executeStreamInput(
      call({ kind: 'key', key: 'Meta', action: 'down' } as ComputerStreamInputEvent),
    );
    await expect(
      manager.executeStreamInput(
        call({ kind: 'key', key: 'Q', action: 'down' } as ComputerStreamInputEvent, {
          allowSystemShortcut: true,
        }),
      ),
    ).rejects.toMatchObject({ code: 'system_shortcut_blocked' });
    expect(provider.action.mock.calls.some(([, params]) => (params as { key?: string }).key === 'Q')).toBe(false);

    await manager.executeStreamInput(
      call({ kind: 'key', key: 'Meta', action: 'up' } as ComputerStreamInputEvent),
    );
    await manager.executeStreamInput(
      call({ kind: 'key', key: 'Q', action: 'down' } as ComputerStreamInputEvent),
    );
    expect(provider.action).toHaveBeenCalledWith('displayInput', {
      event: { kind: 'key', key: 'Q', action: 'down' },
    });

    // Event-provided modifiers are checked even without a prior key-down.
    await expect(
      manager.executeStreamInput(
        call(
          { kind: 'key', key: 'F4', action: 'down', modifiers: ['Alt'] } as ComputerStreamInputEvent,
        ),
      ),
    ).rejects.toMatchObject({ code: 'system_shortcut_blocked' });
    await manager.dispose();
  });

  it('reports doctor diagnostics with injected helper and permission overrides', async () => {
    const { manager } = createHarness(new MockProvider(), {
      doctorOptions: {
        helper: { available: true, compiled: true, signed: true, path: '/tmp/helper', signatureStatus: 'Authority=Local' },
        accessibility: { status: 'granted' },
        screenRecording: { status: 'granted' },
        skipPermissionProbe: true,
        skipDependencyProbe: true,
      },
    });
    const res = await manager.handleControlRequest({ action: 'doctor', params: {} });
    expect(res.ok).toBe(true);
    if (res.ok && res.result.action === 'doctor') {
      expect(res.result.data.ok).toBe(true);
      expect(res.result.data.platform).toBe('darwin');
      expect(res.result.data.backgroundTransport.available).toBe(true);
      expect(res.result.data.checkedAt).toBe(1_700_000_000_000);
    }
  });

  it('dispatches the permissions control action to provider.openPermissions', async () => {
    const provider = new MockProvider();
    const openPermissions = vi.fn(async (opts?: { permission?: 'accessibility' | 'screenshots'; locale?: string }) => ({
      platform: 'darwin' as const,
      opened: true,
      alreadyGranted: false,
      supported: true,
      message: `Opened for ${opts?.permission ?? 'all'} (${opts?.locale ?? 'default'})`,
    }));
    (provider as unknown as { openPermissions: typeof openPermissions }).openPermissions = openPermissions;
    const { manager } = createHarness(provider);

    const res = await manager.handleControlRequest({
      action: 'permissions',
      params: { permission: 'accessibility', locale: 'zh-Hans' },
    });
    expect(res.ok).toBe(true);
    expect(openPermissions).toHaveBeenCalledWith({
      permission: 'accessibility',
      locale: 'zh-Hans',
    });
    if (res.ok && res.result.action === 'permissions') {
      expect(res.result.data).toMatchObject({
        platform: 'darwin',
        opened: true,
        alreadyGranted: false,
        supported: true,
      });
    }
  });

  it('executes batch steps sequentially, skips intermediate screenshots, enforces guardrails, and stops on suspected_noop', async () => {
    const provider = new MockProvider();
    const { manager } = createHarness(provider);

    // Seed baseline before the batch
    const initial = await manager.handleControlRequest({
      action: 'get-app-state',
      params: { app: 'Safari', fullTree: false },
    });
    expect(initial.ok).toBe(true);

    const res = await manager.handleControlRequest({
      action: 'batch',
      params: {
        app: 'Safari',
        steps: [
          { action: 'click', params: { app: 'Safari', elementIndex: 1, mouseButton: 'left', clickCount: 1, restoreWindow: false } },
          { action: 'type-text', params: { app: 'Safari', text: 'hello', restoreWindow: false } },
          { action: 'press-key', params: { app: 'Safari', key: 'Return', restoreWindow: false, allowSystemShortcut: false } },
        ],
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok || res.result.action !== 'batch') return;
    expect(res.result.data.ok).toBe(true);
    expect(res.result.data.completedSteps).toBe(3);
    expect(res.result.data.totalSteps).toBe(3);
    expect(res.result.data.steps.map((s) => s.action)).toEqual(['click', 'type-text', 'press-key']);
    // Every intermediate step skips screenshots
    for (const call of provider.action.mock.calls) {
      expect((call[1] as { screenshot?: { include?: boolean } }).screenshot?.include).toBe(false);
    }
    expect(res.result.data.snapshot?.treeDiff).toBeDefined();

    // Blocked system shortcut stops the batch immediately at that step
    const blocked = await manager.handleControlRequest({
      action: 'batch',
      params: {
        app: 'Safari',
        steps: [
          { action: 'click', params: { app: 'Safari', elementIndex: 1, mouseButton: 'left', clickCount: 1, restoreWindow: false } },
          { action: 'hotkey', params: { app: 'Safari', keys: ['CmdOrCtrl', 'Q'], restoreWindow: false, allowSystemShortcut: false } },
          { action: 'type-text', params: { app: 'Safari', text: 'never', restoreWindow: false } },
        ],
      },
    });
    expect(blocked.ok).toBe(true);
    if (blocked.ok && blocked.result.action === 'batch') {
      expect(blocked.result.data.ok).toBe(false);
      expect(blocked.result.data.stoppedAt).toBe(1);
      expect(blocked.result.data.stoppedReason).toBe('error');
      expect(blocked.result.data.steps[1]?.errorCode).toBe('system_shortcut_blocked');
      expect(blocked.result.data.steps).toHaveLength(2);
    }

    // suspected_noop stops when stopOnUnverified=true, continues when false
    provider.action.mockImplementationOnce(async () => ({
      snapshot: makeSnapshot({ id: 'snap-noop' }),
      action: {
        path: 'accessibility',
        delivery: 'background',
        verification: { state: 'unverified', reason: 'suspected_noop' },
      },
    }));
    const stoppedNoop = await manager.handleControlRequest({
      action: 'batch',
      params: {
        app: 'Safari',
        stopOnUnverified: true,
        steps: [
          { action: 'click', params: { app: 'Safari', elementIndex: 1, mouseButton: 'left', clickCount: 1, restoreWindow: false } },
          { action: 'type-text', params: { app: 'Safari', text: 'after-noop', restoreWindow: false } },
        ],
      },
    });
    expect(stoppedNoop.ok).toBe(true);
    if (stoppedNoop.ok && stoppedNoop.result.action === 'batch') {
      expect(stoppedNoop.result.data.ok).toBe(false);
      expect(stoppedNoop.result.data.stoppedAt).toBe(0);
      expect(stoppedNoop.result.data.stoppedReason).toBe('unverified');
      expect(stoppedNoop.result.data.steps).toHaveLength(1);
    }

    provider.action.mockImplementationOnce(async () => ({
      snapshot: makeSnapshot({ id: 'snap-noop-2' }),
      action: {
        path: 'accessibility',
        delivery: 'background',
        verification: { state: 'unverified', reason: 'suspected_noop' },
      },
    }));
    const continuedNoop = await manager.handleControlRequest({
      action: 'batch',
      params: {
        app: 'Safari',
        stopOnUnverified: false,
        steps: [
          { action: 'click', params: { app: 'Safari', elementIndex: 1, mouseButton: 'left', clickCount: 1, restoreWindow: false } },
          { action: 'type-text', params: { app: 'Safari', text: 'after-noop', restoreWindow: false } },
        ],
      },
    });
    expect(continuedNoop.ok).toBe(true);
    if (continuedNoop.ok && continuedNoop.result.action === 'batch') {
      expect(continuedNoop.result.data.ok).toBe(true);
      expect(continuedNoop.result.data.completedSteps).toBe(2);
    }

    // Mismatched step app is rejected up front
    const mismatch = await manager.handleControlRequest({
      action: 'batch',
      params: {
        app: 'Safari',
        steps: [
          { action: 'click', params: { app: 'Finder', elementIndex: 1, mouseButton: 'left', clickCount: 1, restoreWindow: false } },
        ],
      },
    });
    expect(mismatch).toMatchObject({ ok: false, code: 'invalid_argument' });
  });
});
