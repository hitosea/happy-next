import { describe, expect, it } from 'vitest';
import { WsMainEvent } from './contracts';
import {
    ImmediateVirtualClock,
    ManualVirtualClock,
    MockChatV2RemoteSource,
    MockRemoteError,
} from './mockRemoteSource';
import {
    MOCK_SCENARIO_CATALOG,
    buildBackground500UnreadScenario,
    buildCallbackRedactResetScenario,
    buildLong2000MainScenario,
    buildStreamingLargeTurnScenario,
    decodeMockPayload,
    encodeMockPayload,
} from './mockScenarios';
import { ReferenceChatV2Server } from './referenceEngine';

describe('MockChatV2RemoteSource (deterministic clock, presets & fault injection)', () => {
    it('supports fast (20ms) and slow (600~1500ms deterministic seeded jitter) presets with ManualVirtualClock', async () => {
        const clock1 = new ManualVirtualClock(1_000_000);
        const server1 = new ReferenceChatV2Server({ sessionId: 's1', now: () => clock1.now() });
        server1.executeCommand({
            sessionId: 's1',
            operationId: 'op_1',
            issuedAt: 1_000_000,
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_1',
            content: encodeMockPayload({ kind: 'markdown', text: 'hello' }),
        });

        // Fast preset: exact 20ms latency
        const fastRemote = new MockChatV2RemoteSource({
            seed: 77,
            preset: 'fast',
            clock: clock1,
            servers: [server1],
        });

        let resolved = false;
        const pFast = fastRemote
            .getMainPage({ sessionId: 's1', mode: 'latest', limit: 10 })
            .then((res) => {
                resolved = true;
                return res;
            });

        clock1.advanceBy(19);
        await Promise.resolve();
        expect(resolved).toBe(false);

        clock1.advanceBy(1);
        const page = await pFast;
        expect(resolved).toBe(true);
        expect(page.items).toHaveLength(1);

        // Slow preset: latency strictly within [600..1500] ms and reproducible for identical seed!
        const measureSlowDelays = async (seed: number): Promise<number[]> => {
            const clock = new ManualVirtualClock(2_000_000);
            const srv = new ReferenceChatV2Server({ sessionId: 's1', now: () => clock.now() });
            const rem = new MockChatV2RemoteSource({
                seed,
                preset: 'slow',
                clock,
                servers: [srv],
            });
            const delays: number[] = [];
            for (let i = 0; i < 5; i++) {
                const start = clock.now();
                const req = rem.getMainPage({ sessionId: 's1', mode: 'latest', limit: 10 });
                clock.flushAll();
                await req;
                delays.push(clock.now() - start);
            }
            return delays;
        };

        const runA = await measureSlowDelays(999);
        const runB = await measureSlowDelays(999);
        expect(runA).toEqual(runB);
        for (const d of runA) {
            expect(d).toBeGreaterThanOrEqual(600);
            expect(d).toBeLessThanOrEqual(1500);
        }
    });

    it('simulates offline mode and reconnect ACK watermark emission', async () => {
        const clock = new ImmediateVirtualClock();
        const server = new ReferenceChatV2Server({ sessionId: 's_off', now: () => clock.now() });
        const remote = new MockChatV2RemoteSource({
            seed: 11,
            preset: 'offline',
            clock,
            servers: [server],
        });

        await expect(
            remote.getMainPage({ sessionId: 's_off', mode: 'latest', limit: 20 }),
        ).rejects.toMatchObject({
            name: 'MockRemoteError',
            code: 'offline',
            retryable: true,
        });

        const wsEvents: WsMainEvent[] = [];
        const sub = remote.subscribeMain('s_off', (ev) => wsEvents.push(ev));

        // While offline, WS events are dropped
        server.executeCommand({
            sessionId: 's_off',
            operationId: 'op_off_1',
            issuedAt: clock.now(),
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_off_1',
            content: encodeMockPayload({ kind: 'markdown', text: 'created while offline' }),
        });
        await Promise.resolve();
        expect(wsEvents).toHaveLength(0);

        // Going back online emits subscribe_ack with latest watermark
        remote.setOnline(true);
        await Promise.resolve();
        await Promise.resolve();
        expect(wsEvents.some((e) => e.kind === 'subscribe_ack' && e.latestMainSeq === 1)).toBe(
            true,
        );
        sub.unsubscribe();
    });

    it('simulates http_503_retry and first_expand_503 presets accurately', async () => {
        const clock = new ImmediateVirtualClock();
        const scenario = buildStreamingLargeTurnScenario({
            stepCount: 20,
            preset: 'http_503_retry',
            clock,
        });

        // First 2 HTTP calls fail with 503, 3rd succeeds
        await expect(
            scenario.remote.getMainPage({ sessionId: scenario.sessionId, mode: 'latest', limit: 10 }),
        ).rejects.toMatchObject({ code: 'http_503', httpStatus: 503 });
        await expect(
            scenario.remote.getMainPage({ sessionId: scenario.sessionId, mode: 'latest', limit: 10 }),
        ).rejects.toMatchObject({ code: 'http_503', httpStatus: 503 });
        const okPage = await scenario.remote.getMainPage({
            sessionId: scenario.sessionId,
            mode: 'latest',
            limit: 10,
        });
        expect(okPage.items.length).toBeGreaterThan(0);

        // Switch to first_expand_503: first getProcessPage fails with 503, retry succeeds
        scenario.remote.setPreset('first_expand_503');
        await expect(
            scenario.remote.getProcessPage({
                sessionId: scenario.sessionId,
                turnId: scenario.activeTurnId,
                mode: 'latest',
                limit: 50,
            }),
        ).rejects.toMatchObject({ code: 'http_503', endpoint: 'getProcessPage' });

        const procPage = await scenario.remote.getProcessPage({
            sessionId: scenario.sessionId,
            turnId: scenario.activeTurnId,
            mode: 'latest',
            limit: 50,
        });
        expect(procPage.items).toHaveLength(20);
    });

    it('simulates commit_response_lost: commits on server, drops HTTP response, idempotent retry succeeds (INV-05)', async () => {
        const clock = new ImmediateVirtualClock();
        const server = new ReferenceChatV2Server({ sessionId: 's_lost', now: () => clock.now() });
        const remote = new MockChatV2RemoteSource({
            seed: 55,
            preset: 'commit_response_lost',
            clock,
            servers: [server],
        });

        const cmd = {
            sessionId: 's_lost',
            operationId: 'op_idempotent_1',
            issuedAt: clock.now(),
            domain: 'client' as const,
            type: 'SendUserMessage' as const,
            localId: 'loc_idem_1',
            mainId: 'm_idem_1',
            content: encodeMockPayload({ kind: 'markdown', text: 'do not duplicate' }),
        };

        let caught: unknown;
        try {
            await remote.sendCommand(cmd);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(MockRemoteError);
        expect((caught as MockRemoteError).code).toBe('commit_response_lost');
        expect((caught as MockRemoteError).committedOnServer).toBe(true);
        // Server ALREADY committed the row!
        expect(server.getAllMainRows()).toHaveLength(1);

        // Retry with same operationId -> returns original receipt without duplicating row!
        const receipt = await remote.sendCommand(cmd);
        expect(receipt.status).toBe('applied');
        expect(server.getAllMainRows()).toHaveLength(1);
        expect(server.getSessionWatermark().totalReadable).toBe(1);
    });

    it('simulates lossy_reorder WS packet drop, reorder, and duplication deterministically', async () => {
        const clock = new ManualVirtualClock(1_000_000);
        const server = new ReferenceChatV2Server({ sessionId: 's_lossy', now: () => clock.now() });
        const remote = new MockChatV2RemoteSource({
            seed: 2027,
            preset: 'lossy_reorder',
            clock,
            servers: [server],
        });

        const received: WsMainEvent[] = [];
        const sub = remote.subscribeMain('s_lossy', (ev) => received.push(ev));
        clock.flushAll();

        for (let i = 1; i <= 25; i++) {
            server.executeCommand({
                sessionId: 's_lossy',
                operationId: `op_l_${i}`,
                issuedAt: clock.now() + i,
                domain: 'client',
                type: 'SendUserMessage',
                localId: `loc_l_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `msg ${i}` }),
            });
        }
        clock.flushAll();

        const metrics = remote.getMetrics();
        expect(metrics.wsDropped + metrics.wsReordered + metrics.wsDuplicated).toBeGreaterThan(0);
        // P1-5: Verify heldWsDeliveries references are cleaned up after timer firing!
        expect(metrics.pendingHeldWsCount).toBe(0);
        sub.unsubscribe();
    });

    it('P1-5: supports afterSnapshot pause handles and restricts commit_response_lost to applied commits only', async () => {
        const clock = new ImmediateVirtualClock();
        const server = new ReferenceChatV2Server({ sessionId: 's_p15', now: () => clock.now() });
        server.executeCommand({
            sessionId: 's_p15',
            operationId: 'op_1',
            issuedAt: clock.now(),
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_1',
            mainId: 'm_1',
            content: encodeMockPayload({ kind: 'markdown', text: 'original' }),
        });

        const remote = new MockChatV2RemoteSource({
            seed: 99,
            preset: 'instant',
            clock,
            servers: [server],
        });

        // Hold snapshot AFTER server generates it, redact on server, then release!
        const pause = remote.pauseNext('afterSnapshot', { endpoint: 'getMainPage', mode: 'latest' });
        const pageP = remote.getMainPage({ sessionId: 's_p15', mode: 'latest', limit: 10 });
        await pause.arrived;

        server.redactMainRowInPlace(
            'm_1',
            encodeMockPayload({ kind: 'redacted', text: '[redacted]', redacted: true }),
        );
        pause.release();

        const stalePage = await pageP;
        expect(stalePage.snapshotChangeSeq).toBe('1');
        expect(decodeMockPayload(stalePage.items[0].content).text).toBe('original');

        // commit_response_lost MUST NOT fire on rejected/conflict command (e.g., different payload on same operationId)!
        remote.setPreset('commit_response_lost');
        const conflictReceipt = await remote.sendCommand({
            sessionId: 's_p15',
            operationId: 'op_1',
            issuedAt: clock.now(),
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_different',
            content: encodeMockPayload({ kind: 'markdown', text: 'conflicting payload' }),
        });
        expect(conflictReceipt.status).toBe('conflict');
        expect(conflictReceipt.errorCode).toBe('idempotency_conflict');
    });
});

describe('Built-in High-Fidelity Mock Scenarios', () => {
    it('exports catalog metadata for all 4 stress scenarios', () => {
        expect(MOCK_SCENARIO_CATALOG.map((s) => s.id)).toEqual([
            'long_2000_main',
            'streaming_large_turn',
            'background_500_unread',
            'callback_redact_reset',
        ]);
    });

    it('Scenario 1: long_2000_main builds exact 2,000 main rows with images, 8-col tables, long code & all 6 landmarks', async () => {
        const scenario = buildLong2000MainScenario({ targetMainCount: 2000, preset: 'instant' });
        expect(scenario.totalMainCount).toBe(2000);
        expect(scenario.turnIds.length).toBeGreaterThan(100);

        // Verify ALL 6 landmark types are present!
        for (const kind of [
            'prompt',
            'question',
            'question-answer',
            'preview',
            'preview-answer',
            'resource',
        ] as const) {
            expect(scenario.landmarkCounts[kind]).toBeGreaterThan(0);
        }

        const allRows = scenario.server.getAllMainRows();
        expect(allRows).toHaveLength(2000);

        let imageMsgCount = 0;
        let wideTableCount = 0;
        let longCodeCount = 0;
        for (const row of allRows) {
            const decoded = decodeMockPayload(row.content);
            if (decoded.images && decoded.images.length >= 2) imageMsgCount += 1;
            if (decoded.hasWideTable && decoded.text.includes('| Region | Cluster |')) {
                wideTableCount += 1;
            }
            if (decoded.hasLongCodeBlock && decoded.text.includes('```typescript')) {
                longCodeCount += 1;
            }
        }
        expect(imageMsgCount).toBeGreaterThan(50);
        expect(wideTableCount).toBeGreaterThan(50);
        expect(longCodeCount).toBeGreaterThan(50);

        // Verify landmarks endpoint works over MockRemoteSource
        const lmRes = await scenario.remote.getLandmarks({
            sessionId: scenario.sessionId,
            limit: 50,
        });
        expect(lmRes.items).toHaveLength(50);
        expect(lmRes.hasMore).toBe(true);
    });

    it('Scenario 2: streaming_large_turn supports 200~2,000 steps, cards, live stream deltas & INV-14 zero main amplification', () => {
        const scenario = buildStreamingLargeTurnScenario({ stepCount: 300, preset: 'instant' });
        expect(scenario.server.getTurnProcessRows(scenario.activeTurnId)).toHaveLength(300);

        // Verify INV-14: appending live process steps does NOT increment main broadcasts!
        const mainBroadcastsBefore = scenario.server.getMainBroadcastCount();
        scenario.appendNextProcessStep('Step 301 live');
        expect(scenario.server.getMainBroadcastCount()).toBe(mainBroadcastsBefore);

        // Emit ephemeral stream deltas with checkpoint on 5th
        const d1 = scenario.emitNextStreamDelta('hello');
        expect(d1.triplet.deltaSeq).toBe(1);
        expect(d1.checkpointCiphertext).toBeUndefined();
        for (let i = 0; i < 4; i++) scenario.emitNextStreamDelta(`_${i}`);
        const d5 = scenario.emitNextStreamDelta('!');
        expect(d5.triplet.deltaSeq).toBe(6);

        // Resolve preview + approval card + finalize turn cleanly
        expect(scenario.resolveHtmlPreviewCard().status).toBe('applied');
        expect(scenario.resolveApprovalCard('resolved').status).toBe('applied');
        expect(scenario.finalizeActiveTurn().status).toBe('applied');

        const wm = scenario.server.getSessionWatermark();
        expect(wm.activeTurnId).toBeNull();
    });

    it('Scenario 3: background_500_unread seeds initial history + ReadingPosition and appends 500 unread messages', () => {
        const scenario = buildBackground500UnreadScenario({
            initialMessageCount: 60,
            wasAtBottomAtLeave: true,
            preset: 'instant',
        });
        expect(scenario.savedReadingPosition.anchorMainSeq).toBe(60);
        expect(scenario.savedReadingPosition.wasAtBottom).toBe(true);

        const res = scenario.appendBackgroundMessages(500);
        expect(res.addedCount).toBe(500);
        expect(res.newLatestMainSeq).toBe(560);
        expect(res.newTotalReadable).toBe(560);
    });

    it('Scenario 4: callback_redact_reset includes callback turn, redacted placeholder & requiresSnapshotReset trigger', async () => {
        const scenario = buildCallbackRedactResetScenario({ preset: 'instant' });
        const rows = scenario.server.getAllMainRows();
        expect(rows[0].itemType).toBe('event'); // subsession callback without user row

        const redacted = rows.find((r) => r.id === scenario.redactedMainId);
        expect(redacted?.rowRevision).toBe(2);
        expect(redacted?.isReadable).toBe(true);
        expect(decodeMockPayload(redacted!.content).redacted).toBe(true);

        const beforeResetCursor = scenario.server.getSessionWatermark().mainChangeSeq;
        scenario.triggerSnapshotReset(4);

        const changes = await scenario.remote.getMainChanges({
            sessionId: scenario.sessionId,
            afterChangeSeq: beforeResetCursor,
            limit: 100,
        });
        expect(changes.requiresSnapshotReset).toBe(true);

        const procChanges = await scenario.remote.getProcessChanges({
            sessionId: scenario.sessionId,
            turnId: scenario.callbackTurnId,
            afterChangeSeq: '1',
            limit: 100,
        });
        expect(procChanges.requiresSnapshotReset).toBe(true);
    });
});
