import fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fastify } from '../types';

const { feedGetMock, feedPostMock, inTxMock, findFirstMock, updateManyMock, deleteManyMock, allocateUserSeqMock, emitUpdateMock } = vi.hoisted(() => ({
    feedGetMock: vi.fn(),
    feedPostMock: vi.fn(),
    inTxMock: vi.fn(),
    findFirstMock: vi.fn(),
    updateManyMock: vi.fn(),
    deleteManyMock: vi.fn(),
    allocateUserSeqMock: vi.fn(),
    emitUpdateMock: vi.fn(),
}));

vi.mock('@/storage/db', () => ({
    db: {
        userFeedItem: {
            findFirst: findFirstMock,
            updateMany: updateManyMock,
            deleteMany: deleteManyMock,
        },
    },
}));
vi.mock('@/storage/inTx', () => ({
    inTx: inTxMock,
}));
vi.mock('@/storage/seq', () => ({
    allocateUserSeq: allocateUserSeqMock,
}));
vi.mock('@/storage/files', () => ({
    getPublicUrl: (path: string) => path,
}));
vi.mock('@/app/events/eventRouter', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/app/events/eventRouter')>();
    return {
        ...actual,
        eventRouter: {
            ...actual.eventRouter,
            emitUpdate: emitUpdateMock,
        },
    };
});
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
        findFirstMock.mockReset();
        updateManyMock.mockReset();
        deleteManyMock.mockReset();
        allocateUserSeqMock.mockReset();
        emitUpdateMock.mockReset();
        allocateUserSeqMock.mockResolvedValue(42);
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

    it('marks a feed item as read via PATCH /v1/feed/:id/read and broadcasts update-feed-post', async () => {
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
        expect(allocateUserSeqMock).toHaveBeenCalledWith('account-1');
        expect(emitUpdateMock).toHaveBeenCalledWith({
            userId: 'account-1',
            payload: expect.objectContaining({
                seq: 42,
                body: {
                    t: 'update-feed-post',
                    id: 'feed-1',
                    badge: false,
                },
            }),
            recipientFilter: { type: 'user-scoped-only' },
        });
    });

    it('marks a feed item as unread via PATCH /v1/feed/:id/unread and broadcasts update-feed-post', async () => {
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
        expect(emitUpdateMock).toHaveBeenCalledWith({
            userId: 'account-1',
            payload: expect.objectContaining({
                seq: 42,
                body: {
                    t: 'update-feed-post',
                    id: 'feed-1',
                    badge: true,
                },
            }),
            recipientFilter: { type: 'user-scoped-only' },
        });
    });

    it('deletes a feed item via DELETE /v1/feed/:id and broadcasts delete-feed-post', async () => {
        deleteManyMock.mockResolvedValue({ count: 1 });

        const response = await app.inject({
            method: 'DELETE',
            url: '/v1/feed/feed-1',
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true });
        expect(deleteManyMock).toHaveBeenCalledWith({
            where: {
                id: 'feed-1',
                userId: 'account-1',
            },
        });
        expect(emitUpdateMock).toHaveBeenCalledWith({
            userId: 'account-1',
            payload: expect.objectContaining({
                seq: 42,
                body: {
                    t: 'delete-feed-post',
                    id: 'feed-1',
                },
            }),
            recipientFilter: { type: 'user-scoped-only' },
        });
    });

    it('does not broadcast when update or delete matches no feed items', async () => {
        updateManyMock.mockResolvedValue({ count: 0 });
        deleteManyMock.mockResolvedValue({ count: 0 });

        const readRes = await app.inject({ method: 'PATCH', url: '/v1/feed/missing/read' });
        const delRes = await app.inject({ method: 'DELETE', url: '/v1/feed/missing' });

        expect(readRes.statusCode).toBe(200);
        expect(delRes.statusCode).toBe(200);
        expect(emitUpdateMock).not.toHaveBeenCalled();
    });

    it('passes optional kind and badge filters through GET /v1/feed', async () => {
        feedGetMock.mockResolvedValue({ items: [], hasMore: false });

        const response = await app.inject({
            method: 'GET',
            url: '/v1/feed?limit=25&kind=notice&badge=false&before=0-10',
        });

        expect(response.statusCode).toBe(200);
        expect(feedGetMock).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ uid: 'account-1' }),
            {
                cursor: { before: '0-10', after: undefined },
                limit: 25,
                kind: 'notice',
                badge: false,
            },
        );
    });

    it('marks all unread notices as read via PATCH /v1/feed/read-all and broadcasts mark-all-feed-read', async () => {
        updateManyMock.mockResolvedValue({ count: 3 });

        const response = await app.inject({
            method: 'PATCH',
            url: '/v1/feed/read-all',
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, count: 3 });
        expect(updateManyMock).toHaveBeenCalledWith({
            where: {
                userId: 'account-1',
                badge: true,
                body: { path: ['kind'], equals: 'notice' },
            },
            data: { badge: false },
        });
        expect(emitUpdateMock).toHaveBeenCalledWith({
            userId: 'account-1',
            payload: expect.objectContaining({
                seq: 42,
                body: { t: 'mark-all-feed-read' },
            }),
            recipientFilter: { type: 'user-scoped-only' },
        });
    });

    it('deletes all read notices via DELETE /v1/feed/read and broadcasts delete-read-feed', async () => {
        deleteManyMock.mockResolvedValue({ count: 5 });

        const response = await app.inject({
            method: 'DELETE',
            url: '/v1/feed/read',
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, count: 5 });
        expect(deleteManyMock).toHaveBeenCalledWith({
            where: {
                userId: 'account-1',
                badge: false,
                body: { path: ['kind'], equals: 'notice' },
            },
        });
        expect(emitUpdateMock).toHaveBeenCalledWith({
            userId: 'account-1',
            payload: expect.objectContaining({
                seq: 42,
                body: { t: 'delete-read-feed' },
            }),
            recipientFilter: { type: 'user-scoped-only' },
        });
    });

    it('does not broadcast when bulk read-all or delete-read affects zero items', async () => {
        updateManyMock.mockResolvedValue({ count: 0 });
        deleteManyMock.mockResolvedValue({ count: 0 });

        const readAllRes = await app.inject({ method: 'PATCH', url: '/v1/feed/read-all' });
        const delReadRes = await app.inject({ method: 'DELETE', url: '/v1/feed/read' });

        expect(readAllRes.statusCode).toBe(200);
        expect(readAllRes.json()).toEqual({ ok: true, count: 0 });
        expect(delReadRes.statusCode).toBe(200);
        expect(delReadRes.json()).toEqual({ ok: true, count: 0 });
        expect(emitUpdateMock).not.toHaveBeenCalled();
    });

    it('accepts message anchor fields in POST /v1/feed/notice meta', async () => {
        const createdItem = {
            id: 'feed-anchor-1',
            userId: 'account-1',
            repeatKey: null,
            body: { kind: 'notice', title: 'Review Ready', text: 'Please check article #4.' },
            badge: true,
            meta: {
                source: 'cli',
                sessionId: 'sess-1',
                messageId: 'msg-42',
                messageSeq: 42,
                messageLocalId: 'local-42',
            },
            cursor: '0-20',
            createdAt: 1700000000000,
        };
        feedPostMock.mockResolvedValue(createdItem);

        const response = await app.inject({
            method: 'POST',
            url: '/v1/feed/notice',
            payload: {
                title: 'Review Ready',
                text: 'Please check article #4.',
                meta: {
                    source: 'cli',
                    sessionId: 'sess-1',
                    messageId: 'msg-42',
                    messageSeq: 42,
                    messageLocalId: 'local-42',
                },
            },
        });

        expect(response.statusCode).toBe(200);
        expect(feedPostMock).toHaveBeenCalledWith(
            { __tx: true },
            expect.objectContaining({ uid: 'account-1' }),
            { kind: 'notice', title: 'Review Ready', text: 'Please check article #4.' },
            null,
            true,
            {
                source: 'cli',
                sessionId: 'sess-1',
                messageId: 'msg-42',
                messageSeq: 42,
                messageLocalId: 'local-42',
            },
        );
    });

    it('updates message anchor via PATCH /v1/feed/:id/anchor and broadcasts updated meta', async () => {
        findFirstMock.mockResolvedValue({
            id: 'feed-anchor-1',
            badge: true,
            body: { kind: 'notice', title: 'Review Ready', text: 'Body' },
            meta: {
                source: 'cli',
                sessionId: 'sess-1',
                messageId: 'msg-tool-10',
                messageSeq: 10,
                messageLocalId: 'local-10',
            },
        });
        updateManyMock.mockResolvedValue({ count: 1 });

        const response = await app.inject({
            method: 'PATCH',
            url: '/v1/feed/feed-anchor-1/anchor',
            payload: {
                messageId: 'msg-reply-12',
                messageSeq: 12,
                messageLocalId: 'local-12',
            },
        });

        const expectedMeta = {
            source: 'cli',
            sessionId: 'sess-1',
            messageId: 'msg-reply-12',
            messageSeq: 12,
            messageLocalId: 'local-12',
        };
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true, meta: expectedMeta });
        expect(updateManyMock).toHaveBeenCalledWith({
            where: { id: 'feed-anchor-1', userId: 'account-1' },
            data: { meta: expectedMeta },
        });
        expect(emitUpdateMock).toHaveBeenCalledWith({
            userId: 'account-1',
            payload: expect.objectContaining({
                seq: 42,
                body: {
                    t: 'update-feed-post',
                    id: 'feed-anchor-1',
                    badge: true,
                    meta: expectedMeta,
                },
            }),
            recipientFilter: { type: 'user-scoped-only' },
        });
    });

    it('returns 404 when PATCH /v1/feed/:id/anchor targets missing or non-notice item, and 400 on empty payload', async () => {
        findFirstMock.mockResolvedValueOnce(null);
        const missingRes = await app.inject({
            method: 'PATCH',
            url: '/v1/feed/missing-id/anchor',
            payload: { messageSeq: 5 },
        });
        expect(missingRes.statusCode).toBe(404);

        findFirstMock.mockResolvedValueOnce({
            id: 'friend-1',
            badge: true,
            body: { kind: 'friend_request', uid: 'u2' },
            meta: null,
        });
        const nonNoticeRes = await app.inject({
            method: 'PATCH',
            url: '/v1/feed/friend-1/anchor',
            payload: { messageSeq: 5 },
        });
        expect(nonNoticeRes.statusCode).toBe(404);

        const emptyRes = await app.inject({
            method: 'PATCH',
            url: '/v1/feed/feed-1/anchor',
            payload: {},
        });
        expect(emptyRes.statusCode).toBe(400);
        expect(emitUpdateMock).not.toHaveBeenCalled();
    });
});
