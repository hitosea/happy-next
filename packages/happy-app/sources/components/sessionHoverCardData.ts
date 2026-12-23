import { getMaxContextSize, isModelFast } from 'happy-wire';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import type { GitStatus, Metadata, PendingMessage, Session } from '@/sync/storageTypes';
import { getSessionLinkedScheduledTasks } from '@/utils/scheduledTaskSessions';
import { getWorkspaceRepos } from '@/utils/workspaceRepos';
import { hasVisibleUnreadCompletionSince } from '@/utils/sessionAttention';
import { collectDescendantSubsessions, getSessionParentId, isSubsessionBusy } from './subsessionTree';

export type HoverCardBadgeTone = 'neutral' | 'blue' | 'amber' | 'purple' | 'green' | 'muted';

export interface HoverCardPermissionRequestSummary {
    count: number;
    firstTool: string | null;
}

export function getHoverCardPermissionRequestSummary(
    session: Pick<Session, 'agentState'>,
): HoverCardPermissionRequestSummary | null {
    const requests = session.agentState?.requests;
    if (!requests) return null;
    const entries = Object.values(requests);
    if (entries.length === 0) return null;
    let firstTool: string | null = null;
    for (const entry of entries) {
        const tool = typeof entry?.tool === 'string' ? entry.tool.trim() : '';
        if (tool) {
            firstTool = tool;
            break;
        }
    }
    return { count: entries.length, firstTool };
}

export interface HoverCardGitSummary {
    branch: string;
    extraRepoCount: number;
    linesAdded: number;
    linesRemoved: number;
    dirtyFiles: number;
    hasPr: boolean;
}

export function getHoverCardGitSummary(
    session: Pick<Session, 'metadata'>,
    gitStatus: GitStatus | null | undefined,
): HoverCardGitSummary | null {
    const workspaceRepos = getWorkspaceRepos(session.metadata);
    const worktreeBranch = workspaceRepos[0]?.branchName?.trim()
        || (session.metadata?.isWorktree ? session.metadata.worktreeBranchName?.trim() : '')
        || '';
    const statusBranch = gitStatus?.branch?.trim() || '';
    const branch = worktreeBranch || statusBranch;
    if (!branch) return null;

    const extraRepoCount = workspaceRepos.length > 1 ? workspaceRepos.length - 1 : 0;
    const hasPr = workspaceRepos.some((repo) => Boolean(repo.prUrl))
        || Boolean(session.metadata?.worktreePrUrl);
    const linesAdded = gitStatus?.linesAdded ?? 0;
    const linesRemoved = gitStatus?.linesRemoved ?? 0;
    const dirtyFiles = gitStatus
        ? (gitStatus.modifiedCount + gitStatus.untrackedCount + gitStatus.stagedCount)
        : 0;

    return {
        branch,
        extraRepoCount,
        linesAdded,
        linesRemoved,
        dirtyFiles,
        hasPr,
    };
}

export interface HoverCardContextUsage {
    usedTokens: number;
    maxTokens: number;
    percent: number;
    severity: 'normal' | 'warning' | 'critical';
}

export function getHoverCardContextUsage(
    session: Pick<Session, 'latestUsage' | 'agentState' | 'modelMode' | 'metadata'>,
): HoverCardContextUsage | null {
    const usedTokens = session.latestUsage?.contextSize ?? 0;
    if (usedTokens <= 0) return null;
    const maxTokens = session.latestUsage?.contextWindowSize
        || session.agentState?.contextWindowSize
        || getMaxContextSize(session.modelMode, session.metadata?.flavor, usedTokens);
    if (!maxTokens || maxTokens <= 0) return null;
    const percent = Math.max(0, Math.min(100, Math.round((usedTokens / maxTokens) * 100)));
    const severity = percent >= 90 ? 'critical' : percent >= 75 ? 'warning' : 'normal';
    return { usedTokens, maxTokens, percent, severity };
}

export function isHoverCardFastMode(
    session: Pick<Session, 'fastMode' | 'metadata'>,
    localModel: string | null | undefined,
): boolean {
    return session.fastMode === true
        || isModelFast(session.metadata?.model)
        || isModelFast(localModel);
}

export function getScheduledTaskDisplayTitle(
    task: Pick<DecryptedScheduledTask, 'id' | 'envelope'>,
    originMeta?: Metadata['scheduledTask'],
): string | null {
    return task.envelope?.title?.trim()
        || task.envelope?.prompt?.slice(0, 32)?.trim()
        || (task.id === originMeta?.taskId ? originMeta.taskTitle?.trim() : undefined)
        || null;
}

export type HoverCardScheduledTasksSummary =
    | {
        kind: 'single';
        task: DecryptedScheduledTask;
        title: string | null;
        enabled: boolean;
        targetHref: string;
    }
    | {
        kind: 'multiple';
        tasks: DecryptedScheduledTask[];
        totalCount: number;
        enabledCount: number;
        earliestNextRunAt: string | null;
        targetHref: string;
    }
    | {
        kind: 'origin_only';
        taskId: string;
        title: string | null;
        deleted: boolean;
        targetHref: string | null;
    };

export function getHoverCardScheduledTasksSummary(
    session: Pick<Session, 'id' | 'metadata'>,
    allScheduledTasks: readonly DecryptedScheduledTask[],
    scheduledTasksLoaded: boolean,
): HoverCardScheduledTasksSummary | null {
    const linked = getSessionLinkedScheduledTasks(session, allScheduledTasks);
    const originMeta = session.metadata?.scheduledTask;

    if (linked.length === 1) {
        const task = linked[0];
        return {
            kind: 'single',
            task,
            title: getScheduledTaskDisplayTitle(task, originMeta),
            enabled: task.enabled,
            targetHref: `/scheduled-tasks/${encodeURIComponent(task.id)}`,
        };
    }

    if (linked.length > 1) {
        const enabledTasks = linked.filter((task) => task.enabled);
        let earliestNextRunAt: string | null = null;
        let earliestMs = Number.POSITIVE_INFINITY;
        for (const task of enabledTasks) {
            if (!task.nextRunAt) continue;
            const ms = Date.parse(task.nextRunAt);
            if (!Number.isNaN(ms) && ms < earliestMs) {
                earliestMs = ms;
                earliestNextRunAt = task.nextRunAt;
            }
        }
        return {
            kind: 'multiple',
            tasks: linked,
            totalCount: linked.length,
            enabledCount: enabledTasks.length,
            earliestNextRunAt,
            targetHref: `/session/${encodeURIComponent(session.id)}/info?section=scheduledTasks`,
        };
    }

    if (originMeta) {
        return {
            kind: 'origin_only',
            taskId: originMeta.taskId,
            title: originMeta.taskTitle?.trim() || null,
            deleted: scheduledTasksLoaded,
            targetHref: scheduledTasksLoaded ? null : `/scheduled-tasks/${encodeURIComponent(originMeta.taskId)}`,
        };
    }

    return null;
}

export interface HoverCardPendingQueueSummary {
    unscheduledCount: number;
    pausedCount: number;
    allUnscheduledPaused: boolean;
    hasPausedOnly: boolean;
}

export function getHoverCardPendingQueueSummary(
    pendingMessages: readonly Pick<PendingMessage, 'deliverAt' | 'pausedAt'>[],
): HoverCardPendingQueueSummary {
    let unscheduledCount = 0;
    let pausedCount = 0;
    let pausedUnscheduledCount = 0;

    for (const message of pendingMessages) {
        if (message.pausedAt !== null) pausedCount += 1;
        if (message.deliverAt === null) {
            unscheduledCount += 1;
            if (message.pausedAt !== null) pausedUnscheduledCount += 1;
        }
    }

    return {
        unscheduledCount,
        pausedCount,
        allUnscheduledPaused: unscheduledCount > 0 && pausedUnscheduledCount === unscheduledCount,
        hasPausedOnly: unscheduledCount === 0 && pausedCount > 0,
    };
}

export type HoverCardSharingBadge =
    | {
        kind: 'received';
        ownerName: string | null;
        accessLevel: 'view' | 'edit' | 'admin';
    }
    | {
        kind: 'shared';
    };

export function getHoverCardSharingBadge(
    session: Pick<Session, 'accessLevel' | 'ownerProfile' | 'isShared'>,
): HoverCardSharingBadge | null {
    if (session.accessLevel) {
        const profile = session.ownerProfile;
        const fullName = [profile?.firstName, profile?.lastName]
            .map((part) => part?.trim())
            .filter(Boolean)
            .join(' ');
        const ownerName = fullName || profile?.username?.trim() || null;
        return {
            kind: 'received',
            ownerName,
            accessLevel: session.accessLevel,
        };
    }
    if (session.isShared) {
        return { kind: 'shared' };
    }
    return null;
}

export interface HoverCardSubsessionSummary {
    runningCount: number;
    unreadCount: number;
    parentSessionId: string | null;
    parentName: string | null;
}

export function getHoverCardSubsessionSummary(
    session: Session,
    allSessions: Record<string, Session>,
    getLastViewedAt: (sessionId: string) => number,
    getParentLabel?: (parent: Session) => string,
): HoverCardSubsessionSummary {
    const parentSessionId = getSessionParentId(session);
    const parentSession = parentSessionId ? allSessions[parentSessionId] : undefined;
    const parentName = parentSession
        ? (getParentLabel ? getParentLabel(parentSession) : parentSession.metadata?.summary?.text?.trim() || null)
        : null;

    let runningCount = 0;
    let unreadCount = 0;
    const descendants = collectDescendantSubsessions(session.id, allSessions);
    for (let i = 0; i < descendants.length; i++) {
        const child = descendants[i];
        if (isSubsessionBusy(child)) {
            runningCount += 1;
        } else if (hasVisibleUnreadCompletionSince(child, getLastViewedAt(child.id))) {
            unreadCount += 1;
        }
    }

    return {
        runningCount,
        unreadCount,
        parentSessionId,
        parentName,
    };
}

export type HoverCardExternalLinkBadge =
    | {
        kind: 'dootask';
        label: string;
        targetHref: string;
    }
    | {
        kind: 'issue';
        number: number;
    };

export function getHoverCardExternalLinkBadge(
    session: Pick<Session, 'metadata'>,
): HoverCardExternalLinkBadge | null {
    const external = session.metadata?.externalContext;
    if (external?.source === 'dootask' && external.resourceId) {
        const title = external.title?.trim();
        return {
            kind: 'dootask',
            label: title ? `DooTask · ${title}` : `DooTask #${external.resourceId}`,
            targetHref: `/dootask/${encodeURIComponent(external.resourceId)}`,
        };
    }
    const issueNumber = session.metadata?.autoPilotIssue?.number ?? session.metadata?.discussIssue?.number;
    if (typeof issueNumber === 'number') {
        return {
            kind: 'issue',
            number: issueNumber,
        };
    }
    return null;
}
