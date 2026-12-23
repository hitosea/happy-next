import {
    isPathInsideDirectory,
    normalizeDirectoryPath,
    normalizeLocalTargetPath,
} from '@/components/markdown/markdownLinkUtils';
import {
    machineListDirectory,
    sessionListDirectory,
    type DirectoryEntry,
} from '@/sync/ops';
import { localPathKindCacheStorage } from '@/sync/persistence';
import { getSession } from '@/sync/storage';
import { createPersistedLruCache } from '@/utils/persistedLruCache';
import { resolveFileReadTarget } from '@/utils/sessionFileAccess';
import { getWorkspaceRepos } from '@/utils/workspaceRepos';

export type { DirectoryEntry };
export type CachedLocalPathKind = 'file' | 'directory';

export interface DirectoryBreadcrumb {
    label: string;
    path: string;
}

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:\/?$/;
const PREFETCH_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 3_000;
const PATH_KIND_CACHE_MAX_ENTRIES = 200;
const PATH_KIND_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const prefetchedDirectories = createPersistedLruCache<DirectoryEntry[]>({
    maxSize: 16,
    maxAgeMs: PREFETCH_TTL_MS,
    now: () => Date.now(),
});

const persistedPathKindCache = createPersistedLruCache<CachedLocalPathKind>({
    maxSize: PATH_KIND_CACHE_MAX_ENTRIES,
    maxAgeMs: PATH_KIND_CACHE_TTL_MS,
    maxSerializedChars: 32 * 1024,
    storage: localPathKindCacheStorage(),
    now: () => Date.now(),
});

function prefetchKey(sessionId: string, path: string): string {
    return `${sessionId}::${normalizeLocalTargetPath(path)}`;
}

function pathKindCacheKey(sessionId: string, path: string): string {
    return `${getLocalPathCacheScope(sessionId)}::${normalizeLocalTargetPath(path)}`;
}

export function stashPrefetchedDirectory(
    sessionId: string,
    path: string,
    entries: DirectoryEntry[],
): void {
    prefetchedDirectories.set(prefetchKey(sessionId, path), entries);
}

export function consumePrefetchedDirectory(
    sessionId: string,
    path: string,
): DirectoryEntry[] | null {
    const key = prefetchKey(sessionId, path);
    const cached = prefetchedDirectories.get(key);
    prefetchedDirectories.delete(key);
    return cached ?? null;
}

export function decodeRoutePathParam(encodedPath?: string | string[]): string {
    const value = Array.isArray(encodedPath) ? encodedPath[0] : encodedPath;
    if (!value) return '';
    try {
        const binaryString = atob(value);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) {
            bytes[i] = binaryString.charCodeAt(i);
        }
        return new TextDecoder('utf-8').decode(bytes);
    } catch {
        return value;
    }
}

export function isDirectoryReadError(error?: string | null): boolean {
    if (!error) return false;
    return /\bEISDIR\b|illegal operation on a directory|is a directory/i.test(error);
}

export function isNotDirectoryError(error?: string | null): boolean {
    if (!error) return false;
    return /\bENOTDIR\b|not a directory/i.test(error);
}

export function getLocalPathCacheScope(sessionId: string): string {
    const machineId = getSession(sessionId)?.metadata?.machineId;
    return machineId ? `machine:${machineId}` : `session:${sessionId}`;
}

export function getCachedLocalPathKind(
    sessionId: string,
    path: string,
): CachedLocalPathKind | null {
    if (!sessionId || !path) return null;
    const kind = persistedPathKindCache.get(pathKindCacheKey(sessionId, path));
    return kind === 'file' || kind === 'directory' ? kind : null;
}

export function rememberLocalPathKind(
    sessionId: string,
    path: string,
    kind: CachedLocalPathKind,
): void {
    if (!sessionId || !path) return;
    persistedPathKindCache.set(pathKindCacheKey(sessionId, path), kind);
}

export function clearLocalPathKindCache(): void {
    persistedPathKindCache.clear();
    prefetchedDirectories.clear();
}

export function isFilesystemRoot(path: string): boolean {
    const normalized = normalizeLocalTargetPath(path);
    return normalized === '/' || WINDOWS_DRIVE_ROOT.test(normalized);
}

export function getParentDirectoryPath(path: string): string | null {
    const normalized = normalizeLocalTargetPath(path);
    if (isFilesystemRoot(normalized)) {
        return null;
    }
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash < 0) {
        return null;
    }
    if (lastSlash === 0) {
        return '/';
    }
    // Windows drive root: `C:/Users` -> `C:/`
    if (/^[A-Za-z]:$/.test(normalized.slice(0, lastSlash))) {
        return `${normalized.slice(0, lastSlash)}/`;
    }
    return normalized.slice(0, lastSlash);
}

export function joinDirectoryEntryPath(dirPath: string, entryName: string): string {
    const normalized = normalizeLocalTargetPath(dirPath);
    if (normalized === '/' || normalized.endsWith('/')) {
        return `${normalized}${entryName}`;
    }
    return `${normalized}/${entryName}`;
}

export function buildDirectoryBreadcrumbs(args: {
    currentPath: string;
    rootPath?: string | null;
    homeDir?: string | null;
    preferWorkspaceRoot: boolean;
}): DirectoryBreadcrumb[] {
    const current = normalizeLocalTargetPath(args.currentPath);
    if (!current) return [];

    const normalizedRoot = normalizeDirectoryPath(args.rootPath);
    if (args.preferWorkspaceRoot && normalizedRoot && isPathInsideDirectory(current, normalizedRoot)) {
        const relativePath = current.slice(normalizedRoot.length);
        const projectName = normalizedRoot === '/'
            ? '/'
            : normalizedRoot.split('/').pop() || normalizedRoot;
        const segments: DirectoryBreadcrumb[] = [{ label: projectName, path: normalizedRoot }];
        if (relativePath) {
            const parts = relativePath.split('/').filter(Boolean);
            let accumulated = normalizedRoot;
            for (const part of parts) {
                accumulated = joinDirectoryEntryPath(accumulated, part);
                segments.push({ label: part, path: accumulated });
            }
        }
        return segments;
    }

    const normalizedHome = normalizeDirectoryPath(args.homeDir);
    if (normalizedHome && normalizedHome !== '/' && isPathInsideDirectory(current, normalizedHome)) {
        const relativePath = current.slice(normalizedHome.length);
        const segments: DirectoryBreadcrumb[] = [{ label: '~', path: normalizedHome }];
        if (relativePath) {
            const parts = relativePath.split('/').filter(Boolean);
            let accumulated = normalizedHome;
            for (const part of parts) {
                accumulated = joinDirectoryEntryPath(accumulated, part);
                segments.push({ label: part, path: accumulated });
            }
        }
        return segments;
    }

    // Windows drive root
    if (/^[A-Za-z]:\//.test(current)) {
        const drive = current.slice(0, 2);
        const driveRoot = `${drive}/`;
        const segments: DirectoryBreadcrumb[] = [{ label: drive, path: driveRoot }];
        const parts = current.slice(3).split('/').filter(Boolean);
        let accumulated = driveRoot;
        for (const part of parts) {
            accumulated = joinDirectoryEntryPath(accumulated, part);
            segments.push({ label: part, path: accumulated });
        }
        return segments;
    }

    // POSIX root
    const segments: DirectoryBreadcrumb[] = [{ label: '/', path: '/' }];
    const parts = current.split('/').filter(Boolean);
    let accumulated = '/';
    for (const part of parts) {
        accumulated = joinDirectoryEntryPath(accumulated, part);
        segments.push({ label: part, path: accumulated });
    }
    return segments;
}

export async function listSessionOrExternalDirectory(
    sessionId: string,
    targetPath: string,
): Promise<{
    success: boolean;
    entries?: DirectoryEntry[];
    error?: string;
    isExternal: boolean;
    machineId: string | null;
}> {
    const normalized = normalizeLocalTargetPath(targetPath);
    const session = getSession(sessionId);
    const workspaceRepos = getWorkspaceRepos(session?.metadata);
    const readTarget = resolveFileReadTarget({
        filePath: normalized,
        session,
        workspaceRepos,
    });

    if (readTarget.isExternal) {
        if (!readTarget.machineId) {
            return {
                success: false,
                error: 'Access denied',
                isExternal: true,
                machineId: null,
            };
        }
        const response = await machineListDirectory(readTarget.machineId, normalized);
        return {
            ...response,
            isExternal: true,
            machineId: readTarget.machineId,
        };
    }

    const response = await sessionListDirectory(sessionId, normalized);
    return {
        ...response,
        isExternal: false,
        machineId: null,
    };
}

export async function resolveAmbiguousLocalLinkRoute(args: {
    sessionId: string;
    path: string;
    browserHref: string;
    fileHref: string;
    listDirectory?: typeof listSessionOrExternalDirectory;
    timeoutMs?: number;
    skipCache?: boolean;
}): Promise<string> {
    if (!args.skipCache) {
        const cachedKind = getCachedLocalPathKind(args.sessionId, args.path);
        if (cachedKind === 'directory') {
            return args.browserHref;
        }
        if (cachedKind === 'file') {
            return args.fileHref;
        }
    }

    const listDirectory = args.listDirectory ?? listSessionOrExternalDirectory;
    const timeoutMs = args.timeoutMs ?? PROBE_TIMEOUT_MS;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const result = await Promise.race([
            listDirectory(args.sessionId, args.path),
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), timeoutMs);
            }),
        ]);
        if (result && result.success && Array.isArray(result.entries)) {
            rememberLocalPathKind(args.sessionId, args.path, 'directory');
            stashPrefetchedDirectory(args.sessionId, args.path, result.entries);
            return args.browserHref;
        }
        if (result && isNotDirectoryError(result.error)) {
            rememberLocalPathKind(args.sessionId, args.path, 'file');
        }
        return args.fileHref;
    } catch {
        return args.fileHref;
    } finally {
        if (timer) clearTimeout(timer);
    }
}
