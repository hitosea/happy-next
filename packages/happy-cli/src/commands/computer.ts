import chalk from 'chalk';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join as joinPath, resolve as resolvePath } from 'node:path';
import {
  COMPUTER_BATCH_DEFAULT_TIMEOUT_MS,
  COMPUTER_BATCH_MAX_STEPS,
  COMPUTER_BATCH_MAX_TIMEOUT_MS,
  COMPUTER_MOUSE_BUTTONS,
  COMPUTER_SCREENSHOT_FORMATS,
  COMPUTER_SCROLL_DIRECTIONS,
  COMPUTER_WAIT_DEFAULT_TIMEOUT_MS,
  COMPUTER_WAIT_MAX_TIMEOUT_MS,
  ComputerBatchStepSchema,
  type ComputerAppInfo,
  type ComputerBatchStep,
  type ComputerControlRequest,
  type ComputerControlResponse,
  type ComputerDeliveryMode,
  type ComputerListedApp,
  type ComputerMouseButton,
  type ComputerPermissionId,
  type ComputerScreenshotFormat,
  type ComputerScreenshotOptions,
  type ComputerScrollDirection,
  type ComputerSnapshot,
  type ComputerWindowListWindow,
} from 'happy-wire';
import { callDaemonComputerControl } from '@/daemon/controlClient';

export interface ComputerCommandDeps {
  callControl?: (
    request: ComputerControlRequest,
    options?: { timeoutMs?: number; machine?: string },
  ) => Promise<ComputerControlResponse>;
  cwd?: () => string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  readStdin?: () => Promise<string>;
}

export interface BuiltComputerControlRequest {
  request: ComputerControlRequest;
  json: boolean;
  machine?: string;
  localSavePath?: string;
}

export interface BuildComputerControlRequestOptions {
  /** Pre-read stdin contents for `--text-stdin` / `--value-stdin`. */
  stdinText?: string;
}

class ComputerCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComputerCliUsageError';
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
  'app',
  'window-id',
  'window-index',
  'element',
  'element-index',
  'button',
  'mouse-button',
  'count',
  'click-count',
  'modifier',
  'modifiers',
  'action',
  'value',
  'text',
  'enabled',
  'window-title',
  'key',
  'keys',
  'direction',
  'pages',
  'from-element',
  'to-element',
  'from-x',
  'from-y',
  'to-x',
  'to-y',
  'x',
  'y',
  'duration',
  'timeout',
  'timeout-ms',
  'format',
  'screenshot-format',
  'scale',
  'max-edge',
  'max-size',
  'output',
  'o',
  'save-path',
  'max-elements',
  'max-depth',
  'query',
  'permission',
  'locale',
  'input',
  'input-file',
]);

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'h',
  'restore-window',
  'allow-system-shortcut',
  'screenshot',
  'include-data',
  'full-tree',
  'text-stdin',
  'value-stdin',
  'include-system',
  'no-minimized',
  'activate',
  'foreground',
  'continue-on-unverified',
]);

const SUBCOMMAND_ALIASES: Readonly<Record<string, string>> = {
  doctor: 'doctor',
  capabilities: 'capabilities',
  permissions: 'permissions',
  'setup-permissions': 'permissions',
  'list-apps': 'list-apps',
  listApps: 'list-apps',
  'list-windows': 'list-windows',
  listWindows: 'list-windows',
  launch: 'launch',
  'launch-app': 'launch',
  launchApp: 'launch',
  state: 'state',
  'get-app-state': 'state',
  getAppState: 'state',
  click: 'click',
  'secondary-action': 'secondary-action',
  'perform-secondary-action': 'secondary-action',
  'performSecondaryAction': 'secondary-action',
  secondaryAction: 'secondary-action',
  'set-value': 'set-value',
  setValue: 'set-value',
  type: 'type',
  'type-text': 'type',
  typeText: 'type',
  key: 'key',
  'press-key': 'key',
  pressKey: 'key',
  hotkey: 'hotkey',
  paste: 'paste',
  'paste-text': 'paste',
  pasteText: 'paste',
  scroll: 'scroll',
  drag: 'drag',
  wait: 'wait',
  screenshot: 'screenshot',
  batch: 'batch',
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
          throw new ComputerCliUsageError(`Unknown option "--${key}".`);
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
          throw new ComputerCliUsageError(`Option "--${body}" requires a value.`);
        }
        pushValue(body, next);
        i += 1;
        continue;
      }
      throw new ComputerCliUsageError(`Unknown option "--${body}".`);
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
          throw new ComputerCliUsageError(`Option "-${flag}" requires a value.`);
        }
        pushValue(flag, next);
        i += 1;
        continue;
      }
      throw new ComputerCliUsageError(`Unknown option "-${flag}".`);
    }
    // Allow negative numeric positionals (e.g. coordinates) without treating them as flags.
    if (/^-\d/.test(arg)) {
      positionals.push(arg);
      continue;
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
    throw new ComputerCliUsageError(`Missing required numeric argument <${name}>.`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ComputerCliUsageError(`Invalid number for ${name}: "${raw}".`);
  }
  return value;
}

function parsePositiveNumberArg(raw: string | undefined, name: string): number {
  const value = parseNumberArg(raw, name);
  if (value <= 0) {
    throw new ComputerCliUsageError(`${name} must be a positive number (received "${raw}").`);
  }
  return value;
}

function parsePositiveIntArg(raw: string | undefined, name: string): number {
  const value = parseNumberArg(raw, name);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ComputerCliUsageError(`${name} must be a positive integer (received "${raw}").`);
  }
  return value;
}

function parseNonnegativeIntArg(raw: string | undefined, name: string): number {
  const value = parseNumberArg(raw, name);
  if (!Number.isInteger(value) || value < 0) {
    throw new ComputerCliUsageError(
      `${name} must be a nonnegative integer (received "${raw}").`,
    );
  }
  return value;
}

function parseScreenshotFormat(raw: string | undefined): ComputerScreenshotFormat {
  const value = raw ?? 'png';
  if (!(COMPUTER_SCREENSHOT_FORMATS as readonly string[]).includes(value)) {
    throw new ComputerCliUsageError(
      `Invalid screenshot format "${value}". Expected one of: ${COMPUTER_SCREENSHOT_FORMATS.join(', ')}.`,
    );
  }
  return value as ComputerScreenshotFormat;
}

function parseMouseButton(raw: string | undefined): ComputerMouseButton {
  const value = (raw ?? 'left').trim().toLowerCase();
  if (!(COMPUTER_MOUSE_BUTTONS as readonly string[]).includes(value)) {
    throw new ComputerCliUsageError(
      `Invalid mouse button "${raw ?? ''}". Expected one of: ${COMPUTER_MOUSE_BUTTONS.join(', ')}.`,
    );
  }
  return value as ComputerMouseButton;
}

function parseScrollDirection(raw: string | undefined): ComputerScrollDirection {
  if (!raw) {
    throw new ComputerCliUsageError(
      `Missing scroll direction. Expected one of: ${COMPUTER_SCROLL_DIRECTIONS.join(', ')}.`,
    );
  }
  if (!(COMPUTER_SCROLL_DIRECTIONS as readonly string[]).includes(raw)) {
    throw new ComputerCliUsageError(
      `Invalid scroll direction "${raw}". Expected one of: ${COMPUTER_SCROLL_DIRECTIONS.join(', ')}.`,
    );
  }
  return raw as ComputerScrollDirection;
}

function parseModifierTokens(parsed: ParsedFlags): string[] {
  const raw = [...getAllValues(parsed, 'modifier'), ...getAllValues(parsed, 'modifiers')];
  const modifiers: string[] = [];
  for (const token of raw) {
    for (const piece of token.split(/[,+]/)) {
      const trimmed = piece.trim();
      if (trimmed) {
        modifiers.push(trimmed);
      }
    }
  }
  if (modifiers.length > 4) {
    throw new ComputerCliUsageError(
      `Too many modifiers (${modifiers.length}). At most 4 modifiers are supported.`,
    );
  }
  return modifiers;
}

function splitKeyTokens(rawTokens: readonly string[]): string[] {
  const keys: string[] = [];
  for (const token of rawTokens) {
    for (const piece of token.split(/[,+]/)) {
      const trimmed = piece.trim();
      if (trimmed) {
        keys.push(trimmed);
      }
    }
  }
  return keys;
}

function stripSingleTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, '');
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
 * Splits leading global flags (e.g. `happy computer --machine "Mac mini" state Safari`)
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

function assertNoPositionals(parsed: ParsedFlags): void {
  if (parsed.positionals.length > 0) {
    throw new ComputerCliUsageError(
      `Unexpected positional argument "${parsed.positionals[0]}".`,
    );
  }
}

function resolveAppAndRest(parsed: ParsedFlags): { app: string; rest: string[] } {
  const flagApp = getLastValue(parsed, 'app')?.trim();
  const rest = [...parsed.positionals];
  let app = flagApp || undefined;
  if (!app) {
    if (rest.length === 0) {
      throw new ComputerCliUsageError('Missing required argument <app>.');
    }
    app = rest.shift();
  }
  if (!app || !app.trim()) {
    throw new ComputerCliUsageError('Missing required argument <app>.');
  }
  return { app: app.trim(), rest };
}

function getWindowTarget(parsed: ParsedFlags): { windowId?: string; windowIndex?: number } {
  const windowId = getLastValue(parsed, 'window-id')?.trim();
  const windowIndexRaw = getLastValue(parsed, 'window-index');
  const windowIndex =
    windowIndexRaw !== undefined
      ? parseNonnegativeIntArg(windowIndexRaw, 'window-index')
      : undefined;
  return {
    ...(windowId ? { windowId } : {}),
    ...(windowIndex !== undefined ? { windowIndex } : {}),
  };
}

function getOptionalElementIndex(parsed: ParsedFlags): number | undefined {
  const raw = getLastValue(parsed, 'element', 'element-index');
  return raw !== undefined ? parseNonnegativeIntArg(raw, 'element') : undefined;
}

function parsePointArgs(
  parsed: ParsedFlags,
  coordinatePositionals: readonly string[],
): { x?: number; y?: number; elementIndex?: number } {
  const elementRaw = getLastValue(parsed, 'element', 'element-index');
  if (elementRaw !== undefined) {
    if (coordinatePositionals.length > 0) {
      throw new ComputerCliUsageError(
        `Unexpected positional argument "${coordinatePositionals[0]}".`,
      );
    }
    if (getLastValue(parsed, 'x') !== undefined || getLastValue(parsed, 'y') !== undefined) {
      throw new ComputerCliUsageError('Cannot combine --element with --x/--y.');
    }
    return { elementIndex: parseNonnegativeIntArg(elementRaw, 'element') };
  }

  const flagX = getLastValue(parsed, 'x');
  const flagY = getLastValue(parsed, 'y');
  let idx = 0;
  let xRaw = flagX;
  let yRaw = flagY;
  if (xRaw === undefined && idx < coordinatePositionals.length) {
    xRaw = coordinatePositionals[idx];
    idx += 1;
  }
  if (yRaw === undefined && idx < coordinatePositionals.length) {
    yRaw = coordinatePositionals[idx];
    idx += 1;
  }
  if (idx < coordinatePositionals.length) {
    throw new ComputerCliUsageError(
      `Unexpected positional argument "${coordinatePositionals[idx]}".`,
    );
  }
  if (xRaw === undefined || yRaw === undefined) {
    throw new ComputerCliUsageError(
      'Missing click/scroll target. Provide --element <n> or window-local <x> <y> coordinates.',
    );
  }
  return {
    x: parseNumberArg(xRaw, 'x'),
    y: parseNumberArg(yRaw, 'y'),
  };
}

/** Agent-readable default for opted-in action/state screenshots: small JPEG on disk, not inline base64. */
export const COMPUTER_ACTION_SCREENSHOT_DEFAULT_FORMAT: ComputerScreenshotFormat = 'jpeg';
export const COMPUTER_ACTION_SCREENSHOT_DEFAULT_MAX_EDGE = 1280;

export function defaultComputerScreenshotPath(format: ComputerScreenshotFormat): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  return joinPath(tmpdir(), 'happy-computer', `shot-${stamp}-${randomBytes(3).toString('hex')}.${ext}`);
}

/**
 * Screenshot options for state/actions. Omitted (the daemon then skips the capture) unless
 * `--screenshot` or a screenshot-specific option is given; when on, the image is written to a
 * file and only its path is printed, unless `--include-data` asks for inline base64.
 */
function buildActionScreenshotOptions(
  parsed: ParsedFlags,
  cwd: string,
  remoteMachine: boolean,
): { screenshot?: ComputerScreenshotOptions; localSavePath?: string } {
  const rawFormat = getLastValue(parsed, 'screenshot-format', 'format');
  const rawScale = getLastValue(parsed, 'scale');
  const rawMaxEdge = getLastValue(parsed, 'max-edge', 'max-size');
  const rawSavePath = getLastValue(parsed, 'save-path', 'output', 'o');
  const includeData = hasFlag(parsed, 'include-data');
  const optedIn =
    hasFlag(parsed, 'screenshot') ||
    includeData ||
    rawFormat !== undefined ||
    rawScale !== undefined ||
    rawMaxEdge !== undefined ||
    rawSavePath !== undefined;
  if (!optedIn) {
    return {};
  }

  const format =
    rawFormat !== undefined
      ? parseScreenshotFormat(rawFormat)
      : rawSavePath !== undefined && /\.png$/i.test(rawSavePath.trim())
        ? 'png'
        : COMPUTER_ACTION_SCREENSHOT_DEFAULT_FORMAT;
  const scale = rawScale !== undefined ? parsePositiveNumberArg(rawScale, 'scale') : undefined;
  const maxEdge =
    rawMaxEdge !== undefined
      ? parsePositiveIntArg(rawMaxEdge, 'max-edge')
      : scale === undefined
        ? COMPUTER_ACTION_SCREENSHOT_DEFAULT_MAX_EDGE
        : undefined;
  if (rawSavePath !== undefined && rawSavePath.trim() === '') {
    throw new ComputerCliUsageError('Screenshot save path must not be empty.');
  }
  const savePath =
    rawSavePath !== undefined
      ? resolvePath(cwd, rawSavePath)
      : includeData
        ? undefined
        : defaultComputerScreenshotPath(format);
  const sizing = {
    ...(scale !== undefined ? { scale } : {}),
    ...(maxEdge !== undefined ? { maxEdge } : {}),
  };

  if (remoteMachine && savePath) {
    // The remote daemon cannot write here; fetch the bytes and save them locally.
    return {
      screenshot: { include: true, format, includeData: true, ...sizing },
      localSavePath: savePath,
    };
  }
  return {
    screenshot: {
      include: true,
      format,
      includeData,
      ...sizing,
      ...(savePath ? { savePath } : {}),
    },
  };
}

function pickTextInput(
  parsed: ParsedFlags,
  remaining: readonly string[],
  flagName: 'text' | 'value',
  stdinText: string | undefined,
  label: string,
): string {
  const stdinFlag = flagName === 'value' ? 'value-stdin' : 'text-stdin';
  if (hasFlag(parsed, stdinFlag)) {
    if (stdinText === undefined) {
      throw new ComputerCliUsageError(`Option --${stdinFlag} requires stdin input.`);
    }
    if (remaining.length > 0) {
      throw new ComputerCliUsageError(`Unexpected positional argument "${remaining[0]}".`);
    }
    return stripSingleTrailingNewline(stdinText);
  }
  const flagValue = getLastValue(parsed, flagName);
  if (flagValue !== undefined) {
    if (remaining.length > 0) {
      throw new ComputerCliUsageError(`Unexpected positional argument "${remaining[0]}".`);
    }
    return flagValue;
  }
  if (remaining.length > 0) {
    return remaining.join(' ');
  }
  throw new ComputerCliUsageError(`Missing required argument <${label}>.`);
}

function getNonEmptyOption(parsed: ParsedFlags, key: string, label: string): string | undefined {
  const raw = getLastValue(parsed, key);
  if (raw === undefined) {
    return undefined;
  }
  if (raw.length === 0) {
    throw new ComputerCliUsageError(`Option --${key} requires a non-empty ${label}.`);
  }
  return raw;
}

export function formatComputerHelp(subcommand?: string): string {
  if (subcommand) {
    const normalized = SUBCOMMAND_ALIASES[subcommand] ?? subcommand;
    if (SUBCOMMAND_HELP[normalized]) {
      return SUBCOMMAND_HELP[normalized];
    }
  }
  return `
${chalk.bold('happy computer')} - Control desktop apps on this machine or a remote Happy machine

${chalk.bold('Usage:')}
  happy computer [--machine <id>] <command> [args] [options]

${chalk.bold('Discovery Commands:')}
  doctor                            Diagnose permissions, helper, and background transport
  capabilities                      Show provider capabilities and platform support
  list-apps                         List running apps (--query <text>, --include-system)
  list-windows <app>                List windows for an app (--no-minimized)
  launch <app>                      Launch an app (--activate / --foreground)

${chalk.bold('Observation Commands:')}
  state <app>                       Print the accessibility tree snapshot (--full-tree, --query, --max-elements, --max-depth)
  screenshot <app>                  Capture a screenshot to a file (--format png|jpeg, --output <path>)

${chalk.bold('Input Commands:')}
  click <app> (--element <n> | <x> <y>)
                                    Click an element or window-local coordinates
  secondary-action <app> <element> <action>
                                    Perform a secondary accessibility action
  set-value <app> <element> <value> Set a value on an element (--value, --value-stdin)
  type <app> <text>                 Type text (--text, --text-stdin, --element <n>)
  key <app> <key>                   Press a single key
  hotkey <app> <keys...>            Press a key chord (e.g. Cmd+Shift+P or --keys "Cmd,Shift,P")
  paste <app> <text>                Paste text (--text, --text-stdin)
  scroll <app> (--element <n> | <x> <y>) <direction>
                                    Scroll up|down|left|right (--pages)
  drag <app> (--from-element <n> --to-element <n> | fromX fromY toX toY)
                                    Drag between elements or coordinates (--duration)
  wait <app>                        Wait for --text, --enabled, or --window-title (--timeout <ms>)
  batch <app> <steps...>            Run multiple steps in one locked round-trip (--input/--input-file)

${chalk.bold('Setup & Permissions:')}
  permissions                       Open the Happy Next Computer Use permissions window (--permission accessibility|screenshots, --locale <lang>)

${chalk.bold('Global & Common Options:')}
  --machine <id>                    Target machine ID from \`happy context\` (default: current machine)
  --window-id <id>                  Target a specific window ID
  --window-index <n>                Target a window by index from list-windows
  --restore-window                  Bring the window forward before acting
  --allow-system-shortcut           Allow system-level shortcuts for key/hotkey
  --screenshot                      Also capture a screenshot after state/actions (off by default; saved
                                    as a JPEG file, max edge 1280, and only the path is printed)
  --include-data                    Return screenshot bytes as inline base64 instead of a file (large)
  --full-tree                       Request the full accessibility tree for state
  --query <text>                    Filter state/list-apps results by text
  --text-stdin                      Read text from stdin for type/paste
  --value-stdin                     Read value from stdin for set-value (a single trailing newline is stripped)
  --json                            Output machine-readable JSON
  -h, --help                        Show help for computer or a specific subcommand

${chalk.bold('Tips for agents:')}
  State and actions return the accessibility tree (actions return only what changed); act on
  element indexes from it. For multi-step flows on one app, prefer \`batch\` to save round-trips.
  Add --screenshot only when you need pixels, e.g. after an action reports
  "unverified (suspected_noop)" or for canvas/web content the tree does not describe.

${chalk.bold('Examples:')}
  happy computer list-apps
  happy computer state Safari
  happy computer --machine <machineId> state Safari --full-tree
  happy computer click Safari --element 12
  happy computer click Safari 240 180 --button right --count 2
  happy computer hotkey Safari Cmd+Shift+P
  happy computer wait Safari --text "Upload complete" --timeout 30000
  happy computer batch Safari "click --element 12" "type hello" "key Return" "wait --text Results"
  happy computer click Safari --element 12 --screenshot
  happy computer screenshot Safari --output shot.png
`.trim();
}

const SUBCOMMAND_HELP: Readonly<Record<string, string>> = {
  doctor: `Usage: happy computer [--machine <id>] doctor [--json]`,
  capabilities: `Usage: happy computer [--machine <id>] capabilities [--json]`,
  permissions: `Usage: happy computer [--machine <id>] permissions [accessibility|screenshots] [--permission accessibility|screenshots] [--locale <lang>] [--json]`,
  'list-apps': `Usage: happy computer [--machine <id>] list-apps [--query <text>] [--include-system] [--json]`,
  'list-windows': `Usage: happy computer [--machine <id>] list-windows <app> [--app <app>] [--no-minimized] [--json]`,
  launch: `Usage: happy computer [--machine <id>] launch <app> [--activate|--foreground] [--json]`,
  state: `Usage: happy computer [--machine <id>] state <app> [--window-id <id>] [--window-index <n>] [--full-tree] [--query <text>] [--max-elements <n>] [--max-depth <n>] [--screenshot] [--screenshot-format png|jpeg] [--scale <n>] [--max-edge <n>] [--save-path <path>] [--json]`,
  click: `Usage: happy computer [--machine <id>] click <app> (--element <n> | <x> <y>) [--button left|right|middle] [--count <1-3>] [--modifier <key>...] [--restore-window] [--screenshot] [--json]`,
  'secondary-action': `Usage: happy computer [--machine <id>] secondary-action <app> <elementIndex> <action> [--action <action>] [--screenshot] [--json]`,
  'set-value': `Usage: happy computer [--machine <id>] set-value <app> <element> <value> [--value <value>] [--value-stdin] [--screenshot] [--json]`,
  type: `Usage: happy computer [--machine <id>] type <app> <text> [--text <text>] [--text-stdin] [--element <n>] [--restore-window] [--screenshot] [--json]`,
  key: `Usage: happy computer [--machine <id>] key <app> <key> [--restore-window] [--allow-system-shortcut] [--screenshot] [--json]`,
  hotkey: `Usage: happy computer [--machine <id>] hotkey <app> <keys...> [--keys <keys>] [--restore-window] [--allow-system-shortcut] [--screenshot] [--json]`,
  paste: `Usage: happy computer [--machine <id>] paste <app> <text> [--text <text>] [--text-stdin] [--restore-window] [--screenshot] [--json]`,
  scroll: `Usage: happy computer [--machine <id>] scroll <app> (--element <n> | <x> <y>) <up|down|left|right> [--pages <n>] [--restore-window] [--screenshot] [--json]`,
  drag: `Usage: happy computer [--machine <id>] drag <app> (--from-element <n> --to-element <n> | <fromX> <fromY> <toX> <toY>) [--from-x <n>] [--from-y <n>] [--to-x <n>] [--to-y <n>] [--duration <ms>] [--restore-window] [--screenshot] [--json]`,
  wait: `Usage: happy computer [--machine <id>] wait <app> [--text <text>] [--enabled <text>] [--window-title <text>] [--timeout <ms>] [--screenshot] [--json]`,
  screenshot: `Usage: happy computer [--machine <id>] screenshot <app> [--format png|jpeg] [--scale <n>] [--max-edge <n>] [--output <path>] [--include-data] [--json]`,
  batch: `Usage: happy computer [--machine <id>] batch <app> <step...> [--input <json|->] [--input-file <path>] [--continue-on-unverified] [--timeout <ms>] [--window-id <id>] [--window-index <n>] [--screenshot] [--json]`,
};

function buildComputerControlRequestFromParsed(
  subcommand: string,
  parsed: ParsedFlags,
  cwd: string,
  stdinText: string | undefined,
): BuiltComputerControlRequest {
  const json = hasFlag(parsed, 'json');
  const rawMachine = getLastValue(parsed, 'machine', 'm', 'machine-id')?.trim();
  const machine = rawMachine || undefined;
  const remoteMachine = isRemoteMachineRef(machine);
  const wrap = (
    request: ComputerControlRequest,
    extra?: { localSavePath?: string },
  ): BuiltComputerControlRequest => ({
    json,
    ...(machine ? { machine } : {}),
    ...(extra?.localSavePath ? { localSavePath: extra.localSavePath } : {}),
    request,
  });

  switch (subcommand) {
    case 'capabilities':
      assertNoPositionals(parsed);
      return wrap({ action: 'capabilities', params: {} });

    case 'doctor':
      assertNoPositionals(parsed);
      return wrap({ action: 'doctor', params: {} });

    case 'permissions': {
      const flagPermission = getLastValue(parsed, 'permission')?.trim();
      const rest = [...parsed.positionals];
      let rawPermission = flagPermission || undefined;
      if (!rawPermission && rest.length > 0) {
        rawPermission = rest.shift()?.trim();
      }
      if (rest.length > 0) {
        throw new ComputerCliUsageError(`Unexpected positional argument "${rest[0]}".`);
      }
      let permission: ComputerPermissionId | undefined;
      if (rawPermission !== undefined) {
        const normalized = rawPermission.toLowerCase();
        if (normalized === 'accessibility') {
          permission = 'accessibility';
        } else if (
          normalized === 'screenshots' ||
          normalized === 'screen' ||
          normalized === 'screen-recording'
        ) {
          permission = 'screenshots';
        } else {
          throw new ComputerCliUsageError(
            `Invalid permission "${rawPermission}". Expected one of: accessibility, screenshots.`,
          );
        }
      }
      const locale = getNonEmptyOption(parsed, 'locale', 'locale');
      return wrap({
        action: 'permissions',
        params: {
          ...(permission ? { permission } : {}),
          ...(locale ? { locale } : {}),
        },
      });
    }

    case 'list-apps': {
      assertNoPositionals(parsed);
      const query = getNonEmptyOption(parsed, 'query', 'query');
      return wrap({
        action: 'list-apps',
        params: {
          ...(query !== undefined ? { query } : {}),
          includeSystem: hasFlag(parsed, 'include-system'),
        },
      });
    }

    case 'list-windows': {
      const { app, rest } = resolveAppAndRest(parsed);
      if (rest.length > 0) {
        throw new ComputerCliUsageError(`Unexpected positional argument "${rest[0]}".`);
      }
      return wrap({
        action: 'list-windows',
        params: {
          app,
          includeMinimized: !hasFlag(parsed, 'no-minimized'),
        },
      });
    }

    case 'launch': {
      const { app, rest } = resolveAppAndRest(parsed);
      if (rest.length > 0) {
        throw new ComputerCliUsageError(`Unexpected positional argument "${rest[0]}".`);
      }
      return wrap({
        action: 'launch-app',
        params: {
          app,
          activate: hasFlag(parsed, 'activate', 'foreground'),
        },
      });
    }

    case 'state': {
      const { app, rest } = resolveAppAndRest(parsed);
      if (rest.length > 0) {
        throw new ComputerCliUsageError(`Unexpected positional argument "${rest[0]}".`);
      }
      const windowTarget = getWindowTarget(parsed);
      const elementIndex = getOptionalElementIndex(parsed);
      const query = getNonEmptyOption(parsed, 'query', 'query');
      const maxElementsRaw = getLastValue(parsed, 'max-elements');
      const maxElements =
        maxElementsRaw !== undefined
          ? parsePositiveIntArg(maxElementsRaw, 'max-elements')
          : undefined;
      if (maxElements !== undefined && maxElements > 10_000) {
        throw new ComputerCliUsageError('max-elements must be <= 10000.');
      }
      const maxDepthRaw = getLastValue(parsed, 'max-depth');
      const maxDepth =
        maxDepthRaw !== undefined ? parsePositiveIntArg(maxDepthRaw, 'max-depth') : undefined;
      if (maxDepth !== undefined && maxDepth > 64) {
        throw new ComputerCliUsageError('max-depth must be <= 64.');
      }
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'get-app-state',
        params: {
          app,
          ...windowTarget,
          ...(elementIndex !== undefined ? { elementIndex } : {}),
          fullTree: hasFlag(parsed, 'full-tree'),
          ...(query !== undefined ? { query } : {}),
          ...(maxElements !== undefined ? { maxElements } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'click': {
      const { app, rest } = resolveAppAndRest(parsed);
      const point = parsePointArgs(parsed, rest);
      const mouseButton = parseMouseButton(getLastValue(parsed, 'button', 'mouse-button'));
      const countRaw = getLastValue(parsed, 'count', 'click-count');
      const clickCount = countRaw !== undefined ? parsePositiveIntArg(countRaw, 'count') : 1;
      if (clickCount > 3) {
        throw new ComputerCliUsageError('click count must be between 1 and 3.');
      }
      const modifiers = parseModifierTokens(parsed);
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'click',
        params: {
          app,
          ...getWindowTarget(parsed),
          ...(point.elementIndex !== undefined
            ? { elementIndex: point.elementIndex }
            : { x: point.x as number, y: point.y as number }),
          mouseButton,
          clickCount,
          ...(modifiers.length > 0 ? { modifiers } : {}),
          restoreWindow: hasFlag(parsed, 'restore-window'),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'secondary-action': {
      const { app, rest } = resolveAppAndRest(parsed);
      const elementFlag = getLastValue(parsed, 'element', 'element-index');
      const actionFlag = getLastValue(parsed, 'action');
      let elementRaw: string | undefined;
      let actionPositionals: string[];
      if (elementFlag !== undefined) {
        elementRaw = elementFlag;
        actionPositionals = rest;
      } else {
        if (rest.length === 0) {
          throw new ComputerCliUsageError(
            'Missing required argument <elementIndex> for secondary-action.',
          );
        }
        elementRaw = rest[0];
        actionPositionals = rest.slice(1);
      }
      let action: string | undefined;
      if (actionFlag !== undefined) {
        if (actionPositionals.length > 0) {
          throw new ComputerCliUsageError(
            `Unexpected positional argument "${actionPositionals[0]}".`,
          );
        }
        action = actionFlag;
      } else {
        action = actionPositionals.length > 0 ? actionPositionals.join(' ') : undefined;
      }
      if (action === undefined || action.trim() === '') {
        throw new ComputerCliUsageError(
          'Missing required argument <action> for secondary-action.',
        );
      }
      const elementIndex = parseNonnegativeIntArg(elementRaw, 'element');
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'perform-secondary-action',
        params: {
          app,
          ...getWindowTarget(parsed),
          elementIndex,
          action: action.trim(),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'set-value': {
      const { app, rest } = resolveAppAndRest(parsed);
      const elementFlag = getLastValue(parsed, 'element', 'element-index');
      let elementRaw: string | undefined = elementFlag;
      let remaining = rest;
      if (elementFlag === undefined) {
        if (remaining.length === 0) {
          throw new ComputerCliUsageError('Missing required argument <element> for set-value.');
        }
        elementRaw = remaining[0];
        remaining = remaining.slice(1);
      }
      const elementIndex = parseNonnegativeIntArg(elementRaw, 'element');
      const value = pickTextInput(parsed, remaining, 'value', stdinText, 'value');
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'set-value',
        params: {
          app,
          ...getWindowTarget(parsed),
          elementIndex,
          value,
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'type': {
      const { app, rest } = resolveAppAndRest(parsed);
      const elementIndex = getOptionalElementIndex(parsed);
      const text = pickTextInput(parsed, rest, 'text', stdinText, 'text');
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'type-text',
        params: {
          app,
          ...getWindowTarget(parsed),
          text,
          ...(elementIndex !== undefined ? { elementIndex } : {}),
          restoreWindow: hasFlag(parsed, 'restore-window'),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'key': {
      const { app, rest } = resolveAppAndRest(parsed);
      const keyFlag = getLastValue(parsed, 'key');
      let key: string | undefined = keyFlag;
      if (key !== undefined) {
        if (rest.length > 0) {
          throw new ComputerCliUsageError(`Unexpected positional argument "${rest[0]}".`);
        }
      } else {
        if (rest.length === 0) {
          throw new ComputerCliUsageError('Missing required argument <key>.');
        }
        key = rest[0];
        if (rest.length > 1) {
          throw new ComputerCliUsageError(`Unexpected positional argument "${rest[1]}".`);
        }
      }
      if (key.trim() === '') {
        throw new ComputerCliUsageError('Missing required argument <key>.');
      }
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'press-key',
        params: {
          app,
          ...getWindowTarget(parsed),
          key: key.trim(),
          restoreWindow: hasFlag(parsed, 'restore-window'),
          allowSystemShortcut: hasFlag(parsed, 'allow-system-shortcut'),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'hotkey': {
      const { app, rest } = resolveAppAndRest(parsed);
      const keys = splitKeyTokens([...rest, ...getAllValues(parsed, 'keys')]);
      if (keys.length === 0) {
        throw new ComputerCliUsageError('Missing required argument <keys...> for hotkey.');
      }
      if (keys.length > 8) {
        throw new ComputerCliUsageError('hotkey supports at most 8 keys in one chord.');
      }
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'hotkey',
        params: {
          app,
          ...getWindowTarget(parsed),
          keys,
          restoreWindow: hasFlag(parsed, 'restore-window'),
          allowSystemShortcut: hasFlag(parsed, 'allow-system-shortcut'),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'paste': {
      const { app, rest } = resolveAppAndRest(parsed);
      const text = pickTextInput(parsed, rest, 'text', stdinText, 'text');
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'paste-text',
        params: {
          app,
          ...getWindowTarget(parsed),
          text,
          restoreWindow: hasFlag(parsed, 'restore-window'),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'scroll': {
      const { app, rest } = resolveAppAndRest(parsed);
      const elementFlag = getLastValue(parsed, 'element', 'element-index');
      let directionRaw = getLastValue(parsed, 'direction');
      let coordinatePositionals: string[];
      if (elementFlag !== undefined) {
        if (rest.length > 1) {
          throw new ComputerCliUsageError(`Unexpected positional argument "${rest[1]}".`);
        }
        if (directionRaw === undefined && rest.length === 1) {
          directionRaw = rest[0];
        }
        coordinatePositionals = [];
      } else {
        const coords = [...rest];
        if (directionRaw === undefined) {
          if (coords.length === 0) {
            throw new ComputerCliUsageError(
              `Missing scroll direction. Expected one of: ${COMPUTER_SCROLL_DIRECTIONS.join(', ')}.`,
            );
          }
          directionRaw = coords.pop();
        }
        coordinatePositionals = coords;
      }
      const direction = parseScrollDirection(directionRaw);
      const point = parsePointArgs(parsed, coordinatePositionals);
      const pagesRaw = getLastValue(parsed, 'pages');
      const pages = pagesRaw !== undefined ? parsePositiveNumberArg(pagesRaw, 'pages') : 1;
      if (pages > 100) {
        throw new ComputerCliUsageError('pages must be <= 100.');
      }
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'scroll',
        params: {
          app,
          ...getWindowTarget(parsed),
          ...(point.elementIndex !== undefined
            ? { elementIndex: point.elementIndex }
            : { x: point.x as number, y: point.y as number }),
          direction,
          pages,
          restoreWindow: hasFlag(parsed, 'restore-window'),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'drag': {
      const { app, rest } = resolveAppAndRest(parsed);
      const fromElementRaw = getLastValue(parsed, 'from-element');
      const toElementRaw = getLastValue(parsed, 'to-element');
      const hasCoordinateFlags = ['from-x', 'from-y', 'to-x', 'to-y'].some(
        (flag) => getLastValue(parsed, flag) !== undefined,
      );
      let targetParams: Record<string, number>;
      if (fromElementRaw !== undefined || toElementRaw !== undefined) {
        if (fromElementRaw === undefined || toElementRaw === undefined) {
          throw new ComputerCliUsageError(
            'drag requires both --from-element and --to-element when using element targets.',
          );
        }
        if (rest.length > 0 || hasCoordinateFlags) {
          throw new ComputerCliUsageError(
            'Cannot combine element drag targets with coordinate targets.',
          );
        }
        targetParams = {
          fromElementIndex: parseNonnegativeIntArg(fromElementRaw, 'from-element'),
          toElementIndex: parseNonnegativeIntArg(toElementRaw, 'to-element'),
        };
      } else {
        const fieldFlags: Array<[string, string]> = [
          ['from-x', 'fromX'],
          ['from-y', 'fromY'],
          ['to-x', 'toX'],
          ['to-y', 'toY'],
        ];
        let idx = 0;
        const values: Record<string, number> = {};
        for (const [flag, field] of fieldFlags) {
          let raw = getLastValue(parsed, flag);
          if (raw === undefined && idx < rest.length) {
            raw = rest[idx];
            idx += 1;
          }
          if (raw !== undefined) {
            values[field] = parseNumberArg(raw, field);
          }
        }
        if (idx < rest.length) {
          throw new ComputerCliUsageError(`Unexpected positional argument "${rest[idx]}".`);
        }
        if (
          values.fromX === undefined ||
          values.fromY === undefined ||
          values.toX === undefined ||
          values.toY === undefined
        ) {
          throw new ComputerCliUsageError(
            'drag requires --from-element/--to-element or all of fromX, fromY, toX and toY coordinates.',
          );
        }
        targetParams = values;
      }
      const durationRaw = getLastValue(parsed, 'duration');
      const durationMs =
        durationRaw !== undefined ? parsePositiveIntArg(durationRaw, 'duration') : undefined;
      if (durationMs !== undefined && durationMs > 30_000) {
        throw new ComputerCliUsageError('duration must be <= 30000ms.');
      }
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'drag',
        params: {
          app,
          ...getWindowTarget(parsed),
          ...targetParams,
          ...(durationMs !== undefined ? { durationMs } : {}),
          restoreWindow: hasFlag(parsed, 'restore-window'),
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'wait': {
      const { app, rest } = resolveAppAndRest(parsed);
      if (rest.length > 0) {
        throw new ComputerCliUsageError(`Unexpected positional argument "${rest[0]}".`);
      }
      const text = getNonEmptyOption(parsed, 'text', 'text');
      const enabled = getNonEmptyOption(parsed, 'enabled', 'text');
      const windowTitle = getNonEmptyOption(parsed, 'window-title', 'title');
      if (text === undefined && enabled === undefined && windowTitle === undefined) {
        throw new ComputerCliUsageError(
          'wait requires at least one of --text, --enabled, or --window-title.',
        );
      }
      const timeoutRaw = getLastValue(parsed, 'timeout', 'timeout-ms');
      const timeoutMs =
        timeoutRaw !== undefined
          ? parsePositiveIntArg(timeoutRaw, 'timeout')
          : COMPUTER_WAIT_DEFAULT_TIMEOUT_MS;
      if (timeoutMs > COMPUTER_WAIT_MAX_TIMEOUT_MS) {
        throw new ComputerCliUsageError(
          `timeout must be <= ${COMPUTER_WAIT_MAX_TIMEOUT_MS}ms.`,
        );
      }
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'wait',
        params: {
          app,
          ...getWindowTarget(parsed),
          ...(text !== undefined ? { text } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(windowTitle !== undefined ? { windowTitle } : {}),
          timeoutMs,
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    case 'screenshot': {
      const { app, rest } = resolveAppAndRest(parsed);
      if (rest.length > 0) {
        throw new ComputerCliUsageError(`Unexpected positional argument "${rest[0]}".`);
      }
      const format = parseScreenshotFormat(getLastValue(parsed, 'format', 'screenshot-format'));
      const scaleRaw = getLastValue(parsed, 'scale');
      const scale = scaleRaw !== undefined ? parsePositiveNumberArg(scaleRaw, 'scale') : undefined;
      const maxEdgeRaw = getLastValue(parsed, 'max-edge', 'max-size');
      const maxEdge =
        maxEdgeRaw !== undefined ? parsePositiveIntArg(maxEdgeRaw, 'max-edge') : undefined;
      const outputRaw = getLastValue(parsed, 'output', 'o', 'save-path');
      if (outputRaw !== undefined && outputRaw.trim() === '') {
        throw new ComputerCliUsageError('Output path must not be empty.');
      }
      const savePath =
        outputRaw !== undefined
          ? resolvePath(cwd, outputRaw)
          : hasFlag(parsed, 'include-data')
            ? undefined
            : defaultComputerScreenshotPath(format);
      const includeData = !savePath || remoteMachine;
      const request: ComputerControlRequest = {
        action: 'screenshot',
        params: {
          app,
          ...getWindowTarget(parsed),
          format,
          ...(scale !== undefined ? { scale } : {}),
          ...(maxEdge !== undefined ? { maxEdge } : {}),
          ...(remoteMachine || !savePath ? {} : { savePath }),
          includeData,
        },
      };
      return wrap(request, {
        localSavePath: remoteMachine ? savePath : undefined,
      });
    }

    case 'batch': {
      const { app, rest } = resolveAppAndRest(parsed);
      const windowTarget = getWindowTarget(parsed);
      const rawInput = getLastValue(parsed, 'input');
      const rawInputFile = getLastValue(parsed, 'input-file');
      if (rawInput !== undefined && rawInputFile !== undefined) {
        throw new ComputerCliUsageError('Specify either --input or --input-file, not both.');
      }
      const timeoutRaw = getLastValue(parsed, 'timeout', 'timeout-ms');
      const timeoutMs =
        timeoutRaw !== undefined
          ? parsePositiveIntArg(timeoutRaw, 'timeout')
          : COMPUTER_BATCH_DEFAULT_TIMEOUT_MS;
      if (timeoutMs > COMPUTER_BATCH_MAX_TIMEOUT_MS) {
        throw new ComputerCliUsageError(
          `batch timeout must be <= ${COMPUTER_BATCH_MAX_TIMEOUT_MS}ms.`,
        );
      }
      let steps: ComputerBatchStep[];
      if (rawInput !== undefined || rawInputFile !== undefined) {
        if (rest.length > 0) {
          throw new ComputerCliUsageError(
            'Do not mix positional step arguments with --input / --input-file.',
          );
        }
        const jsonPayload = rawInput === '-' ? stdinText : rawInput ?? stdinText;
        if (jsonPayload === undefined) {
          throw new ComputerCliUsageError('Missing batch JSON input.');
        }
        steps = parseBatchStepsFromJson(jsonPayload, app, windowTarget);
      } else {
        if (rest.length === 0) {
          throw new ComputerCliUsageError(
            'batch requires at least one step string or --input / --input-file.',
          );
        }
        if (rest.length > COMPUTER_BATCH_MAX_STEPS) {
          throw new ComputerCliUsageError(
            `Batch accepts at most ${COMPUTER_BATCH_MAX_STEPS} steps (got ${rest.length}).`,
          );
        }
        steps = rest.map((line, idx) => parseBatchStepLine(line, idx, app, windowTarget, cwd));
      }
      const shot = buildActionScreenshotOptions(parsed, cwd, remoteMachine);
      const request: ComputerControlRequest = {
        action: 'batch',
        params: {
          app,
          ...windowTarget,
          steps,
          stopOnUnverified: !hasFlag(parsed, 'continue-on-unverified'),
          timeoutMs,
          ...(shot.screenshot ? { screenshot: shot.screenshot } : {}),
        },
      };
      return wrap(request, { localSavePath: shot.localSavePath });
    }

    default:
      throw new ComputerCliUsageError(
        `Unknown computer command "${subcommand}". Run "happy computer --help" to see available commands.`,
      );
  }
}

const BATCH_ALLOWED_ACTIONS = new Set<ComputerBatchStep['action']>([
  'click',
  'perform-secondary-action',
  'set-value',
  'type-text',
  'press-key',
  'hotkey',
  'paste-text',
  'scroll',
  'drag',
  'wait',
]);

/** Quote-aware tokenizer for `happy computer batch` step strings (e.g. `"type 'hello world'"`). */
export function splitBatchStepLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        current += line[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      current += line[i + 1]!;
      inToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) {
    throw new ComputerCliUsageError(`Unclosed quote in batch step: ${line}`);
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function parseBatchStepLine(
  line: string,
  stepIndex: number,
  app: string,
  windowTarget: { windowId?: string; windowIndex?: number },
  cwd: string,
): ComputerBatchStep {
  const tokens = splitBatchStepLine(line.trim());
  if (tokens.length === 0) {
    throw new ComputerCliUsageError(`Batch step ${stepIndex + 1} is empty.`);
  }
  const subToken = tokens[0]!;
  const normalized = SUBCOMMAND_ALIASES[subToken];
  if (!normalized) {
    throw new ComputerCliUsageError(
      `Batch step ${stepIndex + 1}: unknown action "${subToken}".`,
    );
  }
  const stepParsed = parseFlags(tokens.slice(1));
  if (hasFlag(stepParsed, 'screenshot') || hasFlag(stepParsed, 'include-data')) {
    throw new ComputerCliUsageError(
      `Batch step ${stepIndex + 1}: pass --screenshot on the batch command itself, not on individual steps.`,
    );
  }
  if (!stepParsed.values.has('app')) {
    stepParsed.values.set('app', [app]);
  }
  if (windowTarget.windowId !== undefined && !stepParsed.values.has('window-id')) {
    stepParsed.values.set('window-id', [windowTarget.windowId]);
  }
  if (windowTarget.windowIndex !== undefined && !stepParsed.values.has('window-index')) {
    stepParsed.values.set('window-index', [String(windowTarget.windowIndex)]);
  }
  const built = buildComputerControlRequestFromParsed(normalized, stepParsed, cwd, undefined);
  if (!BATCH_ALLOWED_ACTIONS.has(built.request.action as ComputerBatchStep['action'])) {
    throw new ComputerCliUsageError(
      `Batch step ${stepIndex + 1}: action "${built.request.action}" is not supported inside batch.`,
    );
  }
  const validated = ComputerBatchStepSchema.safeParse({
    action: built.request.action,
    params: built.request.params,
  });
  if (!validated.success) {
    throw new ComputerCliUsageError(
      `Batch step ${stepIndex + 1}: ${validated.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  return validated.data;
}

function parseBatchStepsFromJson(
  rawJson: string,
  app: string,
  windowTarget: { windowId?: string; windowIndex?: number },
): ComputerBatchStep[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new ComputerCliUsageError(
      `Invalid JSON for batch steps: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { steps?: unknown }).steps)
      ? (parsed as { steps: unknown[] }).steps
      : null;
  if (!list) {
    throw new ComputerCliUsageError(
      'Batch JSON input must be an array of steps or an object with a "steps" array.',
    );
  }
  if (list.length === 0) {
    throw new ComputerCliUsageError('Batch requires at least 1 step.');
  }
  if (list.length > COMPUTER_BATCH_MAX_STEPS) {
    throw new ComputerCliUsageError(
      `Batch accepts at most ${COMPUTER_BATCH_MAX_STEPS} steps (got ${list.length}).`,
    );
  }
  return list.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new ComputerCliUsageError(`Batch step ${idx + 1} must be an object with action and params.`);
    }
    const raw = entry as { action?: unknown; params?: unknown };
    const rawParams =
      raw.params && typeof raw.params === 'object'
        ? { ...(raw.params as Record<string, unknown>) }
        : {};
    if (typeof rawParams.app !== 'string' || !rawParams.app.trim()) {
      rawParams.app = app;
    }
    if (windowTarget.windowId !== undefined && rawParams.windowId === undefined) {
      rawParams.windowId = windowTarget.windowId;
    }
    if (windowTarget.windowIndex !== undefined && rawParams.windowIndex === undefined) {
      rawParams.windowIndex = windowTarget.windowIndex;
    }
    const validated = ComputerBatchStepSchema.safeParse({
      action: raw.action,
      params: rawParams,
    });
    if (!validated.success) {
      throw new ComputerCliUsageError(
        `Batch step ${idx + 1}: ${validated.error.issues.map((i) => `${i.path.join('.') || 'step'}: ${i.message}`).join('; ')}`,
      );
    }
    return validated.data;
  });
}

export function buildComputerControlRequest(
  subcommand: string,
  subArgs: readonly string[],
  cwd: string,
  options: BuildComputerControlRequestOptions = {},
): BuiltComputerControlRequest {
  const normalized = SUBCOMMAND_ALIASES[subcommand] ?? subcommand;
  const parsed = parseFlags(subArgs);
  return buildComputerControlRequestFromParsed(normalized, parsed, cwd, options.stdinText);
}

function formatAppLine(app: ComputerListedApp | ComputerAppInfo): string {
  const bundleId = 'bundleId' in app ? app.bundleId ?? null : null;
  return `${app.name} (${bundleId ?? 'no bundle'}) pid=${app.pid}`;
}

function formatWindowLine(window: ComputerWindowListWindow): string {
  const id = window.id ?? '-';
  return `#${window.index} id=${id} "${window.title}" ${window.width}x${window.height}`;
}

function formatSnapshotScreenshotLine(snapshot: ComputerSnapshot): string | undefined {
  if (snapshot.screenshot) {
    const shot = snapshot.screenshot;
    const parts = [
      `${shot.format.toUpperCase()} ${shot.width}x${shot.height}`,
      shot.byteLength !== undefined ? `${shot.byteLength} bytes` : undefined,
      shot.path ? `saved to ${shot.path}` : undefined,
      shot.dataOmitted ? 'data omitted' : undefined,
    ].filter(Boolean);
    return `Screenshot: ${parts.join(', ')}`;
  }
  if (snapshot.screenshotStatus) {
    // Skipping is the default (not requested), so it gets no line.
    if (snapshot.screenshotStatus.state === 'failed') {
      return `Screenshot: failed [${snapshot.screenshotStatus.code}]: ${snapshot.screenshotStatus.message}`;
    }
  }
  return undefined;
}

function printSnapshot(
  snapshot: ComputerSnapshot,
  stdout: (line: string) => void,
): void {
  if (snapshot.treeText) {
    for (const line of snapshot.treeText.split('\n')) {
      stdout(line);
    }
  } else {
    stdout('(empty accessibility tree)');
  }
  const screenshotLine = formatSnapshotScreenshotLine(snapshot);
  if (screenshotLine) {
    stdout(screenshotLine);
  }
}

function formatDelivery(delivery: ComputerDeliveryMode | undefined): string | undefined {
  return delivery ? `delivery=${delivery}` : undefined;
}

function printHumanResult(
  response: Extract<ComputerControlResponse, { ok: true }>,
  stdout: (line: string) => void,
): void {
  const { result } = response;
  switch (result.action) {
    case 'doctor': {
      const report = result.data;
      stdout(`Computer doctor: ${report.ok ? 'ok' : 'needs attention'}`);
      stdout(
        `Platform: ${report.platform}${report.platformVersion ? ` ${report.platformVersion}` : ''}`,
      );
      stdout(
        `Accessibility: ${report.accessibility.status}${report.accessibility.detail ? ` (${report.accessibility.detail})` : ''}`,
      );
      stdout(
        `Screen recording: ${report.screenRecording.status}${report.screenRecording.detail ? ` (${report.screenRecording.detail})` : ''}`,
      );
      const transport = report.backgroundTransport;
      stdout(
        `Background transport: ${transport.available ? 'available' : 'unavailable'}${transport.mode ? ` (${transport.mode})` : ''}${transport.reason ? ` - ${transport.reason}` : ''}`,
      );
      const helper = report.helper;
      stdout(
        `Helper: ${helper.available ? 'available' : 'unavailable'}${helper.compiled ? ', compiled' : ', not compiled'}${helper.signed ? ', signed' : ', unsigned'}${helper.path ? ` (${helper.path})` : ''}${helper.reason ? ` - ${helper.reason}` : ''}`,
      );
      for (const item of report.missing) {
        stdout(`Missing: ${item}`);
      }
      for (const item of report.recommendations) {
        stdout(`Recommendation: ${item}`);
      }
      return;
    }

    case 'permissions': {
      const data = result.data;
      stdout(data.message);
      if (data.permissions) {
        stdout(
          `Accessibility: ${data.permissions.accessibility.status}${data.permissions.accessibility.detail ? ` (${data.permissions.accessibility.detail})` : ''}`,
        );
        stdout(
          `Screen recording: ${data.permissions.screenshots.status}${data.permissions.screenshots.detail ? ` (${data.permissions.screenshots.detail})` : ''}`,
        );
      }
      return;
    }

    case 'capabilities': {
      const caps = result.data;
      stdout(
        `Provider: ${caps.provider} ${caps.providerVersion} (platform: ${caps.platform}, protocol: ${caps.protocolVersion})`,
      );
      if (caps.machineId) {
        stdout(`Machine: ${caps.machineId}`);
      }
      const enabled = (record: Record<string, boolean | undefined>): string => {
        const keys = Object.entries(record)
          .filter(([, value]) => value)
          .map(([key]) => key);
        return keys.length > 0 ? keys.join(', ') : 'none';
      };
      const supports = caps.supports;
      stdout(`Apps: ${enabled(supports.apps)}`);
      stdout(`Windows: ${enabled(supports.windows)}`);
      stdout(`Observation: ${enabled(supports.observation)}`);
      stdout(`Actions: ${enabled(supports.actions)}`);
      stdout(`Surfaces: ${enabled(supports.surfaces)}`);
      if (supports.input) {
        stdout(`Input: ${enabled(supports.input)}`);
      }
      if (caps.directStream) {
        const { urls, version, webrtc } = caps.directStream;
        stdout(
          `Direct stream (version ${version}${webrtc ? ', webrtc' : ''}): ${urls.length > 0 ? urls.join(', ') : 'no URLs'}`,
        );
      }
      return;
    }

    case 'list-apps': {
      if (result.data.apps.length === 0) {
        stdout('No apps found.');
      } else {
        for (const app of result.data.apps) {
          stdout(formatAppLine(app));
        }
      }
      return;
    }

    case 'list-windows': {
      const { app, windows } = result.data;
      stdout(`Windows for ${app.name} (pid ${app.pid}):`);
      if (windows.length === 0) {
        stdout('No windows found.');
      } else {
        for (const window of windows) {
          stdout(`  ${formatWindowLine(window)}`);
        }
      }
      return;
    }

    case 'launch-app': {
      const { app, launched, delivery } = result.data;
      stdout(
        `${launched ? 'Launched' : 'Already running'} ${app.name} (pid ${app.pid}), delivery=${delivery}`,
      );
      return;
    }

    case 'get-app-state': {
      printSnapshot(result.data.snapshot, stdout);
      return;
    }

    case 'click':
    case 'perform-secondary-action':
    case 'set-value':
    case 'type-text':
    case 'press-key':
    case 'hotkey':
    case 'paste-text':
    case 'scroll':
    case 'drag': {
      const action = result.data.action;
      const details: string[] = [];
      const delivery = formatDelivery(action?.delivery);
      if (delivery) details.push(delivery);
      if (action?.path) details.push(`path=${action.path}`);
      if (action?.durationMs !== undefined) details.push(`${action.durationMs}ms`);
      if (action?.verification) {
        details.push(
          action.verification.state === 'verified'
            ? 'verified'
            : `unverified (${action.verification.reason})`,
        );
      }
      stdout(`OK: ${result.action}${details.length > 0 ? ` (${details.join(', ')})` : ''}`);
      printSnapshot(result.data.snapshot, stdout);
      if (
        action?.verification?.state === 'unverified' &&
        action.verification.reason === 'suspected_noop' &&
        !result.data.snapshot.screenshot
      ) {
        stdout('Hint: the UI did not appear to change; rerun state with --screenshot to check visually.');
      }
      return;
    }

    case 'wait': {
      const matched = result.data.matched;
      const parts: string[] = [];
      if (matched?.text) parts.push(`text="${matched.text}"`);
      if (matched?.enabled) parts.push(`enabled="${matched.enabled}"`);
      if (matched?.window) parts.push(`window="${matched.window.title}"`);
      stdout(`Matched ${parts.length > 0 ? parts.join(', ') : 'condition'} after ${result.data.waitedMs}ms`);
      if (result.data.snapshot) {
        printSnapshot(result.data.snapshot, stdout);
      } else if (result.data.windows && result.data.windows.length > 0) {
        for (const window of result.data.windows) {
          stdout(`  ${formatWindowLine(window)}`);
        }
      } else if (matched?.window) {
        stdout(`  ${formatWindowLine(matched.window)}`);
      }
      return;
    }

    case 'batch': {
      const batch = result.data;
      if (batch.ok) {
        stdout(`Batch: OK (${batch.completedSteps}/${batch.totalSteps} steps, ${batch.durationMs}ms)`);
      } else {
        const stopStep = batch.stoppedAt !== undefined ? batch.stoppedAt + 1 : batch.completedSteps;
        stdout(
          `Batch: stopped at step ${stopStep}/${batch.totalSteps} (${batch.stoppedReason ?? 'error'}, ${batch.durationMs}ms)`,
        );
      }
      for (const step of batch.steps) {
        const details: string[] = [];
        if (step.path) details.push(step.path);
        details.push(`${step.durationMs}ms`);
        if (step.verification) {
          details.push(
            step.verification.state === 'verified'
              ? 'verified'
              : `unverified (${step.verification.reason})`,
          );
        }
        if (step.errorCode) details.push(`error=${step.errorCode}`);
        stdout(`  ${step.index + 1}. ${step.ok ? 'OK' : 'STOP'} ${step.action} (${details.join(', ')})`);
        if (step.error) {
          stdout(`     ${step.error}`);
        }
      }
      if (batch.snapshot) {
        printSnapshot(batch.snapshot, stdout);
      }
      const stoppedStep =
        batch.stoppedAt !== undefined
          ? batch.steps.find((s) => s.index === batch.stoppedAt)
          : undefined;
      if (
        stoppedStep?.verification?.state === 'unverified' &&
        stoppedStep.verification.reason === 'suspected_noop' &&
        !batch.snapshot?.screenshot
      ) {
        stdout('Hint: the UI did not appear to change; rerun state with --screenshot to check visually.');
      }
      return;
    }

    case 'screenshot': {
      const { format, width, height, byteLength, path } = result.data;
      const size = byteLength !== undefined ? `, ${byteLength} bytes` : '';
      if (path) {
        stdout(
          `Saved ${format.toUpperCase()} screenshot (${width}x${height}${size}) to ${path}`,
        );
      } else {
        stdout(
          `Captured ${format.toUpperCase()} screenshot (${width}x${height}${size}); base64 data is only shown with --json.`,
        );
      }
      return;
    }
  }
}

async function writeScreenshotFile(localSavePath: string, dataBase64: string): Promise<Buffer> {
  const bytes = Buffer.from(dataBase64, 'base64');
  await mkdir(dirname(localSavePath), { recursive: true });
  await writeFile(localSavePath, bytes);
  return bytes;
}

async function saveRemoteScreenshotIfNeeded(
  response: ComputerControlResponse,
  localSavePath: string,
): Promise<ComputerControlResponse> {
  if (!response.ok) {
    return response;
  }
  const { result } = response;

  if (result.action === 'screenshot') {
    const dataBase64 = result.data.dataBase64;
    if (!dataBase64) {
      return {
        ok: false,
        code: 'screenshot_failed',
        error: 'Remote screenshot response did not include base64 image data to save locally.',
      };
    }
    try {
      const bytes = await writeScreenshotFile(localSavePath, dataBase64);
      const { dataBase64: _omitted, ...restData } = result.data;
      return {
        ok: true,
        result: {
          action: 'screenshot',
          data: {
            ...restData,
            path: localSavePath,
            byteLength: bytes.length,
            dataOmitted: true,
          },
        },
      };
    } catch (error) {
      return {
        ok: false,
        code: 'screenshot_failed',
        error: `Failed to save screenshot to "${localSavePath}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const data = result.data as { snapshot?: ComputerSnapshot };
  const screenshot = data.snapshot?.screenshot;
  if (!data.snapshot || !screenshot) {
    return response;
  }
  if (!screenshot.dataBase64) {
    return {
      ok: false,
      code: 'screenshot_failed',
      error: 'Remote screenshot response did not include base64 image data to save locally.',
    };
  }
  try {
    const bytes = await writeScreenshotFile(localSavePath, screenshot.dataBase64);
    const { dataBase64: _omitted, ...restShot } = screenshot;
    const updatedSnapshot: ComputerSnapshot = {
      ...data.snapshot,
      screenshot: {
        ...restShot,
        path: localSavePath,
        byteLength: bytes.length,
        dataOmitted: true,
      },
    };
    return {
      ok: true,
      result: {
        ...result,
        data: {
          ...(result.data as Record<string, unknown>),
          snapshot: updatedSnapshot,
        },
      },
    } as ComputerControlResponse;
  } catch (error) {
    return {
      ok: false,
      code: 'screenshot_failed',
      error: `Failed to save screenshot to "${localSavePath}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function reportUsageError(
  error: unknown,
  wantsJson: boolean,
  subcommand: string | undefined,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): number {
  const message = error instanceof Error ? error.message : String(error);
  if (wantsJson) {
    stdout(JSON.stringify({ ok: false, code: 'invalid_argument', error: message }, null, 2));
  } else {
    stderr(chalk.red(`Error: ${message}`));
    if (error instanceof ComputerCliUsageError) {
      stderr(
        `Run ${chalk.cyan(
          subcommand
            ? `happy computer ${subcommand} --help`
            : 'happy computer --help',
        )} for usage.`,
      );
    }
  }
  return 2;
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handleComputerCommand(
  args: readonly string[],
  deps: ComputerCommandDeps = {},
): Promise<number> {
  const callControl = deps.callControl ?? callDaemonComputerControl;
  const cwd = (deps.cwd ?? (() => process.cwd()))();
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const readStdin = deps.readStdin ?? readProcessStdin;

  if (args.length === 0) {
    stdout(formatComputerHelp());
    return 0;
  }

  const { subcommandToken, leadingFlags, restArgs } = extractSubcommandAndArgs(args);
  const subArgs = [...leadingFlags, ...restArgs];

  if (!subcommandToken) {
    if (leadingFlags.includes('-h') || leadingFlags.includes('--help')) {
      stdout(formatComputerHelp());
      return 0;
    }
    try {
      parseFlags(leadingFlags);
    } catch (error) {
      const wantsJson = args.includes('--json');
      const message = error instanceof Error ? error.message : String(error);
      if (wantsJson) {
        stdout(JSON.stringify({ ok: false, code: 'invalid_argument', error: message }, null, 2));
      } else {
        stderr(chalk.red(`Error: ${message}`));
      }
      return 2;
    }
    stdout(formatComputerHelp());
    return 0;
  }

  if (subcommandToken === 'help') {
    const helpTopic = SUBCOMMAND_ALIASES[restArgs[0] ?? ''];
    stdout(formatComputerHelp(helpTopic));
    return 0;
  }

  const normalizedSubcommand = SUBCOMMAND_ALIASES[subcommandToken];

  if (normalizedSubcommand && (subArgs.includes('-h') || subArgs.includes('--help'))) {
    stdout(formatComputerHelp(normalizedSubcommand));
    return 0;
  }

  if (!normalizedSubcommand) {
    const wantsJson = args.includes('--json');
    const message = `Unknown computer command "${subcommandToken}". Run "happy computer --help" to see available commands.`;
    if (wantsJson) {
      stdout(JSON.stringify({ ok: false, code: 'invalid_argument', error: message }, null, 2));
    } else {
      stderr(chalk.red(`Error: ${message}`));
    }
    return 2;
  }

  let parsed: ParsedFlags;
  try {
    parsed = parseFlags(subArgs);
  } catch (error) {
    return reportUsageError(
      error,
      subArgs.includes('--json'),
      normalizedSubcommand,
      stdout,
      stderr,
    );
  }

  const wantsJson = hasFlag(parsed, 'json');
  let stdinText: string | undefined;
  const inputFile = getLastValue(parsed, 'input-file');
  const inputFlag = getLastValue(parsed, 'input');
  if (inputFile !== undefined && normalizedSubcommand === 'batch') {
    try {
      stdinText = await readFile(resolvePath(cwd, inputFile), 'utf8');
    } catch (error) {
      const message = `Failed to read --input-file "${inputFile}": ${error instanceof Error ? error.message : String(error)}`;
      if (wantsJson) {
        stdout(JSON.stringify({ ok: false, code: 'invalid_argument', error: message }, null, 2));
      } else {
        stderr(chalk.red(`Error: ${message}`));
      }
      return 2;
    }
  } else if (hasFlag(parsed, 'text-stdin') || hasFlag(parsed, 'value-stdin') || (normalizedSubcommand === 'batch' && inputFlag === '-')) {
    try {
      stdinText = await readStdin();
    } catch (error) {
      const message = `Failed to read stdin: ${error instanceof Error ? error.message : String(error)}`;
      if (wantsJson) {
        stdout(JSON.stringify({ ok: false, code: 'internal_error', error: message }, null, 2));
      } else {
        stderr(chalk.red(`Error: ${message}`));
      }
      return 1;
    }
  }

  let built: BuiltComputerControlRequest;
  try {
    built = buildComputerControlRequestFromParsed(
      normalizedSubcommand,
      parsed,
      cwd,
      stdinText,
    );
  } catch (error) {
    return reportUsageError(error, wantsJson, normalizedSubcommand, stdout, stderr);
  }

  let response = built.machine
    ? await callControl(built.request, { machine: built.machine })
    : await callControl(built.request);

  if (built.localSavePath) {
    response = await saveRemoteScreenshotIfNeeded(response, built.localSavePath);
  }

  if (built.json) {
    stdout(JSON.stringify(response, null, 2));
    if (!response.ok) return 1;
    return response.result.action === 'batch' && !response.result.data.ok ? 1 : 0;
  }

  if (!response.ok) {
    stderr(chalk.red(`Error [${response.code}]: ${response.error}`));
    return 1;
  }

  printHumanResult(response, stdout);
  return response.result.action === 'batch' && !response.result.data.ok ? 1 : 0;
}
