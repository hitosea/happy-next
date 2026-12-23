import { describe, expect, it } from 'vitest';
import {
    getExpoNotificationNoticeId,
    getExpoNotificationSessionId,
    getNotificationNoticeId,
    getNotificationSessionId,
    shouldBypassExpoNotificationMute,
    shouldBypassNotificationMute,
} from './notificationData';

describe('getNotificationSessionId', () => {
    it('reads Expo notification data', () => {
        expect(getNotificationSessionId({ sessionId: 'session-1' })).toBe('session-1');
    });

    it('reads DooPush JSON-string notification data', () => {
        expect(getNotificationSessionId({
            action: 'open_page',
            data: JSON.stringify({ sessionId: 'session-2', type: 'permission_request' }),
        })).toBe('session-2');
    });

    it('reads Android OEM push_data_* intent extras', () => {
        expect(getNotificationSessionId({
            doopush_notification_clicked: true,
            push_data_action: 'open_page',
            push_data_data: JSON.stringify({ sessionId: 'session-oem-1' }),
        })).toBe('session-oem-1');
        expect(getNotificationSessionId({
            push_data_sessionId: 'session-oem-2',
        })).toBe('session-oem-2');
    });

    it('reads raw APNs body wrapper when present', () => {
        expect(getNotificationSessionId({
            aps: { alert: { title: 'Happy', body: 'Done' } },
            body: { sessionId: 'session-apns-body' },
        })).toBe('session-apns-body');
    });

    it('accepts object data and ignores empty or malformed values', () => {
        expect(getNotificationSessionId({ data: { sessionId: 'session-3' } })).toBe('session-3');
        expect(getNotificationSessionId({ sessionId: '' })).toBeNull();
        expect(getNotificationSessionId({ data: '{invalid' })).toBeNull();
        expect(getNotificationSessionId(null)).toBeNull();
    });
});

describe('getExpoNotificationSessionId', () => {
    it('prefers request.content.data when present (Android FCM & Expo Push)', () => {
        expect(getExpoNotificationSessionId({
            request: {
                identifier: 'notif-1',
                content: {
                    data: {
                        action: 'open_page',
                        data: JSON.stringify({ sessionId: 'session-android' }),
                    },
                },
                trigger: null,
            },
        })).toBe('session-android');
    });

    it('falls back to request.trigger.payload on iOS DooPush APNs where content.data is null', () => {
        expect(getExpoNotificationSessionId({
            request: {
                identifier: 'apns-1',
                content: {
                    data: null,
                },
                trigger: {
                    type: 'push',
                    class: 'UNPushNotificationTrigger',
                    payload: {
                        aps: {
                            alert: { title: 'Claude', body: 'Task finished' },
                            sound: 'default',
                        },
                        action: 'open_page',
                        push_log_id: '42',
                        data: JSON.stringify({ sessionId: 'session-ios-apns' }),
                    },
                },
            },
        })).toBe('session-ios-apns');
    });

    it('falls back to request.trigger.payload when content.data is an empty object', () => {
        expect(getExpoNotificationSessionId({
            request: {
                content: { data: {} },
                trigger: {
                    type: 'push',
                    payload: {
                        data: JSON.stringify({ sessionId: 'session-ios-fallback' }),
                    },
                },
            },
        })).toBe('session-ios-fallback');
    });
});

describe('getNotificationNoticeId and shouldBypassNotificationMute', () => {
    it('reads noticeId and bypassMute from Expo and DooPush payloads', () => {
        expect(getNotificationNoticeId({ noticeId: 'notice-1', type: 'inbox_notice' })).toBe('notice-1');
        expect(shouldBypassNotificationMute({ noticeId: 'notice-1', type: 'inbox_notice' })).toBe(true);

        const dooPayload = {
            action: 'open_page',
            data: JSON.stringify({
                type: 'inbox_notice',
                noticeId: 'notice-2',
                sessionId: 'session-9',
                bypassMute: true,
            }),
        };
        expect(getNotificationNoticeId(dooPayload)).toBe('notice-2');
        expect(getNotificationSessionId(dooPayload)).toBe('session-9');
        expect(shouldBypassNotificationMute(dooPayload)).toBe(true);
    });

    it('reads noticeId and bypassMute from iOS APNs trigger.payload fallback', () => {
        const iosNotification = {
            request: {
                content: { data: null },
                trigger: {
                    type: 'push',
                    payload: {
                        action: 'open_page',
                        data: JSON.stringify({
                            type: 'inbox_notice',
                            noticeId: 'notice-ios-1',
                            bypassMute: true,
                        }),
                    },
                },
            },
        };
        expect(getExpoNotificationNoticeId(iosNotification)).toBe('notice-ios-1');
        expect(shouldBypassExpoNotificationMute(iosNotification)).toBe(true);
    });

    it('returns false for ordinary session notifications', () => {
        expect(getNotificationNoticeId({ sessionId: 'session-1', type: 'ready' })).toBeNull();
        expect(shouldBypassNotificationMute({ sessionId: 'session-1', type: 'ready' })).toBe(false);
        expect(shouldBypassNotificationMute(null)).toBe(false);
    });
});
