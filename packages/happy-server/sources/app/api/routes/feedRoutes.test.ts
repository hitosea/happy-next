import fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fastify } from '../types';

const { feedGetMock, feedPostMock, inTxMock, updateManyMock, deleteManyMock } = vi.hoisted(() => ({
    feedGetMock: vi.fn(),
    feedPostMock: vi.fn(),
    inTxMock: vi.fn(),
    updateManyMock: vi.fn(),
    deleteManyMock: vi.fn(),
}));

vi.mock('@/storage/db', () => ({
    db: {
        userFeedItem: {
            updateMany: updateManyMock,
            deleteMany: deleteManyMock,
        },
    },
}));
vi.mock('@/storage/inTx', () => ({
    inTx: inTxMock,
}));
vi.mock('@/app/feed/feedGet', () => ({
    feedGet: feedGetMock,
}));
vi.mock('@/app/feed/feedPost', () => ({
    feedPost: feedPostMock,
}));

import { feedRoutes } from './feedRoutes';

describe('POST /v1/feed/notice', () => {
    let app: ReturnType<typeof fastify>;

    beforeEach(async () => {
        feedGetMock.mockReset();
        feedPostMock.mockReset();
        inTxMock.mockReset();
        updateManyMock.mockReset();
        deleteManyMock.mockReset();
        inTxMock.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({ __tx: true }));

        app = fastify();
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        app.decorate('authenticate', async (request: any) => {
            request.userId = 'account-1';
        });
        feedRoutes(app as unknown as Fastify);
        await app.ready();
    });

    afterEach(async () => {
        await app.close();
    });

    it('creates a notice feed item with badge=true by default and returns it', async () => {
        const createdItem = {
            id: 'feed-1',
            userId: 'account-1',
            repeatKey: null,
            body: { kind: 'notice', title: 'Deploy Failed', text: 'Migration rolled back.' },
            badge: true,
            meta: {
                source: 'cli',
                sessionId: 'sess-1',
                sessionName: 'Backend Ops',
                urgency: 'urgent',
                notifyDesktop: true,
                links: [{ label: 'Open session', url: '/session/sess-1' }],
            },
            cursor: '0-12',
            createdAt: 1700000000000,
        };
        feedPostMock.mockResolvedValue(createdItem);

        const response = await app.inject({
            method: 'POST',
            url: '/v1/feed/notice',
            payload: {
                title: '  Deploy Failed  ',
                text: '  Migration rolled back.  ',
                meta: {
                    source: 'cli',
                    sessionId: 'sess-1',
                    sessionName: 'Backend Ops',
                    urgency: 'urgent',
                    notifyDesktop: true,
                    links: [{ label: 'Open session', url: '/session/sess-1' }],
                },
            },
        });

        expect(response.statusCode).toBe(200);
        expect(feedPostMock).toHaveBeenCalledWith(
            { __tx: true },
            expect.objectContaining({ uid: 'account-1' }),
            { kind: 'notice', title: 'Deploy Failed', text: 'Migration rolled back.' },
            null,
            true,
            {
                source: 'cli',
                sessionId: 'sess-1',
                sessionName: 'Backend Ops',
                urgency: 'urgent',
                notifyDesktop: true,
                links: [{ label: 'Open session', url: '/session/sess-1' }],
            },
        );
        expect(response.json()).toEqual({
            item: {
                id: 'feed-1',
                body: { kind: 'notice', title: 'Deploy Failed', text: 'Migration rolled back.' },
                repeatKey: null,
                badge: true,
                meta: createdItem.meta,
                cursor: '0-12',
                createdAt: 1700000000000,
            },
        });
    });

    it('rejects external or protocol-relative link URLs', async () => {
        const resExternal = await app.inject({
            method: 'POST',
            url: '/v1/feed/notice',
            payload: {
                title: 'Alert',
                text: 'Body',
                meta: {
                    links: [{ label: 'Bad', url: 'https://evil.example' }],
                },
            },
        });
        expect(resExternal.statusCode).toBe(400);

        const resProtocolRelative = await app.inject({
            method: 'POST',
            url: '/v1/feed/notice',
            payload: {
                title: 'Alert',
                text: 'Body',
                meta: {
                    links: [{ label: 'Bad', url: '//evil.example/session/1' }],
                },
            },
        });
        expect(resProtocolRelative.statusCode).toBe(400);
        expect(feedPostMock).not.toHaveBeenCalled();
    });

    it('rejects empty title or text after trimming', async () => {
        const response = await app.inject({
            method: 'POST',
            url: '/v1/feed/notice',
            payload: {
                title: '   ',
                text: 'Hello',
            },
        });
        expect(response.statusCode).toBe(400);
        expect(feedPostMock).not.toHaveBeenCalled();
    });

    it('marks a feed item as read via PATCH /v1/feed/:id/read', async () => {
        updateManyMock.mockResolvedValue({ count: 1 });

        const response = await app.inject({
            method: 'PATCH',
            url: '/v1/feed/feed-1/read',
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true });
        expect(updateManyMock).toHaveBeenCalledWith({
            where: {
                id: 'feed-1',
                userId: 'account-1',
            },
            data: { badge: false },
        });
    });

    it('marks a feed item as unread via PATCH /v1/feed/:id/unread', async () => {
        updateManyMock.mockResolvedValue({ count: 1 });

        const response = await app.inject({
            method: 'PATCH',
            url: '/v1/feed/feed-1/unread',
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true });
        expect(updateManyMock).toHaveBeenCalledWith({
            where: {
                id: 'feed-1',
                userId: 'account-1',
            },
            data: { badge: true },
        });
    });
});
