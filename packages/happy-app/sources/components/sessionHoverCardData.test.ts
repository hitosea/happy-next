import { describe, expect, it } from 'vitest';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import type { GitStatus, PendingMessage, Session } from '@/sync/storageTypes';
import {
    getHoverCardContextUsage,
    getHoverCardExternalLinkBadge,
    getHoverCardGitSummary,
    getHoverCardPendingQueueSummary,
    getHoverCardPermissionRequestSummary,
    getHoverCardScheduledTasksSummary,
    getHoverCardSharingBadge,
    getHoverCardSubsessionSummary,
    getScheduledTaskDisplayTitle,
    isHoverCardFastMode,
} from './sessionHoverCardData';

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        seq: 1,
        createdAt: 1000,
        updatedAt: 2000,
        active: true,
        activeAt: 2000,
        metadata: {
            path: '/repo',
            host: 'apang',
            flavor: 'claude',
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

function makeTask(overrides: Partial<DecryptedScheduledTask> = {}): DecryptedScheduledTask {
    return {
        id: 'task-1',
        enabled: true,
        reuseSessionId: 'session-1',
        scheduleSpec: { kind: 'daily', hour: 9, minute: 0, weekdaysOnly: false },
        nextRunAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
        envelope: {
            title: '每日巡检',
            prompt: 'check logs',
        },
        ...overrides,
    } as DecryptedScheduledTask;
}

describe('getHoverCardPermissionRequestSummary', () => {
    it('returns null when there are no pending requests', () => {
        expect(getHoverCardPermissionRequestSummary(makeSession())).toBeNull();
        expect(getHoverCardPermissionRequestSummary(makeSession({ agentState: { requests: {} } }))).toBeNull();
    });

    it('returns first non-empty tool name and total count', () => {
        const s = makeSession({
            agentState: {
                requests: {
                    r1: { tool: '  ', arguments: {} },
                    r2: { tool: 'Bash', arguments: {} },
                    r3: { tool: 'Edit', arguments: {} },
                },
            },
        });
        expect(getHoverCardPermissionRequestSummary(s)).toEqual({
            count: 3,
            firstTool: 'Bash',
        });
    });
});

describe('getHoverCardGitSummary', () => {
    it('returns null when neither worktree nor gitStatus has a branch', () => {
        expect(getHoverCardGitSummary(makeSession(), null)).toBeNull();
    });

    it('prefers worktree branch and merges gitStatus diff stats and PR flag', () => {
        const s = makeSession({
            metadata: {
                path: '/worktrees/hover',
                host: 'apang',
                isWorktree: true,
                worktreeBasePath: '/repo',
                worktreeBranchName: 'feat/hover-card',
                worktreePrUrl: 'https://github.com/org/repo/pull/42',
            },
        });
        const gitStatus: GitStatus = {
            branch: 'feat/hover-card',
            isDirty: true,
            modifiedCount: 2,
            untrackedCount: 1,
            stagedCount: 0,
            lastUpdatedAt: 1,
            stagedLinesAdded: 10,
            stagedLinesRemoved: 2,
            unstagedLinesAdded: 118,
            unstagedLinesRemoved: 32,
            linesAdded: 128,
            linesRemoved: 34,
            linesChanged: 162,
        };
        expect(getHoverCardGitSummary(s, gitStatus)).toEqual({
            branch: 'feat/hover-card',
            extraRepoCount: 0,
            linesAdded: 128,
            linesRemoved: 34,
            dirtyFiles: 3,
            hasPr: true,
        });
    });

    it('falls back to gitStatus branch for normal repos', () => {
        const gitStatus = {
            branch: 'main',
            isDirty: false,
            modifiedCount: 0,
            untrackedCount: 0,
            stagedCount: 0,
            lastUpdatedAt: 1,
            stagedLinesAdded: 0,
            stagedLinesRemoved: 0,
            unstagedLinesAdded: 0,
            unstagedLinesRemoved: 0,
            linesAdded: 0,
            linesRemoved: 0,
            linesChanged: 0,
        };
        expect(getHoverCardGitSummary(makeSession(), gitStatus)).toEqual({
            branch: 'main',
            extraRepoCount: 0,
            linesAdded: 0,
            linesRemoved: 0,
            dirtyFiles: 0,
            hasPr: false,
        });
    });
});

describe('getHoverCardContextUsage', () => {
    it('returns null when usage is missing or zero', () => {
        expect(getHoverCardContextUsage(makeSession())).toBeNull();
    });

    it('computes percent and severity thresholds', () => {
        const base = {
            inputTokens: 1,
            outputTokens: 1,
            cacheCreation: 0,
            cacheRead: 0,
            contextWindowSize: 200_000,
            timestamp: 1,
        };
        expect(getHoverCardContextUsage(makeSession({
            latestUsage: { ...base, contextSize: 100_000 },
        }))).toEqual({ usedTokens: 100_000, maxTokens: 200_000, percent: 50, severity: 'normal' });

        expect(getHoverCardContextUsage(makeSession({
            latestUsage: { ...base, contextSize: 160_000 },
        }))?.severity).toBe('warning');

        expect(getHoverCardContextUsage(makeSession({
            latestUsage: { ...base, contextSize: 184_000 },
        }))?.severity).toBe('critical');
    });
});

describe('isHoverCardFastMode', () => {
    it('detects explicit fastMode flag', () => {
        expect(isHoverCardFastMode(makeSession({ fastMode: true }), null)).toBe(true);
        expect(isHoverCardFastMode(makeSession({ fastMode: false }), null)).toBe(false);
    });
});

describe('getHoverCardScheduledTasksSummary', () => {
    it('returns single summary with direct task link', () => {
        const task = makeTask();
        const result = getHoverCardScheduledTasksSummary(makeSession(), [task], true);
        expect(result).toMatchObject({
            kind: 'single',
            title: '每日巡检',
            enabled: true,
            targetHref: '/scheduled-tasks/task-1',
        });
    });

    it('returns multiple summary with enabled count and earliest nextRunAt', () => {
        const t1 = makeTask({ id: 't1', enabled: true, nextRunAt: '2026-12-24T10:00:00.000Z' });
        const t2 = makeTask({ id: 't2', enabled: true, nextRunAt: '2026-12-24T06:00:00.000Z' });
        const t3 = makeTask({ id: 't3', enabled: false, nextRunAt: '2026-12-24T01:00:00.000Z' });
        const result = getHoverCardScheduledTasksSummary(makeSession(), [t1, t2, t3], true);
        expect(result).toMatchObject({
            kind: 'multiple',
            totalCount: 3,
            enabledCount: 2,
            earliestNextRunAt: '2026-12-24T06:00:00.000Z',
            targetHref: '/session/session-1/info?section=scheduledTasks',
        });
    });

    it('falls back to origin metadata when originating task was deleted', () => {
        const s = makeSession({
            metadata: {
                path: '/repo',
                host: 'apang',
                scheduledTask: { taskId: 'deleted-task', runId: 'run-1', taskTitle: '旧巡检' },
            },
        });
        expect(getHoverCardScheduledTasksSummary(s, [], true)).toEqual({
            kind: 'origin_only',
            taskId: 'deleted-task',
            title: '旧巡检',
            deleted: true,
            targetHref: null,
        });
        expect(getHoverCardScheduledTasksSummary(s, [], false)).toEqual({
            kind: 'origin_only',
            taskId: 'deleted-task',
            title: '旧巡检',
            deleted: false,
            targetHref: '/scheduled-tasks/deleted-task',
        });
    });
});

describe('getHoverCardPendingQueueSummary', () => {
    it('separates unscheduled queued messages from scheduled and paused ones', () => {
        const messages: Pick<PendingMessage, 'deliverAt' | 'pausedAt'>[] = [
            { deliverAt: null, pausedAt: null },
            { deliverAt: null, pausedAt: 100 },
            { deliverAt: 99999, pausedAt: null },
        ];
        expect(getHoverCardPendingQueueSummary(messages)).toEqual({
            unscheduledCount: 2,
            pausedCount: 1,
            allUnscheduledPaused: false,
            hasPausedOnly: false,
        });

        expect(getHoverCardPendingQueueSummary([{ deliverAt: 99999, pausedAt: 100 }])).toEqual({
            unscheduledCount: 0,
            pausedCount: 1,
            allUnscheduledPaused: false,
            hasPausedOnly: true,
        });
    });
});

describe('getHoverCardSharingBadge', () => {
    it('formats received shared sessions and outgoing shared sessions', () => {
        expect(getHoverCardSharingBadge(makeSession())).toBeNull();
        expect(getHoverCardSharingBadge(makeSession({ isShared: true }))).toEqual({ kind: 'shared' });
        expect(getHoverCardSharingBadge(makeSession({
            accessLevel: 'view',
            ownerProfile: { id: 'u1', username: 'alice', firstName: 'Alice', lastName: 'Chen', avatar: null },
        }))).toEqual({
            kind: 'received',
            ownerName: 'Alice Chen',
            accessLevel: 'view',
        });
    });
});

describe('getHoverCardSubsessionSummary', () => {
    it('counts running and unread descendant subsessions and resolves parent name', () => {
        const root = makeSession({ id: 'root', metadata: { path: '/repo', host: 'apang', summary: { text: '主会话', updatedAt: 1 } } });
        const runningChild = makeSession({ id: 'c1', parentSessionId: 'root', active: true, thinking: true });
        const unreadGrandchild = makeSession({
            id: 'c2',
            parentSessionId: 'c1',
            active: true,
            thinking: false,
            agentState: { taskCompleted: Date.now() - 1_000 },
        });
        const all = { root, c1: runningChild, c2: unreadGrandchild };

        expect(getHoverCardSubsessionSummary(root, all, () => 0)).toEqual({
            runningCount: 1,
            unreadCount: 1,
            parentSessionId: null,
            parentName: null,
        });

        expect(getHoverCardSubsessionSummary(runningChild, all, () => 0)).toEqual({
            runningCount: 0,
            unreadCount: 1,
            parentSessionId: 'root',
            parentName: '主会话',
        });
    });
});

describe('getHoverCardExternalLinkBadge & task display title', () => {
    it('detects DooTask and GitHub issue links', () => {
        expect(getHoverCardExternalLinkBadge(makeSession({
            metadata: {
                path: '/repo',
                host: 'apang',
                externalContext: { source: 'dootask', resourceType: 'task', resourceId: '123', title: '修复样式' },
            },
        }))).toEqual({
            kind: 'dootask',
            label: 'DooTask · 修复样式',
            targetHref: '/dootask/123',
        });

        expect(getHoverCardExternalLinkBadge(makeSession({
            metadata: {
                path: '/repo',
                host: 'apang',
                discussIssue: { owner: 'org', repo: 'app', number: 88 },
            },
        }))).toEqual({
            kind: 'issue',
            number: 88,
        });
    });

    it('falls back from envelope title to prompt snippet and origin metadata title', () => {
        expect(getScheduledTaskDisplayTitle(makeTask({ envelope: { title: '  巡检  ', prompt: 'p' } as any }))).toBe('巡检');
        expect(getScheduledTaskDisplayTitle(makeTask({ envelope: { title: '', prompt: 'check error logs' } as any }))).toBe('check error logs');
        expect(getScheduledTaskDisplayTitle(
            makeTask({ id: 't1', envelope: null as any }),
            { taskId: 't1', runId: 'r1', taskTitle: '来源标题' },
        )).toBe('来源标题');
    });
});
