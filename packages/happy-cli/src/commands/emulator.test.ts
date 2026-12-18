import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmulatorControlRequest, EmulatorControlResponse } from 'happy-wire';
import { IosEmulatorError, type WdaSetupOptions, type WdaSetupResult } from '@/emulator';
import {
  buildEmulatorControlRequest,
  handleEmulatorCommand,
  parseSetupWdaArgs,
} from './emulator';

describe('happy emulator CLI', () => {
  const cwd = '/workspace/my-mobile-app';
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('prints help with exit code 0 for --help, no args, and subcommand --help', async () => {
    const out: string[] = [];
    expect(await handleEmulatorCommand(['--help'], { stdout: (l) => out.push(l) })).toBe(0);
    const helpText = out.join('\n');
    expect(helpText).toContain('happy emulator');
    expect(helpText).toContain('screenshot');
    expect(helpText).toContain('smooth | standard | hd | hd60 | native');
    expect(helpText).toContain('--machine <id>');
    expect(helpText).toContain('happy context');
    expect(helpText).toContain('happy emulator --machine <machineId> devices');
    expect(helpText).not.toContain('--project <path>');

    out.length = 0;
    expect(await handleEmulatorCommand([], { stdout: (l) => out.push(l) })).toBe(0);
    expect(out.join('\n')).toContain('happy emulator');

    out.length = 0;
    expect(await handleEmulatorCommand(['quality', '--help'], { stdout: (l) => out.push(l) })).toBe(0);
    expect(out.join('\n')).toContain('<smooth|standard|hd|hd60|native>');

    out.length = 0;
    expect(await handleEmulatorCommand(['start', '--help'], { stdout: (l) => out.push(l) })).toBe(0);
    expect(out.join('\n')).toContain('--quality smooth|standard|hd|hd60|native');

    out.length = 0;
    expect(await handleEmulatorCommand(['screenshot', '--help'], { stdout: (l) => out.push(l) })).toBe(0);
    expect(out.join('\n')).toContain('--output <path>');

    out.length = 0;
    expect(await handleEmulatorCommand(['--machine', 'Mac mini', 'devices', '--help'], { stdout: (l) => out.push(l) })).toBe(0);
    expect(out.join('\n')).toContain('devices');
  });

  it('defaults projectPath to cwd and builds typed requests for all subcommands', () => {
    expect(buildEmulatorControlRequest('status', [], cwd).request).toEqual({
      action: 'status',
      params: { projectPath: resolve(cwd) },
    });

    expect(
      buildEmulatorControlRequest('start', ['Pixel_8', '--platform', 'android', '--quality', 'hd', '--headless'], cwd)
        .request,
    ).toEqual({
      action: 'start',
      params: {
        projectPath: resolve(cwd),
        deviceId: 'Pixel_8',
        platform: 'android',
        bootIfNeeded: true,
        quality: 'hd',
        headless: true,
      },
    });

    expect(
      buildEmulatorControlRequest('start', ['Pixel_8', '--quality', 'native'], cwd).request,
    ).toEqual({
      action: 'start',
      params: {
        projectPath: resolve(cwd),
        deviceId: 'Pixel_8',
        bootIfNeeded: true,
        quality: 'native',
      },
    });

    expect(buildEmulatorControlRequest('quality', ['native'], cwd).request).toEqual({
      action: 'setQuality',
      params: {
        projectPath: resolve(cwd),
        quality: 'native',
      },
    });

    expect(
      buildEmulatorControlRequest('screenshot', ['--output', './tmp/s.png', '--format', 'jpeg', '--json'], cwd),
    ).toEqual({
      json: true,
      request: {
        action: 'screenshot',
        params: {
          projectPath: resolve(cwd),
          format: 'jpeg',
          savePath: resolve(cwd, './tmp/s.png'),
        },
      },
    });

    expect(buildEmulatorControlRequest('tap', ['0.5', '0.25'], cwd).request).toEqual({
      action: 'tap',
      params: { projectPath: resolve(cwd), x: 0.5, y: 0.25 },
    });

    expect(buildEmulatorControlRequest('double-tap', ['0.2', '0.3', '--interval', '150'], cwd).request).toEqual({
      action: 'doubleTap',
      params: { projectPath: resolve(cwd), x: 0.2, y: 0.3, intervalMs: 150 },
    });

    expect(buildEmulatorControlRequest('long-press', ['0.4', '0.6', '--duration', '900'], cwd).request).toEqual({
      action: 'longPress',
      params: { projectPath: resolve(cwd), x: 0.4, y: 0.6, durationMs: 900 },
    });

    expect(buildEmulatorControlRequest('swipe', ['0.5', '0.8', '0.5', '0.2', '--duration', '250'], cwd).request).toEqual({
      action: 'swipe',
      params: { projectPath: resolve(cwd), fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.2, durationMs: 250 },
    });

    expect(
      buildEmulatorControlRequest(
        'gesture',
        ['[{"type":"begin","x":0.5,"y":0.8},{"type":"end","x":0.5,"y":0.2}]'],
        cwd,
      ).request,
    ).toEqual({
      action: 'gesture',
      params: {
        projectPath: resolve(cwd),
        points: [
          { type: 'begin', x: 0.5, y: 0.8 },
          { type: 'end', x: 0.5, y: 0.2 },
        ],
      },
    });

    expect(buildEmulatorControlRequest('type', ['hello', 'world', '--paste', '--submit'], cwd).request).toEqual({
      action: 'type',
      params: {
        projectPath: resolve(cwd),
        text: 'hello world',
        paste: true,
        submit: true,
        clearFirst: false,
      },
    });

    expect(buildEmulatorControlRequest('button', ['home', '--long-press'], cwd).request).toEqual({
      action: 'button',
      params: { projectPath: resolve(cwd), button: 'home', longPress: true },
    });

    expect(buildEmulatorControlRequest('rotate', ['landscape', '--angle', '270'], cwd).request).toEqual({
      action: 'rotate',
      params: { projectPath: resolve(cwd), orientation: 'landscape', angle: 270 },
    });

    expect(buildEmulatorControlRequest('ax', ['--format', 'flat', '--max-depth', '5', '--interactive-only'], cwd).request).toEqual({
      action: 'ax',
      params: { projectPath: resolve(cwd), format: 'flat', maxDepth: 5, includeNonInteractive: false },
    });

    expect(buildEmulatorControlRequest('app', ['install', './build/app.apk', '--grant-permissions'], cwd).request).toEqual({
      action: 'app',
      params: {
        projectPath: resolve(cwd),
        op: 'install',
        path: resolve(cwd, './build/app.apk'),
        reinstall: true,
        grantPermissions: true,
      },
    });

    expect(
      buildEmulatorControlRequest(
        'app',
        ['launch', 'com.example.app', '--activity', '.Main', '--env', 'FOO=bar', '--arg', '--debug'],
        cwd,
      ).request,
    ).toEqual({
      action: 'app',
      params: {
        projectPath: resolve(cwd),
        op: 'launch',
        appId: 'com.example.app',
        activity: '.Main',
        args: ['--debug'],
        env: { FOO: 'bar' },
        clearState: false,
      },
    });

    expect(
      buildEmulatorControlRequest('permissions', ['grant', 'com.example.app', 'android.permission.CAMERA'], cwd).request,
    ).toEqual({
      action: 'permissions',
      params: {
        projectPath: resolve(cwd),
        op: 'grant',
        appId: 'com.example.app',
        permission: 'android.permission.CAMERA',
      },
    });

    expect(buildEmulatorControlRequest('open-url', ['myapp://detail/42'], cwd).request).toEqual({
      action: 'openUrl',
      params: { projectPath: resolve(cwd), url: 'myapp://detail/42' },
    });

    expect(buildEmulatorControlRequest('clipboard', ['set', 'hello clipboard'], cwd).request).toEqual({
      action: 'clipboard',
      params: { projectPath: resolve(cwd), op: 'set', text: 'hello clipboard' },
    });

    expect(buildEmulatorControlRequest('logs', ['--lines', '50', '--level', 'error', '--clear'], cwd).request).toEqual({
      action: 'logs',
      params: { projectPath: resolve(cwd), lines: 50, level: 'error', clear: true },
    });

    expect(buildEmulatorControlRequest('exec', ['getprop', 'ro.product.model', '--timeout', '5000'], cwd).request).toEqual({
      action: 'exec',
      params: { projectPath: resolve(cwd), command: 'getprop', args: ['ro.product.model'], timeoutMs: 5000 },
    });
  });

  it('executes commands via injected callControl and formats human and JSON output', async () => {
    const requests: EmulatorControlRequest[] = [];
    const callControl = vi.fn(async (req: EmulatorControlRequest): Promise<EmulatorControlResponse> => {
      requests.push(req);
      if (req.action === 'screenshot') {
        return {
          ok: true,
          result: {
            action: 'screenshot',
            data: {
              format: 'png',
              mimeType: 'image/png',
              width: 1080,
              height: 2400,
              savedPath: req.params.savePath,
              byteLength: 12345,
              capturedAt: 1_700_000_000_000,
            },
          },
        };
      }
      if (req.action === 'setQuality') {
        return {
          ok: true,
          result: {
            action: 'setQuality',
            data: {
              quality: req.params.quality,
              spec: {
                preset: 'native',
                label: 'Native',
                android: { maxSize: 0, maxFps: 60, bitRateBps: 8_000_000 },
                ios: { maxSize: 0, maxFps: 60, bitRateBps: 8_000_000, jpegQuality: 95 },
              },
            },
          },
        };
      }
      return {
        ok: false,
        code: 'unavailable',
        error: 'Happy daemon is not running. Start it with `happy daemon start`.',
      };
    });

    // Human output for native quality preset
    const qualityOut: string[] = [];
    const qualityCode = await handleEmulatorCommand(['quality', 'native'], {
      callControl,
      cwd: () => cwd,
      stdout: (l) => qualityOut.push(l),
      stderr: () => {},
    });
    expect(qualityCode).toBe(0);
    expect(qualityOut[0]).toContain('Quality set to native');
    expect(qualityOut[0]).toContain('Android native@60fps, iOS native@60fps');

    // Human output
    const out: string[] = [];
    const err: string[] = [];
    const code1 = await handleEmulatorCommand(['screenshot', '--output', 'shot.png'], {
      callControl,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(code1).toBe(0);
    expect(out[0]).toContain('Saved PNG screenshot (1080x2400, 12345 bytes)');
    expect(out[0]).toContain(resolve(cwd, 'shot.png'));

    // JSON output when daemon is not running
    out.length = 0;
    err.length = 0;
    const code2 = await handleEmulatorCommand(['status', '--json'], {
      callControl,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(code2).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({ ok: false, code: 'unavailable' });

    // Usage error returns exit code 2
    out.length = 0;
    err.length = 0;
    const code3 = await handleEmulatorCommand(['tap', '1.5', '0.5'], {
      callControl,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(code3).toBe(2);
    expect(err.join('\n')).toContain('normalized between 0 and 1');
  });

  it('supports --machine / -m before or after the subcommand and saves remote screenshots locally', async () => {
    const calls: Array<{ req: EmulatorControlRequest; options?: { timeoutMs?: number; machine?: string } }> = [];
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const callControl = vi.fn(
      async (
        req: EmulatorControlRequest,
        options?: { timeoutMs?: number; machine?: string },
      ): Promise<EmulatorControlResponse> => {
        calls.push({ req, options });
        if (req.action === 'devices') {
          return {
            ok: true,
            result: {
              action: 'devices',
              data: {
                devices: [],
                sessions: [],
                availability: {
                  android: { available: false, reason: 'none' },
                  ios: { available: true, deviceCount: 0 },
                },
              },
            },
          };
        }
        if (req.action === 'tap') {
          return {
            ok: true,
            result: { action: 'tap', data: { ok: true, durationMs: 5 } },
          };
        }
        if (req.action === 'screenshot') {
          return {
            ok: true,
            result: {
              action: 'screenshot',
              data: {
                format: 'png',
                mimeType: 'image/png',
                width: 1179,
                height: 2556,
                dataBase64: fakePng.toString('base64'),
                byteLength: fakePng.length,
                capturedAt: 1_700_000_000_000,
              },
            },
          };
        }
        return { ok: false, code: 'internal_error', error: 'unexpected' };
      },
    );

    // Leading --machine before subcommand
    const out1: string[] = [];
    const code1 = await handleEmulatorCommand(
      ['--machine', 'Mac mini', 'devices', '--json'],
      { callControl, cwd: () => cwd, stdout: (l) => out1.push(l) },
    );
    expect(code1).toBe(0);
    expect(calls[0]).toEqual({
      req: { action: 'devices', params: { includeOffline: true, refresh: false } },
      options: { machine: 'Mac mini' },
    });

    // Leading -m before subcommand with positional args
    const out2: string[] = [];
    const code2 = await handleEmulatorCommand(
      ['-m', 'Mac mini', 'tap', '0.5', '0.5'],
      { callControl, cwd: () => cwd, stdout: (l) => out2.push(l) },
    );
    expect(code2).toBe(0);
    expect(calls[1]).toEqual({
      req: { action: 'tap', params: { x: 0.5, y: 0.5 } },
      options: { machine: 'Mac mini' },
    });

    // Trailing --machine after subcommand
    const out3: string[] = [];
    const code3 = await handleEmulatorCommand(
      ['devices', '--machine', 'Mac mini', '--json'],
      { callControl, cwd: () => cwd, stdout: (l) => out3.push(l) },
    );
    expect(code3).toBe(0);
    expect(calls[2].options).toEqual({ machine: 'Mac mini' });

    // Remote screenshot with --output writes locally and omits savePath from remote request
    const tmpDir = await mkdtemp(join(tmpdir(), 'happy-emu-cli-'));
    tempDirs.push(tmpDir);
    const localOut = join(tmpDir, 'nested', 'remote-shot.png');

    const out4: string[] = [];
    const code4 = await handleEmulatorCommand(
      ['-m', 'Mac mini', 'screenshot', '-o', localOut],
      { callControl, cwd: () => tmpDir, stdout: (l) => out4.push(l) },
    );
    expect(code4).toBe(0);
    expect(calls[3]).toEqual({
      req: { action: 'screenshot', params: { format: 'png' } },
      options: { machine: 'Mac mini' },
    });
    expect(calls[3].req.params).not.toHaveProperty('savePath');
    expect(await readFile(localOut)).toEqual(fakePng);
    expect(out4[0]).toContain('Saved PNG screenshot (1179x2556');
    expect(out4[0]).toContain(localOut);

    // Remote screenshot with --output and --json exposes savedPath without leaking raw base64
    const localOutJson = join(tmpDir, 'remote-shot-json.png');
    const out5: string[] = [];
    const code5 = await handleEmulatorCommand(
      ['screenshot', '--machine=Mac mini', '--output', localOutJson, '--json'],
      { callControl, cwd: () => tmpDir, stdout: (l) => out5.push(l) },
    );
    expect(code5).toBe(0);
    expect(await readFile(localOutJson)).toEqual(fakePng);
    const parsedJson = JSON.parse(out5.join('\n'));
    expect(parsedJson).toMatchObject({
      ok: true,
      result: {
        action: 'screenshot',
        data: { savedPath: localOutJson, width: 1179, height: 2556 },
      },
    });
    expect(parsedJson.result.data.dataBase64).toBeUndefined();

    // --machine local still passes savePath directly to local daemon
    const localBuilt = buildEmulatorControlRequest(
      'screenshot',
      ['--machine', 'local', '--output', './shot.png'],
      cwd,
    );
    expect(localBuilt.localSavePath).toBeUndefined();
    expect(localBuilt.request.action).toBe('screenshot');
    if (localBuilt.request.action === 'screenshot') {
      expect(localBuilt.request.params.savePath).toBe(resolve(cwd, './shot.png'));
    }
  });

  it('parses and runs setup-wda locally without calling daemon, supporting human and --json output', async () => {
    // Help lists setup-wda and supports subcommand --help
    const helpOut: string[] = [];
    expect(await handleEmulatorCommand(['--help'], { stdout: (l) => helpOut.push(l) })).toBe(0);
    expect(helpOut.join('\n')).toContain('setup-wda');

    helpOut.length = 0;
    expect(
      await handleEmulatorCommand(['setup-wda', '--help'], { stdout: (l) => helpOut.push(l) }),
    ).toBe(0);
    expect(helpOut.join('\n')).toContain('--team-id');
    expect(helpOut.join('\n')).toContain('--bundle-id');

    // Flag parsing
    const parsed = parseSetupWdaArgs(
      [
        '--team-id',
        'TEAM123456',
        '--bundle-id',
        'com.acme.wda.runner',
        '--device',
        '00008130-UDID',
        '--wda-dir',
        './vendor/wda',
        '--repo',
        'https://example.com/wda.git',
        '--update',
        '--json',
      ],
      cwd,
    );
    expect(parsed).toEqual({
      json: true,
      options: {
        teamId: 'TEAM123456',
        bundleId: 'com.acme.wda.runner',
        device: '00008130-UDID',
        wdaDir: resolve(cwd, './vendor/wda'),
        repoUrl: 'https://example.com/wda.git',
        update: true,
      },
    });

    // Local execution with human output does NOT invoke callControl
    const callControl = vi.fn();
    const receivedOpts: WdaSetupOptions[] = [];
    const runSetupWda = vi.fn(async (opts: WdaSetupOptions): Promise<WdaSetupResult> => {
      receivedOpts.push(opts);
      opts.onProgress?.('Building WebDriverAgentRunner...');
      return {
        ok: true,
        wdaDir: '/Users/dev/.happy-next/wda/WebDriverAgent',
        derivedDataPath: '/Users/dev/.happy-next/wda/derived',
        xctestrunPath:
          '/Users/dev/.happy-next/wda/derived/Build/Products/WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun',
        teamId: 'TEAM123456',
        bundleId: 'com.happy.WebDriverAgentRunner.team123456',
        iproxyAvailable: true,
        iproxyPath: '/opt/homebrew/bin/iproxy',
      };
    });

    const out: string[] = [];
    const err: string[] = [];
    const code1 = await handleEmulatorCommand(['setup-wda', '--team-id', 'TEAM123456'], {
      callControl,
      runSetupWda,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(code1).toBe(0);
    expect(callControl).not.toHaveBeenCalled();
    expect(receivedOpts[0]).toMatchObject({ teamId: 'TEAM123456' });
    expect(out.join('\n')).toContain('Building WebDriverAgentRunner...');
    expect(out.join('\n')).toContain('TEAM123456');
    expect(out.join('\n')).toContain('WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun');

    // JSON output suppresses progress lines and emits pure JSON result
    out.length = 0;
    const code2 = await handleEmulatorCommand(['setup-wda', '--json'], {
      callControl,
      runSetupWda,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(code2).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      ok: true,
      teamId: 'TEAM123456',
      iproxyAvailable: true,
    });

    // Error handling maps IosEmulatorError cleanly
    out.length = 0;
    err.length = 0;
    const failSetup = vi.fn(async () => {
      throw new IosEmulatorError('emulator_not_macos', 'macOS required');
    });
    const code3 = await handleEmulatorCommand(['setup-wda', '--json'], {
      callControl,
      runSetupWda: failSetup,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(code3).toBe(1);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      ok: false,
      code: 'unsupported_platform',
      error: 'macOS required',
    });

    // Remote --machine flag returns usage error code 2
    out.length = 0;
    err.length = 0;
    const code4 = await handleEmulatorCommand(['-m', 'Mac mini', 'setup-wda'], {
      callControl,
      runSetupWda,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(code4).toBe(2);
    expect(err.join('\n')).toContain('locally on macOS');
  });

  it('builds and handles crashes list and crashes get subcommands', async () => {
    // 1. Default op: list
    expect(
      buildEmulatorControlRequest('crashes', ['--limit', '10', '--process', 'Aweme', '--device', 'dev-1'], cwd)
        .request,
    ).toEqual({
      action: 'crashes',
      params: {
        projectPath: resolve(cwd),
        deviceId: 'dev-1',
        op: 'list',
        limit: 10,
        processName: 'Aweme',
        maxBytes: 128 * 1024,
      },
    });

    // 2. Explicit `crashes list` with remote machine
    expect(
      buildEmulatorControlRequest('crashes', ['list', '--machine', 'Mac mini', '--limit', '5'], cwd),
    ).toEqual({
      json: false,
      machine: 'Mac mini',
      request: {
        action: 'crashes',
        params: {
          op: 'list',
          limit: 5,
          maxBytes: 128 * 1024,
        },
      },
    });

    // 3. `crashes get <crashId> --max-bytes`
    expect(
      buildEmulatorControlRequest(
        'crashes',
        ['get', 'Aweme-2026-12-17-073303.ips', '--max-bytes', '8192', '--json'],
        cwd,
      ),
    ).toEqual({
      json: true,
      request: {
        action: 'crashes',
        params: {
          projectPath: resolve(cwd),
          op: 'get',
          crashId: 'Aweme-2026-12-17-073303.ips',
          limit: 20,
          maxBytes: 8192,
        },
      },
    });

    // 4. Human-readable output for list & get
    const out: string[] = [];
    const err: string[] = [];
    const callControl = vi.fn(async (req: EmulatorControlRequest): Promise<EmulatorControlResponse> => {
      if (req.action === 'crashes' && req.params.op === 'get') {
        return {
          ok: true,
          result: {
            action: 'crashes',
            data: {
              op: 'get',
              crash: {
                id: req.params.crashId!,
                processName: 'Aweme',
                content: 'Exception Type: EXC_CRASH\n',
                truncated: true,
              },
              capturedAt: 1700000000000,
            },
          },
        };
      }
      return {
        ok: true,
        result: {
          action: 'crashes',
          data: {
            op: 'list',
            crashes: [
              {
                id: 'Aweme-2026-12-17-073303.ips',
                processName: 'Aweme',
                timestamp: '2026-12-17T07:33:03Z',
                sizeBytes: 2048,
              },
            ],
            capturedAt: 1700000000000,
          },
        },
      };
    });

    const listCode = await handleEmulatorCommand(['crashes', '--process', 'Aweme'], {
      callControl,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(listCode).toBe(0);
    expect(out.join('\n')).toContain('Crash reports (1):');
    expect(out.join('\n')).toContain('Aweme-2026-12-17-073303.ips');

    out.length = 0;
    const getCode = await handleEmulatorCommand(['crashes', 'get', 'Aweme-2026-12-17-073303.ips'], {
      callControl,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(getCode).toBe(0);
    expect(out.join('\n')).toContain('Exception Type: EXC_CRASH');
    expect(out.join('\n')).toContain('truncated');

    // 5. Missing crashId for `crashes get` -> exit code 2
    err.length = 0;
    const missingIdCode = await handleEmulatorCommand(['crashes', 'get'], {
      callControl,
      cwd: () => cwd,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });
    expect(missingIdCode).toBe(2);
    expect(err.join('\n')).toContain('crashes get <crashId>');
  });
});
