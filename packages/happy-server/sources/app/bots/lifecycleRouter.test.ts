import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotWakeupDeliveryParams } from './lifecycleRouter';

const { state, dbMock, resetState } = vi.hoisted(() => {
    type BotRecord = {
        id: string;
        accountId: string;
        status: string;
        hostMachineId: string | null;
        homeSessionId: string | null;
    };
    type WatchRecord = {
        id: string;
        accountId: string;
        botId: string;
        sessionId: string;
        mode: string;
        manageState: string;
        events: string[];
        lastEventSeq: number;
        pendingDigest: unknown;
    };

    const state = {
        bots: [] as BotRecord[],
        watches: [] as WatchRecord[],
    };

    const resetState = () => {
        state.bots = [];
        state.watches = [];
    };

    const dbMock = {
        bot: {
            findFirst: vi.fn(async ({ where }: any) => {
                return (
                    state.bots.find(
                        (b) =>
                            (!where.accountId || b.accountId === where.accountId) &&
                            (!where.homeSessionId || b.homeSessionId === where.homeSessionId),
                    ) ?? null
                );
            }),
            findMany: vi.fn(async ({ where, include }: any) => {
                const matched = state.bots.filter(
                    (b) =>
                        (!where.accountId || b.accountId === where.accountId) &&
                        (!where.hostMachineId || b.hostMachineId === where.hostMachineId) &&
                        (!where.status || b.status === where.status),
                );
                return matched.map((bot) => ({
                    ...bot,
                    ...(include?.watches
                        ? {
                            watches: state.watches.filter(
                                (w) =>
                                    w.botId === bot.id &&
                                    w.pendingDigest !== null &&
                                    w.pendingDigest !== undefined,
                            ),
                        }
                        : {}),
                }));
            }),
        },
        botSessionWatch: {
            findMany: vi.fn(async ({ where }: any) => {
                return state.watches
                    .filter(
                        (w) =>
                            (!where.accountId || w.accountId === where.accountId) &&
                            (!where.sessionId || w.sessionId === where.sessionId),
                    )
                    .map((w) => ({
                        ...w,
                        bot: state.bots.find((b) => b.id === w.botId) ?? null,
                    }));
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const watch = state.watches.find((w) => w.id === where.id);
                if (!watch) throw new Error('Watch not found');
                if ('pendingDigest' in data) {
                    watch.pendingDigest = data.pendingDigest?.toString?.() === 'DbNull' ? null : data.pendingDigest;
                    // Prisma.DbNull is a special class instance; normalize to null in mock
                    if (
                        watch.pendingDigest &&
                        typeof watch.pendingDigest === 'object' &&
                        !('sessionId' in (watch.pendingDigest as Record<string, unknown>))
                    ) {
                        watch.pendingDigest = null;
                    }
                }
                if (typeof data.lastEventSeq === 'number') {
                    watch.lastEventSeq = data.lastEventSeq;
                }
                return watch;
            }),
        },
    };

    return { state, dbMock, resetState };
});

vi.mock('@/storage/files', () => ({ getPublicUrl: vi.fn((p: string) => p) }));
vi.mock('@/storage/db', () => ({ db: dbMock }));

import {
    __resetLifecycleRouterForTests,
    flushPendingDigestsForMachine,
    isBotHeldOnUsageLimit,
    markBotUsageLimitHold,
    onSessionLifecycleEvent,
    releaseBotUsageLimitHold,
} from './lifecycleRouter';

describe('lifecycleRouter', () => {
    const delivered: BotWakeupDeliveryParams[] = [];

    beforeEach(() => {
        vi.useFakeTimers();
        resetState();
        delivered.length = 0;
        __resetLifecycleRouterForTests({
            fyiCoalesceWindowMs: 2_000,
            retryBaseMs: 500,
            retryMaxDelayMs: 4_000,
            maxRetries: 3,
            isBotOnline: () => true,
            isBotBusy: () => false,
            deliverWakeup: (params) => {
                delivered.push(params);
                return { delivered: true };
            },
        });
    });

    afterEach(() => {
        __resetLifecycleRouterForTests();
        vi.useRealTimers();
    });

    function seedBotAndWatch(overrides?: Partial<(typeof state.watches)[number]>) {
        const botId = overrides?.botId ?? 'bot-1';
        if (!state.bots.some((b) => b.id === botId)) {
            state.bots.push({
                id: botId,
                accountId: 'acc-1',
                status: 'active',
                hostMachineId: 'machine-1',
                homeSessionId: `home-${botId}`,
            });
        }
        state.watches.push({
            id: overrides?.id ?? `watch-${state.watches.length + 1}`,
            accountId: 'acc-1',
            botId,
            sessionId: overrides?.sessionId ?? 'sess-1',
            mode: overrides?.mode ?? 'manage',
            manageState: overrides?.manageState ?? 'active',
            events: overrides?.events ?? ['turn_complete', 'waiting_permission', 'error', 'disconnected', 'usage_limit'],
            lastEventSeq: 0,
            pendingDigest: null,
        });
    }

    it('ignores turn_complete when blocking background work is still running (Orca #62107)', async () => {
        seedBotAndWatch();
        const res = await onSessionLifecycleEvent({
            accountId: 'acc-1',
            sessionId: 'sess-1',
            event: 'turn_complete',
            seq: 10,
            hasBlockingBackgroundWork: true,
        });

        expect(res.ignoredReason).toBe('blocking_background_work');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(delivered).toHaveLength(0);
    });

    it('suppresses self-echo events triggered by the same Bot', async () => {
        seedBotAndWatch({ botId: 'bot-1', sessionId: 'sess-1' });
        const res = await onSessionLifecycleEvent({
            accountId: 'acc-1',
            sessionId: 'sess-1',
            event: 'turn_complete',
            seq: 11,
            originBotId: 'bot-1',
        });

        expect(res.suppressedBotIds).toEqual(['bot-1']);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(delivered).toHaveLength(0);
    });

    it('suppresses autonomous management wakeup when paused_by_human, while observe watch still receives digest', async () => {
        seedBotAndWatch({ id: 'w-manage', botId: 'bot-mgr', sessionId: 'sess-1', mode: 'manage', manageState: 'paused_by_human' });
        seedBotAndWatch({ id: 'w-obs', botId: 'bot-obs', sessionId: 'sess-1', mode: 'observe', manageState: 'active' });

        const res = await onSessionLifecycleEvent({
            accountId: 'acc-1',
            sessionId: 'sess-1',
            event: 'turn_complete',
            seq: 12,
        });

        expect(res.suppressedBotIds).toEqual(['bot-mgr']);
        expect(res.coalescedBotIds).toEqual(['bot-obs']);

        await vi.advanceTimersByTimeAsync(2_000);
        expect(delivered).toHaveLength(1);
        expect(delivered[0].botId).toBe('bot-obs');
    });

    it('coalesces FYI turn_complete bursts within 2000ms into a single wakeup (Orca StructuredMailBurstWait)', async () => {
        seedBotAndWatch({ id: 'w-1', botId: 'bot-1', sessionId: 'sess-1' });
        seedBotAndWatch({ id: 'w-2', botId: 'bot-1', sessionId: 'sess-2' });

        await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-1', event: 'turn_complete', seq: 1, nowMs: 1000 });
        await vi.advanceTimersByTimeAsync(800);
        await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-2', event: 'turn_complete', seq: 2, nowMs: 1800 });
        await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-1', event: 'turn_complete', seq: 3, nowMs: 1900 });

        expect(delivered).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1_200);

        expect(delivered).toHaveLength(1);
        expect(delivered[0].digests).toHaveLength(2);
        const s1 = delivered[0].digests.find((d) => d.sessionId === 'sess-1');
        const s2 = delivered[0].digests.find((d) => d.sessionId === 'sess-2');
        expect(s1?.seq).toBe(3);
        expect(s1?.coalescedCount).toBe(2);
        expect(s2?.seq).toBe(2);
    });

    it('flushes high-priority events immediately and carries along any buffered FYI digests', async () => {
        seedBotAndWatch({ id: 'w-1', botId: 'bot-1', sessionId: 'sess-1' });
        seedBotAndWatch({ id: 'w-2', botId: 'bot-1', sessionId: 'sess-2' });

        await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-1', event: 'turn_complete', seq: 1, nowMs: 1000 });
        expect(delivered).toHaveLength(0);

        await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-2', event: 'waiting_permission', seq: 5, nowMs: 1200 });
        expect(delivered).toHaveLength(1);
        expect(delivered[0].digests.map((d) => `${d.sessionId}:${d.event}`).sort()).toEqual([
            'sess-1:turn_complete',
            'sess-2:waiting_permission',
        ]);

        // Timer was cancelled so advancing time emits nothing further
        await vi.advanceTimersByTimeAsync(3_000);
        expect(delivered).toHaveLength(1);
    });

    it('coalesces events into pendingDigest while offline or on usage_limit hold, then flushes on reconnect', async () => {
        let online = false;
        __resetLifecycleRouterForTests({
            fyiCoalesceWindowMs: 2_000,
            isBotOnline: () => online,
            isBotBusy: () => false,
            deliverWakeup: (params) => {
                delivered.push(params);
                return { delivered: true };
            },
        });

        seedBotAndWatch({ id: 'w-1', botId: 'bot-1', sessionId: 'sess-1' });

        const r1 = await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-1', event: 'turn_complete', seq: 1, nowMs: 1000 });
        const r2 = await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-1', event: 'error', seq: 2, nowMs: 2000 });
        expect(r1.deferredBotIds).toEqual(['bot-1']);
        expect(r2.deferredBotIds).toEqual(['bot-1']);
        expect(delivered).toHaveLength(0);

        // Hold on usage_limit blocks flush until released
        markBotUsageLimitHold('bot-1', 60_000, 2000);
        expect(isBotHeldOnUsageLimit('bot-1', 2500)).toBe(true);
        online = true;
        const heldFlush = await flushPendingDigestsForMachine('acc-1', 'machine-1', 2500);
        expect(heldFlush.flushedBotIds).toEqual([]);

        releaseBotUsageLimitHold('bot-1');
        const flushed = await flushPendingDigestsForMachine('acc-1', 'machine-1', 3000);
        expect(flushed.flushedBotIds).toEqual(['bot-1']);
        expect(delivered).toHaveLength(1);
        expect(delivered[0].digests[0]).toMatchObject({
            sessionId: 'sess-1',
            event: 'error',
            seq: 2,
            coalescedCount: 2,
        });
        expect(state.watches[0].pendingDigest).toBeNull();
    });

    it('retries transient wakeup failures with exponential backoff without losing digests (Orca #62074)', async () => {
        let attempts = 0;
        __resetLifecycleRouterForTests({
            fyiCoalesceWindowMs: 2_000,
            retryBaseMs: 500,
            retryMaxDelayMs: 4_000,
            maxRetries: 3,
            isBotOnline: () => true,
            isBotBusy: () => false,
            deliverWakeup: (params) => {
                attempts += 1;
                if (attempts === 1) {
                    throw new Error('transient socket blip');
                }
                delivered.push(params);
                return { delivered: true };
            },
        });

        seedBotAndWatch({ id: 'w-1', botId: 'bot-1', sessionId: 'sess-1' });
        await onSessionLifecycleEvent({ accountId: 'acc-1', sessionId: 'sess-1', event: 'error', seq: 7 });

        expect(attempts).toBe(1);
        expect(delivered).toHaveLength(0);
        expect(state.watches[0].pendingDigest).not.toBeNull();

        await vi.advanceTimersByTimeAsync(500);
        expect(attempts).toBe(2);
        expect(delivered).toHaveLength(1);
        expect(state.watches[0].pendingDigest).toBeNull();
    });
});
