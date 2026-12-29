import type { FeedItem } from '@/sync/feedTypes';

export type NoticeHistoryFilter = 'all' | 'unread' | 'read';

export const INBOX_MAX_UNREAD_NOTICES = 5;

export function isNoticeFeedItem(item: FeedItem): boolean {
    return item.body.kind === 'notice';
}

export function isUnreadNotice(item: FeedItem): boolean {
    return item.body.kind === 'notice' && item.badge;
}

export function isReadNotice(item: FeedItem): boolean {
    return item.body.kind === 'notice' && !item.badge;
}

/**
 * Inbox main view hides read notices while keeping unread notices and non-notice feed items.
 */
export function getInboxVisibleFeedItems(items: readonly FeedItem[]): FeedItem[] {
    return items.filter((item) => item.body.kind !== 'notice' || item.badge);
}

/**
 * Partition inbox feed items so at most `maxUnreadNotices` unread notices are shown inline
 * in the main inbox view, while keeping non-notice items visible and reporting how many
 * unread notices were collapsed into the history link.
 */
export function partitionInboxFeedItems(
    items: readonly FeedItem[],
    maxUnreadNotices: number = INBOX_MAX_UNREAD_NOTICES,
): {
    visibleItems: FeedItem[];
    hiddenUnreadNoticeCount: number;
    totalUnreadNoticeCount: number;
} {
    const visibleItems: FeedItem[] = [];
    let totalUnreadNoticeCount = 0;
    let shownUnreadNotices = 0;

    for (const item of items) {
        if (item.body.kind !== 'notice') {
            visibleItems.push(item);
            continue;
        }
        if (!item.badge) {
            continue;
        }
        totalUnreadNoticeCount += 1;
        if (shownUnreadNotices < maxUnreadNotices) {
            visibleItems.push(item);
            shownUnreadNotices += 1;
        }
    }

    return {
        visibleItems,
        hiddenUnreadNoticeCount: totalUnreadNoticeCount - shownUnreadNotices,
        totalUnreadNoticeCount,
    };
}

/**
 * Format numeric badge text for the notification history header button.
 */
export function formatNotificationBadgeCount(count: number): string | null {
    if (count <= 0) return null;
    return count > 99 ? '99+' : String(count);
}

/**
 * Filter notices for the dedicated Notification History screen.
 */
export function getNoticeFeedItems(
    items: readonly FeedItem[],
    filter: NoticeHistoryFilter = 'all',
): FeedItem[] {
    return items.filter((item) => {
        if (item.body.kind !== 'notice') return false;
        if (filter === 'unread') return item.badge;
        if (filter === 'read') return !item.badge;
        return true;
    });
}
