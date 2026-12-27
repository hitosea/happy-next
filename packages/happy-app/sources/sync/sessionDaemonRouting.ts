import type { Machine, Session } from './storageTypes';
import { isAbsoluteFilePath } from '@/utils/sessionFileAccess';

const WINDOWS_DRIVE_PREFIX = /^([A-Za-z]:)[\\/]/;

function isRpcMethodNotAvailableError(message: string): boolean {
    return /RPC method not available/i.test(message);
}

/**
 * Resolve whether an owner session's lightweight filesystem/git RPC can be routed to its
 * machine daemon instead of the session's own CLI process (avoiding waking hibernated
 * sessions and supporting offline/archived sessions while the machine is online).
 *
 * Shared sessions always return null because non-owners do not have access to the host
 * machine's daemon key or machine-scoped RPCs.
 */
export function canUseSessionDaemon(args: {
    session: Pick<Session, 'accessLevel' | 'metadata'> | null | undefined;
    machine: Pick<Machine, 'active'> | null | undefined;
    hasMachineEncryption: boolean;
}): string | null {
    const { session, machine, hasMachineEncryption } = args;
    if (!session || session.accessLevel) {
        return null;
    }
    const machineId = session.metadata?.machineId;
    if (!machineId || !machine?.active || !hasMachineEncryption) {
        return null;
    }
    return machineId;
}

/**
 * Resolve a session-relative or absolute path into an absolute host path suitable for
 * the machine daemon's root-scoped RPC handlers (whose working directory is `/`, not the
 * session's working directory).
 *
 * Returns null if the target path is relative and cannot be resolved against a valid
 * absolute session path.
 */
export function resolveSessionPathForDaemon(
    targetPath: string | null | undefined,
    sessionPath: string | null | undefined,
): string | null {
    if (targetPath && isAbsoluteFilePath(targetPath)) {
        return targetPath;
    }

    if (!sessionPath || !isAbsoluteFilePath(sessionPath)) {
        return null;
    }

    if (!targetPath || targetPath === '.') {
        return sessionPath;
    }

    const winMatch = WINDOWS_DRIVE_PREFIX.exec(sessionPath);
    if (winMatch) {
        const drive = winMatch[1];
        const useBackslash = sessionPath.includes('\\') && !sessionPath.includes('/');
        const sep = useBackslash ? '\\' : '/';
        const baseRest = sessionPath.slice(drive.length);
        const parts = [...baseRest.split(/[\\/]+/), ...targetPath.split(/[\\/]+/)];
        const stack: string[] = [];
        for (const part of parts) {
            if (!part || part === '.') continue;
            if (part === '..') {
                if (stack.length > 0) stack.pop();
                continue;
            }
            stack.push(part);
        }
        return `${drive}${sep}${stack.join(sep)}`;
    }

    const parts = [...sessionPath.split('/'), ...targetPath.split('/')];
    const stack: string[] = [];
    for (const part of parts) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (stack.length > 0) stack.pop();
            continue;
        }
        stack.push(part);
    }
    return `/${stack.join('/')}`;
}

/**
 * Decide whether a failed daemon RPC call should fall back to `sessionRPC`.
 *
 * Only falls back when a live, non-hibernated session CLI exists and the daemon itself
 * could not handle the method (e.g., daemon disconnected/restarting or predates the RPC).
 * Timeouts and errors on hibernated/offline sessions do NOT fall back, preventing
 * accidental session wakes or duplicate slow executions.
 */
export function shouldFallbackFromDaemonRpc(
    error: unknown,
    session: Pick<Session, 'active' | 'hibernated'> | null | undefined,
): boolean {
    if (!session?.active || session.hibernated) {
        return false;
    }
    const message = error instanceof Error ? error.message : String(error ?? '');
    return isRpcMethodNotAvailableError(message) || /Machine encryption not found/i.test(message);
}
