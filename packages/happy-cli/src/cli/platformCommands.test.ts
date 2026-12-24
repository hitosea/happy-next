import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleEmulatorCommand } from '@/commands/emulator';
import { handlePlatformCommand } from './platformCommands';

async function capturePlatformHelp(
    command: 'context' | 'exec' | 'transfer' | 'session' | 'subsession' | 'schedule',
    argv: string[],
): Promise<string> {
    let output = '';
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
    }) as typeof process.stdout.write);
    try {
        const exitCode = await handlePlatformCommand(command, argv);
        expect(exitCode).toBe(0);
        return output;
    } finally {
        writeSpy.mockRestore();
    }
}

describe('remote machine CLI --help consistency', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('documents all remote-capable commands and readiness fields in `happy context --help`', async () => {
        const help = await capturePlatformHelp('context', ['--help']);
        for (const cmd of ['happy subsession', 'happy session', 'happy schedule', 'happy exec', 'happy transfer', 'happy emulator', 'happy computer']) {
            expect(help).toContain(cmd);
        }
        expect(help).toContain('`shellReady`');
        expect(help).toContain('`dispatchReady`');
        expect(help).toContain('`online` (for `happy emulator` / `happy computer`)');
        expect(help).toContain('`happy schedule create` also works for offline machines');
        expect(help).toContain('Filter by machine ID from `happy context`');
    });

    it('uses uniform `happy context` wording for default-current machine commands', async () => {
        const expected = 'Target machine ID from `happy context` (default: current machine)';

        const sessionCreateHelp = await capturePlatformHelp('session', ['create', '--help']);
        expect(sessionCreateHelp).toContain(expected);

        const subsessionCreateHelp = await capturePlatformHelp('subsession', ['create', '--help']);
        expect(subsessionCreateHelp).toContain(expected);
        expect(subsessionCreateHelp).toContain('Run `happy context` first');

        const scheduleCreateHelp = await capturePlatformHelp('schedule', ['create', '--help']);
        expect(scheduleCreateHelp).toContain(expected);
        expect(scheduleCreateHelp).toContain('required on another machine');
        expect(scheduleCreateHelp).toContain('(current machine only)');

        const emulatorOut: string[] = [];
        const emulatorExit = await handleEmulatorCommand(['--help'], { stdout: (line) => emulatorOut.push(line) });
        expect(emulatorExit).toBe(0);
        const emulatorHelp = emulatorOut.join('\n');
        expect(emulatorHelp).toContain('--machine <id>');
        expect(emulatorHelp).not.toContain('-m, --machine');
        expect(emulatorHelp).toContain(expected);
        expect(emulatorHelp).toContain('happy emulator --machine <machineId> devices');
        expect(emulatorHelp).not.toContain('"Mac mini"');

        const emulatorSubOut: string[] = [];
        expect(await handleEmulatorCommand(['devices', '--help'], { stdout: (line) => emulatorSubOut.push(line) })).toBe(0);
        expect(emulatorSubOut.join('\n')).toContain('[--machine <id>]');
    });

    it('uses uniform `happy context` and `shell-ready` wording for required-target commands', async () => {
        const execHelp = await capturePlatformHelp('exec', ['--help']);
        expect(execHelp).toContain('Target machine ID from `happy context`');
        expect(execHelp).toContain('online shell-ready machine');

        const transferHelp = await capturePlatformHelp('transfer', ['--help']);
        expect(transferHelp).toContain('--from-machine <id|current>');
        expect(transferHelp).toContain('Source machine ID from `happy context`, or "current"');
        expect(transferHelp).toContain('--to-machine <id|current>');
        expect(transferHelp).toContain('Target machine ID from `happy context`, or "current"');
        expect(transferHelp).toContain('online shell-ready machine except source');
    });

    it('uses uniform filter wording for machine-filter list commands', async () => {
        const expected = 'Pass `--machine <id>` (from `happy context`) to filter by machine.';

        const sessionListHelp = await capturePlatformHelp('session', ['list', '--help']);
        expect(sessionListHelp).toContain(expected);
        expect(sessionListHelp).not.toContain('\nOptions:\n');

        const scheduleListHelp = await capturePlatformHelp('schedule', ['list', '--help']);
        expect(scheduleListHelp).toContain(expected);
        expect(scheduleListHelp).not.toContain('\nOptions:\n');
    });

    it('exposes help text for mark-read, session stop/archive, and schedule ops subcommands', async () => {
        const sessionHelp = await capturePlatformHelp('session', ['--help']);
        expect(sessionHelp).toContain('mark-read');
        expect(sessionHelp).toContain('stop');
        expect(sessionHelp).toContain('archive');

        expect(await capturePlatformHelp('session', ['mark-read', '--help'])).toContain('--all');
        expect(await capturePlatformHelp('session', ['stop', '--help'])).toContain('Abort the currently running turn');
        expect(await capturePlatformHelp('session', ['archive', '--help'])).toContain('--self');

        const subsessionHelp = await capturePlatformHelp('subsession', ['--help']);
        expect(subsessionHelp).toContain('mark-read');
        expect(await capturePlatformHelp('subsession', ['mark-read', '--help'])).toContain('--batch');
        expect(await capturePlatformHelp('subsession', ['list', '--help'])).toContain('--unread-only');

        const scheduleHelp = await capturePlatformHelp('schedule', ['--help']);
        for (const sub of ['summary', 'mark-read', 'runs', 'trigger', 'cancel']) {
            expect(scheduleHelp).toContain(sub);
        }
        expect(await capturePlatformHelp('schedule', ['mark-read', '--help'])).toContain('--all');
        expect(await capturePlatformHelp('schedule', ['viewed', '--help'])).toContain('Alias for `happy schedule mark-read`');
        expect(await capturePlatformHelp('schedule', ['summary', '--help'])).toContain('unreadCount');
        expect(await capturePlatformHelp('schedule', ['runs', '--help'])).toContain('--before-id');
        expect(await capturePlatformHelp('schedule', ['trigger', '--help'])).toContain('Run now');
        expect(await capturePlatformHelp('schedule', ['run', '--help'])).toContain('Alias for `happy schedule trigger`');
        expect(await capturePlatformHelp('schedule', ['cancel', '--help'])).toContain('--run-id');
    });
});
