import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockGetConnections,
    mockEmitToSessionSubscribers,
    mockEmitEphemeralToSessionSubscribers,
    mockSessionFindFirst,
    mockMessageCreate,
    mockDeliveryIssueCreate,
    mockDeliveryIssueUpsert,
    mockEnsureSessionAwake,
    mockHasActiveCliConnection,
} = vi.hoisted(() => ({
    mockGetConnections: vi.fn(),
    mockEmitToSessionSubscribers: vi.fn(),
    mockEmitEphemeralToSessionSubscribers: vi.fn(async () => {}),
    mockSessionFindFirst: vi.fn(),
    mockMessageCreate: vi.fn(),
    mockDeliveryIssueCreate: vi.fn(),
    mockDeliveryIssueUpsert: vi.fn(),
    mockEnsureSessionAwake: vi.fn(),
    mockHasActiveCliConnection: vi.fn(),
}));

vi.mock('@/app/events/eventRouter', () => ({
    eventRouter: {
        getConnections: mockGetConnections,
        emitToSessionSubscribers: mockEmitToSessionSubscribers,
        emitEphemeralToSessionSubscribers: mockEmitEphemeralToSessionSubscribers,
    },
    buildNewMessageUpdate: vi.fn((msg: any, sid: string) => ({ body: { t: 'new-message', sid, message: msg } })),
    buildMessageDeliveryErrorEphemeral: vi.fn((sid: string, messageId: string, localId: string | null, reason: string) => ({
        type: 'message-delivery-error',
        sid,
        messageId,
        localId,
        reason,
    })),
}));

vi.mock('@/app/session/sessionWakeService', () => ({
    ensureSessionAwake: mockEnsureSessionAwake,
    hasActiveCliConnection: mockHasActiveCliConnection,
}));

vi.mock('@/storage/seq', () => ({
    allocateSessionSeqBatch: vi.fn(async () => [10]),
}));

vi.mock('@/utils/randomKeyNaked', () => ({
    randomKeyNaked: () => 'rand',
}));

vi.mock('@/utils/log', () => ({ log: vi.fn() }));

vi.mock('@/storage/db', () => ({
    db: {
        session: {
            findFirst: mockSessionFindFirst,
        },
        sessionMessageDeliveryIssue: {
            upsert: mockDeliveryIssueUpsert,
        },
        $transaction: vi.fn(async (fn: any) => fn({
            sessionMessage: { create: mockMessageCreate },
            sessionMessageDeliveryIssue: { create: mockDeliveryIssueCreate },
        })),
    },
}));

import { clearSessionTurnState, isSessionBusy, markDispatched } from '@/app/presence/sessionTurnRuntime';
import { log } from '@/utils/log';
import { collectUnhandledRejections } from '@/utils/testing/collectUnhandledRejections';
import { dispatchSessionMessage } from './sessionMessageDispatch';

describe('dispatchSessionMessage hibernation wake behavior', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearSessionTurnState('sess-hib');
        clearSessionTurnState('sess-off');
        mockGetConnections.mockReturnValue(new Set());
        mockHasActiveCliConnection.mockReturnValue(false);
        mockMessageCreate.mockResolvedValue({
            id: 'msg-1',
            seq: 10,
            localId: 'loc-1',
            sentBy: 'u1',
            sentByName: null,
            createdAt: new Date(1000),
            updatedAt: new Date(1000),
        });
        mockEmitToSessionSubscribers.mockResolvedValue({ ownerDelivery: { sessionScoped: 0 } });
    });

    it('wakes a hibernated session and creates a waiting delivery record even when trackCliDelivery is false', async () => {
        mockSessionFindFirst.mockResolvedValue({ hibernatedMachineId: 'm-1' });
        mockEnsureSessionAwake.mockResolvedValue({ ok: true, alreadyOnline: false });

        await dispatchSessionMessage({
            ownerId: 'u1',
            sessionId: 'sess-hib',
            content: 'cipher',
            localId: 'loc-1',
            sentBy: 'u1',
            sentByName: null,
            trackCliDelivery: false,
            kind: 'text',
            landmark: null,
        });

        expect(mockDeliveryIssueCreate).toHaveBeenCalledWith({
            data: { sessionMessageId: 'msg-1', status: 'waiting' },
        });
        expect(mockEnsureSessionAwake).toHaveBeenCalledWith('u1', 'sess-hib');
    });

    it('clears sessionTurnRuntime and marks delivery error when background wake fails', async () => {
        mockSessionFindFirst.mockResolvedValue({ hibernatedMachineId: 'm-1' });
        mockEnsureSessionAwake.mockResolvedValue({ ok: false, reason: 'machine_offline' });
        markDispatched('sess-hib');
        expect(isSessionBusy('sess-hib')).toBe(true);

        await dispatchSessionMessage({
            ownerId: 'u1',
            sessionId: 'sess-hib',
            content: 'cipher',
            localId: 'loc-1',
            sentBy: 'u1',
            sentByName: null,
            trackCliDelivery: false,
            kind: 'text',
            landmark: null,
        });

        await Promise.resolve();
        await Promise.resolve();

        expect(isSessionBusy('sess-hib')).toBe(false);
        expect(mockDeliveryIssueUpsert).toHaveBeenCalledWith(expect.objectContaining({
            where: { sessionMessageId: 'msg-1' },
            update: { status: 'error', reason: 'no_cli_connection' },
        }));
        expect(mockEmitEphemeralToSessionSubscribers).toHaveBeenCalledTimes(1);
    });

    it('logs a background wake that throws and does not leave the session busy', async () => {
        mockSessionFindFirst.mockResolvedValue({ hibernatedMachineId: 'm-1' });
        mockEnsureSessionAwake.mockRejectedValue(new Error("Can't reach database server"));
        markDispatched('sess-hib');

        const unhandled = await collectUnhandledRejections(() => dispatchSessionMessage({
            ownerId: 'u1',
            sessionId: 'sess-hib',
            content: 'cipher',
            localId: 'loc-1',
            sentBy: 'u1',
            sentByName: null,
            trackCliDelivery: false,
            kind: 'text',
            landmark: null,
        }));

        expect(unhandled).toEqual([]);
        expect(isSessionBusy('sess-hib')).toBe(false);
        expect(log).toHaveBeenCalledWith(
            expect.objectContaining({ level: 'error', sessionId: 'sess-hib' }),
            expect.stringContaining("Can't reach database server"),
        );
    });

    it('does not create waiting record or wake when trackCliDelivery is false and session is not hibernated', async () => {
        mockSessionFindFirst.mockResolvedValue(null);

        await dispatchSessionMessage({
            ownerId: 'u1',
            sessionId: 'sess-off',
            content: 'cipher',
            localId: 'loc-1',
            sentBy: 'u1',
            sentByName: null,
            trackCliDelivery: false,
            kind: 'text',
            landmark: null,
        });

        expect(mockDeliveryIssueCreate).not.toHaveBeenCalled();
        expect(mockEnsureSessionAwake).not.toHaveBeenCalled();
        expect(mockDeliveryIssueUpsert).not.toHaveBeenCalled();
    });
});
