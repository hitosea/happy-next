import {
    getExpoNotificationNoticeId,
    getExpoNotificationSessionId,
    getNotificationNoticeId,
    getNotificationSessionId,
    type ExpoNotificationLike,
} from './notificationData';

const DEDUPE_ID_TTL_MS = 60_000;
const CROSS_SOURCE_FINGERPRINT_WINDOW_MS = 1_500;
const STATIC_SESSION_SEGMENTS = new Set(['recent', 'claude', 'history']);

export interface ExpoNotificationResponseLike {
    actionIdentifier?: string | null;
    notification?: ExpoNotificationLike | null;
}

export interface DooPushClickMessageLike {
    messageId?: string | null;
    pushLogId?: string | null;
    dedupKey?: string | null;
    data?: unknown;
}

export type NotificationNavigationTarget =
    | { kind: 'session'; sessionId: string; dedupeId: string | null }
    | { kind: 'notice'; noticeId: string; dedupeId: string | null };

export interface NotificationNavigationTracker {
    claim(sessionId: string, dedupeId?: string | null, now?: number): boolean;
    reset(): void;
}

export function createNotificationNavigationTracker(options?: {
    idTtlMs?: number;
    fingerprintWindowMs?: number;
}): NotificationNavigationTracker {
    const idTtlMs = options?.idTtlMs ?? DEDUPE_ID_TTL_MS;
    const fingerprintWindowMs = options?.fingerprintWindowMs ?? CROSS_SOURCE_FINGERPRINT_WINDOW_MS;
    const handledIds = new Map<string, number>();
    const lastClaimedBySession = new Map<string, number>();

    return {
        claim(sessionId: string, dedupeId?: string | null, now = Date.now()): boolean {
            if (!sessionId) {
                return false;
            }

            for (const [id, at] of handledIds) {
                if (now - at > idTtlMs) {
                    handledIds.delete(id);
                }
            }
            for (const [sid, at] of lastClaimedBySession) {
                if (now - at > idTtlMs) {
                    lastClaimedBySession.delete(sid);
                }
            }

            if (dedupeId && handledIds.has(dedupeId)) {
                return false;
            }

            const lastSessionClaimAt = lastClaimedBySession.get(sessionId);
            if (lastSessionClaimAt !== undefined && now - lastSessionClaimAt < fingerprintWindowMs) {
                if (dedupeId) {
                    handledIds.set(dedupeId, now);
                }
                return false;
            }

            if (dedupeId) {
                handledIds.set(dedupeId, now);
            }
            lastClaimedBySession.set(sessionId, now);
            return true;
        },
        reset(): void {
            handledIds.clear();
            lastClaimedBySession.clear();
        },
    };
}

export function extractExpoNotificationTarget(
    response: ExpoNotificationResponseLike | null | undefined,
    defaultActionIdentifier: string,
): NotificationNavigationTarget | null {
    if (!response || response.actionIdentifier !== defaultActionIdentifier) {
        return null;
    }

    const noticeId = getExpoNotificationNoticeId(response.notification);
    const sessionId = noticeId ? null : getExpoNotificationSessionId(response.notification);
    if (!noticeId && !sessionId) {
        return null;
    }

    const requestId = response.notification?.request?.identifier;
    const dedupeId = requestId
        ? `expo:${requestId}:${response.actionIdentifier}`
        : null;

    if (noticeId) {
        return { kind: 'notice', noticeId, dedupeId };
    }
    return { kind: 'session', sessionId: sessionId!, dedupeId };
}

export function extractDooPushNotificationTarget(
    message: DooPushClickMessageLike | null | undefined,
): NotificationNavigationTarget | null {
    if (!message) {
        return null;
    }

    const source = message.data ?? message;
    const noticeId = getNotificationNoticeId(source);
    const sessionId = noticeId ? null : getNotificationSessionId(source);
    if (!noticeId && !sessionId) {
        return null;
    }

    const rawId = message.messageId || message.pushLogId || message.dedupKey || null;
    const dedupeId = rawId ? `doopush:${rawId}` : null;
    if (noticeId) {
        return { kind: 'notice', noticeId, dedupeId };
    }
    return { kind: 'session', sessionId: sessionId!, dedupeId };
}

export function getNoticeIdFromPath(pathname: string | null | undefined): string | null {
    if (!pathname) {
        return null;
    }
    const match = pathname.match(/\/inbox\/notice\/([^/?#]+)/);
    if (!match) {
        return null;
    }
    try {
        const candidate = decodeURIComponent(match[1]);
        return candidate || null;
    } catch {
        return null;
    }
}

export function isViewingNotice(
    pathname: string | null | undefined,
    noticeId: string,
): boolean {
    if (!pathname || !noticeId) {
        return false;
    }
    const cleanPath = pathname.split(/[?#]/)[0]?.replace(/\/+$/, '') ?? '';
    const match = cleanPath.match(/^\/inbox\/notice\/([^/]+)$/);
    if (!match) {
        return false;
    }
    try {
        return decodeURIComponent(match[1]) === noticeId;
    } catch {
        return false;
    }
}

export function getSessionIdFromPath(pathname: string | null | undefined): string | null {
    if (!pathname) {
        return null;
    }
    const match = pathname.match(/\/session\/([^/?#]+)/);
    if (!match) {
        return null;
    }

    try {
        const candidate = decodeURIComponent(match[1]);
        // Static routes under /session are not actual conversation pages.
        if (!candidate || STATIC_SESSION_SEGMENTS.has(candidate)) {
            return null;
        }
        return candidate;
    } catch {
        return null;
    }
}

/**
 * Returns true only when the active route is the session's main conversation page (`/session/[id]`),
 * not a sub-page like `/session/[id]/info` or `/session/[id]/files`.
 */
export function isViewingSessionChat(
    pathname: string | null | undefined,
    sessionId: string,
): boolean {
    if (!pathname || !sessionId) {
        return false;
    }
    const cleanPath = pathname.split(/[?#]/)[0]?.replace(/\/+$/, '') ?? '';
    const match = cleanPath.match(/^\/session\/([^/]+)$/);
    if (!match) {
        return false;
    }

    try {
        const candidate = decodeURIComponent(match[1]);
        if (!candidate || STATIC_SESSION_SEGMENTS.has(candidate)) {
            return false;
        }
        return candidate === sessionId;
    } catch {
        return false;
    }
}
