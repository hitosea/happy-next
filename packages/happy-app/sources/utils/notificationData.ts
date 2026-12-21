function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function readSessionId(value: unknown): string | null {
    const record = asRecord(value);
    const sessionId = record?.sessionId ?? record?.push_data_sessionId;
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

function readNestedSessionId(nested: unknown): string | null {
    if (typeof nested !== 'string') {
        return readSessionId(nested);
    }

    try {
        return readSessionId(JSON.parse(nested));
    } catch {
        return null;
    }
}

export function getNotificationSessionId(data: unknown): string | null {
    const directSessionId = readSessionId(data);
    if (directSessionId) {
        return directSessionId;
    }

    const record = asRecord(data);
    if (!record) {
        return null;
    }

    return (
        readNestedSessionId(record.data)
        ?? readNestedSessionId(record.push_data_data)
        ?? readNestedSessionId(record.body)
    );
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
