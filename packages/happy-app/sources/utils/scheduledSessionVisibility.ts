import type { Session } from '@/sync/storageTypes';

/**
 * Scheduled task sessions with `hideFromMainList: true` stay hidden from the main
 * session list once idle so recurring runs do not spam everyday chats. They surface
 * automatically while actively thinking or awaiting a tool permission approval.
 */
export function shouldHideScheduledSessionFromMainList(session: Session): boolean {
    if (!session.metadata?.scheduledTask?.hideFromMainList) {
        return false;
    }
    if (session.thinking) {
        return false;
    }
    const pendingRequests = session.agentState?.requests;
    if (pendingRequests && Object.keys(pendingRequests).length > 0) {
        return false;
    }
    return true;
}
