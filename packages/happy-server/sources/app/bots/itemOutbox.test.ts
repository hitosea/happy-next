import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { findManyMock } = vi.hoisted(() => ({
    findManyMock: vi.fn(),
}));

vi.mock('@/storage/files', () => ({
    getPublicUrl: vi.fn((p: string) => p),
}));

vi.mock('@/storage/db', () => ({
    db: {
        accountPushToken: {
            findMany: findManyMock,
        },
    },
}));

import { BOT_ASK_PUSH_CATEGORY, sendBotPushNotification } from './itemOutbox';

describe('sendBotPushNotification', () => {
    const fetchMock = vi.fn();
    const origEnv = { ...process.env };

    beforeEach(() => {
        findManyMock.mockReset();
        fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        process.env.DOOPUSH_APP_ID = 'app-123';
        process.env.DOOPUSH_APP_SECRET = 'secret-456';
        process.env.DOOPUSH_BASE_URL = 'https://doopush.example.com/api/v1';
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        process.env = { ...origEnv };
    });

    it('attaches happy.bot_ask category, askEventId, and homeSessionId for bot_ask pushes', async () => {
        findManyMock.mockResolvedValue([
            { token: 'ExponentPushToken[abc]', provider: 'expo' },
            { token: 'doopush-dev-1', provider: 'doopush' },
        ]);

        await sendBotPushNotification({
            accountId: 'acc-1',
            botId: 'bot-1',
            itemId: 'item-1',
            askEventId: 'ev-9',
            sessionId: 'sess-linked',
            homeSessionId: 'sess-home',
            title: '**Release Bot** Needs Decision',
            body: 'Should we deploy `v2.1` to **prod**?',
            kind: 'bot_ask',
        });

        expect(fetchMock).toHaveBeenCalledTimes(2);

        const expoCall = fetchMock.mock.calls.find(([url]) => String(url).includes('exp.host'));
        expect(expoCall).toBeDefined();
        const expoBody = JSON.parse(String(expoCall?.[1]?.body));
        expect(expoBody[0]).toMatchObject({
            to: 'ExponentPushToken[abc]',
            title: 'Release Bot Needs Decision',
            body: 'Should we deploy v2.1 to prod?',
            categoryId: BOT_ASK_PUSH_CATEGORY,
            data: {
                type: 'bot_ask',
                botId: 'bot-1',
                itemId: 'item-1',
                askEventId: 'ev-9',
                sessionId: 'sess-linked',
                homeSessionId: 'sess-home',
            },
        });

        const dooCall = fetchMock.mock.calls.find(([url]) => String(url).includes('doopush.example.com'));
        expect(dooCall).toBeDefined();
        const dooBody = JSON.parse(String(dooCall?.[1]?.body));
        expect(dooBody.payload.apns).toEqual({ category: BOT_ASK_PUSH_CATEGORY });
        expect(JSON.parse(dooBody.payload.data)).toMatchObject({
            type: 'bot_ask',
            botId: 'bot-1',
            itemId: 'item-1',
            askEventId: 'ev-9',
            homeSessionId: 'sess-home',
        });
    });

    it('omits happy.bot_ask category for circuit-breaker alerts', async () => {
        findManyMock.mockResolvedValue([
            { token: 'doopush-dev-1', provider: 'doopush' },
        ]);

        await sendBotPushNotification({
            accountId: 'acc-1',
            botId: 'bot-1',
            sessionId: 'sess-managed',
            homeSessionId: 'sess-home',
            title: 'Bot Paused',
            body: 'Reached 6 consecutive auto-turns.',
            kind: 'bot_circuit_breaker',
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const dooBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
        expect(dooBody.payload.apns).toBeUndefined();
    });
});
