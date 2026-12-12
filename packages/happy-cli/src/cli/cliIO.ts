/**
 * Shared I/O and flag-parsing utilities for Happy platform CLI commands
 * (`happy status`, `happy session`, `happy orch`, `happy schedule`).
 */

import { readFileSync } from 'node:fs';
import { HappyCliError } from './bridgeClient';

export interface ParsedPlatformArgs {
    positionals: string[];
    flags: Record<string, string | boolean | string[]>;
}

function parseBooleanValue(raw: string): boolean | null {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
        return true;
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no') {
        return false;
    }
    return null;
}

export function parsePlatformArgs(
    argv: readonly string[],
    opts?: {
        booleanFlags?: ReadonlySet<string>;
        repeatableFlags?: ReadonlySet<string>;
    },
): ParsedPlatformArgs {
    const booleanFlags = new Set([
        'help',
        'h',
        'json',
        'human',
        'pretty',
        ...(opts?.booleanFlags ?? []),
    ]);
    const repeatableFlags = opts?.repeatableFlags ?? new Set<string>();
    const positionals: string[] = [];
    const flags: Record<string, string | boolean | string[]> = {};

    const setFlag = (name: string, value: string | boolean) => {
        if (repeatableFlags.has(name)) {
            const existing = flags[name];
            const list = Array.isArray(existing) ? existing : [];
            list.push(String(value));
            flags[name] = list;
        } else {
            flags[name] = value;
        }
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--') {
            positionals.push(...argv.slice(i + 1));
            break;
        }
        if (arg.startsWith('--')) {
            const body = arg.slice(2);
            const eq = body.indexOf('=');
            if (eq !== -1) {
                const name = body.slice(0, eq);
                const val = body.slice(eq + 1);
                if (booleanFlags.has(name)) {
                    const boolVal = parseBooleanValue(val);
                    if (boolVal === null) {
                        throw new HappyCliError(
                            'invalid_arguments',
                            `Boolean flag "--${name}" expects "true" or "false", got "${val}".`,
                            { exitCode: 2 },
                        );
                    }
                    setFlag(name, boolVal);
                } else {
                    setFlag(name, val);
                }
                continue;
            }
            if (booleanFlags.has(body)) {
                const next = argv[i + 1];
                if (next !== undefined) {
                    const lower = next.trim().toLowerCase();
                    if (lower === 'true' || lower === 'false') {
                        setFlag(body, lower === 'true');
                        i++;
                        continue;
                    }
                }
                setFlag(body, true);
                continue;
            }
            const next = argv[i + 1];
            if (next === undefined || (next.startsWith('-') && next !== '-')) {
                throw new HappyCliError('invalid_arguments', `Flag "--${body}" requires a value.`, { exitCode: 2 });
            }
            setFlag(body, next);
            i++;
            continue;
        }
        if (arg === '-h') {
            setFlag('h', true);
            continue;
        }
        if (arg.startsWith('-') && arg.length > 1) {
            const name = arg.slice(1);
            if (booleanFlags.has(name)) {
                setFlag(name, true);
                continue;
            }
            const next = argv[i + 1];
            if (next === undefined || (next.startsWith('-') && next !== '-')) {
                throw new HappyCliError('invalid_arguments', `Flag "-${name}" requires a value.`, { exitCode: 2 });
            }
            setFlag(name, next);
            i++;
            continue;
        }
        positionals.push(arg);
    }

    return { positionals, flags };
}

export function wantsHelp(parsed: ParsedPlatformArgs): boolean {
    return parsed.flags.help === true || parsed.flags.h === true;
}

export function readStdinText(): Promise<string> {
    return new Promise((resolve, reject) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => {
            data += chunk;
        });
        process.stdin.on('end', () => resolve(data));
        process.stdin.on('error', reject);
    });
}

/**
 * Reads a structured JSON object payload from:
 * - `--input '<json>'`
 * - `--input -` (stdin)
 * - `--input-file <path>`
 */
export async function readStructuredJsonInput(
    flags: ParsedPlatformArgs['flags'],
    opts?: { readStdin?: () => Promise<string> },
): Promise<Record<string, unknown> | null> {
    const value = await readStructuredJsonValue(flags, opts);
    if (value === null) return null;
    if (Array.isArray(value)) {
        throw new HappyCliError('invalid_json_input', 'JSON input must be an object.', { exitCode: 2 });
    }
    return value;
}

export async function readStructuredJsonValue(
    flags: ParsedPlatformArgs['flags'],
    opts?: { readStdin?: () => Promise<string> },
): Promise<Record<string, unknown> | unknown[] | null> {
    const inline = typeof flags.input === 'string' ? flags.input : undefined;
    const inputFile = typeof flags['input-file'] === 'string' ? flags['input-file'] : undefined;

    if (inline !== undefined && inputFile !== undefined) {
        throw new HappyCliError('invalid_arguments', 'Pass either --input or --input-file, not both.', { exitCode: 2 });
    }
    if (inline === undefined && inputFile === undefined) {
        return null;
    }

    let raw: string;
    if (inputFile !== undefined) {
        try {
            raw = readFileSync(inputFile, 'utf8');
        } catch (error) {
            throw new HappyCliError(
                'input_file_unreadable',
                `Could not read input file "${inputFile}": ${error instanceof Error ? error.message : String(error)}`,
                { exitCode: 2 },
            );
        }
    } else if (inline === '-') {
        raw = await (opts?.readStdin ?? readStdinText)();
    } else {
        raw = inline ?? '';
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new HappyCliError(
            'invalid_json_input',
            `Invalid JSON input: ${error instanceof Error ? error.message : String(error)}`,
            { exitCode: 2 },
        );
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new HappyCliError('invalid_json_input', 'JSON input must be an object or array.', { exitCode: 2 });
    }
    return parsed as Record<string, unknown> | unknown[];
}

export function writeCliJsonSuccess(data: unknown, opts?: { pretty?: boolean }): void {
    const payload = { ok: true, data };
    process.stdout.write(`${JSON.stringify(payload, null, opts?.pretty ? 2 : undefined)}\n`);
}

export function writeCliError(error: unknown, opts?: { json?: boolean }): number {
    const cliError = error instanceof HappyCliError
        ? error
        : new HappyCliError('internal_error', error instanceof Error ? error.message : String(error));
    if (opts?.json !== false) {
        process.stdout.write(`${JSON.stringify(cliError.toJson(), null, 2)}\n`);
    } else {
        process.stderr.write(`Error [${cliError.code}]: ${cliError.message}\n`);
        if (cliError.nextSteps?.length) {
            for (const step of cliError.nextSteps) {
                process.stderr.write(`  - ${step}\n`);
            }
        }
    }
    return cliError.exitCode;
}
