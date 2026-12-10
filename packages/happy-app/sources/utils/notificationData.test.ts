import { describe, expect, it } from 'vitest';
import { getNotificationSessionId, parseNotificationRoute } from './notificationData';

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

    it('accepts object data and ignores malformed values', () => {
        expect(getNotificationSessionId({ data: { sessionId: 'session-3' } })).toBe('session-3');
        expect(getNotificationSessionId({ data: '{invalid' })).toBeNull();
        expect(getNotificationSessionId(null)).toBeNull();
    });

    it('parses Bot ask / circuit-breaker payloads and prefers homeSessionId for bot_ask', () => {
        const botAskPayload = {
            action: 'open_page',
            data: JSON.stringify({
                type: 'bot_ask',
                botId: 'bot-1',
                itemId: 'item-9',
                askEventId: 'ev-42',
                sessionId: 'linked-sess',
                homeSessionId: 'home-sess',
            }),
        };

        expect(parseNotificationRoute(botAskPayload)).toEqual({
            type: 'bot_ask',
            botId: 'bot-1',
            itemId: 'item-9',
            askEventId: 'ev-42',
            sessionId: 'linked-sess',
            homeSessionId: 'home-sess',
        });
        expect(getNotificationSessionId(botAskPayload)).toBe('home-sess');

        const circuitPayload = {
            type: 'bot_circuit_breaker',
            botId: 'bot-1',
            sessionId: 'managed-sess',
            homeSessionId: 'home-sess',
        };
        expect(getNotificationSessionId(circuitPayload)).toBe('managed-sess');
    });
});
