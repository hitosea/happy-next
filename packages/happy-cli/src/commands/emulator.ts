import chalk from 'chalk';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'node:path';
import {
  EMULATOR_AX_FORMATS,
  EMULATOR_BUTTONS,
  EMULATOR_LOG_LEVELS,
  EMULATOR_ORIENTATIONS,
  EMULATOR_PLATFORMS,
  EMULATOR_QUALITY_ORDER,
  EMULATOR_QUALITY_SPECS,
  EMULATOR_SCREENSHOT_FORMATS,
  type EmulatorAxFormat,
  type EmulatorAxNode,
  type EmulatorButton,
  type EmulatorControlRequest,
  type EmulatorControlResponse,
  type EmulatorDevice,
  type EmulatorGesturePoint,
  type EmulatorLogLevel,
  type EmulatorOrientation,
  type EmulatorPlatform,
  type EmulatorQualityPreset,
  type EmulatorRotationAngle,
  type EmulatorScreenshotFormat,
  type EmulatorSessionSummary,
  type EmulatorTarget,
} from 'happy-wire';
import { callDaemonEmulatorControl } from '@/daemon/controlClient';
import {
  setupWda,
  toEmulatorControlError,
  type WdaSetupOptions,
  type WdaSetupResult,
} from '@/emulator';

export interface EmulatorCommandDeps {
  callControl?: (
    request: EmulatorControlRequest,
    options?: { timeoutMs?: number; machine?: string },
  ) => Promise<EmulatorControlResponse>;
  runSetupWda?: (options: WdaSetupOptions) => Promise<WdaSetupResult>;
  cwd?: () => string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export interface BuiltEmulatorControlRequest {
  request: EmulatorControlRequest;
  json: boolean;
  machine?: string;
  localSavePath?: string;
}

class EmulatorCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmulatorCliUsageError';
  }
}

type ParsedFlags = {
  positionals: string[];
  values: Map<string, string[]>;
  booleans: Set<string>;
};

const VALUE_FLAGS = new Set([
  'machine',
  'm',
  'machine-id',
  'project',
  'cwd',
  'project-key',
  'device',
  'd',
  'emulator',
  'platform',
  'p',
  'quality',
  'orientation',
  'angle',
  'timeout',
  'output',
  'o',
  'format',
  'max-size',
  'x',
  'y',
  'interval',
  'duration',
  'points',
  'text',
  'max-depth',
  'activity',
  'arg',
  'env',
  'app',
  'lines',
  'since',
  'level',
  'filter',
  'limit',
  'process',
  'max-bytes',
  'command',
  'team-id',
  'bundle-id',
  'wda-dir',
  'repo',
]);

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'h',
  'headless',
  'cold-boot',
  'focus',
  'no-boot',
  'keep-stream',
  'force',
  'managed-only',
  'no-offline',
  'refresh',
  'paste',
  'submit',
  'clear',
  'long-press',
  'interactive-only',
  'no-reinstall',
  'grant-permissions',
  'clear-state',
  'keep-data',
  'include-system',
  'all',
  'update',
]);

const SUBCOMMAND_ALIASES: Readonly<Record<string, string>> = {
  status: 'status',
  devices: 'devices',
  start: 'start',
  attach: 'attach',
  stop: 'stop',
  detach: 'detach',
  shutdown: 'shutdown',
  quality: 'quality',
  screenshot: 'screenshot',
  tap: 'tap',
  'double-tap': 'double-tap',
  doubleTap: 'double-tap',
  'long-press': 'long-press',
  longPress: 'long-press',
  swipe: 'swipe',
  gesture: 'gesture',
  type: 'type',
  button: 'button',
  rotate: 'rotate',
  ax: 'ax',
  app: 'app',
  permissions: 'permissions',
  'open-url': 'open-url',
  openUrl: 'open-url',
  clipboard: 'clipboard',
  logs: 'logs',
  logcat: 'logs',
  crashes: 'crashes',
  exec: 'exec',
  'setup-wda': 'setup-wda',
  setupWda: 'setup-wda',
};

function parseFlags(args: readonly string[]): ParsedFlags {
  const positionals: string[] = [];
  const values = new Map<string, string[]>();
  const booleans = new Set<string>();
  let passthroughPositionals = false;

  const pushValue = (key: string, val: string): void => {
    const list = values.get(key) ?? [];
    list.push(val);
    values.set(key, list);
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (passthroughPositionals) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      passthroughPositionals = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eqIndex = body.indexOf('=');
      if (eqIndex !== -1) {
        const key = body.slice(0, eqIndex);
        const val = body.slice(eqIndex + 1);
        if (!VALUE_FLAGS.has(key)) {
          throw new EmulatorCliUsageError(`Unknown option "--${key}".`);
        }
        pushValue(key, val);
        continue;
      }
      if (BOOLEAN_FLAGS.has(body)) {
        booleans.add(body);
        continue;
      }
      if (VALUE_FLAGS.has(body)) {
        const next = args[i + 1];
        if (next === undefined) {
          throw new EmulatorCliUsageError(`Option "--${body}" requires a value.`);
        }
        pushValue(body, next);
        i += 1;
        continue;
      }
      throw new EmulatorCliUsageError(`Unknown option "--${body}".`);
    }
    if (arg.startsWith('-') && arg.length === 2) {
      const flag = arg.slice(1);
      if (BOOLEAN_FLAGS.has(flag)) {
        booleans.add(flag);
        continue;
      }
      if (VALUE_FLAGS.has(flag)) {
        const next = args[i + 1];
        if (next === undefined) {
          throw new EmulatorCliUsageError(`Option "-${flag}" requires a value.`);
        }
        pushValue(flag, next);
        i += 1;
        continue;
      }
      throw new EmulatorCliUsageError(`Unknown option "-${flag}".`);
    }
    positionals.push(arg);
  }

  return { positionals, values, booleans };
}

function getLastValue(parsed: ParsedFlags, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const list = parsed.values.get(key);
    if (list && list.length > 0) {
      return list[list.length - 1];
    }
  }
  return undefined;
}

function getAllValues(parsed: ParsedFlags, key: string): string[] {
  return parsed.values.get(key) ?? [];
}

function hasFlag(parsed: ParsedFlags, ...keys: string[]): boolean {
  return keys.some((key) => parsed.booleans.has(key));
}

function parseNumberArg(raw: string | undefined, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    throw new EmulatorCliUsageError(`Missing required numeric argument <${name}>.`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new EmulatorCliUsageError(`Invalid number for ${name}: "${raw}".`);
  }
  return value;
}

function parseNormalizedCoord(raw: string | undefined, name: string): number {
  const value = parseNumberArg(raw, name);
  if (value < 0 || value > 1) {
    throw new EmulatorCliUsageError(
      `Coordinate ${name} must be normalized between 0 and 1 (received ${raw}).`,
    );
  }
  return value;
}

function parsePositiveIntArg(raw: string | undefined, name: string): number {
  const value = parseNumberArg(raw, name);
  if (!Number.isInteger(value) || value <= 0) {
    throw new EmulatorCliUsageError(`${name} must be a positive integer (received "${raw}").`);
  }
  return value;
}

function parsePlatform(raw: string | undefined): EmulatorPlatform | undefined {
  if (!raw) {
    return undefined;
  }
  if ((EMULATOR_PLATFORMS as readonly string[]).includes(raw)) {
    return raw as EmulatorPlatform;
  }
  throw new EmulatorCliUsageError(
    `Invalid platform "${raw}". Expected one of: ${EMULATOR_PLATFORMS.join(', ')}.`,
  );
}

function parseQuality(raw: string | undefined): EmulatorQualityPreset | undefined {
  if (!raw) {
    return undefined;
  }
  if ((EMULATOR_QUALITY_ORDER as readonly string[]).includes(raw)) {
    return raw as EmulatorQualityPreset;
  }
  throw new EmulatorCliUsageError(
    `Invalid quality preset "${raw}". Expected one of: ${EMULATOR_QUALITY_ORDER.join(', ')}.`,
  );
}

function parseOrientation(raw: string | undefined): EmulatorOrientation | undefined {
  if (!raw) {
    return undefined;
  }
  if ((EMULATOR_ORIENTATIONS as readonly string[]).includes(raw)) {
    return raw as EmulatorOrientation;
  }
  throw new EmulatorCliUsageError(
    `Invalid orientation "${raw}". Expected one of: ${EMULATOR_ORIENTATIONS.join(', ')}.`,
  );
}

function parseRotationAngle(raw: string | undefined): EmulatorRotationAngle | undefined {
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  if (value === 0 || value === 90 || value === 180 || value === 270) {
    return value;
  }
  throw new EmulatorCliUsageError(`Invalid angle "${raw}". Expected 0, 90, 180, or 270.`);
}

function parseGesturePoints(raw: string | undefined): EmulatorGesturePoint[] {
  if (!raw) {
    throw new EmulatorCliUsageError(
      'Missing gesture JSON. Example: happy emulator gesture \'[{"type":"begin","x":0.5,"y":0.8},{"type":"end","x":0.5,"y":0.2}]\'',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new EmulatorCliUsageError(
      `Invalid gesture JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const points =
    Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { points?: unknown }).points)
        ? (parsed as { points: unknown[] }).points
        : null;
  if (!points || points.length < 2) {
    throw new EmulatorCliUsageError(
      'Gesture JSON must be an array of at least 2 touch points (or {"points":[...]}).',
    );
  }
  return points as EmulatorGesturePoint[];
}

function isRemoteMachineRef(machine?: string): boolean {
  const trimmed = machine?.trim();
  if (!trimmed) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return lower !== 'current' && lower !== 'local';
}

/**
 * Splits leading global flags (e.g. `happy emulator --machine "Mac mini" devices --json`)
 * from the subcommand token so options placed before or after the subcommand parse identically.
 */
function extractSubcommandAndArgs(args: readonly string[]): {
  subcommandToken?: string;
  leadingFlags: string[];
  restArgs: string[];
} {
  const leadingFlags: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      return { subcommandToken: undefined, leadingFlags, restArgs: args.slice(i) };
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eqIndex = body.indexOf('=');
      leadingFlags.push(arg);
      if (eqIndex === -1 && VALUE_FLAGS.has(body)) {
        if (i + 1 < args.length) {
          leadingFlags.push(args[i + 1]);
          i += 1;
        }
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length === 2) {
      const flag = arg.slice(1);
      leadingFlags.push(arg);
      if (VALUE_FLAGS.has(flag)) {
        if (i + 1 < args.length) {
          leadingFlags.push(args[i + 1]);
          i += 1;
        }
      }
      continue;
    }
    return {
      subcommandToken: arg,
      leadingFlags,
      restArgs: args.slice(i + 1),
    };
  }
  return { subcommandToken: undefined, leadingFlags, restArgs: [] };
}

function buildTarget(parsed: ParsedFlags, cwd: string, isRemoteMachine: boolean): EmulatorTarget {
  const projectKey = getLastValue(parsed, 'project-key');
  const rawProject = getLastValue(parsed, 'project', 'cwd');
  const deviceId = getLastValue(parsed, 'device', 'd', 'emulator');
  const platform = parsePlatform(getLastValue(parsed, 'platform', 'p'));

  return {
    ...(projectKey
      ? { projectKey }
      : rawProject
        ? { projectPath: resolvePath(cwd, rawProject) }
        : !isRemoteMachine
          ? { projectPath: resolvePath(cwd) }
          : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(platform ? { platform } : {}),
  };
}

export function formatEmulatorHelp(subcommand?: string): string {
  if (subcommand && SUBCOMMAND_HELP[subcommand]) {
    return SUBCOMMAND_HELP[subcommand];
  }
  return `
${chalk.bold('happy emulator')} - Control Android & iOS emulators on this machine or a remote Happy machine

${chalk.bold('Usage:')}
  happy emulator [--machine <id>] <command> [args] [options]

${chalk.bold('Lifecycle Commands:')}
  status                            Show attached emulator sessions and backend readiness
  devices                           List available Android devices/AVDs and iOS simulators
  start [device]                    Boot (if needed) and attach a device on the target machine (alias: attach)
  stop [device]                     Detach an attached device and stop its stream (alias: detach)
  shutdown [device]                 Stop helper/stream and shut down an AVD or iOS simulator
  quality <preset>                  Set quality preset: smooth | standard | hd | hd60 | native

${chalk.bold('Screen & Input Commands:')}
  screenshot [--output <path>]      Capture a screenshot (PNG/JPEG); saves locally even for remote machines
  tap <x> <y>                       Tap normalized coordinates (0..1, top-left origin)
  double-tap <x> <y>                Double tap normalized coordinates
  long-press <x> <y>                Long press normalized coordinates (--duration <ms>)
  swipe <x1> <y1> <x2> <y2>         Swipe between normalized coordinates (--duration <ms>)
  gesture '<json>'                  Send a multi-point touch gesture sequence
  type <text>                       Type text into focused field (--paste, --submit)
  button <name>                     Press hardware button (${EMULATOR_BUTTONS.join(', ')})
  rotate <portrait|landscape>       Rotate device (--angle 0|90|180|270)
  ax                                Dump accessibility tree (--format tree|flat|raw)

${chalk.bold('App & Device Commands:')}
  app <op> ...                      Manage apps: install | launch | terminate | uninstall | list
  permissions <op> ...              Manage permissions: grant | revoke | reset
  open-url <url>                    Open a URL or deep link on the device
  clipboard <get|set> [text]        Read or write the device clipboard
  logs [--lines <n>]                Fetch recent device logs (alias: logcat)
  crashes [list|get <id>]           List or inspect device crash reports (--limit, --process)
  exec <command...>                 Run raw ADB shell (Android) or serve-sim command (iOS)

${chalk.bold('iOS Physical Device Setup (macOS):')}
  setup-wda                         Clone, sign, and build WebDriverAgent for physical iPhone/iPad control

${chalk.bold('Global & Common Options:')}
  --machine <id>                    Target machine ID from \`happy context\` (default: current machine)
  -d, --device <id>                 Target a specific device serial, AVD name, or UDID
  -p, --platform <android|ios>      Filter or disambiguate platform
  --json                            Output machine-readable JSON
  -h, --help                        Show help for emulator or a specific subcommand

${chalk.bold('Examples:')}
  happy emulator devices
  happy emulator --machine <machineId> devices
  happy emulator --machine <machineId> start --platform ios --quality smooth
  happy emulator --machine <machineId> screenshot --output ./screen.png
  happy emulator --machine <machineId> tap 0.5 0.5
  happy emulator app launch com.example.app
  happy emulator open-url "myapp://profile"
`.trim();
}

const SUBCOMMAND_HELP: Readonly<Record<string, string>> = {
  status: `Usage: happy emulator [--machine <id>] status [--device <id>] [--platform android|ios] [--json]`,
  devices: `Usage: happy emulator [--machine <id>] devices [--platform android|ios] [--no-offline] [--refresh] [--json]`,
  start: `Usage: happy emulator [--machine <id>] start [device] [--platform android|ios] [--quality smooth|standard|hd|hd60|native] [--orientation portrait|landscape] [--headless] [--cold-boot] [--focus] [--no-boot] [--timeout <ms>] [--json]`,
  attach: `Usage: happy emulator [--machine <id>] attach [device] [--platform android|ios] [--quality smooth|standard|hd|hd60|native] [--orientation portrait|landscape] [--headless] [--cold-boot] [--focus] [--no-boot] [--timeout <ms>] [--json]`,
  stop: `Usage: happy emulator [--machine <id>] stop [device] [--device <id>] [--keep-stream] [--json]`,
  detach: `Usage: happy emulator [--machine <id>] detach [device] [--device <id>] [--keep-stream] [--json]`,
  shutdown: `Usage: happy emulator [--machine <id>] shutdown [device] [--force] [--managed-only] [--json]`,
  quality: `Usage: happy emulator [--machine <id>] quality <smooth|standard|hd|hd60|native> [--device <id>] [--json]`,
  screenshot: `Usage: happy emulator [--machine <id>] screenshot [--output <path>] [--format png|jpeg|webp] [--quality <1-100>] [--max-size <px>] [--device <id>] [--json]`,
  tap: `Usage: happy emulator [--machine <id>] tap <x> <y> [--device <id>] [--json]`,
  'double-tap': `Usage: happy emulator [--machine <id>] double-tap <x> <y> [--interval <ms>] [--device <id>] [--json]`,
  'long-press': `Usage: happy emulator [--machine <id>] long-press <x> <y> [--duration <ms>] [--device <id>] [--json]`,
  swipe: `Usage: happy emulator [--machine <id>] swipe <fromX> <fromY> <toX> <toY> [--duration <ms>] [--device <id>] [--json]`,
  gesture: `Usage: happy emulator [--machine <id>] gesture '<json>' [--device <id>] [--json]\nExample: happy emulator gesture '[{"type":"begin","x":0.5,"y":0.8},{"type":"move","x":0.5,"y":0.5},{"type":"end","x":0.5,"y":0.2}]'`,
  type: `Usage: happy emulator [--machine <id>] type <text> [--paste] [--submit] [--clear] [--device <id>] [--json]`,
  button: `Usage: happy emulator [--machine <id>] button <${EMULATOR_BUTTONS.join('|')}> [--long-press] [--device <id>] [--json]`,
  rotate: `Usage: happy emulator [--machine <id>] rotate <portrait|landscape> [--angle 0|90|180|270] [--device <id>] [--json]`,
  ax: `Usage: happy emulator [--machine <id>] ax [--format tree|flat|raw] [--max-depth <n>] [--interactive-only] [--device <id>] [--json]`,
  app: [
    'Usage:',
    '  happy emulator [--machine <id>] app install <path> [--no-reinstall] [--grant-permissions]',
    '  happy emulator [--machine <id>] app launch <appId> [--activity <name>] [--clear-state] [--arg <v>...] [--env <K=V>...]',
    '  happy emulator [--machine <id>] app terminate <appId>',
    '  happy emulator [--machine <id>] app uninstall <appId> [--keep-data]',
    '  happy emulator [--machine <id>] app list [--include-system]',
  ].join('\n'),
  permissions: [
    'Usage:',
    '  happy emulator [--machine <id>] permissions grant <appId> <permission>',
    '  happy emulator [--machine <id>] permissions revoke <appId> <permission>',
    '  happy emulator [--machine <id>] permissions reset [appId] [permission]',
  ].join('\n'),
  'open-url': `Usage: happy emulator [--machine <id>] open-url <url> [--app <appId>] [--device <id>] [--json]`,
  clipboard: [
    'Usage:',
    '  happy emulator [--machine <id>] clipboard get [--device <id>] [--json]',
    '  happy emulator [--machine <id>] clipboard set <text> [--device <id>] [--json]',
  ].join('\n'),
  logs: `Usage: happy emulator [--machine <id>] logs [--lines <n>] [--since <ms>] [--level verbose|debug|info|warn|error|fatal] [--app <appId>] [--filter <spec>...] [--clear] [--device <id>] [--json]`,
  crashes: [
    'Usage:',
    '  happy emulator [--machine <id>] crashes [list] [--limit <n>] [--process <name>] [--device <id>] [--json]',
    '  happy emulator [--machine <id>] crashes get <crashId> [--max-bytes <n>] [--device <id>] [--json]',
  ].join('\n'),
  exec: `Usage: happy emulator [--machine <id>] exec <command...> [--timeout <ms>] [--device <id>] [--json]`,
  'setup-wda': [
    'Usage: happy emulator setup-wda [--team-id <id>] [--bundle-id <id>] [--device <udid>] [--wda-dir <path>] [--repo <url>] [--update] [--json]',
    '',
    'Clones/updates Appium WebDriverAgent, configures automatic code signing with a unique',
    'bundle ID, and runs `xcodebuild build-for-testing` locally on macOS.',
  ].join('\n'),
};

export interface ParsedSetupWdaArgs {
  options: WdaSetupOptions;
  json: boolean;
}

export function parseSetupWdaArgs(subArgs: readonly string[], cwd: string): ParsedSetupWdaArgs {
  const parsed = parseFlags(subArgs);
  const json = hasFlag(parsed, 'json');
  const machine = getLastValue(parsed, 'machine', 'm', 'machine-id')?.trim();
  if (isRemoteMachineRef(machine)) {
    throw new EmulatorCliUsageError(
      'setup-wda runs xcodebuild locally on macOS and cannot be forwarded via --machine. Run it directly on the Mac hosting the iOS device.',
    );
  }
  if (parsed.positionals.length > 0) {
    throw new EmulatorCliUsageError(
      `Unexpected positional argument "${parsed.positionals[0]}" for setup-wda.`,
    );
  }

  const teamId = getLastValue(parsed, 'team-id')?.trim() || undefined;
  const bundleId = getLastValue(parsed, 'bundle-id')?.trim() || undefined;
  const device = getLastValue(parsed, 'device', 'd')?.trim() || undefined;
  const rawWdaDir = getLastValue(parsed, 'wda-dir')?.trim();
  const wdaDir = rawWdaDir ? resolvePath(cwd, rawWdaDir) : undefined;
  const repoUrl = getLastValue(parsed, 'repo')?.trim() || undefined;
  const update = hasFlag(parsed, 'update');

  return {
    json,
    options: {
      ...(teamId ? { teamId } : {}),
      ...(bundleId ? { bundleId } : {}),
      ...(device ? { device } : {}),
      ...(wdaDir ? { wdaDir } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      ...(update ? { update: true } : {}),
    },
  };
}

export function buildEmulatorControlRequest(
  subcommand: string,
  subArgs: readonly string[],
  cwd: string,
): BuiltEmulatorControlRequest {
  const parsed = parseFlags(subArgs);
  const json = hasFlag(parsed, 'json');
  const rawMachine = getLastValue(parsed, 'machine', 'm', 'machine-id')?.trim();
  const machine = rawMachine || undefined;
  const remoteMachine = isRemoteMachineRef(machine);
  const target = buildTarget(parsed, cwd, remoteMachine);
  const wrap = (
    request: EmulatorControlRequest,
    extra?: { localSavePath?: string },
  ): BuiltEmulatorControlRequest => ({
    json,
    ...(machine ? { machine } : {}),
    ...(extra?.localSavePath ? { localSavePath: extra.localSavePath } : {}),
    request,
  });

  switch (subcommand) {
    case 'status':
      return wrap({
        action: 'status',
        params: target,
      });

    case 'devices':
      return wrap({
        action: 'devices',
        params: {
          ...target,
          includeOffline: !hasFlag(parsed, 'no-offline'),
          refresh: hasFlag(parsed, 'refresh'),
        },
      });

    case 'start':
    case 'attach': {
      const deviceId = target.deviceId ?? parsed.positionals[0];
      const quality = parseQuality(getLastValue(parsed, 'quality'));
      const orientation = parseOrientation(getLastValue(parsed, 'orientation'));
      const timeoutRaw = getLastValue(parsed, 'timeout');
      const waitForReadyMs = timeoutRaw ? parsePositiveIntArg(timeoutRaw, 'timeout') : undefined;
      const params: Record<string, unknown> = {
        ...target,
        ...(deviceId ? { deviceId } : {}),
        bootIfNeeded: !hasFlag(parsed, 'no-boot'),
        ...(quality ? { quality } : {}),
        ...(orientation ? { orientation } : {}),
        ...(hasFlag(parsed, 'headless') ? { headless: true } : {}),
        ...(hasFlag(parsed, 'cold-boot') ? { coldBoot: true } : {}),
        ...(hasFlag(parsed, 'focus') ? { focus: true } : {}),
        ...(waitForReadyMs !== undefined ? { waitForReadyMs } : {}),
      };
      return wrap({
        action: subcommand === 'attach' ? 'attach' : 'start',
        params,
      } as EmulatorControlRequest);
    }

    case 'stop':
    case 'detach': {
      const deviceId = target.deviceId ?? parsed.positionals[0];
      return wrap({
        action: 'detach',
        params: {
          ...target,
          ...(deviceId ? { deviceId } : {}),
          stopStream: !hasFlag(parsed, 'keep-stream'),
        },
      });
    }

    case 'shutdown': {
      const deviceId = target.deviceId ?? parsed.positionals[0];
      return wrap({
        action: 'shutdown',
        params: {
          ...target,
          ...(deviceId ? { deviceId } : {}),
          force: hasFlag(parsed, 'force'),
          ...(hasFlag(parsed, 'managed-only') ? { managedOnly: true } : {}),
        },
      });
    }

    case 'quality': {
      const rawPreset = parsed.positionals[0] ?? getLastValue(parsed, 'quality');
      const quality = parseQuality(rawPreset);
      if (!quality) {
        throw new EmulatorCliUsageError(
          `Missing quality preset. Expected one of: ${EMULATOR_QUALITY_ORDER.join(', ')}.`,
        );
      }
      return wrap({
        action: 'setQuality',
        params: {
          ...target,
          quality,
        },
      });
    }

    case 'screenshot': {
      const rawFormat = getLastValue(parsed, 'format');
      let format: EmulatorScreenshotFormat = 'png';
      if (rawFormat) {
        if (!(EMULATOR_SCREENSHOT_FORMATS as readonly string[]).includes(rawFormat)) {
          throw new EmulatorCliUsageError(
            `Invalid screenshot format "${rawFormat}". Expected one of: ${EMULATOR_SCREENSHOT_FORMATS.join(', ')}.`,
          );
        }
        format = rawFormat as EmulatorScreenshotFormat;
      }
      const rawOutput = getLastValue(parsed, 'output', 'o') ?? parsed.positionals[0];
      const savePath = rawOutput ? resolvePath(cwd, rawOutput) : undefined;
      const rawQuality = getLastValue(parsed, 'quality');
      const quality = rawQuality ? parsePositiveIntArg(rawQuality, 'quality') : undefined;
      const rawMaxSize = getLastValue(parsed, 'max-size');
      const maxSize = rawMaxSize ? parsePositiveIntArg(rawMaxSize, 'max-size') : undefined;

      // For remote machines, omit `savePath` so the remote daemon returns `dataBase64`
      // and this CLI process writes the file to the local disk instead of the remote host.
      if (remoteMachine && savePath) {
        return wrap(
          {
            action: 'screenshot',
            params: {
              ...target,
              format,
              ...(quality !== undefined ? { quality } : {}),
              ...(maxSize !== undefined ? { maxSize } : {}),
            },
          },
          { localSavePath: savePath },
        );
      }

      return wrap({
        action: 'screenshot',
        params: {
          ...target,
          format,
          ...(quality !== undefined ? { quality } : {}),
          ...(maxSize !== undefined ? { maxSize } : {}),
          ...(savePath ? { savePath } : {}),
        },
      });
    }

    case 'tap': {
      const x = parseNormalizedCoord(getLastValue(parsed, 'x') ?? parsed.positionals[0], 'x');
      const y = parseNormalizedCoord(getLastValue(parsed, 'y') ?? parsed.positionals[1], 'y');
      return wrap({
        action: 'tap',
        params: { ...target, x, y },
      });
    }

    case 'double-tap': {
      const x = parseNormalizedCoord(getLastValue(parsed, 'x') ?? parsed.positionals[0], 'x');
      const y = parseNormalizedCoord(getLastValue(parsed, 'y') ?? parsed.positionals[1], 'y');
      const intervalRaw = getLastValue(parsed, 'interval');
      const intervalMs = intervalRaw ? parsePositiveIntArg(intervalRaw, 'interval') : 100;
      return wrap({
        action: 'doubleTap',
        params: { ...target, x, y, intervalMs },
      });
    }

    case 'long-press': {
      const x = parseNormalizedCoord(getLastValue(parsed, 'x') ?? parsed.positionals[0], 'x');
      const y = parseNormalizedCoord(getLastValue(parsed, 'y') ?? parsed.positionals[1], 'y');
      const durationRaw = getLastValue(parsed, 'duration');
      const durationMs = durationRaw ? parsePositiveIntArg(durationRaw, 'duration') : 600;
      return wrap({
        action: 'longPress',
        params: { ...target, x, y, durationMs },
      });
    }

    case 'swipe': {
      const fromX = parseNormalizedCoord(parsed.positionals[0], 'fromX');
      const fromY = parseNormalizedCoord(parsed.positionals[1], 'fromY');
      const toX = parseNormalizedCoord(parsed.positionals[2], 'toX');
      const toY = parseNormalizedCoord(parsed.positionals[3], 'toY');
      const durationRaw = getLastValue(parsed, 'duration');
      const durationMs = durationRaw ? parsePositiveIntArg(durationRaw, 'duration') : 300;
      return wrap({
        action: 'swipe',
        params: { ...target, fromX, fromY, toX, toY, durationMs },
      });
    }

    case 'gesture': {
      const rawPoints = getLastValue(parsed, 'points') ?? parsed.positionals[0];
      const points = parseGesturePoints(rawPoints);
      return wrap({
        action: 'gesture',
        params: { ...target, points },
      });
    }

    case 'type': {
      const text =
        getLastValue(parsed, 'text') ??
        (parsed.positionals.length > 0 ? parsed.positionals.join(' ') : undefined);
      if (!text) {
        throw new EmulatorCliUsageError('Missing required argument <text>.');
      }
      return wrap({
        action: 'type',
        params: {
          ...target,
          text,
          paste: hasFlag(parsed, 'paste'),
          submit: hasFlag(parsed, 'submit'),
          clearFirst: hasFlag(parsed, 'clear'),
        },
      });
    }

    case 'button': {
      const rawButton = parsed.positionals[0]?.trim().toLowerCase();
      if (!rawButton || !(EMULATOR_BUTTONS as readonly string[]).includes(rawButton)) {
        throw new EmulatorCliUsageError(
          `Invalid or missing button "${rawButton ?? ''}". Expected one of: ${EMULATOR_BUTTONS.join(', ')}.`,
        );
      }
      return wrap({
        action: 'button',
        params: {
          ...target,
          button: rawButton as EmulatorButton,
          longPress: hasFlag(parsed, 'long-press'),
        },
      });
    }

    case 'rotate': {
      const orientation = parseOrientation(
        parsed.positionals[0] ?? getLastValue(parsed, 'orientation'),
      );
      if (!orientation) {
        throw new EmulatorCliUsageError(
          `Missing orientation. Expected one of: ${EMULATOR_ORIENTATIONS.join(', ')}.`,
        );
      }
      const angle = parseRotationAngle(getLastValue(parsed, 'angle'));
      return wrap({
        action: 'rotate',
        params: {
          ...target,
          orientation,
          ...(angle !== undefined ? { angle } : {}),
        },
      });
    }

    case 'ax': {
      const rawFormat = getLastValue(parsed, 'format') ?? 'tree';
      if (!(EMULATOR_AX_FORMATS as readonly string[]).includes(rawFormat)) {
        throw new EmulatorCliUsageError(
          `Invalid ax format "${rawFormat}". Expected one of: ${EMULATOR_AX_FORMATS.join(', ')}.`,
        );
      }
      const maxDepthRaw = getLastValue(parsed, 'max-depth');
      const maxDepth = maxDepthRaw ? parsePositiveIntArg(maxDepthRaw, 'max-depth') : undefined;
      return wrap({
        action: 'ax',
        params: {
          ...target,
          format: rawFormat as EmulatorAxFormat,
          includeNonInteractive: !hasFlag(parsed, 'interactive-only'),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        },
      });
    }

    case 'app': {
      const op = parsed.positionals[0];
      switch (op) {
        case 'install': {
          const rawPath = parsed.positionals[1];
          if (!rawPath) {
            throw new EmulatorCliUsageError('Usage: happy emulator app install <path>');
          }
          return wrap({
            action: 'app',
            params: {
              ...target,
              op: 'install',
              path: remoteMachine ? rawPath : resolvePath(cwd, rawPath),
              reinstall: !hasFlag(parsed, 'no-reinstall'),
              grantPermissions: hasFlag(parsed, 'grant-permissions'),
            },
          });
        }
        case 'launch': {
          const appId = parsed.positionals[1];
          if (!appId) {
            throw new EmulatorCliUsageError('Usage: happy emulator app launch <appId>');
          }
          const activity = getLastValue(parsed, 'activity');
          const launchArgs = getAllValues(parsed, 'arg');
          const envPairs = getAllValues(parsed, 'env');
          const env: Record<string, string> = {};
          for (const pair of envPairs) {
            const eq = pair.indexOf('=');
            if (eq <= 0) {
              throw new EmulatorCliUsageError(`Invalid --env value "${pair}". Expected KEY=VALUE.`);
            }
            env[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
          return wrap({
            action: 'app',
            params: {
              ...target,
              op: 'launch',
              appId,
              ...(activity ? { activity } : {}),
              ...(launchArgs.length > 0 ? { args: launchArgs } : {}),
              ...(Object.keys(env).length > 0 ? { env } : {}),
              clearState: hasFlag(parsed, 'clear-state'),
            },
          });
        }
        case 'terminate': {
          const appId = parsed.positionals[1];
          if (!appId) {
            throw new EmulatorCliUsageError('Usage: happy emulator app terminate <appId>');
          }
          return wrap({
            action: 'app',
            params: { ...target, op: 'terminate', appId },
          });
        }
        case 'uninstall': {
          const appId = parsed.positionals[1];
          if (!appId) {
            throw new EmulatorCliUsageError('Usage: happy emulator app uninstall <appId>');
          }
          return wrap({
            action: 'app',
            params: {
              ...target,
              op: 'uninstall',
              appId,
              keepData: hasFlag(parsed, 'keep-data'),
            },
          });
        }
        case 'list':
          return wrap({
            action: 'app',
            params: {
              ...target,
              op: 'list',
              includeSystem: hasFlag(parsed, 'include-system'),
            },
          });
        default:
          throw new EmulatorCliUsageError(
            `Unknown app operation "${op ?? ''}". Expected one of: install, launch, terminate, uninstall, list.`,
          );
      }
    }

    case 'permissions': {
      const op = parsed.positionals[0];
      if (op === 'grant' || op === 'revoke') {
        const appId = parsed.positionals[1];
        const permission = parsed.positionals[2];
        if (!appId || !permission) {
          throw new EmulatorCliUsageError(
            `Usage: happy emulator permissions ${op} <appId> <permission>`,
          );
        }
        return wrap({
          action: 'permissions',
          params: { ...target, op, appId, permission },
        });
      }
      if (op === 'reset') {
        const appId = parsed.positionals[1];
        const permission = parsed.positionals[2];
        return wrap({
          action: 'permissions',
          params: {
            ...target,
            op: 'reset',
            ...(appId ? { appId } : {}),
            ...(permission ? { permission } : {}),
          },
        });
      }
      throw new EmulatorCliUsageError(
        `Unknown permissions operation "${op ?? ''}". Expected one of: grant, revoke, reset.`,
      );
    }

    case 'open-url': {
      const url = parsed.positionals[0];
      if (!url) {
        throw new EmulatorCliUsageError('Usage: happy emulator open-url <url>');
      }
      const appId = getLastValue(parsed, 'app');
      return wrap({
        action: 'openUrl',
        params: {
          ...target,
          url,
          ...(appId ? { appId } : {}),
        },
      });
    }

    case 'clipboard': {
      const op = parsed.positionals[0];
      if (op === 'get') {
        return wrap({
          action: 'clipboard',
          params: { ...target, op: 'get' },
        });
      }
      if (op === 'set') {
        const text =
          getLastValue(parsed, 'text') ??
          (parsed.positionals.length > 1 ? parsed.positionals.slice(1).join(' ') : undefined);
        if (text === undefined) {
          throw new EmulatorCliUsageError('Usage: happy emulator clipboard set <text>');
        }
        return wrap({
          action: 'clipboard',
          params: { ...target, op: 'set', text },
        });
      }
      throw new EmulatorCliUsageError(
        `Unknown clipboard operation "${op ?? ''}". Expected "get" or "set".`,
      );
    }

    case 'logs': {
      const linesRaw = getLastValue(parsed, 'lines');
      const lines = linesRaw ? parsePositiveIntArg(linesRaw, 'lines') : 200;
      const sinceRaw = getLastValue(parsed, 'since');
      const sinceMs = sinceRaw ? parseNumberArg(sinceRaw, 'since') : undefined;
      const rawLevel = getLastValue(parsed, 'level');
      let level: EmulatorLogLevel | undefined;
      if (rawLevel) {
        if (!(EMULATOR_LOG_LEVELS as readonly string[]).includes(rawLevel)) {
          throw new EmulatorCliUsageError(
            `Invalid log level "${rawLevel}". Expected one of: ${EMULATOR_LOG_LEVELS.join(', ')}.`,
          );
        }
        level = rawLevel as EmulatorLogLevel;
      }
      const appId = getLastValue(parsed, 'app');
      const filters = getAllValues(parsed, 'filter');
      return wrap({
        action: 'logs',
        params: {
          ...target,
          lines,
          ...(sinceMs !== undefined ? { sinceMs } : {}),
          ...(level ? { level } : {}),
          ...(appId ? { appId } : {}),
          ...(filters.length > 0 ? { filters } : {}),
          clear: hasFlag(parsed, 'clear'),
        },
      });
    }

    case 'crashes': {
      const first = parsed.positionals[0];
      if (first === 'get') {
        const crashId = parsed.positionals[1];
        if (!crashId) {
          throw new EmulatorCliUsageError(
            'Usage: happy emulator crashes get <crashId> [--max-bytes <n>] [--device <id>] [--json]',
          );
        }
        const maxBytesRaw = getLastValue(parsed, 'max-bytes');
        const maxBytes = maxBytesRaw ? parsePositiveIntArg(maxBytesRaw, 'max-bytes') : 128 * 1024;
        return wrap({
          action: 'crashes',
          params: {
            ...target,
            op: 'get',
            crashId,
            limit: 20,
            maxBytes,
          },
        });
      }
      if (first !== undefined && first !== 'list') {
        throw new EmulatorCliUsageError(
          `Unknown crashes operation "${first}". Expected "list" or "get".`,
        );
      }
      const limitRaw = getLastValue(parsed, 'limit');
      const limit = limitRaw ? parsePositiveIntArg(limitRaw, 'limit') : 20;
      const processName = getLastValue(parsed, 'process')?.trim() || undefined;
      return wrap({
        action: 'crashes',
        params: {
          ...target,
          op: 'list',
          limit,
          maxBytes: 128 * 1024,
          ...(processName ? { processName } : {}),
        },
      });
    }

    case 'exec': {
      const rawCommand = getLastValue(parsed, 'command');
      const timeoutRaw = getLastValue(parsed, 'timeout');
      const timeoutMs = timeoutRaw ? parsePositiveIntArg(timeoutRaw, 'timeout') : 30_000;
      if (rawCommand) {
        return wrap({
          action: 'exec',
          params: {
            ...target,
            command: rawCommand,
            ...(parsed.positionals.length > 0 ? { args: parsed.positionals } : {}),
            timeoutMs,
          },
        });
      }
      const [command, ...rest] = parsed.positionals;
      if (!command) {
        throw new EmulatorCliUsageError(
          'Usage: happy emulator exec <command...> [--timeout <ms>]',
        );
      }
      return wrap({
        action: 'exec',
        params: {
          ...target,
          command,
          ...(rest.length > 0 ? { args: rest } : {}),
          timeoutMs,
        },
      });
    }

    default:
      throw new EmulatorCliUsageError(
        `Unknown emulator command "${subcommand}". Run "happy emulator --help" to see available commands.`,
      );
  }
}

function formatSessionLine(session: EmulatorSessionSummary): string {
  const dims =
    session.screenWidth && session.screenHeight
      ? ` ${session.screenWidth}x${session.screenHeight}`
      : '';
  return `${session.platform}/${session.deviceId}${session.deviceName ? ` (${session.deviceName})` : ''} [${session.status}, quality=${session.quality}, ${session.orientation}${dims}]`;
}

function formatDeviceLine(device: EmulatorDevice): string {
  const meta = [
    device.platform,
    device.kind,
    device.state,
    device.osVersion ? `OS ${device.osVersion}` : undefined,
    device.attachedProjectKey ? `attached:${device.attachedProjectKey}` : undefined,
  ]
    .filter(Boolean)
    .join(', ');
  return `  ${device.id}  ${device.name} (${meta})`;
}

function renderAxTree(nodes: EmulatorAxNode[], indent = ''): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    const parts: string[] = [];
    if (node.role) parts.push(node.role);
    if (node.id) parts.push(`#${node.id}`);
    if (node.label) parts.push(`label="${node.label}"`);
    if (node.text) parts.push(`text="${node.text}"`);
    if (node.clickable) parts.push('[clickable]');
    if (node.bounds) {
      parts.push(
        `(${node.bounds.x.toFixed(3)},${node.bounds.y.toFixed(3)} ${node.bounds.width.toFixed(3)}x${node.bounds.height.toFixed(3)})`,
      );
    }
    lines.push(`${indent}${parts.join(' ') || '<node>'}`);
    if (node.children && node.children.length > 0) {
      lines.push(...renderAxTree(node.children, `${indent}  `));
    }
  }
  return lines;
}

function printHumanResult(
  response: Extract<EmulatorControlResponse, { ok: true }>,
  stdout: (line: string) => void,
): void {
  const { result } = response;
  switch (result.action) {
    case 'status': {
      if (result.data.session) {
        stdout(`Attached: ${formatSessionLine(result.data.session)}`);
      } else {
        stdout('No emulator attached.');
      }
      if (result.data.sessions.length > 1) {
        stdout(`Active sessions (${result.data.sessions.length}):`);
        for (const s of result.data.sessions) {
          stdout(`  ${formatSessionLine(s)}`);
        }
      }
      if (result.data.availability) {
        const { android, ios } = result.data.availability;
        stdout(
          `Android: ${android.available ? `ready (${android.deviceCount ?? 0} devices)` : `unavailable (${android.reason ?? 'not found'})`}`,
        );
        stdout(
          `iOS: ${ios.available ? `ready (${ios.deviceCount ?? 0} devices)` : `unavailable (${ios.reason ?? 'not available'})`}`,
        );
      }
      return;
    }

    case 'devices': {
      if (result.data.devices.length === 0) {
        stdout('No emulator devices found.');
      } else {
        stdout(`Devices (${result.data.devices.length}):`);
        for (const device of result.data.devices) {
          stdout(formatDeviceLine(device));
        }
      }
      const { android, ios } = result.data.availability;
      if (!android.available && android.reason) {
        stdout(`Android note: ${android.reason}`);
      }
      if (!ios.available && ios.reason) {
        stdout(`iOS note: ${ios.reason}`);
      }
      return;
    }

    case 'attach':
    case 'start': {
      const verb = result.data.booted ? 'Booted and attached' : 'Attached';
      stdout(`${verb}: ${formatSessionLine(result.data.session)}`);
      return;
    }

    case 'detach': {
      if (result.data.detached) {
        stdout(`Detached emulator${result.data.deviceId ? ` ${result.data.deviceId}` : ''}.`);
      } else {
        stdout('No emulator was attached.');
      }
      return;
    }

    case 'shutdown': {
      stdout(`Shut down emulator${result.data.deviceId ? ` ${result.data.deviceId}` : ''}.`);
      return;
    }

    case 'setQuality': {
      const spec = result.data.spec ?? EMULATOR_QUALITY_SPECS[result.data.quality];
      const androidRes = spec.android.maxSize > 0 ? `${spec.android.maxSize}p` : 'native';
      const iosRes = spec.ios.maxSize > 0 ? `${spec.ios.maxSize}p` : 'native';
      stdout(
        `Quality set to ${result.data.quality} (${spec.label}: Android ${androidRes}@${spec.android.maxFps}fps, iOS ${iosRes}@${spec.ios.maxFps}fps).`,
      );
      return;
    }

    case 'screenshot': {
      const { format, width, height, byteLength, savedPath } = result.data;
      if (savedPath) {
        stdout(
          `Saved ${format.toUpperCase()} screenshot (${width}x${height}${byteLength !== undefined ? `, ${byteLength} bytes` : ''}) to ${savedPath}`,
        );
      } else {
        stdout(
          `Captured ${format.toUpperCase()} screenshot (${width}x${height}${byteLength !== undefined ? `, ${byteLength} bytes` : ''}). Pass --output <path> to save or --json for base64 data.`,
        );
      }
      return;
    }

    case 'tap':
    case 'doubleTap':
    case 'longPress':
    case 'swipe':
    case 'gesture':
    case 'type':
    case 'button': {
      const suffix =
        result.data.durationMs !== undefined ? ` (${result.data.durationMs}ms)` : '';
      stdout(`OK: ${result.action}${suffix}`);
      return;
    }

    case 'rotate': {
      const dims =
        result.data.screenWidth && result.data.screenHeight
          ? ` (${result.data.screenWidth}x${result.data.screenHeight})`
          : '';
      stdout(`Rotated to ${result.data.orientation}${dims}.`);
      return;
    }

    case 'app': {
      if (result.data.op === 'list') {
        const apps = result.data.apps ?? [];
        if (apps.length === 0) {
          stdout('No installed apps found.');
        } else {
          for (const app of apps) {
            stdout(
              app.name && app.name !== app.appId ? `${app.appId} (${app.name})` : app.appId,
            );
          }
        }
        return;
      }
      const extra = result.data.pid ? ` (pid ${result.data.pid})` : '';
      stdout(`App ${result.data.op} succeeded${result.data.appId ? `: ${result.data.appId}` : ''}${extra}.`);
      return;
    }

    case 'permissions': {
      stdout(
        `Permissions ${result.data.op} succeeded${result.data.appId ? ` for ${result.data.appId}` : ''}${result.data.permission ? ` (${result.data.permission})` : ''}.`,
      );
      return;
    }

    case 'openUrl': {
      stdout(`Opened ${result.data.url}`);
      return;
    }

    case 'clipboard': {
      if (result.data.op === 'get') {
        stdout(result.data.text ?? '');
      } else {
        stdout('Clipboard updated.');
      }
      return;
    }

    case 'ax': {
      if (result.data.raw !== undefined) {
        stdout(result.data.raw);
      } else if (result.data.nodes && result.data.nodes.length > 0) {
        for (const line of renderAxTree(result.data.nodes)) {
          stdout(line);
        }
      } else {
        stdout('(empty accessibility tree)');
      }
      return;
    }

    case 'logs': {
      if (result.data.lines.length === 0) {
        stdout('(no log entries)');
      } else {
        for (const line of result.data.lines) {
          stdout(line);
        }
      }
      return;
    }

    case 'crashes': {
      if (result.data.op === 'get') {
        const crash = result.data.crash;
        if (!crash) {
          stdout('(empty crash report)');
          return;
        }
        stdout(crash.content.replace(/\n$/, ''));
        if (crash.truncated) {
          stdout(`(truncated: crash report "${crash.id}" exceeded max-bytes limit)`);
        }
        return;
      }
      const crashes = result.data.crashes ?? [];
      if (crashes.length === 0) {
        stdout('No crash reports found.');
      } else {
        stdout(`Crash reports (${crashes.length}):`);
        for (const item of crashes) {
          const meta = [
            item.processName,
            item.timestamp,
            item.sizeBytes !== undefined ? `${item.sizeBytes}B` : undefined,
          ]
            .filter(Boolean)
            .join('  ');
          stdout(`  ${item.id}  ${meta}`);
        }
      }
      return;
    }

    case 'exec': {
      if (result.data.stdout) {
        stdout(result.data.stdout.replace(/\n$/, ''));
      }
      if (result.data.stderr) {
        stdout(result.data.stderr.replace(/\n$/, ''));
      }
      return;
    }
  }
}

export async function handleEmulatorCommand(
  args: readonly string[],
  deps: EmulatorCommandDeps = {},
): Promise<number> {
  const callControl = deps.callControl ?? callDaemonEmulatorControl;
  const cwd = (deps.cwd ?? (() => process.cwd()))();
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  if (args.length === 0) {
    stdout(formatEmulatorHelp());
    return 0;
  }

  const { subcommandToken, leadingFlags, restArgs } = extractSubcommandAndArgs(args);
  const subArgs = [...leadingFlags, ...restArgs];

  if (!subcommandToken) {
    if (leadingFlags.includes('-h') || leadingFlags.includes('--help')) {
      stdout(formatEmulatorHelp());
      return 0;
    }
    try {
      parseFlags(leadingFlags);
    } catch (error) {
      const wantsJson = args.includes('--json');
      const message = error instanceof Error ? error.message : String(error);
      if (wantsJson) {
        stdout(JSON.stringify({ ok: false, code: 'invalid_request', error: message }, null, 2));
      } else {
        stderr(chalk.red(`Error: ${message}`));
      }
      return 2;
    }
    stdout(formatEmulatorHelp());
    return 0;
  }

  if (subcommandToken === 'help') {
    const helpTopic = SUBCOMMAND_ALIASES[restArgs[0] ?? ''];
    stdout(formatEmulatorHelp(helpTopic));
    return 0;
  }

  const normalizedSubcommand = SUBCOMMAND_ALIASES[subcommandToken];

  if (normalizedSubcommand && (subArgs.includes('-h') || subArgs.includes('--help'))) {
    stdout(formatEmulatorHelp(normalizedSubcommand));
    return 0;
  }

  if (!normalizedSubcommand) {
    const wantsJson = args.includes('--json');
    const message = `Unknown emulator command "${subcommandToken}". Run "happy emulator --help" to see available commands.`;
    if (wantsJson) {
      stdout(JSON.stringify({ ok: false, code: 'invalid_request', error: message }, null, 2));
    } else {
      stderr(chalk.red(`Error: ${message}`));
    }
    return 2;
  }

  if (normalizedSubcommand === 'setup-wda') {
    let parsedSetup: ParsedSetupWdaArgs;
    try {
      parsedSetup = parseSetupWdaArgs(subArgs, cwd);
    } catch (error) {
      const wantsJson = subArgs.includes('--json');
      const message = error instanceof Error ? error.message : String(error);
      if (wantsJson) {
        stdout(JSON.stringify({ ok: false, code: 'invalid_request', error: message }, null, 2));
      } else {
        stderr(chalk.red(`Error: ${message}`));
        if (error instanceof EmulatorCliUsageError) {
          stderr(`Run ${chalk.cyan('happy emulator setup-wda --help')} for usage.`);
        }
      }
      return 2;
    }

    const runSetupWda = deps.runSetupWda ?? setupWda;
    try {
      const result = await runSetupWda({
        ...parsedSetup.options,
        ...(parsedSetup.json ? {} : { onProgress: (msg) => stdout(msg) }),
      });
      if (parsedSetup.json) {
        stdout(JSON.stringify(result, null, 2));
      } else {
        stdout(chalk.green('WebDriverAgent built and signed successfully.'));
        stdout(`  Team ID:        ${result.teamId}`);
        stdout(`  Bundle ID:      ${result.bundleId}`);
        stdout(`  WDA source:     ${result.wdaDir}`);
        stdout(`  Derived data:   ${result.derivedDataPath}`);
        stdout(`  xctestrun:      ${result.xctestrunPath}`);
        if (result.iproxyAvailable) {
          stdout(`  iproxy:         ${result.iproxyPath ?? 'available'}`);
        } else {
          stdout(
            chalk.yellow(
              '  iproxy:         not found (install with `brew install libusbmuxd` or install `go-ios`)',
            ),
          );
        }
      }
      return 0;
    } catch (error) {
      const mapped = toEmulatorControlError(error);
      if (parsedSetup.json) {
        stdout(JSON.stringify(mapped, null, 2));
      } else {
        stderr(chalk.red(`Error [${mapped.code}]: ${mapped.error}`));
      }
      return 1;
    }
  }

  let built: BuiltEmulatorControlRequest;
  try {
    built = buildEmulatorControlRequest(normalizedSubcommand, subArgs, cwd);
  } catch (error) {
    const wantsJson = subArgs.includes('--json');
    const message = error instanceof Error ? error.message : String(error);
    if (wantsJson) {
      stdout(JSON.stringify({ ok: false, code: 'invalid_request', error: message }, null, 2));
    } else {
      stderr(chalk.red(`Error: ${message}`));
      if (error instanceof EmulatorCliUsageError) {
        stderr(`Run ${chalk.cyan(`happy emulator ${normalizedSubcommand} --help`)} for usage.`);
      }
    }
    return 2;
  }

  let response = built.machine
    ? await callControl(built.request, { machine: built.machine })
    : await callControl(built.request);

  if (built.localSavePath && response.ok && response.result.action === 'screenshot') {
    const dataBase64 = response.result.data.dataBase64;
    if (!dataBase64) {
      response = {
        ok: false,
        code: 'command_failed',
        error: 'Remote screenshot response did not include base64 image data to save locally.',
      };
    } else {
      try {
        const imageBytes = Buffer.from(dataBase64, 'base64');
        await mkdir(dirname(built.localSavePath), { recursive: true });
        await writeFile(built.localSavePath, imageBytes);
        const { dataBase64: _omitted, ...restData } = response.result.data;
        response = {
          ok: true,
          result: {
            action: 'screenshot',
            data: {
              ...restData,
              savedPath: built.localSavePath,
              byteLength: restData.byteLength ?? imageBytes.length,
            },
          },
        };
      } catch (error) {
        response = {
          ok: false,
          code: 'command_failed',
          error: `Failed to save screenshot to "${built.localSavePath}": ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
  }

  if (built.json) {
    stdout(JSON.stringify(response, null, 2));
    if (!response.ok) {
      return 1;
    }
    if (response.result.action === 'exec' && response.result.data.exitCode !== 0) {
      return response.result.data.exitCode;
    }
    return 0;
  }

  if (!response.ok) {
    stderr(chalk.red(`Error [${response.code}]: ${response.error}`));
    return 1;
  }

  printHumanResult(response, stdout);
  if (response.result.action === 'exec' && response.result.data.exitCode !== 0) {
    return response.result.data.exitCode;
  }
  return 0;
}
