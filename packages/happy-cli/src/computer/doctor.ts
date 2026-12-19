/**
 * `happy computer doctor` diagnostics.
 *
 * Produces a `ComputerDoctorReport` covering platform/permissions, background
 * transport availability, helper compile/signature state, missing dependencies,
 * and ordered repair recommendations.
 */

import { existsSync as fsExistsSync } from 'node:fs';
import { release as osRelease, platform as osPlatform } from 'node:os';
import {
  type ComputerBackgroundTransport,
  type ComputerDoctorReport,
  type ComputerHelperDiagnostic,
  type ComputerHostPlatform,
  type ComputerPermissionState,
  type ComputerProviderCapabilities,
} from 'happy-wire';
import { errorMessage } from './errors';
import {
  defaultComputerProcessRunner,
  type ComputerProcessRunner,
} from './process';
import {
  defaultCapabilitiesForPlatform,
  isRecord,
  toComputerHostPlatform,
  type ComputerProvider,
} from './provider';
import type { MacOSHelperEnsureOptions } from './macosProvider';

export interface ComputerDoctorOptions {
  platform?: NodeJS.Platform | ComputerHostPlatform;
  platformVersion?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  provider?: ComputerProvider;
  capabilities?: ComputerProviderCapabilities | ComputerProviderCapabilities['supports'];
  helper?: Partial<ComputerHelperDiagnostic>;
  accessibility?: Partial<ComputerPermissionState>;
  screenRecording?: Partial<ComputerPermissionState>;
  backgroundTransport?: ComputerBackgroundTransport;
  runner?: ComputerProcessRunner;
  macosHelperOptions?: MacOSHelperEnsureOptions;
  helperPath?: string;
  runtimePath?: string;
  now?: () => number;
  /** Skip probing platform permissions/dependencies via subprocesses (useful in tests). */
  skipPermissionProbe?: boolean;
  skipDependencyProbe?: boolean;
}

function normalizePlatform(platform?: NodeJS.Platform | ComputerHostPlatform): ComputerHostPlatform {
  if (!platform) return toComputerHostPlatform(osPlatform());
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux' || platform === 'unknown') {
    return platform;
  }
  return toComputerHostPlatform(platform);
}

function parsePermissionStatus(raw: unknown): 'granted' | 'not-granted' | 'unsupported' | 'unknown' {
  if (typeof raw === 'boolean') return raw ? 'granted' : 'not-granted';
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'granted' || lower === 'true' || lower === 'authorized' || lower === 'yes') {
      return 'granted';
    }
    if (lower === 'not-granted' || lower === 'denied' || lower === 'false' || lower === 'no') {
      return 'not-granted';
    }
    if (lower === 'unsupported') return 'unsupported';
    return 'unknown';
  }
  if (isRecord(raw) && 'status' in raw) return parsePermissionStatus(raw.status);
  return 'unknown';
}

async function probeDarwinPermissions(
  helperPath: string,
  runner: ComputerProcessRunner,
  env?: NodeJS.ProcessEnv,
): Promise<{
  accessibility: ComputerPermissionState;
  screenRecording: ComputerPermissionState;
} | null> {
  try {
    const result = await runner({
      program: helperPath,
      args: ['--permission-status'],
      env,
      timeoutMs: 8_000,
    });
    if (result.timedOut || result.code !== 0) return null;
    const trimmed = result.stdout.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isRecord(parsed)) return null;
    const accessRaw = parsed.accessibility ?? parsed.accessibilityPermission;
    const screensRaw =
      parsed.screenshots ?? parsed.screenRecording ?? parsed.screenCapture ?? parsed.screenRecordingPermission;
    const accessibilityStatus = parsePermissionStatus(accessRaw);
    const screenStatus = parsePermissionStatus(screensRaw);
    return {
      accessibility: {
        id: 'accessibility',
        status: accessibilityStatus,
        ...(isRecord(accessRaw) && typeof accessRaw.detail === 'string'
          ? { detail: accessRaw.detail }
          : {}),
      },
      screenRecording: {
        id: 'screenshots',
        status: screenStatus,
        ...(isRecord(screensRaw) && typeof screensRaw.detail === 'string'
          ? { detail: screensRaw.detail }
          : {}),
      },
    };
  } catch {
    return null;
  }
}

async function resolveHelperDiagnostic(
  platform: ComputerHostPlatform,
  options: ComputerDoctorOptions,
): Promise<ComputerHelperDiagnostic> {
  if (options.helper) {
    return {
      available: false,
      compiled: false,
      signed: false,
      ...options.helper,
    };
  }
  if (options.provider && typeof (options.provider as { probeHelper?: unknown }).probeHelper === 'function') {
    try {
      const probed = await (
        options.provider as unknown as { probeHelper: () => Promise<ComputerHelperDiagnostic> | ComputerHelperDiagnostic }
      ).probeHelper();
      return probed;
    } catch (error) {
      return {
        available: false,
        compiled: false,
        signed: false,
        reason: errorMessage(error),
      };
    }
  }
  try {
    if (platform === 'darwin') {
      const { probeMacOSComputerHelper } = await import('./macosProvider');
      const probe = await probeMacOSComputerHelper({
        ...options.macosHelperOptions,
        platform: 'darwin',
        homeDir: options.homeDir ?? options.macosHelperOptions?.homeDir,
        env: options.env ?? options.macosHelperOptions?.env,
        runner: options.runner ?? options.macosHelperOptions?.runner,
        binaryPath: options.helperPath ?? options.macosHelperOptions?.binaryPath,
      });
      return probe;
    }
    if (platform === 'win32') {
      const { probeWindowsComputerHelper } = await import('./windowsProvider');
      return probeWindowsComputerHelper({
        runtimePath: options.runtimePath,
        env: options.env,
      });
    }
    if (platform === 'linux') {
      const { probeLinuxComputerHelper } = await import('./linuxProvider');
      return probeLinuxComputerHelper({
        runtimePath: options.runtimePath,
        env: options.env,
      });
    }
  } catch (error) {
    return {
      available: false,
      compiled: false,
      signed: false,
      reason: errorMessage(error),
    };
  }
  return {
    available: false,
    compiled: false,
    signed: false,
    path: null,
    reason: `computer use is not supported on platform "${platform}"`,
  };
}

function resolveSupports(
  options: ComputerDoctorOptions,
  platform: ComputerHostPlatform,
): ComputerProviderCapabilities['supports'] {
  const raw = options.capabilities;
  if (raw && isRecord(raw) && 'supports' in raw) {
    const supports = (raw as { supports?: unknown }).supports;
    if (isRecord(supports)) {
      return supports as unknown as ComputerProviderCapabilities['supports'];
    }
  }
  if (raw && isRecord(raw) && !('supports' in raw)) {
    return raw as unknown as ComputerProviderCapabilities['supports'];
  }
  return defaultCapabilitiesForPlatform(platform);
}

function supportedActionsList(
  supports: ComputerProviderCapabilities['supports'],
): string[] {
  const actions = supports.actions ?? {};
  const entries = Object.entries(actions)
    .filter(([, value]) => value === true)
    .map(([key]) => key);
  if (entries.length > 0) {
    return entries;
  }
  return [];
}

function buildBackgroundTransport(params: {
  platform: ComputerHostPlatform;
  helper: ComputerHelperDiagnostic;
  accessibility: ComputerPermissionState;
  screenRecording: ComputerPermissionState;
  supports: ComputerProviderCapabilities['supports'];
  depsAvailable: boolean | null;
  depsDetail?: string;
  override?: ComputerBackgroundTransport;
}): ComputerBackgroundTransport {
  if (params.override) return params.override;
  const actions = supportedActionsList(params.supports);
  if (!params.helper.available || !params.helper.compiled) {
    return {
      available: false,
      mode: 'none',
      supportedActions: [],
      reason:
        params.helper.reason ??
        (params.helper.available
          ? 'computer helper is not compiled from the current sources'
          : 'computer helper is not available'),
    };
  }
  if (params.platform === 'darwin') {
    if (params.accessibility.status !== 'granted') {
      return {
        available: false,
        mode: 'none',
        supportedActions: [],
        reason:
          params.accessibility.status === 'not-granted'
            ? 'Accessibility permission is required for background desktop control'
            : 'Accessibility permission status could not be verified',
      };
    }
    return {
      available: true,
      mode: 'accessibility',
      supportedActions: actions,
    };
  }
  if (params.platform === 'linux') {
    if (params.depsAvailable === false) {
      return {
        available: false,
        mode: 'none',
        supportedActions: [],
        reason: `Linux computer use requires python3-gi and AT-SPI packages (python3-gi gir1.2-atspi-2.0 at-spi2-core).${
          params.depsDetail ? ` ${params.depsDetail.slice(0, 240)}` : ''
        }`,
      };
    }
    return {
      available: true,
      mode: 'accessibility',
      supportedActions: actions,
    };
  }
  if (params.platform === 'win32') {
    return {
      available: true,
      mode: 'accessibility',
      supportedActions: actions,
    };
  }
  return {
    available: false,
    mode: 'none',
    supportedActions: [],
    reason: `unsupported platform "${params.platform}"`,
  };
}

export async function generateComputerDoctorReport(
  options: ComputerDoctorOptions = {},
): Promise<ComputerDoctorReport> {
  const platform = normalizePlatform(options.platform);
  const env = options.env ?? process.env;
  const now = (options.now ?? (() => Date.now()))();
  const runner = options.runner ?? defaultComputerProcessRunner;

  const helper = await resolveHelperDiagnostic(platform, options);
  const supports = resolveSupports(options, platform);

  let accessibility: ComputerPermissionState;
  let screenRecording: ComputerPermissionState;
  let depsAvailable: boolean | null = null;
  let depsDetail: string | undefined;

  if (platform === 'darwin') {
    let probed: {
      accessibility: ComputerPermissionState;
      screenRecording: ComputerPermissionState;
    } | null = null;
    const { resolveMacOSHelperPaths } = await import('./macosProvider');
    const helperPath =
      options.helperPath ??
      helper.path ??
      resolveMacOSHelperPaths({ homeDir: options.homeDir, env }).binaryPath;
    if (!options.skipPermissionProbe && helper.available && helperPath) {
      probed = await probeDarwinPermissions(helperPath, runner, env);
    }
    accessibility = {
      id: 'accessibility',
      status:
        options.accessibility?.status ??
        probed?.accessibility.status ??
        (helper.available ? 'unknown' : 'not-granted'),
      ...(options.accessibility?.detail || probed?.accessibility.detail
        ? { detail: options.accessibility?.detail ?? probed?.accessibility.detail }
        : {}),
    };
    screenRecording = {
      id: 'screenshots',
      status:
        options.screenRecording?.status ??
        probed?.screenRecording.status ??
        (helper.available ? 'unknown' : 'not-granted'),
      ...(options.screenRecording?.detail || probed?.screenRecording.detail
        ? { detail: options.screenRecording?.detail ?? probed?.screenRecording.detail }
        : {}),
    };
  } else if (platform === 'linux') {
    const shouldProbeDeps =
      !options.skipDependencyProbe &&
      helper.available &&
      helper.compiled &&
      (options.runner !== undefined ||
        (typeof helper.path === 'string' && fsExistsSync(helper.path)));
    if (shouldProbeDeps) {
      try {
        const { probeLinuxComputerDependencies } = await import('./linuxProvider');
        const probe = await probeLinuxComputerDependencies({
          env,
          runner: options.runner,
        });
        depsAvailable = probe.pyGObjectAvailable;
        depsDetail = probe.detail;
      } catch (error) {
        depsAvailable = false;
        depsDetail = errorMessage(error);
      }
    }
    accessibility = {
      id: 'accessibility',
      status: options.accessibility?.status ?? 'unsupported',
      detail:
        options.accessibility?.detail ??
        'Linux desktop control uses AT-SPI; no separate accessibility toggle is required.',
    };
    screenRecording = {
      id: 'screenshots',
      status: options.screenRecording?.status ?? 'unsupported',
      detail:
        options.screenRecording?.detail ??
        'Linux screen capture permission is managed by the desktop session.',
    };
  } else if (platform === 'win32') {
    accessibility = {
      id: 'accessibility',
      status: options.accessibility?.status ?? 'unsupported',
      detail:
        options.accessibility?.detail ??
        'Windows desktop control uses UI Automation; no separate accessibility toggle is required.',
    };
    screenRecording = {
      id: 'screenshots',
      status: options.screenRecording?.status ?? 'unsupported',
      detail:
        options.screenRecording?.detail ??
        'Windows screen capture permission is managed by the desktop session.',
    };
  } else {
    accessibility = {
      id: 'accessibility',
      status: options.accessibility?.status ?? 'unsupported',
    };
    screenRecording = {
      id: 'screenshots',
      status: options.screenRecording?.status ?? 'unsupported',
    };
  }

  const backgroundTransport = buildBackgroundTransport({
    platform,
    helper,
    accessibility,
    screenRecording,
    supports,
    depsAvailable,
    depsDetail,
    override: options.backgroundTransport,
  });

  const missing: string[] = [];
  const recommendations: string[] = [];
  const pushMissing = (label: string, recommendation: string): void => {
    if (!missing.includes(label)) missing.push(label);
    if (!recommendations.includes(recommendation)) recommendations.push(recommendation);
  };

  if (platform === 'darwin') {
    if (!helper.available || !helper.compiled) {
      const needsSources = /sources not found|source directory/i.test(helper.reason ?? '');
      pushMissing(
        'macOS helper binary',
        needsSources
          ? 'Ensure the happy-cli package ships native/computer-use-macos/ (reinstall happy-cli or update the CLI) and run `happy computer permissions` or `happy computer capabilities` again.'
          : 'Install Xcode Command Line Tools (`xcode-select --install`) then run `happy computer permissions` (or `happy computer capabilities`) to compile and sign Happy Next Computer Use.',
      );
    }
    if (helper.available && !helper.signed) {
      pushMissing(
        'helper code signature',
        'Run `happy computer permissions` (or `happy computer capabilities`) on macOS to sign `~/.happy-next/computer/Happy Next Computer Use.app` with a stable local identity, or sign manually with `codesign --force --deep --sign -`.',
      );
    }
    if (helper.signed && /Signature=adhoc|ad-hoc/i.test(`${helper.signatureStatus ?? ''} ${helper.reason ?? ''}`)) {
      const rec =
        'The Happy Next Computer Use helper is ad-hoc signed, so macOS may ask for Accessibility/Screen Recording again after rebuilds. Run `happy computer permissions` (or `happy computer capabilities`) on macOS to create/reuse the local self-signed signing identity.';
      if (!recommendations.includes(rec)) recommendations.push(rec);
    }
    if (accessibility.status === 'not-granted') {
      pushMissing(
        'Accessibility permission',
        'Run `happy computer permissions` or open System Settings → Privacy & Security → Accessibility and enable Happy Next Computer Use, then restart the daemon.',
      );
    } else if (accessibility.status === 'unknown' && helper.available) {
      const rec =
        'Run `happy computer permissions` or check System Settings → Privacy & Security → Accessibility and grant access to Happy Next Computer Use if prompted.';
      if (!recommendations.includes(rec)) recommendations.push(rec);
    }
    if (screenRecording.status === 'not-granted') {
      pushMissing(
        'Screen Recording permission',
        'Run `happy computer permissions` or open System Settings → Privacy & Security → Screen Recording and enable Happy Next Computer Use, then restart the daemon.',
      );
    } else if (screenRecording.status === 'unknown' && helper.available) {
      const rec =
        'Run `happy computer permissions` or check System Settings → Privacy & Security → Screen Recording and grant access to Happy Next Computer Use if prompted.';
      if (!recommendations.includes(rec)) recommendations.push(rec);
    }
  } else if (platform === 'win32') {
    if (!helper.available || !helper.compiled) {
      pushMissing(
        'Windows computer helper runtime',
        `Ensure native/computer-use-windows/runtime.ps1 is present (reinstall/update happy-cli) and restart the daemon.`,
      );
    }
    if (!options.skipDependencyProbe) {
      try {
        const { probeComputerFfmpegCapabilities } = await import('./ffmpegCapture');
        const ffmpegCaps = await probeComputerFfmpegCapabilities({ platform: 'win32', env });
        if (!ffmpegCaps.available) {
          const rec =
            'Install ffmpeg (e.g. `winget install Gyan.FFmpeg`) and restart `happy daemon` to enable high-FPS H.264 desktop streaming (falling back to JPEG polling until installed).';
          if (!recommendations.includes(rec)) recommendations.push(rec);
        }
      } catch {
        // Ignore optional ffmpeg probe errors.
      }
    }
  } else if (platform === 'linux') {
    if (!helper.available || !helper.compiled) {
      pushMissing(
        'Linux computer helper runtime',
        'Ensure native/computer-use-linux/runtime.py is present (reinstall/update happy-cli) and restart the daemon.',
      );
    }
    if (depsAvailable === false) {
      pushMissing(
        'python3-gi / AT-SPI packages',
        `Install Linux desktop automation dependencies: \`sudo apt install python3-gi gir1.2-atspi-2.0 at-spi2-core\` (or your distro equivalent), then restart the daemon.${depsDetail ? ` (${depsDetail.slice(0, 200)})` : ''}`,
      );
    }
    if (!options.skipDependencyProbe) {
      try {
        const { probeComputerFfmpegCapabilities } = await import('./ffmpegCapture');
        const ffmpegCaps = await probeComputerFfmpegCapabilities({ platform: 'linux', env });
        if (!ffmpegCaps.available) {
          const rec =
            'Install ffmpeg (e.g. `sudo apt install ffmpeg`) and restart `happy daemon` to enable high-FPS H.264 desktop streaming (falling back to JPEG polling until installed).';
          if (!recommendations.includes(rec)) recommendations.push(rec);
        }
      } catch {
        // Ignore optional ffmpeg probe errors.
      }
    }
  } else {
    pushMissing(
      'supported desktop platform',
      'Run `happy computer` on macOS, Windows, or Linux (with AT-SPI/python3-gi).',
    );
  }

  if (backgroundTransport.available === false && helper.available && helper.compiled) {
    if (platform === 'darwin' && accessibility.status !== 'granted' && accessibility.status !== 'not-granted') {
      // Recommendation already added; ensure a repair hint exists.
      const rec =
        'Verify Accessibility permission in System Settings → Privacy & Security → Accessibility, then restart the daemon.';
      if (!recommendations.includes(rec)) recommendations.push(rec);
    }
  }

  return {
    ok: missing.length === 0,
    platform,
    platformVersion: options.platformVersion ?? osRelease(),
    accessibility,
    screenRecording,
    backgroundTransport,
    helper,
    missing,
    recommendations,
    checkedAt: now,
  };
}

export const buildComputerDoctorReport = generateComputerDoctorReport;
export const runComputerDoctor = generateComputerDoctorReport;
export const createComputerDoctorReport = generateComputerDoctorReport;

