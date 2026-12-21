import { describe, expect, it } from 'vitest';
import { getExpoNotificationSessionId, getNotificationSessionId } from './notificationData';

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
