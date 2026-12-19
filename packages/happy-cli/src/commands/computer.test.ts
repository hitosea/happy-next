import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ComputerControlResponseSchema,
  ComputerControlRequestSchema,
  type ComputerControlRequest,
  type ComputerControlResponse,
} from 'happy-wire';
import {
  buildComputerControlRequest,
  formatComputerHelp,
  handleComputerCommand,
  splitBatchStepLine,
  type ComputerCommandDeps,
} from './computer';

function parseResponse(raw: unknown): ComputerControlResponse {
  return ComputerControlResponseSchema.parse(raw);
}

function snapshotResponse(
  action: ComputerControlRequest['action'],
  snapshotOverrides: Record<string, unknown> = {},
  actionMetadata?: Record<string, unknown>,
  extraData: Record<string, unknown> = {},
): ComputerControlResponse {
  const snapshot = {
    id: 'snap-1',
    app: { name: 'Safari', bundleId: 'com.apple.Safari', pid: 4321 },
    window: {
      id: 'win-1',
      index: 0,
      title: 'Example',
      width: 1280,
      height: 720,
    },
    treeText: '0: AXWindow "Example"\n  1: AXButton "Submit"',
    elementCount: 2,
    ...snapshotOverrides,
  };
  const data: Record<string, unknown> = { snapshot, ...extraData };
  if (actionMetadata !== undefined) {
    data.action = actionMetadata;
  }
  return parseResponse({
    ok: true,
    result: { action, data },
  });
}

describe('happy computer CLI', () => {
  const cwd = '/workspace/my-app';
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('help and exit codes', () => {
    it('prints comprehensive help for --help, no args, help command, and subcommands', async () => {
      const out: string[] = [];
      expect(await handleComputerCommand(['--help'], { stdout: (l) => out.push(l) })).toBe(0);
      const helpText = out.join('\n');
      for (const command of [
        'doctor',
        'capabilities',
        'list-apps',
        'list-windows',
        'launch',
        'state',
        'click',
        'secondary-action',
        'set-value',
        'type',
        'key',
        'hotkey',
        'paste',
        'scroll',
        'drag',
        'wait',
        'screenshot',
      ]) {
        expect(helpText).toContain(command);
      }
      for (const flag of [
        '--machine <id>',
        '--json',
        '--text-stdin',
        '--value-stdin',
        '--restore-window',
        '--allow-system-shortcut',
        '--screenshot',
        '--include-data',
        '--full-tree',
        '--query <text>',
      ]) {
        expect(helpText).toContain(flag);
      }
      expect(helpText).toContain('happy context');
      expect(helpText).toContain('happy computer state Safari');
      expect(helpText).toContain('happy computer screenshot Safari --output shot.png');

      out.length = 0;
      expect(await handleComputerCommand([], { stdout: (l) => out.push(l) })).toBe(0);
      expect(out.join('\n')).toContain('happy computer');

      out.length = 0;
      expect(
        await handleComputerCommand(['help', 'screenshot'], { stdout: (l) => out.push(l) }),
      ).toBe(0);
      expect(out.join('\n')).toContain('--format png|jpeg');

      out.length = 0;
      expect(
        await handleComputerCommand(['state', '--help'], { stdout: (l) => out.push(l) }),
      ).toBe(0);
      expect(out.join('\n')).toContain('--full-tree');

      out.length = 0;
      expect(
        await handleComputerCommand(['--machine', 'Mac mini', 'click', '--help'], {
          stdout: (l) => out.push(l),
        }),
      ).toBe(0);
      expect(out.join('\n')).toContain('--element <n>');

      out.length = 0;
      expect(
        await handleComputerCommand(['--machine=Mac mini', 'drag', '--help'], {
          stdout: (l) => out.push(l),
        }),
      ).toBe(0);
      expect(out.join('\n')).toContain('--from-element <n>');

      expect(formatComputerHelp('launch')).toContain('--activate');
      expect(formatComputerHelp('list-apps')).toContain('--include-system');
      expect(formatComputerHelp('wait')).toContain('--window-title');
    });

    it('returns usage errors with exit code 2 in human and JSON modes', async () => {
      const out: string[] = [];
      const err: string[] = [];
      const deps: ComputerCommandDeps = {
        callControl: vi.fn(),
        cwd: () => cwd,
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
      };

      expect(await handleComputerCommand(['bogus'], deps)).toBe(2);
      expect(err.join('\n')).toContain('Unknown computer command "bogus"');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['bogus', '--json'], deps)).toBe(2);
      expect(JSON.parse(out.join('\n'))).toMatchObject({
        ok: false,
        code: 'invalid_argument',
      });

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['state'], deps)).toBe(2);
      expect(err.join('\n')).toContain('Missing required argument <app>');
      expect(err.join('\n')).toContain('happy computer state --help');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['click', 'Safari', '--button', 'side', '--element', '1'], deps)).toBe(2);
      expect(err.join('\n')).toContain('Invalid mouse button');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['scroll', 'Safari', '10', '20', 'diagonal'], deps)).toBe(2);
      expect(err.join('\n')).toContain('Invalid scroll direction');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['wait', 'Safari'], deps)).toBe(2);
      expect(err.join('\n')).toContain('wait requires at least one of --text, --enabled, or --window-title');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['wait', 'Safari', '--text', 'done', '--timeout', '120001'], deps)).toBe(2);
      expect(err.join('\n')).toContain('timeout must be <= 120000ms');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['drag', 'Safari', '--from-element', '1'], deps)).toBe(2);
      expect(err.join('\n')).toContain('requires both --from-element and --to-element');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['click', 'Safari', 'not-a-number', '20', '--json'], deps)).toBe(2);
      expect(JSON.parse(out.join('\n'))).toMatchObject({
        ok: false,
        code: 'invalid_argument',
      });
      expect(err).toEqual([]);

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['--unknown-flag'], deps)).toBe(2);
      expect(err.join('\n')).toContain('Unknown option "--unknown-flag"');

      out.length = 0;
      err.length = 0;
      expect(await handleComputerCommand(['capabilities', 'extra'], deps)).toBe(2);
      expect(err.join('\n')).toContain('Unexpected positional argument "extra"');
    });
  });

  describe('request building', () => {
    it('builds capabilities, doctor, list-apps, list-windows, and launch requests', () => {
      expect(buildComputerControlRequest('capabilities', [], cwd).request).toEqual({
        action: 'capabilities',
        params: {},
      });
      expect(buildComputerControlRequest('doctor', ['--json'], cwd)).toEqual({
        json: true,
        request: { action: 'doctor', params: {} },
      });
      expect(
        buildComputerControlRequest('list-apps', ['--query', 'Safari', '--include-system'], cwd)
          .request,
      ).toEqual({
        action: 'list-apps',
        params: { query: 'Safari', includeSystem: true },
      });
      expect(buildComputerControlRequest('list-apps', [], cwd).request).toEqual({
        action: 'list-apps',
        params: { includeSystem: false },
      });
      expect(buildComputerControlRequest('list-windows', ['Safari'], cwd).request).toEqual({
        action: 'list-windows',
        params: { app: 'Safari', includeMinimized: true },
      });
      expect(
        buildComputerControlRequest('list-windows', ['--app', 'Safari', '--no-minimized'], cwd)
          .request,
      ).toEqual({
        action: 'list-windows',
        params: { app: 'Safari', includeMinimized: false },
      });
      expect(buildComputerControlRequest('launch', ['Safari'], cwd).request).toEqual({
        action: 'launch-app',
        params: { app: 'Safari', activate: false },
      });
      expect(
        buildComputerControlRequest('launch-app', ['Safari', '--activate'], cwd).request,
      ).toEqual({
        action: 'launch-app',
        params: { app: 'Safari', activate: true },
      });
      expect(
        buildComputerControlRequest('launch', ['Safari', '--foreground'], cwd).request,
      ).toEqual({
        action: 'launch-app',
        params: { app: 'Safari', activate: true },
      });
    });

    it('builds state requests with targeting, tree options, and screenshot options', () => {
      expect(buildComputerControlRequest('state', ['Safari'], cwd).request).toEqual({
        action: 'get-app-state',
        params: {
          app: 'Safari',
          fullTree: false,
        },
      });
      expect(
        buildComputerControlRequest(
          'state',
          [
            'Safari',
            '--window-id',
            'win-9',
            '--window-index',
            '2',
            '--full-tree',
            '--query',
            'Login',
            '--max-elements',
            '500',
            '--max-depth',
            '12',
          ],
          cwd,
        ).request,
      ).toEqual({
        action: 'get-app-state',
        params: {
          app: 'Safari',
          windowId: 'win-9',
          windowIndex: 2,
          fullTree: true,
          query: 'Login',
          maxElements: 500,
          maxDepth: 12,
        },
      });
      // --screenshot opts in: small JPEG written to a temp file, no inline base64.
      const optedIn = buildComputerControlRequest('state', ['Safari', '--screenshot'], cwd).request;
      expect(optedIn).toMatchObject({
        action: 'get-app-state',
        params: {
          app: 'Safari',
          fullTree: false,
          screenshot: { include: true, format: 'jpeg', includeData: false, maxEdge: 1280 },
        },
      });
      const optedInPath =
        optedIn.action === 'get-app-state' ? optedIn.params.screenshot?.savePath ?? '' : '';
      expect(optedInPath.startsWith(join(tmpdir(), 'happy-computer'))).toBe(true);
      expect(optedInPath.endsWith('.jpg')).toBe(true);
      // --include-data keeps base64 inline and writes no file.
      expect(
        buildComputerControlRequest('state', ['Safari', '--screenshot', '--include-data'], cwd).request,
      ).toEqual({
        action: 'get-app-state',
        params: {
          app: 'Safari',
          fullTree: false,
          screenshot: { include: true, format: 'jpeg', includeData: true, maxEdge: 1280 },
        },
      });
      expect(
        buildComputerControlRequest(
          'state',
          ['Safari', '--screenshot-format', 'jpeg', '--scale', '2', '--max-edge', '1024', '--save-path', './state.jpg'],
          cwd,
        ),
      ).toEqual({
        json: false,
        request: {
          action: 'get-app-state',
          params: {
            app: 'Safari',
            fullTree: false,
            screenshot: {
              include: true,
              format: 'jpeg',
              includeData: false,
              scale: 2,
              maxEdge: 1024,
              savePath: resolve(cwd, './state.jpg'),
            },
          },
        },
      });
      // Remote state screenshot saves locally instead of on the remote machine
      const remoteState = buildComputerControlRequest(
        'state',
        ['--machine', 'Mac mini', 'Safari', '--save-path', './remote-state.png'],
        cwd,
      );
      expect(remoteState.localSavePath).toBe(resolve(cwd, './remote-state.png'));
      expect(remoteState.machine).toBe('Mac mini');
      expect(remoteState.request).toEqual({
        action: 'get-app-state',
        params: {
          app: 'Safari',
          fullTree: false,
          screenshot: { include: true, format: 'png', includeData: true, maxEdge: 1280 },
        },
      });
    });

    it('builds click requests from element and coordinate targets with modifiers and screenshot flags', () => {
      expect(buildComputerControlRequest('click', ['Safari', '--element', '12'], cwd).request).toEqual({
        action: 'click',
        params: {
          app: 'Safari',
          elementIndex: 12,
          mouseButton: 'left',
          clickCount: 1,
          restoreWindow: false,
        },
      });
      expect(
        buildComputerControlRequest(
          'click',
          ['Safari', '240', '180', '--button', 'right', '--count', '2', '--modifier', 'Cmd', '--modifiers', 'Shift+Alt', '--restore-window', '--screenshot', '--include-data'],
          cwd,
        ).request,
      ).toEqual({
        action: 'click',
        params: {
          app: 'Safari',
          x: 240,
          y: 180,
          mouseButton: 'right',
          clickCount: 2,
          modifiers: ['Cmd', 'Shift', 'Alt'],
          restoreWindow: true,
          screenshot: { include: true, format: 'jpeg', includeData: true, maxEdge: 1280 },
        },
      });
      expect(
        buildComputerControlRequest(
          'click',
          ['Safari', '--x', '10', '20', '--window-id', 'w1', '--window-index', '0'],
          cwd,
        ).request,
      ).toEqual({
        action: 'click',
        params: {
          app: 'Safari',
          windowId: 'w1',
          windowIndex: 0,
          x: 10,
          y: 20,
          mouseButton: 'left',
          clickCount: 1,
          restoreWindow: false,
        },
      });
      expect(
        buildComputerControlRequest('click', ['Safari', '30', '--y', '40'], cwd).request,
      ).toMatchObject({
        action: 'click',
        params: { x: 30, y: 40 },
      });
      expect(
        buildComputerControlRequest('click', ['Safari', '--element-index', '3'], cwd).request,
      ).toMatchObject({
        action: 'click',
        params: { elementIndex: 3 },
      });
    });

    it('builds secondary-action, set-value, type, key, hotkey, and paste requests', () => {
      expect(
        buildComputerControlRequest('secondary-action', ['Safari', '3', 'AXPress'], cwd).request,
      ).toEqual({
        action: 'perform-secondary-action',
        params: {
          app: 'Safari',
          elementIndex: 3,
          action: 'AXPress',
        },
      });
      expect(
        buildComputerControlRequest(
          'perform-secondary-action',
          ['Safari', '--element', '4', '--action', 'AXShowMenu'],
          cwd,
        ).request,
      ).toEqual({
        action: 'perform-secondary-action',
        params: {
          app: 'Safari',
          elementIndex: 4,
          action: 'AXShowMenu',
        },
      });

      expect(
        buildComputerControlRequest('set-value', ['Safari', '4', 'hello', 'world'], cwd).request,
      ).toEqual({
        action: 'set-value',
        params: { app: 'Safari', elementIndex: 4, value: 'hello world' },
      });
      expect(
        buildComputerControlRequest('set-value', ['Safari', '4', '--value', ''], cwd).request,
      ).toEqual({
        action: 'set-value',
        params: { app: 'Safari', elementIndex: 4, value: '' },
      });
      expect(
        buildComputerControlRequest('set-value', ['Safari', '4', '--value-stdin'], cwd, {
          stdinText: 'typed value\n',
        }).request,
      ).toEqual({
        action: 'set-value',
        params: { app: 'Safari', elementIndex: 4, value: 'typed value' },
      });
      expect(
        buildComputerControlRequest('set-value', ['Safari', '4', '--value-stdin'], cwd, {
          stdinText: '',
        }).request,
      ).toEqual({
        action: 'set-value',
        params: { app: 'Safari', elementIndex: 4, value: '' },
      });

      expect(
        buildComputerControlRequest('type', ['Safari', 'hello', 'world', '--restore-window'], cwd)
          .request,
      ).toEqual({
        action: 'type-text',
        params: {
          app: 'Safari',
          text: 'hello world',
          restoreWindow: true,
        },
      });
      expect(
        buildComputerControlRequest(
          'type-text',
          ['Safari', '--text', 'abc', '--element', '7', '--window-index', '1'],
          cwd,
        ).request,
      ).toEqual({
        action: 'type-text',
        params: {
          app: 'Safari',
          windowIndex: 1,
          text: 'abc',
          elementIndex: 7,
          restoreWindow: false,
        },
      });
      expect(
        buildComputerControlRequest('type', ['Safari', '--text-stdin'], cwd, {
          stdinText: 'line one\r\n',
        }).request,
      ).toEqual({
        action: 'type-text',
        params: {
          app: 'Safari',
          text: 'line one',
          restoreWindow: false,
        },
      });

      expect(
        buildComputerControlRequest(
          'key',
          ['Safari', 'Return', '--restore-window', '--allow-system-shortcut'],
          cwd,
        ).request,
      ).toEqual({
        action: 'press-key',
        params: {
          app: 'Safari',
          key: 'Return',
          restoreWindow: true,
          allowSystemShortcut: true,
        },
      });
      expect(
        buildComputerControlRequest('press-key', ['Safari', '--key', 'Escape'], cwd).request,
      ).toEqual({
        action: 'press-key',
        params: {
          app: 'Safari',
          key: 'Escape',
          restoreWindow: false,
          allowSystemShortcut: false,
        },
      });

      expect(buildComputerControlRequest('hotkey', ['Safari', 'Cmd+Shift+P'], cwd).request).toEqual({
        action: 'hotkey',
        params: {
          app: 'Safari',
          keys: ['Cmd', 'Shift', 'P'],
          restoreWindow: false,
          allowSystemShortcut: false,
        },
      });
      expect(
        buildComputerControlRequest(
          'hotkey',
          ['Safari', 'Cmd', 'Shift', 'P', '--restore-window', '--allow-system-shortcut'],
          cwd,
        ).request,
      ).toMatchObject({
        action: 'hotkey',
        params: {
          keys: ['Cmd', 'Shift', 'P'],
          restoreWindow: true,
          allowSystemShortcut: true,
        },
      });
      expect(
        buildComputerControlRequest('hotkey', ['Safari', '--keys', 'Cmd,Shift,P'], cwd).request,
      ).toMatchObject({
        action: 'hotkey',
        params: { keys: ['Cmd', 'Shift', 'P'] },
      });

      expect(
        buildComputerControlRequest('paste', ['Safari', 'pasted', 'text', '--restore-window'], cwd)
          .request,
      ).toEqual({
        action: 'paste-text',
        params: {
          app: 'Safari',
          text: 'pasted text',
          restoreWindow: true,
        },
      });
      expect(
        buildComputerControlRequest('paste-text', ['Safari', '--text-stdin'], cwd, {
          stdinText: 'from stdin\n',
        }).request,
      ).toEqual({
        action: 'paste-text',
        params: {
          app: 'Safari',
          text: 'from stdin',
          restoreWindow: false,
        },
      });
    });

    it('builds scroll, drag, wait, and screenshot requests', () => {
      expect(
        buildComputerControlRequest('scroll', ['Safari', '100', '200', 'down'], cwd).request,
      ).toEqual({
        action: 'scroll',
        params: {
          app: 'Safari',
          x: 100,
          y: 200,
          direction: 'down',
          pages: 1,
          restoreWindow: false,
        },
      });
      expect(
        buildComputerControlRequest(
          'scroll',
          ['Safari', '--element', '8', 'up', '--pages', '2.5', '--restore-window'],
          cwd,
        ).request,
      ).toEqual({
        action: 'scroll',
        params: {
          app: 'Safari',
          elementIndex: 8,
          direction: 'up',
          pages: 2.5,
          restoreWindow: true,
        },
      });
      expect(
        buildComputerControlRequest(
          'scroll',
          ['Safari', '--direction', 'left', '--x', '5', '--y', '6'],
          cwd,
        ).request,
      ).toMatchObject({
        action: 'scroll',
        params: { x: 5, y: 6, direction: 'left', pages: 1 },
      });

      expect(
        buildComputerControlRequest(
          'drag',
          ['Safari', '--from-element', '2', '--to-element', '5', '--duration', '500', '--restore-window'],
          cwd,
        ).request,
      ).toEqual({
        action: 'drag',
        params: {
          app: 'Safari',
          fromElementIndex: 2,
          toElementIndex: 5,
          durationMs: 500,
          restoreWindow: true,
        },
      });
      expect(
        buildComputerControlRequest('drag', ['Safari', '1', '2', '30', '40'], cwd).request,
      ).toEqual({
        action: 'drag',
        params: {
          app: 'Safari',
          fromX: 1,
          fromY: 2,
          toX: 30,
          toY: 40,
          restoreWindow: false,
        },
      });
      expect(
        buildComputerControlRequest(
          'drag',
          [
            'Safari',
            '--from-x',
            '1',
            '--from-y',
            '2',
            '--to-x',
            '30',
            '--to-y',
            '40',
            '--duration',
            '300',
          ],
          cwd,
        ).request,
      ).toMatchObject({
        action: 'drag',
        params: {
          fromX: 1,
          fromY: 2,
          toX: 30,
          toY: 40,
          durationMs: 300,
        },
      });

      expect(
        buildComputerControlRequest(
          'wait',
          ['Safari', '--text', 'Upload complete', '--timeout', '30000'],
          cwd,
        ).request,
      ).toEqual({
        action: 'wait',
        params: {
          app: 'Safari',
          text: 'Upload complete',
          timeoutMs: 30_000,
        },
      });
      expect(
        buildComputerControlRequest('wait', ['Safari', '--enabled', 'Save'], cwd).request,
      ).toEqual({
        action: 'wait',
        params: {
          app: 'Safari',
          enabled: 'Save',
          timeoutMs: 10_000,
        },
      });
      expect(
        buildComputerControlRequest(
          'wait',
          ['Safari', '--window-title', 'Done', '--timeout-ms', '5000'],
          cwd,
        ).request,
      ).toEqual({
        action: 'wait',
        params: {
          app: 'Safari',
          windowTitle: 'Done',
          timeoutMs: 5_000,
        },
      });

      expect(
        buildComputerControlRequest(
          'screenshot',
          [
            'Safari',
            '--format',
            'jpeg',
            '--scale',
            '1.5',
            '--max-edge',
            '1440',
            '--output',
            './shots/safari.jpg',
            '--window-id',
            'w-1',
          ],
          cwd,
        ),
      ).toEqual({
        json: false,
        request: {
          action: 'screenshot',
          params: {
            app: 'Safari',
            windowId: 'w-1',
            format: 'jpeg',
            scale: 1.5,
            maxEdge: 1440,
            savePath: resolve(cwd, './shots/safari.jpg'),
            includeData: false,
          },
        },
      });
      // Without --output the screenshot still goes to a temp file, never inline base64.
      const autoSaved = buildComputerControlRequest('screenshot', ['Safari'], cwd).request;
      expect(autoSaved).toMatchObject({
        action: 'screenshot',
        params: { app: 'Safari', format: 'png', includeData: false },
      });
      expect(
        autoSaved.action === 'screenshot' &&
          autoSaved.params.savePath?.startsWith(join(tmpdir(), 'happy-computer')),
      ).toBe(true);
      expect(
        buildComputerControlRequest('screenshot', ['Safari', '--include-data'], cwd).request,
      ).toEqual({
        action: 'screenshot',
        params: { app: 'Safari', format: 'png', includeData: true },
      });
    });

    it('builds remote screenshot requests without savePath and sets localSavePath only for remote refs', () => {
      const remote = buildComputerControlRequest(
        'screenshot',
        ['--machine', 'Mac mini', 'Safari', '--output', './shot.png', '--format', 'png'],
        cwd,
      );
      expect(remote).toEqual({
        json: false,
        machine: 'Mac mini',
        localSavePath: resolve(cwd, './shot.png'),
        request: {
          action: 'screenshot',
          params: {
            app: 'Safari',
            format: 'png',
            includeData: true,
          },
        },
      });

      for (const local of ['local', 'current', '']) {
        const args = local ? ['--machine', local, 'Safari', '--output', './shot.png'] : ['Safari', '--output', './shot.png'];
        const built = buildComputerControlRequest('screenshot', args, cwd);
        expect(built.localSavePath).toBeUndefined();
        if (built.request.action === 'screenshot') {
          expect(built.request.params.savePath).toBe(resolve(cwd, './shot.png'));
        }
      }
    });

    it('produces wire-schema-valid requests for every computer action', () => {
      const cases: Array<[string, string[]]> = [
        ['doctor', []],
        ['capabilities', []],
        ['list-apps', ['--query', 'Safari', '--include-system']],
        ['list-windows', ['Safari', '--no-minimized']],
        ['launch', ['Safari', '--activate']],
        ['state', ['Safari', '--full-tree', '--query', 'Login', '--max-elements', '100', '--max-depth', '8', '--screenshot']],
        ['click', ['Safari', '--element', '3', '--modifier', 'Cmd', '--restore-window']],
        ['click', ['Safari', '10', '20', '--button', 'middle', '--count', '2']],
        ['secondary-action', ['Safari', '3', 'AXPress']],
        ['set-value', ['Safari', '3', '--value', 'hello']],
        ['type', ['Safari', 'hello', '--element', '3', '--restore-window']],
        ['key', ['Safari', 'Return', '--allow-system-shortcut']],
        ['hotkey', ['Safari', 'Cmd+Shift+P', '--allow-system-shortcut']],
        ['paste', ['Safari', 'hello', '--restore-window']],
        ['scroll', ['Safari', '10', '20', 'down', '--pages', '2']],
        ['scroll', ['Safari', '--element', '3', '--direction', 'up']],
        ['drag', ['Safari', '1', '2', '3', '4', '--duration', '250']],
        ['drag', ['Safari', '--from-element', '1', '--to-element', '2']],
        ['wait', ['Safari', '--text', 'Done', '--timeout', '5000']],
        ['screenshot', ['Safari', '--format', 'jpeg', '--scale', '1.5', '--max-edge', '1024', '--output', './shot.jpg']],
      ];
      for (const [subcommand, args] of cases) {
        const built = buildComputerControlRequest(subcommand, args, cwd);
        const parsed = ComputerControlRequestSchema.safeParse(built.request);
        expect(parsed.success, `${subcommand} ${args.join(' ')}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`).toBe(true);
      }
    });
  });

  describe('command execution and formatting', () => {
    it('executes via injected callControl, supporting aliases and global --machine before/after the subcommand', async () => {
      const calls: Array<{
        request: ComputerControlRequest;
        options?: { timeoutMs?: number; machine?: string };
      }> = [];
      const callControl = vi.fn(
        async (
          request: ComputerControlRequest,
          options?: { timeoutMs?: number; machine?: string },
        ): Promise<ComputerControlResponse> => {
          calls.push({ request, options });
          if (request.action === 'capabilities') {
            return parseResponse({
              ok: true,
              result: {
                action: 'capabilities',
                data: {
                  platform: 'darwin',
                  provider: 'mac-native',
                  providerVersion: '1.0.0',
                  supports: {
                    apps: { list: true, launch: true },
                    windows: { list: true },
                    observation: { screenshot: true },
                    actions: { click: true },
                    surfaces: { menus: true },
                  },
                  directStream: {
                    urls: ['ws://127.0.0.1:9999/computer', 'ws://192.168.1.5:9999/computer'],
                    token: 'secret',
                    version: 1,
                    webrtc: true,
                  },
                },
              },
            });
          }
          if (request.action === 'list-windows') {
            return parseResponse({
              ok: true,
              result: {
                action: 'list-windows',
                data: {
                  app: { name: 'Safari', bundleId: 'com.apple.Safari', pid: 99 },
                  windows: [
                    { id: 'w1', index: 0, title: 'Example', width: 1200, height: 800 },
                  ],
                },
              },
            });
          }
          return snapshotResponse('click');
        },
      );

      const out1: string[] = [];
      expect(
        await handleComputerCommand(['--machine', 'Mac mini', 'capabilities'], {
          callControl,
          cwd: () => cwd,
          stdout: (l) => out1.push(l),
          stderr: () => {},
        }),
      ).toBe(0);
      expect(calls[0]).toEqual({
        request: { action: 'capabilities', params: {} },
        options: { machine: 'Mac mini' },
      });
      const capsText = out1.join('\n');
      expect(capsText).toContain('mac-native 1.0.0');
      expect(capsText).toContain('platform: darwin');
      expect(capsText).toContain('ws://127.0.0.1:9999/computer');
      expect(capsText).toContain('ws://192.168.1.5:9999/computer');
      expect(capsText).toContain('webrtc');

      const out2: string[] = [];
      expect(
        await handleComputerCommand(['list-windows', 'Safari', '-m', 'Mac mini'], {
          callControl,
          cwd: () => cwd,
          stdout: (l) => out2.push(l),
          stderr: () => {},
        }),
      ).toBe(0);
      expect(calls[1]).toEqual({
        request: {
          action: 'list-windows',
          params: { app: 'Safari', includeMinimized: true },
        },
        options: { machine: 'Mac mini' },
      });
      expect(out2.join('\n')).toContain('Windows for Safari (pid 99):');
      expect(out2.join('\n')).toContain('#0 id=w1 "Example" 1200x800');

      // Alias support and machine-id flag
      const out3: string[] = [];
      expect(
        await handleComputerCommand(['get-app-state', 'Safari', '--machine-id', 'Mac mini'], {
          callControl,
          cwd: () => cwd,
          stdout: (l) => out3.push(l),
          stderr: () => {},
        }),
      ).toBe(0);
      expect(calls[2]).toEqual({
        request: {
          action: 'get-app-state',
          params: { app: 'Safari', fullTree: false },
        },
        options: { machine: 'Mac mini' },
      });
      expect(out3.join('\n')).toContain('0: AXWindow "Example"');
    });

    it('formats doctor, list-apps, launch, state, and action snapshot results in human mode', async () => {
      const callControl = vi.fn(async (request: ComputerControlRequest): Promise<ComputerControlResponse> => {
        switch (request.action) {
          case 'doctor':
            return parseResponse({
              ok: true,
              result: {
                action: 'doctor',
                data: {
                  ok: false,
                  platform: 'darwin',
                  platformVersion: '14.4',
                  accessibility: { id: 'accessibility', status: 'granted' },
                  screenRecording: { id: 'screenshots', status: 'not-granted', detail: 'enable in settings' },
                  backgroundTransport: { available: true, mode: 'accessibility' },
                  helper: { available: false, compiled: true, signed: false, path: '/tmp/helper', reason: 'not signed' },
                  missing: ['screenRecording'],
                  recommendations: ['Grant Screen Recording permission'],
                  checkedAt: 1700000000000,
                },
              },
            });
          case 'list-apps':
            return parseResponse({
              ok: true,
              result: {
                action: 'list-apps',
                data: {
                  apps: [
                    { name: 'Safari', bundleId: 'com.apple.Safari', pid: 101 },
                    { name: 'Notes', bundleId: null, pid: 202 },
                  ],
                },
              },
            });
          case 'launch-app':
            return parseResponse({
              ok: true,
              result: {
                action: 'launch-app',
                data: {
                  app: { name: 'Safari', bundleId: 'com.apple.Safari', pid: 101 },
                  launched: true,
                  delivery: 'background',
                },
              },
            });
          case 'get-app-state':
            return snapshotResponse('get-app-state', {
              screenshot: {
                format: 'png',
                width: 1280,
                height: 720,
                scale: 1,
                path: '/tmp/shot.png',
                byteLength: 1234,
              },
            });
          case 'click':
            return snapshotResponse('click', {}, { path: 'accessibility', delivery: 'background', durationMs: 12 });
          case 'wait':
            return parseResponse({
              ok: true,
              result: {
                action: 'wait',
                data: {
                  matched: { text: 'Upload complete' },
                  waitedMs: 1500,
                  snapshot: {
                    id: 'snap-wait',
                    app: { name: 'Safari', pid: 101 },
                    window: { title: 'Example', width: 800, height: 600 },
                    treeText: '0: AXWindow "Example"',
                    elementCount: 1,
                  },
                },
              },
            });
          case 'screenshot':
            return parseResponse({
              ok: true,
              result: {
                action: 'screenshot',
                data: {
                  format: 'png',
                  width: 1280,
                  height: 720,
                  scale: 1,
                  path: '/tmp/out.png',
                  byteLength: 2048,
                },
              },
            });
          default:
            return { ok: false, code: 'internal_error', error: 'unexpected action' };
        }
      });

      const run = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await handleComputerCommand(args, {
          callControl,
          cwd: () => cwd,
          stdout: (l) => out.push(l),
          stderr: (l) => err.push(l),
        });
        return { code, out: out.join('\n'), err: err.join('\n') };
      };

      const doctor = await run(['doctor']);
      expect(doctor.code).toBe(0);
      expect(doctor.out).toContain('Computer doctor: needs attention');
      expect(doctor.out).toContain('Platform: darwin 14.4');
      expect(doctor.out).toContain('Accessibility: granted');
      expect(doctor.out).toContain('Screen recording: not-granted (enable in settings)');
      expect(doctor.out).toContain('Helper: unavailable, compiled, unsigned (/tmp/helper) - not signed');
      expect(doctor.out).toContain('Missing: screenRecording');
      expect(doctor.out).toContain('Recommendation: Grant Screen Recording permission');

      const apps = await run(['list-apps']);
      expect(apps.out).toContain('Safari (com.apple.Safari) pid=101');
      expect(apps.out).toContain('Notes (no bundle) pid=202');

      const launch = await run(['launch', 'Safari']);
      expect(launch.out).toContain('Launched Safari (pid 101), delivery=background');

      const state = await run(['state', 'Safari']);
      expect(state.out).toContain('0: AXWindow "Example"');
      expect(state.out).toContain('1: AXButton "Submit"');
      expect(state.out).toContain('Screenshot: PNG 1280x720, 1234 bytes, saved to /tmp/shot.png');

      const click = await run(['click', 'Safari', '--element', '1']);
      expect(click.out).toContain('OK: click (delivery=background, path=accessibility, 12ms)');
      expect(click.out).toContain('0: AXWindow "Example"');

      const wait = await run(['wait', 'Safari', '--text', 'Upload complete']);
      expect(wait.out).toContain('Matched text="Upload complete" after 1500ms');
      expect(wait.out).toContain('0: AXWindow "Example"');

      const shot = await run(['screenshot', 'Safari', '--output', 'out.png']);
      expect(shot.out).toContain('Saved PNG screenshot (1280x720, 2048 bytes) to /tmp/out.png');
    });

    it('hints at --screenshot only when an action without a screenshot looks like a no-op', async () => {
      const respond = (reason: 'suspected_noop' | 'synthetic_input') =>
        vi.fn(async () =>
          snapshotResponse('click', {}, {
            path: 'accessibility',
            delivery: 'background',
            verification: { state: 'unverified', reason },
          }),
        );
      const run = async (callControl: ComputerCommandDeps['callControl']) => {
        const out: string[] = [];
        await handleComputerCommand(['click', 'Safari', '--element', '1'], {
          callControl,
          cwd: () => cwd,
          stdout: (l) => out.push(l),
          stderr: () => {},
        });
        return out.join('\n');
      };
      expect(await run(respond('suspected_noop'))).toContain('--screenshot to check visually');
      expect(await run(respond('synthetic_input'))).not.toContain('Hint:');
    });

    it('renders skipped/failed snapshot screenshot status and empty listings', async () => {
      const responses: ComputerControlResponse[] = [
        snapshotResponse('get-app-state', { screenshotStatus: { state: 'skipped', reason: 'not_requested' } }),
        snapshotResponse('get-app-state', {
          screenshotStatus: { state: 'failed', code: 'screenshot_failed', message: 'no permission' },
        }),
        parseResponse({ ok: true, result: { action: 'list-apps', data: { apps: [] } } }),
        parseResponse({
          ok: true,
          result: {
            action: 'list-windows',
            data: { app: { name: 'Safari', pid: 1 }, windows: [] },
          },
        }),
        parseResponse({
          ok: true,
          result: {
            action: 'launch-app',
            data: {
              app: { name: 'Safari', bundleId: 'com.apple.Safari', pid: 1 },
              launched: false,
              delivery: 'foreground',
            },
          },
        }),
        parseResponse({
          ok: true,
          result: {
            action: 'screenshot',
            data: { format: 'jpeg', width: 10, height: 20, scale: 1, byteLength: 5 },
          },
        }),
      ];
      const callControl = vi.fn(async () => responses.shift()!);

      const run = async (args: string[]) => {
        const out: string[] = [];
        const code = await handleComputerCommand(args, {
          callControl,
          cwd: () => cwd,
          stdout: (l) => out.push(l),
          stderr: () => {},
        });
        return { code, out: out.join('\n') };
      };

      expect((await run(['state', 'Safari'])).out).not.toContain('Screenshot:');
      expect((await run(['state', 'Safari'])).out).toContain(
        'Screenshot: failed [screenshot_failed]: no permission',
      );
      expect((await run(['list-apps'])).out).toContain('No apps found.');
      const windows = await run(['list-windows', 'Safari']);
      expect(windows.out).toContain('No windows found.');
      expect((await run(['launch', 'Safari'])).out).toContain(
        'Already running Safari (pid 1), delivery=foreground',
      );
      expect((await run(['screenshot', 'Safari'])).out).toContain(
        'Captured JPEG screenshot (10x20, 5 bytes)',
      );
    });

    it('supports JSON output and error responses for daemon errors', async () => {
      const okControl = vi.fn(async (): Promise<ComputerControlResponse> => snapshotResponse('click'));
      const out: string[] = [];
      const code = await handleComputerCommand(['click', 'Safari', '--element', '1', '--json'], {
        callControl: okControl,
        cwd: () => cwd,
        stdout: (l) => out.push(l),
        stderr: () => {},
      });
      expect(code).toBe(0);
      const parsed = JSON.parse(out.join('\n'));
      expect(parsed).toMatchObject({ ok: true, result: { action: 'click' } });

      const errorControl = vi.fn(
        async (): Promise<ComputerControlResponse> => ({
          ok: false,
          code: 'provider_unavailable',
          error: 'Happy daemon is not running. Start it with `happy daemon start`.',
        }),
      );
      out.length = 0;
      const err: string[] = [];
      const errorCode = await handleComputerCommand(['doctor'], {
        callControl: errorControl,
        cwd: () => cwd,
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
      });
      expect(errorCode).toBe(1);
      expect(err.join('\n')).toContain(
        'Error [provider_unavailable]: Happy daemon is not running.',
      );

      out.length = 0;
      err.length = 0;
      const errorJsonCode = await handleComputerCommand(['doctor', '--json'], {
        callControl: errorControl,
        cwd: () => cwd,
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
      });
      expect(errorJsonCode).toBe(1);
      expect(JSON.parse(out.join('\n'))).toMatchObject({
        ok: false,
        code: 'provider_unavailable',
      });
      expect(err).toEqual([]);
    });

    it('reads stdin via deps.readStdin for set-value, type, and paste', async () => {
      const requests: ComputerControlRequest[] = [];
      const callControl = vi.fn(async (request: ComputerControlRequest): Promise<ComputerControlResponse> => {
        requests.push(request);
        if (request.action === 'set-value') return snapshotResponse('set-value');
        if (request.action === 'type-text') return snapshotResponse('type-text');
        return snapshotResponse('paste-text');
      });
      const readStdin = vi.fn(async () => 'from stdin\n');
      const deps: ComputerCommandDeps = {
        callControl,
        cwd: () => cwd,
        stdout: () => {},
        stderr: () => {},
        readStdin,
      };

      expect(await handleComputerCommand(['set-value', 'Safari', '5', '--value-stdin'], deps)).toBe(0);
      expect(await handleComputerCommand(['type', 'Safari', '--text-stdin'], deps)).toBe(0);
      expect(await handleComputerCommand(['paste', 'Safari', '--text-stdin'], deps)).toBe(0);
      expect(readStdin).toHaveBeenCalledTimes(3);
      expect(requests).toEqual([
        { action: 'set-value', params: { app: 'Safari', elementIndex: 5, value: 'from stdin' } },
        { action: 'type-text', params: { app: 'Safari', text: 'from stdin', restoreWindow: false } },
        { action: 'paste-text', params: { app: 'Safari', text: 'from stdin', restoreWindow: false } },
      ]);

      // Empty stdin is allowed for --value-stdin
      readStdin.mockResolvedValueOnce('');
      expect(await handleComputerCommand(['set-value', 'Safari', '6', '--value-stdin'], deps)).toBe(0);
      expect(requests[3]).toEqual({
        action: 'set-value',
        params: { app: 'Safari', elementIndex: 6, value: '' },
      });
    });

    it('saves remote screenshots locally, strips base64, and supports JSON output', async () => {
      const tmpDir = await mkdtemp(join(tmpdir(), 'happy-computer-cli-'));
      tempDirs.push(tmpDir);
      const localOut = join(tmpDir, 'nested', 'remote-shot.png');
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

      const calls: Array<{
        request: ComputerControlRequest;
        options?: { timeoutMs?: number; machine?: string };
      }> = [];
      const callControl = vi.fn(
        async (
          request: ComputerControlRequest,
          options?: { timeoutMs?: number; machine?: string },
        ): Promise<ComputerControlResponse> => {
          calls.push({ request, options });
          if (request.action === 'screenshot') {
            return parseResponse({
              ok: true,
              result: {
                action: 'screenshot',
                data: {
                  format: 'png',
                  width: 1179,
                  height: 2556,
                  scale: 1,
                  dataBase64: fakePng.toString('base64'),
                  byteLength: fakePng.length,
                },
              },
            });
          }
          if (request.action === 'get-app-state') {
            return snapshotResponse('get-app-state', {
              screenshot: {
                format: 'png',
                width: 100,
                height: 200,
                scale: 1,
                dataBase64: fakePng.toString('base64'),
                byteLength: fakePng.length,
              },
            });
          }
          return { ok: false, code: 'internal_error', error: 'unexpected' };
        },
      );

      const out: string[] = [];
      const code = await handleComputerCommand(
        ['-m', 'Mac mini', 'screenshot', 'Safari', '-o', localOut],
        {
          callControl,
          cwd: () => tmpDir,
          stdout: (l) => out.push(l),
          stderr: () => {},
        },
      );
      expect(code).toBe(0);
      expect(calls[0]).toEqual({
        request: {
          action: 'screenshot',
          params: { app: 'Safari', format: 'png', includeData: true },
        },
        options: { machine: 'Mac mini' },
      });
      expect(await readFile(localOut)).toEqual(fakePng);
      expect(out.join('\n')).toContain('Saved PNG screenshot (1179x2556');
      expect(out.join('\n')).toContain(localOut);

      // JSON output exposes path/byteLength/dataOmitted and no base64
      const localOutJson = join(tmpDir, 'remote-shot-json.png');
      out.length = 0;
      const jsonCode = await handleComputerCommand(
        ['screenshot', 'Safari', '--machine=Mac mini', '--output', localOutJson, '--json'],
        {
          callControl,
          cwd: () => tmpDir,
          stdout: (l) => out.push(l),
          stderr: () => {},
        },
      );
      expect(jsonCode).toBe(0);
      expect(await readFile(localOutJson)).toEqual(fakePng);
      const parsed = JSON.parse(out.join('\n'));
      expect(parsed).toMatchObject({
        ok: true,
        result: {
          action: 'screenshot',
          data: {
            path: localOutJson,
            byteLength: fakePng.length,
            dataOmitted: true,
            width: 1179,
            height: 2556,
          },
        },
      });
      expect(parsed.result.data.dataBase64).toBeUndefined();

      // Remote state screenshot with --save-path also saves locally
      const stateOut = join(tmpDir, 'nested', 'state.png');
      out.length = 0;
      const stateCode = await handleComputerCommand(
        ['--machine', 'Mac mini', 'state', 'Safari', '--save-path', stateOut, '--json'],
        {
          callControl,
          cwd: () => tmpDir,
          stdout: (l) => out.push(l),
          stderr: () => {},
        },
      );
      expect(stateCode).toBe(0);
      expect(calls[2].request).toEqual({
        action: 'get-app-state',
        params: {
          app: 'Safari',
          fullTree: false,
          // A .png save path picks PNG over the JPEG default.
          screenshot: { include: true, format: 'png', includeData: true, maxEdge: 1280 },
        },
      });
      expect(await readFile(stateOut)).toEqual(fakePng);
      const stateParsed = JSON.parse(out.join('\n'));
      expect(stateParsed.result.data.snapshot.screenshot).toMatchObject({
        path: stateOut,
        byteLength: fakePng.length,
        dataOmitted: true,
      });
      expect(stateParsed.result.data.snapshot.screenshot.dataBase64).toBeUndefined();

      // Missing base64 data is reported as a screenshot failure
      const missingBase64 = vi.fn(async (): Promise<ComputerControlResponse> =>
        parseResponse({
          ok: true,
          result: {
            action: 'screenshot',
            data: { format: 'png', width: 10, height: 10, scale: 1 },
          },
        }),
      );
      const missingErr: string[] = [];
      const missingCode = await handleComputerCommand(
        ['--machine', 'Mac mini', 'screenshot', 'Safari', '--output', join(tmpDir, 'missing.png')],
        {
          callControl: missingBase64,
          cwd: () => tmpDir,
          stdout: () => {},
          stderr: (l) => missingErr.push(l),
        },
      );
      expect(missingCode).toBe(1);
      expect(missingErr.join('\n')).toContain('did not include base64 image data');
    });

    it('parses and formats permissions / setup-permissions commands and help', async () => {
      const built = buildComputerControlRequest(
        'setup-permissions',
        ['--permission', 'accessibility', '--locale', 'zh-Hans', '--machine', 'Mac mini'],
        '/tmp',
      );
      expect(built.machine).toBe('Mac mini');
      expect(built.request).toEqual({
        action: 'permissions',
        params: { permission: 'accessibility', locale: 'zh-Hans' },
      });

      const out: string[] = [];
      const code = await handleComputerCommand(['permissions', 'screenshots', '--locale', 'en'], {
        callControl: vi.fn(async (req) => {
          expect(req).toEqual({
            action: 'permissions',
            params: { permission: 'screenshots', locale: 'en' },
          });
          return parseResponse({
            ok: true,
            result: {
              action: 'permissions',
              data: {
                platform: 'darwin',
                opened: true,
                alreadyGranted: false,
                supported: true,
                message: 'Opened Happy Next Computer Use permissions window on this Mac.',
                permissions: {
                  accessibility: { id: 'accessibility', status: 'granted' },
                  screenshots: { id: 'screenshots', status: 'not-granted' },
                },
              },
            },
          });
        }),
        stdout: (l) => out.push(l),
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(out.join('\n')).toContain('Opened Happy Next Computer Use permissions window on this Mac.');
      expect(out.join('\n')).toContain('Accessibility: granted');
      expect(out.join('\n')).toContain('Screen recording: not-granted');

      const helpOut: string[] = [];
      expect(await handleComputerCommand(['--help'], { stdout: (l) => helpOut.push(l) })).toBe(0);
      expect(helpOut.join('\n')).toContain('Setup & Permissions:');
      expect(helpOut.join('\n')).toContain('permissions');
      expect(helpOut.join('\n')).toContain('batch <app> <steps...>');
    });

    it('builds, formats, and validates batch commands', async () => {
      expect(splitBatchStepLine(`type "hello world" --element 4`)).toEqual([
        'type',
        'hello world',
        '--element',
        '4',
      ]);

      const built = buildComputerControlRequest(
        'batch',
        [
          'Safari',
          '--window-id',
          'win-1',
          'click --element 12',
          'type "hello world"',
          'key Return',
          'wait --text Results',
        ],
        cwd,
      );
      expect(ComputerControlRequestSchema.safeParse(built.request).success).toBe(true);
      expect(built.request).toMatchObject({
        action: 'batch',
        params: {
          app: 'Safari',
          windowId: 'win-1',
          stopOnUnverified: true,
          steps: [
            { action: 'click', params: { app: 'Safari', windowId: 'win-1', elementIndex: 12 } },
            { action: 'type-text', params: { app: 'Safari', windowId: 'win-1', text: 'hello world' } },
            { action: 'press-key', params: { app: 'Safari', windowId: 'win-1', key: 'Return' } },
            { action: 'wait', params: { app: 'Safari', windowId: 'win-1', text: 'Results' } },
          ],
        },
      });

      const fromJson = buildComputerControlRequest(
        'batch',
        [
          'Safari',
          '--continue-on-unverified',
          '--input',
          JSON.stringify([{ action: 'click', params: { elementIndex: 3 } }]),
        ],
        cwd,
      );
      expect(fromJson.request).toMatchObject({
        action: 'batch',
        params: {
          app: 'Safari',
          stopOnUnverified: false,
          steps: [{ action: 'click', params: { app: 'Safari', elementIndex: 3 } }],
        },
      });

      // Disallow nested batch / state / per-step --screenshot
      expect(() => buildComputerControlRequest('batch', ['Safari', 'state'], cwd)).toThrow(/not supported inside batch/);
      expect(() =>
        buildComputerControlRequest('batch', ['Safari', 'click --element 1 --screenshot'], cwd),
      ).toThrow(/on the batch command itself/);

      // Stopped on suspected_noop returns exit code 1 and prints the --screenshot hint
      const out: string[] = [];
      const code = await handleComputerCommand(['batch', 'Safari', 'click --element 1'], {
        callControl: vi.fn(async () =>
          parseResponse({
            ok: true,
            result: {
              action: 'batch',
              data: {
                ok: false,
                completedSteps: 1,
                totalSteps: 1,
                stoppedAt: 0,
                stoppedReason: 'unverified',
                durationMs: 42,
                steps: [
                  {
                    index: 0,
                    action: 'click',
                    ok: false,
                    durationMs: 42,
                    path: 'accessibility',
                    verification: { state: 'unverified', reason: 'suspected_noop' },
                    stoppedReason: 'unverified',
                  },
                ],
                snapshot: {
                  id: 'snap-b',
                  app: { name: 'Safari', pid: 4321 },
                  window: { id: 'win-1', index: 0, title: 'Example', width: 1280, height: 720 },
                  treeText: 'No change in the accessibility tree.',
                  elementCount: 1,
                },
              },
            },
          }),
        ),
        cwd: () => cwd,
        stdout: (l) => out.push(l),
        stderr: () => {},
      });
      expect(code).toBe(1);
      const text = out.join('\n');
      expect(text).toContain('Batch: stopped at step 1/1 (unverified, 42ms)');
      expect(text).toContain('--screenshot to check visually');
    });
  });
});
