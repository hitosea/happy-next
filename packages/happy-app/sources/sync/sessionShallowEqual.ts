import type { Session } from './storageTypes';

export function areSessionsShallowEqual(a: Session, b: Session): boolean {
    return (
        a.id === b.id &&
        a.seq === b.seq &&
        a.createdAt === b.createdAt &&
        a.updatedAt === b.updatedAt &&
        a.active === b.active &&
        a.activeAt === b.activeAt &&
        a.hibernated === b.hibernated &&
        a.hibernatedAt === b.hibernatedAt &&
        a.metadata === b.metadata &&
        a.metadataVersion === b.metadataVersion &&
        a.agentState === b.agentState &&
        a.agentStateVersion === b.agentStateVersion &&
        a.thinking === b.thinking &&
        a.thinkingAt === b.thinkingAt &&
        a.awaitingResponseSince === b.awaitingResponseSince &&
        a.messageSyncing === b.messageSyncing &&
        a.presence === b.presence &&
        a.permissionMode === b.permissionMode &&
        a.modelMode === b.modelMode &&
        a.fastMode === b.fastMode &&
        a.latestUsage === b.latestUsage &&
        a.isShared === b.isShared
    );
}
