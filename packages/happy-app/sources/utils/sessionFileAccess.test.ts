import { describe, expect, it } from 'vitest';
import {
    formatDisplayFilePath,
    getMachineRootForPath,
    isAbsoluteFilePath,
    isFileOutsideSessionWorkspace,
    resolveFileReadTarget,
} from './sessionFileAccess';

describe('sessionFileAccess', () => {
    it('formats external display paths relative to home without stripping leading slash elsewhere', () => {
        expect(formatDisplayFilePath('/home/coder/.gemini/skills.md', '/home/coder')).toBe('~/.gemini/skills.md');
        expect(formatDisplayFilePath('/home/coder2/skills.md', '/home/coder')).toBe('/home/coder2/skills.md');
        expect(formatDisplayFilePath('/etc/hosts', '/home/coder')).toBe('/etc/hosts');
        expect(formatDisplayFilePath('/etc/hosts', null)).toBe('/etc/hosts');
    });
    it('detects POSIX and Windows absolute file paths', () => {
        expect(isAbsoluteFilePath('/etc/hosts')).toBe(true);
        expect(isAbsoluteFilePath('C:\\Users\\coder\\a.ts')).toBe(true);
        expect(isAbsoluteFilePath('d:/docs/plan.md')).toBe(true);
        expect(isAbsoluteFilePath('src/index.ts')).toBe(false);
        expect(isAbsoluteFilePath('//server/share/file.ts')).toBe(false);
    });

    it('computes machine root path for POSIX and Windows paths', () => {
        expect(getMachineRootForPath('/etc/hosts')).toBe('/');
        expect(getMachineRootForPath('/tmp/report.md')).toBe('/');
        expect(getMachineRootForPath('d:\\docs\\report.md')).toBe('D:/');
        expect(getMachineRootForPath('C:/Users/coder/a.ts')).toBe('C:/');
    });

    it('distinguishes files inside and outside the session workspace', () => {
        expect(isFileOutsideSessionWorkspace('/repo/src/index.ts', '/repo')).toBe(false);
        expect(isFileOutsideSessionWorkspace('src/index.ts', '/repo')).toBe(false);
        expect(isFileOutsideSessionWorkspace('/repo-other/index.ts', '/repo')).toBe(true);
        expect(isFileOutsideSessionWorkspace('/etc/hosts', '/repo')).toBe(true);
        expect(isFileOutsideSessionWorkspace('/tmp/plan.md', null)).toBe(false);
        expect(
            isFileOutsideSessionWorkspace('/repos/b/file.ts', '/repos/a', [{ path: '/repos/b' }])
        ).toBe(false);
        expect(
            isFileOutsideSessionWorkspace('/repos/c/file.ts', '/repos/a', [{ path: '/repos/b' }])
        ).toBe(true);
    });

    it('routes external files to machineRPC only for the session owner', () => {
        const ownerSession = {
            metadata: { path: '/home/coder/project', host: 'dev', machineId: 'machine-1' },
        };

        expect(
            resolveFileReadTarget({ filePath: '/etc/hosts', session: ownerSession })
        ).toEqual({
            isExternal: true,
            machineId: 'machine-1',
            machineRootPath: '/',
        });

        expect(
            resolveFileReadTarget({ filePath: '/home/coder/project/src/a.ts', session: ownerSession })
        ).toEqual({
            isExternal: false,
            machineId: null,
            machineRootPath: '/',
        });

        for (const accessLevel of ['view', 'edit', 'admin'] as const) {
            expect(
                resolveFileReadTarget({
                    filePath: '/etc/hosts',
                    session: { ...ownerSession, accessLevel },
                })
            ).toEqual({
                isExternal: true,
                machineId: null,
                machineRootPath: '/',
            });
        }
    });

    it('returns null machineId when session metadata has no machineId', () => {
        expect(
            resolveFileReadTarget({
                filePath: '/tmp/plan.md',
                session: { metadata: { path: '/home/coder/project', host: 'dev' } },
            })
        ).toEqual({
            isExternal: true,
            machineId: null,
            machineRootPath: '/',
        });
    });
});
