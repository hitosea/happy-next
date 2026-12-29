import { describe, expect, it } from 'vitest';
import type { FeedItem } from '@/sync/feedTypes';
import {
    formatNotificationBadgeCount,
    getInboxVisibleFeedItems,
    getNoticeFeedItems,
    isNoticeFeedItem,
    isReadNotice,
    isUnreadNotice,
    partitionInboxFeedItems,
} from './inboxFeed';

function makeNotice(id: string, badge: boolean, counter: number): FeedItem {
    return {
        id,
        repeatKey: null,
        body: { kind: 'notice', title: `Notice ${id}`, text: 'Body' },
        badge,
        meta: null,
        createdAt: 1700000000000 + counter * 1000,
        cursor: `0-${counter}`,
        counter,
    };
}

const sampleItems: FeedItem[] = [
    makeNotice('n-unread', true, 5),
    makeNotice('n-read', false, 4),
    {
        id: 'f-req',
        repeatKey: 'friend_u1',
        body: { kind: 'friend_request', uid: 'u1' },
        badge: false,
        meta: null,
        createdAt: 1700000003000,
        cursor: '0-3',
        counter: 3,
    },
    {
        id: 'f-acc',
        repeatKey: 'friend_u2',
        body: { kind: 'friend_accepted', uid: 'u2' },
        badge: false,
        meta: null,
        createdAt: 1700000002000,
        cursor: '0-2',
        counter: 2,
    },
    {
        id: 't-1',
        repeatKey: null,
        body: { kind: 'text', text: 'System text' },
        badge: false,
        meta: null,
        createdAt: 1700000001000,
        cursor: '0-1',
        counter: 1,
    },
];

describe('inboxFeed helpers', () => {
    it('classifies notice items and their read state', () => {
        expect(isNoticeFeedItem(sampleItems[0])).toBe(true);
        expect(isUnreadNotice(sampleItems[0])).toBe(true);
        expect(isReadNotice(sampleItems[0])).toBe(false);

        expect(isNoticeFeedItem(sampleItems[1])).toBe(true);
        expect(isUnreadNotice(sampleItems[1])).toBe(false);
        expect(isReadNotice(sampleItems[1])).toBe(true);

        expect(isNoticeFeedItem(sampleItems[2])).toBe(false);
        expect(isUnreadNotice(sampleItems[2])).toBe(false);
        expect(isReadNotice(sampleItems[2])).toBe(false);
    });

    it('hides read notices from the inbox main list while preserving unread notices and other feed kinds', () => {
        const visible = getInboxVisibleFeedItems(sampleItems);
        expect(visible.map((item) => item.id)).toEqual(['n-unread', 'f-req', 'f-acc', 't-1']);
    });

    it('caps inline unread notices at 5 and reports the hidden count without dropping non-notice items', () => {
        const items: FeedItem[] = [
            makeNotice('n-7', true, 10),
            makeNotice('n-6', true, 9),
            makeNotice('n-read', false, 8),
            makeNotice('n-5', true, 7),
            makeNotice('n-4', true, 6),
            makeNotice('n-3', true, 5),
            makeNotice('n-2', true, 4),
            makeNotice('n-1', true, 3),
            {
                id: 't-keep',
                repeatKey: null,
                body: { kind: 'text', text: 'Keep me' },
                badge: false,
                meta: null,
                createdAt: 1700000001000,
                cursor: '0-1',
                counter: 1,
            },
        ];

        const result = partitionInboxFeedItems(items);
        expect(result.visibleItems.map((i) => i.id)).toEqual(['n-7', 'n-6', 'n-5', 'n-4', 'n-3', 't-keep']);
        expect(result.totalUnreadNoticeCount).toBe(7);
        expect(result.hiddenUnreadNoticeCount).toBe(2);
    });

    it('formats notification badge counts with 99+ cap', () => {
        expect(formatNotificationBadgeCount(0)).toBeNull();
        expect(formatNotificationBadgeCount(-1)).toBeNull();
        expect(formatNotificationBadgeCount(1)).toBe('1');
        expect(formatNotificationBadgeCount(99)).toBe('99');
        expect(formatNotificationBadgeCount(100)).toBe('99+');
    });

    it('filters notices by all, unread, and read for history view', () => {
        expect(getNoticeFeedItems(sampleItems, 'all').map((i) => i.id)).toEqual(['n-unread', 'n-read']);
        expect(getNoticeFeedItems(sampleItems, 'unread').map((i) => i.id)).toEqual(['n-unread']);
        expect(getNoticeFeedItems(sampleItems, 'read').map((i) => i.id)).toEqual(['n-read']);
    });
});
