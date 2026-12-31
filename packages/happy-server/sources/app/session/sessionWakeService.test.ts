import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockGetConnections,
    mockEmitEphemeralToSessionSubscribers,
    mockEmitToSessionSubscribers,
    mockSessionFindFirst,
    mockSessionUpdate,
    mockSessionUpdateMany,
    mockMessageFindMany,
} = vi.hoisted(() => ({
    mockGetConnections: vi.fn(),
    mockEmitEphemeralToSessionSubscribers: vi.fn(async () => {}),
    mockEmitToSessionSubscribers: vi.fn(async () => ({ ownerDelivery: { sessionScoped: 1 } })),
    mockSessionFindFirst: vi.fn(),
    mockSessionUpdate: vi.fn(),
    mockSessionUpdateMany: vi.fn(),
    mockMessageFindMany: vi.fn(),
}));

vi.mock('@/app/events/eventRouter', () => ({
    eventRouter: {
        getConnections: mockGetConnections,
        emitEphemeralToSessionSubscribers: mockEmitEphemeralToSessionSubscribers,
        emitToSessionSubscribers: mockEmitToSessionSubscribers,
    },
    buildSessionActivityEphemeral: vi.fn((id: string, active: boolean, activeAt: number, thinking?: boolean, hibernated?: boolean, hibernatedAt?: number | null) => ({
        type: 'activity',
        id,
        active,
        activeAt,
        thinking: !!thinking,
        hibernated,
        hibernatedAt,
    })),
    buildNewMessageUpdate: vi.fn((msg: any, sid: string) => ({ body: { t: 'new-message', sid, message: msg } })),
}));

vi.mock('@/storage/db', () => ({
    db: {
        session: {
            findFirst: mockSessionFindFirst,
            update: mockSessionUpdate,
            updateMany: mockSessionUpdateMany,
        },
        sessionMessage: {
            findMany: mockMessageFindMany,
        },
    },
}));

vi.mock('@/utils/log', () => ({ log: vi.fn() }));
vi.mock('@/utils/randomKeyNaked', () => ({ randomKeyNaked: () => 'rand' }));
vi.mock('@/app/presence/sessionCache', () => ({ activityCache: { markSessionEnded: vi.fn() } }));

import { eventRouter } from '@/app/events/eventRouter';
import { log } from '@/utils/log';
import { collectUnhandledRejections } from '@/utils/testing/collectUnhandledRejections';
import { ensureSessionAwake, handleSessionCliConnected, markSessionEndedOnServer, waitForCliSocketDisconnect } from './sessionWakeService';
import { __resetSessionTurnRuntimeForTests, isSessionThinking, updateThinkingState } from '@/app/presence/sessionTurnRuntime';

describe('sessionWakeService', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        __resetSessionTurnRuntimeForTests();
    });

    it('returns alreadyOnline immediately when CLI socket is already connected', async () => {
        mockGetConnections.mockReturnValue(new Set([
            { connectionType: 'session-scoped', sessionId: 'sess-1', userId: 'u1', socket: { connected: true } },
        ]));

        const result = await ensureSessionAwake('u1', 'sess-1');
        expect(result).toEqual({ ok: true, alreadyOnline: true });
        expect(mockSessionFindFirst).not.toHaveBeenCalled();
    });

    it('deduplicates concurrent wake calls and resolves when CLI connects', async () => {
        let cliConnected = false;
        const emitWithAck = vi.fn(async () => {
            setTimeout(() => {
                cliConnected = true;
                void handleSessionCliConnected('u1', 'sess-wake');
            }, 10);
            return { ok: true };
        });

        mockGetConnections.mockImplementation(() => {
            const set = new Set<any>([
                {
                    connectionType: 'machine-scoped',
                    machineId: 'm-1',
                    userId: 'u1',
                    socket: { connected: true, timeout: () => ({ emitWithAck }) },
                },
            ]);
            if (cliConnected) {
                set.add({ connectionType: 'session-scoped', sessionId: 'sess-wake', userId: 'u1', socket: { connected: true } });
            }
            return set;
        });

        mockSessionFindFirst.mockResolvedValue({ id: 'sess-wake', active: true, hibernatedMachineId: 'm-1' });
        mockSessionUpdateMany.mockResolvedValue({ count: 1 });
        mockMessageFindMany.mockResolvedValue([
            { id: 'msg-1', seq: 5, content: { t: 'encrypted', c: 'abc' }, localId: 'loc-1', sentBy: 'u1', sentByName: null, createdAt: new Date(), updatedAt: new Date() },
        ]);

        const [r1, r2] = await Promise.all([
            ensureSessionAwake('u1', 'sess-wake', { timeoutMs: 2000 }),
            ensureSessionAwake('u1', 'sess-wake', { timeoutMs: 2000 }),
        ]);

        expect(r1).toEqual({ ok: true, alreadyOnline: false });
        expect(r2).toEqual({ ok: true, alreadyOnline: false });
        expect(emitWithAck).toHaveBeenCalledTimes(1);
        expect(mockEmitToSessionSubscribers).toHaveBeenCalledTimes(1);
    });

    it('degrades gracefully to offline when daemon reports snapshot_not_found', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: false, reason: 'snapshot_not_found' }));
        mockGetConnections.mockReturnValue(new Set([
            {
                connectionType: 'machine-scoped',
                machineId: 'm-1',
                userId: 'u1',
                socket: { connected: true, timeout: () => ({ emitWithAck }) },
            },
        ]));
        mockSessionFindFirst.mockResolvedValue({ id: 'sess-missing', active: true, hibernatedMachineId: 'm-1' });
        mockSessionUpdateMany.mockResolvedValue({ count: 1 });

        const result = await ensureSessionAwake('u1', 'sess-missing');
        expect(result).toEqual({ ok: false, reason: 'snapshot_not_found', error: undefined });
        expect(mockSessionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ hibernatedMachineId: null, active: false }),
        }));
        expect(mockEmitEphemeralToSessionSubscribers).toHaveBeenCalled();
    });

    it('waits until an active CLI socket disconnects before waking during in-place restart', async () => {
        let connected = true;
        mockGetConnections.mockImplementation(() => {
            if (!connected) return new Set();
            return new Set([
                { connectionType: 'session-scoped', sessionId: 'sess-upgrade', userId: 'u1', socket: { connected: true } },
            ]);
        });

        setTimeout(() => {
            connected = false;
        }, 80);

        const disconnected = await waitForCliSocketDisconnect('u1', 'sess-upgrade', 1000);
        expect(disconnected).toBe(true);
    });

    it('refuses to wake an archived/inactive session even if hibernatedMachineId is still set', async () => {
        const emitWithAck = vi.fn();
        mockGetConnections.mockReturnValue(new Set([
            {
                connectionType: 'machine-scoped',
                machineId: 'm-1',
                userId: 'u1',
                socket: { connected: true, timeout: () => ({ emitWithAck }) },
            },
        ]));
        mockSessionFindFirst.mockResolvedValue({ id: 'sess-archived', active: false, hibernatedMachineId: 'm-1' });

        const result = await ensureSessionAwake('u1', 'sess-archived');
        expect(result).toEqual({ ok: false, reason: 'not_hibernated' });
        expect(emitWithAck).not.toHaveBeenCalled();
    });

    it('clears in-memory thinking runtime state when marking a session ended', async () => {
        mockSessionUpdate.mockResolvedValue({ id: 'sess-ended' });
        updateThinkingState('sess-ended', true, Date.now());
        expect(isSessionThinking('sess-ended')).toBe(true);

        await markSessionEndedOnServer({
            userId: 'u1',
            sessionId: 'sess-ended',
            hibernatedMachineId: null,
            endedAtMs: 5000,
        });

        expect(isSessionThinking('sess-ended')).toBe(false);
    });

    it('logs a failed session end broadcast instead of leaving the rejection unhandled', async () => {
        const original = eventRouter.emitEphemeralToSessionSubscribers;
        eventRouter.emitEphemeralToSessionSubscribers = async () => {
            throw new Error("Can't reach database server");
        };
        try {
            const unhandled = await collectUnhandledRejections(() => markSessionEndedOnServer({
                userId: 'u1',
                sessionId: 'sess-ended',
                hibernatedMachineId: null,
                endedAtMs: 5000,
            }));

            expect(unhandled).toEqual([]);
            expect(log).toHaveBeenCalledWith(
                expect.objectContaining({ level: 'error', sessionId: 'sess-ended' }),
                expect.stringContaining("Can't reach database server"),
            );
        } finally {
            eventRouter.emitEphemeralToSessionSubscribers = original;
        }
    });
});
