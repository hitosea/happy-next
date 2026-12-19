/**
 * Windows desktop control provider.
 *
 * Wraps `native/computer-use-windows/runtime.ps1` in resident `-Serve` mode
 * (NDJSON over stdin/stdout) with timeout/crash restart, and supports the
 * one-shot `-OperationPath` mode for diagnostics and fallback.
 */

import {
  existsSync as fsExistsSync,
  mkdtempSync,
  rmSync,
  writeFileSync as fsWriteFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ComputerHelperDiagnostic,
  ComputerPermissionId,
  ComputerPermissionsResponse,
} from 'happy-wire';
import { projectPath } from '@/projectPath';
import { ComputerError } from './errors';
import {
  NativeBridgeProvider,
  createNativeRequestEnvelope,
  mapNativeError,
  unwrapNativeResponse,
  type NativeRequestEnvelope,
} from './nativeBridge';
import {
  defaultComputerProcessRunner,
  describeProcessFailure,
  type ComputerProcessRunner,
} from './process';
import { defaultCapabilitiesForPlatform, toComputerHostPlatform } from './provider';
import { StdioJsonLineClient } from './stdioClient';

export const WINDOWS_HELPER_RUNTIME_NAME = 'runtime.ps1';
export const WINDOWS_HELPER_NATIVE_RELATIVE_PATH = 'native/computer-use-windows';
export const WINDOWS_RUNTIME_ENV = 'HAPPY_COMPUTER_WINDOWS_RUNTIME';
export const WINDOWS_POWERSHELL_ENV = 'HAPPY_POWERSHELL_PATH';

export interface WindowsHelperPaths {
  runtimePath: string;
  nativeDir: string;
}

export function resolveWindowsComputerHelperPaths(
  options: { runtimePath?: string; env?: NodeJS.ProcessEnv } = {},
): WindowsHelperPaths {
  const env = options.env ?? process.env;
  const runtimePath =
    options.runtimePath?.trim() ||
    env[WINDOWS_RUNTIME_ENV]?.trim() ||
    join(projectPath(), 'native', 'computer-use-windows', WINDOWS_HELPER_RUNTIME_NAME);
  return { runtimePath, nativeDir: join(runtimePath, '..') };
}

export function resolveWindowsPowerShellCandidates(
  options: { powershellPath?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const env = options.env ?? process.env;
  const raw = [
    options.powershellPath?.trim(),
    env[WINDOWS_POWERSHELL_ENV]?.trim(),
    process.platform === 'win32' ? 'powershell.exe' : undefined,
    'pwsh',
    'powershell',
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of raw) {
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

function parseJsonOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new ComputerError('accessibility_error', 'Windows computer helper returned no output');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some PowerShell hosts emit a banner/warning line before the JSON payload.
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index]);
      } catch {
        // Keep scanning backwards.
      }
    }
    throw new ComputerError(
      'accessibility_error',
      `Windows computer helper returned invalid JSON: ${trimmed.slice(0, 500)}`,
    );
  }
}

export function buildWindowsOperationArgs(
  runtimePath: string,
  operationPath: string,
): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    runtimePath,
    '-OperationPath',
    operationPath,
  ];
}

export function buildWindowsServeArgs(runtimePath: string): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    runtimePath,
    '-Serve',
  ];
}

export interface WindowsOperationOptions {
  platform?: NodeJS.Platform;
  runtimePath?: string;
  powershellPath?: string;
  env?: NodeJS.ProcessEnv;
  runner?: ComputerProcessRunner;
  timeoutMs?: number;
}

/** Runs one request through `runtime.ps1 -OperationPath <file>`. */
export async function runWindowsOperation(
  request: NativeRequestEnvelope,
  options: WindowsOperationOptions = {},
): Promise<unknown> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' && options.runner === undefined) {
    throw new ComputerError('provider_unavailable', 'Windows computer helper requires Windows.');
  }
  const { runtimePath } = resolveWindowsComputerHelperPaths(options);
  const exists = fsExistsSync(runtimePath);
  if (!exists && options.runner === undefined) {
    throw new ComputerError(
      'provider_unavailable',
      `Windows computer helper runtime not found at ${runtimePath}.`,
    );
  }
  const operationDir = mkdtempSync(join(tmpdir(), 'happy-computer-win-'));
  const operationPath = join(operationDir, 'operation.json');
  const runner = options.runner ?? defaultComputerProcessRunner;
  try {
    fsWriteFileSync(operationPath, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
    const powershell =
      options.powershellPath?.trim() ||
      (options.env ?? process.env)[WINDOWS_POWERSHELL_ENV]?.trim() ||
      (platform === 'win32' ? 'powershell.exe' : 'pwsh');
    let result;
    try {
      result = await runner({
        program: powershell,
        args: buildWindowsOperationArgs(runtimePath, operationPath),
        env: options.env,
        timeoutMs: options.timeoutMs ?? 60_000,
      });
    } catch (error) {
      throw mapNativeError(describeProcessFailure(powershell, error));
    }
    if (result.timedOut || result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim();
      if (result.timedOut) {
        throw new ComputerError(
          'action_timeout',
          `Windows computer helper timed out after ${options.timeoutMs ?? 60_000}ms`,
        );
      }
      throw mapNativeError(detail || `Windows computer helper exited with code ${String(result.code)}`);
    }
    return unwrapNativeResponse(parseJsonOutput(result.stdout));
  } finally {
    try {
      rmSync(operationDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failures.
    }
  }
}

export interface WindowsComputerProviderOptions {
  platform?: NodeJS.Platform;
  runtimePath?: string;
  powershellPath?: string;
  env?: NodeJS.ProcessEnv;
  runner?: ComputerProcessRunner;
  spawnFn?: typeof import('node:child_process').spawn;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  now?: () => number;
  useResident?: boolean;
  providerVersion?: string;
}

export function probeWindowsComputerHelper(
  options: Pick<WindowsComputerProviderOptions, 'runtimePath' | 'env'> = {},
): ComputerHelperDiagnostic {
  const { runtimePath } = resolveWindowsComputerHelperPaths(options);
  const exists = fsExistsSync(runtimePath);
  return {
    available: exists,
    compiled: exists,
    signed: false,
    path: exists ? runtimePath : null,
    ...(exists
      ? { signatureStatus: 'PowerShell script (no code signature required)' }
      : { reason: `Windows computer helper runtime not found at ${runtimePath}` }),
  };
}

export class WindowsComputerProvider extends NativeBridgeProvider {
  private readonly options: WindowsComputerProviderOptions;
  private client: StdioJsonLineClient | null = null;

  constructor(options: WindowsComputerProviderOptions = {}) {
    const platform = options.platform ?? process.platform;
    const hostPlatform = toComputerHostPlatform(platform);
    let transport: (request: NativeRequestEnvelope) => Promise<unknown>;
    // Bind after super via closure (class fields not initialized before super).
    const holder: { send?: (request: NativeRequestEnvelope) => Promise<unknown> } = {};
    transport = (request) => {
      if (!holder.send) {
        throw new ComputerError('provider_unavailable', 'Windows provider is not initialized');
      }
      return holder.send(request);
    };
    super({
      platform: hostPlatform,
      provider: 'happy-computer-windows',
      providerVersion: options.providerVersion ?? '1.0.0',
      transport,
      now: options.now,
      captureEngine: 'unknown',
      defaultSupports: defaultCapabilitiesForPlatform(hostPlatform),
    });
    this.options = options;
    holder.send = (request) => this.sendRequest(request);
  }

  private async sendRequest(request: NativeRequestEnvelope): Promise<unknown> {
    const platform = this.options.platform ?? process.platform;
    if (platform !== 'win32' && this.options.spawnFn === undefined && this.options.runner === undefined) {
      throw new ComputerError('provider_unavailable', 'Windows computer provider requires Windows.');
    }
    const { runtimePath } = resolveWindowsComputerHelperPaths(this.options);
    if (
      !fsExistsSync(runtimePath) &&
      this.options.runner === undefined &&
      this.options.spawnFn === undefined
    ) {
      throw new ComputerError(
        'provider_unavailable',
        `Windows computer helper runtime not found at ${runtimePath}.`,
      );
    }
    if (this.options.useResident === false) {
      return await runWindowsOperation(request, {
        platform,
        runtimePath,
        powershellPath: this.options.powershellPath,
        env: this.options.env,
        runner: this.options.runner,
        timeoutMs: this.options.requestTimeoutMs,
      });
    }
    if (!this.client) {
      this.client = new StdioJsonLineClient({
        resolveProcess: () => ({
          program:
            this.options.powershellPath?.trim() ||
            (this.options.env ?? process.env)[WINDOWS_POWERSHELL_ENV]?.trim() ||
            (platform === 'win32' ? 'powershell.exe' : 'pwsh'),
          args: buildWindowsServeArgs(runtimePath),
          env: this.options.env,
        }),
        requestTimeoutMs: this.options.requestTimeoutMs,
        idleTimeoutMs: this.options.idleTimeoutMs,
        spawnFn: this.options.spawnFn,
        now: this.options.now,
      });
    }
    try {
      return await this.client.request(request);
    } catch (error) {
      throw mapNativeError(error);
    }
  }

  async dispose(): Promise<void> {
    this.client?.stop();
    this.client = null;
  }

  async openPermissions(_options: {
    permission?: ComputerPermissionId;
    locale?: string;
  } = {}): Promise<ComputerPermissionsResponse> {
    return {
      platform: 'win32',
      opened: false,
      alreadyGranted: true,
      supported: false,
      message:
        'Happy Next Computer Use on Windows does not require separate privacy authorization for same-privilege apps. To control elevated (Administrator) windows, run the Happy daemon as Administrator.',
      permissions: {
        accessibility: {
          id: 'accessibility',
          status: 'unsupported',
          detail:
            'Windows UI Automation works without a separate privacy toggle for same-privilege apps.',
        },
        screenshots: {
          id: 'screenshots',
          status: 'unsupported',
          detail: 'Windows screen capture does not require a separate privacy toggle.',
        },
      },
    };
  }

  probeHelper(): ComputerHelperDiagnostic {
    return probeWindowsComputerHelper(this.options);
  }
}

export function createWindowsComputerProvider(
  options: WindowsComputerProviderOptions = {},
): WindowsComputerProvider {
  return new WindowsComputerProvider(options);
}

// Exposed for tests that want to build request envelopes without a provider instance.
export function buildWindowsRequestEnvelope(
  id: number,
  method: string,
  params: Record<string, unknown>,
): NativeRequestEnvelope {
  return createNativeRequestEnvelope(id, method, params);
}
