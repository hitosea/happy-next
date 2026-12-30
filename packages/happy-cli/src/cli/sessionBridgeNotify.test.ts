import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPlatformSessionBridgeActions } from './sessionBridgeActions';
import type { SessionBridgeActionHandler } from './sessionBridge';

describe('sessionBridge notify.send action', () => {
    let actions: Map<string, SessionBridgeActionHandler>;
    let sendInboxNotice: ReturnType<typeof vi.fn>;
    let isNotificationsMuted: ReturnType<typeof vi.fn>;
    let mockClient: any;

    beforeEach(() => {
        actions = new Map();
        registerPlatformSessionBridgeActions(actions);
        sendInboxNotice = vi.fn().mockResolvedValue({
            noticeId: 'notice-1',
            sessionId: 'sess-1',
            title: 'Deploy Alert',
            message: 'Migration failed',
            urgency: 'urgent',
            pushSent: true,
            createdAt: 1700000000000,
        });
        isNotificationsMuted = vi.fn().mockReturnValue(true);
        mockClient = {
            sessionId: 'sess-1',
            getMetadataSnapshot: () => ({
                flavor: 'claude',
                machineId: 'machine-1',
                path: '/repo',
                notificationsMuted: true,
            }),
            isNotificationsMuted,
            sendInboxNotice,
            orchestratorGetContext: vi.fn().mockRejectedValue(new Error('offline')),
        };
    });

    it('forwards notify.send with normalized urgent/text aliases to client.sendInboxNotice', async () => {
        const handler = actions.get('notify.send');
        expect(handler).toBeDefined();

        const res = await handler!(
            { title: 'Deploy Alert', text: 'Migration failed', urgent: true, push: true },
            { client: mockClient, signal: new AbortController().signal },
        );

        expect(sendInboxNotice).toHaveBeenCalledWith({
            title: 'Deploy Alert',
            message: 'Migration failed',
            urgency: 'urgent',
            repeatKey: undefined,
            push: true,
        });
        expect(res).toMatchObject({ noticeId: 'notice-1', urgency: 'urgent', pushSent: true });
    });

    it('forwards optional message anchor fields to client.sendInboxNotice', async () => {
        const handler = actions.get('notify.send')!;
        await handler(
            {
                title: 'Review',
                message: 'Check this reply',
                messageId: 'msg-88',
                messageSeq: 88,
                messageLocalId: 'local-88',
            },
            { client: mockClient, signal: new AbortController().signal },
        );

        expect(sendInboxNotice).toHaveBeenCalledWith({
            title: 'Review',
            message: 'Check this reply',
            urgency: undefined,
            repeatKey: undefined,
            push: undefined,
            messageId: 'msg-88',
            messageSeq: 88,
            messageLocalId: 'local-88',
        });
    });

    it('surfaces notify_rate_limited as HTTP 429 SessionBridgeActionError', async () => {
        const handler = actions.get('notify.send')!;
        sendInboxNotice.mockRejectedValueOnce(Object.assign(
            new Error('Notification rate limit exceeded'),
            { code: 'notify_rate_limited', details: { retryAfterSeconds: 120 } },
        ));

        await expect(
            handler({ message: 'Too fast' }, { client: mockClient, signal: new AbortController().signal }),
        ).rejects.toMatchObject({
            code: 'notify_rate_limited',
            statusCode: 429,
            details: { retryAfterSeconds: 120 },
        });
    });

    it('exposes notificationsMuted in context action', async () => {
        const handler = actions.get('context')!;
        const ctx = await handler({}, { client: mockClient, signal: new AbortController().signal }) as any;
        expect(ctx.notificationsMuted).toBe(true);
    });
});
