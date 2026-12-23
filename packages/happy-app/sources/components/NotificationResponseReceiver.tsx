import * as React from 'react';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { usePathname, useRootNavigationState, useRouter } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { configureDooPushIfSupported } from '@/sync/doopush';
import {
    createNotificationNavigationTracker,
    extractDooPushNotificationTarget,
    extractExpoNotificationTarget,
    isViewingNotice,
    isViewingSessionChat,
    type NotificationNavigationTarget,
} from '@/utils/notificationRouting';

function clearLastExpoNotificationResponse(): void {
    try {
        if (typeof Notifications.clearLastNotificationResponse === 'function') {
            Notifications.clearLastNotificationResponse();
        } else if (typeof Notifications.clearLastNotificationResponseAsync === 'function') {
            void Notifications.clearLastNotificationResponseAsync();
        }
    } catch {
        // Ignore when unavailable on the current platform/runtime.
    }
}

/**
 * Listens for push/local notification taps on iOS and Android and routes the user to `/session/[id]`.
 *
 * - Waits for both root navigation readiness (`useRootNavigationState()?.key`) and authentication
 *   before navigating, queuing cold-start taps deterministically without arbitrary timers.
 * - On iOS, relies strictly on `expo-notifications` (`DEFAULT_ACTION_IDENTIFIER`) and extracts
 *   APNs payloads from `content.data ?? trigger.payload`. Does NOT subscribe to DooPush's iOS
 *   `onNotificationClick`, which also fires on swipe-dismiss and background quick-action buttons.
 * - On Android, subscribes to both `expo-notifications` (FCM `FLUTTER_NOTIFICATION_CLICK` &
 *   foreground scheduled notifications) and `DooPush` native click/open events (Huawei/Honor/
 *   Xiaomi/OPPO/vivo/Meizu `DooPushNotificationClickActivity` & vendor receivers), then ensures
 *   `DooPush.configure()` runs so cold-start OEM clicks buffered in native memory are flushed.
 */
export const NotificationResponseReceiver = React.memo(() => {
    const { isAuthenticated } = useAuth();
    const router = useRouter();
    const navigateToSession = useNavigateToSession();
    const pathname = usePathname();
    const navigationReady = !!useRootNavigationState()?.key;

    const pathnameRef = React.useRef(pathname);
    pathnameRef.current = pathname;

    const trackerRef = React.useRef(createNotificationNavigationTracker());
    const [pendingTarget, setPendingTarget] = React.useState<NotificationNavigationTarget | null>(null);

    const enqueueTarget = React.useCallback((target: NotificationNavigationTarget | null): boolean => {
        if (!target) {
            return false;
        }
        const claimKey = target.kind === 'notice'
            ? `notice:${target.noticeId}`
            : `session:${target.sessionId}`;
        if (!trackerRef.current.claim(claimKey, target.dedupeId)) {
            return false;
        }
        setPendingTarget(target);
        return true;
    }, []);

    React.useEffect(() => {
        if (Platform.OS === 'web') {
            return;
        }

        let cancelled = false;

        const handleExpoResponse = (
            response: Notifications.NotificationResponse | null,
            shouldClearLastResponse = false,
        ) => {
            const target = extractExpoNotificationTarget(
                response,
                Notifications.DEFAULT_ACTION_IDENTIFIER,
            );
            if (target) {
                enqueueTarget(target);
                if (shouldClearLastResponse) {
                    clearLastExpoNotificationResponse();
                }
            }
        };

        const expoSub = Notifications.addNotificationResponseReceivedListener((response) => {
            handleExpoResponse(response, true);
        });

        void Notifications.getLastNotificationResponseAsync()
            .then((lastResponse) => {
                if (!cancelled) {
                    handleExpoResponse(lastResponse, true);
                }
            })
            .catch(() => {});

        const dooSubs: Array<{ remove(): void }> = [];
        if (Platform.OS === 'android' && requireOptionalNativeModule('DooPushReactNativeSDK')) {
            void import('doopush-react-native-sdk')
                .then(async ({ DooPush }) => {
                    if (cancelled) {
                        return;
                    }
                    const handleDooPushTap = (msg: {
                        messageId?: string;
                        pushLogId?: string;
                        dedupKey?: string;
                        data?: Record<string, unknown>;
                    }) => {
                        enqueueTarget(extractDooPushNotificationTarget(msg));
                    };

                    if (typeof DooPush.addNotificationClickListener === 'function') {
                        dooSubs.push(DooPush.addNotificationClickListener(handleDooPushTap));
                    }
                    if (typeof DooPush.addNotificationOpenListener === 'function') {
                        dooSubs.push(DooPush.addNotificationOpenListener(handleDooPushTap));
                    }

                    await configureDooPushIfSupported();
                })
                .catch(() => {});
        }

        return () => {
            cancelled = true;
            expoSub.remove();
            for (const sub of dooSubs) {
                sub.remove();
            }
        };
    }, [enqueueTarget]);

    React.useEffect(() => {
        if (!pendingTarget || !navigationReady || !isAuthenticated) {
            return;
        }

        const target = pendingTarget;
        setPendingTarget(null);

        if (target.kind === 'notice') {
            if (!isViewingNotice(pathnameRef.current, target.noticeId)) {
                router.push(`/inbox/notice/${encodeURIComponent(target.noticeId)}`);
            }
            return;
        }

        if (!isViewingSessionChat(pathnameRef.current, target.sessionId)) {
            navigateToSession(target.sessionId);
        }
    }, [pendingTarget, navigationReady, isAuthenticated, navigateToSession, router]);

    return null;
});
