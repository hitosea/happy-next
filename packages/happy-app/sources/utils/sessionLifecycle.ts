import type { Session } from '@/sync/storageTypes';

/**
 * Whether the session can be forked (or resumed) on its machine: it needs the agent's own session ID,
 * and a shared session points at the owner's machine, which the viewer cannot fork on. Archiving does
 * not matter — Claude, Gemini, Antigravity, DeepSeek and Qoder history stays in place, and the CLI unarchives native Codex
 * history only for the fork (`borrowArchived`) and archives it again.
 */
export function canForkSession(session: Session | undefined): boolean {
    const metadata = session?.metadata;
    return !!session && !session.accessLevel && !!metadata?.machineId && !!metadata.path && !!(
        metadata.claudeSessionId || metadata.flavor === 'gemini' || metadata.codexSessionId || metadata.qoderSessionId || metadata.antigravitySessionId || metadata.deepseekSessionId
    );
}

/**
 * True when the session has been explicitly archived — either via encrypted metadata
 * (`lifecycleState === 'archived'`) or via the server-readable `subsessionStatus === 'archived'`
 * (used when a parent CLI archives an offline subsession under a `dataKey` account).
 */
export function isSessionArchived(session: Pick<Session, 'metadata' | 'subsessionStatus'> | null | undefined): boolean {
    if (!session) return false;
    return session.metadata?.lifecycleState === 'archived' || session.subsessionStatus === 'archived';
}

export function canEditSession(session: Session): boolean {
    // Heartbeat expiry also clears active; only an explicit archive is read-only.
    return session.accessLevel !== 'view' && !isSessionArchived(session);
}

export function canArchiveSession(session: Session, isConnected: boolean): boolean {
    if (session.accessLevel) return false;
    if (isSessionArchived(session)) return false;
    // A stopped session archives without its process: sessionArchive then only marks it archived.
    // One with no machine is not listed as disconnected and has no native history to sync.
    return isConnected || (!session.active && !!session.metadata?.machineId);
}

/**
 * Whether the session can be manually hibernated right now from the app:
 * only the owner's live, connected, non-hibernated sessions on a machine are eligible.
 * Sessions explicitly marked as terminal-launched are hidden (daemon cannot respawn them);
 * older sessions whose metadata was rewritten before `startedBy` was preserved in
 * `MetadataSchema` remain visible and rely on the CLI's authoritative `eligible` check.
 */
export function canHibernateSession(
    session: Pick<Session, 'accessLevel' | 'active' | 'hibernated' | 'metadata' | 'subsessionStatus'> | null | undefined,
    isConnected: boolean,
): boolean {
    if (!session || session.accessLevel) return false;
    if (isSessionArchived(session)) return false;
    if (!session.active || !isConnected || session.hibernated) return false;
    const metadata = session.metadata;
    if (!metadata?.machineId) return false;
    if (metadata.startedBy === 'terminal' || metadata.startedFromDaemon === false) return false;
    return true;
}

// Older disconnected sessions are leftovers from crashes before anyone looked, not ones to resume.
export const DISCONNECTED_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A session that went offline without being ended — its machine dropped, rebooted or the process
 * was killed. Only an archive (Ctrl-C in the CLI, or archive in the app) ends a session, so it keeps
 * its place on its machine, shown offline, until the user resumes or archives it.
 */
export function isSessionDisconnected(session: Session, now: number = Date.now()): boolean {
    return !session.active
        && !isSessionArchived(session)
        && !!session.metadata?.machineId
        && now - session.activeAt <= DISCONNECTED_SESSION_MAX_AGE_MS;
}

/**
 * Whether resuming this session leaves its original behind to archive. Resuming forks the agent's
 * session into a new Happy session, so a stopped original not yet archived would stay listed as
 * disconnected beside the one that took it over. A live one was copied, not resumed, and stays.
 */
export function shouldArchiveAfterResume(session: Session): boolean {
    return !session.active && !isSessionArchived(session);
}
