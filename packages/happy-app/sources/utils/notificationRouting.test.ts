import { describe, expect, it } from 'vitest';
import {
    createNotificationNavigationTracker,
    extractDooPushNotificationTarget,
    extractExpoNotificationTarget,
    getNoticeIdFromPath,
    getSessionIdFromPath,
    isViewingNotice,
    isViewingSessionChat,
} from './notificationRouting';

const DEFAULT_ACTION = 'expo.modules.notifications.actions.DEFAULT';

describe('extractExpoNotificationTarget', () => {
    it('extracts target from iOS DooPush APNs notification response (trigger.payload)', () => {
        const target = extractExpoNotificationTarget({
            actionIdentifier: DEFAULT_ACTION,
            notification: {
                request: {
                    identifier: 'apns-req-1',
                    content: { data: null },
                    trigger: {
                        type: 'push',
                        payload: {
                            action: 'open_page',
                            data: JSON.stringify({ sessionId: 'sess-ios-1' }),
                        },
                    },
                },
            },
        }, DEFAULT_ACTION);

        expect(target).toEqual({
            kind: 'session',
            sessionId: 'sess-ios-1',
            dedupeId: `expo:apns-req-1:${DEFAULT_ACTION}`,
        });
    });

    it('prefers noticeId over sessionId for inbox_notice notifications', () => {
        const target = extractExpoNotificationTarget({
            actionIdentifier: DEFAULT_ACTION,
            notification: {
                request: {
                    identifier: 'apns-notice-1',
                    content: { data: null },
                    trigger: {
                        type: 'push',
                        payload: {
                            action: 'open_page',
                            data: JSON.stringify({
                                type: 'inbox_notice',
                                noticeId: 'notice-42',
                                sessionId: 'sess-ignored',
                            }),
                        },
                    },
                },
            },
        }, DEFAULT_ACTION);

        expect(target).toEqual({
            kind: 'notice',
            noticeId: 'notice-42',
            dedupeId: `expo:apns-notice-1:${DEFAULT_ACTION}`,
        });
    });

    it('ignores non-default actions such as dismiss and iOS quick-action buttons', () => {
        const makeResponse = (actionIdentifier: string) => ({
            actionIdentifier,
            notification: {
                request: {
                    identifier: 'req-action',
                    content: { data: { sessionId: 'sess-1' } },
                },
            },
        });

        expect(extractExpoNotificationTarget(
            makeResponse('com.apple.UNNotificationDismissActionIdentifier'),
            DEFAULT_ACTION,
        )).toBeNull();
        expect(extractExpoNotificationTarget(makeResponse('happy.allow'), DEFAULT_ACTION)).toBeNull();
        expect(extractExpoNotificationTarget(makeResponse('happy.deny'), DEFAULT_ACTION)).toBeNull();
        expect(extractExpoNotificationTarget(makeResponse('happy.reply'), DEFAULT_ACTION)).toBeNull();
    });
});

describe('extractDooPushNotificationTarget', () => {
    it('extracts sessionId and prefers messageId / pushLogId / dedupKey', () => {
        expect(extractDooPushNotificationTarget({
            pushLogId: 'log-100',
            dedupKey: 'dedup-100',
            data: {
                action: 'open_page',
                data: JSON.stringify({ sessionId: 'sess-oem-1' }),
            },
        })).toEqual({
            kind: 'session',
            sessionId: 'sess-oem-1',
            dedupeId: 'doopush:log-100',
        });

        expect(extractDooPushNotificationTarget({
            dedupKey: 'dedup-only',
            data: {
                data: JSON.stringify({ sessionId: 'sess-oem-2' }),
            },
        })).toEqual({
            kind: 'session',
            sessionId: 'sess-oem-2',
            dedupeId: 'doopush:dedup-only',
        });

        expect(extractDooPushNotificationTarget({
            pushLogId: 'log-notice',
            data: {
                data: JSON.stringify({ type: 'inbox_notice', noticeId: 'notice-oem-1', sessionId: 'sess-1' }),
            },
        })).toEqual({
            kind: 'notice',
            noticeId: 'notice-oem-1',
            dedupeId: 'doopush:log-notice',
        });
    });
});

describe('createNotificationNavigationTracker', () => {
    it('deduplicates identical notification response IDs across cold-start and listener replay', () => {
        const tracker = createNotificationNavigationTracker();
        expect(tracker.claim('sess-1', 'expo:req-1:default', 1_000)).toBe(true);
        expect(tracker.claim('sess-1', 'expo:req-1:default', 5_000)).toBe(false);
    });

    it('coalesces dual-bridge events for the same session tap within the fingerprint window', () => {
        const tracker = createNotificationNavigationTracker({ fingerprintWindowMs: 1_500 });
        expect(tracker.claim('sess-1', 'expo:req-1:default', 10_000)).toBe(true);
        // Same physical tap reported 200ms later by DooPush native listener with a different ID
        expect(tracker.claim('sess-1', 'doopush:log-88', 10_200)).toBe(false);
        // Subsequent tap on a new notification after fingerprint window expires is allowed
        expect(tracker.claim('sess-1', 'doopush:log-89', 12_000)).toBe(true);
    });
});

describe('getSessionIdFromPath & isViewingSessionChat', () => {
    it('extracts sessionId for session pages and ignores static routes', () => {
        expect(getSessionIdFromPath('/session/sess-123')).toBe('sess-123');
        expect(getSessionIdFromPath('/session/sess-123/info')).toBe('sess-123');
        expect(getSessionIdFromPath('/session/sess%3Aencoded')).toBe('sess:encoded');
        expect(getSessionIdFromPath('/session/recent')).toBeNull();
        expect(getSessionIdFromPath('/session/claude')).toBeNull();
        expect(getSessionIdFromPath('/session/history')).toBeNull();
        expect(getSessionIdFromPath('/')).toBeNull();
    });

    it('treats only the main chat screen as already viewing the target session chat', () => {
        expect(isViewingSessionChat('/session/sess-123', 'sess-123')).toBe(true);
        expect(isViewingSessionChat('/session/sess%3A1', 'sess:1')).toBe(true);
        // Sub-pages like /info or /files should still navigate back to the chat page on tap
        expect(isViewingSessionChat('/session/sess-123/info', 'sess-123')).toBe(false);
        expect(isViewingSessionChat('/session/sess-123/files', 'sess-123')).toBe(false);
        expect(isViewingSessionChat('/session/other', 'sess-123')).toBe(false);
        expect(isViewingSessionChat('/', 'sess-123')).toBe(false);
    });

    it('extracts and matches notice routes', () => {
        expect(getNoticeIdFromPath('/inbox/notice/notice-1')).toBe('notice-1');
        expect(getNoticeIdFromPath('/inbox/notice/notice%3A1?foo=1')).toBe('notice:1');
        expect(getNoticeIdFromPath('/inbox')).toBeNull();
        expect(isViewingNotice('/inbox/notice/notice-1', 'notice-1')).toBe(true);
        expect(isViewingNotice('/inbox/notice/notice%3A1', 'notice:1')).toBe(true);
        expect(isViewingNotice('/inbox/notice/notice-2', 'notice-1')).toBe(false);
    });
});
