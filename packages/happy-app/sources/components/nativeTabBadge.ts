import type { SessionScopeDot } from '@/components/sessionListScope';
import { getSessionScopeDotColor } from '@/components/sessionScopeDotColor';
import { getScheduledTaskDotColor, type ScheduledTaskDot } from '@/utils/scheduledTaskDot';

/** Single space tells react-native-bottom-tabs (iOS & Android) to draw a static dot badge. */
export const NATIVE_STATIC_DOT_BADGE = ' ';

export interface NativeTabBadgeProps {
    badge?: string;
    badgeBackgroundColor?: string;
    badgeTextColor?: string;
}

export function getInboxTabBadge(
    friendRequestCount: number,
    inboxHasContent: boolean,
    badgeColor: string = '#FF3B30',
): NativeTabBadgeProps {
    if (friendRequestCount > 0) {
        return {
            badge: friendRequestCount > 99 ? '99+' : String(friendRequestCount),
            badgeBackgroundColor: badgeColor,
            badgeTextColor: '#FFFFFF',
        };
    }
    if (inboxHasContent) {
        return {
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: badgeColor,
        };
    }
    return {};
}

export function getSessionsTabBadge(dot: SessionScopeDot): NativeTabBadgeProps {
    if (dot === 'none') {
        return {};
    }
    return {
        badge: NATIVE_STATIC_DOT_BADGE,
        badgeBackgroundColor: getSessionScopeDotColor(dot),
    };
}

export function getWorkspaceTabBadge(dot: ScheduledTaskDot): NativeTabBadgeProps {
    if (dot === 'none') {
        return {};
    }
    return {
        badge: NATIVE_STATIC_DOT_BADGE,
        badgeBackgroundColor: getScheduledTaskDotColor(dot),
    };
}
