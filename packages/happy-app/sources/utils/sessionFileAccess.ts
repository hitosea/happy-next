import { isPathInsideDirectory, normalizeDirectoryPath } from '@/components/markdown/markdownLinkUtils';
import type { Session } from '@/sync/storageTypes';

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

export function formatDisplayFilePath(filePath: string, homeDir?: string | null): string {
    const normalizedHome = normalizeDirectoryPath(homeDir);
    if (!normalizedHome || normalizedHome === '/') return filePath;
    if (!isPathInsideDirectory(filePath, normalizedHome)) return filePath;
    const normalizedFile = filePath.replace(/\\/g, '/');
    const rest = normalizedFile.slice(normalizedHome.length).replace(/^\/+/, '');
    return rest ? `~/${rest}` : '~';
}

export function isAbsoluteFilePath(filePath: string): boolean {
    return (filePath.startsWith('/') && !filePath.startsWith('//')) || WINDOWS_DRIVE_PATH.test(filePath);
}

export function getMachineRootForPath(filePath: string): string {
    if (WINDOWS_DRIVE_PATH.test(filePath)) {
        return `${filePath.slice(0, 2).toUpperCase()}/`;
    }
    return '/';
}

/**
 * Returns true when `filePath` is an absolute path outside the session's working directory
 * and outside all of its multi-repo workspace roots. Relative paths and unresolved sessions
 * (no known workspace root yet) return false.
 */
export function isFileOutsideSessionWorkspace(
    filePath: string,
    sessionPath?: string | null,
    workspaceRepos?: ReadonlyArray<{ path: string }>
): boolean {
    if (!isAbsoluteFilePath(filePath)) return false;
    const roots: string[] = [];
    if (sessionPath) roots.push(sessionPath);
    if (workspaceRepos) {
        for (const repo of workspaceRepos) {
            if (repo.path) roots.push(repo.path);
        }
    }
    if (roots.length === 0) return false;
    return !roots.some((root) => isPathInsideDirectory(filePath, root));
}

export interface FileReadTarget {
    isExternal: boolean;
    /** Non-null only for an external file owned by the current user (never for shared sessions). */
    machineId: string | null;
    machineRootPath: string;
}

/**
 * Decide whether a file opened from a session should be read via the session RPC or,
 * for read-only viewing of files outside the session workspace by the session owner,
 * via the machine daemon's root-scoped RPC.
 */
export function resolveFileReadTarget(args: {
    filePath: string;
    session: Pick<Session, 'accessLevel' | 'metadata'> | null | undefined;
    workspaceRepos?: ReadonlyArray<{ path: string }>;
}): FileReadTarget {
    const isExternal = isFileOutsideSessionWorkspace(
        args.filePath,
        args.session?.metadata?.path,
        args.workspaceRepos
    );
    const machineRootPath = getMachineRootForPath(args.filePath);
    const isOwner = !!args.session && !args.session.accessLevel;
    const machineId = isExternal && isOwner ? (args.session?.metadata?.machineId ?? null) : null;
    return {
        isExternal,
        machineId,
        machineRootPath,
    };
}
