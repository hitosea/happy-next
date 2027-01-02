import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { ChatListV2Snapshot, ChatListV2Store } from './chatListV2StateMachine';
import { VersionedDecryptCache } from './versionedDecryptCache';
import { CacheEpoch, ReadingPosition, RowHeightCacheKey } from './contracts';
import {
    ImmediateVirtualClock,
    ManualVirtualClock,
    MockChatV2RemoteSource,
} from './mockRemoteSource';
import {
    buildBackground500UnreadScenario,
    buildCallbackRedactResetScenario,
    buildLong2000MainScenario,
    buildStreamingLargeTurnScenario,
    decodeMockPayload,
    encodeMockPayload,
} from './mockScenarios';
import { evaluateNaiveOracle } from './naiveOracle';
import {
    createSeededRng,
    generateRandomValidScenario,
    getAllProviderFixtures,
} from './providerFixtures';
import { ReferenceChatV2Server } from './referenceEngine';
import { InMemoryChatV2Repository } from './repository/v2Repository.memory';
import { BroadcastChannelLike, IndexedDBChatV2Repository } from './repository/v2Repository';

async function flushMicrotasks(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
    }
}

/**
 * Deterministically drives a `ManualVirtualClock` + microtasks/macrotasks (including fake-indexeddb)
 * until `promise` settles.
 */
async function settleWithClock<T>(
    clock: ManualVirtualClock,
    promise: Promise<T>,
    maxRounds = 200,
): Promise<T> {
    let settled = false;
    let resolvedValue!: T;
    let rejectedError: unknown;
    let hasRejected = false;

    promise.then(
        (v) => {
            settled = true;
            resolvedValue = v;
        },
        (err) => {
            settled = true;
            hasRejected = true;
            rejectedError = err;
        },
    );

    for (let round = 0; round < maxRounds && !settled; round++) {
        await flushMicrotasks(6);
        if (settled) break;
        if (clock.pendingCount() > 0) {
            clock.flushAll();
        } else {
            // Yield a macrotask tick for fake-indexeddb transactions
            await new Promise((r) => setTimeout(r, 0));
        }
    }

    if (!settled) {
        throw new Error(`settleWithClock did not settle after ${maxRounds} rounds (pending timers: ${clock.pendingCount()})`);
    }
    if (hasRejected) {
        throw rejectedError;
    }
    return resolvedValue;
}

describe('ChatListV2Store — Real Repository + MockRemoteSource + VersionedDecryptCache', () => {
    it('hydrates local anchor with ZERO network wait and executes RestoringFrozen -> Following / ReadingHistory matrix (INV-11)', async () => {
        const clock = new ManualVirtualClock(1_700_000_000_000);
        const scenario = buildBackground500UnreadScenario({
            initialMessageCount: 60,
            wasAtBottomAtLeave: true,
            preset: 'slow', // 600~1500ms slow network to prove ZERO network wait!
            clock,
        });
        const repo = new InMemoryChatV2Repository();

        // Pre-populate local L1 cache with initial 60 messages + saved ReadingPosition at seq=60 (`wasAtBottom: true`)
        const epoch = await repo.getCacheEpoch('acct_1');
        const initialRows = scenario.server.getAllMainRows();
        const wmBefore = scenario.server.getSessionWatermark();
        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            expectedCacheEpoch: epoch,
            rows: initialRows,
            statePatch: {
                incomingCoverage: {
                    coveredFromSeq: 1,
                    coveredToSeq: 60,
                    snapshotChangeSeq: wmBefore.mainChangeSeq,
                },
                appliedChangeCursor: wmBefore.mainChangeSeq,
                observedHighWatermark: wmBefore.mainChangeSeq,
                sessionWatermarkChangeSeq: wmBefore.mainChangeSeq,
                latestMainSeq: 60,
                oldestMainSeq: 1,
                totalReadable: 60,
                hasInitializedMainCursor: true,
            },
        });
        await repo.saveReadingPosition(
            'acct_1',
            scenario.sessionId,
            scenario.savedReadingPosition,
            epoch,
        );

        // Append 500 background messages on server BEFORE user re-opens session!
        scenario.appendBackgroundMessages(500);

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            decrypt: decodeMockPayload,
            pageSize: 30,
        });

        const observedModes: string[] = [];
        store.subscribe(() => {
            observedModes.push(store.getSnapshot().readingState.mode);
        });

        // Open with waitForRemote: false -> MUST hydrate immediately BEFORE slow network resolves!
        const openPromise = store.openSession({ pageSize: 30, waitForRemote: true });
        await flushMicrotasks(12);

        // Still before advancing virtual clock: local hydration ALREADY rendered RestoringFrozen around seq=60!
        const firstFrame = store.getSnapshot();
        expect(firstFrame.readingState.mode).toBe('RestoringFrozen');
        expect(firstFrame.readingState.anchorMainSeq).toBe(60);
        expect(firstFrame.l2MainRowCount).toBe(30);
        expect(observedModes).toContain('RestoringFrozen');

        // Advance slow network clock so remote catch-up finishes
        await settleWithClock(clock, openPromise);

        // Remote confirmed 500 new messages -> MUST stay pinned at anchorMainSeq=60 in ReadingHistory with v=500 ("99+")!
        const afterRemote = store.getSnapshot();
        expect(afterRemote.readingState.mode).toBe('ReadingHistory');
        expect(afterRemote.readingState.followLatest).toBe(false);
        expect(afterRemote.readingState.anchorMainSeq).toBe(60);
        expect(afterRemote.unreadBelowCount).toBe(500);
        expect(afterRemote.unreadBadgeLabel).toBe('99+');
        expect(afterRemote.showJumpToBottomButton).toBe(true);

        // Now test Case B: saved `wasAtBottom: true` with NO new remote messages -> RestoringFrozen transitions to Following!
        const scenarioNoNew = buildBackground500UnreadScenario({
            sessionId: 'sess_no_new',
            initialMessageCount: 30,
            wasAtBottomAtLeave: true,
            preset: 'instant',
        });
        const wmNoNew = scenarioNoNew.server.getSessionWatermark();
        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: scenarioNoNew.sessionId,
            expectedCacheEpoch: epoch,
            rows: scenarioNoNew.server.getAllMainRows(),
            statePatch: {
                incomingCoverage: {
                    coveredFromSeq: 1,
                    coveredToSeq: 30,
                    snapshotChangeSeq: wmNoNew.mainChangeSeq,
                },
                appliedChangeCursor: wmNoNew.mainChangeSeq,
                observedHighWatermark: wmNoNew.mainChangeSeq,
                sessionWatermarkChangeSeq: wmNoNew.mainChangeSeq,
                latestMainSeq: 30,
                oldestMainSeq: 1,
                totalReadable: 30,
                hasInitializedMainCursor: true,
            },
        });
        await repo.saveReadingPosition(
            'acct_1',
            scenarioNoNew.sessionId,
            scenarioNoNew.savedReadingPosition,
            epoch,
        );

        const storeNoNew = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenarioNoNew.sessionId,
            remote: scenarioNoNew.remote,
            repository: repo,
        });
        const modesNoNew: string[] = [];
        storeNoNew.subscribe(() => modesNoNew.push(storeNoNew.getSnapshot().readingState.mode));
        await storeNoNew.openSession({ pageSize: 30 });
        expect(modesNoNew[0]).toBe('RestoringFrozen');
        expect(storeNoNew.getSnapshot().readingState.mode).toBe('Following');
        expect(storeNoNew.getSnapshot().unreadBelowCount).toBe(0);
        expect(storeNoNew.getSnapshot().unreadBadgeLabel).toBeNull();

        store.dispose();
        storeNoNew.dispose();
    });

    it('handles offline open with missing local anchor, restores on reconnect unless user manually scrolled', async () => {
        const scenario = buildLong2000MainScenario({
            sessionId: 'sess_offline_restore',
            targetMainCount: 120,
            preset: 'offline',
        });
        const repo = new InMemoryChatV2Repository();
        const epoch = await repo.getCacheEpoch('acct_1');

        // Local cache only has latest [100..120], while saved ReadingPosition is at seq=30 (evicted locally!)
        const tailRows = scenario.server.getAllMainRows().filter((r) => r.mainSeq >= 100);
        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            expectedCacheEpoch: epoch,
            rows: tailRows,
            statePatch: {
                incomingCoverage: { coveredFromSeq: 100, coveredToSeq: 120, snapshotChangeSeq: '120' },
                latestMainSeq: 120,
                totalReadable: scenario.totalReadable,
            },
        });
        const savedPos: ReadingPosition = {
            anchorMainId: scenario.server.getAllMainRows()[29].id,
            anchorMainSeq: 30,
            offsetFromVisibleTop: 18,
            latestSeqAtSave: 120,
            wasAtBottom: false,
            layoutSignature: 'default',
            savedAt: 1000,
        };
        await repo.saveReadingPosition('acct_1', scenario.sessionId, savedPos, epoch);

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            initialOnline: false,
            pageSize: 20,
        });

        await store.openSession({ pageSize: 20 });
        expect(store.getSnapshot().readingState.pendingRestorePosition?.anchorMainSeq).toBe(30);

        // Come back online without user scrolling -> automatically restores seq=30 via around_seq!
        scenario.remote.setPreset('instant');
        await store.setOnline(true);

        const restored = store.getSnapshot();
        expect(restored.readingState.anchorMainSeq).toBe(30);
        expect(restored.readingState.mode).toBe('ReadingHistory');
        expect(restored.l2WindowBounds.fromSeq).toBeLessThanOrEqual(30);
        expect(restored.l2WindowBounds.toSeq).toBeGreaterThanOrEqual(30);

        store.dispose();
    });

    it('enforces single-page concurrency locks, L2 budget eviction, and never bridges L1 coverage gaps (INV-09)', async () => {
        const clock = new ManualVirtualClock(1_700_000_000_000);
        const scenario = buildLong2000MainScenario({
            sessionId: 'sess_paging',
            targetMainCount: 300,
            preset: 'fast',
            clock,
        });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            pageSize: 40,
            l2MaxRows: 100,
        });

        await settleWithClock(clock, store.openSession({ pageSize: 40 }));
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 261, toSeq: 300 });

        // Fire 3 concurrent loadOlderPage() calls -> concurrency lock MUST coalesce into 1 HTTP request!
        const reqCountBefore = scenario.remote.getMetrics().requestsByEndpoint.getMainPage;
        const p1 = store.loadOlderPage(40);
        const p2 = store.loadOlderPage(40);
        const p3 = store.loadOlderPage(40);
        const results = await settleWithClock(clock, Promise.all([p1, p2, p3]));
        expect(results).toEqual([true, true, true]);
        expect(scenario.remote.getMetrics().requestsByEndpoint.getMainPage).toBe(
            reqCountBefore + 1,
        );
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 221, toSeq: 300 });

        // Scroll viewport up to seq=221 so the bottom rows [281..300] are off-screen and eligible for L2 eviction
        // (P0-4 pinned visible range forbids evicting currently visible rows!).
        const snap221 = store.getSnapshot();
        const row221 = snap221.items.find(
            (i) => i.kind === 'main' && i.row.mainSeq === 221,
        );
        expect(row221?.kind).toBe('main');
        if (row221?.kind === 'main') {
            await store.updateViewportVisibility({
                topAnchor: { mainId: row221.row.id, mainSeq: 221, offsetFromVisibleTop: 0 },
                bottomVisibleIndex: 0,
                isAtBottom: false,
                userInitiated: true,
                cacheEpoch: snap221.cacheEpoch,
                windowEpoch: snap221.windowEpoch,
                visitEpoch: snap221.visitEpoch,
            });
        }

        // Load older again -> exceeds l2MaxRows=100, so bottom/newest rows MUST be evicted!
        await settleWithClock(clock, store.loadOlderPage(40));
        const snapAfterEvict = store.getSnapshot();
        expect(snapAfterEvict.l2MainRowCount).toBe(100);
        expect(snapAfterEvict.l2WindowBounds).toEqual({ fromSeq: 181, toSeq: 280 });
        expect(snapAfterEvict.hasMoreNewer).toBe(true);
        expect(snapAfterEvict.readingState.activeAnchorTransaction?.reason).toBe('prepend');
        expect(snapAfterEvict.readingState.activeAnchorTransaction?.itemId).toBe(
            row221?.kind === 'main' ? row221.row.id : undefined,
        );

        // Load newer -> serves [281..300] from local contiguous coverage with ZERO network!
        const reqBeforeLocalNewer = scenario.remote.getMetrics().requestsByEndpoint.getMainPage;
        await store.loadNewerPage(20);
        expect(scenario.remote.getMetrics().requestsByEndpoint.getMainPage).toBe(
            reqBeforeLocalNewer,
        );
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 201, toSeq: 300 });

        // Now jump far back to seq=20 creating a gap between [1..40] and [181..300]!
        await settleWithClock(clock, store.jumpToMainSeq(20, 40));
        expect(store.getSnapshot().coverageRanges.length).toBe(2);

        // Going offline and calling loadNewerPage at the edge of island [1..40] MUST NOT cross gap into [181..300]!
        await store.setOnline(false);
        const crossed = await store.loadNewerPage(40);
        expect(crossed).toBe(false);
        expect(store.getSnapshot().l2WindowBounds.toSeq).toBeLessThanOrEqual(40);

        store.dispose();
    });

    it('manages turn auto-expand, retainedAutoExpandedTurnIds, send suppression, visitEpoch, first_expand_503 & live streaming', async () => {
        const clock = new ImmediateVirtualClock();
        const scenario = buildStreamingLargeTurnScenario({
            stepCount: 220,
            preset: 'instant',
            clock,
        });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            processPageSize: 100,
        });

        // Open session -> latest active turn (`waiting_input`) auto-expands and subscribes `v4:process`!
        await store.openSession();
        let snap = store.getSnapshot();
        expect(snap.expansionState.autoExpandedTurnId).toBe(scenario.activeTurnId);
        expect(snap.expandedTurnIds).toEqual([scenario.activeTurnId]);
        expect(snap.processSubscriptionStates[scenario.activeTurnId]).toBe('ready');
        expect(snap.processHasMoreOlderByTurn[scenario.activeTurnId]).toBe(true);

        // Load older process steps seamlessly
        const loadedOlderProc = await store.loadOlderProcessPage(scenario.activeTurnId, 120);
        expect(loadedOlderProc).toBe(true);
        expect(store.getSnapshot().processHasMoreOlderByTurn[scenario.activeTurnId]).toBe(false);

        // Emit ephemeral stream deltas -> populates ephemeralSlotsByTurn WITHOUT polluting persisted decryptCache!
        const persistedKeysBefore = store.decryptCache.getPersistedKeys();
        scenario.emitNextStreamDelta('Analyzing');
        scenario.emitNextStreamDelta(' AST...');
        await flushMicrotasks();
        snap = store.getSnapshot();
        expect(
            snap.ephemeralSlotsByTurn[scenario.activeTurnId]?.[scenario.streamingPartId]
                ?.assembledPayload,
        ).toBe('Analyzing AST...');
        expect(store.decryptCache.getPersistedKeys()).toEqual(persistedKeysBefore);

        // Complete the active turn -> moves to retainedAutoExpandedTurnIds (remains expanded!) & closes ephemeral slots!
        scenario.resolveApprovalCard('resolved');
        scenario.finalizeActiveTurn('All done!');
        await flushMicrotasks(40);

        snap = store.getSnapshot();
        expect(snap.expansionState.autoExpandedTurnId).toBeNull();
        expect(snap.expansionState.retainedAutoExpandedTurnIds).toContain(scenario.activeTurnId);
        expect(snap.expandedTurnIds).toContain(scenario.activeTurnId);
        expect(
            snap.ephemeralSlotsByTurn[scenario.activeTurnId]?.[scenario.streamingPartId]?.status,
        ).toBe('cleared');

        // Sub-states (file_preview / approval_modal / app_background) MUST NOT collapse expansion!
        store.onSessionLifecycle('file_preview');
        store.onSessionLifecycle('approval_modal');
        store.onSessionLifecycle('app_background');
        expect(store.getSnapshot().expandedTurnIds).toContain(scenario.activeTurnId);

        // Manually expand a synthetic turn id, then sendUserMessage -> suppresses old auto/retained turn WITHOUT harming manual!
        store.expandTurn('turn_manual_other').catch(() => {});
        await flushMicrotasks();
        await store.sendUserMessage({
            operationId: 'op_next_u',
            localId: 'loc_next_u',
            content: encodeMockPayload({ kind: 'markdown', text: 'Next question' }),
        });
        snap = store.getSnapshot();
        expect(snap.expansionState.retainedAutoExpandedTurnIds).toEqual([]);
        expect(snap.expansionState.suppressedAutoExpandTurnIds).toContain(scenario.activeTurnId);
        expect(snap.expansionState.manualExpandedTurnIds).toContain('turn_manual_other');
        // Unexpanded turn has zero active process subscription (INV-08)!
        expect(scenario.server.getActiveProcessSubscriptionCount(scenario.activeTurnId)).toBe(0);

        // Real navigate_away bumps visitEpoch and clears ALL expansion & process subscriptions!
        const prevVisit = snap.visitEpoch;
        store.onSessionLifecycle('navigate_away');
        snap = store.getSnapshot();
        expect(snap.visitEpoch).toBe(prevVisit + 1);
        expect(snap.expandedTurnIds).toEqual([]);
        expect(scenario.server.getActiveProcessSubscriptionCount()).toBe(0);

        // Verify first_expand_503 error recovery
        scenario.remote.setPreset('first_expand_503');
        await store.openSession();
        await expect(store.expandTurn(scenario.activeTurnId)).rejects.toMatchObject({
            code: 'http_503',
        });
        expect(store.getSnapshot().processSubscriptionStates[scenario.activeTurnId]).toBe('failed');
        expect(store.getSnapshot().processErrorsByTurn[scenario.activeTurnId]).toContain('503');

        // Retry expand succeeds!
        await store.expandTurn(scenario.activeTurnId);
        expect(store.getSnapshot().processSubscriptionStates[scenario.activeTurnId]).toBe('ready');
        expect(store.getSnapshot().processErrorsByTurn[scenario.activeTurnId]).toBeNull();

        store.dispose();
    });

    it('computes exact O(1) unread counter v and distinguishes smooth vs atomic_replace jumpToBottom()', async () => {
        const scenario = buildLong2000MainScenario({
            sessionId: 'sess_v_jump',
            targetMainCount: 200,
            preset: 'instant',
        });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            pageSize: 50,
            nearBottomJumpThreshold: 25,
        });

        await store.openSession({ pageSize: 50 }); // [151..200]
        const items = store.getSnapshot().items;

        // Scroll slightly up (within 25 rows of bottom) -> v > 0, monotonic non-increasing as we scroll back down
        let prevV = Number.POSITIVE_INFINITY;
        for (const idx of [30, 35, 40, 45]) {
            const cur = store.getSnapshot();
            await store.updateViewportVisibility({
                bottomVisibleIndex: idx,
                isAtBottom: false,
                userInitiated: true,
                cacheEpoch: cur.cacheEpoch,
                windowEpoch: cur.windowEpoch,
                visitEpoch: cur.visitEpoch,
            });
            const v = store.getSnapshot().unreadBelowCount;
            expect(v).toBeLessThanOrEqual(prevV);
            prevV = v;
        }
        expect(store.getSnapshot().unreadBelowCount).toBeGreaterThan(0);

        // Near-bottom jumpToBottom() -> smooth scroll without bumping windowEpoch!
        const epochBeforeNear = store.getSnapshot().windowEpoch;
        const nearHint = await store.jumpToBottom();
        expect(nearHint.mode).toBe('smooth');
        expect(store.getSnapshot().windowEpoch).toBe(epochBeforeNear);
        expect(store.getSnapshot().readingState.mode).toBe('Following');
        expect(store.getSnapshot().unreadBelowCount).toBe(0);

        // Far jump to seq=10 -> then jumpToBottom() MUST use atomic_replace and bump windowEpoch!
        await store.jumpToMainSeq(10, 50);
        expect(store.getSnapshot().l2WindowBounds.toSeq).toBeLessThan(100);
        expect(store.getSnapshot().unreadBelowCount).toBeGreaterThan(50);

        const epochBeforeFar = store.getSnapshot().windowEpoch;
        const farHint = await store.jumpToBottom();
        expect(farHint.mode).toBe('atomic_replace');
        expect(store.getSnapshot().windowEpoch).toBe(epochBeforeFar + 1);
        expect(store.getSnapshot().l2WindowBounds.toSeq).toBe(200);
        expect(store.getSnapshot().readingState.mode).toBe('Following');
        expect(store.getSnapshot().unreadBelowCount).toBe(0);

        store.dispose();
    });

    it('defers minimap landmarks until first stable frame and guards jumpToMainSeq with windowEpoch', async () => {
        const clock = new ManualVirtualClock(1_700_000_000_000);
        const scenario = buildLong2000MainScenario({
            sessionId: 'sess_minimap',
            targetMainCount: 300,
            preset: 'fast',
            clock,
        });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            pageSize: 40,
        });

        await settleWithClock(clock, store.openSession({ pageSize: 40 }));

        // Landmarks MUST NOT have been fetched yet!
        expect(scenario.remote.getMetrics().requestsByEndpoint.getLandmarks).toBe(0);
        expect(store.getSnapshot().landmarksLoaded).toBe(false);

        // Notify first stable frame -> triggers deferred landmarks fetch!
        await settleWithClock(clock, store.notifyFirstStableFrame());
        expect(scenario.remote.getMetrics().requestsByEndpoint.getLandmarks).toBe(1);
        expect(store.getSnapshot().landmarksLoaded).toBe(true);
        expect(store.getSnapshot().landmarks.length).toBeGreaterThan(0);

        // Race test: start a slow loadOlderPage (600~1500ms), then immediately jumpToMainSeq(25) (20ms)!
        scenario.remote.setPreset('slow');
        const slowOlderP = store.loadOlderPage(40);
        await flushMicrotasks(10);

        scenario.remote.setPreset('fast');
        const jumpP = store.jumpToMainSeq(25, 40);
        await flushMicrotasks(10);
        clock.advanceBy(25);
        await settleWithClock(clock, jumpP);

        // Now let the stale slow older page resolve -> windowEpoch guard MUST discard it!
        const olderApplied = await settleWithClock(clock, slowOlderP);
        expect(olderApplied).toBe(false);
        expect(store.getSnapshot().readingState.anchorMainSeq).toBe(25);
        expect(store.getSnapshot().l2WindowBounds.fromSeq).toBeLessThanOrEqual(25);
        expect(store.getSnapshot().l2WindowBounds.toSeq).toBeLessThan(100);

        store.dispose();
    });

    it('isolates multi-tab clearAllV2Caches() via persistent cacheEpoch + IndexedDB + BroadcastChannel (INV-12)', async () => {
        const dbName = `happy-chat-v2-sm-multitab-${Date.now()}`;
        const peers: BroadcastChannelLike[] = [];
        const createChannel = (): BroadcastChannelLike => {
            const ch: BroadcastChannelLike = {
                onmessage: null,
                postMessage(msg: unknown) {
                    for (const peer of peers) {
                        if (peer !== ch) peer.onmessage?.({ data: msg });
                    }
                },
                close() {
                    const idx = peers.indexOf(ch);
                    if (idx !== -1) peers.splice(idx, 1);
                },
            };
            peers.push(ch);
            return ch;
        };

        const repoA = new IndexedDBChatV2Repository({ dbName, createBroadcastChannel: createChannel });
        const repoB = new IndexedDBChatV2Repository({ dbName, createBroadcastChannel: createChannel });

        const clock = new ManualVirtualClock(1_700_000_000_000);
        const scenario = buildLong2000MainScenario({
            sessionId: 'sess_multitab',
            targetMainCount: 120,
            preset: 'fast',
            clock,
        });

        const tabA = new ChatListV2Store({
            accountKey: 'acct_mt',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repoA,
            decrypt: decodeMockPayload,
            pageSize: 30,
        });
        const tabB = new ChatListV2Store({
            accountKey: 'acct_mt',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repoB,
            decrypt: decodeMockPayload,
            pageSize: 30,
        });

        try {
            await settleWithClock(
                clock,
                Promise.all([
                    tabA.openSession({ pageSize: 30 }),
                    tabB.openSession({ pageSize: 30 }),
                ]),
            );

            // Tab A holds draft, outbox, decrypted rows, and captures old epoch for in-flight work!
            tabA.setDraftText('unsent draft text');
            tabA.enqueuePendingOutbox({
                sessionId: scenario.sessionId,
                operationId: 'op_outbox_keep',
                issuedAt: clock.now(),
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_outbox_keep',
                content: encodeMockPayload({ kind: 'markdown', text: 'pending send' }),
            });

            const oldEpoch: CacheEpoch = tabA.getSnapshot().cacheEpoch;
            const sampleRow = tabA.getSnapshot().items[0];
            if (sampleRow.kind === 'main') {
                tabA.decryptMainRow(sampleRow.row, oldEpoch);
            }
            expect(tabA.decryptCache.getPersistedKeys().length).toBeGreaterThan(0);

            // Start slow pagination in Tab A
            scenario.remote.setPreset('slow');
            const staleOlderP = tabA.loadOlderPage(30);
            await flushMicrotasks(10);

            // Tab B executes Clear Cache!
            scenario.remote.setPreset('fast');
            const newEpoch = await settleWithClock(
                clock,
                tabB.clearAllV2Caches({ reloadIfOpen: true }),
            );
            expect(newEpoch).toBe(oldEpoch + 1);

            // Tab A immediately advanced epoch, wiped in-memory caches, and preserved draft + outbox!
            expect(tabA.getSnapshot().cacheEpoch).toBe(newEpoch);
            expect(tabA.decryptCache.getPersistedKeys()).toEqual([]);
            expect(tabA.getSnapshot().draftText).toBe('unsent draft text');
            expect(tabA.getSnapshot().pendingOutboxCount).toBe(1);

            // Stale slow pagination from oldEpoch resolves -> discarded!
            const staleResult = await settleWithClock(clock, staleOlderP);
            expect(staleResult).toBe(false);

            // Stale epoch decrypt & row height write MUST NOT pollute new epoch!
            if (sampleRow.kind === 'main') {
                tabA.decryptMainRow(sampleRow.row, oldEpoch);
                expect(tabA.decryptCache.getPersistedKeys()).toEqual([]);
                const heightKey: RowHeightCacheKey = {
                    accountKey: 'acct_mt',
                    sessionId: scenario.sessionId,
                    stream: 'main',
                    id: sampleRow.row.id,
                    rowRevision: sampleRow.row.rowRevision,
                    effectiveWidth: 390,
                    fontScale: 1,
                    rendererVersion: 'v2.1',
                    layoutMode: 'default',
                    platform: 'web',
                };
                expect(await tabA.saveRowHeight(heightKey, 120, oldEpoch)).toBe(false);
            }

            // Tab B cleanly reloaded fresh latest page under newEpoch!
            expect(tabB.getSnapshot().l2MainRowCount).toBe(30);
            expect(tabB.getSnapshot().readingState.mode).toBe('Following');
        } finally {
            tabA.dispose();
            tabB.dispose();
            repoA.dispose();
            repoB.dispose();
        }
    });

    it('recovers from requiresSnapshotReset even when first recovery snapshot returns 503', async () => {
        const scenario = buildCallbackRedactResetScenario({ preset: 'instant' });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            pageSize: 50,
        });

        await store.openSession();
        const beforeResetCount = store.getSnapshot().latestMainSeq;

        // Disconnect WS while server appends post-compaction messages & advances minRetainedChangeSeq!
        scenario.remote.simulateWsDisconnect(scenario.sessionId);
        scenario.triggerSnapshotReset(4);
        scenario.remote.injectNextError('getMainPage', 'http_503', 1);

        await expect(store.catchUpMainChanges()).rejects.toMatchObject({ code: 'http_503' });
        expect(store.getSnapshot().resetState).toBe('recovery_failed');
        expect(store.getSnapshot().needsMainCatchUp).toBe(true);

        // Retry catchUpMainChanges -> recovers cleanly to 'ready' with post-compaction messages!
        const recovery = await store.catchUpMainChanges();
        expect(recovery.requiresSnapshotReset).toBe(true);
        expect(store.getSnapshot().resetState).toBe('ready');
        expect(store.getSnapshot().latestMainSeq).toBe(beforeResetCount + 4);

        // Verify redacted row still preserves immutable readableThrough (P0-B)
        const redactedItem = store
            .getSnapshot()
            .items.find((i) => i.kind === 'main' && i.row.id === scenario.redactedMainId);
        expect(redactedItem?.kind === 'main' && redactedItem.row.isReadable).toBe(true);

        store.dispose();
    });

    it('retries idempotently when sendUserMessage hits commit_response_lost (INV-05)', async () => {
        const clock = new ImmediateVirtualClock();
        const server = new ReferenceChatV2Server({ sessionId: 'sess_idem', now: () => clock.now() });
        const remote = new MockChatV2RemoteSource({
            seed: 88,
            preset: 'commit_response_lost',
            clock,
            servers: [server],
        });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_1',
            sessionId: 'sess_idem',
            remote,
            repository: repo,
        });
        await store.openSession();

        const msgPayload = {
            operationId: 'op_user_retry_1',
            localId: 'loc_user_retry_1',
            content: encodeMockPayload({ kind: 'markdown', text: 'Idempotent hello' }),
        };

        await expect(store.sendUserMessage(msgPayload)).rejects.toMatchObject({
            code: 'commit_response_lost',
            committedOnServer: true,
        });
        const receipt = await store.sendUserMessage(msgPayload);
        expect(receipt.status).toBe('applied');
        await flushMicrotasks();

        expect(store.getSnapshot().totalReadable).toBe(1);
        expect(store.getSnapshot().l2MainRowCount).toBe(1);

        store.dispose();
    });

    it('enforces VersionedDecryptCache LRU cap, rowRevision isolation, and async stale-epoch rejection', async () => {
        let currentEpoch: CacheEpoch = 1;
        let decryptCalls = 0;
        const cache = new VersionedDecryptCache<string>({
            accountKey: 'acct_dec',
            getCurrentEpoch: () => currentEpoch,
            decrypt: (c) => {
                decryptCalls += 1;
                return `plain:${c.c}`;
            },
            maxEntries: 16,
        });

        // Cache hit on identical (id, rowRevision); miss on bumped rowRevision
        const v1 = cache.getOrDecrypt(
            { sessionId: 's1', stream: 'main', id: 'm1', rowRevision: 1 },
            { t: 'encrypted', c: 'c_v1' },
            1,
        );
        const v1Hit = cache.getOrDecrypt(
            { sessionId: 's1', stream: 'main', id: 'm1', rowRevision: 1 },
            { t: 'encrypted', c: 'c_v1' },
            1,
        );
        const v2 = cache.getOrDecrypt(
            { sessionId: 's1', stream: 'main', id: 'm1', rowRevision: 2 },
            { t: 'encrypted', c: 'c_v2' },
            1,
        );
        expect(v1).toBe('plain:c_v1');
        expect(v1Hit).toBe('plain:c_v1');
        expect(v2).toBe('plain:c_v2');
        expect(decryptCalls).toBe(2);

        // Fill beyond maxEntries=16 -> strictly bounded LRU size
        for (let i = 0; i < 30; i++) {
            cache.getOrDecrypt(
                { sessionId: 's1', stream: 'main', id: `lru_${i}`, rowRevision: 1 },
                { t: 'encrypted', c: `payload_${i}` },
                1,
            );
        }
        expect(cache.getStats().size).toBe(16);
        expect(cache.getStats().evictions).toBeGreaterThan(0);

        // Async decrypt starting under epoch 1 while epoch advances to 2 mid-flight MUST NOT cache!
        let releaseAsync!: () => void;
        const asyncWork = cache.getOrDecryptAsync(
            { sessionId: 's1', stream: 'main', id: 'm_async', rowRevision: 1 },
            { t: 'encrypted', c: 'async_cipher' },
            1,
            async (c) => {
                await new Promise<void>((r) => {
                    releaseAsync = r;
                });
                return `async:${c.c}`;
            },
        );
        await Promise.resolve();
        currentEpoch = 2;
        cache.clearAll();
        releaseAsync();

        const res = await asyncWork;
        expect(res).toEqual({ cached: false, value: 'async:async_cipher' });
        expect(cache.getPersistedKeys()).toEqual([]);
        expect(cache.getStats().staleEpochRejections).toBeGreaterThan(0);
    });
});

// ============================================================================
// Deterministic Seeded Fuzzing Cross-Check Against Independent `naiveOracle.ts`
// ============================================================================

describe('ChatListV2Store vs Independent Naive Oracle (deterministic seeded fuzzing)', () => {
    const seeds = [101, 202, 303, 404, 505];

    it.each(seeds)(
        'converges identically to Naive Oracle across all provider fixtures under lossy_reorder + reconnect + clearCache (seed=%i)',
        async (seed) => {
            const rng = createSeededRng(seed);
            const fixtures = [
                ...getAllProviderFixtures(),
                generateRandomValidScenario(seed, 4),
            ];

            for (const fixture of fixtures) {
                const oracle = evaluateNaiveOracle(fixture.oracleEvents);

                const initialTs = fixture.commands[0]?.issuedAt ?? 1_700_000_000_000;
                const clock = new ManualVirtualClock(initialTs);
                const server = new ReferenceChatV2Server({
                    sessionId: fixture.sessionId,
                    now: () => clock.now(),
                });
                const remote = new MockChatV2RemoteSource({
                    seed: seed + Math.floor(rng() * 1000),
                    preset: 'lossy_reorder',
                    clock,
                    servers: [server],
                });
                const repo = new InMemoryChatV2Repository();

                const store = new ChatListV2Store({
                    accountKey: `acct_${seed}`,
                    sessionId: fixture.sessionId,
                    remote,
                    repository: repo,
                    pageSize: 200,
                    l2MaxRows: 250,
                });

                await settleWithClock(clock, store.openSession({ pageSize: 200 }));

                // Execute all fixture commands live while WS experiences drops, duplicates, and reorders!
                const midPoint = Math.floor(fixture.commands.length / 2);
                for (let i = 0; i < fixture.commands.length; i++) {
                    const cmd = fixture.commands[i];
                    if (cmd.issuedAt > clock.now()) {
                        clock.advanceBy(cmd.issuedAt - clock.now());
                    }
                    const receipt = server.executeCommand(cmd);
                    expect(receipt.status).toBe('applied');
                    if (i === midPoint) {
                        // Simulate mid-stream disconnect & reconnect!
                        remote.simulateWsDisconnect(fixture.sessionId);
                        clock.advanceBy(100);
                        remote.simulateWsReconnect(fixture.sessionId);
                    }
                    clock.advanceBy(25);
                    await flushMicrotasks(2);
                }

                // Flush remaining reordered WS and reconcile cleanly
                remote.flushPendingWs();
                clock.flushAll();
                await flushMicrotasks(12);

                await settleWithClock(clock, store.catchUpMainChanges());

                // 1. Assert collapsed main ID sequence matches Oracle (INV-01 & INV-10)!
                const collapsedSnap = store.getSnapshot();
                const collapsedMainIds = collapsedSnap.items
                    .filter((i) => i.kind === 'main')
                    .map((i) => i.row.id);
                expect(collapsedMainIds).toEqual(oracle.getCollapsedMainIds());

                // 2. Expand ALL turns and compare full expanded timeline & logical part uniqueness (INV-02)!
                const expandedTurnSet = new Set<string>(fixture.turnIds);
                for (const turnId of fixture.turnIds) {
                    await settleWithClock(clock, store.expandTurn(turnId, 200));
                }

                const expandedSnap = store.getSnapshot();
                const storeExpandedEntries = expandedSnap.items
                    .filter((i) => i.kind === 'main' || i.kind === 'process')
                    .map((i) => (i.kind === 'main' ? `main:${i.row.id}` : `proc:${i.row.id}`));

                const oracleExpandedEntries = oracle
                    .getExpandedTimeline(expandedTurnSet)
                    .map((e) => (e.kind === 'main' ? `main:${e.id}` : `proc:${e.id}`));

                expect(storeExpandedEntries).toEqual(oracleExpandedEntries);

                // 3. Verify `v` unread counter matches Oracle at EVERY single index (INV-03 & INV-04)!
                let lastV = Number.POSITIVE_INFINITY;
                for (let idx = 0; idx < expandedSnap.items.length; idx++) {
                    const cur = store.getSnapshot();
                    await store.updateViewportVisibility({
                        bottomVisibleIndex: idx,
                        isAtBottom: false,
                        userInitiated: true,
                        cacheEpoch: cur.cacheEpoch,
                        windowEpoch: cur.windowEpoch,
                        visitEpoch: cur.visitEpoch,
                    });
                    const actualV = store.getSnapshot().unreadBelowCount;
                    const expectedV = oracle.countUnreadAtExpandedIndex(expandedTurnSet, idx);
                    expect(actualV).toBe(expectedV);
                    expect(actualV).toBeLessThanOrEqual(lastV);
                    lastV = actualV;
                }

                // 4. Verify Clear Cache + Reload produces IDENTICAL collapsed & expanded projection (INV-13)!
                remote.setPreset('instant');
                await settleWithClock(clock, store.clearAllV2Caches({ reloadIfOpen: true }));

                for (const turnId of fixture.turnIds) {
                    await settleWithClock(clock, store.expandTurn(turnId, 200));
                }

                const afterClearEntries = store
                    .getSnapshot()
                    .items.filter((i) => i.kind === 'main' || i.kind === 'process')
                    .map((i) => (i.kind === 'main' ? `main:${i.row.id}` : `proc:${i.row.id}`));
                expect(afterClearEntries).toEqual(oracleExpandedEntries);

                // 5. Verify final card states match Oracle!
                const actualCardStates = new Map<string, string>();
                for (const item of store.getSnapshot().items) {
                    if (item.kind === 'main' && item.row.itemType === 'card' && item.row.cardId && item.row.cardState) {
                        actualCardStates.set(item.row.cardId, item.row.cardState);
                    }
                }
                expect(actualCardStates).toEqual(oracle.getFinalCardStates());

                store.dispose();
            }
        },
    );
});

// ============================================================================
// Targeted Regression Counterexamples R1 ~ R9, R13 ~ R16 & Auto-Converging Oracle (P1-6 / P1-7)
// (R10, R11, R12 & P1-4 are covered in `repository/v2Repository.test.ts`;
//  P1-5 is covered in `mockRemoteSource.test.ts`.)
// ============================================================================

describe('Phase 1 Audit Regression Suite (R1~R9, R13~R16 & P1-6 Auto-Converging Oracle)', () => {
    function seedLinearMainMessages(
        server: ReferenceChatV2Server,
        sessionId: string,
        count: number,
        startTs = 1_700_000_000_000,
    ): string[] {
        const ids: string[] = [];
        for (let i = 1; i <= count; i++) {
            const id = `m_${i}`;
            ids.push(id);
            const r = server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_seed_${i}`,
                localId: `loc_seed_${i}`,
                mainId: id,
                content: encodeMockPayload({ kind: 'markdown', text: `secret_msg_${i}` }),
                issuedAt: startTs + i * 10,
            });
            expect(r.status).toBe('applied');
        }
        return ids;
    }

    it('R1: ordinary held stale around_seq HTTP response MUST NOT overwrite a newer redacted version in L1 or L2', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r1';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 40);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r1',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
            l2MaxRows: 30,
        });

        await store.openSession({ pageSize: 10 });
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 31, toSeq: 40 });

        // Pause around_seq(20) AFTER server snapshot is taken (so snapshot holds pre-redaction `secret_msg_20`!)
        const held = remote.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'around_seq',
        });
        const jumpPromise = store.jumpToMainSeq(20, 10);
        await held.arrived;

        // While stale HTTP response is in flight, redact m_20 on server and let WS deliver the newer redacted row!
        const redactedRow = server.redactMainRowInPlace(
            'm_20',
            encodeMockPayload({ kind: 'redacted', text: '[REDACTED]' }),
        );
        expect(redactedRow.rowRevision).toBe(2);
        await flushMicrotasks(12);

        // Now release the stale pre-redaction around_seq HTTP response!
        held.release();
        await jumpPromise;
        await flushMicrotasks(12);

        // Stale pre-redaction HTTP response MUST NOT overwrite L1 or leak original text into L2!
        const persistedAfterStale = await repo.getMainRowById('acct_r1', sessionId, 'm_20');
        expect(persistedAfterStale?.rowRevision).toBeGreaterThanOrEqual(2);
        expect(decodeMockPayload(persistedAfterStale!.content).text).toBe('[REDACTED]');
        for (const item of store.getSnapshot().items) {
            if (item.kind === 'main' && item.row.id === 'm_20') {
                expect(item.row.rowRevision).toBeGreaterThanOrEqual(2);
                expect(decodeMockPayload(item.row.content).text).toBe('[REDACTED]');
            }
        }

        // Fresh jump to seq=20 now loads m_20 into L2 strictly with the redacted version!
        await store.jumpToMainSeq(20, 10);
        const l2Row = store
            .getSnapshot()
            .items.find((i) => i.kind === 'main' && i.row.id === 'm_20');
        expect(l2Row?.kind).toBe('main');
        if (l2Row?.kind === 'main') {
            expect(l2Row.row.rowRevision).toBeGreaterThanOrEqual(2);
            expect(decodeMockPayload(l2Row.row.content).text).toBe('[REDACTED]');
        }

        store.dispose();
    });

    it('R2: after main snapshot reset succeeds, releasing pre-reset held HTTP around_seq and stale WS MUST NOT resurrect redacted content', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r2';
        const server = new ReferenceChatV2Server({
            sessionId,
            now: () => clock.now(),
        });
        seedLinearMainMessages(server, sessionId, 30);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r2',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
            l2MaxRows: 30,
        });

        await store.openSession({ pageSize: 10 });

        // Capture a pre-reset around_seq(15) HTTP snapshot containing original `secret_msg_15`
        const heldOldHttp = remote.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'around_seq',
        });
        const oldJump = store.jumpToMainSeq(15, 10);
        await heldOldHttp.arrived;

        // Disconnect WS, redact m_15, append messages, and advance server minRetainedChangeSeq -> triggers requiresSnapshotReset!
        remote.simulateWsDisconnect(sessionId);
        const staleRowCopy = server.getAllMainRows().find((r) => r.id === 'm_15')!;
        expect(decodeMockPayload(staleRowCopy.content).text).toBe('secret_msg_15');

        server.redactMainRowInPlace(
            'm_15',
            encodeMockPayload({ kind: 'redacted', text: '[REDACTED_R2]' }),
        );
        for (let i = 31; i <= 42; i++) {
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_r2_pad_${i}`,
                localId: `loc_r2_pad_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `msg_${i}` }),
                issuedAt: clock.now(),
            });
        }
        server.advanceMinRetainedChangeSeq(server.getSessionWatermark().mainChangeSeq);

        // Reconnect and perform reset recovery!
        remote.simulateWsReconnect(sessionId);
        const catchUpRes = await store.catchUpMainChanges();
        expect(catchUpRes.requiresSnapshotReset).toBe(true);
        expect(store.getSnapshot().resetState).toBe('ready');

        // Release the pre-reset held HTTP around_seq response (must be rejected by syncEpoch/windowEpoch gate!)
        heldOldHttp.release();
        await oldJump;
        await flushMicrotasks(10);

        // Fetch m_15 cleanly via jumpToMainSeq and verify original text NEVER resurrected in L1 or L2!
        await store.jumpToMainSeq(15, 10);
        const l2Row = store
            .getSnapshot()
            .items.find((i) => i.kind === 'main' && i.row.id === 'm_15');
        expect(l2Row?.kind).toBe('main');
        if (l2Row?.kind === 'main') {
            expect(l2Row.row.rowRevision).toBeGreaterThanOrEqual(2);
            expect(decodeMockPayload(l2Row.row.content).text).toBe('[REDACTED_R2]');
        }
        const persisted = await repo.getMainRowById('acct_r2', sessionId, 'm_15');
        expect(persisted?.rowRevision).toBeGreaterThanOrEqual(2);
        expect(decodeMockPayload(persisted!.content).text).toBe('[REDACTED_R2]');

        store.dispose();
    });

    it('R3: dual-stream (main & process) reset 503 keeps recovery_failed barrier across stale writes AND across store reopen until recovery succeeds', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r3';
        const server = new ReferenceChatV2Server({
            sessionId,
            now: () => clock.now(),
        });

        // Seed 20 main messages + one turn with process steps (so pageSize=10 loads [12..21], leaving seq=3 remote!)
        seedLinearMainMessages(server, sessionId, 20);
        const turnId = 'turn_r3';
        const beginRec = server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_r3_start',
            turnId,
            capsuleMainId: 'cap_r3',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'R3 turn' }),
            issuedAt: clock.now(),
        });
        expect(beginRec.status).toBe('applied');
        const batch1 = server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_r3_p_batch1',
            turnId,
            producerEpoch: 1,
            parts: Array.from({ length: 12 }, (_, idx) => ({
                id: `p_r3_${idx + 1}`,
                partId: `lp_r3_${idx + 1}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `proc_${idx + 1}` }),
            })),
            issuedAt: clock.now(),
        });
        expect(batch1.status).toBe('applied');

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r3',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
            processPageSize: 5,
        });

        await store.openSession({ pageSize: 10 });
        await store.expandTurn(turnId, 5);
        expect(store.getSnapshot().resetState).toBe('ready');
        expect(store.getSnapshot().processResetStatesByTurn[turnId]).toBe('ready');

        // Hold BOTH an in-flight older main page AND an in-flight older process page BEFORE dual reset starts!
        const heldMain = remote.pauseNext('afterSnapshot', { endpoint: 'getMainPage' });
        const staleMainJump = store.jumpToMainSeq(3, 5);
        await heldMain.arrived;

        const heldProc = remote.pauseNext('afterSnapshot', {
            endpoint: 'getProcessPage',
            turnId,
            mode: 'before_seq',
        });
        const staleProcOlder = store.loadOlderProcessPage(turnId, 5);
        await heldProc.arrived;

        // Disconnect WS and advance retention watermarks on BOTH main and process -> triggers requiresSnapshotReset!
        remote.simulateWsDisconnect(sessionId);
        for (let i = 21; i <= 28; i++) {
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_r3_m_${i}`,
                localId: `loc_r3_m_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `main_${i}` }),
                issuedAt: clock.now(),
            });
        }
        const batch2 = server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_r3_p_batch2',
            turnId,
            producerEpoch: 1,
            parts: Array.from({ length: 8 }, (_, idx) => ({
                id: `p_r3_${idx + 13}`,
                partId: `lp_r3_${idx + 13}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `proc_${idx + 13}` }),
            })),
            issuedAt: clock.now(),
        });
        expect(batch2.status).toBe('applied');
        server.advanceMinRetainedChangeSeq(server.getSessionWatermark().mainChangeSeq);
        server.advanceProcessMinRetainedChangeSeq(turnId, '999999');

        // Inject 503 on BOTH main & process snapshot reset fetches!
        remote.injectNextError({ endpoint: 'getMainPage' }, 'http_503');
        remote.injectNextError({ endpoint: 'getProcessPage', turnId }, 'http_503');

        await expect(store.catchUpMainChanges()).rejects.toThrow();
        await expect(store.catchUpProcessChanges(turnId)).rejects.toThrow();

        expect(store.getSnapshot().resetState).toBe('recovery_failed');
        expect(store.getSnapshot().processResetStatesByTurn[turnId]).toBe('recovery_failed');

        // Releasing BOTH pre-reset HTTP responses MUST NOT commit while in recovery_failed!
        heldMain.release();
        heldProc.release();
        await Promise.all([staleMainJump, staleProcOlder]);
        expect(store.getSnapshot().l2MainRowCount).toBe(0);
        expect(
            store.getSnapshot().items.filter((i) => i.kind === 'process' && i.row.turnId === turnId)
                .length,
        ).toBe(0);
        expect(store.getSnapshot().resetState).toBe('recovery_failed');
        expect(store.getSnapshot().processResetStatesByTurn[turnId]).toBe('recovery_failed');

        // Persisted state MUST record recovery_failed for both main & process!
        const persistedBefore = await repo.getSessionState('acct_r3', sessionId);
        expect(persistedBefore?.resetState).toBe('recovery_failed');
        const persistedTurnBefore = await repo.getTurnProcessState('acct_r3', sessionId, turnId);
        expect(persistedTurnBefore?.resetState).toBe('recovery_failed');
        store.dispose();

        // Reopen a brand-new Store instance against the same Repository while offline -> MUST retain `recovery_failed` barrier!
        remote.setPreset('offline');
        const reopened = new ChatListV2Store({
            accountKey: 'acct_r3',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
            processPageSize: 10,
        });
        await reopened.setOnline(false);
        await reopened.openSession({ pageSize: 10 });
        expect(reopened.getSnapshot().resetState).toBe('recovery_failed');
        expect(reopened.getSnapshot().l2MainRowCount).toBe(0);
        await reopened.expandTurn(turnId, 10);
        expect(reopened.getSnapshot().processResetStatesByTurn[turnId]).toBe('recovery_failed');

        // Now restore network -> catchUpMainChanges & catchUpProcessChanges succeed and lift barriers cleanly!
        remote.setPreset('instant');
        await reopened.setOnline(true);
        await reopened.catchUpMainChanges();
        await reopened.catchUpProcessChanges(turnId);
        expect(reopened.getSnapshot().resetState).toBe('ready');
        expect(reopened.getSnapshot().processResetStatesByTurn[turnId]).toBe('ready');
        expect(reopened.getSnapshot().latestMainSeq).toBe(29);
        const procCount = reopened
            .getSnapshot()
            .items.filter((i) => i.kind === 'process' && i.row.turnId === turnId).length;
        expect(procCount).toBeGreaterThanOrEqual(10);

        // Also verify P1-2 / Mutation #6: stale process older-page HTTP from a previous expandGeneration
        // is rejected after collapse (which reclaims in-memory process rows) + re-expand!
        const heldGen = remote.pauseNext('afterSnapshot', {
            endpoint: 'getProcessPage',
            turnId,
            mode: 'before_seq',
        });
        const staleGenReq = reopened.loadOlderProcessPage(turnId, 5);
        await heldGen.arrived;

        reopened.collapseTurn(turnId);
        expect(
            reopened.getSnapshot().items.filter((i) => i.kind === 'process' && i.row.turnId === turnId)
                .length,
        ).toBe(0);
        await reopened.expandTurn(turnId, 5);
        const countAfterReexpand = reopened
            .getSnapshot()
            .items.filter((i) => i.kind === 'process' && i.row.turnId === turnId).length;

        heldGen.release();
        expect(await staleGenReq).toBe(false);
        expect(
            reopened.getSnapshot().items.filter((i) => i.kind === 'process' && i.row.turnId === turnId)
                .length,
        ).toBe(countAfterReexpand);

        reopened.dispose();
    });

    it('R4: process reconnect ACK with ZERO subsequent process events independently triggers catch-up and converges 2 -> 5 rows', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r4';
        const turnId = 'turn_r4';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        const beginRec = server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_r4_start',
            turnId,
            capsuleMainId: 'cap_r4',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'R4' }),
            issuedAt: clock.now(),
        });
        expect(beginRec.status).toBe('applied');
        const batch1 = server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_r4_p_b1',
            turnId,
            producerEpoch: 1,
            parts: [1, 2].map((i) => ({
                id: `p_r4_${i}`,
                partId: `lp_r4_${i}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${i}` }),
            })),
            issuedAt: clock.now(),
        });
        expect(batch1.status).toBe('applied');

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_r4',
            sessionId,
            remote,
            repository: repo,
        });

        await store.openSession();
        expect(store.getSnapshot().expandedTurnIds).toContain(turnId);
        expect(store.getSnapshot().items.filter((i) => i.kind === 'process').length).toBe(2);

        // Disconnect WS, add 3 more process steps while offline, then reconnect WS with ZERO new events afterwards!
        remote.simulateWsDisconnect(sessionId);
        const batch2 = server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_r4_p_b2',
            turnId,
            producerEpoch: 1,
            parts: [3, 4, 5].map((i) => ({
                id: `p_r4_${i}`,
                partId: `lp_r4_${i}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${i}` }),
            })),
            issuedAt: clock.now(),
        });
        expect(batch2.status).toBe('applied');

        // Reconnect ONLY (NO manual catchUpProcessChanges, NO further server writes!)
        remote.simulateWsReconnect(sessionId);
        await flushMicrotasks(24);

        const procIds = store
            .getSnapshot()
            .items.filter((i) => i.kind === 'process')
            .map((i) => i.row.id);
        expect(procIds).toEqual(['p_r4_1', 'p_r4_2', 'p_r4_3', 'p_r4_4', 'p_r4_5']);

        store.dispose();
    });

    it('R5: navigate_away while initial latest page is in flight prevents auto-expand and leaves 0 process subscriptions', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const scenario = buildStreamingLargeTurnScenario({
            sessionId: 'sess_r5',
            stepCount: 20,
            preset: 'instant',
            clock,
        });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_r5',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
        });

        const heldLatest = scenario.remote.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const openPromise = store.openSession();
        await heldLatest.arrived;

        // User navigates away BEFORE initial latest response arrives!
        store.onSessionLifecycle('navigate_away');
        expect(store.getSnapshot().isOpen).toBe(false);

        // Now release the stale initial latest response
        heldLatest.release();
        await openPromise;
        await flushMicrotasks(12);

        const snap = store.getSnapshot();
        expect(snap.isOpen).toBe(false);
        expect(snap.expandedTurnIds).toEqual([]);
        expect(scenario.server.getActiveProcessSubscriptionCount()).toBe(0);

        store.dispose();
    });

    it('R6: restoring top=46, bottom=50 (wasAtBottom=true) after 2 background messages yields anchor=46, bottom=50, v=2', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r6';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 50);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        // Session 1: open at 50 messages, viewport shows top=46 and bottom=50 (at bottom)
        const store1 = new ChatListV2Store({
            accountKey: 'acct_r6',
            sessionId,
            remote,
            repository: repo,
            pageSize: 30,
        });
        await store1.openSession({ pageSize: 30 });
        const snap1 = store1.getSnapshot();
        const row46 = snap1.items.find((i) => i.kind === 'main' && i.row.mainSeq === 46)!;
        const idx50 = snap1.items.findIndex((i) => i.kind === 'main' && i.row.mainSeq === 50);
        expect(row46.kind).toBe('main');
        await store1.updateViewportVisibility({
            topAnchor: {
                mainId: row46.kind === 'main' ? row46.row.id : '',
                mainSeq: 46,
                offsetFromVisibleTop: 12,
            },
            bottomVisibleIndex: idx50,
            isAtBottom: true,
            userInitiated: true,
            cacheEpoch: snap1.cacheEpoch,
            windowEpoch: snap1.windowEpoch,
            visitEpoch: snap1.visitEpoch,
        });
        store1.dispose();

        // While user is away, 2 new messages (51, 52) arrive on server!
        for (let i = 51; i <= 52; i++) {
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_r6_bg_${i}`,
                localId: `loc_r6_bg_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `bg_${i}` }),
                issuedAt: clock.now(),
            });
        }

        // Session 2: reopen -> MUST pin top anchor 46, preserve bottom boundary 50, and compute EXACT v=2 (NOT v=6!)
        const store2 = new ChatListV2Store({
            accountKey: 'acct_r6',
            sessionId,
            remote,
            repository: repo,
            pageSize: 30,
        });
        await store2.openSession({ pageSize: 30 });
        const snap2 = store2.getSnapshot();
        expect(snap2.readingState.mode).toBe('ReadingHistory');
        expect(snap2.readingState.anchorMainSeq).toBe(46);
        expect(snap2.readingState.bottomVisibleBoundary.mainSeq).toBe(50);
        expect(snap2.unreadBelowCount).toBe(2);

        store2.dispose();
    });

    it('R7: offline jumpToBottom() when missing server tail MUST NOT fabricate Following or v=0', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r7';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 20);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r7',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
        });
        await store.openSession({ pageSize: 10 });
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 11, toSeq: 20 });

        // Scroll up to ReadingHistory at seq 15
        const snapR7 = store.getSnapshot();
        const row15 = snapR7.items.find((i) => i.kind === 'main' && i.row.mainSeq === 15)!;
        const idx15 = snapR7.items.findIndex((i) => i.kind === 'main' && i.row.mainSeq === 15);
        await store.updateViewportVisibility({
            topAnchor: {
                mainId: row15.kind === 'main' ? row15.row.id : '',
                mainSeq: 15,
                offsetFromVisibleTop: 0,
            },
            bottomVisibleIndex: idx15,
            isAtBottom: false,
            userInitiated: true,
            cacheEpoch: snapR7.cacheEpoch,
            windowEpoch: snapR7.windowEpoch,
            visitEpoch: snapR7.visitEpoch,
        });

        // Message 21 arrives (store learns latestMainSeq=21, totalReadable=21 via WS, while L2 is still [11..20] or let's jump back first so L2=[1..10] while latest=21)
        await store.jumpToMainSeq(5, 10);
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 10 });

        // Receive watermark for msg 21, then go offline while local cache only has [1..20] (missing 21!)
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_r7_21',
            localId: 'loc_r7_21',
            mainId: 'm_21',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_21' }),
            issuedAt: clock.now(),
        });
        await flushMicrotasks(8);
        // Simulate offline missing tail: remove m_21 from L1 while sessionState still knows latestMainSeq=21
        const epoch = await repo.getCacheEpoch('acct_r7');
        const rows11to20 = server.getAllMainRows().slice(10, 20);
        const repo2 = new InMemoryChatV2Repository();
        await repo2.upsertMainRowsAtomic({
            accountKey: 'acct_r7',
            sessionId,
            expectedCacheEpoch: epoch,
            rows: rows11to20,
            statePatch: {
                incomingCoverage: {
                    coveredFromSeq: 11,
                    coveredToSeq: 20,
                    snapshotChangeSeq: '20',
                },
                appliedChangeCursor: '20',
                observedHighWatermark: '21',
                sessionWatermarkChangeSeq: '21',
                latestMainSeq: 21,
                oldestMainSeq: 1,
                totalReadable: 21,
                hasInitializedMainCursor: true,
            },
        });
        store.dispose();

        remote.setPreset('offline');
        const offlineStore = new ChatListV2Store({
            accountKey: 'acct_r7',
            sessionId,
            remote,
            repository: repo2,
            pageSize: 10,
        });
        const openRes = await offlineStore.openSession({ pageSize: 10 });
        expect(openRes.remoteSynced).toBe(false);

        const hint = await offlineStore.jumpToBottom();
        const snap = offlineStore.getSnapshot();
        expect(hint.reachedServerLatest).toBe(false);
        expect(snap.readingState.mode).toBe('ReadingHistory');
        expect(snap.unreadBelowCount).toBe(1);
        expect(snap.showJumpToBottomButton).toBe(true);

        offlineStore.dispose();
    });

    it('R8: under tight L2 budget, bidirectional paging preserves true visible anchor inside L2, targets exact AnchorTransaction, and rejects stale viewport callbacks', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r8';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 35);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r8',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
            l2MaxRows: 10,
        });

        await store.openSession({ pageSize: 10 });
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 26, toSeq: 35 });

        // Pin true visible anchor at m_30 with offsetFromVisibleTop=5 (visible bottom also at m_30)
        const snapInit = store.getSnapshot();
        const idx30 = snapInit.items.findIndex((i) => i.kind === 'main' && i.row.mainSeq === 30);
        expect(idx30).toBeGreaterThanOrEqual(0);
        await store.updateViewportVisibility({
            topAnchor: { mainId: 'm_30', mainSeq: 30, offsetFromVisibleTop: 5 },
            bottomVisibleIndex: idx30,
            isAtBottom: false,
            userInitiated: true,
            windowEpoch: snapInit.windowEpoch,
            visitEpoch: snapInit.visitEpoch,
            cacheEpoch: snapInit.cacheEpoch,
        });

        // Load older [16..25] -> tight l2MaxRows=10 MUST keep m_30 pinned ([21..30]), NEVER evict m_30!
        const loaded = await store.loadOlderPage(10);
        expect(loaded).toBe(true);
        const snapAfter = store.getSnapshot();
        expect(snapAfter.l2WindowBounds).toEqual({ fromSeq: 21, toSeq: 30 });
        expect(snapAfter.items.some((i) => i.kind === 'main' && i.row.id === 'm_30')).toBe(true);
        expect(snapAfter.readingState.activeAnchorTransaction?.reason).toBe('prepend');
        expect(snapAfter.readingState.activeAnchorTransaction?.itemId).toBe('m_30');
        expect(snapAfter.readingState.activeAnchorTransaction?.targetViewportY).toBe(5);

        // Stale windowEpoch viewport callback MUST be rejected!
        const staleAccepted = await store.updateViewportVisibility({
            topAnchor: { mainId: 'm_26', mainSeq: 26, offsetFromVisibleTop: 99 },
            isAtBottom: true,
            cacheEpoch: snapAfter.cacheEpoch,
            windowEpoch: snapAfter.windowEpoch - 1,
            visitEpoch: snapAfter.visitEpoch,
        });
        expect(staleAccepted).toBe(false);
        expect(store.getSnapshot().readingState.anchorMainSeq).toBe(30);

        store.dispose();
    });

    it('R9: Repository persistence failure does NOT advance appliedChangeCursor and sets needsMainCatchUp so subsequent catch-up recovers the message', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r9';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 20);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r9',
            sessionId,
            remote,
            repository: repo,
            pageSize: 20,
        });
        await store.openSession({ pageSize: 20 });
        expect(store.getSnapshot().appliedChangeCursor).toBe('20');

        // Inject a transient Repository write failure on the next upsertMainRowsAtomic!
        const origUpsert = repo.upsertMainRowsAtomic.bind(repo);
        let failNext = true;
        repo.upsertMainRowsAtomic = async (input) => {
            if (failNext) {
                failNext = false;
                throw new Error('simulated_disk_full');
            }
            return origUpsert(input);
        };

        // Emit msg 21 via server -> WS attempts persistence -> fails!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_r9_21',
            localId: 'loc_r9_21',
            mainId: 'm_21',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_21_recovered' }),
            issuedAt: clock.now(),
        });
        await flushMicrotasks(12);

        // Durable appliedChangeCursor MUST STILL BE '20' and needsMainCatchUp === true!
        expect(store.getSnapshot().appliedChangeCursor).toBe('20');
        expect(store.getSnapshot().needsMainCatchUp).toBe(true);
        expect(await repo.getMainRowById('acct_r9', sessionId, 'm_21')).toBeNull();

        // Subsequent catchUpMainChanges() MUST cleanly fetch and persist msg 21!
        const res = await store.catchUpMainChanges();
        expect(res.appliedCount).toBe(1);
        expect(store.getSnapshot().appliedChangeCursor).toBe('21');
        expect(store.getSnapshot().needsMainCatchUp).toBe(false);
        expect((await repo.getMainRowById('acct_r9', sessionId, 'm_21'))?.id).toBe('m_21');

        store.dispose();
    });

    it('R13: after Clear Cache, stale-epoch decrypt, rowHeight save, and viewport callbacks are ALL rejected with zero resurrection', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r13';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 10);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r13',
            sessionId,
            remote,
            repository: repo,
        });
        await store.openSession();

        const snapBefore = store.getSnapshot();
        const oldEpoch = snapBefore.cacheEpoch;
        const oldRow = snapBefore.items.find((i) => i.kind === 'main')!;
        expect(oldRow.kind).toBe('main');

        // Clear cache WITHOUT reloading!
        await store.clearAllV2Caches({ reloadIfOpen: false });
        expect(store.getSnapshot().cacheEpoch).toBe(oldEpoch + 1);

        // 1. Old-epoch decrypt MUST NOT pollute persisted decrypt cache!
        if (oldRow.kind === 'main') {
            store.decryptMainRow(oldRow.row, oldEpoch);
        }
        expect(store.decryptCache.getPersistedKeys()).toEqual([]);

        // 2. Old-epoch saveRowHeight MUST be rejected!
        const heightKey: RowHeightCacheKey = {
            accountKey: 'acct_r13',
            sessionId,
            stream: 'main',
            id: oldRow.kind === 'main' ? oldRow.row.id : 'm_1',
            rowRevision: 1,
            effectiveWidth: 390,
            fontScale: 1,
            rendererVersion: 'v2.1',
            layoutMode: 'mobile',
            platform: 'ios',
        };
        const savedHeight = await store.saveRowHeight(heightKey, 84, oldEpoch);
        expect(savedHeight).toBe(false);
        expect((await repo.getRowHeights([heightKey])).size).toBe(0);

        // 3. Old-epoch viewport callback MUST be rejected & leave ReadingPosition empty!
        const vpAccepted = await store.updateViewportVisibility({
            topAnchor: { mainId: 'm_1', mainSeq: 1, offsetFromVisibleTop: 0 },
            isAtBottom: false,
            cacheEpoch: oldEpoch,
            windowEpoch: snapBefore.windowEpoch,
            visitEpoch: snapBefore.visitEpoch,
        });
        expect(vpAccepted).toBe(false);
        expect(await repo.getReadingPosition('acct_r13', sessionId)).toBeNull();

        store.dispose();
    });

    it('R14: passive cross-tab Clear Cache automatically rebuilds active open Store, re-subscribes WS, and receives live messages', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r14';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 10);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });

        // Shared IndexedDB + cross-tab BroadcastChannel bus
        const listeners = new Set<(event: { data: unknown }) => void>();
        const createBusChannel = (): BroadcastChannelLike => {
            const ch: BroadcastChannelLike = {
                onmessage: null,
                postMessage(data: unknown) {
                    for (const fn of listeners) {
                        if (fn !== handler) fn({ data });
                    }
                },
                close() {
                    listeners.delete(handler);
                },
            };
            const handler = (event: { data: unknown }) => {
                ch.onmessage?.(event);
            };
            listeners.add(handler);
            return ch;
        };

        const dbName = `happy_v2_r14_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({
            dbName,
            createBroadcastChannel: createBusChannel,
        });
        const repoB = new IndexedDBChatV2Repository({
            dbName,
            createBroadcastChannel: createBusChannel,
        });

        const tabA = new ChatListV2Store({
            accountKey: 'acct_r14',
            sessionId,
            remote,
            repository: repoA,
        });
        await tabA.openSession();
        expect(tabA.getSnapshot().latestMainSeq).toBe(10);

        // Tab B clears all caches -> Tab A passively receives epoch advance notification!
        const nextEpoch = await repoB.clearAllWithEpochBarrier('acct_r14');
        await flushMicrotasks(8);
        await tabA.waitForPendingRebuild();
        await flushMicrotasks(8);

        expect(tabA.getSnapshot().cacheEpoch).toBe(nextEpoch);
        expect(tabA.getSnapshot().needsRebuildAfterClear).toBe(false);
        expect(tabA.getSnapshot().latestMainSeq).toBe(10);

        // Server now sends live message 11 -> Tab A MUST receive it via re-established WS!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_r14_11',
            localId: 'loc_r14_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'live_after_cross_tab_clear' }),
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 10 && tabA.getSnapshot().latestMainSeq < 11; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }

        expect(tabA.getSnapshot().latestMainSeq).toBe(11);
        expect(tabA.getSnapshot().items.some((i) => i.kind === 'main' && i.row.id === 'm_11')).toBe(
            true,
        );

        tabA.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('R15: 7 new landmarks paginated incrementally with limit=2 MUST NOT skip any landmark and persists across reopen', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_r15';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMainMessages(server, sessionId, 10);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r15',
            sessionId,
            remote,
            repository: repo,
        });
        await store.openSession();
        await store.notifyFirstStableFrame();
        expect(store.getSnapshot().landmarks.map((l) => l.mainSeq)).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
        ]);

        // Add 7 brand new landmark messages (11..17)
        for (let i = 11; i <= 17; i++) {
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_r15_${i}`,
                localId: `loc_r15_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `lm_${i}` }),
                issuedAt: clock.now(),
            });
        }

        // Paginate incrementally with limit=2 until exhausted -> MUST deliver ALL 17 landmarks with ZERO skips!
        let pages = 0;
        do {
            await store.loadLandmarksAfterFirstStableFrame(2);
            pages += 1;
        } while (store.getSnapshot().landmarksHasMoreIncremental && pages < 10);

        expect(pages).toBeGreaterThanOrEqual(4);
        expect(store.getSnapshot().landmarksHasMoreIncremental).toBe(false);
        expect(store.getSnapshot().landmarks.map((l) => l.mainSeq)).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
        ]);
        store.dispose();

        // Reopen offline -> persisted landmarks MUST hydrate cleanly from Repository!
        remote.setPreset('offline');
        const reopened = new ChatListV2Store({
            accountKey: 'acct_r15',
            sessionId,
            remote,
            repository: repo,
        });
        await reopened.openSession();
        expect(reopened.getSnapshot().landmarksLoaded).toBe(true);
        expect(reopened.getSnapshot().landmarks.length).toBe(17);
        reopened.dispose();
    });

    it('R16: cold-starting a 2,000-message session with pageSize=30 issues 1 getMainPage, 0 getMainChanges, and persists ONLY 30 rows', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const scenario = buildLong2000MainScenario({
            sessionId: 'sess_r16',
            targetMainCount: 2000,
            preset: 'instant',
            clock,
        });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_r16',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            pageSize: 30,
            l2MaxRows: 60,
        });

        const metricsBefore = scenario.remote.getMetrics();
        const openRes = await store.openSession({ pageSize: 30 });
        expect(openRes.remoteSynced).toBe(true);

        const metricsAfter = scenario.remote.getMetrics();
        expect(
            metricsAfter.requestsByEndpoint.getMainPage -
                metricsBefore.requestsByEndpoint.getMainPage,
        ).toBe(1);
        expect(
            metricsAfter.requestsByEndpoint.getMainChanges -
                metricsBefore.requestsByEndpoint.getMainChanges,
        ).toBe(0);

        const snap = store.getSnapshot();
        expect(snap.l2MainRowCount).toBe(30);
        expect(snap.l2WindowBounds).toEqual({ fromSeq: 1971, toSeq: 2000 });
        expect(snap.coverageRanges).toEqual([
            expect.objectContaining({ coveredFromSeq: 1971, coveredToSeq: 2000 }),
        ]);

        // Verify persisted L1 count is strictly 30 (NOT 2,000)!
        const allPersisted = await repo.getMainRowsInRange('acct_r16', scenario.sessionId, 1, 2000);
        expect(allPersisted.length).toBe(30);

        store.dispose();
    });

    it('P1-6: auto-converges identically to Naive Oracle across live WS + lossy_reorder + disconnect/reconnect WITHOUT manual catchUp calls', async () => {
        const seed = 777;
        const fixtures = [...getAllProviderFixtures(), generateRandomValidScenario(seed, 3)];

        for (const fixture of fixtures) {
            const oracle = evaluateNaiveOracle(fixture.oracleEvents);
            const initialTs = fixture.commands[0]?.issuedAt ?? 1_700_000_000_000;
            const clock = new ManualVirtualClock(initialTs);
            const server = new ReferenceChatV2Server({
                sessionId: fixture.sessionId,
                now: () => clock.now(),
            });
            const remote = new MockChatV2RemoteSource({
                seed,
                preset: 'lossy_reorder',
                clock,
                servers: [server],
            });
            const repo = new InMemoryChatV2Repository();

            const store = new ChatListV2Store({
                accountKey: `acct_auto_${seed}`,
                sessionId: fixture.sessionId,
                remote,
                repository: repo,
                pageSize: 200,
                l2MaxRows: 250,
                processPageSize: 200,
                processL2MaxRowsPerTurn: 250,
                processL2GlobalMaxRows: 1000,
            });

            await settleWithClock(clock, store.openSession({ pageSize: 200 }));

            // Drive all fixture commands live with mid-stream disconnect & reconnect, NEVER calling manual catchUp!
            const midPoint = Math.floor(fixture.commands.length / 2);
            for (let i = 0; i < fixture.commands.length; i++) {
                const cmd = fixture.commands[i];
                if (cmd.issuedAt > clock.now()) {
                    clock.advanceBy(cmd.issuedAt - clock.now());
                }
                const receipt = server.executeCommand(cmd);
                expect(receipt.status).toBe('applied');
                if (i === midPoint) {
                    remote.simulateWsDisconnect(fixture.sessionId);
                    clock.advanceBy(100);
                    remote.simulateWsReconnect(fixture.sessionId);
                }
                clock.advanceBy(25);
                await flushMicrotasks(4);
            }

            // Flush WS timers and let WS + reconnect ACK auto-converge (NO manual catchUpMainChanges / catchUpProcessChanges!)
            remote.flushPendingWs();
            for (let round = 0; round < 30; round++) {
                if (clock.pendingCount() > 0) clock.flushAll();
                await flushMicrotasks(8);
            }
            // Also verify reconnect ACK independently catches up any trailing dropped frame
            remote.simulateWsDisconnect(fixture.sessionId);
            remote.simulateWsReconnect(fixture.sessionId);
            for (let round = 0; round < 30; round++) {
                if (clock.pendingCount() > 0) clock.flushAll();
                await flushMicrotasks(8);
            }

            // 1. Collapsed main IDs + content & card state match Oracle automatically!
            const collapsedSnap = store.getSnapshot();
            const collapsedMainIds = collapsedSnap.items
                .filter((i) => i.kind === 'main')
                .map((i) => i.row.id);
            expect(collapsedMainIds).toEqual(oracle.getCollapsedMainIds());

            // 2. Verify persisted L1 rows match authoritative server content/revisions!
            const serverMainRows = server.getAllMainRows();
            const persistedMainRows = await repo.getMainRowsInRange(
                `acct_auto_${seed}`,
                fixture.sessionId,
                1,
                Math.max(1, serverMainRows.length + 10),
            );
            expect(persistedMainRows.map((r) => ({ id: r.id, rev: r.rowRevision, c: r.content.c }))).toEqual(
                serverMainRows.map((r) => ({ id: r.id, rev: r.rowRevision, c: r.content.c })),
            );

            // 3. Expand all turns and assert full expanded timeline & unread counter match Oracle!
            const expandedSet = new Set<string>(fixture.turnIds);
            for (const turnId of fixture.turnIds) {
                await settleWithClock(clock, store.expandTurn(turnId, 200));
            }
            const expandedSnap = store.getSnapshot();
            const storeEntries = expandedSnap.items
                .filter((i) => i.kind === 'main' || i.kind === 'process')
                .map((i) => (i.kind === 'main' ? `main:${i.row.id}` : `proc:${i.row.id}`));
            const oracleEntries = oracle
                .getExpandedTimeline(expandedSet)
                .map((e) => (e.kind === 'main' ? `main:${e.id}` : `proc:${e.id}`));
            expect(storeEntries).toEqual(oracleEntries);

            // 4. Verify process subscription ownership matches expanded turns (INV-08)!
            expect(server.getActiveProcessSubscriptionCount()).toBe(expandedSet.size);

            store.dispose();
        }
    });
});

// ============================================================================
// Round 2 Audit Closure Suite (S1-A, S1-B, S2-A, S2-B, S3-A, S3-B, S5-A, S5-B, S6, S7, S8)
// (S4 is verified against real `node:sqlite` in `repository/v2Repository.test.ts`.)
// ============================================================================

describe('Phase 1 Round 2 Audit Closure Suite (S1~S8)', () => {
    function seedLinearMessages(
        server: ReferenceChatV2Server,
        sessionId: string,
        count: number,
        startTs = 1_700_000_000_000,
    ): void {
        for (let i = 1; i <= count; i++) {
            const r = server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_s_seed_${sessionId}_${i}`,
                localId: `loc_s_seed_${sessionId}_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `orig_${i}` }),
                issuedAt: startTs + i * 10,
            });
            expect(r.status).toBe('applied');
        }
    }

    it('S1-A: two independent IndexedDB instances racing concurrent reset NEVER let older snapshot overwrite redacted text or regress cursor', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s1a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 10);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });

        const sharedDbName = `v2_s1a_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_s1a',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 20,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_s1a',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 20,
        });

        await storeA.openSession({ pageSize: 20 });
        await storeB.openSession({ pageSize: 20 });
        expect(storeA.getSnapshot().appliedChangeCursor).toBe('10');
        expect(storeB.getSnapshot().appliedChangeCursor).toBe('10');

        // Disconnect both WS, add message 11, compact retention -> triggers reset!
        remoteA.simulateWsDisconnect(sessionId);
        remoteB.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_s1a_11',
            localId: 'loc_s1a_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('11');

        // Pause A's reset snapshot AFTER snapshot is taken (cursor 11, m_2 = orig_2)!
        const heldResetA = remoteA.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const resetPromiseA = storeA.catchUpMainChanges();
        await heldResetA.arrived;

        // While A is paused, server redacts m_2 (cursor 12) and B completes a newer reset!
        server.redactMainRowInPlace(
            'm_2',
            encodeMockPayload({ kind: 'redacted', text: 'withdrawn_m2' }),
        );
        server.advanceMinRetainedChangeSeq('12');

        const resetResB = await storeB.catchUpMainChanges();
        expect(resetResB.requiresSnapshotReset).toBe(true);
        expect((await repoB.getSessionState('acct_s1a', sessionId))?.appliedChangeCursor).toBe('12');
        expect(
            decodeMockPayload((await repoB.getMainRowById('acct_s1a', sessionId, 'm_2'))!.content)
                .text,
        ).toBe('withdrawn_m2');

        // Now release A's stale reset snapshot (cursor 11, m_2 = orig_2) -> MUST fail CAS & adopt B's winning DB state!
        heldResetA.release();
        await resetPromiseA;
        await new Promise((r) => setTimeout(r, 20));

        const durableState = await repoA.getSessionState('acct_s1a', sessionId);
        expect(durableState?.appliedChangeCursor).toBe('12');
        expect(durableState?.resetState).toBe('ready');
        const durableM2 = await repoA.getMainRowById('acct_s1a', sessionId, 'm_2');
        expect(decodeMockPayload(durableM2!.content).text).toBe('withdrawn_m2');

        // Store A's own L2 projection MUST also reflect `withdrawn_m2` (NOT `orig_2`)!
        const storeAM2 = storeA
            .getSnapshot()
            .items.find((i) => i.kind === 'main' && i.row.id === 'm_2');
        expect(storeAM2?.kind).toBe('main');
        if (storeAM2?.kind === 'main') {
            expect(decodeMockPayload(storeAM2.row.content).text).toBe('withdrawn_m2');
        }

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('S1-B: when A disconnects, B redacts m_29 in shared IDB, and A pages unrelated [11..20] before reconnecting, A L2 MUST converge to withdrawn', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s1b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 30);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });

        const sharedDbName = `v2_s1b_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_s1b',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
            l2MaxRows: 30,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_s1b',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
            l2MaxRows: 30,
        });

        await storeA.openSession({ pageSize: 10 }); // [21..30]
        await storeB.openSession({ pageSize: 10 }); // [21..30]

        // 1. Disconnect A's WS
        remoteA.simulateWsDisconnect(sessionId);

        // 2. Server redacts m_29 (changeSeq=31); B receives & commits to shared IndexedDB!
        server.redactMainRowInPlace(
            'm_29',
            encodeMockPayload({ kind: 'redacted', text: 'withdrawn_29' }),
        );
        for (let i = 0; i < 15; i++) {
            const cur = await repoB.getMainRowById('acct_s1b', sessionId, 'm_29');
            if (cur && decodeMockPayload(cur.content).text === 'withdrawn_29') break;
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(
            decodeMockPayload((await repoB.getMainRowById('acct_s1b', sessionId, 'm_29'))!.content)
                .text,
        ).toBe('withdrawn_29');

        // 3. A loads an unrelated older page [11..20] (snapshotChangeSeq=31)
        const loaded = await storeA.loadOlderPage(10);
        expect(loaded).toBe(true);

        // 4. Reconnect A & run catchUp -> A's L2 MUST show `withdrawn_29` (NEVER stuck on `orig_29`)!
        remoteA.simulateWsReconnect(sessionId);
        await storeA.catchUpMainChanges();

        const m29InA = storeA
            .getSnapshot()
            .items.find((i) => i.kind === 'main' && i.row.id === 'm_29');
        expect(m29InA?.kind).toBe('main');
        if (m29InA?.kind === 'main') {
            expect(decodeMockPayload(m29InA.row.content).text).toBe('withdrawn_29');
        }

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('S2-A: main reset snapshot paused while msg 12 + reconnect ACK 12 arrive converges to 12 in a SINGLE reset with ZERO manual second catchUp', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s2a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 10);

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s2a',
            sessionId,
            remote,
            repository: repo,
            pageSize: 20,
        });

        await store.openSession({ pageSize: 20 });
        expect(store.getSnapshot().appliedChangeCursor).toBe('10');

        // Disconnect WS, add msg 11, compact retention -> triggers reset!
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_s2a_11',
            localId: 'loc_s2a_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('11');

        // Pause recovery snapshot at cursor 11
        const heldSnap = remote.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const singleReset = store.catchUpMainChanges();
        await heldSnap.arrived;

        // While paused, server adds msg 12 and WS reconnects delivering ACK 12 (NO further events after!)
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_s2a_12',
            localId: 'loc_s2a_12',
            mainId: 'm_12',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_12' }),
            issuedAt: clock.now(),
        });
        remote.simulateWsReconnect(sessionId);
        await flushMicrotasks(8);

        // Release snapshot 11 -> single reset call MUST drain ACK 12 and auto-catch-up msg 12!
        heldSnap.release();
        await singleReset;
        await flushMicrotasks(20);

        const snap = store.getSnapshot();
        expect(snap.resetState).toBe('ready');
        expect(snap.appliedChangeCursor).toBe('12');
        expect(snap.observedHighWatermark).toBe('12');
        expect(snap.needsMainCatchUp).toBe(false);
        expect(snap.items.some((i) => i.kind === 'main' && i.row.id === 'm_12')).toBe(true);

        store.dispose();
    });

    it('S2-B: process reset snapshot paused while step 4 + reconnect ACK 4 arrive converges to 4 in a SINGLE reset with ZERO manual second catchUp', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s2b';
        const turnId = 'turn_s2b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_s2b_beg',
            turnId,
            capsuleMainId: 'cap_s2b',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'S2-B' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s2b_b1',
            turnId,
            producerEpoch: 1,
            parts: [1, 2].map((i) => ({
                id: `p_s2b_${i}`,
                partId: `lp_s2b_${i}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${i}` }),
            })),
            issuedAt: clock.now(),
        });

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s2b',
            sessionId,
            remote,
            repository: repo,
        });

        await store.openSession();
        expect(store.getSnapshot().expandedTurnIds).toContain(turnId);

        // Disconnect WS, add step 3, advance process retention -> triggers process reset!
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s2b_b2',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_s2b_3',
                    partId: 'lp_s2b_3',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_3' }),
                },
            ],
            issuedAt: clock.now(),
        });
        server.advanceProcessMinRetainedChangeSeq(turnId, '3');

        // Pause process recovery snapshot at cursor 3
        const heldProcSnap = remote.pauseNext('afterSnapshot', {
            endpoint: 'getProcessPage',
            turnId,
            mode: 'latest',
        });
        const singleProcReset = store.catchUpProcessChanges(turnId);
        await heldProcSnap.arrived;

        // While paused, server adds step 4 and WS reconnects delivering process ACK 4 (NO further events!)
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s2b_b3',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_s2b_4',
                    partId: 'lp_s2b_4',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_4' }),
                },
            ],
            issuedAt: clock.now(),
        });
        remote.simulateWsReconnect(sessionId);
        await flushMicrotasks(8);

        // Release snapshot 3 -> single process reset MUST drain ACK 4 and auto-catch-up step 4!
        heldProcSnap.release();
        await singleProcReset;
        await flushMicrotasks(24);

        const procIds = store
            .getSnapshot()
            .items.flatMap((i) => (i.kind === 'process' && i.row.turnId === turnId ? [i.row.id] : []));
        expect(procIds).toEqual(['p_s2b_1', 'p_s2b_2', 'p_s2b_3', 'p_s2b_4']);
        expect(store.getSnapshot().processResetStatesByTurn[turnId]).toBe('ready');

        store.dispose();
    });

    it('S3-A: with default l2MaxRows=250 and 500 background messages, Following slides to true tail [301..550] without getting stuck on old pinned range', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s3a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 50);

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s3a',
            sessionId,
            remote,
            repository: repo,
            pageSize: 50,
            l2MaxRows: 250,
        });

        await store.openSession({ pageSize: 50 });
        const snapInit = store.getSnapshot();
        const idx50 = snapInit.items.findIndex((i) => i.kind === 'main' && i.row.mainSeq === 50);
        // Visible 46..50 at bottom in Following mode!
        await store.updateViewportVisibility({
            topAnchor: { mainId: 'm_46', mainSeq: 46, offsetFromVisibleTop: 0 },
            bottomVisibleIndex: idx50,
            isAtBottom: true,
            userInitiated: true,
            cacheEpoch: snapInit.cacheEpoch,
            windowEpoch: snapInit.windowEpoch,
            visitEpoch: snapInit.visitEpoch,
        });
        expect(store.getSnapshot().readingState.mode).toBe('Following');

        // Disconnect WS and append 500 new messages (51..550)
        remote.simulateWsDisconnect(sessionId);
        for (let i = 51; i <= 550; i++) {
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_s3a_${i}`,
                localId: `loc_s3a_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `msg_${i}` }),
                issuedAt: clock.now(),
            });
        }

        // Reconnect triggers automatic catch-up!
        remote.simulateWsReconnect(sessionId);
        for (let round = 0; round < 20 && store.getSnapshot().appliedChangeCursor !== '550'; round++) {
            await flushMicrotasks(12);
            await new Promise((r) => setTimeout(r, 5));
        }

        const snap = store.getSnapshot();
        expect(snap.appliedChangeCursor).toBe('550');
        expect(snap.latestMainSeq).toBe(550);
        expect(snap.l2MainRowCount).toBe(250);
        expect(snap.l2WindowBounds).toEqual({ fromSeq: 301, toSeq: 550 });
        expect(snap.hasMoreNewer).toBe(false);
        expect(snap.readingState.mode).toBe('Following');
        expect(snap.readingState.bottomVisibleBoundary.mainSeq).toBe(550);
        expect(snap.readingState.bottomVisibleBoundary.readableThrough).toBe(550);
        expect(snap.unreadBelowCount).toBe(0);

        store.dispose();
    });

    it('S3-B: historical process window [16..25] receiving live WS step 31 NEVER stitches [17..25, 31], reports hasMoreNewer=true, and supports loadNewerProcessPage / jumpToLatestProcessWindow', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s3b';
        const turnId = 'turn_s3b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_s3b_beg',
            turnId,
            capsuleMainId: 'cap_s3b',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'S3-B' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s3b_b1',
            turnId,
            producerEpoch: 1,
            parts: Array.from({ length: 30 }, (_, idx) => ({
                id: `p_s3b_${idx + 1}`,
                partId: `lp_s3b_${idx + 1}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${idx + 1}` }),
            })),
            issuedAt: clock.now(),
        });

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s3b',
            sessionId,
            remote,
            repository: repo,
            processPageSize: 5,
            processL2MaxRowsPerTurn: 10,
            processL2GlobalMaxRows: 12,
        });

        await store.openSession();
        // Initial expand loads latest 5 -> [26..30]
        const initialSeqs = store
            .getSnapshot()
            .items.flatMap((i) =>
                i.kind === 'process' && i.row.turnId === turnId ? [i.row.processSeq] : [],
            );
        expect(initialSeqs).toEqual([26, 27, 28, 29, 30]);

        // Load older twice (10 steps) -> budget 10 slides window to strictly contiguous [16..25]!
        await store.loadOlderProcessPage(turnId, 10);
        const histSeqs = store
            .getSnapshot()
            .items.flatMap((i) =>
                i.kind === 'process' && i.row.turnId === turnId ? [i.row.processSeq] : [],
            );
        expect(histSeqs).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
        expect(store.getSnapshot().processHasMoreNewerByTurn[turnId]).toBe(true);

        // Live process WS delivers step 31 -> MUST NOT stitch 31 onto [16..25]!
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s3b_31',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_s3b_31',
                    partId: 'lp_s3b_31',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_31' }),
                },
            ],
            issuedAt: clock.now(),
        });
        await flushMicrotasks(20);

        const afterWsSeqs = store
            .getSnapshot()
            .items.flatMap((i) =>
                i.kind === 'process' && i.row.turnId === turnId ? [i.row.processSeq] : [],
            );
        // Strictly contiguous! Zero internal gap!
        expect(afterWsSeqs).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
        expect(store.getSnapshot().processHasMoreNewerByTurn[turnId]).toBe(true);
        // Step 31 IS persisted in L1!
        const persisted31 = await repo.getProcessRows('acct_s3b', sessionId, turnId, {
            fromProcessSeq: 31,
            toProcessSeq: 31,
        });
        expect(persisted31.map((r) => r.processSeq)).toEqual([31]);

        // Downward paging via `loadNewerProcessPage` advances contiguously through [26..31]!
        const loadedNewer = await store.loadNewerProcessPage(turnId, 6);
        expect(loadedNewer).toBe(true);
        const afterNewerSeqs = store
            .getSnapshot()
            .items.flatMap((i) =>
                i.kind === 'process' && i.row.turnId === turnId ? [i.row.processSeq] : [],
            );
        expect(afterNewerSeqs).toEqual([22, 23, 24, 25, 26, 27, 28, 29, 30, 31]);
        expect(store.getSnapshot().processHasMoreNewerByTurn[turnId]).toBe(false);

        // And jump back to historical then jumpToLatestProcessWindow atomically lands on tail!
        await store.loadOlderProcessPage(turnId, 10);
        expect(store.getSnapshot().processHasMoreNewerByTurn[turnId]).toBe(true);
        expect(await store.jumpToLatestProcessWindow(turnId, 5)).toBe(true);
        const tailSeqs = store
            .getSnapshot()
            .items.flatMap((i) =>
                i.kind === 'process' && i.row.turnId === turnId ? [i.row.processSeq] : [],
            );
        expect(tailSeqs[tailSeqs.length - 1]).toBe(31);
        expect(store.getSnapshot().processHasMoreNewerByTurn[turnId]).toBe(false);

        store.dispose();
    });

    it('S5-A & S5-B: missing/stale viewport epochs are strictly rejected after Clear Cache; self-clear rebuilds ONCE by default and ZERO times when reloadIfOpen=false', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s5';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 10);

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s5',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
        });

        await store.openSession({ pageSize: 10 });
        expect(remote.getMetrics().requestsByEndpoint.getMainPage).toBe(1);

        // S5-B (Part 1): `clearAllV2Caches({ reloadIfOpen: false })` MUST perform ZERO rebuilds!
        await store.clearAllV2Caches({ reloadIfOpen: false });
        await flushMicrotasks(20);
        await store.waitForPendingRebuild();
        expect(store.getSnapshot().l2MainRowCount).toBe(0);
        expect(remote.getMetrics().requestsByEndpoint.getMainPage).toBe(1);

        // S5-A: Viewport callback OMITTING epoch fields (runtime JS caller) MUST be rejected and NOT write ReadingPosition!
        const omittedAccepted = await store.updateViewportVisibility({
            topAnchor: { mainId: 'm_3', mainSeq: 3, offsetFromVisibleTop: 0 },
            isAtBottom: false,
            userInitiated: true,
        } as unknown as Parameters<typeof store.updateViewportVisibility>[0]);
        expect(omittedAccepted).toBe(false);
        expect(await repo.getReadingPosition('acct_s5', sessionId)).toBeNull();

        // S5-B (Part 2): Reopen (req #2), then default `clearAllV2Caches()` MUST rebuild EXACTLY ONCE (req #3, NOT #4)!
        await store.openSession({ pageSize: 10 });
        expect(remote.getMetrics().requestsByEndpoint.getMainPage).toBe(2);

        await store.clearAllV2Caches();
        await flushMicrotasks(20);
        await store.waitForPendingRebuild();
        expect(remote.getMetrics().requestsByEndpoint.getMainPage).toBe(3);
        expect(store.getSnapshot().l2MainRowCount).toBe(10);

        store.dispose();
    });

    it('S6: new active turn created while disconnected automatically expands and subscribes v4:process upon reconnect catch-up', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s6';
        const turnId = 'turn_s6_offline';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 5);

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s6',
            sessionId,
            remote,
            repository: repo,
        });

        await store.openSession();
        expect(store.getSnapshot().expandedTurnIds).toEqual([]);

        // Disconnect WS, create a brand-new running turn with process steps while offline!
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_s6_beg',
            turnId,
            capsuleMainId: 'cap_s6',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'Offline turn' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s6_p1',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_s6_1',
                    partId: 'lp_s6_1',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_1' }),
                },
            ],
            issuedAt: clock.now(),
        });

        // Reconnect WS -> ACK triggers catchUpMainChanges -> MUST auto-expand `turn_s6_offline` & subscribe v4:process!
        remote.simulateWsReconnect(sessionId);
        for (
            let i = 0;
            i < 15 &&
            !store.getSnapshot().items.some((it) => it.kind === 'process' && it.row.id === 'p_s6_1');
            i++
        ) {
            await flushMicrotasks(12);
        }

        const snap = store.getSnapshot();
        expect(snap.latestTurn?.turnId).toBe(turnId);
        expect(snap.latestTurn?.status).toBe('running');
        expect(snap.expandedTurnIds).toContain(turnId);
        expect(server.getActiveProcessSubscriptionCount(turnId)).toBe(1);
        expect(snap.items.some((i) => i.kind === 'process' && i.row.id === 'p_s6_1')).toBe(true);

        store.dispose();
    });

    it('S7: concurrent same-epoch openSession calls isolate per-owner bootstrap buffers so old finally NEVER clobbers newer owner', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s7';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 10);

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s7',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
        });

        // Open #1 pauses at `afterSnapshot` (snapshotChangeSeq = 10)
        const heldOpen1 = remote.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const open1 = store.openSession({ pageSize: 10 });
        await heldOpen1.arrived;

        // Server adds msg 11 while Open #2 supersedes Open #1 in the SAME cacheEpoch/visitEpoch!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_s7_11',
            localId: 'loc_s7_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });

        const heldOpen2 = remote.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const open2 = store.openSession({ pageSize: 10 });
        await heldOpen2.arrived;

        // Release stale Open #1 FIRST -> its `finally` MUST NOT clear Open #2's bootstrap buffer or loading flag!
        heldOpen1.release();
        await open1;
        expect(store.getSnapshot().isLoadingInitial).toBe(true);

        // Emit live msg 12 while Open #2 is still in flight -> Open #2's bootstrap buffer MUST capture it!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_s7_12',
            localId: 'loc_s7_12',
            mainId: 'm_12',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_12' }),
            issuedAt: clock.now(),
        });

        // Now release Open #2 -> converges cleanly to 12 with `isLoadingInitial === false`!
        heldOpen2.release();
        await open2;
        await flushMicrotasks(20);

        const snap = store.getSnapshot();
        expect(snap.isLoadingInitial).toBe(false);
        expect(snap.latestMainSeq).toBe(12);
        expect(snap.items.some((i) => i.kind === 'main' && i.row.id === 'm_12')).toBe(true);

        store.dispose();
    });

    it('S8: directly verifies WS reset barrier buffering/blocking on BOTH main & process streams (mutation-sensitive)', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_s8';
        const turnId = 'turn_s8';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 5);
        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_s8_beg',
            turnId,
            capsuleMainId: 'cap_s8',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'S8' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s8_p1',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_s8_1',
                    partId: 'lp_s8_1',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_1' }),
                },
            ],
            issuedAt: clock.now(),
        });

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_s8',
            sessionId,
            remote,
            repository: repo,
            pageSize: 20,
        });

        await store.openSession({ pageSize: 20 });
        expect(store.getSnapshot().expandedTurnIds).toContain(turnId);

        // 1. Trigger main `recovering` WHILE WS IS CONNECTED and pause recovery snapshot!
        server.advanceMinRetainedChangeSeq('999');
        const heldMainRec = remote.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const mainResetTask = store.catchUpMainChanges();
        await heldMainRec.arrived;
        expect(store.getSnapshot().resetState).toBe('recovering');

        // Emit a LIVE main WS message while in `recovering`!
        // Barrier MUST buffer it (NOT commit directly to L1/L2 while recovering)!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_s8_mid_rec',
            localId: 'loc_s8_mid_rec',
            mainId: 'm_mid_rec',
            content: encodeMockPayload({ kind: 'markdown', text: 'mid_recovering_ws' }),
            issuedAt: clock.now(),
        });
        await flushMicrotasks(12);
        expect(store.getSnapshot().resetState).toBe('recovering');
        expect(store.getSnapshot().l2MainRowCount).toBe(0);
        expect(await repo.getMainRowById('acct_s8', sessionId, 'm_mid_rec')).toBeNull();

        // Release recovery snapshot -> barrier drains `m_mid_rec` with ZERO event loss!
        heldMainRec.release();
        await mainResetTask;
        await flushMicrotasks(16);
        expect(store.getSnapshot().resetState).toBe('ready');
        expect(store.getSnapshot().items.some((i) => i.kind === 'main' && i.row.id === 'm_mid_rec')).toBe(true);

        // 2. Now force BOTH main & process into `recovery_failed` (503) WHILE WS STAYS CONNECTED!
        server.advanceMinRetainedChangeSeq('9999');
        server.advanceProcessMinRetainedChangeSeq(turnId, '9999');
        remote.injectNextError({ endpoint: 'getMainPage' }, 'http_503');
        remote.injectNextError({ endpoint: 'getProcessPage', turnId }, 'http_503');

        await expect(store.catchUpMainChanges()).rejects.toThrow();
        await expect(store.catchUpProcessChanges(turnId)).rejects.toThrow();
        expect(store.getSnapshot().resetState).toBe('recovery_failed');
        expect(store.getSnapshot().processResetStatesByTurn[turnId]).toBe('recovery_failed');

        // Emit LIVE main WS & LIVE process WS events while BOTH are in `recovery_failed`!
        // WS reset barrier MUST refuse direct commits to L1 & L2!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_s8_during_fail',
            localId: 'loc_s8_during_fail',
            mainId: 'm_during_fail',
            content: encodeMockPayload({ kind: 'markdown', text: 'must_be_blocked_in_fail' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s8_proc_fail',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_during_fail',
                    partId: 'lp_during_fail',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'blocked_proc' }),
                },
            ],
            issuedAt: clock.now(),
        });
        await flushMicrotasks(16);

        expect(store.getSnapshot().l2MainRowCount).toBe(0);
        expect(await repo.getMainRowById('acct_s8', sessionId, 'm_during_fail')).toBeNull();
        expect(
            store.getSnapshot().items.filter((i) => i.kind === 'process' && i.row.turnId === turnId)
                .length,
        ).toBe(0);
        expect(await repo.getProcessRows('acct_s8', sessionId, turnId)).toEqual([]);

        // Retry recovery -> lifts both barriers & converges both messages cleanly!
        await store.catchUpMainChanges();
        await store.catchUpProcessChanges(turnId);
        expect(store.getSnapshot().resetState).toBe('ready');
        expect(store.getSnapshot().processResetStatesByTurn[turnId]).toBe('ready');
        expect(
            store.getSnapshot().items.some((i) => i.kind === 'main' && i.row.id === 'm_during_fail'),
        ).toBe(true);
        expect(
            store
                .getSnapshot()
                .items.some((i) => i.kind === 'process' && i.row.id === 'p_during_fail'),
        ).toBe(true);

        // 3. Dedicated HTTP `processSyncEpoch` mutation-sensitivity assertion:
        //    Hold a `getProcessPage(before_seq)` BEFORE a process reset, let the process reset SUCCEED
        //    (so `resetState === 'ready'` AND `expandGeneration` is UNCHANGED!), then release the pre-reset
        //    HTTP response -> ONLY `processSyncEpoch` rejects it!
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_s8_proc_extra',
            turnId,
            producerEpoch: 1,
            parts: [3, 4, 5, 6, 7, 8].map((n) => ({
                id: `p_s8_${n}`,
                partId: `lp_s8_${n}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${n}` }),
            })),
            issuedAt: clock.now(),
        });
        await flushMicrotasks(12);
        // Shrink window to latest 2 via jumpToLatestProcessWindow so loadOlderProcessPage makes a remote call
        await store.jumpToLatestProcessWindow(turnId, 2);
        const heldPreResetProcHttp = remote.pauseNext('afterSnapshot', {
            endpoint: 'getProcessPage',
            turnId,
            mode: 'before_seq',
        });
        const preResetProcLoad = store.loadOlderProcessPage(turnId, 2);
        await heldPreResetProcHttp.arrived;

        // Run a clean process reset to `ready` WITHOUT changing `expandGeneration`!
        server.advanceProcessMinRetainedChangeSeq(turnId, '99999');
        const procResetRes = await store.catchUpProcessChanges(turnId, 2);
        expect(procResetRes.requiresSnapshotReset).toBe(true);
        expect(store.getSnapshot().processResetStatesByTurn[turnId]).toBe('ready');

        // Releasing pre-reset HTTP now MUST return `false` strictly due to bumped `processSyncEpoch`!
        heldPreResetProcHttp.release();
        expect(await preResetProcLoad).toBe(false);

        store.dispose();
    });

    it.each([777, 888, 999])(
        'S8 / T5: multi-seed combined-fault UNCONDITIONAL auto-converging Oracle (guaranteed final watermark, NO manual catchUp, NO rescue reconnect, seed=%i)',
        async (seed) => {
            const fixtures = [
                ...getAllProviderFixtures(),
                generateRandomValidScenario(seed, 3),
            ];

            for (const fixture of fixtures) {
                const oracle = evaluateNaiveOracle(fixture.oracleEvents);
                const initialTs = fixture.commands[0]?.issuedAt ?? 1_700_000_000_000;
                const clock = new ManualVirtualClock(initialTs);
                const server = new ReferenceChatV2Server({
                    sessionId: fixture.sessionId,
                    now: () => clock.now(),
                });
                const remote = new MockChatV2RemoteSource({
                    seed,
                    preset: 'lossy_reorder',
                    clock,
                    servers: [server],
                });
                const repo = new InMemoryChatV2Repository();

                const store = new ChatListV2Store({
                    accountKey: `acct_combo_${seed}`,
                    sessionId: fixture.sessionId,
                    remote,
                    repository: repo,
                    pageSize: 60,
                    l2MaxRows: 120,
                    processPageSize: 60,
                    processL2MaxRowsPerTurn: 120,
                    processL2GlobalMaxRows: 500,
                });

                await settleWithClock(clock, store.openSession({ pageSize: 60 }));

                // Drive commands live under lossy_reorder + mid-stream disconnect/reconnect,
                // guaranteeing delivery of the final authoritative command watermark (no silent last-frame drop)!
                const midPoint = Math.floor(fixture.commands.length / 2);
                for (let i = 0; i < fixture.commands.length; i++) {
                    const cmd = fixture.commands[i];
                    if (cmd.issuedAt > clock.now()) {
                        clock.advanceBy(cmd.issuedAt - clock.now());
                    }
                    // Ensure the final command's authoritative watermark is observable (switch off random drop on final frame)
                    if (i === fixture.commands.length - 1) {
                        remote.setPreset('instant');
                    }
                    const receipt = server.executeCommand(cmd);
                    expect(receipt.status).toBe('applied');
                    if (i === midPoint) {
                        remote.simulateWsDisconnect(fixture.sessionId);
                        clock.advanceBy(60);
                        remote.simulateWsReconnect(fixture.sessionId);
                    }
                    clock.advanceBy(20);
                    await flushMicrotasks(4);
                }

                // Flush ONLY scheduled timers (ZERO manual catchUp, ZERO rescue reconnect!)
                remote.flushPendingWs();
                for (let round = 0; round < 30; round++) {
                    if (clock.pendingCount() > 0) clock.flushAll();
                    await flushMicrotasks(8);
                }

                // UNCONDITIONAL exact Oracle verification — NO `if (applied === server)` skipping!
                const snap = store.getSnapshot();
                const serverWm = server.getSessionWatermark();
                expect(snap.appliedChangeCursor).toBe(serverWm.mainChangeSeq);
                expect(snap.observedHighWatermark).toBe(serverWm.mainChangeSeq);
                expect(snap.needsMainCatchUp).toBe(false);

                const mainSeqs = snap.items
                    .filter((i) => i.kind === 'main')
                    .map((i) => i.row.mainSeq);
                for (let k = 1; k < mainSeqs.length; k++) {
                    expect(mainSeqs[k]).toBe(mainSeqs[k - 1] + 1);
                }

                const collapsedMainIds = snap.items
                    .filter((i) => i.kind === 'main')
                    .map((i) => i.row.id);
                const expectedCollapsed = oracle.getCollapsedMainIds();
                expect(collapsedMainIds).toEqual(
                    expectedCollapsed.slice(Math.max(0, expectedCollapsed.length - 120)),
                );

                const serverMainRows = server.getAllMainRows();
                const persistedMain = await repo.getMainRowsInRange(
                    `acct_combo_${seed}`,
                    fixture.sessionId,
                    1,
                    Math.max(1, serverMainRows.length + 10),
                );
                expect(
                    persistedMain.map((r) => ({ id: r.id, rev: r.rowRevision, c: r.content.c })),
                ).toEqual(
                    serverMainRows.map((r) => ({ id: r.id, rev: r.rowRevision, c: r.content.c })),
                );

                store.dispose();
            }
        },
    );

    it('T5 (tail-drop prefix): when final WS frame is unobservably dropped without subsequent event/ACK, known prefix stays 100% consistent', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t5_taildrop';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinearMessages(server, sessionId, 5);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_t5_td',
            sessionId,
            remote,
            repository: repo,
        });
        await store.openSession();

        // Disconnect WS before final msg 6 so frame 6 is genuinely unobservable
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_td_6',
            localId: 'loc_td_6',
            mainId: 'm_6',
            content: encodeMockPayload({ kind: 'markdown', text: 'unseen_6' }),
            issuedAt: clock.now(),
        });
        await flushMicrotasks(8);

        const snap = store.getSnapshot();
        expect(snap.appliedChangeCursor).toBe('5');
        expect(snap.observedHighWatermark).toBe('5');
        expect(snap.needsMainCatchUp).toBe(false);
        expect(snap.items.filter((i) => i.kind === 'main').map((i) => i.row.id)).toEqual([
            'm_1',
            'm_2',
            'm_3',
            'm_4',
            'm_5',
        ]);
        store.dispose();
    });
});

// ============================================================================
// Round 3 Final Closure Suite (T1-A/B/C, T2-A/B, T3-A/B, T4, T5)
// ============================================================================

describe('Phase 1 Round 3 Final Closure Suite (T1~T5)', () => {
    function seedMessages(
        server: ReferenceChatV2Server,
        sessionId: string,
        count: number,
        startTs = 1_700_000_000_000,
    ): void {
        for (let i = 1; i <= count; i++) {
            const r = server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_t_seed_${sessionId}_${i}`,
                localId: `loc_t_seed_${sessionId}_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `orig_${i}` }),
                issuedAt: startTs + i * 10,
            });
            expect(r.status).toBe('applied');
        }
    }

    it('T1-A: when peer B resets and evicts historical [1..10] leaving only [41..50], A NEVER keeps pre-redaction orig_2 and re-fetches redacted m_2', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t1a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedMessages(server, sessionId, 50);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });

        const sharedDbName = `v2_t1a_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_t1a',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_t1a',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
        });

        await storeA.openSession({ pageSize: 10 });
        await storeB.openSession({ pageSize: 10 });

        // 1. A jumps to m_2 -> L2 is [1..10] with `orig_2`
        await storeA.jumpToMainSeq(2, 10);
        expect(storeA.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 10 });

        // 2. A disconnects WS
        remoteA.simulateWsDisconnect(sessionId);

        // 3. Server redacts m_2 (changeSeq=51) and compacts retention -> B resets to [41..50], evicting [1..10] from shared IDB!
        server.redactMainRowInPlace(
            'm_2',
            encodeMockPayload({ kind: 'redacted', text: 'withdrawn_t1a' }),
        );
        server.advanceMinRetainedChangeSeq('51');
        const bReset = await storeB.catchUpMainChanges();
        expect(bReset.requiresSnapshotReset).toBe(true);
        expect(await repoB.getMainRowById('acct_t1a', sessionId, 'm_2')).toBeNull();

        // 4. A reconnects -> catchUpMainChanges detects `missing_coverage` for [1..10], evicts stale `orig_2`,
        //    and re-fetches authoritative `around_seq(2)` containing `withdrawn_t1a`!
        remoteA.simulateWsReconnect(sessionId);
        await storeA.catchUpMainChanges();
        await new Promise((r) => setTimeout(r, 20));

        const m2InA = storeA
            .getSnapshot()
            .items.find((i) => i.kind === 'main' && i.row.id === 'm_2');
        expect(m2InA?.kind).toBe('main');
        if (m2InA?.kind === 'main') {
            expect(decodeMockPayload(m2InA.row.content).text).toBe('withdrawn_t1a');
            expect(m2InA.row.rowRevision).toBeGreaterThanOrEqual(2);
        }

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('T1-B: when peer B persists new msg 11 while A is disconnected, A reconnecting + receiving WS 12 advances Following tail to true [1..12] with v=0', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t1b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedMessages(server, sessionId, 10);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });

        const sharedDbName = `v2_t1b_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_t1b',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 20,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_t1b',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 20,
        });

        await storeA.openSession({ pageSize: 20 }); // [1..10], Following
        await storeB.openSession({ pageSize: 20 }); // [1..10], Following
        expect(storeA.getSnapshot().readingState.mode).toBe('Following');

        // A disconnects, server adds msg 11, B commits 11 to shared IDB!
        remoteA.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t1b_11',
            localId: 'loc_t1b_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 15 && storeB.getSnapshot().latestMainSeq < 11; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(storeB.getSnapshot().latestMainSeq).toBe(11);

        // A reconnects -> detects `tail_advanced` and loads 11 from shared DB!
        remoteA.simulateWsReconnect(sessionId);
        for (let i = 0; i < 15 && storeA.getSnapshot().l2WindowBounds.toSeq < 11; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(storeA.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 11 });

        // Server now adds msg 12 via normal WS -> A appends 12 seamlessly!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t1b_12',
            localId: 'loc_t1b_12',
            mainId: 'm_12',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_12' }),
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 15 && storeA.getSnapshot().l2WindowBounds.toSeq < 12; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }

        const snapA = storeA.getSnapshot();
        expect(snapA.l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 12 });
        expect(snapA.latestMainSeq).toBe(12);
        expect(snapA.appliedChangeCursor).toBe('12');
        expect(snapA.readingState.mode).toBe('Following');
        expect(snapA.hasMoreNewer).toBe(false);
        expect(snapA.unreadBelowCount).toBe(0);

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('T1-C: process stream cross-instance cache island eviction NEVER falsely advances processProjectionCursor or keeps unverified rows', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t1c';
        const turnId = 'turn_t1c';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_t1c_beg',
            turnId,
            capsuleMainId: 'cap_t1c',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'T1-C' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_t1c_b1',
            turnId,
            producerEpoch: 1,
            parts: Array.from({ length: 15 }, (_, idx) => ({
                id: `p_t1c_${idx + 1}`,
                partId: `lp_t1c_${idx + 1}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${idx + 1}` }),
            })),
            issuedAt: clock.now(),
        });

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_t1c_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_t1c',
            sessionId,
            remote: remoteA,
            repository: repoA,
            processPageSize: 5,
            processL2MaxRowsPerTurn: 5,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_t1c',
            sessionId,
            remote: remoteB,
            repository: repoB,
            processPageSize: 5,
            processL2MaxRowsPerTurn: 5,
        });

        await storeA.openSession();
        await storeB.openSession();
        // A pages up to historical process island [6..10]
        await storeA.loadOlderProcessPage(turnId, 5);
        expect(
            storeA
                .getSnapshot()
                .items.flatMap((i) => (i.kind === 'process' ? [i.row.processSeq] : [])),
        ).toEqual([6, 7, 8, 9, 10]);

        // Disconnect A, add step 16 + advance process retention -> B resets process cache to ONLY [12..16], evicting [6..10]!
        remoteA.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_t1c_16',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_t1c_16',
                    partId: 'lp_t1c_16',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_16' }),
                },
            ],
            issuedAt: clock.now(),
        });
        server.advanceProcessMinRetainedChangeSeq(turnId, '16');
        const bProcReset = await storeB.catchUpProcessChanges(turnId, 5);
        expect(bProcReset.requiresSnapshotReset).toBe(true);

        // Reconnect A -> detects `missing_coverage` for [6..10], evicts unverified rows, and reloads fresh [12..16]!
        remoteA.simulateWsReconnect(sessionId);
        await storeA.catchUpProcessChanges(turnId, 5);
        const seqsInA = storeA
            .getSnapshot()
            .items.flatMap((i) => (i.kind === 'process' ? [i.row.processSeq] : []));
        expect(seqsInA).toEqual([12, 13, 14, 15, 16]);

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('T2-A: when both A and B pause reset snapshots and older A releases FIRST (CAS loses while B is still recovering), A automatically recovers to ready once B finishes', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t2a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedMessages(server, sessionId, 10);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_t2a_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_t2a',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
            resetPeerPollIntervalMs: 15,
            resetPeerTakeoverTimeoutMs: 500,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_t2a',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
            resetPeerPollIntervalMs: 15,
            resetPeerTakeoverTimeoutMs: 500,
        });

        await storeA.openSession({ pageSize: 10 });
        await storeB.openSession({ pageSize: 10 });

        remoteA.simulateWsDisconnect(sessionId);
        remoteB.simulateWsDisconnect(sessionId);

        // Add msg 11, compact retention -> start A reset and pause A's snapshot!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t2a_11',
            localId: 'loc_t2a_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('11');

        const heldA = remoteA.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const resetA = storeA.catchUpMainChanges();
        await heldA.arrived;

        // Add msg 12, start B reset and pause B's snapshot too!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t2a_12',
            localId: 'loc_t2a_12',
            mainId: 'm_12',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_12' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('12');

        const heldB = remoteB.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const resetB = storeB.catchUpMainChanges();
        await heldB.arrived;

        // Release OLDER A FIRST -> A loses CAS while B is STILL `recovering`!
        heldA.release();
        await resetA;

        // Now release B -> B completes `ready` with cursor 12!
        heldB.release();
        await resetB;

        // A's bounded peer watcher MUST automatically transition A from `recovering` -> `ready`!
        for (let i = 0; i < 30 && storeA.getSnapshot().resetState !== 'ready'; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(storeA.getSnapshot().resetState).toBe('ready');
        expect(storeA.getSnapshot().appliedChangeCursor).toBe('12');
        expect(storeA.getSnapshot().l2MainRowCount).toBe(10);

        // Reconnect A and send live msg 13 -> A MUST receive msg 13 cleanly!
        remoteA.simulateWsReconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t2a_13',
            localId: 'loc_t2a_13',
            mainId: 'm_13',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_13' }),
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 20 && storeA.getSnapshot().latestMainSeq < 13; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(storeA.getSnapshot().latestMainSeq).toBe(13);
        expect(
            storeA.getSnapshot().items.some((i) => i.kind === 'main' && i.row.id === 'm_13'),
        ).toBe(true);

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('T2-B: when winning reset peer B crashes/exits while recovering, losing peer A takes over after bounded timeout and recovers to ready', async () => {
        const sessionId = 'sess_t2b';
        let nowMs = 1_700_000_000_000;
        const clock = new ImmediateVirtualClock(nowMs);
        const server = new ReferenceChatV2Server({ sessionId, now: () => nowMs });
        seedMessages(server, sessionId, 10);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_t2b_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_t2b',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
            resetPeerPollIntervalMs: 10,
            resetPeerTakeoverTimeoutMs: 30,
            now: () => Date.now(),
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_t2b',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
            now: () => Date.now(),
        });

        await storeA.openSession({ pageSize: 10 });
        await storeB.openSession({ pageSize: 10 });
        remoteA.simulateWsDisconnect(sessionId);
        remoteB.simulateWsDisconnect(sessionId);

        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t2b_11',
            localId: 'loc_t2b_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: nowMs,
        });
        server.advanceMinRetainedChangeSeq('11');

        const heldA = remoteA.pauseNext('afterSnapshot', { endpoint: 'getMainPage', mode: 'latest' });
        const resetA = storeA.catchUpMainChanges();
        await heldA.arrived;

        // B starts recovering and then CRASHES/DISPOSES without ever committing ready!
        const heldB = remoteB.pauseNext('afterSnapshot', { endpoint: 'getMainPage', mode: 'latest' });
        const resetB = storeB.catchUpMainChanges();
        await heldB.arrived;
        storeB.dispose();
        heldB.release();
        await resetB;

        // A releases old snapshot -> loses CAS against B's abandoned `recovering` state!
        heldA.release();
        await resetA;

        // After `resetPeerTakeoverTimeoutMs` (30ms), A MUST safely take over with a fresh CAS reset -> `ready`!
        for (let i = 0; i < 30 && storeA.getSnapshot().resetState !== 'ready'; i++) {
            await new Promise((r) => setTimeout(r, 15));
        }
        expect(storeA.getSnapshot().resetState).toBe('ready');
        expect(storeA.getSnapshot().latestMainSeq).toBe(11);
        expect(storeA.getSnapshot().l2MainRowCount).toBe(10);

        storeA.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('T3-A: main stream continuous 503 uses bounded exponential backoff (NO infinite microtask loop) and auto-converges once 503 clears', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t3a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedMessages(server, sessionId, 5);
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();

        const store = new ChatListV2Store({
            accountKey: 'acct_t3a',
            sessionId,
            remote,
            repository: repo,
            catchUpRetryBaseDelayMs: 25,
            catchUpRetryMaxDelayMs: 100,
            catchUpMaxRetries: 4,
        });

        await store.openSession();
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t3a_6',
            localId: 'loc_t3a_6',
            mainId: 'm_6',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_6' }),
            issuedAt: clock.now(),
        });

        // Inject 2 consecutive 503s on `getMainChanges`, then allow 3rd attempt to succeed!
        remote.injectNextError({ endpoint: 'getMainChanges' }, 'http_503', 2);

        const reqBefore = remote.getMetrics().requestsByEndpoint.getMainChanges;
        remote.simulateWsReconnect(sessionId);
        await flushMicrotasks(20);

        // Within 1 event-loop turn (microtasks ONLY), MUST make EXACTLY 1 request (NO infinite microtask loop!)
        expect(remote.getMetrics().requestsByEndpoint.getMainChanges - reqBefore).toBe(1);
        expect(store.getSnapshot().needsMainCatchUp).toBe(true);

        // Wait for exponential backoff retries (25ms + 50ms) -> 3rd attempt succeeds and converges to msg 6!
        for (let i = 0; i < 25 && store.getSnapshot().appliedChangeCursor !== '6'; i++) {
            await new Promise((r) => setTimeout(r, 15));
        }
        expect(store.getSnapshot().appliedChangeCursor).toBe('6');
        expect(store.getSnapshot().needsMainCatchUp).toBe(false);
        expect(remote.getMetrics().requestsByEndpoint.getMainChanges - reqBefore).toBe(3);

        store.dispose();
    });

    it('T3-B: process stream continuous 503 uses bounded backoff AND collapseTurn/navigate_away/clearAllV2Caches immediately cancel retry timers', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t3b';
        const turnId = 'turn_t3b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_t3b_beg',
            turnId,
            capsuleMainId: 'cap_t3b',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'T3-B' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_t3b_p1',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_t3b_1',
                    partId: 'lp_t3b_1',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_1' }),
                },
            ],
            issuedAt: clock.now(),
        });

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_t3b',
            sessionId,
            remote,
            repository: repo,
            catchUpRetryBaseDelayMs: 30,
            catchUpRetryMaxDelayMs: 120,
            catchUpMaxRetries: 4,
        });

        await store.openSession();
        expect(store.getSnapshot().expandedTurnIds).toContain(turnId);

        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_t3b_p2',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_t3b_2',
                    partId: 'lp_t3b_2',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_2' }),
                },
            ],
            issuedAt: clock.now(),
        });

        // Continuous 503 on `getProcessChanges`
        remote.injectNextError({ endpoint: 'getProcessChanges', turnId }, 'http_503', 10);
        const procReqBefore = remote.getMetrics().requestsByEndpoint.getProcessChanges;

        remote.simulateWsReconnect(sessionId);
        await flushMicrotasks(20);

        // Within 1 event-loop turn: EXACTLY 1 request (zero microtask storm!)
        expect(remote.getMetrics().requestsByEndpoint.getProcessChanges - procReqBefore).toBe(1);

        // Collapse turn -> MUST immediately cancel pending retry timer -> 0 further requests!
        store.collapseTurn(turnId);
        await new Promise((r) => setTimeout(r, 80));
        expect(remote.getMetrics().requestsByEndpoint.getProcessChanges - procReqBefore).toBe(1);

        store.dispose();
    });

    it('T4: two concurrent cold-start openSession calls dynamically route live WS msg 12 into Open #2 bootstrap buffer with ZERO extra getMainChanges', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t4';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedMessages(server, sessionId, 10);

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_t4',
            sessionId,
            remote,
            repository: repo,
            pageSize: 10,
        });

        // Pause Open #1 at `afterSnapshot` (snapshotChangeSeq = 10)
        const held1 = remote.pauseNext('afterSnapshot', { endpoint: 'getMainPage', mode: 'latest' });
        const open1 = store.openSession({ pageSize: 10 });
        await held1.arrived;

        // Add msg 11, start Open #2 and pause Open #2 at `afterSnapshot` (snapshotChangeSeq = 11)
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t4_11',
            localId: 'loc_t4_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });
        const held2 = remote.pauseNext('afterSnapshot', { endpoint: 'getMainPage', mode: 'latest' });
        const open2 = store.openSession({ pageSize: 10 });
        await held2.arrived;

        // Release stale Open #1 -> MUST return `remoteSynced: false` and NOT disrupt Open #2!
        held1.release();
        const res1 = await open1;
        expect(res1.remoteSynced).toBe(false);

        // Emit live WS msg 12 while Open #2 is STILL paused!
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t4_12',
            localId: 'loc_t4_12',
            mainId: 'm_12',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_12' }),
            issuedAt: clock.now(),
        });
        await flushMicrotasks(12);

        // T4 core assertions BEFORE Open #2 releases:
        // Msg 12 MUST sit inside Open #2's bootstrap buffer, L2 MUST still be empty, and getMainChanges === 0!
        expect(store.getPendingBootstrapBufferLength()).toBeGreaterThanOrEqual(1);
        expect(store.getSnapshot().l2MainRowCount).toBe(0);
        expect(remote.getMetrics().requestsByEndpoint.getMainChanges).toBe(0);

        // Now release Open #2 -> returns `remoteSynced: true`, 0 getMainChanges, and drains msg 12 cleanly!
        held2.release();
        const res2 = await open2;
        await flushMicrotasks(12);

        expect(res2.remoteSynced).toBe(true);
        expect(remote.getMetrics().requestsByEndpoint.getMainChanges).toBe(0);
        expect(store.getSnapshot().latestMainSeq).toBe(12);
        expect(store.getSnapshot().items.some((i) => i.kind === 'main' && i.row.id === 'm_12')).toBe(
            true,
        );

        store.dispose();
    });

    it('T5: direct spy assertions detect mutations removing WS reset barriers OR Store 3-phase reset expectedStateVersion CAS', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_t5';
        const turnId = 'turn_t5';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedMessages(server, sessionId, 5);
        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_t5_beg',
            turnId,
            capsuleMainId: 'cap_t5',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'T5' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_t5_p1',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_t5_1',
                    partId: 'lp_t5_1',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_1' }),
                },
            ],
            issuedAt: clock.now(),
        });

        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_t5',
            sessionId,
            remote,
            repository: repo,
            pageSize: 20,
        });

        await store.openSession({ pageSize: 20 });
        expect(store.getSnapshot().expandedTurnIds).toContain(turnId);

        const spyMainUpsert = vi.spyOn(repo, 'upsertMainRowsAtomic');
        const spyProcUpsert = vi.spyOn(repo, 'upsertProcessRowsAtomic');
        const spyMainReset = vi.spyOn(repo, 'resetSessionMainCacheAtomic');
        const spyProcReset = vi.spyOn(repo, 'resetTurnProcessCacheAtomic');

        // 1. Main & Process `recovering`: live WS MUST enter barrier buffer and invoke ZERO Repository upserts!
        server.advanceMinRetainedChangeSeq('999');
        server.advanceProcessMinRetainedChangeSeq(turnId, '999');

        const heldMainRec = remote.pauseNext('afterSnapshot', { endpoint: 'getMainPage', mode: 'latest' });
        const heldProcRec = remote.pauseNext('afterSnapshot', {
            endpoint: 'getProcessPage',
            turnId,
            mode: 'latest',
        });
        const mainRecPromise = store.catchUpMainChanges();
        const procRecPromise = store.catchUpProcessChanges(turnId);
        await Promise.all([heldMainRec.arrived, heldProcRec.arrived]);

        spyMainUpsert.mockClear();
        spyProcUpsert.mockClear();

        // Emit live main WS & live process WS while BOTH are `recovering`
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t5_mid_main',
            localId: 'loc_t5_mid_main',
            mainId: 'm_t5_mid',
            content: encodeMockPayload({ kind: 'markdown', text: 'mid_main' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_t5_mid_proc',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_t5_mid',
                    partId: 'lp_t5_mid',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'mid_proc' }),
                },
            ],
            issuedAt: clock.now(),
        });
        await flushMicrotasks(12);

        // Removing Store WS reset barrier causes spyMainUpsert / spyProcUpsert to be called -> INSTANT RED!
        expect(spyMainUpsert).toHaveBeenCalledTimes(0);
        expect(spyProcUpsert).toHaveBeenCalledTimes(0);
        expect(store.getPendingResetBufferLength('main')).toBeGreaterThanOrEqual(1);
        expect(store.getPendingResetBufferLength('process', turnId)).toBeGreaterThanOrEqual(1);

        // Release both snapshots -> buffered WS events replay directly without extra changes calls!
        const mainChangesBefore = remote.getMetrics().requestsByEndpoint.getMainChanges;
        const procChangesBefore = remote.getMetrics().requestsByEndpoint.getProcessChanges;
        heldMainRec.release();
        heldProcRec.release();
        await Promise.all([mainRecPromise, procRecPromise]);
        await flushMicrotasks(16);

        expect(remote.getMetrics().requestsByEndpoint.getMainChanges).toBe(mainChangesBefore);
        expect(remote.getMetrics().requestsByEndpoint.getProcessChanges).toBe(procChangesBefore);
        expect(store.getSnapshot().items.some((i) => i.kind === 'main' && i.row.id === 'm_t5_mid')).toBe(
            true,
        );
        expect(
            store.getSnapshot().items.some((i) => i.kind === 'process' && i.row.id === 'p_t5_mid'),
        ).toBe(true);

        // 2. Assert Store explicitly passed `expectedStateVersion` CAS on BOTH `recovering` AND `ready` commits!
        expect(spyMainReset.mock.calls.length).toBeGreaterThanOrEqual(2);
        for (const [callArg] of spyMainReset.mock.calls) {
            expect(typeof callArg.expectedStateVersion).toBe('number');
        }
        expect(spyProcReset.mock.calls.length).toBeGreaterThanOrEqual(2);
        for (const [callArg] of spyProcReset.mock.calls) {
            expect(typeof callArg.expectedStateVersion).toBe('number');
        }

        // 3. Main & Process `recovery_failed` (503): live WS MUST invoke ZERO Repository upserts AND `recovery_failed` passes CAS!
        server.advanceMinRetainedChangeSeq('9999');
        server.advanceProcessMinRetainedChangeSeq(turnId, '9999');
        remote.injectNextError({ endpoint: 'getMainPage' }, 'http_503');
        remote.injectNextError({ endpoint: 'getProcessPage', turnId }, 'http_503');
        spyMainReset.mockClear();
        spyProcReset.mockClear();

        await expect(store.catchUpMainChanges()).rejects.toThrow();
        await expect(store.catchUpProcessChanges(turnId)).rejects.toThrow();

        // Both `recovering` and `recovery_failed` transitions passed explicit `expectedStateVersion`!
        for (const [callArg] of spyMainReset.mock.calls) {
            expect(typeof callArg.expectedStateVersion).toBe('number');
        }
        for (const [callArg] of spyProcReset.mock.calls) {
            expect(typeof callArg.expectedStateVersion).toBe('number');
        }

        spyMainUpsert.mockClear();
        spyProcUpsert.mockClear();
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_t5_fail_main',
            localId: 'loc_t5_fail_main',
            mainId: 'm_t5_fail',
            content: encodeMockPayload({ kind: 'markdown', text: 'fail_main' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_t5_fail_proc',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_t5_fail',
                    partId: 'lp_t5_fail',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'fail_proc' }),
                },
            ],
            issuedAt: clock.now(),
        });
        await flushMicrotasks(12);

        // Removing Store WS reset_failed check causes ordinary Repository upsert calls -> INSTANT RED!
        expect(spyMainUpsert).toHaveBeenCalledTimes(0);
        expect(spyProcUpsert).toHaveBeenCalledTimes(0);

        store.dispose();
    });
});

// ============================================================================
// Round 4 Final Acceptance Closure Suite (U1-A/B, U2-A/B, U3-A/B + P1-1)
// ============================================================================

describe('Phase 1 Round 4 Final Acceptance Suite (U1~U3 + P1-1)', () => {
    function seedLinear(
        server: ReferenceChatV2Server,
        sessionId: string,
        count: number,
        startTs = 1_700_000_000_000,
    ): void {
        for (let i = 1; i <= count; i++) {
            const r = server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_u_seed_${sessionId}_${i}`,
                localId: `loc_u_seed_${sessionId}_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `orig_${i}` }),
                issuedAt: startTs + i * 10,
            });
            expect(r.status).toBe('applied');
        }
    }

    it('U1-A: when historical [1..10] is evicted by peer B reset and first around_seq recovery returns 503, A retains recovery intent, auto-retries, restores redacted m_2, and clears stale error', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_u1a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinear(server, sessionId, 50);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_u1a_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_u1a',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
            catchUpRetryBaseDelayMs: 20,
            catchUpRetryMaxDelayMs: 80,
            catchUpMaxRetries: 4,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_u1a',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
        });

        await storeA.openSession({ pageSize: 10 });
        await storeB.openSession({ pageSize: 10 });

        // 1. A jumps to m_2 -> L2 is [1..10], ReadingHistory, anchorMainSeq = 2
        await storeA.jumpToMainSeq(2, 10);
        expect(storeA.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 10 });
        expect(storeA.getSnapshot().readingState.anchorMainSeq).toBe(2);

        // 2. A disconnects; server redacts m_2 + retention 51; B resets to [41..50], evicting [1..10]!
        remoteA.simulateWsDisconnect(sessionId);
        server.redactMainRowInPlace(
            'm_2',
            encodeMockPayload({ kind: 'redacted', text: 'withdrawn_u1a' }),
        );
        server.advanceMinRetainedChangeSeq('51');
        const bReset = await storeB.catchUpMainChanges();
        expect(bReset.requiresSnapshotReset).toBe(true);

        // 3. Inject 503 ONLY on A's first around_seq recovery fetch!
        remoteA.injectNextError({ endpoint: 'getMainPage', mode: 'around_seq' }, 'http_503', 1);

        // 4. A reconnects -> first around_seq hits 503 -> MUST NOT declare empty L2 verified;
        //    bounded backoff MUST re-execute around_seq recovery, restore [1..10] with withdrawn_u1a, and clear stale error!
        remoteA.simulateWsReconnect(sessionId);
        for (let i = 0; i < 40; i++) {
            const cur = storeA.getSnapshot();
            if (
                cur.appliedChangeCursor === '51' &&
                cur.l2MainRowCount === 10 &&
                cur.lastError === null
            ) {
                break;
            }
            await new Promise((r) => setTimeout(r, 15));
        }

        const snapA = storeA.getSnapshot();
        expect(snapA.l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 10 });
        expect(snapA.appliedChangeCursor).toBe('51');
        expect(snapA.needsMainCatchUp).toBe(false);
        expect(snapA.lastError).toBeNull(); // P1-1: stale 503 error cleared after convergence!
        const m2 = snapA.items.find((i) => i.kind === 'main' && i.row.id === 'm_2');
        expect(m2?.kind).toBe('main');
        if (m2?.kind === 'main') {
            expect(decodeMockPayload(m2.row.content).text).toBe('withdrawn_u1a');
            expect(m2.row.rowRevision).toBeGreaterThanOrEqual(2);
        }

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('U1-B: when process historical [6..10] is evicted by peer B reset and first process recovery page returns 503, A auto-retries, restores [12..16], and clears stale processErrorsByTurn', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_u1b';
        const turnId = 'turn_u1b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_u1b_beg',
            turnId,
            capsuleMainId: 'cap_u1b',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'U1-B' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_u1b_b1',
            turnId,
            producerEpoch: 1,
            parts: Array.from({ length: 15 }, (_, idx) => ({
                id: `p_u1b_${idx + 1}`,
                partId: `lp_u1b_${idx + 1}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${idx + 1}` }),
            })),
            issuedAt: clock.now(),
        });

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_u1b_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_u1b',
            sessionId,
            remote: remoteA,
            repository: repoA,
            processPageSize: 5,
            processL2MaxRowsPerTurn: 5,
            catchUpRetryBaseDelayMs: 20,
            catchUpRetryMaxDelayMs: 80,
            catchUpMaxRetries: 4,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_u1b',
            sessionId,
            remote: remoteB,
            repository: repoB,
            processPageSize: 5,
            processL2MaxRowsPerTurn: 5,
        });

        await storeA.openSession();
        await storeB.openSession();
        await storeA.loadOlderProcessPage(turnId, 5);
        expect(
            storeA
                .getSnapshot()
                .items.flatMap((i) => (i.kind === 'process' ? [i.row.processSeq] : [])),
        ).toEqual([6, 7, 8, 9, 10]);

        // Disconnect A, add step 16 + advance process retention -> B resets to ONLY [12..16], evicting [6..10]!
        remoteA.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_u1b_16',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_u1b_16',
                    partId: 'lp_u1b_16',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_16' }),
                },
            ],
            issuedAt: clock.now(),
        });
        server.advanceProcessMinRetainedChangeSeq(turnId, '16');
        const bProcReset = await storeB.catchUpProcessChanges(turnId, 5);
        expect(bProcReset.requiresSnapshotReset).toBe(true);

        // Inject 503 ONLY on A's first process recovery page!
        remoteA.injectNextError({ endpoint: 'getProcessPage', turnId }, 'http_503', 1);

        // Reconnect A -> first recovery fails 503 -> bounded retry MUST restore [12..16] AND clear stale processErrorsByTurn!
        remoteA.simulateWsReconnect(sessionId);
        for (let i = 0; i < 30; i++) {
            const seqs = storeA
                .getSnapshot()
                .items.flatMap((it) => (it.kind === 'process' ? [it.row.processSeq] : []));
            if (seqs.length === 5 && seqs[4] === 16) break;
            await new Promise((r) => setTimeout(r, 15));
        }

        const snapA = storeA.getSnapshot();
        const finalSeqs = snapA.items.flatMap((i) =>
            i.kind === 'process' ? [i.row.processSeq] : [],
        );
        expect(finalSeqs).toEqual([12, 13, 14, 15, 16]);
        expect(snapA.processErrorsByTurn[turnId]).toBeNull(); // P1-1: stale 503 cleared!

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('U2-A: delayed main local repository read released AFTER Clear Cache MUST NOT resurrect L1/L2/Coverage/cursor/latestMainSeq', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_u2a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinear(server, sessionId, 10);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_u2a_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_u2a',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 20,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_u2a',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 20,
        });

        await storeA.openSession({ pageSize: 20 });
        await storeB.openSession({ pageSize: 20 });

        // Disconnect A; server adds msg 11 and B persists it to shared IDB!
        remoteA.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_u2a_11',
            localId: 'loc_u2a_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 15 && storeB.getSnapshot().latestMainSeq < 11; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(storeB.getSnapshot().latestMainSeq).toBe(11);
        // Dispose B so B's passive cross-tab BroadcastChannel listener does not auto-rebuild the shared DB after A clears it!
        storeB.dispose();

        // Intercept repoA.getLatestMainRows so the read completes from DB but pauses BEFORE returning to Store A!
        const origGetLatest = repoA.getLatestMainRows.bind(repoA);
        let arrivedRead!: () => void;
        let releaseRead!: () => void;
        const readArrived = new Promise<void>((r) => {
            arrivedRead = r;
        });
        const readWait = new Promise<void>((r) => {
            releaseRead = r;
        });
        let interceptOnce = true;
        repoA.getLatestMainRows = async (acct, sess, limit) => {
            const result = await origGetLatest(acct, sess, limit);
            if (interceptOnce) {
                interceptOnce = false;
                arrivedRead();
                await readWait;
            }
            return result;
        };

        // Trigger A's cross-instance refresh via catchUpMainChanges -> pauses inside `getLatestMainRows`!
        const catchUpPromise = storeA.catchUpMainChanges();
        await readArrived;

        // Now Clear Cache WITHOUT reload -> wipes DB & bumps cacheEpoch 1 -> 2!
        const newEpoch = await storeA.clearAllV2Caches({ reloadIfOpen: false });
        expect(newEpoch).toBe(2);
        expect(storeA.getSnapshot().l2MainRowCount).toBe(0);

        // Release the delayed stale `getLatestMainRows` result -> MUST be silently discarded!
        releaseRead();
        await catchUpPromise;
        await new Promise((r) => setTimeout(r, 20));

        const snapAfter = storeA.getSnapshot();
        expect(snapAfter.cacheEpoch).toBe(2);
        expect(snapAfter.l2MainRowCount).toBe(0);
        expect(snapAfter.coverageRanges).toEqual([]);
        expect(snapAfter.appliedChangeCursor).toBe('0');
        expect(snapAfter.latestMainSeq).toBe(0);
        expect(await repoA.getAllMainRows('acct_u2a', sessionId)).toEqual([]);

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('U2-B: delayed process local repository read released AFTER Clear Cache or collapseTurn MUST NOT pollute process L2 or resurrect cleared state', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_u2b';
        const turnId = 'turn_u2b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_u2b_beg',
            turnId,
            capsuleMainId: 'cap_u2b',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'U2-B' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_u2b_b1',
            turnId,
            producerEpoch: 1,
            parts: [1, 2, 3].map((i) => ({
                id: `p_u2b_${i}`,
                partId: `lp_u2b_${i}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${i}` }),
            })),
            issuedAt: clock.now(),
        });

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_u2b_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_u2b',
            sessionId,
            remote: remoteA,
            repository: repoA,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_u2b',
            sessionId,
            remote: remoteB,
            repository: repoB,
        });

        await storeA.openSession();
        await storeB.openSession();
        expect(storeA.getSnapshot().expandedTurnIds).toContain(turnId);

        // Disconnect A, add step 4, let B persist step 4 to shared IDB!
        remoteA.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_u2b_b2',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_u2b_4',
                    partId: 'lp_u2b_4',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_4' }),
                },
            ],
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 15; i++) {
            const p = await repoB.getProcessRows('acct_u2b', sessionId, turnId);
            if (p.length >= 4) break;
            await new Promise((r) => setTimeout(r, 10));
        }

        // Case 1: Pause `repoA.getProcessRows` -> collapseTurn BEFORE read returns -> stale read MUST NOT repopulate collapsed turn!
        const origGetProc = repoA.getProcessRows.bind(repoA);
        let arrived1!: () => void;
        let release1!: () => void;
        const pArrived1 = new Promise<void>((r) => {
            arrived1 = r;
        });
        const pWait1 = new Promise<void>((r) => {
            release1 = r;
        });
        let interceptCount = 0;
        repoA.getProcessRows = async (acct, sess, tid, range) => {
            const res = await origGetProc(acct, sess, tid, range);
            interceptCount += 1;
            if (interceptCount === 1) {
                arrived1();
                await pWait1;
            }
            return res;
        };

        const procCatchUp1 = storeA.catchUpProcessChanges(turnId);
        await pArrived1;

        storeA.collapseTurn(turnId);
        expect(storeA.getSnapshot().expandedTurnIds).toEqual([]);

        release1();
        await procCatchUp1;
        await new Promise((r) => setTimeout(r, 15));
        expect(storeA.getSnapshot().items.some((i) => i.kind === 'process')).toBe(false);

        // Case 2: Reconnect A to re-expand cleanly, disconnect A while B persists step 5,
        // pause `getProcessRowsWindow`, then Clear Cache -> releasing delayed read MUST keep everything empty!
        remoteA.simulateWsReconnect(sessionId);
        await storeA.expandTurn(turnId);
        remoteA.simulateWsDisconnect(sessionId);

        const origWin = repoA.getProcessRowsWindow!.bind(repoA);
        let arrived2!: () => void;
        let release2!: () => void;
        const pArrived2 = new Promise<void>((r) => {
            arrived2 = r;
        });
        const pWait2 = new Promise<void>((r) => {
            release2 = r;
        });
        let interceptWin = true;
        repoA.getProcessRowsWindow = async (acct, sess, tid, opts) => {
            const res = await origWin(acct, sess, tid, opts);
            if (interceptWin) {
                interceptWin = false;
                arrived2();
                await pWait2;
            }
            return res;
        };

        // Add step 5 via B so A triggers tail_advanced -> getProcessRowsWindow!
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_u2b_b3',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_u2b_5',
                    partId: 'lp_u2b_5',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_5' }),
                },
            ],
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 15; i++) {
            const p = await repoB.getProcessRows('acct_u2b', sessionId, turnId);
            if (p.length >= 5) break;
            await new Promise((r) => setTimeout(r, 10));
        }
        // Dispose B so B's passive cross-tab rebuild does not repopulate shared DB after A clears it!
        storeB.dispose();

        const procCatchUp2 = storeA.catchUpProcessChanges(turnId);
        await pArrived2;

        await storeA.clearAllV2Caches({ reloadIfOpen: false });
        release2();
        await procCatchUp2;
        await new Promise((r) => setTimeout(r, 20));

        const snapAfterClear = storeA.getSnapshot();
        expect(snapAfterClear.cacheEpoch).toBe(2);
        expect(snapAfterClear.l2MainRowCount).toBe(0);
        expect(snapAfterClear.items).toEqual([]);
        expect(await repoA.getProcessRows('acct_u2b', sessionId, turnId)).toEqual([]);

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('U3-A: when winning peer B writes recovery_failed (503) and exits before A hits reset CAS conflict, A automatically takes over and recovers main to ready', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_u3a';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        seedLinear(server, sessionId, 10);

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_u3a_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_u3a',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
            catchUpRetryBaseDelayMs: 15,
            catchUpRetryMaxDelayMs: 60,
            catchUpMaxRetries: 4,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_u3a',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
        });

        await storeA.openSession({ pageSize: 10 });
        await storeB.openSession({ pageSize: 10 });

        remoteA.simulateWsDisconnect(sessionId);
        remoteB.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_u3a_11',
            localId: 'loc_u3a_11',
            mainId: 'm_11',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_11' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('11');

        // 1. A starts reset and pauses at `afterSnapshot`
        const heldA = remoteA.pauseNext('afterSnapshot', { endpoint: 'getMainPage', mode: 'latest' });
        const resetA = storeA.catchUpMainChanges();
        await heldA.arrived;

        // 2. B starts newer reset (wins version!), hits 503 -> persists `recovery_failed` -> EXITS!
        remoteB.injectNextError({ endpoint: 'getMainPage' }, 'http_503', 1);
        await expect(storeB.catchUpMainChanges()).rejects.toThrow();
        expect((await repoB.getSessionState('acct_u3a', sessionId))?.resetState).toBe(
            'recovery_failed',
        );
        storeB.dispose();

        // 3. Release A's stale snapshot -> CAS conflict reads `recovery_failed` -> A MUST auto-takeover!
        heldA.release();
        await resetA;

        for (let i = 0; i < 30 && storeA.getSnapshot().resetState !== 'ready'; i++) {
            await new Promise((r) => setTimeout(r, 15));
        }

        expect(storeA.getSnapshot().resetState).toBe('ready');
        expect(storeA.getSnapshot().latestMainSeq).toBe(11);
        expect(storeA.getSnapshot().l2MainRowCount).toBe(10);

        // 4. Reconnect A and verify live WS msg 12 arrives cleanly!
        remoteA.simulateWsReconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_u3a_12',
            localId: 'loc_u3a_12',
            mainId: 'm_12',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_12' }),
            issuedAt: clock.now(),
        });
        for (let i = 0; i < 20 && storeA.getSnapshot().latestMainSeq < 12; i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(storeA.getSnapshot().latestMainSeq).toBe(12);
        expect(
            storeA.getSnapshot().items.some((i) => i.kind === 'main' && i.row.id === 'm_12'),
        ).toBe(true);

        storeA.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('U3-B: symmetric process stream takeover when winning peer B writes recovery_failed and exits, with 1 subscription and zero infinite retries', async () => {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const sessionId = 'sess_u3b';
        const turnId = 'turn_u3b';
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_u3b_beg',
            turnId,
            capsuleMainId: 'cap_u3b',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'U3-B' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_u3b_b1',
            turnId,
            producerEpoch: 1,
            parts: [1, 2, 3].map((i) => ({
                id: `p_u3b_${i}`,
                partId: `lp_u3b_${i}`,
                partKind: 'tool' as const,
                content: encodeMockPayload({ kind: 'process_step', text: `step_${i}` }),
            })),
            issuedAt: clock.now(),
        });

        const remoteA = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const remoteB = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        const sharedDbName = `v2_u3b_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_u3b',
            sessionId,
            remote: remoteA,
            repository: repoA,
            catchUpRetryBaseDelayMs: 15,
            catchUpRetryMaxDelayMs: 60,
            catchUpMaxRetries: 4,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_u3b',
            sessionId,
            remote: remoteB,
            repository: repoB,
        });

        await storeA.openSession();
        await storeB.openSession();
        expect(storeA.getSnapshot().expandedTurnIds).toContain(turnId);

        remoteA.simulateWsDisconnect(sessionId);
        remoteB.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_u3b_b2',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_u3b_4',
                    partId: 'lp_u3b_4',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_4' }),
                },
            ],
            issuedAt: clock.now(),
        });
        server.advanceProcessMinRetainedChangeSeq(turnId, '4');

        // 1. A starts process reset and pauses at `afterSnapshot`
        const heldProcA = remoteA.pauseNext('afterSnapshot', {
            endpoint: 'getProcessPage',
            turnId,
            mode: 'latest',
        });
        const resetProcA = storeA.catchUpProcessChanges(turnId);
        await heldProcA.arrived;

        // 2. B starts newer process reset, hits 503 -> writes `recovery_failed` -> EXITS!
        remoteB.injectNextError({ endpoint: 'getProcessPage', turnId }, 'http_503', 1);
        await expect(storeB.catchUpProcessChanges(turnId)).rejects.toThrow();
        expect((await repoB.getTurnProcessState('acct_u3b', sessionId, turnId))?.resetState).toBe(
            'recovery_failed',
        );
        storeB.dispose();

        // 3. Release A's stale snapshot -> CAS conflict reads `recovery_failed` -> A takes over!
        heldProcA.release();
        await resetProcA;

        for (let i = 0; i < 30 && storeA.getSnapshot().processResetStatesByTurn[turnId] !== 'ready'; i++) {
            await new Promise((r) => setTimeout(r, 15));
        }

        const snapA = storeA.getSnapshot();
        expect(snapA.processResetStatesByTurn[turnId]).toBe('ready');
        expect(snapA.processErrorsByTurn[turnId]).toBeNull();
        expect(
            snapA.items.flatMap((i) => (i.kind === 'process' ? [i.row.id] : [])),
        ).toEqual(['p_u3b_1', 'p_u3b_2', 'p_u3b_3', 'p_u3b_4']);
        expect(server.getActiveProcessSubscriptionCount(turnId)).toBe(1);

        storeA.dispose();
        repoA.dispose();
        repoB.dispose();
    });
});

describe('Phase 1 Round 5 Final Acceptance Suite (V1~V4)', () => {
    function createInstantSession(messageCount: number, sessionId = 'sess_r5') {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        for (let i = 1; i <= messageCount; i++) {
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_${sessionId}_${i}`,
                localId: `loc_${sessionId}_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `msg_${i}` }),
                issuedAt: clock.now(),
            });
        }
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        return { server, remote, clock, sessionId };
    }

    it('V1-A: main reset pre-read getSessionState invalidated by clearAllV2Caches(reloadIfOpen:false) aborts with zero rebuild', async () => {
        const { server, remote, clock, sessionId } = createInstantSession(20, 'sess_v1a');
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_v1a',
            sessionId,
            remote,
            repository: repo,
            pageSize: 5,
        });

        await store.openSession({ pageSize: 5 });
        expect(store.getSnapshot().cacheEpoch).toBe(1);
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 16, toSeq: 20 });

        // Force main snapshot reset on next catchUp
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_v1a_21',
            localId: 'loc_v1a_21',
            mainId: 'm_21',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_21' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('22');

        // Pause the 2nd `getSessionState` call inside `executeCatchUpMainChanges` (the `preResetState` read!)
        let stateCallCount = 0;
        let arrivedResolve!: () => void;
        const preResetArrived = new Promise<void>((r) => {
            arrivedResolve = r;
        });
        let releasePreReset!: () => void;
        const preResetGate = new Promise<void>((r) => {
            releasePreReset = r;
        });
        const origGetSessionState = repo.getSessionState.bind(repo);
        repo.getSessionState = async (accountKey, sid) => {
            stateCallCount += 1;
            const res = await origGetSessionState(accountKey, sid);
            if (stateCallCount === 2) {
                arrivedResolve();
                await preResetGate;
            }
            return res;
        };

        const catchUpPromise = store.catchUpMainChanges();
        await preResetArrived;

        // Track any remote `getMainPage` requests AFTER Clear Cache
        let getMainPageCallsAfterClear = 0;
        const origGetMainPage = remote.getMainPage.bind(remote);
        remote.getMainPage = async (req) => {
            getMainPageCallsAfterClear += 1;
            return origGetMainPage(req);
        };

        // Self-clear with `reloadIfOpen: false` while `preResetState` is suspended!
        await store.clearAllV2Caches({ reloadIfOpen: false });
        expect(store.getSnapshot().cacheEpoch).toBe(2);
        expect(store.getSnapshot().items.length).toBe(0);

        // Release stale `preResetState` read -> MUST abort cleanly with ZERO rebuild & ZERO repo writes!
        releasePreReset();
        await catchUpPromise;
        await new Promise((r) => setTimeout(r, 30));

        const snap = store.getSnapshot();
        expect(snap.cacheEpoch).toBe(2);
        expect(snap.items.length).toBe(0);
        expect(snap.appliedChangeCursor).toBe('0');
        expect((await repo.getLatestMainRows('acct_v1a', sessionId, 20)).rows.length).toBe(0);
        expect(getMainPageCallsAfterClear).toBe(0);

        store.dispose();
    });

    it('V1-B: process reset pre-read getTurnProcessState invalidated by clearAllV2Caches(reloadIfOpen:false) aborts with zero rebuild', async () => {
        const { server, remote, clock, sessionId } = createInstantSession(2, 'sess_v1b');
        const turnId = 't_v1b';
        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_v1b_start',
            turnId,
            capsuleMainId: 'cap_v1b',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'V1-B' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_v1b_b1',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_v1b_1',
                    partId: 'lp_v1b_1',
                    partKind: 'reasoning' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_1' }),
                },
                {
                    id: 'p_v1b_2',
                    partId: 'lp_v1b_2',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_2' }),
                },
            ],
            issuedAt: clock.now(),
        });

        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_v1b',
            sessionId,
            remote,
            repository: repo,
        });

        await store.openSession();
        expect(store.getSnapshot().expandedTurnIds).toContain(turnId);

        // Force process snapshot reset on next process catchUp
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_v1b_b2',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_v1b_3',
                    partId: 'lp_v1b_3',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_3' }),
                },
            ],
            issuedAt: clock.now(),
        });
        server.advanceProcessMinRetainedChangeSeq(turnId, '3');

        // Pause the 2nd `getTurnProcessState` call inside `executeCatchUpProcessChanges` (the `preResetState` read!)
        let procStateCallCount = 0;
        let arrivedResolve!: () => void;
        const preResetArrived = new Promise<void>((r) => {
            arrivedResolve = r;
        });
        let releasePreReset!: () => void;
        const preResetGate = new Promise<void>((r) => {
            releasePreReset = r;
        });
        const origGetTurnProcessState = repo.getTurnProcessState.bind(repo);
        repo.getTurnProcessState = async (accountKey, sid, tid) => {
            procStateCallCount += 1;
            const res = await origGetTurnProcessState(accountKey, sid, tid);
            if (tid === turnId && procStateCallCount === 2) {
                arrivedResolve();
                await preResetGate;
            }
            return res;
        };

        const catchUpProcPromise = store.catchUpProcessChanges(turnId);
        await preResetArrived;

        let mainPageCallsAfterClear = 0;
        let procPageCallsAfterClear = 0;
        const origGetMainPage = remote.getMainPage.bind(remote);
        const origGetProcessPage = remote.getProcessPage.bind(remote);
        remote.getMainPage = async (req) => {
            mainPageCallsAfterClear += 1;
            return origGetMainPage(req);
        };
        remote.getProcessPage = async (req) => {
            procPageCallsAfterClear += 1;
            return origGetProcessPage(req);
        };

        await store.clearAllV2Caches({ reloadIfOpen: false });
        expect(store.getSnapshot().cacheEpoch).toBe(2);

        releasePreReset();
        await catchUpProcPromise;
        await new Promise((r) => setTimeout(r, 30));

        const snap = store.getSnapshot();
        expect(snap.cacheEpoch).toBe(2);
        expect(snap.items.length).toBe(0);
        expect((await repo.getProcessRows('acct_v1b', sessionId, turnId)).length).toBe(0);
        expect(mainPageCallsAfterClear).toBe(0);
        expect(procPageCallsAfterClear).toBe(0);

        store.dispose();
    });

    it('V2: stale hydrateTurnProcessWindowFromLocal on same expandGeneration cannot overwrite post-reset process projection', async () => {
        const { server, remote, clock, sessionId } = createInstantSession(2, 'sess_v2');
        const turnId = 't_v2';
        server.executeCommand({
            domain: 'producer',
            type: 'BeginTurn',
            sessionId,
            operationId: 'op_v2_start',
            turnId,
            capsuleMainId: 'cap_v2',
            producerEpoch: 1,
            summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'V2' }),
            issuedAt: clock.now(),
        });
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_v2_b1',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_v2_1',
                    partId: 'lp_v2_1',
                    partKind: 'reasoning' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_1' }),
                },
                {
                    id: 'p_v2_2',
                    partId: 'lp_v2_2',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_2' }),
                },
            ],
            issuedAt: clock.now(),
        });

        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_v2',
            sessionId,
            remote,
            repository: repo,
        });

        await store.openSession();
        expect(store.getSnapshot().expandedTurnIds).toContain(turnId);
        expect(
            store.getSnapshot().items.flatMap((i) => (i.kind === 'process' ? [i.row.id] : [])),
        ).toEqual(['p_v2_1', 'p_v2_2']);

        // Intercept next `getProcessRowsWindow` to capture stale `[1, 2]` hydration and hold it across reset!
        let arrivedResolve!: () => void;
        const hydrateArrived = new Promise<void>((r) => {
            arrivedResolve = r;
        });
        let releaseHydrate!: () => void;
        const hydrateGate = new Promise<void>((r) => {
            releaseHydrate = r;
        });
        const origGetWindow = repo.getProcessRowsWindow!.bind(repo);
        let interceptedOnce = false;
        repo.getProcessRowsWindow = async (accountKey, sid, tid, query) => {
            const res = await origGetWindow(accountKey, sid, tid, query);
            if (!interceptedOnce && tid === turnId) {
                interceptedOnce = true;
                arrivedResolve();
                await hydrateGate;
            }
            return res;
        };

        // Call `expandTurn` again while already expanded (same `expandGeneration`!)
        const repeatExpandPromise = store.expandTurn(turnId);
        await hydrateArrived;

        // While stale hydration is suspended, force a process reset that advances to `[1, 2, 3]`!
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'producer',
            type: 'AppendProcessBatch',
            sessionId,
            operationId: 'op_v2_b2',
            turnId,
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_v2_3',
                    partId: 'lp_v2_3',
                    partKind: 'tool' as const,
                    content: encodeMockPayload({ kind: 'process_step', text: 'step_3' }),
                },
            ],
            issuedAt: clock.now(),
        });
        server.advanceProcessMinRetainedChangeSeq(turnId, '3');

        await store.catchUpProcessChanges(turnId);
        expect(
            store.getSnapshot().items.flatMap((i) => (i.kind === 'process' ? [i.row.id] : [])),
        ).toEqual(['p_v2_1', 'p_v2_2', 'p_v2_3']);

        // P1 observability: Spy directly on publish targets BEFORE releasing stale hydration to prove
        // the stale candidate is rejected BEFORE entering publish (zero `processByTurn.set` / cursor / durable align writes)!
        const internalStore = store as unknown as {
            processByTurn: Map<string, Map<string, unknown>>;
            processAppliedCursorByTurn: Map<string, string>;
            processProjectionCursorByTurn: Map<string, string>;
            alignTurnProcessStateFromDurable: (state: unknown) => void;
        };
        const setProcessSpy = vi.spyOn(internalStore.processByTurn, 'set');
        const setProjCursorSpy = vi.spyOn(internalStore.processProjectionCursorByTurn, 'set');
        const alignProcSpy = vi.spyOn(internalStore, 'alignTurnProcessStateFromDurable');

        // Release stale `[1, 2]` hydration -> MUST be rejected by `processSyncEpoch` & cursor monotonicity!
        releaseHydrate();
        await repeatExpandPromise;

        expect(setProcessSpy).not.toHaveBeenCalled();
        expect(setProjCursorSpy).not.toHaveBeenCalled();
        expect(alignProcSpy).not.toHaveBeenCalled();

        const snap = store.getSnapshot();
        expect(snap.items.flatMap((i) => (i.kind === 'process' ? [i.row.id] : []))).toEqual([
            'p_v2_1',
            'p_v2_2',
            'p_v2_3',
        ]);
        const persistedProcState = await repo.getTurnProcessState('acct_v2', sessionId, turnId);
        expect(persistedProcState?.appliedChangeCursor).toBe('3');
        expect(internalStore.processAppliedCursorByTurn.get(turnId)).toBe('3');
        expect(internalStore.processProjectionCursorByTurn.get(turnId)).toBe('3');

        store.dispose();
    });

    it('V3: dual-IDB reset CAS loser in ReadingHistory preserves anchorMainSeq and recovers around_seq window instead of jumping to peer latest', async () => {
        const { server, remote: remoteA, clock, sessionId } = createInstantSession(50, 'sess_v3');
        const remoteB = new MockChatV2RemoteSource({
            preset: 'instant',
            clock,
            servers: [server],
        });

        const sharedDbName = `v3_cas_history_${Date.now()}_${Math.random()}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_v3',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_v3',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
        });

        await storeA.openSession({ pageSize: 10 });
        await storeB.openSession({ pageSize: 10 });

        // Store A jumps to historical anchor `m_2` (`ReadingHistory`, window `[1..10]`); B stays at bottom (`Following`, `[41..50]`).
        await storeA.jumpToMainSeq(2, 10);
        expect(storeA.getSnapshot().readingState.mode).toBe('ReadingHistory');
        expect(storeA.getSnapshot().readingState.anchorMainSeq).toBe(2);
        expect(storeA.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 10 });

        // Disconnect both, redact `m_2`, add `m_51`, and advance minRetainedChangeSeq to trigger snapshot reset!
        remoteA.simulateWsDisconnect(sessionId);
        remoteB.simulateWsDisconnect(sessionId);
        server.redactMainRowInPlace(
            'm_2',
            encodeMockPayload({ kind: 'redacted', text: '[REDACTED]' }),
        );
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_v3_51',
            localId: 'loc_v3_51',
            mainId: 'm_51',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_51' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('52');

        // 1. A starts reset and pauses at `afterSnapshot` of `around_seq(2)`
        const heldA = remoteA.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'around_seq',
        });
        const resetA = storeA.catchUpMainChanges();
        await heldA.arrived;

        // 2. B wins reset CAS with `latest` -> shared DB now ONLY covers `[42..51]`!
        await storeB.catchUpMainChanges();
        expect(storeB.getSnapshot().resetState).toBe('ready');
        expect(storeB.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 42, toSeq: 51 });

        // 3. Release A -> A hits CAS conflict, sees DB doesn't cover anchor 2, keeps ReadingHistory + anchorMainSeq=2,
        //    and automatically recovers `around_seq(2)` with redacted `m_2`!
        heldA.release();
        await resetA;

        for (
            let i = 0;
            i < 30 &&
            (storeA.getSnapshot().resetState !== 'ready' ||
                storeA.getSnapshot().l2WindowBounds.fromSeq === 0);
            i++
        ) {
            await new Promise((r) => setTimeout(r, 15));
        }

        const snapA = storeA.getSnapshot();
        expect(snapA.resetState).toBe('ready');
        expect(snapA.readingState.mode).toBe('ReadingHistory');
        expect(snapA.readingState.anchorMainSeq).toBe(2);
        expect(snapA.l2WindowBounds.fromSeq).toBeLessThanOrEqual(2);
        expect(snapA.l2WindowBounds.toSeq).toBeGreaterThanOrEqual(2);
        const row2 = snapA.items.find((i) => i.kind === 'main' && i.row.id === 'm_2');
        expect(row2?.kind === 'main' && row2.row.rowRevision >= 2).toBe(true);
        expect(row2?.kind === 'main' && decodeMockPayload(row2.row.content).text).toBe(
            '[REDACTED]',
        );
        const internalStoreA = storeA as unknown as { mainProjectionAppliedCursor: string };
        expect(internalStoreA.mainProjectionAppliedCursor).toBe(snapA.appliedChangeCursor);

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('V4: newer pagination error recorded via recordMainError is NOT wiped when older catchUp 503 retry later converges', async () => {
        const { server, remote, clock, sessionId } = createInstantSession(20, 'sess_v4');
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store({
            accountKey: 'acct_v4',
            sessionId,
            remote,
            repository: repo,
            pageSize: 5,
            catchUpRetryBaseDelayMs: 40,
            catchUpRetryMaxDelayMs: 120,
            catchUpMaxRetries: 4,
        });

        await store.openSession({ pageSize: 5 });
        expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 16, toSeq: 20 });

        // Disconnect WS and append `m_21`, then inject 1x 503 on `getMainChanges` so catchUp enters 40ms backoff
        remote.simulateWsDisconnect(sessionId);
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_v4_21',
            localId: 'loc_v4_21',
            mainId: 'm_21',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_21' }),
            issuedAt: clock.now(),
        });
        remote.injectNextError({ endpoint: 'getMainChanges' }, 'http_503', 1);

        await expect(store.catchUpMainChanges()).rejects.toThrow();
        expect(store.getSnapshot().lastError).toBeTruthy();

        // During catchUp backoff window, `loadOlderPage` fails with a NEWER distinct error!
        const origGetMainPage = remote.getMainPage.bind(remote);
        let failedOlderOnce = false;
        remote.getMainPage = async (req) => {
            if (!failedOlderOnce && req.mode === 'before_seq') {
                failedOlderOnce = true;
                throw new Error('OLDER_PAGE_FAILED_V4');
            }
            return origGetMainPage(req);
        };
        await expect(store.loadOlderPage(5)).rejects.toThrow('OLDER_PAGE_FAILED_V4');
        expect(store.getSnapshot().lastError).toBe('OLDER_PAGE_FAILED_V4');

        // Wait for catchUp backoff retry to succeed & converge `m_21`!
        for (let i = 0; i < 30 && store.getSnapshot().latestMainSeq < 21; i++) {
            await new Promise((r) => setTimeout(r, 15));
        }

        const snap = store.getSnapshot();
        expect(snap.latestMainSeq).toBe(21);
        expect(snap.needsMainCatchUp).toBe(false);
        // Newer pagination error MUST NOT be cleared by older catchUp recovery!
        expect(snap.lastError).toBe('OLDER_PAGE_FAILED_V4');

        store.dispose();
    });
});

describe('Phase 1 Round 6 Final Sign-off Suite (W1 & W2)', () => {
    function createW6Session(messageCount: number, sessionId: string) {
        const clock = new ImmediateVirtualClock(1_700_000_000_000);
        const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });
        for (let i = 1; i <= messageCount; i++) {
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_${sessionId}_${i}`,
                localId: `loc_${sessionId}_${i}`,
                mainId: `m_${i}`,
                content: encodeMockPayload({ kind: 'markdown', text: `msg_${i}` }),
                issuedAt: clock.now(),
            });
        }
        const remote = new MockChatV2RemoteSource({ preset: 'instant', clock, servers: [server] });
        return { server, remote, clock, sessionId };
    }

    it('W1: dual-IDB reset CAS loser in Following rejects peer historical island [1..10] and auto-recovers real latest tail [42..51] with v===0 and hasMoreNewer===false', async () => {
        const { server, remote: remoteA, clock, sessionId } = createW6Session(50, 'sess_w1');
        const remoteB = new MockChatV2RemoteSource({
            preset: 'instant',
            clock,
            servers: [server],
        });

        const sharedDbName = `w1_cas_following_${Date.now()}_${Math.random()}`;
        const repoA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const repoB = new IndexedDBChatV2Repository({ dbName: sharedDbName });

        const storeA = new ChatListV2Store({
            accountKey: 'acct_w1',
            sessionId,
            remote: remoteA,
            repository: repoA,
            pageSize: 10,
        });
        const storeB = new ChatListV2Store({
            accountKey: 'acct_w1',
            sessionId,
            remote: remoteB,
            repository: repoB,
            pageSize: 10,
        });

        await storeA.openSession({ pageSize: 10 });
        await storeB.openSession({ pageSize: 10 });

        // Reverse of V3: A stays Following `[41..50]`, B jumps to historical `m_2` `[1..10]`!
        await storeB.jumpToMainSeq(2, 10);
        expect(storeA.getSnapshot().readingState.mode).toBe('Following');
        expect(storeA.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 41, toSeq: 50 });
        expect(storeB.getSnapshot().readingState.mode).toBe('ReadingHistory');
        expect(storeB.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 10 });

        // Disconnect both, redact `m_2`, append `m_51`, and advance minRetainedChangeSeq to trigger reset!
        remoteA.simulateWsDisconnect(sessionId);
        remoteB.simulateWsDisconnect(sessionId);
        server.redactMainRowInPlace(
            'm_2',
            encodeMockPayload({ kind: 'redacted', text: '[REDACTED]' }),
        );
        server.executeCommand({
            domain: 'client',
            type: 'SendUserMessage',
            sessionId,
            operationId: 'op_w1_51',
            localId: 'loc_w1_51',
            mainId: 'm_51',
            content: encodeMockPayload({ kind: 'markdown', text: 'msg_51' }),
            issuedAt: clock.now(),
        });
        server.advanceMinRetainedChangeSeq('52');

        // 1. A starts reset (`latest`) and pauses at `afterSnapshot`
        const heldA = remoteA.pauseNext('afterSnapshot', {
            endpoint: 'getMainPage',
            mode: 'latest',
        });
        const resetA = storeA.catchUpMainChanges();
        await heldA.arrived;

        // 2. B wins reset CAS with `around_seq(2)` -> shared DB Coverage ONLY covers `[1..10]` while `latestMainSeq === 51`!
        await storeB.catchUpMainChanges();
        expect(storeB.getSnapshot().resetState).toBe('ready');
        expect(storeB.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 1, toSeq: 10 });

        // 3. Release A -> A hits CAS conflict, detects DB `[1..10]` does NOT cover `latestMainSeq === 51`,
        //    and AUTOMATICALLY (no manual catchUp!) recovers `[42..51]` with Following / v===0 / hasMoreNewer===false!
        heldA.release();
        await resetA;

        for (
            let i = 0;
            i < 30 &&
            (storeA.getSnapshot().resetState !== 'ready' ||
                storeA.getSnapshot().l2WindowBounds.toSeq < 51);
            i++
        ) {
            await new Promise((r) => setTimeout(r, 15));
        }

        const snapA = storeA.getSnapshot();
        expect(snapA.resetState).toBe('ready');
        expect(snapA.readingState.mode).toBe('Following');
        expect(snapA.l2WindowBounds).toEqual({ fromSeq: 42, toSeq: 51 });
        expect(snapA.latestMainSeq).toBe(51);
        expect(snapA.readingState.bottomVisibleBoundary.mainSeq).toBe(51);
        expect(snapA.unreadBelowCount).toBe(0);
        expect(snapA.hasMoreNewer).toBe(false);
        expect(snapA.needsMainCatchUp).toBe(false);
        const internalStoreA = storeA as unknown as { mainProjectionAppliedCursor: string };
        expect(internalStoreA.mainProjectionAppliedCursor).toBe(snapA.appliedChangeCursor);

        storeA.dispose();
        storeB.dispose();
        repoA.dispose();
        repoB.dispose();
    });

    it('W2-A: stale main recovery_failed persistence resolving AFTER clearAllV2Caches (both reloadIfOpen:false and reloadIfOpen:true) MUST NOT pollute new cacheEpoch', async () => {
        for (const reloadIfOpen of [false, true] as const) {
            const { server, remote, clock, sessionId } = createW6Session(
                20,
                `sess_w2a_${String(reloadIfOpen)}`,
            );
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store({
                accountKey: `acct_w2a_${String(reloadIfOpen)}`,
                sessionId,
                remote,
                repository: repo,
                pageSize: 5,
            });

            await store.openSession({ pageSize: 5 });
            expect(store.getSnapshot().cacheEpoch).toBe(1);
            expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 16, toSeq: 20 });

            // Trigger main reset with 503 on snapshot fetch so Store enters `failCommit` (`recovery_failed`)
            remote.simulateWsDisconnect(sessionId);
            server.executeCommand({
                domain: 'client',
                type: 'SendUserMessage',
                sessionId,
                operationId: `op_w2a_21_${String(reloadIfOpen)}`,
                localId: `loc_w2a_21_${String(reloadIfOpen)}`,
                mainId: 'm_21',
                content: encodeMockPayload({ kind: 'markdown', text: 'msg_21' }),
                issuedAt: clock.now(),
            });
            server.advanceMinRetainedChangeSeq('22');
            remote.injectNextError({ endpoint: 'getMainPage', mode: 'latest' }, 'http_503', 1);

            // Pause the `recovery_failed` write in `resetSessionMainCacheAtomic`
            let arrivedResolve!: () => void;
            const failCommitArrived = new Promise<void>((r) => {
                arrivedResolve = r;
            });
            let releaseFailCommit!: () => void;
            const failCommitGate = new Promise<void>((r) => {
                releaseFailCommit = r;
            });
            const origResetMain = repo.resetSessionMainCacheAtomic.bind(repo);
            repo.resetSessionMainCacheAtomic = async (req) => {
                if (req.resetState === 'recovery_failed') {
                    arrivedResolve();
                    await failCommitGate;
                }
                return origResetMain(req);
            };

            const catchUpPromise = store.catchUpMainChanges();
            await failCommitArrived;

            // Re-enable WS delivery if testing `reloadIfOpen: true` so epoch 2 rebuilds a live subscription!
            if (reloadIfOpen) {
                remote.simulateWsReconnect(sessionId);
            }

            // Run Clear Cache while old `recovery_failed` write is suspended!
            await store.clearAllV2Caches({ reloadIfOpen });
            expect(store.getSnapshot().cacheEpoch).toBe(2);
            expect(store.getSnapshot().resetState).toBe('ready');
            if (reloadIfOpen) {
                expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 17, toSeq: 21 });
            } else {
                expect(store.getSnapshot().items.length).toBe(0);
            }

            // Release stale `recovery_failed` commit -> Repo returns `stale_cache_epoch`, Store MUST NOT pollute epoch 2!
            releaseFailCommit();
            await expect(catchUpPromise).rejects.toThrow();
            await new Promise((r) => setTimeout(r, 30));

            const snap = store.getSnapshot();
            expect(snap.cacheEpoch).toBe(2);
            expect(snap.resetState).toBe('ready');
            expect(snap.needsMainCatchUp).toBe(false);
            expect(snap.lastError).toBeNull();
            if (reloadIfOpen) {
                expect(snap.l2WindowBounds).toEqual({ fromSeq: 17, toSeq: 21 });
                // Verify epoch 2 main WS subscription stays live & unpolluted by sending `m_22`!
                server.executeCommand({
                    domain: 'client',
                    type: 'SendUserMessage',
                    sessionId,
                    operationId: `op_w2a_22_${String(reloadIfOpen)}`,
                    localId: `loc_w2a_22_${String(reloadIfOpen)}`,
                    mainId: 'm_22',
                    content: encodeMockPayload({ kind: 'markdown', text: 'msg_22' }),
                    issuedAt: clock.now(),
                });
                for (let i = 0; i < 20 && store.getSnapshot().latestMainSeq < 22; i++) {
                    await new Promise((r) => setTimeout(r, 10));
                }
                expect(store.getSnapshot().latestMainSeq).toBe(22);
                expect(store.getSnapshot().resetState).toBe('ready');
            } else {
                expect(snap.items.length).toBe(0);
                expect(snap.appliedChangeCursor).toBe('0');
                expect(
                    (await repo.getLatestMainRows(`acct_w2a_${String(reloadIfOpen)}`, sessionId, 20))
                        .rows.length,
                ).toBe(0);
            }

            store.dispose();
        }
    });

    it('W2-B: stale process recovery_failed persistence resolving AFTER clearAllV2Caches (both reloadIfOpen:false and reloadIfOpen:true) MUST NOT pollute new cacheEpoch', async () => {
        for (const reloadIfOpen of [false, true] as const) {
            const { server, remote, clock, sessionId } = createW6Session(
                2,
                `sess_w2b_${String(reloadIfOpen)}`,
            );
            const turnId = `t_w2b_${String(reloadIfOpen)}`;
            server.executeCommand({
                domain: 'producer',
                type: 'BeginTurn',
                sessionId,
                operationId: `op_w2b_start_${String(reloadIfOpen)}`,
                turnId,
                capsuleMainId: `cap_w2b_${String(reloadIfOpen)}`,
                producerEpoch: 1,
                summaryContent: encodeMockPayload({ kind: 'turn_summary', text: 'W2-B' }),
                issuedAt: clock.now(),
            });
            server.executeCommand({
                domain: 'producer',
                type: 'AppendProcessBatch',
                sessionId,
                operationId: `op_w2b_b1_${String(reloadIfOpen)}`,
                turnId,
                producerEpoch: 1,
                parts: [
                    {
                        id: 'p_w2b_1',
                        partId: 'lp_w2b_1',
                        partKind: 'reasoning' as const,
                        content: encodeMockPayload({ kind: 'process_step', text: 'step_1' }),
                    },
                    {
                        id: 'p_w2b_2',
                        partId: 'lp_w2b_2',
                        partKind: 'tool' as const,
                        content: encodeMockPayload({ kind: 'process_step', text: 'step_2' }),
                    },
                ],
                issuedAt: clock.now(),
            });

            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store({
                accountKey: `acct_w2b_${String(reloadIfOpen)}`,
                sessionId,
                remote,
                repository: repo,
            });

            await store.openSession();
            expect(store.getSnapshot().expandedTurnIds).toContain(turnId);

            // Force process reset with 503 on snapshot fetch so Store enters process `failCommit`
            remote.simulateWsDisconnect(sessionId);
            server.executeCommand({
                domain: 'producer',
                type: 'AppendProcessBatch',
                sessionId,
                operationId: `op_w2b_b2_${String(reloadIfOpen)}`,
                turnId,
                producerEpoch: 1,
                parts: [
                    {
                        id: 'p_w2b_3',
                        partId: 'lp_w2b_3',
                        partKind: 'tool' as const,
                        content: encodeMockPayload({ kind: 'process_step', text: 'step_3' }),
                    },
                ],
                issuedAt: clock.now(),
            });
            server.advanceProcessMinRetainedChangeSeq(turnId, '3');
            remote.injectNextError({ endpoint: 'getProcessPage', turnId }, 'http_503', 1);

            let arrivedResolve!: () => void;
            const failCommitArrived = new Promise<void>((r) => {
                arrivedResolve = r;
            });
            let releaseFailCommit!: () => void;
            const failCommitGate = new Promise<void>((r) => {
                releaseFailCommit = r;
            });
            const origResetProc = repo.resetTurnProcessCacheAtomic.bind(repo);
            repo.resetTurnProcessCacheAtomic = async (req) => {
                if (req.turnId === turnId && req.resetState === 'recovery_failed') {
                    arrivedResolve();
                    await failCommitGate;
                }
                return origResetProc(req);
            };

            const catchUpProcPromise = store.catchUpProcessChanges(turnId);
            await failCommitArrived;

            // Re-enable WS delivery if testing `reloadIfOpen: true` so epoch 2 rebuilds a live process subscription!
            if (reloadIfOpen) {
                remote.simulateWsReconnect(sessionId);
            }

            // Run Clear Cache while old process `recovery_failed` write is suspended!
            await store.clearAllV2Caches({ reloadIfOpen });
            expect(store.getSnapshot().cacheEpoch).toBe(2);

            // Release stale process `recovery_failed` commit -> MUST NOT pollute new epoch!
            releaseFailCommit();
            await expect(catchUpProcPromise).rejects.toThrow();
            await new Promise((r) => setTimeout(r, 30));

            const snap = store.getSnapshot();
            const internalStore = store as unknown as {
                needsProcessCatchUpByTurn: Set<string>;
            };
            expect(snap.cacheEpoch).toBe(2);
            expect(snap.resetState).toBe('ready');
            expect(snap.needsMainCatchUp).toBe(false);
            expect(internalStore.needsProcessCatchUpByTurn.has(turnId)).toBe(false);
            expect(snap.processErrorsByTurn[turnId] ?? null).toBeNull();
            if (reloadIfOpen) {
                expect(snap.processResetStatesByTurn[turnId]).toBe('ready');
                expect(
                    snap.items.flatMap((i) => (i.kind === 'process' ? [i.row.id] : [])),
                ).toEqual(['p_w2b_1', 'p_w2b_2', 'p_w2b_3']);
                expect(server.getActiveProcessSubscriptionCount(turnId)).toBe(1);
            } else {
                expect(snap.processResetStatesByTurn[turnId]).toBeUndefined();
                expect(snap.items.length).toBe(0);
                expect(
                    (await repo.getProcessRows(`acct_w2b_${String(reloadIfOpen)}`, sessionId, turnId))
                        .length,
                ).toBe(0);
            }

            store.dispose();
        }
    });
});
