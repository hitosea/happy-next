function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function parseNestedRecord(nested: unknown): Record<string, unknown> | null {
    if (typeof nested !== 'string') {
        return asRecord(nested);
    }

    try {
        return asRecord(JSON.parse(nested));
    } catch {
        return null;
    }
}

export function getNotificationPayload(data: unknown): Record<string, unknown> | null {
    const direct = asRecord(data);
    if (!direct) {
        return null;
    }

    const merged: Record<string, unknown> = { ...direct };
    for (const candidate of [direct.body, direct.push_data_data, direct.data]) {
        const parsed = parseNestedRecord(candidate);
        if (parsed) {
            Object.assign(merged, parsed);
        }
    }
    return merged;
}

function readStringField(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
    if (!record) {
        return null;
    }
    for (const key of keys) {
        const value = record[key];
        if (typeof value === 'string' && value.length > 0) {
            return value;
        }
    }
    return null;
}

export function getNotificationSessionId(data: unknown): string | null {
    return readStringField(getNotificationPayload(data), ['sessionId', 'push_data_sessionId']);
}

export function getNotificationNoticeId(data: unknown): string | null {
    return readStringField(getNotificationPayload(data), ['noticeId', 'push_data_noticeId']);
}

export function shouldBypassNotificationMute(data: unknown): boolean {
    const payload = getNotificationPayload(data);
    if (!payload) {
        return false;
    }
    const bypass = payload.bypassMute ?? payload.push_data_bypassMute;
    const type = payload.type ?? payload.push_data_type;
    return bypass === true || bypass === 'true' || type === 'inbox_notice';
}

export interface ExpoNotificationLike {
    request?: {
        identifier?: string | null;
        content?: {
            data?: unknown;
        } | null;
        trigger?: unknown;
    } | null;
}

/**
 * Extracts `sessionId` from an `expo-notifications` Notification object across iOS and Android.
 *
 * On iOS (`EXNotificationSerializer.m`), `request.content.data` only reads `userInfo["body"]`
 * (an Expo Push Service convention), returning `null` for direct APNs providers such as DooPush
 * that place custom fields at the root of APNs `userInfo`. The full raw APNs `userInfo` dictionary
 * is exposed on `request.trigger.payload`, so we fall back to `trigger.payload` when `content.data`
 * has no sessionId.
 */
export function getExpoNotificationSessionId(
    notification: ExpoNotificationLike | null | undefined,
): string | null {
    const fromContentData = getNotificationSessionId(notification?.request?.content?.data);
    if (fromContentData) {
        return fromContentData;
    }

    const triggerPayload = asRecord(notification?.request?.trigger)?.payload;
    return getNotificationSessionId(triggerPayload);
}

export function getExpoNotificationNoticeId(
    notification: ExpoNotificationLike | null | undefined,
): string | null {
    const fromContentData = getNotificationNoticeId(notification?.request?.content?.data);
    if (fromContentData) {
        return fromContentData;
    }

    const triggerPayload = asRecord(notification?.request?.trigger)?.payload;
    return getNotificationNoticeId(triggerPayload);
}

export function shouldBypassExpoNotificationMute(
    notification: ExpoNotificationLike | null | undefined,
): boolean {
    if (shouldBypassNotificationMute(notification?.request?.content?.data)) {
        return true;
    }

    const triggerPayload = asRecord(notification?.request?.trigger)?.payload;
    return shouldBypassNotificationMute(triggerPayload);
}
