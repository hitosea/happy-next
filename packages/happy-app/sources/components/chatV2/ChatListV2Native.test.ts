import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create, type ReactTestRenderer } from 'react-test-renderer';

// --- Mock React Native & Native Modules for Pure Node Vitest ---
const mockScrollToEnd = vi.fn();
const mockScrollTo = vi.fn();
const mockCaptureAnchor = vi.fn();
const mockInspectItemGeometry = vi.fn();
const mockGetDiagnostics = vi.fn();
const mockClearAnchor = vi.fn();
const mockGetDockDiagnostics = vi.fn();
let mockWindowDims = { width: 390, height: 844, scale: 3, fontScale: 1 };

const anchorRenderHistory: Array<{
    dockId?: string;
    scrollsToTopEnabled?: boolean;
    windowEpoch?: number;
    anchorTransaction?: unknown;
    onAnchorSettled?: (event: unknown) => void;
    onScrollsToTopChange?: (event: unknown) => void;
}> = [];
const dockRenderHistory: Array<{
    scrollViewId?: string;
    keyboardOffset?: number;
}> = [];

vi.mock('react-native', () => {
    const ScrollView = React.forwardRef(function MockScrollView(
        props: Record<string, unknown>,
        ref: React.Ref<unknown>,
    ) {
        React.useImperativeHandle(ref, () => ({
            scrollToEnd: mockScrollToEnd,
            scrollTo: mockScrollTo,
        }));
        return React.createElement('ScrollView', props, props.children as React.ReactNode);
    });

    return {
        Platform: {
            OS: 'ios',
            select: (obj: Record<string, unknown>) => obj.ios ?? obj.default,
        },
        PixelRatio: {
            getFontScale: () => mockWindowDims.fontScale,
        },
        Keyboard: {
            addListener: () => ({ remove: vi.fn() }),
            dismiss: vi.fn(),
        },
        StyleSheet: {
            create: <T,>(styles: T): T => styles,
            hairlineWidth: 0.5,
            absoluteFillObject: {},
        },
        useWindowDimensions: () => mockWindowDims,
        View: 'View',
        Text: 'Text',
        TextInput: 'TextInput',
        Pressable: 'Pressable',
        ActivityIndicator: 'ActivityIndicator',
        ScrollView,
    };
});

vi.mock('@expo/vector-icons', () => ({
    Ionicons: 'Ionicons',
}));

vi.mock('react-native-safe-area-context', () => ({
    useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

vi.mock('react-native-keyboard-controller', () => ({
    KeyboardStickyView: 'KeyboardStickyView',
}));

vi.mock('../floatingComposer', () => ({
    COMPOSER_MARGIN: 8,
    floatingComposerAvailable: true,
    floatingComposerBottomInset: (bottom: number) => Math.max(0, bottom - 8),
}));

vi.mock('../NativeChatScrollAnchorView', () => {
    const NativeChatScrollAnchorView = React.forwardRef(function MockNativeAnchor(
        props: Record<string, unknown>,
        ref: React.Ref<unknown>,
    ) {
        anchorRenderHistory.push({
            dockId: props.dockId as string | undefined,
            scrollsToTopEnabled: props.scrollsToTopEnabled as boolean | undefined,
            windowEpoch: props.windowEpoch as number | undefined,
            anchorTransaction: props.anchorTransaction,
            onAnchorSettled: props.onAnchorSettled as ((e: unknown) => void) | undefined,
            onScrollsToTopChange: props.onScrollsToTopChange as ((e: unknown) => void) | undefined,
        });
        React.useImperativeHandle(ref, () => ({
            captureAnchor: mockCaptureAnchor,
            inspectItemGeometry: mockInspectItemGeometry,
            getDiagnostics: mockGetDiagnostics,
            clearAnchor: mockClearAnchor,
        }));
        return React.createElement(
            'NativeChatScrollAnchorView',
            props,
            props.children as React.ReactNode,
        );
    });

    return {
        CHAT_SCROLL_ANCHOR_CAPABILITY_VERSION: 1,
        nativeChatScrollAnchorAvailable: true,
        NativeChatScrollAnchorView,
        normalizeAnchorTransaction: (tx: Record<string, unknown> | null | undefined) => {
            if (!tx || typeof tx !== 'object') return null;
            if (!tx.itemId || !tx.token) return null;
            return {
                token: String(tx.token),
                reason: String(tx.reason),
                itemId: String(tx.itemId),
                targetViewportY: Number(tx.targetViewportY ?? 0),
                windowEpoch: Math.trunc(Number(tx.windowEpoch ?? 0)),
            };
        },
    };
});

vi.mock('../KeyboardDock', () => {
    const KeyboardDock = React.forwardRef(function MockKeyboardDock(
        props: Record<string, unknown>,
        ref: React.Ref<unknown>,
    ) {
        dockRenderHistory.push({
            scrollViewId: props.scrollViewId as string | undefined,
            keyboardOffset: props.keyboardOffset as number | undefined,
        });
        React.useImperativeHandle(ref, () => ({
            prepareSendShrink: vi.fn().mockResolvedValue(undefined),
            getDockDiagnostics: mockGetDockDiagnostics,
        }));
        return React.createElement('KeyboardDock', props, props.children as React.ReactNode);
    });
    return { KeyboardDock };
});

import {
    buildBackground500UnreadScenario,
    buildLong2000MainScenario,
    buildStreamingLargeTurnScenario,
    ChatListV2Store,
    decodeMockPayload,
    encodeMockPayload,
    ImmediateVirtualClock,
    InMemoryChatV2Repository,
    type CommandReceipt,
    type MockDecodedPayload,
} from '../../sync/chatV2';
import {
    buildNativeLayoutSignature,
    buildRowHeightCacheKey,
    computeL3MountWindow,
    computeTimelineLayouts,
    computeViewportVisibilityUpdate,
    computeVisibleContentBounds,
    getNativeRowTestId,
    getTimelineItemAnchorId,
    parseOrderedMarkdownBlocks,
    reconcileNativeAnchorTransaction,
} from './chatV2NativeAdapter';
import { ChatListV2, type ChatListV2Ref } from '../ChatListV2';

const globalWithReactAct = globalThis as {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
    requestAnimationFrame?: (cb: (time: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
    __DEV__?: boolean;
};

async function flushMicrotasks(rounds = 10): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
    }
}

async function waitMs(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

function fireScrollViewLayout(
    renderer: ReactTestRenderer,
    layout: { width: number; height: number } = { width: 390, height: 600 },
) {
    const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
    sv.props.onLayout({ nativeEvent: { layout } });
}

function fireScrollEvent(
    renderer: ReactTestRenderer,
    params: {
        scrollY: number;
        viewportHeight?: number;
        contentHeight?: number;
        contentInsetTop?: number;
        contentInsetBottom?: number;
    },
) {
    const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
    sv.props.onScroll({
        nativeEvent: {
            contentOffset: { x: 0, y: params.scrollY },
            layoutMeasurement: { width: 390, height: params.viewportHeight ?? 600 },
            contentSize: { width: 390, height: params.contentHeight ?? 8400 },
            contentInset: {
                top: params.contentInsetTop ?? 0,
                bottom: params.contentInsetBottom ?? 0,
            },
        },
    });
}

describe('Phase 2 Native ChatListV2 & Adapter (Codex 6.3 R1~R12 Hardened)', () => {
    let rafIdCounter = 1;

    beforeEach(() => {
        globalWithReactAct.IS_REACT_ACT_ENVIRONMENT = true;
        rafIdCounter = 1;
        globalWithReactAct.requestAnimationFrame = (cb) => {
            const id = rafIdCounter++;
            cb(0);
            return id;
        };
        globalWithReactAct.cancelAnimationFrame = () => {};
        mockWindowDims = { width: 390, height: 844, scale: 3, fontScale: 1 };

        anchorRenderHistory.length = 0;
        dockRenderHistory.length = 0;
        mockScrollToEnd.mockReset();
        mockScrollTo.mockReset();
        mockCaptureAnchor.mockReset().mockImplementation(async (itemId: string) => ({
            found: true,
            itemId,
            contentY: 420,
            viewportY: 96,
            scrollY: 324,
            effectiveTopInset: 0,
        }));
        mockInspectItemGeometry.mockReset().mockResolvedValue({
            found: true,
            itemId: 'm_1',
            scrollY: 0,
            descendantFound: false,
        });
        mockGetDiagnostics.mockReset().mockResolvedValue({
            platform: 'ios',
            capabilityVersion: 1,
            nativeAvailable: true,
            route: 'C_RNScrollView_NativeAnchor',
            attachedScrollView: true,
            scrollViewClass: 'RCTEnhancedScrollView',
            delegateRegistered: true,
            delegateRegistrationMode: 'scroll_listener_host',
            willBeginDraggingCount: 0,
            scrollY: 0,
            contentHeight: 1200,
            contentInsetTop: 0,
            contentInsetBottom: 0,
            totalCompensations: 0,
            negativeClampsCount: 0,
        });
        mockClearAnchor.mockReset().mockResolvedValue(undefined);
        mockGetDockDiagnostics.mockReset().mockResolvedValue({
            scrollViewId: 'dock-1',
            attached: true,
            matchMode: 'explicit',
            attachedIdentifier: 'happy.chatlist.dock.dock-1',
            hasInteraction: true,
            dockFrameY: 740,
            dockFrameHeight: 60,
        });
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    describe('Pure Adapter & P1-7 Ordered Markdown Blocks', () => {
        it('preserves original document ordering of text, tables, and code blocks (P1-7)', () => {
            const md = [
                'Intro paragraph.',
                '| ColA | ColB |',
                '| --- | --- |',
                '| 1 | 2 |',
                'Middle commentary.',
                '```ts',
                'const x = 42;',
                '```',
                'Closing note.',
            ].join('\n');

            const blocks = parseOrderedMarkdownBlocks(md);
            expect(blocks.map((b) => b.type)).toEqual(['text', 'table', 'text', 'code', 'text']);
            expect(blocks[0]).toEqual({ type: 'text', content: 'Intro paragraph.' });
            expect(blocks[2]).toEqual({ type: 'text', content: 'Middle commentary.' });
            expect(blocks[3]).toEqual({ type: 'code', content: 'const x = 42;' });
            expect(blocks[4]).toEqual({ type: 'text', content: 'Closing note.' });
        });

        it('bounds L3 mount window while always pinning active anchor during positioning', async () => {
            const scenario = buildLong2000MainScenario({
                targetMainCount: 300,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-adapter',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 200,
                l2MaxRows: 250,
            });
            await store.openSession({ waitForRemote: true });
            const snap = store.getSnapshot();
            expect(snap.items.length).toBe(200);

            const metrics = computeTimelineLayouts(snap.items, new Map());
            const bounds = computeVisibleContentBounds({
                platform: 'ios',
                scrollY: 0,
                viewportHeight: 800,
                contentInsetTop: 0,
                contentInsetBottom: 0,
            });

            const farItem = snap.items[snap.items.length - 5];
            const farId = getTimelineItemAnchorId(farItem);
            expect(getNativeRowTestId(farId)).toBe(`chat-row-${farId}`);

            const win = computeL3MountWindow({
                metrics,
                visibleBounds: bounds,
                pinnedAnchorItemId: farId,
                prioritizeAnchorCenter: true,
                maxMountedItems: 60,
            });

            expect(win.mountedCount).toBeLessThanOrEqual(60);
            expect(win.pinnedAnchorIndex).toBe(snap.items.length - 5);
            expect(win.startIndex).toBeLessThanOrEqual(win.pinnedAnchorIndex!);
            expect(win.endIndex).toBeGreaterThanOrEqual(win.pinnedAnchorIndex!);
            expect(win.topSpacerHeight).toBeGreaterThan(0);

            store.dispose();
        });

        it('computes viewport visibility with mandatory epochs & exact bottom boundary', async () => {
            const scenario = buildLong2000MainScenario({
                targetMainCount: 120,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-vis',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });
            await store.openSession({ waitForRemote: true });
            const snap = store.getSnapshot();
            const metrics = computeTimelineLayouts(snap.items, new Map());
            const bounds = computeVisibleContentBounds({
                platform: 'ios',
                scrollY: 200,
                viewportHeight: 600,
                contentInsetTop: 44,
                contentInsetBottom: 0,
            });
            const layoutSignature = buildNativeLayoutSignature({
                effectiveWidth: 390,
                fontScale: 1,
                platform: 'ios',
            });

            const update = computeViewportVisibilityUpdate({
                snapshot: snap,
                metrics,
                visibleBounds: bounds,
                layoutSignature,
                userInitiated: true,
            });

            expect(update).not.toBeNull();
            expect(update!.cacheEpoch).toBe(snap.cacheEpoch);
            expect(update!.windowEpoch).toBe(snap.windowEpoch);
            expect(update!.visitEpoch).toBe(snap.visitEpoch);
            expect(update!.topAnchor).toBeDefined();
            expect(update!.bottomVisibleBoundary).toBeDefined();
            expect(update!.isAtBottom).toBe(false);

            const key = buildRowHeightCacheKey({
                accountKey: store.accountKey,
                sessionId: store.sessionId,
                item: snap.items[0],
                effectiveWidth: 390,
                fontScale: 1,
                platform: 'ios',
            });
            expect(key).not.toBeNull();
            expect(key!.platform).toBe('ios');
            store.dispose();
        });

        it('reconciles anchor transactions strictly matching snapshotWindowEpoch', () => {
            const staleLocal = {
                token: 'local:1',
                reason: 'prepend' as const,
                itemId: 'm_10',
                targetViewportY: 80,
                windowEpoch: 2,
            };
            const matchingStore = {
                token: 'jump:3:50',
                reason: 'jump' as const,
                itemId: 'm_50',
                targetViewportY: 0,
                windowEpoch: 3,
            };

            const res = reconcileNativeAnchorTransaction({
                snapshotWindowEpoch: 3,
                storeAnchorTx: matchingStore,
                localAnchorTx: staleLocal,
            });
            expect(res.windowEpoch).toBe(3);
            expect(res.anchorTransaction?.itemId).toBe('m_50');
            expect(res.anchorTransaction?.windowEpoch).toBe(3);

            const dismissed = reconcileNativeAnchorTransaction({
                snapshotWindowEpoch: 3,
                storeAnchorTx: matchingStore,
                localAnchorTx: null,
                dismissedTokens: new Set(['jump:3:50']),
            });
            expect(dismissed.anchorTransaction).toBeNull();
        });
    });

    describe('Codex 6.3 Mandatory Targeted Counterexamples (R1 ~ R12 + OTA)', () => {
        it('R1: 200 rows jump to #185 then iOS scrollsToTop -> L3 mounts first screen [0..N] with 0 topSpacer and clears stale jump anchor', async () => {
            const scenario = buildBackground500UnreadScenario({
                initialMessageCount: 200,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r1',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 200,
                l2MaxRows: 250,
            });

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { ref: listRef, store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // Jump to #185
            await act(async () => {
                await listRef.current!.jumpToMainSeq(185);
                await flushMicrotasks(10);
            });
            expect(listRef.current!.getRuntimeMetrics().anchorTransaction?.itemId).toBe('m_bg_185');

            // Simulate iOS status bar scrollsToTop: active=true -> scrollY=0 -> active=false
            const lastAnchorProps = anchorRenderHistory.at(-1)!;
            await act(async () => {
                lastAnchorProps.onScrollsToTopChange!({
                    nativeEvent: { active: true, scrollY: 14000 },
                });
                fireScrollEvent(renderer, { scrollY: 0, viewportHeight: 600, contentHeight: 16800 });
                lastAnchorProps.onScrollsToTopChange!({
                    nativeEvent: { active: false, scrollY: 0 },
                });
                await waitMs(120);
                await flushMicrotasks(10);
            });

            const metrics = listRef.current!.getRuntimeMetrics();
            expect(metrics.anchorTransaction).toBeNull();
            expect(metrics.mountStartIndex).toBe(0);
            expect(metrics.topSpacerHeight).toBe(0);
            expect(store.getSnapshot().readingState.anchorMainSeq).toBe(1);

            // Verify nested minimap ScrollView has scrollsToTop={false}
            await act(async () => {
                const toggle = renderer.root.findByProps({ testID: 'chat-v2-minimap-toggle' });
                toggle.props.onPress();
                await flushMicrotasks(4);
            });
            const allScrollViews = renderer.root.findAllByType('ScrollView' as never);
            const nestedScrollViews = allScrollViews.filter(
                (sv: { props?: Record<string, unknown> }) =>
                    sv.props?.testID !== 'chat-list-v2-scrollview',
            );
            for (const nested of nestedScrollViews) {
                expect(nested.props.scrollsToTop).toBe(false);
            }

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R2: scroll event during programmatic scroll guard is merged and automatically committed once guard expires without a second gesture', async () => {
            const scenario = buildBackground500UnreadScenario({
                initialMessageCount: 100,
                wasAtBottomAtLeave: true,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r2',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 100,
            });
            const updateVisSpy = vi.spyOn(store, 'updateViewportVisibility');

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                // Real layout starts initial Following alignment (sets ~350ms programmatic guard)
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            updateVisSpy.mockClear();

            // Send a single scroll event while programmatic guard is active (NO second gesture!)
            await act(async () => {
                fireScrollEvent(renderer, {
                    scrollY: 840,
                    viewportHeight: 600,
                    contentHeight: 8400,
                });
                // Wait past the 80ms throttle AND the 350ms guard expiry
                await waitMs(480);
                await flushMicrotasks(8);
            });

            expect(updateVisSpy).toHaveBeenCalled();
            const lastSnap = store.getSnapshot();
            expect(lastSnap.readingState.bottomVisibleBoundary.mainSeq).toBe(18);
            expect(lastSnap.unreadBelowCount).toBe(82);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R3: viewport resize 600px -> 300px automatically converges bottom boundary from 18 to 14 and v from 82 to 86', async () => {
            const scenario = buildBackground500UnreadScenario({
                initialMessageCount: 100,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r3',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 100,
            });

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // Position scrollY=840 on 100 fixed 84px user rows -> rows 11..18 visible -> bottom=18, v=82
            const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 840,
                    viewportHeight: 600,
                    contentHeight: 8400,
                });
                sv.props.onScrollEndDrag();
                await flushMicrotasks(8);
            });
            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(18);
            expect(store.getSnapshot().unreadBelowCount).toBe(82);

            // Shrink viewport 600px -> 300px without any scroll gesture!
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 300 });
                await waitMs(80);
                await flushMicrotasks(8);
            });
            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(14);
            expect(store.getSnapshot().unreadBelowCount).toBe(86);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R4 / S1: iOS floating Composer physical at-bottom scroll auto-persists #52/#60 + wasAtBottom=true and restores accurately on reopen with +0 (Following), +10, and +500', async () => {
            // 60 user rows * 84px = 5040px; iOS floating composer space = 68 + (34 - 8) = 94px
            // Physical contentHeight = 5134, viewportHeight = 838, maxScrollY = 4296
            for (const addedCount of [0, 10, 500]) {
                const scenario = buildBackground500UnreadScenario({
                    sessionId: `sess_s1_${addedCount}`,
                    initialMessageCount: 60,
                    wasAtBottomAtLeave: true,
                    preset: 'instant',
                    clock: new ImmediateVirtualClock(),
                });
                const repo = new InMemoryChatV2Repository();

                // Visit 1: mount REAL ChatListV2 with iOS floating Composer and fire REAL physical bottom scroll!
                const store1 = new ChatListV2Store<MockDecodedPayload>({
                    accountKey: 'acct-s1',
                    sessionId: scenario.sessionId,
                    remote: scenario.remote,
                    repository: repo,
                    decrypt: decodeMockPayload,
                    pageSize: 60,
                });
                let renderer1!: ReactTestRenderer;
                await act(async () => {
                    renderer1 = create(
                        React.createElement(ChatListV2, {
                            store: store1,
                            composer: React.createElement('View'),
                            floatingComposer: true,
                        }),
                    );
                    await flushMicrotasks(14);
                });
                await act(async () => {
                    fireScrollViewLayout(renderer1, { width: 390, height: 838 });
                    await flushMicrotasks(6);
                });

                const sv1 = renderer1.root.findByProps({ testID: 'chat-list-v2-scrollview' });
                await act(async () => {
                    sv1.props.onScrollBeginDrag();
                    fireScrollEvent(renderer1, {
                        scrollY: 4296,
                        viewportHeight: 838,
                        contentHeight: 5134,
                        contentInsetTop: 0,
                        contentInsetBottom: 0,
                    });
                    sv1.props.onScrollEndDrag({
                        nativeEvent: {
                            contentOffset: { x: 0, y: 4296 },
                            layoutMeasurement: { width: 390, height: 838 },
                            contentSize: { width: 390, height: 5134 },
                            contentInset: { top: 0, bottom: 0 },
                        },
                    });
                    await flushMicrotasks(10);
                });

                // Verify ChatListV2 ITSELF entered Following at bottom and persisted anchor=#52, bottom=#60, offset=-12, wasAtBottom=true!
                const snap1 = store1.getSnapshot();
                expect(snap1.readingState.mode).toBe('Following');
                expect(snap1.readingState.bottomVisibleBoundary.mainSeq).toBe(60);

                await act(async () => {
                    renderer1.unmount();
                    await flushMicrotasks(6);
                });
                store1.dispose();

                const persisted = await repo.getReadingPosition('acct-s1', scenario.sessionId);
                expect(persisted?.anchorMainSeq).toBe(52);
                expect(persisted?.offsetFromVisibleTop).toBe(-12);
                expect(persisted?.lastBottomVisibleBoundary?.mainSeq).toBe(60);
                expect(persisted?.wasAtBottom).toBe(true);

                if (addedCount > 0) {
                    scenario.appendBackgroundMessages(addedCount);
                }

                // Visit 2 via ChatListV2
                const store2 = new ChatListV2Store<MockDecodedPayload>({
                    accountKey: 'acct-s1',
                    sessionId: scenario.sessionId,
                    remote: scenario.remote,
                    repository: repo,
                    decrypt: decodeMockPayload,
                    pageSize: 50,
                });
                let renderer2!: ReactTestRenderer;
                await act(async () => {
                    renderer2 = create(
                        React.createElement(ChatListV2, {
                            store: store2,
                            composer: React.createElement('View'),
                            floatingComposer: true,
                        }),
                    );
                    await flushMicrotasks(16);
                });

                const snap2 = store2.getSnapshot();
                if (addedCount === 0) {
                    expect(snap2.readingState.mode).toBe('Following');
                    expect(snap2.unreadBelowCount).toBe(0);
                    expect(snap2.unreadBadgeLabel).toBeNull();
                } else {
                    expect(snap2.readingState.mode).toBe('ReadingHistory');
                    expect(snap2.readingState.anchorMainSeq).toBe(52);
                    expect(snap2.readingState.offsetFromVisibleTop).toBe(-12);
                    expect(snap2.unreadBelowCount).toBe(addedCount);
                    expect(snap2.unreadBadgeLabel).toBe(
                        addedCount > 99 ? '99+' : String(addedCount),
                    );
                }

                await act(async () => {
                    renderer2.unmount();
                });
                store2.dispose();
            }
        });

        it('R5: paused captureAnchor #251 aborted after far jump #85 — NEVER overwrites jump:2:85 or continues stale pagination', async () => {
            const scenario = buildBackground500UnreadScenario({
                initialMessageCount: 300,
                wasAtBottomAtLeave: true,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r5',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });
            const loadOlderSpy = vi.spyOn(store, 'loadOlderPage');

            let resolveCapture!: (val: unknown) => void;
            mockCaptureAnchor.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveCapture = resolve;
                    }),
            );

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { ref: listRef, store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });
            expect(store.getSnapshot().l2WindowBounds).toEqual({ fromSeq: 251, toSeq: 300 });

            // Start loadOlderPage (pauses on captureAnchor)
            const loadOlderBtn = renderer.root.findByProps({ testID: 'chat-v2-load-older' });
            let olderPromise!: Promise<void>;
            await act(async () => {
                olderPromise = loadOlderBtn.props.onPress();
                await flushMicrotasks(6);
            });

            // While capture is paused, far jump to #85!
            await act(async () => {
                await listRef.current!.jumpToMainSeq(85);
                await flushMicrotasks(10);
            });
            const txAfterJump = listRef.current!.getRuntimeMetrics().anchorTransaction;
            expect(txAfterJump?.itemId).toBe('m_bg_85');
            expect(txAfterJump?.windowEpoch).toBe(2);

            // Release the stale capture from epoch 1
            await act(async () => {
                resolveCapture({ found: true, itemId: 'm_bg_251', viewportY: 0 });
                await olderPromise;
                await flushMicrotasks(10);
            });

            // New jump transaction MUST remain intact and stale loadOlderPage MUST NOT have been called!
            const txAfterRelease = listRef.current!.getRuntimeMetrics().anchorTransaction;
            expect(txAfterRelease?.itemId).toBe('m_bg_85');
            expect(txAfterRelease?.reason).toBe('jump');
            expect(loadOlderSpy).not.toHaveBeenCalled();

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R6: pending jumpToBottom on Store A released after switching to Store B NEVER scrolls Store B', async () => {
            const scA = buildBackground500UnreadScenario({
                sessionId: 'sess_r6_a',
                initialMessageCount: 200,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const scB = buildBackground500UnreadScenario({
                sessionId: 'sess_r6_b',
                initialMessageCount: 100,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const storeA = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r6',
                sessionId: scA.sessionId,
                remote: scA.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });
            const storeB = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r6',
                sessionId: scB.sessionId,
                remote: scB.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });

            let resolveJumpA!: (val: Awaited<ReturnType<typeof storeA.jumpToBottom>>) => void;
            vi.spyOn(storeA, 'jumpToBottom').mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveJumpA = resolve;
                    }),
            );

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { ref: listRef, store: storeA }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // Start jumpToBottom on A (paused)
            let jumpAPromise!: Promise<void>;
            await act(async () => {
                jumpAPromise = listRef.current!.jumpToBottom();
                await flushMicrotasks(4);
            });

            // Switch same component instance to Store B & jump to #35
            await act(async () => {
                renderer.update(React.createElement(ChatListV2, { ref: listRef, store: storeB }));
                await flushMicrotasks(14);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await listRef.current!.jumpToMainSeq(35);
                await flushMicrotasks(12);
            });
            expect(storeB.getSnapshot().readingState.anchorMainSeq).toBe(35);
            const scrollEndCallsBefore = mockScrollToEnd.mock.calls.length;

            // Release stale jumpToBottom from A
            await act(async () => {
                resolveJumpA({
                    mode: 'smooth',
                    targetSeq: 200,
                    windowEpoch: 2,
                    issuedAt: Date.now(),
                    reachedServerLatest: true,
                });
                await jumpAPromise;
                await flushMicrotasks(10);
            });

            expect(mockScrollToEnd.mock.calls.length).toBe(scrollEndCallsBefore);
            expect(storeB.getSnapshot().readingState.anchorMainSeq).toBe(35);

            await act(async () => {
                renderer.unmount();
            });
            storeA.dispose();
            storeB.dispose();
        });

        it('R7: fast scroll from bottom (#300) to top (#251) immediately refreshes Store anchor to #251 BEFORE calling loadOlderPage', async () => {
            const scenario = buildBackground500UnreadScenario({
                initialMessageCount: 300,
                wasAtBottomAtLeave: true,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r7',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });

            let anchorAtLoadOlderCall: number | null = null;
            const origLoadOlder = store.loadOlderPage.bind(store);
            vi.spyOn(store, 'loadOlderPage').mockImplementation(async (limit) => {
                anchorAtLoadOlderCall = store.getSnapshot().readingState.anchorMainSeq;
                return origLoadOlder(limit);
            });

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });
            expect(store.getSnapshot().readingState.anchorMainSeq).toBe(300);

            // Rapidly jump to scrollY=0 (top of [251..300]) -> edge trigger fires loadOlderPage immediately!
            const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 0,
                    viewportHeight: 600,
                    contentHeight: 4200,
                });
                await flushMicrotasks(16);
            });

            expect(anchorAtLoadOlderCall).toBe(251);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R8: late onLayout callback from pre-clear cacheEpoch=1 is rejected and NEVER pollutes epoch=2 heights, L3 window, or v', async () => {
            const scenario = buildBackground500UnreadScenario({
                initialMessageCount: 100,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r8',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 100,
            });
            const saveHeightSpy = vi.spyOn(store, 'saveRowHeight');

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });
            expect(store.getSnapshot().cacheEpoch).toBe(1);

            // Capture epoch 1 row #1 onLayout handler
            const row1Epoch1 = renderer.root.findByProps({ testID: 'chat-row-m_bg_1' });
            const staleOnLayout = row1Epoch1.props.onLayout as (e: unknown) => void;

            // Clear Cache -> rebuilds at cacheEpoch = 2
            await act(async () => {
                await store.clearAllV2Caches({ reloadIfOpen: true });
                await flushMicrotasks(14);
            });
            expect(store.getSnapshot().cacheEpoch).toBe(2);

            // Scroll to scrollY=840, height=600 -> top=11, bottom=18, v=82
            const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 840,
                    viewportHeight: 600,
                    contentHeight: 8400,
                });
                sv.props.onScrollEndDrag();
                await flushMicrotasks(8);
            });
            expect(store.getSnapshot().readingState.anchorMainSeq).toBe(11);
            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(18);
            expect(store.getSnapshot().unreadBelowCount).toBe(82);

            saveHeightSpy.mockClear();

            // Fire stale epoch 1 onLayout with corrupted 2000px height!
            await act(async () => {
                staleOnLayout({ nativeEvent: { layout: { height: 2000 } } });
                await waitMs(60);
                sv.props.onScrollEndDrag();
                await flushMicrotasks(8);
            });

            expect(saveHeightSpy).not.toHaveBeenCalled();
            expect(store.getSnapshot().readingState.anchorMainSeq).toBe(11);
            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(18);
            expect(store.getSnapshot().unreadBelowCount).toBe(82);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R9: never notifies firstStableFrame before real ScrollView layout, and invokes getLandmarks EXACTLY ONCE per visit', async () => {
            const scenario = buildLong2000MainScenario({
                targetMainCount: 60,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const getLandmarksSpy = vi.spyOn(scenario.remote, 'getLandmarks');
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r9',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
            });

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(12);
                await waitMs(50);
            });

            // Before ScrollView.onLayout -> MUST NOT notify first stable frame or load landmarks!
            expect(store.getSnapshot().firstStableFrameNotified).toBe(false);
            expect(getLandmarksSpy).toHaveBeenCalledTimes(0);

            // Fire real non-zero ScrollView layout -> notifies once and calls getLandmarks EXACTLY ONCE!
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(16);
                await waitMs(50);
            });
            expect(store.getSnapshot().firstStableFrameNotified).toBe(true);
            expect(getLandmarksSpy).toHaveBeenCalledTimes(1);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R10: first process 503 Retry recovers via expandTurn, and historical process window shows jump-to-latest banner instead of live ephemeral slots', async () => {
            const scenario = buildStreamingLargeTurnScenario({
                stepCount: 50,
                preset: 'first_expand_503',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const getProcessPageSpy = vi.spyOn(scenario.remote, 'getProcessPage');
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r10',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
                processPageSize: 15,
                processL2MaxRowsPerTurn: 15,
            });

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(16);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(8);
            });

            // First auto-expand hit 503 -> failed state with Retry chip
            expect(store.getSnapshot().processSubscriptionStates[scenario.activeTurnId]).toBe(
                'failed',
            );
            expect(getProcessPageSpy).toHaveBeenCalledTimes(1);

            // Tap Retry ONCE -> must call expandTurn (NOT toggleTurnExpand) and recover immediately!
            const retryBtn = renderer.root.findByProps({
                testID: `chat-v2-retry-turn-${scenario.activeTurnId}`,
            });
            await act(async () => {
                await retryBtn.props.onPress();
                await flushMicrotasks(16);
            });
            expect(store.getSnapshot().processSubscriptionStates[scenario.activeTurnId]).toBe(
                'ready',
            );
            expect(store.getSnapshot().expandedTurnIds).toContain(scenario.activeTurnId);
            expect(getProcessPageSpy).toHaveBeenCalledTimes(2);

            // Emit live streaming delta -> visible on latest tail window!
            await act(async () => {
                scenario.emitNextStreamDelta('live_tail_chunk');
                await flushMicrotasks(8);
            });
            expect(
                renderer.root.findByProps({
                    testID: `chat-v2-ephemeral-${scenario.activeTurnId}`,
                }),
            ).toBeDefined();

            // Page backward into historical process steps (processHasMoreNewer becomes true!)
            const olderProcBtn = renderer.root.findByProps({
                testID: `chat-v2-proc-older-${scenario.activeTurnId}`,
            });
            await act(async () => {
                await olderProcBtn.props.onPress();
                await flushMicrotasks(12);
            });
            expect(store.getSnapshot().processHasMoreNewerByTurn[scenario.activeTurnId]).toBe(true);

            // Historical window MUST NOT mix live tail text — must show "回最新" banner instead!
            expect(
                renderer.root.findAllByProps({
                    testID: `chat-v2-ephemeral-${scenario.activeTurnId}`,
                }).length,
            ).toBe(0);
            const jumpLatestBtn = renderer.root.findByProps({
                testID: `chat-v2-ephemeral-jump-latest-${scenario.activeTurnId}`,
            });
            expect(jumpLatestBtn).toBeDefined();

            // Tapping "回最新" jumps back to latest tail and restores live ephemeral slot!
            await act(async () => {
                await jumpLatestBtn.props.onPress();
                await flushMicrotasks(12);
            });
            expect(store.getSnapshot().processHasMoreNewerByTurn[scenario.activeTurnId]).toBe(
                false,
            );
            expect(
                renderer.root.findByProps({
                    testID: `chat-v2-ephemeral-${scenario.activeTurnId}`,
                }),
            ).toBeDefined();

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R11: non-approval cards never expose Approve/Reject, and CAS conflict receipt triggers explicit feedback + reconciliation', async () => {
            const scenario = buildStreamingLargeTurnScenario({
                stepCount: 12,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-r11',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
            });

            // Simulate a CAS conflict receipt when approving the pending approval card
            const conflictReceipt: CommandReceipt = {
                sessionId: scenario.sessionId,
                operationId: 'op_conflict_test',
                commandDomain: 'client',
                commandType: 'RespondCard',
                requestFingerprint: 'fp',
                status: 'conflict',
                httpStatus: 409,
                errorCode: 'stale_decision_version',
                result: {},
                committedAt: Date.now(),
            };
            vi.spyOn(store, 'respondCard').mockResolvedValueOnce(conflictReceipt);
            const reconcileSpy = vi.spyOn(store, 'reconnectAndReconcile');
            const onCardResult = vi.fn();
            const onCardError = vi.fn();

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(
                    React.createElement(ChatListV2, {
                        store,
                        onRespondCardResult: onCardResult,
                        onRespondCardError: onCardError,
                    }),
                );
                await flushMicrotasks(14);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // HTML preview card MUST NOT render Approve or Reject buttons!
            expect(
                renderer.root.findAllByProps({
                    testID: `chat-v2-card-approve-${scenario.previewCardId}`,
                }).length,
            ).toBe(0);
            expect(
                renderer.root.findAllByProps({
                    testID: `chat-v2-card-reject-${scenario.previewCardId}`,
                }).length,
            ).toBe(0);

            // Approval card click returning conflict receipt MUST surface feedback & reconcile!
            const approveBtn = renderer.root.findByProps({
                testID: `chat-v2-card-approve-${scenario.pendingApprovalCardId}`,
            });
            await act(async () => {
                await approveBtn.props.onPress();
                await flushMicrotasks(10);
            });

            expect(onCardResult).toHaveBeenCalledWith(conflictReceipt);
            expect(onCardError).toHaveBeenCalledTimes(1);
            expect(reconcileSpy).toHaveBeenCalledTimes(1);
            expect(
                renderer.root.findByProps({
                    testID: `chat-v2-card-feedback-${scenario.pendingApprovalCardId}`,
                }),
            ).toBeDefined();

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('R12: Dev Mock uses isolated SQLite DB (happy-chat-v2-dev-mock.db) and blocks initialization when __DEV__ is false', async () => {
            vi.doMock('expo-router', () => ({
                Stack: { Screen: () => null },
                useLocalSearchParams: () => ({}),
            }));
            vi.doMock('react-native-unistyles', () => ({
                useUnistyles: () => ({ theme: { dark: false } }),
            }));
            vi.doMock('@/components/GlassSurface', () => ({
                GlassSurface: 'View',
                liquidGlassAvailable: false,
            }));
            vi.doMock('@/components/navigation/softHeader', () => ({
                softHeaderOptions: {},
                useSoftHeaderInset: () => 0,
            }));

            const devMockMod = await import('../../app/(app)/dev/chat-v2-mock');

            // 1. Isolated SQLite DB name on native (distinct from default happy-chat-v2-cache.db)
            let capturedDbName: string | undefined;
            class FakeSQLiteRepo extends InMemoryChatV2Repository {
                constructor(opts?: { dbName?: string }) {
                    super();
                    capturedDbName = opts?.dbName;
                }
            }
            const nativeBundle = devMockMod.createDevMockRepository({
                platformOS: 'ios',
                loadNativeSqliteModule: () => ({ SQLiteChatV2Repository: FakeSQLiteRepo }),
            });
            expect(devMockMod.DEV_MOCK_SQLITE_DB_NAME).toBe('happy-chat-v2-dev-mock.db');
            expect(capturedDbName).toBe('happy-chat-v2-dev-mock.db');
            expect(nativeBundle.dbName).toBe('happy-chat-v2-dev-mock.db');
            expect(nativeBundle.dbName).not.toBe('happy-chat-v2-cache.db');

            // 2. Non-native Web safe fallback
            const webBundle = devMockMod.createDevMockRepository({ platformOS: 'web' });
            expect(webBundle.dbName).toBe('memory:dev-mock');

            // 3. Production __DEV__ === false gate renders disabled view without initializing store
            expect(devMockMod.isChatV2DevMockEnabled(false)).toBe(false);
            expect(devMockMod.isChatV2DevMockEnabled(true)).toBe(true);

            const prevDev = globalWithReactAct.__DEV__;
            globalWithReactAct.__DEV__ = false;
            try {
                let renderer!: ReactTestRenderer;
                await act(async () => {
                    renderer = create(React.createElement(devMockMod.default));
                    await flushMicrotasks(4);
                });
                expect(
                    renderer.root.findByProps({ testID: 'chat-v2-mock-disabled' }),
                ).toBeDefined();
                expect(
                    renderer.root.findAllByProps({ testID: 'chat-list-v2-scrollview' }).length,
                ).toBe(0);
                await act(async () => {
                    renderer.unmount();
                });
            } finally {
                globalWithReactAct.__DEV__ = prevDev;
            }
        });

        it('OTA fallback: aligns ScrollView via JS scrollTo({ y }) when native Track 2 ChatScrollAnchorView is unavailable', async () => {
            const scenario = buildBackground500UnreadScenario({
                initialMessageCount: 200,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-ota',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 200,
            });

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(
                    React.createElement(ChatListV2, {
                        ref: listRef,
                        store,
                        nativeAnchorAvailableOverride: false,
                    }),
                );
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });
            expect(listRef.current!.getRuntimeMetrics().otaFallbackActive).toBe(true);

            mockScrollTo.mockClear();
            await act(async () => {
                await listRef.current!.jumpToMainSeq(120);
                await waitMs(60);
                await flushMicrotasks(10);
            });

            expect(mockScrollTo).toHaveBeenCalled();
            const targetArg = mockScrollTo.mock.calls.at(-1)![0] as { y: number; animated: boolean };
            expect(targetArg.y).toBeGreaterThan(8000);
            expect(targetArg.animated).toBe(false);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });
    });

    describe('Codex 6.3 R2 Mandatory Counterexamples (S2 ~ S8)', () => {
        it('S2: same-epoch, same rowId/revision stale onLayout from session A writes ZERO heights to session B memory or repository', async () => {
            const scA = buildBackground500UnreadScenario({
                sessionId: 'sess_s2_a',
                initialMessageCount: 100,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const scB = buildBackground500UnreadScenario({
                sessionId: 'sess_s2_b',
                initialMessageCount: 100,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const storeA = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s2',
                sessionId: scA.sessionId,
                remote: scA.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 100,
            });
            const storeB = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s2',
                sessionId: scB.sessionId,
                remote: scB.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 100,
            });
            const saveHeightBSpy = vi.spyOn(storeB, 'saveRowHeight');

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store: storeA }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });
            expect(storeA.getSnapshot().cacheEpoch).toBe(1);

            // Capture session A's onLayout for m_bg_1 (same cacheEpoch=1, same id='m_bg_1', same rev=1 as B!)
            const rowA1 = renderer.root.findByProps({ testID: 'chat-row-m_bg_1' });
            const staleLayoutFromA = rowA1.props.onLayout as (e: unknown) => void;

            // Switch the SAME component instance to session B (also cacheEpoch=1 with m_bg_1!)
            await act(async () => {
                renderer.update(React.createElement(ChatListV2, { store: storeB }));
                await flushMicrotasks(14);
            });
            expect(storeB.getSnapshot().cacheEpoch).toBe(1);

            const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 840,
                    viewportHeight: 600,
                    contentHeight: 8400,
                });
                sv.props.onScrollEndDrag({
                    nativeEvent: {
                        contentOffset: { x: 0, y: 840 },
                        layoutMeasurement: { width: 390, height: 600 },
                        contentSize: { width: 390, height: 8400 },
                        contentInset: { top: 0, bottom: 0 },
                    },
                });
                await flushMicrotasks(8);
            });
            expect(storeB.getSnapshot().readingState.anchorMainSeq).toBe(11);
            expect(storeB.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(18);
            expect(storeB.getSnapshot().unreadBelowCount).toBe(82);

            saveHeightBSpy.mockClear();

            // Release A's stale onLayout reporting 2000px!
            await act(async () => {
                staleLayoutFromA({ nativeEvent: { layout: { height: 2000 } } });
                await waitMs(60);
                sv.props.onScrollEndDrag({
                    nativeEvent: {
                        contentOffset: { x: 0, y: 840 },
                        layoutMeasurement: { width: 390, height: 600 },
                        contentSize: { width: 390, height: 8400 },
                        contentInset: { top: 0, bottom: 0 },
                    },
                });
                await flushMicrotasks(8);
            });

            expect(saveHeightBSpy).not.toHaveBeenCalled();
            expect(storeB.getSnapshot().readingState.anchorMainSeq).toBe(11);
            expect(storeB.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(18);
            expect(storeB.getSnapshot().unreadBelowCount).toBe(82);

            await act(async () => {
                renderer.unmount();
            });
            storeA.dispose();
            storeB.dispose();
        });

        it('S3-A: cross-account / cross-session same-name approval card callback from A NEVER invokes B.respondCard', async () => {
            const scA = buildStreamingLargeTurnScenario({
                sessionId: 'sess_s3a_alpha',
                stepCount: 8,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const scB = buildStreamingLargeTurnScenario({
                sessionId: 'sess_s3a_beta',
                stepCount: 8,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            expect(scA.pendingApprovalCardId).toBe(scB.pendingApprovalCardId);

            const repo = new InMemoryChatV2Repository();
            const storeA = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-alpha',
                sessionId: scA.sessionId,
                remote: scA.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
            });
            const storeB = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-beta',
                sessionId: scB.sessionId,
                remote: scB.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
            });
            const respondASpy = vi.spyOn(storeA, 'respondCard');
            const respondBSpy = vi.spyOn(storeB, 'respondCard');

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store: storeA }));
                await flushMicrotasks(14);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // Capture session A's Approve button onPress handler
            const approveBtnA = renderer.root.findByProps({
                testID: `chat-v2-card-approve-${scA.pendingApprovalCardId}`,
            });
            const staleApproveFromA = approveBtnA.props.onPress as () => Promise<void>;

            // Switch to another account & session B that has the EXACT same cardId + decisionVersion!
            await act(async () => {
                renderer.update(React.createElement(ChatListV2, { store: storeB }));
                await flushMicrotasks(14);
            });

            // Release stale Approve callback from A
            await act(async () => {
                await staleApproveFromA();
                await flushMicrotasks(10);
            });

            expect(respondASpy).not.toHaveBeenCalled();
            expect(respondBSpy).not.toHaveBeenCalled();
            const cardRowB = storeB
                .getSnapshot()
                .items.find(
                    (it) =>
                        it.kind === 'main' &&
                        it.row.itemType === 'card' &&
                        it.row.cardId === scB.pendingApprovalCardId,
                );
            expect(cardRowB?.kind).toBe('main');
            if (cardRowB?.kind === 'main') {
                expect(cardRowB.row.cardState).toBe('pending');
            }

            await act(async () => {
                renderer.unmount();
            });
            storeA.dispose();
            storeB.dispose();
        });

        it('S3-B: paused respondCard -> Clear Cache -> epoch 2 recovery leaves approval button enabled (NOT permanently disabled)', async () => {
            const scenario = buildStreamingLargeTurnScenario({
                sessionId: 'sess_s3b',
                stepCount: 8,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s3b',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
            });

            let resolveRespond!: (receipt: CommandReceipt) => void;
            vi.spyOn(store, 'respondCard').mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveRespond = resolve;
                    }),
            );

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(14);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            const approveTestId = `chat-v2-card-approve-${scenario.pendingApprovalCardId}`;
            const approveBefore = renderer.root.findByProps({ testID: approveTestId });
            expect(approveBefore.props.disabled).toBe(false);

            // Start respondCard (paused!) -> button becomes disabled during in-flight epoch 1 request
            let pendingPress!: Promise<void>;
            await act(async () => {
                pendingPress = approveBefore.props.onPress();
                await flushMicrotasks(4);
            });
            expect(renderer.root.findByProps({ testID: approveTestId }).props.disabled).toBe(true);

            // Clear Cache -> advances to cacheEpoch = 2 and reloads!
            await act(async () => {
                await store.clearAllV2Caches({ reloadIfOpen: true });
                await flushMicrotasks(14);
            });
            expect(store.getSnapshot().cacheEpoch).toBe(2);

            // Button MUST immediately be enabled again in epoch 2!
            expect(renderer.root.findByProps({ testID: approveTestId }).props.disabled).toBe(false);

            // Releasing the stale epoch 1 request MUST NOT re-disable or corrupt epoch 2!
            await act(async () => {
                resolveRespond({
                    sessionId: scenario.sessionId,
                    operationId: 'op_stale',
                    commandDomain: 'client',
                    commandType: 'RespondCard',
                    requestFingerprint: 'fp',
                    status: 'applied',
                    httpStatus: 200,
                    result: {},
                    committedAt: Date.now(),
                });
                await pendingPress;
                await flushMicrotasks(8);
            });
            expect(renderer.root.findByProps({ testID: approveTestId }).props.disabled).toBe(false);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('S4: paused jumpToBottom -> jump #375 -> release old jumpToBottom -> jump #575 produces ZERO ghost scrollToEnd calls', async () => {
            const scenario = buildBackground500UnreadScenario({
                sessionId: 'sess_s4',
                initialMessageCount: 600,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s4',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { ref: listRef, store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // 1. Jump to #140
            await act(async () => {
                await listRef.current!.jumpToMainSeq(140);
                await flushMicrotasks(10);
            });

            // 2. Start jumpToBottom and pause its repository.getLatestMainRows call
            let releaseLatest!: () => void;
            const origGetLatest = repo.getLatestMainRows.bind(repo);
            vi.spyOn(repo, 'getLatestMainRows').mockImplementationOnce(
                async (accountKey, sessionId, limit) => {
                    await new Promise<void>((resolve) => {
                        releaseLatest = resolve;
                    });
                    return origGetLatest(accountKey, sessionId, limit);
                },
            );

            let oldJumpBottomPromise!: Promise<void>;
            await act(async () => {
                oldJumpBottomPromise = listRef.current!.jumpToBottom();
                await flushMicrotasks(4);
            });

            // 3. Jump to #375 (advances navigationGeneration!)
            await act(async () => {
                await listRef.current!.jumpToMainSeq(375);
                await flushMicrotasks(10);
            });

            // 4. Release the superseded jumpToBottom request
            await act(async () => {
                releaseLatest();
                await oldJumpBottomPromise;
                await flushMicrotasks(10);
            });

            mockScrollToEnd.mockClear();

            // 5. Jump to #575 (window covers tail #551..#600 so hasMoreNewer === false!)
            await act(async () => {
                await listRef.current!.jumpToMainSeq(575);
                await flushMicrotasks(12);
            });

            expect(store.getSnapshot().hasMoreNewer).toBe(false);
            expect(mockScrollToEnd).toHaveBeenCalledTimes(0);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('S5: onAnchorSettled arriving BEFORE onScroll keeps target #185 mounted in L3 (no eviction to [0..24]) until JS scroll catches up', async () => {
            const scenario = buildBackground500UnreadScenario({
                sessionId: 'sess_s5',
                initialMessageCount: 200,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s5',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 200,
                l2MaxRows: 250,
            });

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { ref: listRef, store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // Jump to #185 (index 184, y ~ 15456)
            await act(async () => {
                await listRef.current!.jumpToMainSeq(185);
                await flushMicrotasks(10);
            });
            const tx = listRef.current!.getRuntimeMetrics().anchorTransaction!;
            expect(tx.itemId).toBe('m_bg_185');
            expect(listRef.current!.getRuntimeMetrics().mountStartIndex).toBeLessThanOrEqual(184);
            expect(listRef.current!.getRuntimeMetrics().mountEndIndex).toBeGreaterThanOrEqual(184);

            // Fire onAnchorSettled BEFORE onScroll (mock diagnostics still reports scrollY=0)
            const lastAnchorProps = anchorRenderHistory.at(-1)!;
            await act(async () => {
                lastAnchorProps.onAnchorSettled!({
                    nativeEvent: {
                        token: tx.token,
                        reason: 'jump',
                        itemId: 'm_bg_185',
                        windowEpoch: tx.windowEpoch,
                        targetViewportY: 0,
                        actualViewportY: 0,
                        errorPx: 0,
                        layoutPasses: 3,
                    },
                });
                await waitMs(40);
                await flushMicrotasks(10);
            });

            // Target #185 (index 184) MUST STILL be mounted in L3 and Store MUST NOT be overwritten to #1/#8!
            const midMetrics = listRef.current!.getRuntimeMetrics();
            expect(midMetrics.mountStartIndex).toBeLessThanOrEqual(184);
            expect(midMetrics.mountEndIndex).toBeGreaterThanOrEqual(184);
            expect(store.getSnapshot().readingState.anchorMainSeq).toBe(185);

            // Now delayed native onScroll arrives at y = 184 * 84 = 15456
            await act(async () => {
                fireScrollEvent(renderer, {
                    scrollY: 15456,
                    viewportHeight: 600,
                    contentHeight: 16800,
                });
                await waitMs(60);
                await flushMicrotasks(10);
            });

            const finalMetrics = listRef.current!.getRuntimeMetrics();
            expect(finalMetrics.anchorLifecyclePhase).toBe('released');
            expect(finalMetrics.mountStartIndex).toBeLessThanOrEqual(184);
            expect(finalMetrics.mountEndIndex).toBeGreaterThanOrEqual(184);
            expect(store.getSnapshot().readingState.anchorMainSeq).toBe(185);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('S6: sub-12px micro-scroll crossing a row boundary (y=820 -> y=829) preserves exact native geometry & updates bottom boundary and v', async () => {
            const scenario = buildBackground500UnreadScenario({
                sessionId: 'sess_s6',
                initialMessageCount: 100,
                wasAtBottomAtLeave: false,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s6',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 100,
            });

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { ref: listRef, store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // 100 rows * 84px:
            // At y=820, visibleBottom = 1420 -> row #17 ends at 17*84=1428, row #18 starts at 1428 -> bottom=#17, v=83
            const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 820,
                    viewportHeight: 600,
                    contentHeight: 8400,
                });
                sv.props.onScrollEndDrag({
                    nativeEvent: {
                        contentOffset: { x: 0, y: 820 },
                        layoutMeasurement: { width: 390, height: 600 },
                        contentSize: { width: 390, height: 8400 },
                        contentInset: { top: 0, bottom: 0 },
                    },
                });
                await flushMicrotasks(8);
            });
            expect(listRef.current!.getRuntimeMetrics().scrollY).toBe(820);
            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(17);
            expect(store.getSnapshot().unreadBelowCount).toBe(83);

            // Micro-scroll by +9px (< 12px render throttle!) to y=835 -> visibleBottom = 1435 > 1428 -> crosses into row #18!
            // Also verify intermediate +9px scroll (820 -> 829 -> 835) is NEVER reverted by a re-render!
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 829,
                    viewportHeight: 600,
                    contentHeight: 8400,
                });
                // Trigger an unrelated re-render (open/close minimap) while delta < 12px!
                const toggle = renderer.root.findByProps({ testID: 'chat-v2-minimap-toggle' });
                toggle.props.onPress();
                await flushMicrotasks(4);
            });
            // Exact native scrollY MUST still be 829 (NOT reverted to 820 by render!)
            expect(listRef.current!.getRuntimeMetrics().scrollY).toBe(829);

            // End drag at y=830 (delta=10px < 12px from 820, visibleBottom=1430 crosses row #18 top=1428!)
            await act(async () => {
                sv.props.onScrollEndDrag({
                    nativeEvent: {
                        contentOffset: { x: 0, y: 830 },
                        layoutMeasurement: { width: 390, height: 600 },
                        contentSize: { width: 390, height: 8400 },
                        contentInset: { top: 0, bottom: 0 },
                    },
                });
                await flushMicrotasks(8);
            });

            expect(listRef.current!.getRuntimeMetrics().scrollY).toBe(830);
            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(18);
            expect(store.getSnapshot().unreadBelowCount).toBe(82);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('S7: hanging captureAnchor from windowEpoch 1 does NOT block loadOlderPage in new windowEpoch 2', async () => {
            const scenario = buildBackground500UnreadScenario({
                sessionId: 'sess_s7',
                initialMessageCount: 300,
                wasAtBottomAtLeave: true,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s7',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });
            const loadOlderSpy = vi.spyOn(store, 'loadOlderPage');

            // First captureAnchor hangs indefinitely; second captureAnchor resolves immediately
            let resolveStaleCapture!: (val: unknown) => void;
            mockCaptureAnchor
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            resolveStaleCapture = resolve;
                        }),
                )
                .mockImplementationOnce(async (itemId: string) => ({
                    found: true,
                    itemId,
                    contentY: 120,
                    viewportY: 0,
                    scrollY: 120,
                    effectiveTopInset: 0,
                }));

            const listRef = React.createRef<ChatListV2Ref>();
            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { ref: listRef, store }));
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // Start loadOlderPage in windowEpoch 1 -> hangs on captureAnchor
            let staleOlderPromise!: Promise<void>;
            await act(async () => {
                const btn = renderer.root.findByProps({ testID: 'chat-v2-load-older' });
                staleOlderPromise = btn.props.onPress();
                await flushMicrotasks(6);
            });

            // Jump to #120 -> advances windowEpoch to 2 (must revoke window 1 pagination lock immediately!)
            await act(async () => {
                await listRef.current!.jumpToMainSeq(120);
                await flushMicrotasks(10);
            });
            expect(store.getSnapshot().windowEpoch).toBe(2);

            // IMMEDIATELY trigger loadOlderPage in windowEpoch 2 WHILE window 1 capture is STILL hanging!
            await act(async () => {
                const btn2 = renderer.root.findByProps({ testID: 'chat-v2-load-older' });
                await btn2.props.onPress();
                await flushMicrotasks(12);
            });

            expect(loadOlderSpy).toHaveBeenCalledTimes(1);

            // Cleanly resolve stale capture afterward -> must remain a no-op
            await act(async () => {
                resolveStaleCapture({ found: true, itemId: 'm_bg_251', viewportY: 0 });
                await staleOlderPromise;
                await flushMicrotasks(6);
            });
            expect(loadOlderSpy).toHaveBeenCalledTimes(1);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });

        it('S8: live ephemeral tail height is accumulated into timeline geometry (without persisting as static row height) so downstream card visibility is exact', async () => {
            const scenario = buildStreamingLargeTurnScenario({
                sessionId: 'sess_s8',
                stepCount: 2,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-s8',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
            });
            const saveHeightSpy = vi.spyOn(store, 'saveRowHeight');

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(14);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            // Emit live ephemeral delta so independent tail renders BEFORE downstream pending approval card (#4)!
            await act(async () => {
                scenario.emitNextStreamDelta('streaming live tokens pushing downstream card');
                await flushMicrotasks(8);
            });

            // Verify downstream approval card exists after the process rows in timeline
            const snap = store.getSnapshot();
            const approvalIdx = snap.items.findIndex(
                (it) =>
                    it.kind === 'main' &&
                    it.row.itemType === 'card' &&
                    it.row.cardId === scenario.pendingApprovalCardId,
            );
            expect(approvalIdx).toBeGreaterThan(0);

            // Simulate the live ephemeral tail growing to 450px tall via its View onLayout!
            const ephemeralBox = renderer.root.findByProps({
                testID: `chat-v2-ephemeral-${scenario.activeTurnId}`,
            });
            saveHeightSpy.mockClear();
            await act(async () => {
                // Parent wrapper View carries onLayout
                ephemeralBox.parent!.props.onLayout({
                    nativeEvent: { layout: { height: 450 } },
                });
                await waitMs(80);
                await flushMicrotasks(8);
            });

            // Ephemeral tail height MUST NOT be persisted via saveRowHeight!
            expect(saveHeightSpy).not.toHaveBeenCalled();

            // Now scroll to y=0 with viewport=600px:
            // Items before approval card: user(84) + capsule(76) + previewCard(136) + 2 process steps(74+68) = 438px
            // PLUS 450px live ephemeral tail => approval card (#4) starts at y = 888px (> 600px viewport!)
            // Therefore approval card (#4) is pushed BELOW the fold -> bottomVisibleBoundary MUST be < 4!
            const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 0,
                    viewportHeight: 600,
                    contentHeight: 1400,
                });
                sv.props.onScrollEndDrag({
                    nativeEvent: {
                        contentOffset: { x: 0, y: 0 },
                        layoutMeasurement: { width: 390, height: 600 },
                        contentSize: { width: 390, height: 1400 },
                        contentInset: { top: 0, bottom: 0 },
                    },
                });
                await flushMicrotasks(10);
            });

            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBeLessThan(4);

            // Scroll down to y=420 (visibleBottom = 1020 > 888) -> approval card (#4) enters view!
            await act(async () => {
                sv.props.onScrollBeginDrag();
                fireScrollEvent(renderer, {
                    scrollY: 420,
                    viewportHeight: 600,
                    contentHeight: 1400,
                });
                sv.props.onScrollEndDrag({
                    nativeEvent: {
                        contentOffset: { x: 0, y: 420 },
                        layoutMeasurement: { width: 390, height: 600 },
                        contentSize: { width: 390, height: 1400 },
                        contentInset: { top: 0, bottom: 0 },
                    },
                });
                await flushMicrotasks(10);
            });

            expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(4);

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });
    });

    describe('Codex 6.3 R3 Final Closure Counterexamples (T1 ~ T3)', () => {
        it('T1: 60 rows shrinking 84px -> 83px (-1px/row) at native physical bottom (contentHeight=5074, scrollY=4236) persists #52/#60 + wasAtBottom=true and reopens Following', async () => {
            const scenario = buildBackground500UnreadScenario({
                sessionId: 'sess_t1_84_to_83',
                initialMessageCount: 60,
                wasAtBottomAtLeave: true,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();

            const store1 = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-t1',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 60,
            });

            let renderer1!: ReactTestRenderer;
            await act(async () => {
                renderer1 = create(
                    React.createElement(ChatListV2, {
                        store: store1,
                        composer: React.createElement('View'),
                        floatingComposer: true,
                    }),
                );
                await flushMicrotasks(14);
            });
            await act(async () => {
                fireScrollViewLayout(renderer1, { width: 390, height: 838 });
                await flushMicrotasks(6);
            });

            // Step 1: Measure all 60 rows at 84px first
            await act(async () => {
                for (let seq = 1; seq <= 60; seq++) {
                    const rowNode = renderer1.root.findByProps({ testID: `chat-row-m_bg_${seq}` });
                    rowNode.props.onLayout({ nativeEvent: { layout: { height: 84 } } });
                }
                await waitMs(50);
                await flushMicrotasks(8);
            });

            // Step 2: Shrink every row by EXACTLY 1px (84 -> 83px, cumulative -60px!)
            await act(async () => {
                for (let seq = 1; seq <= 60; seq++) {
                    const rowNode = renderer1.root.findByProps({ testID: `chat-row-m_bg_${seq}` });
                    rowNode.props.onLayout({ nativeEvent: { layout: { height: 83 } } });
                }
                await waitMs(50);
                await flushMicrotasks(8);
            });

            // Step 3: Native ScrollView reports true physical bottom: 60*83 + 94 = 5074, maxScrollY = 5074 - 838 = 4236
            const sv1 = renderer1.root.findByProps({ testID: 'chat-list-v2-scrollview' });
            await act(async () => {
                sv1.props.onScrollBeginDrag();
                fireScrollEvent(renderer1, {
                    scrollY: 4236,
                    viewportHeight: 838,
                    contentHeight: 5074,
                    contentInsetTop: 0,
                    contentInsetBottom: 0,
                });
                sv1.props.onScrollEndDrag({
                    nativeEvent: {
                        contentOffset: { x: 0, y: 4236 },
                        layoutMeasurement: { width: 390, height: 838 },
                        contentSize: { width: 390, height: 5074 },
                        contentInset: { top: 0, bottom: 0 },
                    },
                });
                await flushMicrotasks(10);
            });

            const snap1 = store1.getSnapshot();
            expect(snap1.readingState.mode).toBe('Following');
            expect(snap1.readingState.bottomVisibleBoundary.mainSeq).toBe(60);

            await act(async () => {
                renderer1.unmount();
                await flushMicrotasks(6);
            });
            store1.dispose();

            const persisted = await repo.getReadingPosition('acct-t1', scenario.sessionId);
            expect(persisted?.anchorMainSeq).toBe(52);
            expect(persisted?.lastBottomVisibleBoundary?.mainSeq).toBe(60);
            expect(persisted?.wasAtBottom).toBe(true);

            // Step 4: Reopen with +0 new messages -> MUST restore Following (v=0)!
            const store2 = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-t1',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 50,
            });
            let renderer2!: ReactTestRenderer;
            await act(async () => {
                renderer2 = create(
                    React.createElement(ChatListV2, {
                        store: store2,
                        composer: React.createElement('View'),
                        floatingComposer: true,
                    }),
                );
                await flushMicrotasks(16);
            });
            expect(store2.getSnapshot().readingState.mode).toBe('Following');
            expect(store2.getSnapshot().unreadBelowCount).toBe(0);

            await act(async () => {
                renderer2.unmount();
            });
            store2.dispose();
        });

        it('T2: late onAnchorSettled arriving AFTER scrollsToTop or user drag cancellation is strictly discarded and NEVER resurrects L3 [104..199] or 8736px top spacer', async () => {
            for (const cancelMode of ['scrollsToTop', 'userDrag'] as const) {
                const scenario = buildBackground500UnreadScenario({
                    sessionId: `sess_t2_${cancelMode}`,
                    initialMessageCount: 200,
                    wasAtBottomAtLeave: false,
                    preset: 'instant',
                    clock: new ImmediateVirtualClock(),
                });
                const repo = new InMemoryChatV2Repository();
                const store = new ChatListV2Store<MockDecodedPayload>({
                    accountKey: 'acct-t2',
                    sessionId: scenario.sessionId,
                    remote: scenario.remote,
                    repository: repo,
                    decrypt: decodeMockPayload,
                    pageSize: 200,
                    l2MaxRows: 250,
                });

                const listRef = React.createRef<ChatListV2Ref>();
                let renderer!: ReactTestRenderer;
                await act(async () => {
                    renderer = create(React.createElement(ChatListV2, { ref: listRef, store }));
                    await flushMicrotasks(12);
                });
                await act(async () => {
                    fireScrollViewLayout(renderer, { width: 390, height: 600 });
                    await flushMicrotasks(6);
                });

                // 1. Jump to #185 and capture the active transaction + native callback
                await act(async () => {
                    await listRef.current!.jumpToMainSeq(185);
                    await flushMicrotasks(10);
                });
                const tx = listRef.current!.getRuntimeMetrics().anchorTransaction!;
                expect(tx.itemId).toBe('m_bg_185');
                const capturedAnchorProps = anchorRenderHistory.at(-1)!;
                const staleSettleCallback = capturedAnchorProps.onAnchorSettled!;

                // 2. Cancel via status-bar scrollsToTop OR user drag to scrollY=0
                const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });
                await act(async () => {
                    if (cancelMode === 'scrollsToTop') {
                        capturedAnchorProps.onScrollsToTopChange!({
                            nativeEvent: { active: true, scrollY: 14000 },
                        });
                        fireScrollEvent(renderer, {
                            scrollY: 0,
                            viewportHeight: 600,
                            contentHeight: 16800,
                        });
                        capturedAnchorProps.onScrollsToTopChange!({
                            nativeEvent: { active: false, scrollY: 0 },
                        });
                    } else {
                        sv.props.onScrollBeginDrag();
                        fireScrollEvent(renderer, {
                            scrollY: 0,
                            viewportHeight: 600,
                            contentHeight: 16800,
                        });
                        sv.props.onScrollEndDrag({
                            nativeEvent: {
                                contentOffset: { x: 0, y: 0 },
                                layoutMeasurement: { width: 390, height: 600 },
                                contentSize: { width: 390, height: 16800 },
                                contentInset: { top: 0, bottom: 0 },
                            },
                        });
                    }
                    await waitMs(80);
                    await flushMicrotasks(10);
                });

                expect(listRef.current!.getRuntimeMetrics().mountStartIndex).toBe(0);
                expect(listRef.current!.getRuntimeMetrics().topSpacerHeight).toBe(0);
                expect(listRef.current!.getRuntimeMetrics().anchorTransaction).toBeNull();
                expect(store.getSnapshot().readingState.anchorMainSeq).toBe(1);

                // 3. Fire the LATE onAnchorSettled for cancelled #185 (diagnostics returns scrollY=0)
                await act(async () => {
                    staleSettleCallback({
                        nativeEvent: {
                            token: tx.token,
                            reason: 'jump',
                            itemId: 'm_bg_185',
                            windowEpoch: tx.windowEpoch,
                            targetViewportY: 0,
                            actualViewportY: 0,
                            errorPx: 0,
                            layoutPasses: 3,
                        },
                    });
                    await waitMs(60);
                    await flushMicrotasks(10);
                });

                // L3 MUST STILL cover the first screen [0..N] with 0 top spacer — NEVER resurrect [104..199] / 8736px!
                const afterMetrics = listRef.current!.getRuntimeMetrics();
                expect(afterMetrics.mountStartIndex).toBe(0);
                expect(afterMetrics.topSpacerHeight).toBe(0);
                expect(afterMetrics.anchorTransaction).toBeNull();
                expect(store.getSnapshot().readingState.anchorMainSeq).toBe(1);
                expect(store.getSnapshot().readingState.bottomVisibleBoundary.mainSeq).toBe(8);

                await act(async () => {
                    renderer.unmount();
                });
                store.dispose();
            }
        });

        it('T3: downstream card #5 appended via real remote.sendCommand(UpsertMainCard) after live ephemeral tail is NOT prematurely marked read when viewport lies inside the ephemeral tail', async () => {
            const scenario = buildStreamingLargeTurnScenario({
                sessionId: 'sess_t3_ephemeral_card5',
                stepCount: 10,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const store = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-t3',
                sessionId: scenario.sessionId,
                remote: scenario.remote,
                repository: repo,
                decrypt: decodeMockPayload,
                pageSize: 40,
            });
            const saveHeightSpy = vi.spyOn(store, 'saveRowHeight');

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(React.createElement(ChatListV2, { store }));
                await flushMicrotasks(16);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 240 });
                await flushMicrotasks(6);
            });

            // 1. Append a REAL downstream card #5 via remote.sendCommand(UpsertMainCard) AFTER all 10 process steps
            let receipt!: CommandReceipt;
            await act(async () => {
                receipt = await scenario.remote.sendCommand({
                    sessionId: scenario.sessionId,
                    operationId: 'op_t3_card_5',
                    issuedAt: Date.now(),
                    domain: 'producer',
                    type: 'UpsertMainCard',
                    turnId: scenario.activeTurnId,
                    producerEpoch: 1,
                    cardId: 'card_t3_downstream_5',
                    mainId: 'm_t3_card_5',
                    cardState: 'pending',
                    landmark: 'question',
                    blocksTurnForInput: true,
                    previewCiphertext: 'preview:downstream card #5',
                    content: encodeMockPayload({
                        kind: 'approval_card',
                        title: 'Downstream Approval Card #5',
                        text: 'Must remain unread while viewport stays inside live ephemeral tail.',
                    }),
                });
                await store.reconnectAndReconcile();
                scenario.emitNextStreamDelta(
                    'live streaming block occupying [tailStart, tailStart+450)',
                );
                await flushMicrotasks(12);
            });
            expect(receipt.status).toBe('applied');

            // Verify real projection order: last process step (host of live tail) comes BEFORE card #5!
            const snap = store.getSnapshot();
            const lastProcIdx = snap.items.reduce(
                (acc, it, idx) =>
                    it.kind === 'process' && it.turnId === scenario.activeTurnId ? idx : acc,
                -1,
            );
            const card5Idx = snap.items.findIndex(
                (it) =>
                    it.kind === 'main' &&
                    it.row.itemType === 'card' &&
                    it.row.cardId === 'card_t3_downstream_5',
            );
            expect(lastProcIdx).toBeGreaterThan(-1);
            expect(card5Idx).toBe(lastProcIdx + 1);
            expect(snap.items[card5Idx].kind === 'main' && snap.items[card5Idx].row.mainSeq).toBe(5);

            // 2. Measure the live ephemeral tail to 450px tall via its onLayout (MUST NOT persist!)
            const ephemeralBox = renderer.root.findByProps({
                testID: `chat-v2-ephemeral-${scenario.activeTurnId}`,
            });
            saveHeightSpy.mockClear();
            await act(async () => {
                ephemeralBox.parent!.props.onLayout({
                    nativeEvent: { layout: { height: 450 } },
                });
                await waitMs(60);
                await flushMicrotasks(8);
            });
            expect(saveHeightSpy).not.toHaveBeenCalled();

            // Compute exact baseline geometry of all projected items (with 450px trailing ephemeral tail on lastProcIdx)
            const baselineMetrics = computeTimelineLayouts(snap.items, new Map());
            const tailStartY = baselineMetrics.layouts[lastProcIdx].bottom;
            const card5TopY = tailStartY + 450;
            const totalContentHeight = baselineMetrics.totalHeight + 450;
            const sv = renderer.root.findByProps({ testID: 'chat-list-v2-scrollview' });

            const scrollToAndMeasure = async (scrollY: number) => {
                await act(async () => {
                    sv.props.onScrollBeginDrag();
                    fireScrollEvent(renderer, {
                        scrollY,
                        viewportHeight: 240,
                        contentHeight: totalContentHeight,
                    });
                    sv.props.onScrollEndDrag({
                        nativeEvent: {
                            contentOffset: { x: 0, y: scrollY },
                            layoutMeasurement: { width: 390, height: 240 },
                            contentSize: { width: 390, height: totalContentHeight },
                            contentInset: { top: 0, bottom: 0 },
                        },
                    });
                    await flushMicrotasks(8);
                });
                const s = store.getSnapshot();
                return {
                    bottomSeq: s.readingState.bottomVisibleBoundary.mainSeq,
                    unread: s.unreadBelowCount,
                };
            };

            // Viewport 1: [tailStartY - 20, tailStartY + 220] -> straddles host row & live tail -> #4 / v=1
            expect(await scrollToAndMeasure(tailStartY - 20)).toEqual({ bottomSeq: 4, unread: 1 });
            // Viewport 2: [tailStartY + 20, tailStartY + 260] -> completely inside live tail -> MUST stay #4 / v=1!
            expect(await scrollToAndMeasure(tailStartY + 20)).toEqual({ bottomSeq: 4, unread: 1 });
            // Viewport 3: [tailStartY + 100, tailStartY + 340] -> completely inside live tail -> MUST stay #4 / v=1!
            expect(await scrollToAndMeasure(tailStartY + 100)).toEqual({ bottomSeq: 4, unread: 1 });
            // Viewport 4: [card5TopY - 220, card5TopY + 20] -> card #5 enters viewport -> advances to #5 / v=0!
            expect(await scrollToAndMeasure(card5TopY - 220)).toEqual({ bottomSeq: 5, unread: 0 });

            await act(async () => {
                renderer.unmount();
            });
            store.dispose();
        });
    });

    describe('Core Integration & Lifecycle Contracts', () => {
        it('binds explicit dockId to KeyboardDock, preserves capturedEpoch on decrypt/saveRowHeight, and cleanly detaches on rapid session switch', async () => {
            const sc1 = buildLong2000MainScenario({
                sessionId: 'sess_dock_a',
                targetMainCount: 40,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const sc2 = buildLong2000MainScenario({
                sessionId: 'sess_dock_b',
                targetMainCount: 40,
                preset: 'instant',
                clock: new ImmediateVirtualClock(),
            });
            const repo = new InMemoryChatV2Repository();
            const storeA = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-core',
                sessionId: sc1.sessionId,
                remote: sc1.remote,
                repository: repo,
                decrypt: decodeMockPayload,
            });
            const storeB = new ChatListV2Store<MockDecodedPayload>({
                accountKey: 'acct-core',
                sessionId: sc2.sessionId,
                remote: sc2.remote,
                repository: repo,
                decrypt: decodeMockPayload,
            });
            const decryptSpy = vi.spyOn(storeA, 'decryptMainRow');

            let renderer!: ReactTestRenderer;
            await act(async () => {
                renderer = create(
                    React.createElement(ChatListV2, {
                        store: storeA,
                        composer: React.createElement('View'),
                    }),
                );
                await flushMicrotasks(12);
            });
            await act(async () => {
                fireScrollViewLayout(renderer, { width: 390, height: 600 });
                await flushMicrotasks(6);
            });

            const dockA = dockRenderHistory.at(-1)?.scrollViewId;
            expect(dockA).toContain('sess_dock_a');
            expect(anchorRenderHistory.at(-1)?.dockId).toBe(dockA);
            for (const call of decryptSpy.mock.calls) {
                expect(call[1]).toBe(storeA.getSnapshot().cacheEpoch);
            }

            // Switch to Store B
            await act(async () => {
                renderer.update(
                    React.createElement(ChatListV2, {
                        store: storeB,
                        composer: React.createElement('View'),
                    }),
                );
                await flushMicrotasks(12);
            });
            const dockB = dockRenderHistory.at(-1)?.scrollViewId;
            expect(dockB).toContain('sess_dock_b');
            expect(dockB).not.toBe(dockA);
            expect(storeA.getSnapshot().isOpen).toBe(false);
            expect(storeB.getSnapshot().isOpen).toBe(true);
            expect(mockClearAnchor).toHaveBeenCalled();

            await act(async () => {
                await storeB.sendUserMessage({
                    operationId: 'op_core_send',
                    localId: 'loc_core_send',
                    content: encodeMockPayload({ kind: 'markdown', text: 'hello b' }),
                });
                renderer.unmount();
            });
            storeA.dispose();
            storeB.dispose();
        });
    });
});
