/**
 * Linux desktop control provider.
 *
 * Wraps `native/computer-use-linux/runtime.py` in `--serve` resident mode
 * (NDJSON over stdin/stdout) with timeout/crash restart and python interpreter
 * fallback, and supports one-shot operation files for diagnostics/fallback.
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

export const LINUX_HELPER_RUNTIME_NAME = 'runtime.py';
export const LINUX_HELPER_NATIVE_RELATIVE_PATH = 'native/computer-use-linux';
export const LINUX_RUNTIME_ENV = 'HAPPY_COMPUTER_LINUX_RUNTIME';
export const LINUX_PYTHON_ENV = 'HAPPY_COMPUTER_PYTHON';

const SYSTEM_PYTHON = '/usr/bin/python3';
const MISSING_PYGOBJECT_RE = /PyGObject unavailable in interpreter: (.+)|ModuleNotFoundError: No module named 'gi'|No module named 'gi'/;

export interface LinuxHelperPaths {
  runtimePath: string;
  nativeDir: string;
}

export function resolveLinuxComputerHelperPaths(
  options: { runtimePath?: string; env?: NodeJS.ProcessEnv } = {},
): LinuxHelperPaths {
  const env = options.env ?? process.env;
  const runtimePath =
    options.runtimePath?.trim() ||
    env[LINUX_RUNTIME_ENV]?.trim() ||
    join(projectPath(), 'native', 'computer-use-linux', LINUX_HELPER_RUNTIME_NAME);
  return { runtimePath, nativeDir: join(runtimePath, '..') };
}

export function resolveLinuxPythonCandidates(
  options: { pythonPath?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const env = options.env ?? process.env;
  const raw = [
    options.pythonPath?.trim(),
    env[LINUX_PYTHON_ENV]?.trim(),
    'python3',
    SYSTEM_PYTHON,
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
    throw new ComputerError('accessibility_error', 'Linux computer helper returned no output');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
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
      `Linux computer helper returned invalid JSON: ${trimmed.slice(0, 500)}`,
    );
  }
}

export function buildLinuxServeArgs(runtimePath: string): string[] {
  return [runtimePath, '--serve'];
}

export interface LinuxOperationOptions {
  platform?: NodeJS.Platform;
  runtimePath?: string;
  pythonPath?: string;
  env?: NodeJS.ProcessEnv;
  runner?: ComputerProcessRunner;
  timeoutMs?: number;
}

/** Runs one request through `runtime.py <operation-file>`. */
export async function runLinuxOperation(
  request: NativeRequestEnvelope,
  options: LinuxOperationOptions = {},
): Promise<unknown> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux' && options.runner === undefined) {
    throw new ComputerError('provider_unavailable', 'Linux computer helper requires Linux.');
  }
  const { runtimePath } = resolveLinuxComputerHelperPaths(options);
  if (!fsExistsSync(runtimePath) && options.runner === undefined) {
    throw new ComputerError(
      'provider_unavailable',
      `Linux computer helper runtime not found at ${runtimePath}.`,
    );
  }
  const operationDir = mkdtempSync(join(tmpdir(), 'happy-computer-linux-'));
  const operationPath = join(operationDir, 'operation.json');
  const runner = options.runner ?? defaultComputerProcessRunner;
  const candidates = resolveLinuxPythonCandidates(options);
  try {
    fsWriteFileSync(operationPath, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
    let lastError: ComputerError | null = null;
    for (const python of candidates) {
      let result;
      try {
        result = await runner({
          program: python,
          args: [runtimePath, operationPath],
          env: options.env,
          timeoutMs: options.timeoutMs ?? 60_000,
        });
      } catch (error) {
        lastError = mapNativeError(describeProcessFailure(python, error));
        continue;
      }
      if (result.timedOut) {
        throw new ComputerError(
          'action_timeout',
          `Linux computer helper timed out after ${options.timeoutMs ?? 60_000}ms`,
        );
      }
      if (result.code !== 0) {
        const detail = result.stderr.trim() || result.stdout.trim();
        if (MISSING_PYGOBJECT_RE.test(detail) && python !== candidates[candidates.length - 1]) {
          lastError = mapNativeError(detail);
          continue;
        }
        throw mapNativeError(detail || `Linux computer helper exited with code ${String(result.code)}`);
      }
      return unwrapNativeResponse(parseJsonOutput(result.stdout));
    }
    throw (
      lastError ??
      new ComputerError('provider_unavailable', 'Linux computer helper python interpreter unavailable.')
    );
  } finally {
    try {
      rmSync(operationDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failures.
    }
  }
}

export interface LinuxComputerProviderOptions {
  platform?: NodeJS.Platform;
  runtimePath?: string;
  pythonPath?: string;
  env?: NodeJS.ProcessEnv;
  runner?: ComputerProcessRunner;
  spawnFn?: typeof import('node:child_process').spawn;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  now?: () => number;
  useResident?: boolean;
  providerVersion?: string;
}

export function probeLinuxComputerHelper(
  options: Pick<LinuxComputerProviderOptions, 'runtimePath' | 'env'> = {},
): ComputerHelperDiagnostic {
  const { runtimePath } = resolveLinuxComputerHelperPaths(options);
  const exists = fsExistsSync(runtimePath);
  return {
    available: exists,
    compiled: exists,
    signed: false,
    path: exists ? runtimePath : null,
    ...(exists
      ? { signatureStatus: 'Python script (no code signature required)' }
      : { reason: `Linux computer helper runtime not found at ${runtimePath}` }),
  };
}

export interface LinuxDependencyProbeResult {
  pythonPath: string | null;
  pyGObjectAvailable: boolean;
  detail: string;
}

export async function probeLinuxComputerDependencies(
  options: Pick<LinuxComputerProviderOptions, 'pythonPath' | 'env' | 'runner'> = {},
): Promise<LinuxDependencyProbeResult> {
  const runner = options.runner ?? defaultComputerProcessRunner;
  const candidates = resolveLinuxPythonCandidates(options);
  let lastDetail = '';
  let lastPython: string | null = null;
  for (const python of candidates) {
    lastPython = python;
    try {
      const result = await runner({
        program: python,
        args: ['-c', 'import gi; gi.require_version("Atspi", "2.0"); from gi.repository import Atspi; print("ok")'],
        env: options.env,
        timeoutMs: 5_000,
      });
      const detail = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
      if (!result.timedOut && result.code === 0) {
        return { pythonPath: python, pyGObjectAvailable: true, detail: detail || 'ok' };
      }
      lastDetail = result.timedOut ? `${python} timed out` : detail || `exit ${String(result.code)}`;
    } catch (error) {
      lastDetail = describeProcessFailure(python, error);
    }
  }
  return {
    pythonPath: lastPython,
    pyGObjectAvailable: false,
    detail: lastDetail || 'python3 not found',
  };
}

export class LinuxComputerProvider extends NativeBridgeProvider {
  private readonly options: LinuxComputerProviderOptions;
  private client: StdioJsonLineClient | null = null;
  private pythonIndex = 0;

  constructor(options: LinuxComputerProviderOptions = {}) {
    const platform = options.platform ?? process.platform;
    const hostPlatform = toComputerHostPlatform(platform);
    const holder: { send?: (request: NativeRequestEnvelope) => Promise<unknown> } = {};
    super({
      platform: hostPlatform,
      provider: 'happy-computer-linux',
      providerVersion: options.providerVersion ?? '1.0.0',
      transport: (request) => {
        if (!holder.send) {
          throw new ComputerError('provider_unavailable', 'Linux provider is not initialized');
        }
        return holder.send(request);
      },
      now: options.now,
      captureEngine: 'unknown',
      defaultSupports: defaultCapabilitiesForPlatform(hostPlatform),
    });
    this.options = options;
    holder.send = (request) => this.sendRequest(request);
  }

  private buildClient(): StdioJsonLineClient {
    const { runtimePath } = resolveLinuxComputerHelperPaths(this.options);
    const candidates = resolveLinuxPythonCandidates(this.options);
    return new StdioJsonLineClient({
      resolveProcess: () => {
        const python = candidates[Math.min(this.pythonIndex, candidates.length - 1)];
        return {
          program: python,
          args: buildLinuxServeArgs(runtimePath),
          env: this.options.env,
        };
      },
      requestTimeoutMs: this.options.requestTimeoutMs,
      idleTimeoutMs: this.options.idleTimeoutMs,
      spawnFn: this.options.spawnFn,
      now: this.options.now,
    });
  }

  private async sendRequest(request: NativeRequestEnvelope): Promise<unknown> {
    const platform = this.options.platform ?? process.platform;
    if (platform !== 'linux' && this.options.spawnFn === undefined && this.options.runner === undefined) {
      throw new ComputerError('provider_unavailable', 'Linux computer provider requires Linux.');
    }
    const { runtimePath } = resolveLinuxComputerHelperPaths(this.options);
    if (
      !fsExistsSync(runtimePath) &&
      this.options.runner === undefined &&
      this.options.spawnFn === undefined
    ) {
      throw new ComputerError(
        'provider_unavailable',
        `Linux computer helper runtime not found at ${runtimePath}.`,
      );
    }
    if (this.options.useResident === false) {
      return await runLinuxOperation(request, {
        platform,
        runtimePath,
        pythonPath: this.options.pythonPath,
        env: this.options.env,
        runner: this.options.runner,
        timeoutMs: this.options.requestTimeoutMs,
      });
    }
    if (!this.client) {
      this.client = this.buildClient();
    }
    const candidates = resolveLinuxPythonCandidates(this.options);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.client.request(request);
      } catch (error) {
        const mapped = mapNativeError(error);
        const detail = mapped.message;
        if (
          attempt === 0 &&
          MISSING_PYGOBJECT_RE.test(detail) &&
          this.pythonIndex + 1 < candidates.length
        ) {
          this.pythonIndex += 1;
          this.client.stop();
          this.client = this.buildClient();
          continue;
        }
        throw mapped;
      }
    }
    throw new ComputerError('provider_unavailable', 'Linux computer helper failed to start.');
  }

  async dispose(): Promise<void> {
    this.client?.stop();
    this.client = null;
  }

  async openPermissions(_options: {
    permission?: ComputerPermissionId;
    locale?: string;
  } = {}): Promise<ComputerPermissionsResponse> {
    const runner = this.options.runner ?? defaultComputerProcessRunner;
    const env = this.options.env ?? process.env;

    let gsettingsEnabled = false;
    try {
      const result = await runner({
        program: 'gsettings',
        args: ['set', 'org.gnome.desktop.interface', 'toolkit-accessibility', 'true'],
        env,
        timeoutMs: 5_000,
      });
      gsettingsEnabled = !result.timedOut && result.code === 0;
    } catch {
      gsettingsEnabled = false;
    }

    const notificationBody = gsettingsEnabled
      ? 'GNOME desktop accessibility (AT-SPI) has been enabled for Happy Next Computer Use.'
      : 'Enable desktop accessibility (AT-SPI) and ensure python3-gi / gir1.2-atspi-2.0 are installed for Happy Next Computer Use.';

    let notified = false;
    try {
      const result = await runner({
        program: 'notify-send',
        args: ['Happy Next Computer Use', notificationBody],
        env,
        timeoutMs: 5_000,
      });
      notified = !result.timedOut && result.code === 0;
    } catch {
      notified = false;
    }

    return {
      platform: 'linux',
      opened: notified,
      alreadyGranted: false,
      supported: gsettingsEnabled || notified,
      message: gsettingsEnabled
        ? 'Enabled GNOME toolkit accessibility (AT-SPI) for Happy Next Computer Use.'
        : 'Linux desktop permissions are managed by your desktop session. Enable AT-SPI accessibility (e.g. `gsettings set org.gnome.desktop.interface toolkit-accessibility true`) and ensure python3-gi / gir1.2-atspi-2.0 are installed for Happy Next Computer Use.',
      permissions: {
        accessibility: {
          id: 'accessibility',
          status: gsettingsEnabled ? 'granted' : 'unsupported',
          detail: gsettingsEnabled
            ? 'org.gnome.desktop.interface toolkit-accessibility is enabled.'
            : 'Linux desktop control uses AT-SPI; enable accessibility in your desktop session if needed.',
        },
        screenshots: {
          id: 'screenshots',
          status: 'unsupported',
          detail: 'Linux screen capture permission is managed by the desktop session.',
        },
      },
    };
  }

  probeHelper(): ComputerHelperDiagnostic {
    return probeLinuxComputerHelper(this.options);
  }

  probeDependencies(): Promise<LinuxDependencyProbeResult> {
    return probeLinuxComputerDependencies(this.options);
  }
}

export function createLinuxComputerProvider(
  options: LinuxComputerProviderOptions = {},
): LinuxComputerProvider {
  return new LinuxComputerProvider(options);
}

export function buildLinuxRequestEnvelope(
  id: number,
  method: string,
  params: Record<string, unknown>,
): NativeRequestEnvelope {
  return createNativeRequestEnvelope(id, method, params);
}
