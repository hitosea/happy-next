function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function readStringField(record: Record<string, unknown> | null, key: string): string | null {
    const value = record?.[key];
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function unwrapNotificationPayload(data: unknown): Record<string, unknown> | null {
    const root = asRecord(data);
    if (!root) {
        return null;
    }

    const nested = root.data;
    if (typeof nested === 'string') {
        try {
            const parsed = asRecord(JSON.parse(nested));
            if (parsed) {
                return { ...root, ...parsed };
            }
        } catch {
            return root;
        }
    } else {
        const nestedRecord = asRecord(nested);
        if (nestedRecord) {
            return { ...root, ...nestedRecord };
        }
    }

    return root;
}

export interface NotificationRouteTarget {
    type: string | null;
    sessionId: string | null;
    homeSessionId: string | null;
    botId: string | null;
    itemId: string | null;
    askEventId: string | null;
}

/**
 * Extracts structured navigation metadata from Expo, DooPush (JSON string `data`),
 * or local notification payloads — including Phase 3 Bot push payloads
 * (`bot_ask`, `bot_circuit_breaker`, `bot_alert`).
 */
export function parseNotificationRoute(data: unknown): NotificationRouteTarget {
    const payload = unwrapNotificationPayload(data);
    return {
        type: readStringField(payload, 'type'),
        sessionId: readStringField(payload, 'sessionId'),
        homeSessionId: readStringField(payload, 'homeSessionId'),
        botId: readStringField(payload, 'botId'),
        itemId: readStringField(payload, 'itemId'),
        askEventId: readStringField(payload, 'askEventId'),
    };
}

export function getNotificationSessionId(data: unknown): string | null {
    const route = parseNotificationRoute(data);
    if (route.type === 'bot_ask') {
        return route.homeSessionId ?? route.sessionId;
    }
    return route.sessionId ?? route.homeSessionId;
}
