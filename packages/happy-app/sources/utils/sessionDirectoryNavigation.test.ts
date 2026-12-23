import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistedCacheStorage } from '@/utils/persistedLruCache';

const mocks = vi.hoisted(() => {
    let raw: string | undefined;
    const storage: PersistedCacheStorage = {
        load: () => raw,
        save: (value: string) => {
            raw = value;
        },
        remove: () => {
            raw = undefined;
        },
    };
    return {
        storage,
        resetStorage: () => {
            raw = undefined;
        },
        sessionListDirectory: vi.fn(),
        machineListDirectory: vi.fn(),
        getSession: vi.fn(),
    };
});

vi.mock('@/sync/ops', () => ({
    sessionListDirectory: mocks.sessionListDirectory,
    machineListDirectory: mocks.machineListDirectory,
}));

vi.mock('@/sync/storage', () => ({
    getSession: mocks.getSession,
}));

vi.mock('@/sync/persistence', () => ({
    localPathKindCacheStorage: () => mocks.storage,
}));

import {
    buildDirectoryBreadcrumbs,
    clearLocalPathKindCache,
    consumePrefetchedDirectory,
    decodeRoutePathParam,
    getCachedLocalPathKind,
    getLocalPathCacheScope,
    getParentDirectoryPath,
    isDirectoryReadError,
    isFilesystemRoot,
    isNotDirectoryError,
    joinDirectoryEntryPath,
    listSessionOrExternalDirectory,
    rememberLocalPathKind,
    resolveAmbiguousLocalLinkRoute,
    stashPrefetchedDirectory,
    type DirectoryEntry,
} from './sessionDirectoryNavigation';
import { encodeFilePathForRoute } from '@/components/markdown/markdownLinkUtils';

describe('sessionDirectoryNavigation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearLocalPathKindCache();
        mocks.resetStorage();
    });

    it('stashes and consumes prefetched directory once within TTL', () => {
        const entries: DirectoryEntry[] = [{ name: 'index.ts', type: 'file', size: 42 }];
        stashPrefetchedDirectory('s1', '/work/dir/', entries);

        expect(consumePrefetchedDirectory('s1', '/work/dir')).toEqual(entries);
        // Consumed once
        expect(consumePrefetchedDirectory('s1', '/work/dir')).toBeNull();
    });

    it('drops expired prefetched directory entries', () => {
        vi.useFakeTimers();
        try {
            const entries: DirectoryEntry[] = [{ name: 'a.png', type: 'file' }];
            stashPrefetchedDirectory('s1', '/work/dir', entries);
            vi.advanceTimersByTime(16_000);
            expect(consumePrefetchedDirectory('s1', '/work/dir')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('decodes UTF-8 base64 route paths', () => {
        const path = '/home/coder/测试目录/timesheet-v020';
        const encoded = encodeFilePathForRoute(path);
        expect(decodeRoutePathParam(encoded)).toBe(path);
        expect(decodeRoutePathParam([encoded])).toBe(path);
        expect(decodeRoutePathParam(undefined)).toBe('');
    });

    it('detects EISDIR and ENOTDIR error messages', () => {
        expect(isDirectoryReadError('EISDIR: illegal operation on a directory, read')).toBe(true);
        expect(isDirectoryReadError('read /tmp: is a directory')).toBe(true);
        expect(isDirectoryReadError('ENOENT: no such file or directory')).toBe(false);
        expect(isDirectoryReadError(undefined)).toBe(false);

        expect(isNotDirectoryError('ENOTDIR: not a directory, scandir')).toBe(true);
        expect(isNotDirectoryError('Failed: not a directory')).toBe(true);
        expect(isNotDirectoryError('ENOENT: no such file or directory')).toBe(false);
        expect(isNotDirectoryError(undefined)).toBe(false);
    });

    it('scopes persistent path kind cache by machineId when available, falling back to sessionId', () => {
        mocks.getSession.mockReturnValue({ metadata: { machineId: 'm1' } });
        expect(getLocalPathCacheScope('s1')).toBe('machine:m1');
        rememberLocalPathKind('s1', '/home/coder/workspaces/in.dootask.com/', 'directory');
        expect(getCachedLocalPathKind('s1', '/home/coder/workspaces/in.dootask.com')).toBe('directory');

        mocks.getSession.mockReturnValue(undefined);
        expect(getLocalPathCacheScope('s2')).toBe('session:s2');
    });

    it('computes parent paths across POSIX and Windows roots', () => {
        expect(isFilesystemRoot('/')).toBe(true);
        expect(isFilesystemRoot('C:/')).toBe(true);
        expect(isFilesystemRoot('/home')).toBe(false);

        expect(getParentDirectoryPath('/home/coder/dootask')).toBe('/home/coder');
        expect(getParentDirectoryPath('/home')).toBe('/');
        expect(getParentDirectoryPath('/')).toBeNull();

        expect(getParentDirectoryPath('C:/Users/coder')).toBe('C:/Users');
        expect(getParentDirectoryPath('C:/Users')).toBe('C:/');
        expect(getParentDirectoryPath('C:/')).toBeNull();
    });

    it('joins directory entries cleanly including filesystem roots', () => {
        expect(joinDirectoryEntryPath('/', 'etc')).toBe('/etc');
        expect(joinDirectoryEntryPath('/home/coder/', 'dootask')).toBe('/home/coder/dootask');
        expect(joinDirectoryEntryPath('C:/', 'Users')).toBe('C:/Users');
    });

    it('builds workspace breadcrumbs when preferWorkspaceRoot is true', () => {
        expect(buildDirectoryBreadcrumbs({
            currentPath: '/home/coder/workspaces/happy-next/packages/happy-app',
            rootPath: '/home/coder/workspaces/happy-next',
            homeDir: '/home/coder',
            preferWorkspaceRoot: true,
        })).toEqual([
            { label: 'happy-next', path: '/home/coder/workspaces/happy-next' },
            { label: 'packages', path: '/home/coder/workspaces/happy-next/packages' },
            { label: 'happy-app', path: '/home/coder/workspaces/happy-next/packages/happy-app' },
        ]);
    });

    it('builds home-relative and root-relative breadcrumbs for external directories', () => {
        expect(buildDirectoryBreadcrumbs({
            currentPath: '/home/coder/workspaces/dootask/tests/playwright-results/timesheet-v020',
            rootPath: '/home/coder/workspaces/happy-next',
            homeDir: '/home/coder',
            preferWorkspaceRoot: false,
        })).toEqual([
            { label: '~', path: '/home/coder' },
            { label: 'workspaces', path: '/home/coder/workspaces' },
            { label: 'dootask', path: '/home/coder/workspaces/dootask' },
            { label: 'tests', path: '/home/coder/workspaces/dootask/tests' },
            { label: 'playwright-results', path: '/home/coder/workspaces/dootask/tests/playwright-results' },
            { label: 'timesheet-v020', path: '/home/coder/workspaces/dootask/tests/playwright-results/timesheet-v020' },
        ]);

        expect(buildDirectoryBreadcrumbs({
            currentPath: '/etc/nginx',
            rootPath: '/home/coder/workspaces/happy-next',
            homeDir: '/home/coder',
            preferWorkspaceRoot: false,
        })).toEqual([
            { label: '/', path: '/' },
            { label: 'etc', path: '/etc' },
            { label: 'nginx', path: '/etc/nginx' },
        ]);

        expect(buildDirectoryBreadcrumbs({
            currentPath: 'D:/work/results',
            rootPath: 'C:/Users/coder/project',
            homeDir: 'C:/Users/coder',
            preferWorkspaceRoot: false,
        })).toEqual([
            { label: 'D:', path: 'D:/' },
            { label: 'work', path: 'D:/work' },
            { label: 'results', path: 'D:/work/results' },
        ]);
    });

    it('uses sessionListDirectory inside workspace, machineListDirectory outside for owner, and denies external for shared sessions', async () => {
        mocks.getSession.mockReturnValue({
            metadata: { path: '/home/coder/workspaces/happy-next', machineId: 'm1' },
        });
        mocks.sessionListDirectory.mockResolvedValue({ success: true, entries: [] });
        mocks.machineListDirectory.mockResolvedValue({ success: true, entries: [{ name: 'a.png', type: 'file' }] });

        const inside = await listSessionOrExternalDirectory('s1', '/home/coder/workspaces/happy-next/packages');
        expect(inside.isExternal).toBe(false);
        expect(mocks.sessionListDirectory).toHaveBeenCalledWith('s1', '/home/coder/workspaces/happy-next/packages');
        expect(mocks.machineListDirectory).not.toHaveBeenCalled();

        const outside = await listSessionOrExternalDirectory('s1', '/home/coder/workspaces/dootask/tests/playwright-results/timesheet-v020');
        expect(outside.isExternal).toBe(true);
        expect(outside.success).toBe(true);
        expect(mocks.machineListDirectory).toHaveBeenCalledWith('m1', '/home/coder/workspaces/dootask/tests/playwright-results/timesheet-v020');

        mocks.getSession.mockReturnValue({
            accessLevel: 'admin',
            metadata: { path: '/home/coder/workspaces/happy-next', machineId: 'm1' },
        });
        const sharedOutside = await listSessionOrExternalDirectory('s1', '/home/coder/workspaces/dootask');
        expect(sharedOutside.success).toBe(false);
        expect(sharedOutside.isExternal).toBe(true);
    });

    it('routes ambiguous local path to browserHref, caches kind and entries, and skips RPC on repeat click', async () => {
        mocks.getSession.mockReturnValue({ metadata: { machineId: 'm1' } });
        const entries: DirectoryEntry[] = [{ name: 'trace.zip', type: 'file' }];
        const listDirectory = vi.fn().mockResolvedValue({
            success: true,
            entries,
            isExternal: true,
            machineId: 'm1',
        });

        const path = '/home/coder/workspaces/dootask/tests/playwright-results/timesheet-v020';
        const firstHref = await resolveAmbiguousLocalLinkRoute({
            sessionId: 's1',
            path,
            browserHref: '/session/s1/browser?path=abc',
            fileHref: '/session/s1/file?path=abc&view=file',
            listDirectory,
        });

        expect(firstHref).toBe('/session/s1/browser?path=abc');
        expect(consumePrefetchedDirectory('s1', path)).toEqual(entries);
        expect(getCachedLocalPathKind('s1', path)).toBe('directory');

        // Second click hits cache directly without another RPC
        const secondHref = await resolveAmbiguousLocalLinkRoute({
            sessionId: 's1',
            path,
            browserHref: '/session/s1/browser?path=abc',
            fileHref: '/session/s1/file?path=abc&view=file',
            listDirectory,
        });
        expect(secondHref).toBe('/session/s1/browser?path=abc');
        expect(listDirectory).toHaveBeenCalledTimes(1);
    });

    it('caches file kind on ENOTDIR but does not cache transient timeouts', async () => {
        mocks.getSession.mockReturnValue({ metadata: { machineId: 'm1' } });
        const failing = vi.fn().mockResolvedValue({
            success: false,
            error: 'ENOTDIR: not a directory',
            isExternal: false,
            machineId: null,
        });
        expect(await resolveAmbiguousLocalLinkRoute({
            sessionId: 's1',
            path: '/home/coder/project/Makefile',
            browserHref: '/session/s1/browser?path=mk',
            fileHref: '/session/s1/file?path=mk&view=file',
            listDirectory: failing,
        })).toBe('/session/s1/file?path=mk&view=file');
        expect(getCachedLocalPathKind('s1', '/home/coder/project/Makefile')).toBe('file');

        const hanging = vi.fn(() => new Promise<any>(() => {}));
        expect(await resolveAmbiguousLocalLinkRoute({
            sessionId: 's1',
            path: '/home/coder/project/slow',
            browserHref: '/session/s1/browser?path=slow',
            fileHref: '/session/s1/file?path=slow&view=file',
            listDirectory: hanging,
            timeoutMs: 20,
        })).toBe('/session/s1/file?path=slow&view=file');
        expect(getCachedLocalPathKind('s1', '/home/coder/project/slow')).toBeNull();
    });
});
