import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedItem } from '@/sync/feedTypes';
import type { DecryptedScheduledTask, ScheduledTasksSummary } from '@/sync/apiScheduledTasks';

type MockStorageState = {
    sessions: Record<string, never>;
    feedItems: FeedItem[];
    scheduledTasks: DecryptedScheduledTask[];
    scheduledTaskLastViewedAt: Record<string, number>;
    scheduledTasksSummary: ScheduledTasksSummary | null;
};

let storageState: MockStorageState;
let changelogUnread = false;

const mockMarkAllNoticesRead = vi.fn<() => number>();
const mockMarkAllScheduledTasksViewed = vi.fn<() => number>();
const mockMarkSessionsRead = vi.fn();
const mockHapticsLight = vi.fn();
const mockShowToast = vi.fn();
const mockMarkChangelogAsRead = vi.fn<() => boolean>(() => {
    const wasUnread = changelogUnread;
    changelogUnread = false;
    return wasUnread;
});

vi.mock('@/sync/storage', () => ({
    storage: Object.assign(
        (selector: (state: MockStorageState) => unknown) => selector(storageState),
        { getState: () => storageState },
    ),
}));

vi.mock('@/sync/sync', () => ({
    sessionLastViewedAt: new Map<string, number>(),
    sync: {
        markAllNoticesRead: () => mockMarkAllNoticesRead(),
        markAllScheduledTasksViewed: () => mockMarkAllScheduledTasksViewed(),
        markSessionsRead: (...args: unknown[]) => mockMarkSessionsRead(...args),
    },
}));

vi.mock('@/hooks/useChangelog', () => ({
    hasUnreadChangelogSnapshot: () => changelogUnread,
    markChangelogAsRead: () => mockMarkChangelogAsRead(),
}));

vi.mock('@/components/haptics', () => ({
    hapticsLight: () => mockHapticsLight(),
}));

vi.mock('@/components/Toast', () => ({
    showToast: (message: string) => mockShowToast(message),
}));

vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
}));

import {
    hasUnreadInboxItems,
    hasUnreadScheduledTasks,
    markAllInboxReadWithFeedback,
    markAllScheduledTasksReadWithFeedback,
} from './useMarkAllRead';

function makeNotice(id: string, badge: boolean): FeedItem {
    return {
        id,
        repeatKey: null,
        body: { kind: 'notice', title: `Notice ${id}`, text: 'body' },
        badge,
        meta: null,
        createdAt: 1_700_000_000_000,
        cursor: `0-${id}`,
        counter: 1,
    };
}

function makeScheduledTask(
    id: string,
    overrides: Partial<DecryptedScheduledTask> = {},
): DecryptedScheduledTask {
    return {
        id,
        machineId: 'm1',
        enabled: true,
        scheduleKind: 'cron',
        scheduleSpec: { kind: 'cron', expression: '0 9 * * *' },
        timezone: 'UTC',
        nextRunAt: null,
        lastRunAt: '2026-12-30T00:00:00.000Z',
        lastRunStatus: 'succeeded',
        lastViewedAt: null,
        overlapPolicy: 'skip',
        offlinePolicy: 'catch_up',
        offlineGraceSec: 3600,
        timeoutSec: 3600,
        notifyPolicy: 'on_error',
        sessionMode: 'new',
        reuseSessionId: null,
        externalSource: null,
        externalResourceId: null,
        payloadVersion: 1,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
        envelope: null,
        ...overrides,
    };
}

beforeEach(() => {
    storageState = {
        sessions: {},
        feedItems: [],
        scheduledTasks: [],
        scheduledTaskLastViewedAt: {},
        scheduledTasksSummary: null,
    };
    changelogUnread = false;
    mockMarkAllNoticesRead.mockReset().mockReturnValue(0);
    mockMarkAllScheduledTasksViewed.mockReset().mockReturnValue(0);
    mockMarkSessionsRead.mockReset();
    mockHapticsLight.mockReset();
    mockShowToast.mockReset();
    mockMarkChangelogAsRead.mockClear();
});

describe('inbox mark-all-read helpers', () => {
    it('detects unread inbox items from unread notices or unread changelog', () => {
        expect(hasUnreadInboxItems()).toBe(false);

        storageState.feedItems = [makeNotice('1', false)];
        expect(hasUnreadInboxItems()).toBe(false);

        storageState.feedItems = [makeNotice('1', true)];
        expect(hasUnreadInboxItems()).toBe(true);

        storageState.feedItems = [];
        changelogUnread = true;
        expect(hasUnreadInboxItems()).toBe(true);
    });

    it('marks notices and unread changelog read with toast and haptic feedback', () => {
        mockMarkAllNoticesRead.mockReturnValue(2);
        changelogUnread = true;

        expect(markAllInboxReadWithFeedback()).toBe(3);
        expect(mockMarkAllNoticesRead).toHaveBeenCalledTimes(1);
        expect(mockMarkChangelogAsRead).toHaveBeenCalledTimes(1);
        expect(mockHapticsLight).toHaveBeenCalledTimes(1);
        expect(mockShowToast).toHaveBeenCalledWith('inbox.markedAllRead:{"count":3}');
    });

    it('marks unread changelog alone and stays silent when nothing is unread', () => {
        changelogUnread = true;
        expect(markAllInboxReadWithFeedback()).toBe(1);
        expect(mockShowToast).toHaveBeenCalledWith('inbox.markedAllRead:{"count":1}');

        mockHapticsLight.mockReset();
        mockShowToast.mockReset();
        expect(markAllInboxReadWithFeedback()).toBe(0);
        expect(mockHapticsLight).not.toHaveBeenCalled();
        expect(mockShowToast).not.toHaveBeenCalled();
    });
});

describe('scheduled tasks mark-all-read helpers', () => {
    it('detects unread scheduled tasks from summary count or loaded tasks, ignoring running tasks', () => {
        expect(hasUnreadScheduledTasks()).toBe(false);

        storageState.scheduledTasks = [
            makeScheduledTask('t-running', { lastRunStatus: 'running' }),
        ];
        expect(hasUnreadScheduledTasks()).toBe(false);

        storageState.scheduledTasks = [
            makeScheduledTask('t-read', { lastViewedAt: '2026-12-30T01:00:00.000Z' }),
        ];
        expect(hasUnreadScheduledTasks()).toBe(false);

        storageState.scheduledTasks = [
            makeScheduledTask('t-unread'),
        ];
        expect(hasUnreadScheduledTasks()).toBe(true);

        storageState.scheduledTasks = [];
        storageState.scheduledTasksSummary = {
            enabledCount: 1,
            inactiveCount: 0,
            unreadCount: 2,
            dot: 'completed',
            hasRunning: false,
            pendingReuseSessionIds: [],
        };
        expect(hasUnreadScheduledTasks()).toBe(true);
    });

    it('marks unread scheduled tasks read with toast feedback only when count > 0', () => {
        mockMarkAllScheduledTasksViewed.mockReturnValue(0);
        expect(markAllScheduledTasksReadWithFeedback()).toBe(0);
        expect(mockHapticsLight).not.toHaveBeenCalled();
        expect(mockShowToast).not.toHaveBeenCalled();

        mockMarkAllScheduledTasksViewed.mockReturnValue(2);
        expect(markAllScheduledTasksReadWithFeedback()).toBe(2);
        expect(mockHapticsLight).toHaveBeenCalledTimes(1);
        expect(mockShowToast).toHaveBeenCalledWith('scheduledTasks.markedAllRead:{"count":2}');
    });
});

describe('MachineRail inbox and scheduled tasks context menus', () => {
    it('wires mark-all-read right-click menus for inbox and scheduled tasks in MachineRail and SidebarView', () => {
        const rail = readFileSync(join(__dirname, '..', 'components/MachineRail.tsx'), 'utf8');
        const sidebar = readFileSync(join(__dirname, '..', 'components/SidebarView.tsx'), 'utf8');

        expect(rail).toContain("openMarkAllReadMenu(t('sessionScope.markAllRead'), () => !!hasUnreadInbox?.(), onMarkInboxRead)");
        expect(rail).toContain("openMarkAllReadMenu(t('scheduledTasks.markAllRead'), () => !!hasUnreadScheduledTasks?.(), onMarkScheduledTasksRead)");
        expect(sidebar).toContain('hasUnreadInbox={hasUnreadInboxItems}');
        expect(sidebar).toContain('onMarkInboxRead={markAllInboxReadWithFeedback}');
        expect(sidebar).toContain('hasUnreadScheduledTasks={hasUnreadScheduledTasks}');
        expect(sidebar).toContain('onMarkScheduledTasksRead={markAllScheduledTasksReadWithFeedback}');
    });
});
