import type { Session } from '@/sync/storageTypes';
import type { DecryptedScheduledTask, DecryptedScheduledTaskRun } from '@/sync/apiScheduledTasks';
import { isSessionArchived, isSessionDisconnected } from '@/utils/sessionLifecycle';

/** An own, non-archived session that is still running or sits in the disconnected list. */
function isArchivableSession(session: Session | undefined, now: number): session is Session {
    if (!session || session.accessLevel) return false;
    if (isSessionArchived(session)) return false;
    return session.active || isSessionDisconnected(session, now);
}

/**
 * Returns the reuse-mode task's bound session when unbinding it would leave it behind
 * (still running or disconnected), so the caller can offer to archive it; otherwise null.
 */
export function getArchivableReuseSession(
    task: Pick<DecryptedScheduledTask, 'reuseSessionId'>,
    sessions: Record<string, Session>,
    now: number = Date.now(),
): Session | null {
    const session = task.reuseSessionId ? sessions[task.reuseSessionId] : undefined;
    return isArchivableSession(session, now) ? session : null;
}

/**
 * Returns non-archived sessions associated with a scheduled task that are either
 * currently active or sitting in the disconnected list, deduplicated by session ID.
 */
export function getArchivableScheduledTaskSessions(
    task: Pick<DecryptedScheduledTask, 'id' | 'reuseSessionId'>,
    sessions: Record<string, Session>,
    runs: readonly Pick<DecryptedScheduledTaskRun, 'sessionId'>[] = [],
    now: number = Date.now(),
): Session[] {
    const matched = new Map<string, Session>();

    const consider = (session: Session | undefined) => {
        if (isArchivableSession(session, now) && !matched.has(session.id)) {
            matched.set(session.id, session);
        }
    };

    for (const session of Object.values(sessions)) {
        if (session.metadata?.scheduledTask?.taskId === task.id) {
            consider(session);
        }
    }

    if (task.reuseSessionId) {
        consider(sessions[task.reuseSessionId]);
    }

    for (const run of runs) {
        if (run.sessionId) {
            consider(sessions[run.sessionId]);
        }
    }

    return Array.from(matched.values());
}

/**
 * Returns all scheduled tasks associated with a session, deduplicated by task ID:
 * tasks bound to reuse this session (ordered enabled-first, then newest updatedAt),
 * followed by the originating task in `session.metadata.scheduledTask` if not already included.
 */
export function getSessionLinkedScheduledTasks(
    session: Pick<Session, 'id' | 'metadata'>,
    tasks: readonly DecryptedScheduledTask[],
): DecryptedScheduledTask[] {
    const bound = tasks
        .filter((task) => task.reuseSessionId === session.id)
        .sort((a, b) => {
            if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
            return b.updatedAt.localeCompare(a.updatedAt);
        });

    const result: DecryptedScheduledTask[] = [...bound];
    const seen = new Set(result.map((task) => task.id));

    const metaTaskId = session.metadata?.scheduledTask?.taskId;
    if (metaTaskId && !seen.has(metaTaskId)) {
        const metaTask = tasks.find((task) => task.id === metaTaskId);
        if (metaTask) {
            result.push(metaTask);
        }
    }

    return result;
}

/**
 * Returns enabled reuse-mode scheduled tasks bound directly to this session.
 * Archiving the session without pausing these tasks will cause the daemon to revive
 * the session in place when their next schedule slot fires.
 */
export function getEnabledReuseScheduledTasksForSession(
    sessionId: string,
    tasks: readonly DecryptedScheduledTask[],
): DecryptedScheduledTask[] {
    return tasks.filter(
        (task) => task.sessionMode === 'reuse' && task.reuseSessionId === sessionId && task.enabled,
    );
}

/**
 * Whether a session has at least one bound scheduled task that is currently enabled
 * and waiting for an upcoming scheduled run (excludes paused, completed, or unbound tasks).
 */
export function hasPendingScheduledTaskForSession(
    sessionId: string,
    tasks: readonly Pick<DecryptedScheduledTask, 'reuseSessionId' | 'enabled' | 'nextRunAt'>[],
): boolean {
    return tasks.some((t) => t.reuseSessionId === sessionId && t.enabled && t.nextRunAt !== null);
}
