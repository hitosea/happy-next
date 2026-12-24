/**
 * Strict, fail-closed allowlist for auto-approved Happy platform CLI commands
 * (read-only queries and safe `happy notify` alerts without file reads).
 *
 * Used by all 6 agent permission handlers (Claude, Codex, Gemini, Antigravity,
 * DeepSeek, Qoder) so safe `happy` commands — including when Codex or DeepSeek
 * requests sandbox escalation to reach the local session bridge — are auto-approved
 * without interrupting the user, while mutating commands and any shell chaining,
 * redirection, substitution, or env override always ask.
 */

import { basename } from 'node:path';
import { shellCommandOf } from 'happy-wire';
import { HAPPY_CLI_COMMAND_ENV } from './sessionBridge';

export const HAPPY_CLI_SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
    'Bash',
    'execute',
    'CodexBash',
    'shell',
    'run_shell_command',
]);

export type HappyCliCommandKind = 'not-happy' | 'read-only' | 'notify' | 'mark-read' | 'write' | 'unsafe';

export interface HappyCliCommandClassification {
    kind: HappyCliCommandKind;
    subcommand?: string[];
    reason?: string;
}

const KNOWN_PLATFORM_GROUPS = new Set(['status', 'context', 'exec', 'transfer', 'run', 'session', 'subsession', 'schedule', 'emulator', 'computer', 'notify']);

const COMPUTER_LEADING_VALUE_FLAGS = new Set(['-m', '--machine', '--machine-id']);
const COMPUTER_READ_ONLY_SUBCOMMANDS = new Set([
    'doctor',
    'capabilities',
    'list-apps',
    'listApps',
    'list-windows',
    'listWindows',
    'state',
    'get-app-state',
    'getAppState',
]);
const COMPUTER_WRITE_SUBCOMMANDS = new Set([
    'launch',
    'launch-app',
    'launchApp',
    'click',
    'secondary-action',
    'perform-secondary-action',
    'performSecondaryAction',
    'secondaryAction',
    'set-value',
    'setValue',
    'type',
    'type-text',
    'typeText',
    'key',
    'press-key',
    'pressKey',
    'hotkey',
    'paste',
    'paste-text',
    'pasteText',
    'scroll',
    'drag',
    'wait',
    'permissions',
    'setup-permissions',
]);
const COMPUTER_OUTPUT_FLAG_RE = /^(--output|--save-path)(=|$)|^-o$/;
const COMPUTER_DANGEROUS_FLAG_RE = /^--(out|write|exec|eval)(=|$)/;

const EMULATOR_LEADING_VALUE_FLAGS = new Set(['-m', '--machine', '--machine-id', '-d', '--device', '--emulator', '-p', '--platform']);
const EMULATOR_READ_ONLY_SUBCOMMANDS = new Set(['status', 'devices', 'ax']);
const EMULATOR_WRITE_SUBCOMMANDS = new Set([
    'start',
    'attach',
    'stop',
    'detach',
    'shutdown',
    'quality',
    'screenshot',
    'tap',
    'double-tap',
    'doubleTap',
    'long-press',
    'longPress',
    'swipe',
    'gesture',
    'type',
    'button',
    'rotate',
    'app',
    'permissions',
    'open-url',
    'openUrl',
    'clipboard',
    'exec',
]);

const READ_ONLY_SUBCOMMANDS: readonly (readonly string[])[] = [
    ['status'],
    ['context'],
    ['run', 'read'],
    ['run', 'show'],
    ['run', 'status'],
    ['run', 'list'],
    ['session', 'list'],
    ['session', 'read'],
    ['session', 'show'],
    ['subsession', 'list'],
    ['subsession', 'read'],
    ['subsession', 'show'],
    ['schedule', 'list'],
    ['schedule', 'runs'],
    ['schedule', 'summary'],
];

const WRITE_SUBCOMMANDS: readonly (readonly string[])[] = [
    ['exec'],
    ['transfer'],
    ['run', 'cancel'],
    ['run', 'stop'],
    ['session', 'create'],
    ['session', 'send'],
    ['session', 'privacy'],
    ['session', 'rename'],
    ['session', 'mute'],
    ['session', 'unmute'],
    ['session', 'stop'],
    ['session', 'cancel'],
    ['session', 'archive'],
    ['subsession', 'create'],
    ['subsession', 'spawn'],
    ['subsession', 'send'],
    ['subsession', 'mute'],
    ['subsession', 'unmute'],
    ['subsession', 'stop'],
    ['subsession', 'cancel'],
    ['subsession', 'archive'],
    ['schedule', 'create'],
    ['schedule', 'update'],
    ['schedule', 'delete'],
    ['schedule', 'trigger'],
    ['schedule', 'run'],
    ['schedule', 'cancel'],
];

const FORBIDDEN_FLAGS_RE = /^--(out|output|write|exec|eval)(=|$)/;
const SHELL_WRAPPER_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const SHELL_WRAPPER_FLAGS = new Set(['-c', '-lc', '-cl']);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Tokenizes a single POSIX-like shell command string while rejecting any shell
 * metacharacters (`&&`, `||`, `;`, `|`, `&`, `>`, `<`, `(`, `)`, `` ` ``, `$(`, newlines).
 * Returns `null` if the string contains unsafe syntax or unterminated quotes.
 */
function tokenizeSafeSingleCommand(raw: string): string[] | null {
    const line = raw.trim();
    if (!line) return null;
    if (/[\r\n]/.test(line)) return null;
    // Reject command substitution everywhere (even inside double quotes).
    if (line.includes('`') || line.includes('$(')) return null;

    const tokens: string[] = [];
    let current = '';
    let hasToken = false;
    let quote: "'" | '"' | null = null;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];

        if (quote === "'") {
            if (ch === "'") {
                quote = null;
            } else {
                current += ch;
            }
            continue;
        }

        if (quote === '"') {
            if (ch === '"') {
                quote = null;
            } else if (ch === '\\' && i + 1 < line.length) {
                const next = line[i + 1];
                if (next === '"' || next === '\\' || next === '$') {
                    current += next;
                    i++;
                } else {
                    current += ch;
                }
            } else {
                current += ch;
            }
            continue;
        }

        // Unquoted context: reject any shell operator, redirection, subshell, or backslash newline.
        if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '(' || ch === ')') {
            return null;
        }

        if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
            continue;
        }

        if (ch === '\\') {
            if (i + 1 >= line.length) return null;
            current += line[i + 1];
            hasToken = true;
            i++;
            continue;
        }

        if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = '';
                hasToken = false;
            }
            continue;
        }

        current += ch;
        hasToken = true;
    }

    if (quote !== null) {
        return null;
    }
    if (hasToken) {
        tokens.push(current);
    }
    return tokens.length > 0 ? tokens : null;
}

function isShellWrapperBinary(token: string): boolean {
    const base = basename(token).toLowerCase();
    return SHELL_WRAPPER_BINARIES.has(base);
}

/**
 * Unwraps a single level of POSIX shell wrapper (`bash -lc "<cmd>"` or `["/bin/bash", "-lc", "<cmd>"]`)
 * commonly emitted by Codex and ACP executors.
 */
function extractCommandTokens(raw: string | readonly string[]): string[] | null {
    if (Array.isArray(raw)) {
        const parts = raw.filter((p): p is string => typeof p === 'string');
        if (parts.length === 0) return null;
        if (parts.length === 1) {
            return extractCommandTokens(parts[0]);
        }
        if (parts.length === 3 && isShellWrapperBinary(parts[0]) && SHELL_WRAPPER_FLAGS.has(parts[1])) {
            return tokenizeSafeSingleCommand(parts[2]);
        }
        // Reject shell wrappers with unexpected extra args.
        if (isShellWrapperBinary(parts[0])) {
            return null;
        }
        // Direct argv: reject newlines or command substitution in any element.
        if (parts.some((p) => /[\r\n]/.test(p))) {
            return null;
        }
        return parts;
    }

    const str = typeof raw === 'string' ? raw : '';
    const tokens = tokenizeSafeSingleCommand(str);
    if (!tokens) return null;
    if (tokens.length === 3 && isShellWrapperBinary(tokens[0]) && SHELL_WRAPPER_FLAGS.has(tokens[1])) {
        return tokenizeSafeSingleCommand(tokens[2]);
    }
    if (isShellWrapperBinary(tokens[0])) {
        return null;
    }
    return tokens;
}

function isHappyExecutableToken(token: string, env: NodeJS.ProcessEnv = process.env): boolean {
    if (!token) return false;
    const configured = env[HAPPY_CLI_COMMAND_ENV]?.trim();
    if (configured && token === configured) {
        return true;
    }
    const base = basename(token).toLowerCase();
    return base === 'happy' || base === 'happy-next' || base === 'happy.cmd' || base === 'happy.exe';
}

function matchesSubcommandPrefix(args: readonly string[], pattern: readonly string[]): boolean {
    if (args.length < pattern.length) return false;
    for (let i = 0; i < pattern.length; i++) {
        if (args[i] !== pattern[i]) return false;
    }
    return true;
}

export function classifyHappyCliCommand(
    rawCommand: string | readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): HappyCliCommandClassification {
    const tokens = extractCommandTokens(rawCommand);
    if (!tokens || tokens.length === 0) {
        // Check if it looks like a happy command with unsafe shell operators so callers get a clear reason.
        const rawText = typeof rawCommand === 'string' ? rawCommand : rawCommand.join(' ');
        if (/\bhappy(?:-next)?\b/.test(rawText)) {
            return { kind: 'unsafe', reason: 'Command contains shell operators, redirections, substitution, or unsupported wrapper syntax' };
        }
        return { kind: 'not-happy' };
    }

    // Never allow leading VAR=value env overrides (e.g., redirecting HAPPY_SESSION_BRIDGE_URL).
    if (ENV_ASSIGNMENT_RE.test(tokens[0])) {
        const hasHappyLater = tokens.some((t) => isHappyExecutableToken(t, env));
        return hasHappyLater
            ? { kind: 'unsafe', reason: 'Leading environment variable overrides are not auto-approved for Happy CLI commands' }
            : { kind: 'not-happy' };
    }

    if (!isHappyExecutableToken(tokens[0], env)) {
        return { kind: 'not-happy' };
    }

    const args = tokens.slice(1);
    if (args.length === 0) {
        return { kind: 'write', reason: 'Bare happy command starts an interactive session' };
    }

    // Help flag on any known platform namespace (`happy session --help`, `happy orch submit --help`, etc.).
    if (KNOWN_PLATFORM_GROUPS.has(args[0]) && (args.includes('--help') || args.includes('-h'))) {
        if (args.some((arg) => FORBIDDEN_FLAGS_RE.test(arg))) {
            return { kind: 'unsafe', reason: 'Flag writes output or executes arbitrary commands' };
        }
        return { kind: 'read-only', subcommand: [args[0], '--help'] };
    }

    // `happy computer` supports leading `-m/--machine/--machine-id/--json` before the subcommand.
    // Handled before the global FORBIDDEN_FLAGS_RE check so `--output` on `screenshot` classifies as `write` (not `unsafe`).
    if (args[0] === 'computer') {
        if (args.some((arg) => COMPUTER_DANGEROUS_FLAG_RE.test(arg))) {
            return { kind: 'unsafe', reason: 'Flag writes output or executes arbitrary commands' };
        }
        let idx = 1;
        while (idx < args.length) {
            const token = args[idx];
            if (COMPUTER_LEADING_VALUE_FLAGS.has(token)) {
                if (idx + 1 >= args.length) {
                    return { kind: 'unsafe', reason: `Option "${token}" requires a value` };
                }
                idx += 2;
                continue;
            }
            if (/^--(machine|machine-id)=/.test(token) || token === '--json') {
                idx += 1;
                continue;
            }
            break;
        }
        const compRest = args.slice(idx);
        if (compRest.length === 0 || compRest[0] === 'help') {
            return { kind: 'read-only', subcommand: ['computer', '--help'] };
        }
        const sub = compRest[0];
        const writesFile = compRest.slice(1).some((arg) => COMPUTER_OUTPUT_FLAG_RE.test(arg));
        if (sub === 'screenshot') {
            return { kind: writesFile ? 'write' : 'read-only', subcommand: ['computer', 'screenshot'] };
        }
        if (COMPUTER_READ_ONLY_SUBCOMMANDS.has(sub)) {
            if (writesFile) {
                return { kind: 'write', subcommand: ['computer', sub] };
            }
            return { kind: 'read-only', subcommand: ['computer', sub] };
        }
        if (COMPUTER_WRITE_SUBCOMMANDS.has(sub)) {
            return { kind: 'write', subcommand: ['computer', sub] };
        }
        return { kind: 'unsafe', reason: `Unrecognized computer subcommand: ${sub}` };
    }

    // Refuse dangerous/writing flags anywhere in args.
    if (args.some((arg) => FORBIDDEN_FLAGS_RE.test(arg))) {
        return { kind: 'unsafe', reason: 'Flag writes output or executes arbitrary commands' };
    }

    // Top-level version/help flags.
    if (args.length === 1 && (args[0] === '--version' || args[0] === '-v' || args[0] === '--help' || args[0] === '-h')) {
        return { kind: 'read-only', subcommand: [args[0]] };
    }

    // `happy emulator` supports leading `-m/--machine` options before the subcommand.
    if (args[0] === 'emulator') {
        let idx = 1;
        while (idx < args.length) {
            const token = args[idx];
            if (EMULATOR_LEADING_VALUE_FLAGS.has(token)) {
                if (idx + 1 >= args.length) {
                    return { kind: 'unsafe', reason: `Option "${token}" requires a value` };
                }
                idx += 2;
                continue;
            }
            if (/^--(machine|machine-id|device|emulator|platform)=/.test(token) || token === '--json') {
                idx += 1;
                continue;
            }
            break;
        }
        const emuRest = args.slice(idx);
        if (emuRest.length === 0 || emuRest[0] === 'help') {
            return { kind: 'read-only', subcommand: ['emulator', '--help'] };
        }
        const sub = emuRest[0];
        if (EMULATOR_READ_ONLY_SUBCOMMANDS.has(sub)) {
            return { kind: 'read-only', subcommand: ['emulator', sub] };
        }
        if (sub === 'logs' || sub === 'logcat') {
            const clears = emuRest.includes('--clear');
            return { kind: clears ? 'write' : 'read-only', subcommand: ['emulator', 'logs'] };
        }
        if (sub === 'app' && emuRest[1] === 'list') {
            return { kind: 'read-only', subcommand: ['emulator', 'app', 'list'] };
        }
        if (sub === 'clipboard' && emuRest[1] === 'get') {
            return { kind: 'read-only', subcommand: ['emulator', 'clipboard', 'get'] };
        }
        if (EMULATOR_WRITE_SUBCOMMANDS.has(sub)) {
            return { kind: 'write', subcommand: ['emulator', sub] };
        }
        return { kind: 'unsafe', reason: `Unrecognized emulator subcommand: ${sub}` };
    }

    // `happy notify` sends an explicit inbox notice + penetrating push/desktop alert.
    // Auto-approved so muted sessions can escalate urgent issues without deadlocking on approval,
    // except when `--input-file` is used (which reads arbitrary files from disk).
    if (args[0] === 'notify') {
        const readsFile = args.slice(1).some((arg) =>
            arg === '--input-file' || arg.startsWith('--input-file='),
        );
        return { kind: readsFile ? 'write' : 'notify', subcommand: ['notify'] };
    }

    // `happy session mark-read`, `happy subsession mark-read`, and `happy schedule mark-read` (alias: `viewed`)
    // dismiss unread indicators during automated ops workflows. Auto-approved unless `--input-file` is passed
    // (which reads arbitrary files from disk).
    if (
        matchesSubcommandPrefix(args, ['session', 'mark-read'])
        || matchesSubcommandPrefix(args, ['subsession', 'mark-read'])
        || matchesSubcommandPrefix(args, ['schedule', 'mark-read'])
        || matchesSubcommandPrefix(args, ['schedule', 'viewed'])
    ) {
        const readsFile = args.slice(2).some((arg) =>
            arg === '--input-file' || arg.startsWith('--input-file='),
        );
        return { kind: readsFile ? 'write' : 'mark-read', subcommand: [args[0], args[1]] };
    }

    // `happy session privacy` without mutating flags (--private / --public / --input*) is a pure read-only query.
    if (matchesSubcommandPrefix(args, ['session', 'privacy'])) {
        const rest = args.slice(2);
        const mutates = rest.some((arg) =>
            arg === '--private'
            || arg.startsWith('--private=')
            || arg === '--public'
            || arg.startsWith('--public=')
            || arg === '--input'
            || arg.startsWith('--input=')
            || arg === '--input-file'
            || arg.startsWith('--input-file='),
        );
        return { kind: mutates ? 'write' : 'read-only', subcommand: ['session', 'privacy'] };
    }

    for (const pattern of READ_ONLY_SUBCOMMANDS) {
        if (matchesSubcommandPrefix(args, pattern)) {
            return { kind: 'read-only', subcommand: [...pattern] };
        }
    }

    for (const pattern of WRITE_SUBCOMMANDS) {
        if (matchesSubcommandPrefix(args, pattern)) {
            return { kind: 'write', subcommand: [...pattern] };
        }
    }

    return { kind: 'unsafe', reason: `Unrecognized or non-read-only Happy CLI subcommand: ${args[0]}` };
}

export function isAutoApprovedHappyCliCommand(
    rawCommand: string | readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    const kind = classifyHappyCliCommand(rawCommand, env).kind;
    return kind === 'read-only' || kind === 'notify' || kind === 'mark-read';
}

function extractRawCommandFromToolInput(input: unknown): string | readonly string[] | null {
    if (!input || typeof input !== 'object') {
        return null;
    }
    const obj = input as { command?: unknown };
    if (Array.isArray(obj.command)) {
        const parts = obj.command.filter((p): p is string => typeof p === 'string');
        if (parts.length > 0) return parts;
    }
    if (typeof obj.command === 'string' && obj.command.trim()) {
        return obj.command;
    }
    return shellCommandOf(input);
}

/**
 * Returns true if a tool call is a shell invocation running an auto-approved
 * Happy platform CLI command (read-only queries or safe `happy notify` alerts).
 */
export function isAutoApprovedHappyCliToolCall(
    toolName: string,
    input: unknown,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    if (!HAPPY_CLI_SHELL_TOOL_NAMES.has(toolName)) {
        return false;
    }
    const rawCommand = extractRawCommandFromToolInput(input);
    if (!rawCommand) {
        return false;
    }
    return isAutoApprovedHappyCliCommand(rawCommand, env);
}
