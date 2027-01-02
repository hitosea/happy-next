import { describe, expect, it } from 'vitest';
import {
    CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX,
    buildV2LayoutModel,
    buildWebRowHeightKey,
    clampReverseDistanceFromBottom,
    classifyCardCapability,
    computeCompensationDeltaForEntrySetChange,
    computeDistanceForAnchorTransaction,
    computePagingRetryDelayMs,
    computeViewportVisibilityFromDomRects,
    computeViewportVisibilitySample,
    createPagingOwnerController,
    createSafeReverseScrollController,
    createWebRowHeightLayoutFilter,
    getVersionedItemHeightKey,
    getWebLayoutSignature,
    isDevMockAccessAllowed,
    isJumpToBottomHintActive,
    isReverseScrollerAtBottom,
    isReverseScrollerOverscrolling,
    pickPagingDirection,
    pruneVersionedHeightCaches,
    resolveEphemeralHostMap,
    resolveRestoreAlignmentPlan,
    shouldTriggerNewerPage,
    shouldTriggerOlderPage,
} from './chatV2WebAdapter';
import {
    ChatListV2Store,
    ImmediateVirtualClock,
    InMemoryChatV2Repository,
    type MockDecodedPayload,
    type ProjectedTimelineItem,
    type SessionMainMessageV2,
    buildBackground500UnreadScenario,
    buildCallbackRedactResetScenario,
    buildLong2000MainScenario,
    buildStreamingLargeTurnScenario,
    decodeMockPayload,
    encodeMockPayload,
} from '@/sync/chatV2';

function makeMockScrollElement(initial: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
}) {
    const state = { ...initial };
    return {
        get scrollTop() {
            return state.scrollTop;
        },
        set scrollTop(v: number) {
            const maxDist = Math.max(0, state.scrollHeight - state.clientHeight);
            state.scrollTop = Math.min(0, Math.max(-maxDist, v));
        },
        get scrollHeight() {
            return state.scrollHeight;
        },
        set scrollHeight(v: number) {
            state.scrollHeight = v;
        },
        get clientHeight() {
            return state.clientHeight;
        },
        set clientHeight(v: number) {
            state.clientHeight = v;
        },
        forceRawScrollTop(v: number) {
            state.scrollTop = v;
        },
    };
}

function makeDummyItems(seqs: number[], revision = 1): ProjectedTimelineItem[] {
    return seqs.map((seq) => ({
        kind: 'main' as const,
        key: `main:m_${seq}`,
        mainSeq: seq,
        row: {
            id: `m_${seq}`,
            sessionId: 'sess_geom',
            mainSeq: seq,
            localId: `loc_${seq}`,
            turnId: null,
            partId: null,
            turnOrdinal: null,
            itemType: 'user',
            isReadable: true,
            readableThrough: seq,
            landmark: null,
            relatedMainId: null,
            cardId: null,
            cardState: null,
            decisionVersion: null,
            rowRevision: revision,
            changeSeq: String(seq),
            content: encodeMockPayload({ kind: 'markdown', text: `Msg ${seq}` }),
            previewCiphertext: null,
            sentBy: null,
            sentByName: null,
            turnControl: null,
            createdAt: seq * 1000,
            updatedAt: seq * 1000,
        },
    }));
}

describe('ChatListV2Web Adapter — Safari Overscroll & Safe Reverse Controller (P1-6)', () => {
    it('clamps Safari positive bottom bounce to 0, top overshoot to maxDistance, and flags overscrolling', () => {
        expect(clampReverseDistanceFromBottom(0, 3000, 800)).toBe(0);
        expect(clampReverseDistanceFromBottom(-450, 3000, 800)).toBe(450);
        expect(clampReverseDistanceFromBottom(-2200, 3000, 800)).toBe(2200);

        // Safari bottom rubber-band (`scrollTop > 0`)
        expect(clampReverseDistanceFromBottom(48, 3000, 800)).toBe(0);
        expect(isReverseScrollerOverscrolling(48, 3000, 800)).toBe(true);
        expect(isReverseScrollerAtBottom(48, 3000, 800)).toBe(true);

        // Safari top rubber-band (`scrollTop < -maxDistance`)
        expect(clampReverseDistanceFromBottom(-2350, 3000, 800)).toBe(2200);
        expect(isReverseScrollerOverscrolling(-2350, 3000, 800)).toBe(true);
        expect(isReverseScrollerAtBottom(-2350, 3000, 800)).toBe(false);

        // In-bounds
        expect(isReverseScrollerOverscrolling(-500, 3000, 800)).toBe(false);

        // Short list
        expect(clampReverseDistanceFromBottom(25, 400, 800)).toBe(0);
        expect(isReverseScrollerAtBottom(-25, 400, 800, CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX)).toBe(
            false,
        );
    });

    it('tracks requested scroll intent, detects refused writes, and preserves intent across Safari bounce', () => {
        const el = makeMockScrollElement({ scrollTop: 0, scrollHeight: 4000, clientHeight: 800 });
        const ctrl = createSafeReverseScrollController({ getElement: () => el });

        const writeOk = ctrl.setDistancePx(640.4);
        expect(writeOk.refused).toBe(false);
        expect(ctrl.getRequestedDistancePx()).toBeCloseTo(640.4, 5);
        expect(el.scrollTop).toBeCloseTo(-640.4, 5);

        // Refused write beyond current maxDistance -> settleRefusedWrite waits while moving, resolves once box grows
        const writeRefused = ctrl.setDistancePx(3800);
        expect(writeRefused.refused).toBe(true);
        expect(ctrl.settleRefusedWrite({ requestedPx: 3800, atRest: false })).toBeNull();
        el.scrollHeight = 5000;
        expect(ctrl.settleRefusedWrite({ requestedPx: 3800, atRest: false })).toBe(3800);

        // Bottom bounce (`scrollTop = +36`) flags `isOverscrolling()` cleanly
        ctrl.setDistancePx(0);
        el.forceRawScrollTop(36);
        expect(ctrl.isOverscrolling()).toBe(true);
        const bounceBottom = ctrl.noteScrollEvent();
        expect(bounceBottom.distancePx).toBe(0);
        expect(bounceBottom.overscrolling).toBe(true);

        // Top bounce (`-4260` when maxDist = 4200)
        el.forceRawScrollTop(-4260);
        expect(ctrl.isOverscrolling()).toBe(true);
        const bounceTop = ctrl.noteScrollEvent();
        expect(bounceTop.distancePx).toBe(4200);
        expect(bounceTop.overscrolling).toBe(true);

        // Back in bounds
        el.forceRawScrollTop(-1200);
        expect(ctrl.isOverscrolling()).toBe(false);
        const normal = ctrl.noteScrollEvent();
        expect(normal.distancePx).toBe(1200);
        expect(normal.overscrolling).toBe(false);
    });
});

describe('ChatListV2Web Adapter — P0-1 Restore Plan, P0-2 DOM Sampling, P0-3/P0-4 Paging & P1-3/P1-4/P1-5', () => {
    it('P0-1: NEVER treats a saved top anchor as bottom row during RestoringFrozen', () => {
        // Real scroll-saved at-bottom reading position: viewport shows [52..60], top anchor=52 (offset=-48), bottom=60
        const planReal = resolveRestoreAlignmentPlan({
            transaction: {
                token: 'restore:1:52',
                reason: 'restore',
                itemId: 'm_52',
                targetViewportY: -48,
                windowEpoch: 1,
            },
            readingState: {
                mode: 'RestoringFrozen',
                followLatest: false,
                anchorMainId: 'm_52',
                anchorMainSeq: 52,
                offsetFromVisibleTop: -48,
                bottomVisibleBoundary: { mainId: 'm_60', mainSeq: 60, readableThrough: 60 },
                pendingRestorePosition: {
                    anchorMainId: 'm_52',
                    anchorMainSeq: 52,
                    offsetFromVisibleTop: -48,
                    latestSeqAtSave: 60,
                    wasAtBottom: true,
                    layoutSignature: 'sig',
                    savedAt: 1000,
                },
                windowEpoch: 1,
                activeAnchorTransaction: null,
                unreadBelowCount: 10,
                latestKnownMainSeq: 70,
                totalReadable: 70,
            },
        });
        expect(planReal.alignMode).toBe('top');
        expect(planReal.targetMainId).toBe('m_52');
        expect(planReal.targetViewportY).toBe(-48);

        // Verify exact geometry with 60 rows * 72px = 4320px, viewport 600px -> distanceFromBottom = 0!
        const items60 = makeDummyItems(Array.from({ length: 60 }, (_, i) => i + 1));
        const heights: Record<string, number> = {};
        for (let s = 1; s <= 70; s++) heights[`main:m_${s}`] = 72;
        const layout60 = buildV2LayoutModel({ items: items60, measuredHeightsByKey: heights });
        const distNoNew = computeDistanceForAnchorTransaction({
            layout: layout60,
            items: items60,
            transaction: {
                token: 'restore:1:52',
                reason: 'restore',
                itemId: 'm_52',
                targetViewportY: -48,
                windowEpoch: 1,
            },
            readingAnchorMainSeq: 52,
            alignMode: planReal.alignMode,
            viewportHeightPx: 600,
            headerInsetPx: 0,
        });
        expect(distNoNew).toEqual({ targetKey: 'main:m_52', distanceFromBottomPx: 0 });

        // With +10 new background rows appended below [61..70] -> exact distance = 720px so [52..60] stay pixel-locked!
        const items70 = makeDummyItems(Array.from({ length: 70 }, (_, i) => i + 1));
        const layout70 = buildV2LayoutModel({ items: items70, measuredHeightsByKey: heights });
        const distPlus10 = computeDistanceForAnchorTransaction({
            layout: layout70,
            items: items70,
            transaction: {
                token: 'restore:1:52',
                reason: 'restore',
                itemId: 'm_52',
                targetViewportY: -48,
                windowEpoch: 1,
            },
            readingAnchorMainSeq: 52,
            alignMode: planReal.alignMode,
            viewportHeightPx: 600,
            headerInsetPx: 0,
        });
        expect(distPlus10).toEqual({ targetKey: 'main:m_52', distanceFromBottomPx: 720 });

        // Synthetic tail-only seed (anchor === bottomBoundary === m_60, offset === 0, wasAtBottom === true) aligns bottom
        const planSynthetic = resolveRestoreAlignmentPlan({
            transaction: {
                token: 'restore:1:60',
                reason: 'restore',
                itemId: 'm_60',
                targetViewportY: 0,
                windowEpoch: 1,
            },
            readingState: {
                mode: 'RestoringFrozen',
                followLatest: false,
                anchorMainId: 'm_60',
                anchorMainSeq: 60,
                offsetFromVisibleTop: 0,
                bottomVisibleBoundary: { mainId: 'm_60', mainSeq: 60, readableThrough: 60 },
                pendingRestorePosition: {
                    anchorMainId: 'm_60',
                    anchorMainSeq: 60,
                    offsetFromVisibleTop: 0,
                    latestSeqAtSave: 60,
                    wasAtBottom: true,
                    layoutSignature: 'sig',
                    savedAt: 1000,
                },
                windowEpoch: 1,
                activeAnchorTransaction: null,
                unreadBelowCount: 500,
                latestKnownMainSeq: 560,
                totalReadable: 560,
            },
        });
        expect(planSynthetic.alignMode).toBe('bottom');
        expect(planSynthetic.targetMainId).toBe('m_60');
    });

    it('P0-2: computes accurate topAnchor and bottomVisibleBoundary directly from real DOM rects', () => {
        const items = makeDummyItems([145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155]);
        // Viewport [100..700] (600px tall), rows 146..154 intersect [100..700]
        const rects = new Map<string, { top: number; bottom: number }>();
        let y = 20; // row 145 is [20..92] (above viewport top 100)
        for (const it of items) {
            rects.set(it.key, { top: y, bottom: y + 72 });
            y += 72;
        }
        // row 146: [92..164] (top is -8px from scrollerTop 100), ..., row 154: [668..740] (intersects bottom 700), row 155: [740..812] (below)
        const sample = computeViewportVisibilityFromDomRects({
            snapshot: { items, cacheEpoch: 3, windowEpoch: 5, visitEpoch: 2 },
            scrollerTop: 100,
            scrollerBottom: 700,
            headerInsetPx: 0,
            rowRectsByKey: rects,
            isPhysicalAtBottom: false,
            layoutSignature: 'sig',
            userInitiated: false,
        })!;
        expect(sample.cacheEpoch).toBe(3);
        expect(sample.windowEpoch).toBe(5);
        expect(sample.visitEpoch).toBe(2);
        expect(sample.topAnchor).toEqual({
            mainId: 'm_146',
            mainSeq: 146,
            offsetFromVisibleTop: -8,
            turnId: null,
        });
        expect(sample.bottomVisibleBoundary).toEqual({
            mainId: 'm_154',
            mainSeq: 154,
            readableThrough: 154,
        });
    });

    it('P0-3: produces delta=0 on top prepend and exact +addedHeight on bottom append', () => {
        const initialItems = makeDummyItems([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
        const heights: Record<string, number> = {};
        for (let s = 1; s <= 30; s++) heights[`main:m_${s}`] = 100;

        const prevLayout = buildV2LayoutModel({
            items: initialItems,
            measuredHeightsByKey: heights,
        });

        const olderItems = makeDummyItems([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
        const afterOlderLayout = buildV2LayoutModel({
            items: olderItems,
            measuredHeightsByKey: heights,
        });
        const olderComp = computeCompensationDeltaForEntrySetChange({
            previousLayout: prevLayout,
            nextLayout: afterOlderLayout,
            distanceFromBottomPx: 400,
            viewportHeightPx: 300,
            measuredHeightsByKey: heights,
        });
        expect(olderComp.deltaPx).toBe(0);

        const newerItems = makeDummyItems([
            11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
        ]);
        const afterNewerLayout = buildV2LayoutModel({
            items: newerItems,
            measuredHeightsByKey: heights,
        });
        const newerComp = computeCompensationDeltaForEntrySetChange({
            previousLayout: prevLayout,
            nextLayout: afterNewerLayout,
            distanceFromBottomPx: 400,
            viewportHeightPx: 300,
            measuredHeightsByKey: heights,
        });
        expect(newerComp.deltaPx).toBe(500);
    });

    it('P0-4: enforces offline/reset paging blocks, bounded exponential retries, and direction arbitration', () => {
        expect(
            shouldTriggerOlderPage({
                distanceFromBottomPx: 1400,
                viewportHeightPx: 500,
                totalHeightPx: 2000,
                hasMoreOlder: true,
                isLoadingOlder: false,
                isJumping: false,
                isOnline: false,
            }),
        ).toBe(false);

        expect(
            shouldTriggerNewerPage({
                distanceFromBottomPx: 80,
                hasMoreNewer: true,
                isLoadingNewer: false,
                isJumping: false,
                resetState: 'recovering',
            }),
        ).toBe(false);

        // Bounded backoff stops after maxRetries
        expect(computePagingRetryDelayMs({ attempt: 1, maxRetries: 2, baseMs: 400 })).toBe(400);
        expect(computePagingRetryDelayMs({ attempt: 2, maxRetries: 2, baseMs: 400 })).toBe(800);
        expect(computePagingRetryDelayMs({ attempt: 3, maxRetries: 2, baseMs: 400 })).toBeNull();

        // Short window arbitration prefers non-blocked direction and respects user scroll direction
        expect(
            pickPagingDirection({
                wantOlder: true,
                wantNewer: true,
                olderBlocked: false,
                newerBlocked: false,
                preferredDirection: 'newer',
            }),
        ).toBe('newer');
        expect(
            pickPagingDirection({
                wantOlder: true,
                wantNewer: true,
                olderBlocked: false,
                newerBlocked: true,
                preferredDirection: 'newer',
            }),
        ).toBe('older');
        expect(
            pickPagingDirection({
                wantOlder: true,
                wantNewer: true,
                olderBlocked: true,
                newerBlocked: true,
                preferredDirection: 'older',
            }),
        ).toBeNull();
    });

    it('P1-3: never stitches live ephemeral stream under historical process window when hasMoreNewer=true', () => {
        const items: ProjectedTimelineItem[] = [
            {
                kind: 'process',
                key: 'proc:p_180',
                turnId: 'turn_live',
                afterMainSeq: 4,
                processSeq: 180,
                row: {
                    id: 'p_180',
                    sessionId: 's1',
                    turnId: 'turn_live',
                    processSeq: 180,
                    localId: null,
                    partId: 'part_180',
                    turnOrdinal: 179,
                    afterMainSeq: 4,
                    promotedToMainId: null,
                    partKind: 'reasoning',
                    rowRevision: 1,
                    changeSeq: '180',
                    content: encodeMockPayload({ kind: 'process_step', text: 'Step 180' }),
                    createdAt: 1,
                    updatedAt: 1,
                },
            },
        ];
        const slots = {
            turn_live: {
                part_live: {
                    streamEpoch: 1,
                    closedThroughStreamEpoch: 0,
                    turnTerminated: false,
                    lastAppliedDeltaSeq: 5,
                    snapshotThroughDeltaSeq: 5,
                    status: 'streaming' as const,
                    assembledPayload: 'newest live delta',
                    bufferedDeltas: {},
                },
            },
        };

        // Historical process window (`processHasMoreNewerByTurn = true`) -> NO live mount, show stale jump banner!
        const historical = resolveEphemeralHostMap({
            items,
            expandedTurnIds: ['turn_live'],
            ephemeralSlotsByTurn: slots,
            processHasMoreNewerByTurn: { turn_live: true },
        });
        expect(historical.liveHostKeyByTurn.size).toBe(0);
        expect(historical.staleBannerHostKeyByTurn.get('turn_live')).toBe('proc:p_180');

        // True tail window (`processHasMoreNewerByTurn = false`) -> mount live stream directly!
        const tail = resolveEphemeralHostMap({
            items,
            expandedTurnIds: ['turn_live'],
            ephemeralSlotsByTurn: slots,
            processHasMoreNewerByTurn: { turn_live: false },
        });
        expect(tail.liveHostKeyByTurn.get('turn_live')).toBe('proc:p_180');
        expect(tail.staleBannerHostKeyByTurn.size).toBe(0);
    });

    it('P1-4 & P1-5: classifies preview vs approval cards and isolates height keys across width/revision', () => {
        const baseCard: SessionMainMessageV2 = {
            id: 'c1',
            sessionId: 's1',
            mainSeq: 10,
            localId: null,
            turnId: 't1',
            partId: null,
            turnOrdinal: null,
            itemType: 'card',
            isReadable: true,
            readableThrough: 5,
            landmark: 'preview',
            relatedMainId: null,
            cardId: 'card_preview',
            cardState: 'pending',
            decisionVersion: 0,
            rowRevision: 1,
            changeSeq: '10',
            content: encodeMockPayload({
                kind: 'html_preview_card',
                title: 'Preview',
                text: 'HTML',
                htmlPreview: '<div>ok</div>',
            }),
            previewCiphertext: null,
            sentBy: null,
            sentByName: null,
            turnControl: null,
            createdAt: 1,
            updatedAt: 1,
        };
        expect(
            classifyCardCapability(baseCard, decodeMockPayload(baseCard.content)),
        ).toBe('preview');

        const approvalCard: SessionMainMessageV2 = {
            ...baseCard,
            id: 'c2',
            cardId: 'card_appr',
            landmark: 'question',
            content: encodeMockPayload({ kind: 'approval_card', title: 'Approve?', text: 'Edit' }),
        };
        expect(
            classifyCardCapability(approvalCard, decodeMockPayload(approvalCard.content)),
        ).toBe('approval');

        // P1-5: versioned height key changes when width OR rowRevision changes
        const [itemR1] = makeDummyItems([1], 1);
        const [itemR2] = makeDummyItems([1], 2);
        const f800 = createWebRowHeightLayoutFilter(800, 1);
        const f400 = createWebRowHeightLayoutFilter(400, 1);
        const k1 = getVersionedItemHeightKey(itemR1, 'acc', 'sess', f800);
        const k2 = getVersionedItemHeightKey(itemR1, 'acc', 'sess', f400);
        const k3 = getVersionedItemHeightKey(itemR2, 'acc', 'sess', f800);
        expect(k1).not.toBe(k2);
        expect(k1).not.toBe(k3);
    });
});

describe('ChatListV2Web — Phase 1 Store Integration & Mandatory Epoch Contracts', () => {
    it('enforces explicit { cacheEpoch, windowEpoch, visitEpoch } on viewport visibility, decrypt, and row height saves', async () => {
        const clock = new ImmediateVirtualClock();
        const scenario = buildLong2000MainScenario({
            targetMainCount: 200,
            preset: 'instant',
            clock,
        });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store<MockDecodedPayload>({
            accountKey: 'acct_web_test',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            decrypt: decodeMockPayload,
            pageSize: 50,
            l2MaxRows: 150,
        });

        await store.openSession({ waitForRemote: true });
        const snap = store.getSnapshot();
        expect(snap.items.length).toBe(50);

        const filter = createWebRowHeightLayoutFilter(960, 1);
        const sig = getWebLayoutSignature(filter);
        const firstMain = snap.items.find((i) => i.kind === 'main')!;
        if (firstMain.kind === 'main') {
            const decoded = store.decryptMainRow(firstMain.row, snap.cacheEpoch);
            expect(decoded.text.length).toBeGreaterThan(0);
            const heightKey = buildWebRowHeightKey(
                firstMain,
                snap.accountKey,
                snap.sessionId,
                filter,
            )!;
            expect(await store.saveRowHeight(heightKey, 128, snap.cacheEpoch)).toBe(true);
            expect(await store.saveRowHeight(heightKey, 200, snap.cacheEpoch - 1)).toBe(false);
        }

        const heights: Record<string, number> = {};
        for (const it of snap.items) heights[it.key] = 100;
        const layout = buildV2LayoutModel({ items: snap.items, measuredHeightsByKey: heights });

        const sample = computeViewportVisibilitySample({
            snapshot: snap,
            layout,
            distanceFromBottomPx: 2500,
            viewportHeightPx: 600,
            headerInsetPx: 0,
            isPhysicalAtBottom: false,
            layoutSignature: sig,
            userInitiated: true,
        })!;
        expect(
            await store.updateViewportVisibility({
                ...sample,
                windowEpoch: snap.windowEpoch - 1,
            }),
        ).toBe(false);
        expect(await store.updateViewportVisibility(sample)).toBe(true);

        await store.notifyFirstStableFrame();
        expect(store.getSnapshot().landmarks.length).toBeGreaterThan(0);

        const jumpRes = await store.jumpToMainSeq(1);
        expect(jumpRes.anchorFound).toBe(true);
        expect(store.getSnapshot().hasMoreNewer).toBe(true);
        expect(await store.loadNewerPage(30)).toBe(true);

        store.dispose();
    });

    it('handles streaming large turn auto-expand, keep-open after finalize, collapse on next send, and process paging', async () => {
        const clock = new ImmediateVirtualClock();
        const scenario = buildStreamingLargeTurnScenario({
            stepCount: 220,
            preset: 'instant',
            clock,
        });
        const repo = new InMemoryChatV2Repository();
        const store = new ChatListV2Store<MockDecodedPayload>({
            accountKey: 'acct_stream_web',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            decrypt: decodeMockPayload,
            processPageSize: 60,
            processL2MaxRowsPerTurn: 120,
        });

        await store.openSession({ waitForRemote: true });
        await new Promise((r) => setTimeout(r, 10));

        expect(store.getSnapshot().expandedTurnIds).toContain(scenario.activeTurnId);
        scenario.emitNextStreamDelta('hello_stream');
        await new Promise((r) => setTimeout(r, 10));
        expect(
            Object.keys(store.getSnapshot().ephemeralSlotsByTurn[scenario.activeTurnId] ?? {}).length,
        ).toBeGreaterThan(0);

        expect(await store.loadOlderProcessPage(scenario.activeTurnId, 40)).toBe(true);
        expect(await store.jumpToLatestProcessWindow(scenario.activeTurnId, 60)).toBe(true);

        scenario.finalizeActiveTurn('Final answer ready.');
        await new Promise((r) => setTimeout(r, 15));
        expect(store.getSnapshot().expandedTurnIds).toContain(scenario.activeTurnId);

        await store.sendUserMessage({
            operationId: 'op_next_msg_1',
            localId: 'loc_next_msg_1',
            content: encodeMockPayload({ kind: 'markdown', text: 'Next prompt' }),
        });
        expect(store.getSnapshot().expandedTurnIds).not.toContain(scenario.activeTurnId);

        store.dispose();
    });

    it('pins Telegram ReadingPosition on +500 background unread and propagates cross-tab Clear Cache', async () => {
        const clock = new ImmediateVirtualClock();
        const scenario = buildBackground500UnreadScenario({
            initialMessageCount: 60,
            wasAtBottomAtLeave: true,
            preset: 'instant',
            clock,
        });
        const repo = new InMemoryChatV2Repository();

        const store1 = new ChatListV2Store<MockDecodedPayload>({
            accountKey: 'acct_bg_web',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            decrypt: decodeMockPayload,
            pageSize: 50,
        });
        await store1.openSession({ waitForRemote: true });
        const epoch = store1.getSnapshot().cacheEpoch;
        await repo.saveReadingPosition(
            'acct_bg_web',
            scenario.sessionId,
            {
                ...scenario.savedReadingPosition,
                lastBottomVisibleBoundary: {
                    mainId: scenario.savedReadingPosition.anchorMainId,
                    mainSeq: scenario.savedReadingPosition.anchorMainSeq,
                    readableThrough: 60,
                },
            },
            epoch,
        );
        store1.onSessionLifecycle('navigate_away');
        store1.dispose();

        scenario.appendBackgroundMessages(500);

        const store2 = new ChatListV2Store<MockDecodedPayload>({
            accountKey: 'acct_bg_web',
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: repo,
            decrypt: decodeMockPayload,
            pageSize: 50,
        });
        await store2.openSession({ waitForRemote: true });
        expect(store2.getSnapshot().unreadBelowCount).toBe(500);
        expect(store2.getSnapshot().unreadBadgeLabel).toBe('99+');

        const hint = await store2.jumpToBottom();
        expect(hint.reachedServerLatest).toBe(true);
        expect(store2.getSnapshot().readingState.mode).toBe('Following');
        expect(store2.getSnapshot().unreadBelowCount).toBe(0);
        store2.dispose();

        // Cross-tab clear cache
        const cbScenario = buildCallbackRedactResetScenario({ preset: 'instant', clock });
        const sharedRepo = new InMemoryChatV2Repository();
        const tabA = new ChatListV2Store<MockDecodedPayload>({
            accountKey: 'acct_xtab_web',
            sessionId: cbScenario.sessionId,
            remote: cbScenario.remote,
            repository: sharedRepo,
            decrypt: decodeMockPayload,
        });
        const tabB = new ChatListV2Store<MockDecodedPayload>({
            accountKey: 'acct_xtab_web',
            sessionId: cbScenario.sessionId,
            remote: cbScenario.remote,
            repository: sharedRepo,
            decrypt: decodeMockPayload,
        });
        await Promise.all([
            tabA.openSession({ waitForRemote: true }),
            tabB.openSession({ waitForRemote: true }),
        ]);
        const beforeEpoch = tabA.getSnapshot().cacheEpoch;
        const nextEpoch = await tabB.clearAllV2Caches({ reloadIfOpen: true });
        await tabA.waitForPendingRebuild();
        expect(tabA.getSnapshot().cacheEpoch).toBe(nextEpoch);
        expect(nextEpoch).toBeGreaterThan(beforeEpoch);
        tabA.dispose();
        tabB.dispose();
    });
});

describe('chatV2WebAdapter — S1~S5 Round 2 Audit Fixes', () => {
    it('S1: per-direction paging owner tokens survive windowEpoch switches without deadlock or cross-release', () => {
        const ctrl = createPagingOwnerController();

        // S1-A (older direction): acquire in windowEpoch=1, jump to windowEpoch=2 -> invalidateAll()
        expect(ctrl.canStart('older')).toBe(true);
        const token1 = ctrl.acquire('older');
        expect(ctrl.canStart('older')).toBe(false);
        expect(ctrl.isCurrentOwner('older', token1)).toBe(true);

        // Simulate windowEpoch transition (e.g. jumpToMainSeq(275))
        ctrl.invalidateAll();
        expect(ctrl.canStart('older')).toBe(true);
        expect(ctrl.isCurrentOwner('older', token1)).toBe(false);

        // New window immediately starts its own loadOlderPage with token2
        const token2 = ctrl.acquire('older');
        expect(token2).not.toBe(token1);
        expect(ctrl.canStart('older')).toBe(false);

        // Late-arriving stale token1 CANNOT release token2, increment failures, or mark exhausted!
        expect(ctrl.release('older', token1)).toBe(false);
        expect(ctrl.recordFailureIfOwner('older', token1)).toBeNull();
        expect(ctrl.markExhaustedIfOwner('older', token1)).toBe(false);
        expect(ctrl.isCurrentOwner('older', token2)).toBe(true);
        expect(ctrl.getState('older').consecutiveFailures).toBe(0);
        expect(ctrl.getState('older').exhaustedUntilUserAction).toBe(false);

        // token2 completes normally and unlocks
        expect(ctrl.recordSuccessIfOwner('older', token2)).toBe(true);
        expect(ctrl.release('older', token2)).toBe(true);
        expect(ctrl.canStart('older')).toBe(true);

        // S1-B (newer direction symmetry): acquire in windowEpoch=2, jump to windowEpoch=3
        const newer1 = ctrl.acquire('newer');
        ctrl.invalidateAll();
        expect(ctrl.canStart('newer')).toBe(true);
        const newer2 = ctrl.acquire('newer');
        expect(ctrl.release('newer', newer1)).toBe(false);
        expect(ctrl.isCurrentOwner('newer', newer2)).toBe(true);
        expect(ctrl.release('newer', newer2)).toBe(true);
        expect(ctrl.canStart('newer')).toBe(true);
    });

    it('S2: isJumpToBottomHintActive rejects stale hints superseded by a newer jump/windowEpoch', () => {
        const activeHint = {
            mode: 'atomic_replace' as const,
            targetSeq: 600,
            windowEpoch: 3,
            issuedAt: 1000,
            reachedServerLatest: true,
        };
        expect(
            isJumpToBottomHintActive({
                hint: activeHint,
                snapshot: { lastJumpHint: activeHint, windowEpoch: 3, isJumping: false },
            }),
        ).toBe(true);

        // Rejected/superseded jumpToBottom returned a hint that was never committed to `lastJumpHint`
        // while `jumpToMainSeq(375)` advanced `windowEpoch` to 4:
        const staleHint = {
            mode: 'atomic_replace' as const,
            targetSeq: 600,
            windowEpoch: 4,
            issuedAt: 2000,
            reachedServerLatest: false,
        };
        expect(
            isJumpToBottomHintActive({
                hint: staleHint,
                snapshot: { lastJumpHint: activeHint, windowEpoch: 4, isJumping: false },
            }),
        ).toBe(false);

        // Also rejected while a new jump is currently in progress
        expect(
            isJumpToBottomHintActive({
                hint: activeHint,
                snapshot: { lastJumpHint: activeHint, windowEpoch: 3, isJumping: true },
            }),
        ).toBe(false);
    });

    it('S4: pruneVersionedHeightCaches bounds & invalidates BOTH measuredHeights and persistedSavedHeights', () => {
        const filter800 = createWebRowHeightLayoutFilter(800, 1);
        const sig800 = getWebLayoutSignature(filter800);
        const filter968 = createWebRowHeightLayoutFilter(970, 1);
        const sig968 = getWebLayoutSignature(filter968);

        const measured: Record<string, number> = {};
        const persisted = new Map<string, number>();

        // Populate 1500 entries: 200 from old 800px layout + 1300 from current 968px layout
        for (let i = 1; i <= 200; i++) {
            const oldKey = `acct:sess:main:m_${i}:r1:${sig800}`;
            measured[oldKey] = 80;
            persisted.set(oldKey, 80);
        }
        const activeKeys = new Set<string>();
        for (let i = 1; i <= 1300; i++) {
            const curKey = `acct:sess:main:m_${i}:r1:${sig968}`;
            measured[curKey] = 92;
            persisted.set(curKey, 92);
            if (i > 1100) activeKeys.add(curKey); // 200 active L2 items
        }

        const res = pruneVersionedHeightCaches({
            measuredHeights: measured,
            persistedSavedHeights: persisted,
            activeVersionedKeys: activeKeys,
            currentLayoutSignature: sig968,
            maxEntries: 1200,
        });

        expect(res.measuredChanged).toBe(true);
        // Only active 968px keys remain in BOTH measuredHeights and persistedSavedHeights!
        expect(Object.keys(res.nextMeasuredHeights).length).toBe(200);
        expect(persisted.size).toBe(200);
        for (const k of Object.keys(res.nextMeasuredHeights)) {
            expect(k.endsWith(`:${sig968}`)).toBe(true);
            expect(activeKeys.has(k)).toBe(true);
        }
        for (const k of persisted.keys()) {
            expect(k.endsWith(`:${sig968}`)).toBe(true);
            expect(activeKeys.has(k)).toBe(true);
        }

        // Also test pure layout-signature invalidation even when count <= 1200
        const persistedSmall = new Map<string, number>([
            [`acct:sess:main:m_1:r1:${sig800}`, 84],
            [`acct:sess:main:m_2:r1:${sig968}`, 90],
        ]);
        const resSmall = pruneVersionedHeightCaches({
            measuredHeights: {
                [`acct:sess:main:m_1:r1:${sig800}`]: 84,
                [`acct:sess:main:m_2:r1:${sig968}`]: 90,
            },
            persistedSavedHeights: persistedSmall,
            activeVersionedKeys: new Set([`acct:sess:main:m_2:r1:${sig968}`]),
            currentLayoutSignature: sig968,
            maxEntries: 1200,
        });
        expect(Object.keys(resSmall.nextMeasuredHeights)).toEqual([
            `acct:sess:main:m_2:r1:${sig968}`,
        ]);
        expect([...persistedSmall.keys()]).toEqual([`acct:sess:main:m_2:r1:${sig968}`]);
    });

    it('S5: isDevMockAccessAllowed enforces explicit fail-closed allowlist', () => {
        expect(isDevMockAccessAllowed({ isDevFlag: true, hostname: 'app.happy.example' })).toBe(
            true,
        );
        expect(isDevMockAccessAllowed({ isDevFlag: false, hostname: '127.0.0.1' })).toBe(true);
        expect(isDevMockAccessAllowed({ isDevFlag: false, hostname: 'localhost' })).toBe(true);
        expect(isDevMockAccessAllowed({ isDevFlag: false, hostname: '::1' })).toBe(true);
        expect(isDevMockAccessAllowed({ isDevFlag: false, hostname: 'app.happy.example' })).toBe(
            false,
        );
        expect(isDevMockAccessAllowed({ isDevFlag: false, hostname: null })).toBe(false);
    });
});
