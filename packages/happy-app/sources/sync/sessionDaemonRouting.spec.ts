import { describe, expect, it } from 'vitest';
import {
    canUseSessionDaemon,
    resolveSessionPathForDaemon,
    shouldFallbackFromDaemonRpc,
} from './sessionDaemonRouting';

describe('sessionDaemonRouting', () => {
    describe('canUseSessionDaemon', () => {
        it('returns machineId for own sessions when machine is online and encryption is ready', () => {
            expect(canUseSessionDaemon({
                session: { metadata: { machineId: 'm-1', path: '/repo', host: 'h' } },
                machine: { active: true },
                hasMachineEncryption: true,
            })).toBe('m-1');
        });

        it('returns null for shared sessions even when machine is online', () => {
            expect(canUseSessionDaemon({
                session: { accessLevel: 'admin', metadata: { machineId: 'm-1', path: '/repo', host: 'h' } },
                machine: { active: true },
                hasMachineEncryption: true,
            })).toBeNull();
        });

        it('returns null when machine is offline or missing encryption', () => {
            expect(canUseSessionDaemon({
                session: { metadata: { machineId: 'm-1', path: '/repo', host: 'h' } },
                machine: { active: false },
                hasMachineEncryption: true,
            })).toBeNull();

            expect(canUseSessionDaemon({
                session: { metadata: { machineId: 'm-1', path: '/repo', host: 'h' } },
                machine: { active: true },
                hasMachineEncryption: false,
            })).toBeNull();
        });
    });

    describe('resolveSessionPathForDaemon', () => {
        it('returns absolute paths unchanged', () => {
            expect(resolveSessionPathForDaemon('/etc/hosts', '/repo')).toBe('/etc/hosts');
            expect(resolveSessionPathForDaemon('C:\\work\\file.ts', '/repo')).toBe('C:\\work\\file.ts');
        });

        it('resolves omitted or relative POSIX paths against sessionPath', () => {
            expect(resolveSessionPathForDaemon(undefined, '/Users/dev/repo')).toBe('/Users/dev/repo');
            expect(resolveSessionPathForDaemon('.', '/Users/dev/repo')).toBe('/Users/dev/repo');
            expect(resolveSessionPathForDaemon('src/app.ts', '/Users/dev/repo')).toBe('/Users/dev/repo/src/app.ts');
            expect(resolveSessionPathForDaemon('./src/../lib/util.ts', '/Users/dev/repo/')).toBe('/Users/dev/repo/lib/util.ts');
        });

        it('resolves relative Windows paths preserving separator style', () => {
            expect(resolveSessionPathForDaemon('src/app.ts', 'C:\\Users\\dev\\repo')).toBe('C:\\Users\\dev\\repo\\src\\app.ts');
            expect(resolveSessionPathForDaemon('../other/file.ts', 'D:/work/repo')).toBe('D:/work/other/file.ts');
        });

        it('returns null for relative paths when sessionPath is unavailable or non-absolute', () => {
            expect(resolveSessionPathForDaemon('src/app.ts', null)).toBeNull();
            expect(resolveSessionPathForDaemon(undefined, null)).toBeNull();
            expect(resolveSessionPathForDaemon('src/app.ts', 'relative/dir')).toBeNull();
        });
    });

    describe('shouldFallbackFromDaemonRpc', () => {
        it('falls back only for live non-hibernated sessions on unavailable RPC or missing machine encryption', () => {
            expect(shouldFallbackFromDaemonRpc(
                new Error('RPC method not available'),
                { active: true, hibernated: false },
            )).toBe(true);

            expect(shouldFallbackFromDaemonRpc(
                new Error('Machine encryption not found for m-1'),
                { active: true, hibernated: false },
            )).toBe(true);
        });

        it('does not fall back on timeouts or for hibernated/offline sessions', () => {
            expect(shouldFallbackFromDaemonRpc(
                new Error('operation has timed out'),
                { active: true, hibernated: false },
            )).toBe(false);

            expect(shouldFallbackFromDaemonRpc(
                new Error('RPC method not available'),
                { active: true, hibernated: true },
            )).toBe(false);

            expect(shouldFallbackFromDaemonRpc(
                new Error('RPC method not available'),
                { active: false, hibernated: false },
            )).toBe(false);
        });
    });
});
