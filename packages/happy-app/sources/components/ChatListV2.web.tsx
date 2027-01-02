import * as React from 'react';
import {
    type LayoutModel,
    type ViewportState,
    minimumCanvasHeightPx,
    nextViewportState,
    pickCompensationAnchor,
    sameKeys,
} from '@/components/chatListVirtualModel';
import {
    CHAT_SCROLLBAR_HIDE_CLASS,
    ensureChatListWebStyles,
} from '@/components/chatListWebStyles';
import {
    type ChatListV2Snapshot,
    type ChatListV2Store,
    type MainSeq,
    type ProjectedTimelineItem,
    type ReadingMode,
    type SessionMainMessageV2,
    decodeMockPayload,
    encodeMockPayload,
    formatRowHeightCacheKey,
} from '@/sync/chatV2';
import {
    type AnchorAlignmentMode,
    CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX,
    CHAT_V2_WEB_DEFAULT_ESTIMATE_PX,
    CHAT_V2_WEB_OVERSCAN_ROWS,
    type PagingDirection,
    buildV2LayoutModel,
    buildWebRowHeightKey,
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
    isJumpToBottomHintActive,
    pickPagingDirection,
    pruneVersionedHeightCaches,
    resolveEphemeralHostMap,
    resolveRestoreAlignmentPlan,
    shouldTriggerNewerPage,
    shouldTriggerOlderPage,
} from '@/components/chatV2/chatV2WebAdapter';
import {
    type CardActionResult,
    ChatListV2WebRow,
} from '@/components/chatV2/ChatListV2WebRow';
import { ChatListV2WebMinimap } from '@/components/chatV2/ChatListV2WebMinimap';

export interface ChatListV2WebProps {
    store: ChatListV2Store<any>;
    /** Top overlay inset in CSS px (e.g. floating header height). Defaults to 0. */
    headerInsetPx?: number;
    /** Whether to display the integrated deferred minimap rail on the right. Defaults to true. */
    showMinimap?: boolean;
    /** Dark theme toggle. Defaults to false. */
    isDark?: boolean;
    /** Optional footer element rendered at the visual bottom below the canvas. */
    footer?: React.ReactNode;
    /** Optional empty-state element rendered when there are 0 items. */
    emptyComponent?: React.ReactNode;
    /** Optional custom card responder; defaults to calling `store.respondCard(...)`. */
    onRespondCard?: (
        row: SessionMainMessageV2,
        decision: 'resolved' | 'rejected',
        answerText?: string,
    ) => Promise<CardActionResult> | CardActionResult | void;
    /** Optional diagnostic callback invoked whenever scroll/viewport geometry updates. */
    onDebugMetrics?: (metrics: ChatListV2WebDebugMetrics) => void;
}

export interface ChatListV2WebDebugMetrics {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    distanceFromBottomPx: number;
    renderedStartIndex: number;
    renderedEndIndex: number;
    renderedCount: number;
    totalItems: number;
    measuredCount: number;
    overscrolling: boolean;
}

const INITIAL_VIEWPORT_HEIGHT_PX = 760;
const SCROLL_TO_BOTTOM_ANIMATION_MS = 240;
const BOTTOM_GLIDE_MAX_FRAME_MS = 32;
const SCROLL_TO_BOTTOM_ANIMATE_MAX_VIEWPORTS = 3;
const SCROLLBAR_FADE_IDLE_MS = 900;
const SCROLLBAR_MIN_THUMB_PX = 32;
const SCROLLBAR_TRACK_PAD_PX = 4;
const PAGING_RECHECK_MS = 220;
const VISIBILITY_THROTTLE_MS = 80;
const ANCHOR_TOP_SLACK_PX = 1;
const POSITION_ERROR_TOLERANCE_PX = 1.5;
const MAX_POSITION_SETTLE_FRAMES = 18;
const MAX_REFUSED_WRITE_CHECKS = 6;
const MAX_MEASURED_HEIGHT_ENTRIES = 1200;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

// Stable numeric identity per store instance for cross-session `uiGeneration` isolation (P0-5)
let nextStoreInstanceId = 1;
const storeInstanceIds = new WeakMap<ChatListV2Store<any>, number>();
function getStoreInstanceId(store: ChatListV2Store<any>): number {
    let id = storeInstanceIds.get(store);
    if (id == null) {
        id = nextStoreInstanceId++;
        storeInstanceIds.set(store, id);
    }
    return id;
}

function snapToDevicePixels(px: number): number {
    const scale =
        typeof window !== 'undefined' && window.devicePixelRatio > 0
            ? window.devicePixelRatio
            : 1;
    return Math.round(px * scale) / scale;
}

function measureElementHeightPx(el: HTMLElement): number {
    return snapToDevicePixels(el.getBoundingClientRect().height);
}

function scrollToBottomProgress(elapsedMs: number): { progress: number; eased: number } {
    const progress = Math.min(1, Math.max(0, elapsedMs / SCROLL_TO_BOTTOM_ANIMATION_MS));
    return { progress, eased: 1 - (1 - progress) ** 3 };
}

const scrollerStyle: React.CSSProperties = {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 0,
    overflowY: 'auto',
    overflowX: 'hidden',
    display: 'flex',
    flexDirection: 'column-reverse',
    overflowAnchor: 'none',
    scrollBehavior: 'auto',
    scrollbarWidth: 'none',
};

const contentColumnStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'flex-end',
    minHeight: '100%',
    flexShrink: 0,
};

const windowColumnStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    position: 'relative',
};

interface PositioningTransaction {
    token: string;
    kind: 'restore' | 'jump';
    targetKey: string;
    targetMainId: string | null;
    targetMainSeq: number;
    targetViewportY: number;
    alignMode: AnchorAlignmentMode;
    cacheEpoch: number;
    windowEpoch: number;
    visitEpoch: number;
    uiGeneration: number;
    stableFrames: number;
    totalChecks: number;
    lastAppliedDistancePx: number | null;
}

interface PendingRefusedWrite {
    requestedPx: number;
    lastScrollHeightPx: number;
    checks: number;
    uiGeneration: number;
}

interface PendingJumpBottomOwner {
    navGen: number;
    windowEpoch: number;
}

export const ChatListV2 = React.memo((props: ChatListV2WebProps) => {
    const {
        store,
        headerInsetPx = 0,
        showMinimap = true,
        isDark = false,
        footer,
        emptyComponent,
        onRespondCard,
        onDebugMetrics,
    } = props;

    ensureChatListWebStyles();

    // React 19 external store subscription
    const snapshot: ChatListV2Snapshot = React.useSyncExternalStore(
        store.subscribe,
        store.getSnapshot,
        store.getSnapshot,
    );

    const snapshotRef = React.useRef(snapshot);
    snapshotRef.current = snapshot;

    const storeRef = React.useRef(store);
    storeRef.current = store;

    const onDebugMetricsRef = React.useRef(onDebugMetrics);
    onDebugMetricsRef.current = onDebugMetrics;

    // ========================================================================
    // P0-5: Component-Level `uiGeneration` Isolation
    // Bound strictly to (storeInstanceId, accountKey, sessionId, cacheEpoch, visitEpoch)
    // ========================================================================
    const sessionScopeKey = `${getStoreInstanceId(store)}::${snapshot.accountKey}::${snapshot.sessionId}::${snapshot.cacheEpoch}::${snapshot.visitEpoch}`;
    const sessionScopeKeyRef = React.useRef(sessionScopeKey);
    const uiGenerationRef = React.useRef(1);
    const mountedRef = React.useRef(true);

    const isGenerationValid = React.useCallback(
        (capturedGen: number, expected?: { cacheEpoch?: number; windowEpoch?: number; visitEpoch?: number }) => {
            if (!mountedRef.current) return false;
            if (capturedGen !== uiGenerationRef.current) return false;
            const snap = snapshotRef.current;
            if (expected?.cacheEpoch !== undefined && snap.cacheEpoch !== expected.cacheEpoch) {
                return false;
            }
            if (expected?.windowEpoch !== undefined && snap.windowEpoch !== expected.windowEpoch) {
                return false;
            }
            if (expected?.visitEpoch !== undefined && snap.visitEpoch !== expected.visitEpoch) {
                return false;
            }
            return true;
        },
        [],
    );

    // DOM refs
    const scrollerElRef = React.useRef<HTMLDivElement | null>(null);
    const footerElRef = React.useRef<HTMLDivElement | null>(null);
    const proxyElRef = React.useRef<HTMLDivElement | null>(null);
    const proxyThumbElRef = React.useRef<HTMLDivElement | null>(null);

    const scrollerClientHeightRef = React.useRef<number>(0);
    const scrollerClientWidthRef = React.useRef<number>(800);
    const footerHeightRef = React.useRef<number>(0);
    const [footerHeightPx, setFooterHeightPx] = React.useState(0);
    const [effectiveWidthPx, setEffectiveWidthPx] = React.useState(800);
    const [scrollerVisibleHeight, setScrollerVisibleHeight] = React.useState(0);

    // Safe reverse scroll controller with Safari overscroll protection (P1-6)
    const scrollControllerRef = React.useRef<ReturnType<
        typeof createSafeReverseScrollController
    > | null>(null);
    if (!scrollControllerRef.current) {
        scrollControllerRef.current = createSafeReverseScrollController({
            getElement: () => scrollerElRef.current,
        });
    }
    const scrollController = scrollControllerRef.current;

    // P1-5: Versioned in-memory row height map keyed by canonical `formatRowHeightCacheKey`
    const [measuredHeights, setMeasuredHeights] = React.useState<Record<string, number>>({});
    const measuredHeightsRef = React.useRef(measuredHeights);
    measuredHeightsRef.current = measuredHeights;

    const persistedSavedHeightsRef = React.useRef<Map<string, number>>(new Map());

    const layoutFilter = React.useMemo(
        () => createWebRowHeightLayoutFilter(effectiveWidthPx, 1),
        [effectiveWidthPx],
    );
    const layoutFilterRef = React.useRef(layoutFilter);
    layoutFilterRef.current = layoutFilter;
    const layoutSignature = React.useMemo(
        () => getWebLayoutSignature(layoutFilter),
        [layoutFilter],
    );
    const layoutSignatureRef = React.useRef(layoutSignature);
    layoutSignatureRef.current = layoutSignature;

    // Transient UI refs (all reset atomically whenever `sessionScopeKey` changes — P0-5)
    const prevLayoutRef = React.useRef<LayoutModel | null>(null);
    const prevWindowEpochRef = React.useRef<number>(snapshot.windowEpoch);
    const pagingWindowEpochRef = React.useRef<number>(snapshot.windowEpoch);
    const prevReadingModeRef = React.useRef<ReadingMode>(snapshot.readingState.mode);
    const lastAppliedTxTokenRef = React.useRef<string | null>(null);
    const lastConsumedJumpHintRef = React.useRef<number>(0);
    const activePositioningRef = React.useRef<PositioningTransaction | null>(null);
    const pendingRefusedWriteRef = React.useRef<PendingRefusedWrite | null>(null);
    const navigationGenerationRef = React.useRef<number>(1);
    const pendingJumpBottomOwnerRef = React.useRef<PendingJumpBottomOwner | null>(null);
    const lastTappedTurnKeyRef = React.useRef<string | null>(null);
    const lastUserInputAtRef = React.useRef<number>(0);
    const lastScrollDirectionRef = React.useRef<PagingDirection | null>(null);
    const lastScrollDistanceForDirRef = React.useRef<number>(0);
    const scrollerWasHiddenRef = React.useRef<boolean>(false);
    const lastVisibleRawRef = React.useRef<number>(0);
    const firstStableNotifiedGenRef = React.useRef<number>(-1);

    const advanceNavigationGeneration = React.useCallback((): number => {
        navigationGenerationRef.current += 1;
        return navigationGenerationRef.current;
    }, []);

    const scrollAnimFrameRef = React.useRef<number | null>(null);
    const anchorSettleRafRef = React.useRef<number | null>(null);
    const refusedWriteRafRef = React.useRef<number | null>(null);
    const firstStableRafRef = React.useRef<number | null>(null);
    const isAnimatingScrollRef = React.useRef<boolean>(false);

    const pagingRecheckTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const visibilityThrottleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingVisibilityUserInitRef = React.useRef<boolean>(false);
    const scrollbarHideTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const proxyDragRef = React.useRef<{ startClientY: number; startDistancePx: number } | null>(
        null,
    );

    // S1: Per-direction owner-token paging controller (cross-windowEpoch deadlock immune)
    const pagingOwnerRef = React.useRef(createPagingOwnerController());

    const rowElsByKeyRef = React.useRef<Map<string, HTMLDivElement>>(new Map());
    const keyByElementRef = React.useRef<WeakMap<Element, string>>(new WeakMap());
    const rowRefCallbacksRef = React.useRef<Map<string, (el: HTMLDivElement | null) => void>>(
        new Map(),
    );
    const rowResizeObserverRef = React.useRef<ResizeObserver | null>(null);
    const scrollerResizeObserverRef = React.useRef<ResizeObserver | null>(null);
    const footerResizeObserverRef = React.useRef<ResizeObserver | null>(null);
    const detachScrollerListenersRef = React.useRef<(() => void) | null>(null);

    const cancelAllAsyncUiWork = React.useCallback(() => {
        if (scrollAnimFrameRef.current != null) {
            window.cancelAnimationFrame(scrollAnimFrameRef.current);
            scrollAnimFrameRef.current = null;
        }
        if (anchorSettleRafRef.current != null) {
            window.cancelAnimationFrame(anchorSettleRafRef.current);
            anchorSettleRafRef.current = null;
        }
        if (refusedWriteRafRef.current != null) {
            window.cancelAnimationFrame(refusedWriteRafRef.current);
            refusedWriteRafRef.current = null;
        }
        if (firstStableRafRef.current != null) {
            window.cancelAnimationFrame(firstStableRafRef.current);
            firstStableRafRef.current = null;
        }
        if (pagingRecheckTimerRef.current != null) {
            clearTimeout(pagingRecheckTimerRef.current);
            pagingRecheckTimerRef.current = null;
        }
        if (visibilityThrottleTimerRef.current != null) {
            clearTimeout(visibilityThrottleTimerRef.current);
            visibilityThrottleTimerRef.current = null;
        }
        if (scrollbarHideTimerRef.current != null) {
            clearTimeout(scrollbarHideTimerRef.current);
            scrollbarHideTimerRef.current = null;
        }
        isAnimatingScrollRef.current = false;
        pendingVisibilityUserInitRef.current = false;
    }, []);

    // P0-5: Synchronously advance `uiGeneration` & `navigationGeneration` and wipe ALL transient state on scope change!
    if (sessionScopeKeyRef.current !== sessionScopeKey) {
        sessionScopeKeyRef.current = sessionScopeKey;
        uiGenerationRef.current += 1;
        navigationGenerationRef.current += 1;
        pendingJumpBottomOwnerRef.current = null;
        cancelAllAsyncUiWork();
        activePositioningRef.current = null;
        pendingRefusedWriteRef.current = null;
        lastAppliedTxTokenRef.current = null;
        lastConsumedJumpHintRef.current = 0;
        lastTappedTurnKeyRef.current = null;
        lastScrollDirectionRef.current = null;
        lastScrollDistanceForDirRef.current = 0;
        lastVisibleRawRef.current = 0;
        prevLayoutRef.current = null;
        prevWindowEpochRef.current = snapshot.windowEpoch;
        pagingWindowEpochRef.current = snapshot.windowEpoch;
        prevReadingModeRef.current = snapshot.readingState.mode;
        firstStableNotifiedGenRef.current = -1;
        pagingOwnerRef.current.invalidateAll();
        persistedSavedHeightsRef.current.clear();
        rowRefCallbacksRef.current.clear();
        scrollController.resetIntent();
        if (Object.keys(measuredHeightsRef.current).length > 0) {
            measuredHeightsRef.current = {};
            setMeasuredHeights({});
        }
    }

    // S1 & S2: Whenever `windowEpoch` advances within the same session (e.g. minimap jump or direct
    // `store.jumpToMainSeq`), immediately invalidate all stale paging owner tokens, cancel old-window
    // recheck timers, and supersede any pending `jumpToBottom` intent whose windowEpoch was overtaken!
    if (pagingWindowEpochRef.current !== snapshot.windowEpoch) {
        pagingWindowEpochRef.current = snapshot.windowEpoch;
        pagingOwnerRef.current.invalidateAll();
        if (pagingRecheckTimerRef.current != null) {
            clearTimeout(pagingRecheckTimerRef.current);
            pagingRecheckTimerRef.current = null;
        }
        const pendingJump = pendingJumpBottomOwnerRef.current;
        if (pendingJump && pendingJump.windowEpoch !== snapshot.windowEpoch) {
            navigationGenerationRef.current += 1;
            pendingJumpBottomOwnerRef.current = null;
        }
    }

    // Also reset exhausted paging flags whenever online status recovers
    const prevOnlineRef = React.useRef(snapshot.isOnline);
    if (prevOnlineRef.current !== snapshot.isOnline) {
        prevOnlineRef.current = snapshot.isOnline;
        if (snapshot.isOnline) {
            pagingOwnerRef.current.clearExhaustion(true);
        }
    }

    // P1-3: Single O(N) pass resolving live stream host vs historical tail banner
    const { liveHostKeyByTurn, staleBannerHostKeyByTurn } = React.useMemo(
        () =>
            resolveEphemeralHostMap({
                items: snapshot.items,
                expandedTurnIds: snapshot.expandedTurnIds,
                ephemeralSlotsByTurn: snapshot.ephemeralSlotsByTurn,
                processHasMoreNewerByTurn: snapshot.processHasMoreNewerByTurn,
            }),
        [
            snapshot.items,
            snapshot.expandedTurnIds,
            snapshot.ephemeralSlotsByTurn,
            snapshot.processHasMoreNewerByTurn,
        ],
    );

    const ephemeralLiveHostKeysRef = React.useRef<Set<string>>(new Set());
    ephemeralLiveHostKeysRef.current = new Set([
        ...liveHostKeyByTurn.values(),
        ...staleBannerHostKeyByTurn.values(),
    ]);

    // Pre-hydrate cached row heights from IndexedDB for current (sessionId, cacheEpoch, layoutFilter)
    React.useEffect(() => {
        const capturedGen = uiGenerationRef.current;
        const capturedEpoch = snapshot.cacheEpoch;
        const filter = layoutFilter;
        void store
            .getSessionRowHeights(filter)
            .then((heightMap) => {
                if (!isGenerationValid(capturedGen, { cacheEpoch: capturedEpoch })) return;
                if (heightMap.size === 0) return;
                const snapNow = snapshotRef.current;
                const updates: Record<string, number> = {};
                let changed = false;
                for (const item of snapNow.items) {
                    const keyObj = buildWebRowHeightKey(
                        item,
                        snapNow.accountKey,
                        snapNow.sessionId,
                        filter,
                    );
                    if (!keyObj) continue;
                    const fullKey = formatRowHeightCacheKey(keyObj);
                    const cachedH = heightMap.get(fullKey);
                    if (
                        cachedH != null &&
                        cachedH > 0 &&
                        measuredHeightsRef.current[fullKey] == null
                    ) {
                        updates[fullKey] = cachedH;
                        if (fullKey.endsWith(`:${layoutSignatureRef.current}`)) {
                            const persisted = persistedSavedHeightsRef.current;
                            persisted.set(fullKey, cachedH);
                            while (persisted.size > MAX_MEASURED_HEIGHT_ENTRIES) {
                                const oldest = persisted.keys().next().value;
                                if (oldest === undefined) break;
                                persisted.delete(oldest);
                            }
                        }
                        changed = true;
                    }
                }
                if (changed) {
                    setMeasuredHeights((prev) => ({ ...updates, ...prev }));
                }
            })
            .catch(() => {});
    }, [store, snapshot.sessionId, snapshot.cacheEpoch, layoutFilter, isGenerationValid]);

    // Pure bottom-anchored virtual layout model (P1-5: versioned height lookup)
    const layout: LayoutModel = React.useMemo(
        () =>
            buildV2LayoutModel({
                items: snapshot.items,
                measuredHeightsByKey: measuredHeights,
                accountKey: snapshot.accountKey,
                sessionId: snapshot.sessionId,
                layoutFilter,
                defaultEstimatePx: CHAT_V2_WEB_DEFAULT_ESTIMATE_PX,
            }),
        [snapshot.items, measuredHeights, snapshot.accountKey, snapshot.sessionId, layoutFilter],
    );
    const layoutRef = React.useRef(layout);
    layoutRef.current = layout;

    const itemByKey = React.useMemo(() => {
        const map = new Map<string, ProjectedTimelineItem>();
        for (const item of snapshot.items) {
            map.set(item.key, item);
        }
        return map;
    }, [snapshot.items]);
    const itemByKeyRef = React.useRef(itemByKey);
    itemByKeyRef.current = itemByKey;

    // P1-5 & S4: Prune stale `rowRefCallbacksRef` AND apply identical 1200-entry budget + layout
    // version invalidation to BOTH `measuredHeightsRef` and `persistedSavedHeightsRef`!
    React.useEffect(() => {
        const activeKeys = new Set(snapshot.items.map((it) => it.key));
        for (const key of rowRefCallbacksRef.current.keys()) {
            if (!activeKeys.has(key) && !rowElsByKeyRef.current.has(key)) {
                rowRefCallbacksRef.current.delete(key);
            }
        }
        const activeVersioned = new Set<string>();
        for (const item of snapshot.items) {
            activeVersioned.add(
                getVersionedItemHeightKey(
                    item,
                    snapshot.accountKey,
                    snapshot.sessionId,
                    layoutFilter,
                ),
            );
        }
        const { nextMeasuredHeights, measuredChanged } = pruneVersionedHeightCaches({
            measuredHeights: measuredHeightsRef.current,
            persistedSavedHeights: persistedSavedHeightsRef.current,
            activeVersionedKeys: activeVersioned,
            currentLayoutSignature: layoutSignature,
            maxEntries: MAX_MEASURED_HEIGHT_ENTRIES,
        });
        if (measuredChanged) {
            measuredHeightsRef.current = nextMeasuredHeights;
            setMeasuredHeights(nextMeasuredHeights);
        }
    }, [snapshot.items, snapshot.accountKey, snapshot.sessionId, layoutFilter, layoutSignature]);

    const [viewport, setViewport] = React.useState<ViewportState>(() => {
        const initial: ViewportState = {
            distanceFromBottomPx: 0,
            renderedRange: { startIndex: 0, endIndex: 0 },
            keys: [],
            viewportHeightPx: INITIAL_VIEWPORT_HEIGHT_PX,
        };
        return nextViewportState({
            current: initial,
            layout,
            distanceFromBottomPx: 0,
            viewportHeightPx: INITIAL_VIEWPORT_HEIGHT_PX,
            overscanCount: CHAT_V2_WEB_OVERSCAN_ROWS,
        });
    });
    const viewportRef = React.useRef(viewport);
    viewportRef.current = viewport;

    const toModelDistance = (rawDistancePx: number): number =>
        Math.max(0, rawDistancePx - footerHeightRef.current);

    const toRawDistance = (modelDistancePx: number): number =>
        Math.max(0, modelDistancePx + footerHeightRef.current);

    const cancelScrollAnimation = React.useCallback(() => {
        if (scrollAnimFrameRef.current != null) {
            window.cancelAnimationFrame(scrollAnimFrameRef.current);
            scrollAnimFrameRef.current = null;
        }
        isAnimatingScrollRef.current = false;
    }, []);

    const cancelActivePositioning = React.useCallback(() => {
        activePositioningRef.current = null;
        if (anchorSettleRafRef.current != null) {
            window.cancelAnimationFrame(anchorSettleRafRef.current);
            anchorSettleRafRef.current = null;
        }
    }, []);

    // P1-6: Write scroll distance & track refused writes for `settleRefusedWrite`
    const writeScrollDistanceSafe = React.useCallback(
        (targetRawPx: number) => {
            const gen = uiGenerationRef.current;
            const res = scrollController.setDistancePx(targetRawPx);
            if (res.refused && scrollerElRef.current) {
                pendingRefusedWriteRef.current = {
                    requestedPx: res.requestedPx,
                    lastScrollHeightPx: scrollerElRef.current.scrollHeight,
                    checks: 0,
                    uiGeneration: gen,
                };
                scheduleVerifyRefusedWriteRef.current();
            } else {
                pendingRefusedWriteRef.current = null;
            }
            return res;
        },
        [scrollController],
    );

    const verifyRefusedWrite = React.useCallback(
        (fromObserver: boolean) => {
            const pending = pendingRefusedWriteRef.current;
            const scroller = scrollerElRef.current;
            if (!pending || !scroller) return;
            if (!isGenerationValid(pending.uiGeneration)) {
                pendingRefusedWriteRef.current = null;
                return;
            }
            if (scrollController.isOverscrolling()) return;
            const sameHeight = scroller.scrollHeight === pending.lastScrollHeightPx;
            pending.lastScrollHeightPx = scroller.scrollHeight;
            pending.checks += 1;
            const atRest = !fromObserver && sameHeight && pending.checks >= MAX_REFUSED_WRITE_CHECKS;
            const settledTarget = scrollController.settleRefusedWrite({
                requestedPx: pending.requestedPx,
                atRest,
            });
            if (settledTarget != null) {
                scrollController.setDistancePx(settledTarget);
                lastVisibleRawRef.current = settledTarget;
                pendingRefusedWriteRef.current = null;
                return;
            }
            if (pending.checks >= MAX_REFUSED_WRITE_CHECKS) {
                pendingRefusedWriteRef.current = null;
                return;
            }
            scheduleVerifyRefusedWriteRef.current();
        },
        [isGenerationValid, scrollController],
    );

    const scheduleVerifyRefusedWriteRef = React.useRef<() => void>(() => {});
    scheduleVerifyRefusedWriteRef.current = () => {
        if (refusedWriteRafRef.current != null) return;
        const capturedGen = uiGenerationRef.current;
        refusedWriteRafRef.current = window.requestAnimationFrame(() => {
            refusedWriteRafRef.current = null;
            if (!isGenerationValid(capturedGen)) return;
            verifyRefusedWrite(false);
        });
    };

    // ---- GPU Overlay Scrollbar Sync ----
    const syncOverlayScrollbar = React.useCallback(
        (showThumb: boolean) => {
            const scroller = scrollerElRef.current;
            const proxy = proxyElRef.current;
            const thumb = proxyThumbElRef.current;
            if (!scroller || !proxy || !thumb) return;
            const viewHeight = scrollerClientHeightRef.current || scroller.clientHeight;
            const scrollHeight = scroller.scrollHeight;
            const maxDistance = Math.max(0, scrollHeight - viewHeight);
            if (viewHeight <= 0 || maxDistance <= 1) {
                thumb.style.height = '0px';
                proxy.dataset.visible = 'false';
                return;
            }
            const trackHeight = Math.max(1, viewHeight - SCROLLBAR_TRACK_PAD_PX * 2);
            const thumbHeight = Math.max(
                SCROLLBAR_MIN_THUMB_PX,
                Math.min(trackHeight, (viewHeight / scrollHeight) * trackHeight),
            );
            const distFromBottom = scrollController.readDistancePx();
            const fractionFromTop = 1 - Math.min(1, Math.max(0, distFromBottom / maxDistance));
            const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
            const thumbY = SCROLLBAR_TRACK_PAD_PX + fractionFromTop * maxThumbTop;
            thumb.style.height = `${thumbHeight}px`;
            thumb.style.transform = `translate3d(0, ${thumbY}px, 0)`;

            if (showThumb) {
                proxy.dataset.visible = 'true';
                if (scrollbarHideTimerRef.current != null) {
                    clearTimeout(scrollbarHideTimerRef.current);
                }
                const capturedGen = uiGenerationRef.current;
                scrollbarHideTimerRef.current = setTimeout(() => {
                    scrollbarHideTimerRef.current = null;
                    if (!isGenerationValid(capturedGen)) return;
                    if (proxyElRef.current && !proxyDragRef.current) {
                        proxyElRef.current.dataset.visible = 'false';
                    }
                }, SCROLLBAR_FADE_IDLE_MS);
            }
        },
        [isGenerationValid, scrollController],
    );

    const emitDebugMetrics = React.useCallback(
        (overscrolling = false) => {
            const cb = onDebugMetricsRef.current;
            const scroller = scrollerElRef.current;
            if (!cb || !scroller) return;
            const vp = viewportRef.current;
            cb({
                scrollTop: scroller.scrollTop,
                scrollHeight: scroller.scrollHeight,
                clientHeight: scroller.clientHeight,
                distanceFromBottomPx: scrollController.readDistancePx(),
                renderedStartIndex: vp.renderedRange.startIndex,
                renderedEndIndex: vp.renderedRange.endIndex,
                renderedCount: Math.max(0, vp.renderedRange.endIndex - vp.renderedRange.startIndex),
                totalItems: snapshotRef.current.items.length,
                measuredCount: Object.keys(measuredHeightsRef.current).length,
                overscrolling,
            });
        },
        [scrollController],
    );

    const updateViewportWindow = React.useCallback((rawDistancePx: number, viewportHeightPx: number) => {
        if (viewportHeightPx <= 0) return;
        const prev = viewportRef.current;
        const next = nextViewportState({
            current: prev,
            layout: layoutRef.current,
            distanceFromBottomPx: toModelDistance(rawDistancePx),
            viewportHeightPx,
            overscanCount: CHAT_V2_WEB_OVERSCAN_ROWS,
        });
        if (next !== prev) {
            viewportRef.current = next;
            if (
                prev.viewportHeightPx !== next.viewportHeightPx ||
                prev.renderedRange.startIndex !== next.renderedRange.startIndex ||
                prev.renderedRange.endIndex !== next.renderedRange.endIndex ||
                !sameKeys(prev.keys, next.keys)
            ) {
                setViewport(next);
            }
        }
    }, []);

    // ========================================================================
    // P0-2 & P0-3 & P1-6: Real-DOM Viewport Visibility Sampling & Submission
    // ========================================================================
    const flushViewportVisibility = React.useCallback(
        (options: { userInitiated: boolean; forceCommitAfterSettle?: boolean }) => {
            const { userInitiated, forceCommitAfterSettle = false } = options;
            const scroller = scrollerElRef.current;
            const snap = snapshotRef.current;
            if (!mountedRef.current || !scroller || !snap.isOpen || snap.items.length === 0) return;
            const viewHeight = scroller.clientHeight;
            if (viewHeight <= 0) return;

            // P1-6: NEVER submit reading position or flip Following while Safari is rubber-banding!
            if (scrollController.isOverscrolling()) return;

            if (!userInitiated && !forceCommitAfterSettle) {
                if (snap.readingState.mode === 'RestoringFrozen') return;
                if (activePositioningRef.current != null) return;
                if (snap.isLoadingInitial || snap.isJumping) return;
            }
            if (forceCommitAfterSettle && snap.readingState.mode === 'RestoringFrozen') {
                return;
            }

            const rawDist = scrollController.readDistancePx();
            const modelDist = toModelDistance(rawDist);
            const isPhysicalAtBottom = rawDist <= CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX;

            // Primary: real DOM `getBoundingClientRect()` visibility oracle (P0-2)
            const scrollerRect = scroller.getBoundingClientRect();
            const rowRectsByKey = new Map<string, { top: number; bottom: number }>();
            if (scrollerRect.height > 0) {
                for (const [key, el] of rowElsByKeyRef.current.entries()) {
                    const r = el.getBoundingClientRect();
                    if (r.height > 0) {
                        rowRectsByKey.set(key, { top: r.top, bottom: r.bottom });
                    }
                }
            }

            const sample =
                (rowRectsByKey.size > 0
                    ? computeViewportVisibilityFromDomRects({
                          snapshot: snap,
                          scrollerTop: scrollerRect.top,
                          scrollerBottom: scrollerRect.bottom,
                          headerInsetPx,
                          rowRectsByKey,
                          isPhysicalAtBottom,
                          layoutSignature: layoutSignatureRef.current,
                          userInitiated,
                      })
                    : null) ??
                computeViewportVisibilitySample({
                    snapshot: snap,
                    layout: layoutRef.current,
                    distanceFromBottomPx: modelDist,
                    viewportHeightPx: viewHeight,
                    headerInsetPx,
                    isPhysicalAtBottom,
                    layoutSignature: layoutSignatureRef.current,
                    userInitiated,
                });

            if (!sample) return;
            void storeRef.current.updateViewportVisibility(sample).catch(() => {});
        },
        [headerInsetPx, scrollController],
    );

    const scheduleViewportVisibility = React.useCallback(
        (userInitiated: boolean) => {
            if (userInitiated) {
                pendingVisibilityUserInitRef.current = true;
            }
            if (visibilityThrottleTimerRef.current != null) return;
            const capturedGen = uiGenerationRef.current;
            visibilityThrottleTimerRef.current = setTimeout(() => {
                visibilityThrottleTimerRef.current = null;
                if (!isGenerationValid(capturedGen)) return;
                const wasUser = pendingVisibilityUserInitRef.current;
                pendingVisibilityUserInitRef.current = false;
                flushViewportVisibility({ userInitiated: wasUser });
            }, VISIBILITY_THROTTLE_MS);
        },
        [flushViewportVisibility, isGenerationValid],
    );

    const flushVisibilitySyncNow = React.useCallback(
        (userInitiated: boolean, forceCommitAfterSettle = false) => {
            if (visibilityThrottleTimerRef.current != null) {
                clearTimeout(visibilityThrottleTimerRef.current);
                visibilityThrottleTimerRef.current = null;
            }
            const wasUser = userInitiated || pendingVisibilityUserInitRef.current;
            pendingVisibilityUserInitRef.current = false;
            flushViewportVisibility({ userInitiated: wasUser, forceCommitAfterSettle });
        },
        [flushViewportVisibility],
    );

    // ========================================================================
    // P1-1 & S3: Real Visible + Positioned + Measured First Stable Frame Gate
    // ========================================================================
    const remeasureMountedVisibleRowsRef = React.useRef<() => boolean>(() => false);
    const tryNotifyFirstStableFrameRef = React.useRef<() => void>(() => {});
    const scheduleFirstStableFrameCheck = React.useCallback(() => {
        if (firstStableRafRef.current != null) return;
        const capturedGen = uiGenerationRef.current;
        const capturedEpoch = snapshotRef.current.cacheEpoch;
        const capturedVisit = snapshotRef.current.visitEpoch;

        firstStableRafRef.current = window.requestAnimationFrame(() => {
            firstStableRafRef.current = null;
            if (!isGenerationValid(capturedGen, { cacheEpoch: capturedEpoch, visitEpoch: capturedVisit })) {
                return;
            }
            const snap = snapshotRef.current;
            const scroller = scrollerElRef.current;
            if (
                !snap.isOpen ||
                snap.isLoadingInitial ||
                snap.items.length === 0 ||
                snap.firstStableFrameNotified ||
                firstStableNotifiedGenRef.current === capturedGen
            ) {
                return;
            }
            // P1-1: Hidden container (`clientHeight === 0` or rect height === 0) MUST NOT notify!
            if (!scroller) return;
            const rect = scroller.getBoundingClientRect();
            if (
                scroller.clientHeight <= 0 ||
                scroller.clientWidth <= 0 ||
                rect.height <= 0 ||
                rect.width <= 0
            ) {
                return;
            }
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
                return;
            }
            // Wait until positioning transaction finishes settling
            if (activePositioningRef.current != null) return;

            // Require at least one mounted visible row to be measured under CURRENT layoutFilter
            const filter = layoutFilterRef.current;
            let hasMeasuredVisibleRow = false;
            for (const [key] of rowElsByKeyRef.current) {
                const it = itemByKeyRef.current.get(key);
                if (!it) continue;
                const vk = getVersionedItemHeightKey(it, snap.accountKey, snap.sessionId, filter);
                if (measuredHeightsRef.current[vk] != null) {
                    hasMeasuredVisibleRow = true;
                    break;
                }
            }
            // S3: If container is visibly rendered and rows are mounted, but ResizeObserver wrote
            // under a superseded width key (e.g. initial hidden->visible at 970px), actively
            // re-measure mounted visible rows now instead of stalling forever!
            if (!hasMeasuredVisibleRow) {
                if (rowElsByKeyRef.current.size > 0) {
                    remeasureMountedVisibleRowsRef.current();
                }
                return;
            }

            // Confirm one more stable frame before emitting
            firstStableRafRef.current = window.requestAnimationFrame(() => {
                firstStableRafRef.current = null;
                if (
                    !isGenerationValid(capturedGen, {
                        cacheEpoch: capturedEpoch,
                        visitEpoch: capturedVisit,
                    })
                ) {
                    return;
                }
                const s2 = snapshotRef.current;
                const sc2 = scrollerElRef.current;
                if (
                    !sc2 ||
                    sc2.clientHeight <= 0 ||
                    sc2.getBoundingClientRect().height <= 0 ||
                    activePositioningRef.current != null ||
                    !s2.isOpen ||
                    s2.firstStableFrameNotified ||
                    firstStableNotifiedGenRef.current === capturedGen
                ) {
                    return;
                }
                firstStableNotifiedGenRef.current = capturedGen;
                void storeRef.current.notifyFirstStableFrame().catch(() => {});
            });
        });
    }, [isGenerationValid]);
    tryNotifyFirstStableFrameRef.current = scheduleFirstStableFrameCheck;

    // ========================================================================
    // P0-2: Deterministic Positioning Transaction Settlement Loop
    // ========================================================================
    const applyPositioningDistance = React.useCallback(
        (targetLayout: LayoutModel, tx: PositioningTransaction): boolean => {
            const scroller = scrollerElRef.current;
            if (!scroller) return false;
            const viewHeight = scroller.clientHeight;
            if (viewHeight <= 0) return false;

            const resolved = computeDistanceForAnchorTransaction({
                layout: targetLayout,
                items: snapshotRef.current.items,
                transaction: {
                    token: tx.token,
                    reason: tx.kind,
                    itemId: tx.targetMainId ?? tx.targetKey,
                    targetViewportY: tx.targetViewportY,
                    windowEpoch: tx.windowEpoch,
                },
                readingAnchorMainSeq: tx.targetMainSeq,
                alignMode: tx.alignMode,
                targetMainIdOverride: tx.targetMainId,
                targetMainSeqOverride: tx.targetMainSeq,
                viewportHeightPx: viewHeight,
                headerInsetPx,
                maxExtraTopPx: headerInsetPx,
            });
            if (!resolved) return false;

            tx.targetKey = resolved.targetKey;
            const rawTarget = toRawDistance(resolved.distanceFromBottomPx);
            writeScrollDistanceSafe(rawTarget);
            tx.lastAppliedDistancePx = rawTarget;
            lastVisibleRawRef.current = rawTarget;
            updateViewportWindow(rawTarget, viewHeight);
            syncOverlayScrollbar(false);
            return true;
        },
        [headerInsetPx, syncOverlayScrollbar, updateViewportWindow, writeScrollDistanceSafe],
    );

    const schedulePositioningSettleRef = React.useRef<() => void>(() => {});
    const schedulePositioningSettle = React.useCallback(() => {
        if (anchorSettleRafRef.current != null) return;
        const active = activePositioningRef.current;
        if (!active) return;
        const capturedGen = active.uiGeneration;
        const capturedToken = active.token;

        anchorSettleRafRef.current = window.requestAnimationFrame(() => {
            anchorSettleRafRef.current = null;
            const tx = activePositioningRef.current;
            if (!tx || tx.token !== capturedToken) return;
            if (
                !isGenerationValid(capturedGen, {
                    cacheEpoch: tx.cacheEpoch,
                    windowEpoch: tx.windowEpoch,
                    visitEpoch: tx.visitEpoch,
                })
            ) {
                activePositioningRef.current = null;
                return;
            }
            const scroller = scrollerElRef.current;
            if (!scroller || scroller.clientHeight <= 0) {
                // Keep armed until container becomes visible
                return;
            }

            tx.totalChecks += 1;
            const snap = snapshotRef.current;
            const layoutNow = layoutRef.current;
            const prevDist = scrollController.readDistancePx();
            applyPositioningDistance(layoutNow, tx);
            const nextDist = scrollController.readDistancePx();

            const targetEl = rowElsByKeyRef.current.get(tx.targetKey);
            const targetItem = itemByKeyRef.current.get(tx.targetKey);
            const targetVersionedKey = targetItem
                ? getVersionedItemHeightKey(
                      targetItem,
                      snap.accountKey,
                      snap.sessionId,
                      layoutFilterRef.current,
                  )
                : null;
            const targetMeasured =
                targetVersionedKey != null && measuredHeightsRef.current[targetVersionedKey] != null;

            // Check real DOM geometry convergence for the target row
            let domErrorOk = Math.abs(nextDist - prevDist) <= POSITION_ERROR_TOLERANCE_PX;
            if (targetEl && domErrorOk) {
                const sRect = scroller.getBoundingClientRect();
                const rRect = targetEl.getBoundingClientRect();
                const effTop = sRect.top + headerInsetPx;
                if (tx.alignMode === 'top') {
                    // When scroll is clamped at min(0) or maxDistance, accept clamped landing
                    const maxDist = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                    const isClamped = nextDist <= 1 || nextDist >= maxDist - 1;
                    domErrorOk =
                        isClamped ||
                        Math.abs(rRect.top - effTop - tx.targetViewportY) <=
                            POSITION_ERROR_TOLERANCE_PX + 1;
                } else if (tx.alignMode === 'bottom') {
                    const maxDist = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                    const isClamped = nextDist <= 1 || nextDist >= maxDist - 1;
                    domErrorOk =
                        isClamped ||
                        Math.abs(rRect.bottom - sRect.bottom) <= POSITION_ERROR_TOLERANCE_PX + 1;
                }
            }

            if (targetEl && targetMeasured && domErrorOk) {
                tx.stableFrames += 1;
            } else {
                tx.stableFrames = 0;
            }

            if (tx.stableFrames >= 2 || tx.totalChecks >= MAX_POSITION_SETTLE_FRAMES) {
                activePositioningRef.current = null;
                // P0-2: Actively commit final REAL DOM visibility sample once positioning settles!
                flushVisibilitySyncNow(false, true);
                emitDebugMetrics(false);
                tryNotifyFirstStableFrameRef.current();
                return;
            }

            schedulePositioningSettleRef.current();
        });
    }, [
        applyPositioningDistance,
        emitDebugMetrics,
        flushVisibilitySyncNow,
        headerInsetPx,
        isGenerationValid,
        scrollController,
    ]);
    schedulePositioningSettleRef.current = schedulePositioningSettle;

    // ========================================================================
    // P0-3 & P0-4 & P1-6 & S1: Bounded Bidirectional Paging with Owner Tokens
    // ========================================================================
    const maybeTriggerPagingRef = React.useRef<(source: 'scroll' | 'wheel' | 'recheck' | 'effect') => void>(
        () => {},
    );

    const schedulePagingRecheck = React.useCallback(
        (delayMs: number, capturedGen: number, capturedWindowEpoch: number) => {
            if (pagingRecheckTimerRef.current != null) {
                clearTimeout(pagingRecheckTimerRef.current);
            }
            pagingRecheckTimerRef.current = setTimeout(() => {
                pagingRecheckTimerRef.current = null;
                if (!isGenerationValid(capturedGen, { windowEpoch: capturedWindowEpoch })) return;
                maybeTriggerPagingRef.current('recheck');
            }, delayMs);
        },
        [isGenerationValid],
    );

    const maybeTriggerPaging = React.useCallback(
        (source: 'scroll' | 'wheel' | 'recheck' | 'effect') => {
            const scroller = scrollerElRef.current;
            const snap = snapshotRef.current;
            if (!mountedRef.current || !scroller || !snap.isOpen || snap.isLoadingInitial) return;
            const viewHeight = scroller.clientHeight;
            if (viewHeight <= 0) return;

            // P0-4 & P1-6: Stop immediately when offline, resetting, positioning, or Safari overscrolling!
            if (!snap.isOnline || snap.resetState !== 'ready') return;
            if (activePositioningRef.current != null) return;
            if (scrollController.isOverscrolling()) return;

            const pagingOwner = pagingOwnerRef.current;

            // User interaction clears exhaustion backoff so manual scroll can always retry cleanly
            if (source === 'scroll' || source === 'wheel') {
                pagingOwner.clearExhaustion(false);
            }

            const rawDist = scrollController.readDistancePx();
            const modelDist = toModelDistance(rawDist);
            const totalHeightPx = layoutRef.current.totalHeightPx;

            const wantOlder =
                pagingOwner.canStart('older') &&
                shouldTriggerOlderPage({
                    distanceFromBottomPx: modelDist,
                    viewportHeightPx: viewHeight,
                    totalHeightPx,
                    hasMoreOlder: snap.hasMoreOlder,
                    isLoadingOlder: snap.isLoadingOlder,
                    isJumping: snap.isJumping,
                    isOnline: snap.isOnline,
                    resetState: snap.resetState,
                });

            const wantNewer =
                pagingOwner.canStart('newer') &&
                shouldTriggerNewerPage({
                    distanceFromBottomPx: modelDist,
                    hasMoreNewer: snap.hasMoreNewer,
                    isLoadingNewer: snap.isLoadingNewer,
                    isJumping: snap.isJumping,
                    isOnline: snap.isOnline,
                    resetState: snap.resetState,
                });

            const direction = pickPagingDirection({
                wantOlder,
                wantNewer,
                olderBlocked: pagingOwner.getState('older').exhaustedUntilUserAction,
                newerBlocked: pagingOwner.getState('newer').exhaustedUntilUserAction,
                preferredDirection: lastScrollDirectionRef.current,
            });
            if (!direction) return;

            // P0-3: Synchronously flush true current visible anchor BEFORE calling loadOlderPage/loadNewerPage!
            flushVisibilitySyncNow(source === 'scroll' || source === 'wheel');

            const capturedGen = uiGenerationRef.current;
            const capturedEpoch = snap.cacheEpoch;
            const capturedWindow = snap.windowEpoch;
            const capturedVisit = snap.visitEpoch;
            const prevFromSeq = snap.l2WindowBounds.fromSeq;
            const prevToSeq = snap.l2WindowBounds.toSeq;
            const prevCount = snap.l2MainRowCount;

            // S1: Acquire a unique per-direction owner token (never a bare boolean)
            const ownerToken = pagingOwner.acquire(direction);

            const loadPromise =
                direction === 'older'
                    ? storeRef.current.loadOlderPage()
                    : storeRef.current.loadNewerPage();

            void loadPromise
                .then((loaded) => {
                    if (
                        !isGenerationValid(capturedGen, {
                            cacheEpoch: capturedEpoch,
                            windowEpoch: capturedWindow,
                            visitEpoch: capturedVisit,
                        }) ||
                        !pagingOwner.isCurrentOwner(direction, ownerToken)
                    ) {
                        return;
                    }
                    const afterSnap = snapshotRef.current;
                    const windowProgressed =
                        loaded &&
                        (afterSnap.l2WindowBounds.fromSeq !== prevFromSeq ||
                            afterSnap.l2WindowBounds.toSeq !== prevToSeq ||
                            afterSnap.l2MainRowCount !== prevCount);

                    if (windowProgressed) {
                        pagingOwner.recordSuccessIfOwner(direction, ownerToken);
                        pagingOwner.release(direction, ownerToken);
                        // Only recheck when progress occurred and more remains in that direction
                        const stillMore =
                            direction === 'older'
                                ? afterSnap.hasMoreOlder
                                : afterSnap.hasMoreNewer;
                        if (stillMore && afterSnap.isOnline && afterSnap.resetState === 'ready') {
                            schedulePagingRecheck(PAGING_RECHECK_MS, capturedGen, capturedWindow);
                        }
                    } else {
                        // P0-4: No progress (e.g. returned false, already at edge, or store swallowed error) -> STOP auto-loop!
                        pagingOwner.markExhaustedIfOwner(direction, ownerToken);
                        pagingOwner.release(direction, ownerToken);
                    }
                })
                .catch(() => {
                    if (
                        !isGenerationValid(capturedGen, {
                            cacheEpoch: capturedEpoch,
                            windowEpoch: capturedWindow,
                            visitEpoch: capturedVisit,
                        }) ||
                        !pagingOwner.isCurrentOwner(direction, ownerToken)
                    ) {
                        return;
                    }
                    const afterSnap = snapshotRef.current;
                    if (!afterSnap.isOnline || afterSnap.resetState !== 'ready') {
                        pagingOwner.markExhaustedIfOwner(direction, ownerToken);
                        pagingOwner.release(direction, ownerToken);
                        return;
                    }
                    const failureCount = pagingOwner.recordFailureIfOwner(direction, ownerToken);
                    if (failureCount == null) {
                        pagingOwner.release(direction, ownerToken);
                        return;
                    }
                    const retryDelay = computePagingRetryDelayMs({
                        attempt: failureCount,
                    });
                    if (retryDelay == null) {
                        // Exceeded bounded retries -> stop automatic requests until user scrolls or reconnects!
                        pagingOwner.markExhaustedIfOwner(direction, ownerToken);
                        pagingOwner.release(direction, ownerToken);
                        return;
                    }
                    pagingOwner.release(direction, ownerToken);
                    schedulePagingRecheck(retryDelay, capturedGen, capturedWindow);
                })
                .finally(() => {
                    // S1: Strictly release ONLY by ownerToken; stale requests from a previous
                    // windowEpoch NEVER unlock a newer request and NEVER deadlock the new window!
                    pagingOwner.release(direction, ownerToken);
                });
        },
        [flushVisibilitySyncNow, isGenerationValid, schedulePagingRecheck, scrollController],
    );
    maybeTriggerPagingRef.current = maybeTriggerPaging;

    // ========================================================================
    // Synchronous Pre-Paint Layout Effect: P0-1 / P0-2 / P0-3 / P0-5
    // ========================================================================
    React.useLayoutEffect(() => {
        const scroller = scrollerElRef.current;
        const prevLayout = prevLayoutRef.current;
        const nextLayout = layout;
        prevLayoutRef.current = nextLayout;

        const snap = snapshot;
        const prevMode = prevReadingModeRef.current;
        prevReadingModeRef.current = snap.readingState.mode;
        const windowEpochChanged = prevWindowEpochRef.current !== snap.windowEpoch;
        prevWindowEpochRef.current = snap.windowEpoch;

        if (!scroller) return;
        const viewHeight = scroller.clientHeight;
        if (viewHeight <= 0) return;

        // P0-1: When `RestoringFrozen` resolves with NO new messages into `Following` at tail,
        // cancel any restore alignment and explicitly land at physical bottom (`scrollTop = 0`)!
        const transitionedToFollowingTail =
            prevMode !== 'Following' &&
            snap.readingState.mode === 'Following' &&
            snap.readingState.followLatest &&
            !snap.hasMoreNewer;

        if (transitionedToFollowingTail && !isAnimatingScrollRef.current) {
            cancelActivePositioning();
            if (snap.readingState.activeAnchorTransaction) {
                lastAppliedTxTokenRef.current = snap.readingState.activeAnchorTransaction.token;
            }
            writeScrollDistanceSafe(0);
            if (Math.abs(scroller.scrollTop) > 1) {
                scroller.scrollTop = -1;
                writeScrollDistanceSafe(0);
            }
            lastVisibleRawRef.current = 0;
            updateViewportWindow(0, viewHeight);
            syncOverlayScrollbar(false);
            flushVisibilitySyncNow(false, true);
            emitDebugMetrics(false);
            scheduleFirstStableFrameCheck();
            return;
        }

        // 1. Inspect AnchorTransaction: STRICTLY distinguish `restore`/`jump` vs `prepend`/`expand`/`collapse` (P0-3)!
        const tx = snap.readingState.activeAnchorTransaction;
        if (tx && tx.token !== lastAppliedTxTokenRef.current) {
            lastAppliedTxTokenRef.current = tx.token;

            if (tx.reason === 'restore' || tx.reason === 'jump') {
                // P0-1: Use `resolveRestoreAlignmentPlan` — NEVER mistake top anchor for bottom row!
                const plan = resolveRestoreAlignmentPlan({
                    transaction: tx,
                    readingState: snap.readingState,
                });
                const positioning: PositioningTransaction = {
                    token: tx.token,
                    kind: tx.reason,
                    targetKey: '',
                    targetMainId: plan.targetMainId,
                    targetMainSeq: plan.targetMainSeq,
                    targetViewportY: plan.targetViewportY,
                    alignMode: plan.alignMode,
                    cacheEpoch: snap.cacheEpoch,
                    windowEpoch: tx.windowEpoch,
                    visitEpoch: snap.visitEpoch,
                    uiGeneration: uiGenerationRef.current,
                    stableFrames: 0,
                    totalChecks: 0,
                    lastAppliedDistancePx: null,
                };
                if (applyPositioningDistance(nextLayout, positioning)) {
                    activePositioningRef.current = positioning;
                    schedulePositioningSettle();
                    emitDebugMetrics(false);
                    return;
                }
            }
            // Note: `tx.reason === 'prepend' | 'expand' | 'collapse'` deliberately falls through to
            // bottom-anchored reverse-coordinate compensation below (ZERO pull-back to old anchor!).
        }

        // 2. Honor `jumpToBottom()` atomic replacement hint ONLY for the matching current `windowEpoch` (S2)
        if (
            snap.lastJumpHint &&
            snap.lastJumpHint.issuedAt !== lastConsumedJumpHintRef.current &&
            snap.lastJumpHint.windowEpoch === snap.windowEpoch
        ) {
            lastConsumedJumpHintRef.current = snap.lastJumpHint.issuedAt;
            cancelActivePositioning();
            if (snap.lastJumpHint.mode === 'atomic_replace') {
                cancelScrollAnimation();
                writeScrollDistanceSafe(0);
                if (Math.abs(scroller.scrollTop) > 1) {
                    scroller.scrollTop = -1;
                    writeScrollDistanceSafe(0);
                }
                lastVisibleRawRef.current = 0;
                updateViewportWindow(0, viewHeight);
                syncOverlayScrollbar(false);
                flushVisibilitySyncNow(false, true);
                emitDebugMetrics(false);
                scheduleFirstStableFrameCheck();
                return;
            }
        }

        // 3. Re-assert ongoing restore/jump positioning transaction when rows arrive or heights update
        const activePos = activePositioningRef.current;
        if (activePos && activePos.windowEpoch === snap.windowEpoch) {
            applyPositioningDistance(nextLayout, activePos);
            schedulePositioningSettle();
            emitDebugMetrics(false);
            return;
        }

        // 4. Following mode at true tail (skip while Safari overscrolling — P1-6)
        const isFollowingTail =
            snap.readingState.mode === 'Following' &&
            snap.readingState.followLatest &&
            !snap.hasMoreNewer &&
            !isAnimatingScrollRef.current &&
            !scrollController.isOverscrolling();

        if (
            isFollowingTail &&
            (windowEpochChanged ||
                scrollController.readDistancePx() <= CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX)
        ) {
            writeScrollDistanceSafe(0);
            lastVisibleRawRef.current = 0;
            updateViewportWindow(0, viewHeight);
            syncOverlayScrollbar(false);
            emitDebugMetrics(false);
            scheduleFirstStableFrameCheck();
            return;
        }

        // 5. Entry-set changed (top prepend, bottom append when `hasMoreNewer`, L2 eviction, turn expand/collapse):
        //    Pure top prepend produces deltaPx === 0 in bottom-anchored space; bottom append / eviction compensates
        //    precisely by the real visible anchor's bottomOffset shift!
        if (prevLayout && !sameKeys(prevLayout.keys, nextLayout.keys)) {
            const currentRequestedRaw = scrollController.getRequestedDistancePx();
            const currentModelDist = toModelDistance(currentRequestedRaw);
            const filter = layoutFilterRef.current;
            const measuredByItemKey: Record<string, number> = {};
            for (const item of snap.items) {
                const vk = getVersionedItemHeightKey(item, snap.accountKey, snap.sessionId, filter);
                if (measuredHeightsRef.current[vk] != null) {
                    measuredByItemKey[item.key] = measuredHeightsRef.current[vk];
                }
            }
            const { deltaPx } = computeCompensationDeltaForEntrySetChange({
                previousLayout: prevLayout,
                nextLayout,
                distanceFromBottomPx: currentModelDist,
                viewportHeightPx: viewHeight,
                measuredHeightsByKey: measuredByItemKey,
                preferredAnchorKey: lastTappedTurnKeyRef.current,
            });
            lastTappedTurnKeyRef.current = null;
            const targetRaw = Math.max(0, currentRequestedRaw + deltaPx);
            if (deltaPx !== 0) {
                writeScrollDistanceSafe(targetRaw);
            }
            lastVisibleRawRef.current = targetRaw;
            updateViewportWindow(targetRaw, viewHeight);
            syncOverlayScrollbar(false);
            // P0-2: Resample real visibility after structural changes (expand/collapse/append)
            scheduleViewportVisibility(false);
            emitDebugMetrics(false);
            scheduleFirstStableFrameCheck();
            return;
        }

        const currentRaw = scrollController.readDistancePx();
        updateViewportWindow(currentRaw, viewHeight);
        syncOverlayScrollbar(false);
        emitDebugMetrics(false);
        scheduleFirstStableFrameCheck();
    }, [
        layout,
        snapshot,
        applyPositioningDistance,
        cancelActivePositioning,
        cancelScrollAnimation,
        emitDebugMetrics,
        flushVisibilitySyncNow,
        scheduleFirstStableFrameCheck,
        schedulePositioningSettle,
        scheduleViewportVisibility,
        scrollController,
        syncOverlayScrollbar,
        updateViewportWindow,
        writeScrollDistanceSafe,
    ]);

    // Trigger first stable frame evaluation when visibility height or initial loading state settles (P1-1)
    React.useEffect(() => {
        if (
            snapshot.isOpen &&
            !snapshot.isLoadingInitial &&
            snapshot.items.length > 0 &&
            !snapshot.firstStableFrameNotified &&
            scrollerVisibleHeight > 0
        ) {
            scheduleFirstStableFrameCheck();
        }
    }, [
        snapshot.isOpen,
        snapshot.isLoadingInitial,
        snapshot.items.length,
        snapshot.firstStableFrameNotified,
        scrollerVisibleHeight,
        scheduleFirstStableFrameCheck,
    ]);

    // Re-check paging when items/boundaries change (subject to bounded non-looping guards — P0-4)
    React.useEffect(() => {
        maybeTriggerPaging('effect');
    }, [
        snapshot.items.length,
        snapshot.hasMoreOlder,
        snapshot.hasMoreNewer,
        snapshot.isOnline,
        snapshot.resetState,
        maybeTriggerPaging,
    ]);

    // ========================================================================
    // Shared Row ResizeObserver Measurement Pipeline (P1-5 Versioned Cache + P0-2 Resample)
    // ========================================================================
    const applyMeasuredHeightsBatch = React.useCallback(
        (batch: Map<string, { element: HTMLElement; heightPx: number }>) => {
            const snap = snapshotRef.current;
            const capturedGen = uiGenerationRef.current;
            const capturedEpoch = snap.cacheEpoch;
            const filter = layoutFilterRef.current;
            const currentHeights = measuredHeightsRef.current;
            const layoutNow = layoutRef.current;
            const viewportNow = viewportRef.current;
            const scroller = scrollerElRef.current;
            const viewHeight = scroller?.clientHeight ?? 0;

            if (viewHeight <= 0) return;

            const isFollowingTail =
                snap.readingState.mode === 'Following' &&
                snap.readingState.followLatest &&
                !snap.hasMoreNewer &&
                !scrollController.isOverscrolling() &&
                scrollController.readDistancePx() <= CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX &&
                activePositioningRef.current == null;

            const viewportOwned = activePositioningRef.current != null;
            let absorptionLinePx = viewportNow.distanceFromBottomPx;
            let anchorIndex: number | null = null;

            if (!viewportOwned && !isFollowingTail) {
                const measuredByItemKey: Record<string, number> = {};
                for (const item of snap.items) {
                    const vk = getVersionedItemHeightKey(item, snap.accountKey, snap.sessionId, filter);
                    if (currentHeights[vk] != null) measuredByItemKey[item.key] = currentHeights[vk];
                }
                const anchorKey = pickCompensationAnchor({
                    previousLayout: layoutNow,
                    nextLayout: layoutNow,
                    distanceFromBottomPx: absorptionLinePx,
                    viewportHeightPx: Math.max(1, viewHeight),
                    measuredHeightsByKey: measuredByItemKey,
                    collapseEmptyRows: false,
                });
                anchorIndex =
                    anchorKey == null ? null : (layoutNow.indexByKey.get(anchorKey) ?? null);
                if (anchorIndex != null) {
                    absorptionLinePx = layoutNow.bottomOffsetsPx[anchorIndex] ?? absorptionLinePx;
                }
            }

            const anchorTopPx =
                anchorIndex == null
                    ? null
                    : (layoutNow.bottomOffsetsPx[anchorIndex] ?? 0) +
                      (layoutNow.heightsPx[anchorIndex] ?? 0);
            const anchorTopOnScreen =
                anchorTopPx == null ||
                anchorTopPx <=
                    viewportNow.distanceFromBottomPx +
                        Math.max(1, viewHeight) +
                        ANCHOR_TOP_SLACK_PX;

            let nextHeights = currentHeights;
            let heightDeltaPx = 0;
            const heightsToPersist: Array<{
                item: ProjectedTimelineItem;
                fullKey: string;
                heightPx: number;
            }> = [];

            for (const [key, { element, heightPx }] of batch) {
                if (rowElsByKeyRef.current.get(key) !== element) continue;
                const item = itemByKeyRef.current.get(key);
                if (!item) continue;
                const height = Math.max(1, heightPx);
                const versionedKey = getVersionedItemHeightKey(
                    item,
                    snap.accountKey,
                    snap.sessionId,
                    filter,
                );
                if (nextHeights[versionedKey] === height) continue;
                if (nextHeights === currentHeights) {
                    nextHeights = { ...currentHeights };
                }
                nextHeights[versionedKey] = height;

                // P1-5: NEVER persist height of a row currently hosting a live ephemeral streaming panel!
                if (!ephemeralLiveHostKeysRef.current.has(key)) {
                    heightsToPersist.push({ item, fullKey: versionedKey, heightPx: height });
                }

                const idx = layoutNow.indexByKey.get(key);
                if (idx == null) continue;
                const deltaVsLayout = height - (layoutNow.heightsPx[idx] ?? height);
                if (
                    deltaVsLayout !== 0 &&
                    !viewportOwned &&
                    !isFollowingTail &&
                    (layoutNow.bottomOffsetsPx[idx] ?? 0) <= absorptionLinePx &&
                    (idx !== anchorIndex || anchorTopOnScreen)
                ) {
                    heightDeltaPx += deltaVsLayout;
                }
            }

            if (nextHeights === currentHeights) {
                verifyRefusedWrite(true);
                return;
            }

            // P1-5 & S4: Mark persisted ONLY AFTER `saveRowHeight(...)` resolves `true` in same generation,
            // and keep `persistedSavedHeightsRef` strictly bounded to `MAX_MEASURED_HEIGHT_ENTRIES`!
            for (const { item, fullKey, heightPx } of heightsToPersist) {
                if (persistedSavedHeightsRef.current.get(fullKey) === heightPx) continue;
                const keyObj = buildWebRowHeightKey(item, snap.accountKey, snap.sessionId, filter);
                if (!keyObj) continue;
                void storeRef.current
                    .saveRowHeight(keyObj, heightPx, capturedEpoch)
                    .then((saved) => {
                        if (saved && isGenerationValid(capturedGen, { cacheEpoch: capturedEpoch })) {
                            const persisted = persistedSavedHeightsRef.current;
                            if (fullKey.endsWith(`:${layoutSignatureRef.current}`)) {
                                persisted.set(fullKey, heightPx);
                                while (persisted.size > MAX_MEASURED_HEIGHT_ENTRIES) {
                                    const oldest = persisted.keys().next().value;
                                    if (oldest === undefined) break;
                                    persisted.delete(oldest);
                                }
                            }
                        }
                    })
                    .catch(() => {});
            }

            const nextLayout = buildV2LayoutModel({
                items: snap.items,
                measuredHeightsByKey: nextHeights,
                accountKey: snap.accountKey,
                sessionId: snap.sessionId,
                layoutFilter: filter,
                defaultEstimatePx: CHAT_V2_WEB_DEFAULT_ESTIMATE_PX,
            });

            if (activePositioningRef.current != null) {
                applyPositioningDistance(nextLayout, activePositioningRef.current);
                schedulePositioningSettle();
            } else if (!isFollowingTail && heightDeltaPx !== 0 && !scrollController.isOverscrolling()) {
                const wantedRaw = Math.max(
                    0,
                    scrollController.getRequestedDistancePx() + heightDeltaPx,
                );
                writeScrollDistanceSafe(wantedRaw);
                lastVisibleRawRef.current = wantedRaw;
            } else if (isFollowingTail) {
                writeScrollDistanceSafe(0);
                lastVisibleRawRef.current = 0;
            }

            measuredHeightsRef.current = nextHeights;
            setMeasuredHeights(nextHeights);
            verifyRefusedWrite(true);
            scheduleFirstStableFrameCheck();
            if (activePositioningRef.current == null) {
                scheduleViewportVisibility(false);
            }
        },
        [
            applyPositioningDistance,
            isGenerationValid,
            scheduleFirstStableFrameCheck,
            schedulePositioningSettle,
            scheduleViewportVisibility,
            scrollController,
            verifyRefusedWrite,
            writeScrollDistanceSafe,
        ],
    );
    const applyMeasuredHeightsBatchRef = React.useRef(applyMeasuredHeightsBatch);
    applyMeasuredHeightsBatchRef.current = applyMeasuredHeightsBatch;

    const ensureRowResizeObserver = React.useCallback(() => {
        if (rowResizeObserverRef.current || typeof ResizeObserver === 'undefined') {
            return rowResizeObserverRef.current;
        }
        const observer = new ResizeObserver((entries) => {
            const batch = new Map<string, { element: HTMLElement; heightPx: number }>();
            for (const entry of entries) {
                const key = keyByElementRef.current.get(entry.target);
                if (!key) continue;
                const el = entry.target as HTMLElement;
                const boxPx = entry.borderBoxSize?.[0]?.blockSize;
                const heightPx =
                    boxPx != null ? snapToDevicePixels(boxPx) : measureElementHeightPx(el);
                if (heightPx > 0) {
                    batch.set(key, { element: el, heightPx });
                }
            }
            if (batch.size > 0) {
                applyMeasuredHeightsBatchRef.current(batch);
            }
        });
        rowResizeObserverRef.current = observer;
        return observer;
    }, []);

    const getRowRefCallback = React.useCallback(
        (rowKey: string) => {
            let cb = rowRefCallbacksRef.current.get(rowKey);
            if (!cb) {
                cb = (el: HTMLDivElement | null) => {
                    const prev = rowElsByKeyRef.current.get(rowKey);
                    if (el) {
                        if (prev !== el) {
                            if (prev) {
                                rowResizeObserverRef.current?.unobserve(prev);
                                keyByElementRef.current.delete(prev);
                            }
                            rowElsByKeyRef.current.set(rowKey, el);
                            keyByElementRef.current.set(el, rowKey);
                            ensureRowResizeObserver()?.observe(el);
                        }
                    } else if (prev) {
                        rowResizeObserverRef.current?.unobserve(prev);
                        keyByElementRef.current.delete(prev);
                        rowElsByKeyRef.current.delete(rowKey);
                    }
                };
                rowRefCallbacksRef.current.set(rowKey, cb);
            }
            return cb;
        },
        [ensureRowResizeObserver],
    );

    // S3: Actively re-measure all currently mounted visible rows under the latest `layoutFilter`
    // so hidden->visible transitions or width/layoutSignature changes never stall `firstStableFrameNotified`!
    const remeasureMountedVisibleRows = React.useCallback((): boolean => {
        const scroller = scrollerElRef.current;
        if (!scroller) return false;
        const sRect = scroller.getBoundingClientRect();
        if (
            scroller.clientHeight <= 0 ||
            scroller.clientWidth <= 0 ||
            sRect.height <= 0 ||
            sRect.width <= 0
        ) {
            return false;
        }
        const batch = new Map<string, { element: HTMLElement; heightPx: number }>();
        for (const [key, el] of rowElsByKeyRef.current.entries()) {
            const r = el.getBoundingClientRect();
            if (r.height > 0 && r.width > 0) {
                batch.set(key, { element: el, heightPx: snapToDevicePixels(r.height) });
            }
        }
        if (batch.size > 0) {
            applyMeasuredHeightsBatchRef.current(batch);
            scheduleFirstStableFrameCheck();
            return true;
        }
        scheduleFirstStableFrameCheck();
        return false;
    }, [scheduleFirstStableFrameCheck]);
    remeasureMountedVisibleRowsRef.current = remeasureMountedVisibleRows;

    // S3: When container transitions from hidden->visible OR `layoutSignature` changes (e.g. initial
    // hidden mount at 800px estimate -> revealed at 970px), actively re-measure mounted visible rows!
    const prevLayoutSigForRemeasureRef = React.useRef(layoutSignature);
    const prevVisibleHeightForRemeasureRef = React.useRef(scrollerVisibleHeight);
    React.useEffect(() => {
        const sigChanged = prevLayoutSigForRemeasureRef.current !== layoutSignature;
        const becameVisible =
            prevVisibleHeightForRemeasureRef.current <= 0 && scrollerVisibleHeight > 0;
        prevLayoutSigForRemeasureRef.current = layoutSignature;
        prevVisibleHeightForRemeasureRef.current = scrollerVisibleHeight;
        if ((sigChanged || becameVisible) && scrollerVisibleHeight > 0) {
            remeasureMountedVisibleRows();
        }
    }, [layoutSignature, scrollerVisibleHeight, snapshot.items.length, remeasureMountedVisibleRows]);

    // ---- Hidden Tab / Re-display Recovery ----
    const maybeHandleReshow = React.useCallback((): boolean => {
        if (!scrollerWasHiddenRef.current) return false;
        const scroller = scrollerElRef.current;
        if (!scroller || scroller.clientHeight === 0) return false;
        scrollerWasHiddenRef.current = false;
        const targetRaw = lastVisibleRawRef.current;
        writeScrollDistanceSafe(targetRaw);
        updateViewportWindow(targetRaw, scroller.clientHeight);
        syncOverlayScrollbar(false);
        remeasureMountedVisibleRows();
        scheduleFirstStableFrameCheck();
        return true;
    }, [
        remeasureMountedVisibleRows,
        scheduleFirstStableFrameCheck,
        syncOverlayScrollbar,
        updateViewportWindow,
        writeScrollDistanceSafe,
    ]);

    // ---- Scroll & User Input Handlers ----
    const handleScrollRef = React.useRef<() => void>(() => {});
    handleScrollRef.current = () => {
        const scroller = scrollerElRef.current;
        if (!scroller) return;
        const viewHeight = scroller.clientHeight;
        if (viewHeight === 0) {
            scrollerWasHiddenRef.current = true;
            return;
        }
        if (maybeHandleReshow()) return;

        const { distancePx: raw, moved, overscrolling } = scrollController.noteScrollEvent();
        if (moved) {
            if (raw > lastScrollDistanceForDirRef.current + 1) {
                lastScrollDirectionRef.current = 'older';
            } else if (raw < lastScrollDistanceForDirRef.current - 1) {
                lastScrollDirectionRef.current = 'newer';
            }
            lastScrollDistanceForDirRef.current = raw;
        }

        // P1-6: During Safari elastic overscroll bounce, skip all side effects!
        if (overscrolling) {
            emitDebugMetrics(true);
            return;
        }

        lastVisibleRawRef.current = raw;
        updateViewportWindow(raw, viewHeight);
        syncOverlayScrollbar(moved);
        emitDebugMetrics(false);

        const userRecentlyInteracted = performance.now() - lastUserInputAtRef.current < 800;
        const isUserScroll = moved && (userRecentlyInteracted || proxyDragRef.current != null);
        if (isUserScroll) {
            // P0-3 & S2: Any active user scroll immediately cancels stale positioning & pending jump intents!
            advanceNavigationGeneration();
            pendingJumpBottomOwnerRef.current = null;
            cancelActivePositioning();
        }
        scheduleViewportVisibility(isUserScroll);
        maybeTriggerPaging(isUserScroll ? 'scroll' : 'effect');
    };

    const handleScrollerEl = React.useCallback(
        (el: HTMLDivElement | null) => {
            if (scrollerElRef.current === el) return;
            detachScrollerListenersRef.current?.();
            detachScrollerListenersRef.current = null;
            scrollerResizeObserverRef.current?.disconnect();
            scrollerResizeObserverRef.current = null;
            scrollerElRef.current = el;

            if (!el) {
                scrollerClientHeightRef.current = 0;
                setScrollerVisibleHeight(0);
                return;
            }

            const initialH = el.clientHeight;
            scrollerClientHeightRef.current = initialH;
            setScrollerVisibleHeight(initialH);
            if (el.clientWidth > 0) {
                scrollerClientWidthRef.current = el.clientWidth;
                setEffectiveWidthPx(el.clientWidth);
            }
            if (initialH === 0) {
                scrollerWasHiddenRef.current = true;
            }

            const onScroll = () => handleScrollRef.current();
            const onUserInput = () => {
                lastUserInputAtRef.current = performance.now();
                // P0-3 & S2: User gesture takes over immediately and supersedes pending navigation!
                advanceNavigationGeneration();
                pendingJumpBottomOwnerRef.current = null;
                cancelActivePositioning();
                cancelScrollAnimation();
            };
            const onWheel = (ev: WheelEvent) => {
                maybeHandleReshow();
                onUserInput();
                if (ev.deltaY < 0) lastScrollDirectionRef.current = 'older';
                else if (ev.deltaY > 0) lastScrollDirectionRef.current = 'newer';
                // P1-6: Never trigger paging from wheel while Safari is rubber-banding
                if (!scrollController.isOverscrolling()) {
                    maybeTriggerPaging('wheel');
                }
            };
            const onKeyDown = (ev: KeyboardEvent) => {
                if (SCROLL_KEYS.has(ev.key)) {
                    onUserInput();
                }
            };

            el.addEventListener('scroll', onScroll, { passive: true });
            el.addEventListener('wheel', onWheel, { passive: true });
            el.addEventListener('touchstart', onUserInput, { passive: true });
            el.addEventListener('touchmove', onUserInput, { passive: true });
            el.addEventListener('pointerdown', onUserInput, { passive: true });
            el.addEventListener('keydown', onKeyDown, { passive: true });

            detachScrollerListenersRef.current = () => {
                el.removeEventListener('scroll', onScroll);
                el.removeEventListener('wheel', onWheel);
                el.removeEventListener('touchstart', onUserInput);
                el.removeEventListener('touchmove', onUserInput);
                el.removeEventListener('pointerdown', onUserInput);
                el.removeEventListener('keydown', onKeyDown);
            };

            if (typeof ResizeObserver !== 'undefined') {
                const observer = new ResizeObserver((entries) => {
                    const rect = entries[0]?.contentRect;
                    const nextH = rect?.height ?? el.clientHeight;
                    const nextW = rect?.width ?? el.clientWidth;
                    const prevH = scrollerClientHeightRef.current;
                    scrollerClientHeightRef.current = nextH;
                    if (nextH !== prevH) {
                        setScrollerVisibleHeight(nextH);
                    }
                    if (nextW > 0 && nextW !== scrollerClientWidthRef.current) {
                        scrollerClientWidthRef.current = nextW;
                        const nextFilter = createWebRowHeightLayoutFilter(nextW, 1);
                        layoutFilterRef.current = nextFilter;
                        layoutSignatureRef.current = getWebLayoutSignature(nextFilter);
                        setEffectiveWidthPx(nextW);
                    }
                    if (nextH === 0) {
                        scrollerWasHiddenRef.current = true;
                        return;
                    }
                    const wasHidden = maybeHandleReshow();
                    const raw = scrollController.readDistancePx();
                    updateViewportWindow(raw, nextH);
                    syncOverlayScrollbar(false);
                    emitDebugMetrics(false);

                    // If an anchor positioning was waiting for visibility, resume settling now
                    if (activePositioningRef.current != null) {
                        applyPositioningDistance(layoutRef.current, activePositioningRef.current);
                        schedulePositioningSettle();
                        return;
                    }

                    // P0-2: Viewport resize (e.g., 600px -> 300px) MUST resample real visibility!
                    if (wasHidden || Math.abs(nextH - prevH) > 0.5) {
                        flushVisibilitySyncNow(false);
                    }
                    if (wasHidden) {
                        remeasureMountedVisibleRows();
                    }
                    scheduleFirstStableFrameCheck();
                });
                observer.observe(el);
                scrollerResizeObserverRef.current = observer;
            }

            if (initialH > 0) {
                updateViewportWindow(scrollController.readDistancePx(), initialH);
                syncOverlayScrollbar(false);
            }
        },
        [
            advanceNavigationGeneration,
            applyPositioningDistance,
            cancelActivePositioning,
            cancelScrollAnimation,
            emitDebugMetrics,
            flushVisibilitySyncNow,
            maybeHandleReshow,
            maybeTriggerPaging,
            remeasureMountedVisibleRows,
            scheduleFirstStableFrameCheck,
            schedulePositioningSettle,
            scrollController,
            syncOverlayScrollbar,
            updateViewportWindow,
        ],
    );

    const handleFooterEl = React.useCallback(
        (el: HTMLDivElement | null) => {
            footerResizeObserverRef.current?.disconnect();
            footerResizeObserverRef.current = null;
            footerElRef.current = el;
            if (!el) return;

            const measured = measureElementHeightPx(el);
            if (measured !== footerHeightRef.current) {
                footerHeightRef.current = measured;
                setFooterHeightPx(measured);
            }
            if (typeof ResizeObserver === 'undefined') return;
            const observer = new ResizeObserver((entries) => {
                const scroller = scrollerElRef.current;
                if (!scroller || scroller.clientHeight === 0) return;
                const entry = entries[entries.length - 1];
                const boxPx = entry?.borderBoxSize?.[0]?.blockSize;
                const nextH =
                    boxPx != null ? snapToDevicePixels(boxPx) : measureElementHeightPx(el);
                const prevH = footerHeightRef.current;
                if (nextH === prevH) return;
                footerHeightRef.current = nextH;
                setFooterHeightPx(nextH);
                const delta = nextH - prevH;
                const snap = snapshotRef.current;
                const isFollowing =
                    snap.readingState.mode === 'Following' &&
                    snap.readingState.followLatest &&
                    !snap.hasMoreNewer;
                if (
                    !isFollowing &&
                    !isAnimatingScrollRef.current &&
                    !scrollController.isOverscrolling()
                ) {
                    const nextRaw = Math.max(0, scrollController.getRequestedDistancePx() + delta);
                    writeScrollDistanceSafe(nextRaw);
                    lastVisibleRawRef.current = nextRaw;
                }
                syncOverlayScrollbar(false);
                // P0-2: Footer resize changes visible viewport rows -> resample!
                scheduleViewportVisibility(false);
            });
            observer.observe(el);
            footerResizeObserverRef.current = observer;
        },
        [scheduleViewportVisibility, scrollController, syncOverlayScrollbar, writeScrollDistanceSafe],
    );

    // Cleanup on unmount (P0-4 & P0-5: invalidate generation so NO in-flight Promise recreates timers or touches DOM!)
    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            uiGenerationRef.current += 1;
            navigationGenerationRef.current += 1;
            pendingJumpBottomOwnerRef.current = null;
            pagingOwnerRef.current.invalidateAll();
            cancelAllAsyncUiWork();
            activePositioningRef.current = null;
            pendingRefusedWriteRef.current = null;
            detachScrollerListenersRef.current?.();
            scrollerResizeObserverRef.current?.disconnect();
            rowResizeObserverRef.current?.disconnect();
            footerResizeObserverRef.current?.disconnect();
        };
    }, [cancelAllAsyncUiWork]);

    // ---- Overlay Scrollbar Pointer Drag ----
    const handleScrollbarPointerDown = React.useCallback(
        (ev: React.PointerEvent<HTMLDivElement>) => {
            const scroller = scrollerElRef.current;
            const proxy = proxyElRef.current;
            if (!scroller || !proxy) return;
            ev.preventDefault();
            lastUserInputAtRef.current = performance.now();
            advanceNavigationGeneration();
            pendingJumpBottomOwnerRef.current = null;
            cancelActivePositioning();
            cancelScrollAnimation();

            const startDistancePx = scrollController.readDistancePx();
            proxyDragRef.current = { startClientY: ev.clientY, startDistancePx };
            proxy.dataset.dragging = 'true';
            proxy.dataset.visible = 'true';
            proxy.setPointerCapture(ev.pointerId);
        },
        [advanceNavigationGeneration, cancelActivePositioning, cancelScrollAnimation, scrollController],
    );

    const handleScrollbarPointerMove = React.useCallback(
        (ev: React.PointerEvent<HTMLDivElement>) => {
            const drag = proxyDragRef.current;
            const scroller = scrollerElRef.current;
            if (!drag || !scroller) return;
            const viewHeight = scroller.clientHeight;
            const maxDistance = Math.max(0, scroller.scrollHeight - viewHeight);
            if (viewHeight <= 0 || maxDistance <= 0) return;

            const trackHeight = Math.max(1, viewHeight - SCROLLBAR_TRACK_PAD_PX * 2);
            const thumbHeight = Math.max(
                SCROLLBAR_MIN_THUMB_PX,
                Math.min(trackHeight, (viewHeight / scroller.scrollHeight) * trackHeight),
            );
            const travel = Math.max(1, trackHeight - thumbHeight);
            const dy = ev.clientY - drag.startClientY;
            const deltaDist = -(dy / travel) * maxDistance;
            const target = Math.min(maxDistance, Math.max(0, drag.startDistancePx + deltaDist));
            lastScrollDirectionRef.current = deltaDist > 0 ? 'older' : 'newer';
            writeScrollDistanceSafe(target);
            lastVisibleRawRef.current = target;
            updateViewportWindow(target, viewHeight);
            syncOverlayScrollbar(true);
            scheduleViewportVisibility(true);
            maybeTriggerPaging('scroll');
        },
        [
            maybeTriggerPaging,
            scheduleViewportVisibility,
            syncOverlayScrollbar,
            updateViewportWindow,
            writeScrollDistanceSafe,
        ],
    );

    const handleScrollbarPointerUp = React.useCallback(
        (ev: React.PointerEvent<HTMLDivElement>) => {
            const proxy = proxyElRef.current;
            if (proxy && proxy.hasPointerCapture(ev.pointerId)) {
                proxy.releasePointerCapture(ev.pointerId);
            }
            if (proxy) {
                proxy.dataset.dragging = 'false';
            }
            proxyDragRef.current = null;
        },
        [],
    );

    // ========================================================================
    // P0-5 & S2: Floating `v` Jump To Bottom Action (uiGeneration + navigationGeneration Guarded!)
    // ========================================================================
    const handleJumpToBottom = React.useCallback(async () => {
        const capturedGen = uiGenerationRef.current;
        const capturedStore = storeRef.current;
        const navGen = advanceNavigationGeneration();
        cancelActivePositioning();
        cancelScrollAnimation();

        const isJumpOwnerStillValid = (): boolean =>
            isGenerationValid(capturedGen) &&
            storeRef.current === capturedStore &&
            navigationGenerationRef.current === navGen;

        let hint;
        try {
            const jumpPromise = capturedStore.jumpToBottom();
            // `store.jumpToBottom()` synchronously advances `windowEpoch` (for atomic_replace)
            // before suspending on async I/O. Record that exact windowEpoch as this owner's epoch.
            const expectedWindowEpoch = capturedStore.getSnapshot().windowEpoch;
            pendingJumpBottomOwnerRef.current = { navGen, windowEpoch: expectedWindowEpoch };
            hint = await jumpPromise;
        } catch {
            if (pendingJumpBottomOwnerRef.current?.navGen === navGen) {
                pendingJumpBottomOwnerRef.current = null;
            }
            return;
        }

        if (pendingJumpBottomOwnerRef.current?.navGen === navGen) {
            pendingJumpBottomOwnerRef.current = null;
        }

        // P0-5 & S2: Verify BOTH session `uiGeneration` AND same-session `navigationGeneration`,
        // AND confirm `hint` still corresponds to the store's active jump-to-bottom intent!
        if (
            !isJumpOwnerStillValid() ||
            !isJumpToBottomHintActive({ hint, snapshot: snapshotRef.current })
        ) {
            return;
        }

        const el = scrollerElRef.current;
        if (!el || el.clientHeight <= 0) return;
        const viewHeight = el.clientHeight;
        const startDist = scrollController.readDistancePx();

        const landInstant = () => {
            if (!isJumpOwnerStillValid()) return;
            const currentEl = scrollerElRef.current;
            if (!currentEl) return;
            writeScrollDistanceSafe(0);
            if (Math.abs(currentEl.scrollTop) > 1) {
                currentEl.scrollTop = -1;
                writeScrollDistanceSafe(0);
            }
            lastVisibleRawRef.current = 0;
            updateViewportWindow(0, currentEl.clientHeight || viewHeight);
            syncOverlayScrollbar(false);
            flushVisibilitySyncNow(true, true);
            emitDebugMetrics(false);
        };

        if (
            hint.mode === 'atomic_replace' ||
            startDist <= CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX ||
            startDist > SCROLL_TO_BOTTOM_ANIMATE_MAX_VIEWPORTS * Math.max(1, viewHeight)
        ) {
            landInstant();
            const clickedAt = performance.now();
            let checks = 0;
            const verify = () => {
                scrollAnimFrameRef.current = null;
                if (!isJumpOwnerStillValid()) return;
                const s = scrollerElRef.current;
                if (!s || lastUserInputAtRef.current > clickedAt) return;
                if (scrollController.readDistancePx() > 1) {
                    landInstant();
                }
                checks += 1;
                if (checks < 3) {
                    scrollAnimFrameRef.current = window.requestAnimationFrame(verify);
                }
            };
            scrollAnimFrameRef.current = window.requestAnimationFrame(verify);
            return;
        }

        isAnimatingScrollRef.current = true;
        let lastFrameAt = performance.now();
        let elapsedMs = 0;
        const step = (now: number) => {
            if (!isJumpOwnerStillValid()) {
                cancelScrollAnimation();
                return;
            }
            const s = scrollerElRef.current;
            if (!s) {
                cancelScrollAnimation();
                return;
            }
            elapsedMs += Math.min(BOTTOM_GLIDE_MAX_FRAME_MS, Math.max(0, now - lastFrameAt));
            lastFrameAt = now;
            const { progress, eased } = scrollToBottomProgress(elapsedMs);
            const nextDist = startDist * (1 - eased);
            writeScrollDistanceSafe(nextDist);
            lastVisibleRawRef.current = nextDist;
            updateViewportWindow(nextDist, s.clientHeight || viewHeight);
            syncOverlayScrollbar(true);
            if (progress < 1 && nextDist > 1) {
                scrollAnimFrameRef.current = window.requestAnimationFrame(step);
            } else {
                cancelScrollAnimation();
                landInstant();
            }
        };
        scrollAnimFrameRef.current = window.requestAnimationFrame(step);
    }, [
        advanceNavigationGeneration,
        cancelActivePositioning,
        cancelScrollAnimation,
        emitDebugMetrics,
        flushVisibilitySyncNow,
        isGenerationValid,
        scrollController,
        syncOverlayScrollbar,
        updateViewportWindow,
        writeScrollDistanceSafe,
    ]);

    // ---- Turn Process, Card & Minimap Interaction Callbacks ----
    const handleToggleTurn = React.useCallback((turnId: string) => {
        const snap = snapshotRef.current;
        const capsule = snap.items.find(
            (it) =>
                it.kind === 'main' &&
                it.row.itemType === 'turn_process' &&
                it.row.turnId === turnId,
        );
        if (capsule) {
            lastTappedTurnKeyRef.current = capsule.key;
        }
        cancelActivePositioning();
        void storeRef.current.toggleTurnExpand(turnId).catch(() => {});
    }, [cancelActivePositioning]);

    // P1-2: Explicit retry calls `expandTurn(turnId)`, NEVER collapses!
    const handleRetryTurnProcess = React.useCallback((turnId: string) => {
        void storeRef.current.expandTurn(turnId).catch(() => {});
    }, []);

    const handleLoadOlderProcess = React.useCallback((turnId: string) => {
        void storeRef.current.loadOlderProcessPage(turnId).catch(() => {});
    }, []);

    const handleLoadNewerProcess = React.useCallback((turnId: string) => {
        void storeRef.current.loadNewerProcessPage(turnId).catch(() => {});
    }, []);

    const handleJumpLatestProcess = React.useCallback((turnId: string) => {
        void storeRef.current.jumpToLatestProcessWindow(turnId).catch(() => {});
    }, []);

    // P1-4: Capability-checked card response with full receipt & error propagation
    const handleRespondCard = React.useCallback(
        async (
            row: SessionMainMessageV2,
            decision: 'resolved' | 'rejected',
            answerText?: string,
        ): Promise<CardActionResult> => {
            const snap = snapshotRef.current;
            const rawDecoded = storeRef.current.decryptMainRow(row, snap.cacheEpoch);
            const payload =
                rawDecoded && typeof rawDecoded === 'object' && 'kind' in rawDecoded
                    ? rawDecoded
                    : decodeMockPayload(row.content);
            const capability = classifyCardCapability(row, payload);
            if (capability === 'preview' || capability === 'readonly') {
                return {
                    ok: false,
                    status: 'rejected',
                    message: 'Producer-managed preview cards cannot be approved/rejected directly.',
                };
            }

            if (onRespondCard) {
                const custom = await onRespondCard(row, decision, answerText);
                return custom ?? { ok: true };
            }
            if (!row.cardId) {
                return { ok: false, status: 'error', message: 'Missing cardId' };
            }

            const now = Date.now();
            const isQuestion = capability === 'question';
            const receipt = await storeRef.current.respondCard({
                operationId: `op_web_card_${row.cardId}_${decision}_${now}`,
                cardId: row.cardId,
                expectedDecisionVersion: row.decisionVersion ?? 0,
                nextState: decision,
                responseContent: encodeMockPayload({
                    kind: isQuestion ? 'markdown' : 'approval_card',
                    title: isQuestion ? 'Answer submitted' : `Card ${decision}`,
                    text: answerText ?? `User ${decision} card ${row.cardId}.`,
                }),
                ...(isQuestion || row.landmark === 'question'
                    ? {
                          answerLandmark: 'question-answer' as const,
                          answerMainId: `m_card_ans_${row.cardId}_${now}`,
                          answerLocalId: `loc_card_ans_${row.cardId}_${now}`,
                          answerContent: encodeMockPayload({
                              kind: 'markdown',
                              text:
                                  answerText ??
                                  (decision === 'resolved' ? 'Approved.' : 'Rejected.'),
                          }),
                      }
                    : {}),
            });

            if (receipt.status === 'applied') {
                return { ok: true, status: receipt.status };
            }
            return {
                ok: false,
                status: receipt.status,
                message: receipt.errorCode
                    ? `${receipt.status}: ${receipt.errorCode}`
                    : `Card response ${receipt.status}`,
            };
        },
        [onRespondCard],
    );

    const handleLoadMissingBoundary = React.useCallback(
        (missingBeforeMainSeq: number) => {
            advanceNavigationGeneration();
            pendingJumpBottomOwnerRef.current = null;
            cancelScrollAnimation();
            cancelActivePositioning();
            void storeRef.current.jumpToMainSeq(Math.max(1, missingBeforeMainSeq - 1)).catch(() => {});
        },
        [advanceNavigationGeneration, cancelActivePositioning, cancelScrollAnimation],
    );

    const handleJumpToMainSeq = React.useCallback(
        (seq: MainSeq) => {
            advanceNavigationGeneration();
            pendingJumpBottomOwnerRef.current = null;
            cancelScrollAnimation();
            cancelActivePositioning();
            void storeRef.current.jumpToMainSeq(seq).catch(() => {});
        },
        [advanceNavigationGeneration, cancelActivePositioning, cancelScrollAnimation],
    );

    const handleLoadOlderLandmarks = React.useCallback(() => {
        void storeRef.current.loadOlderLandmarks().catch(() => {});
    }, []);

    // ---- Virtual Window Bounds & Row Rendering ----
    const expandedTurnSet = React.useMemo(
        () => new Set(snapshot.expandedTurnIds),
        [snapshot.expandedTurnIds],
    );

    const renderedRange = React.useMemo(() => {
        if (snapshot.items.length === 0) return { startIndex: 0, endIndex: 0 };
        if (sameKeys(viewport.keys, layout.keys)) {
            return {
                startIndex: Math.max(
                    0,
                    Math.min(viewport.renderedRange.startIndex, snapshot.items.length),
                ),
                endIndex: Math.max(
                    0,
                    Math.min(viewport.renderedRange.endIndex, snapshot.items.length),
                ),
            };
        }
        const rawDist = scrollController.readDistancePx();
        const next = nextViewportState({
            current: viewport,
            layout,
            distanceFromBottomPx: toModelDistance(rawDist),
            viewportHeightPx: viewport.viewportHeightPx,
            overscanCount: CHAT_V2_WEB_OVERSCAN_ROWS,
        });
        return next.renderedRange;
    }, [layout, scrollController, snapshot.items.length, viewport]);

    const minCanvasPx = minimumCanvasHeightPx({
        viewportHeightPx: viewport.viewportHeightPx,
        headerInsetPx,
        footerHeightPx,
    });
    const canvasHeightPx = Math.max(minCanvasPx, layout.totalHeightPx);
    const windowMarginTopPx =
        layout.topOffsetsPx[renderedRange.startIndex] ?? layout.totalHeightPx;

    const rows: React.ReactNode[] = [];
    for (let idx = renderedRange.startIndex; idx < renderedRange.endIndex; idx++) {
        const item = snapshot.items[idx];
        if (!item) continue;

        const turnId =
            item.kind === 'process'
                ? item.turnId
                : item.kind === 'main'
                  ? (item.row.turnId ?? undefined)
                  : item.turnId;
        const isExpanded = turnId != null && expandedTurnSet.has(turnId);
        const showEphemeralHere =
            turnId != null && liveHostKeyByTurn.get(turnId) === item.key;
        const showStaleBannerHere =
            turnId != null && staleBannerHostKeyByTurn.get(turnId) === item.key;

        const versionedKey = getVersionedItemHeightKey(
            item,
            snapshot.accountKey,
            snapshot.sessionId,
            layoutFilter,
        );
        const isLastItem = idx === snapshot.items.length - 1;
        const constrainedHeightPx =
            !isLastItem &&
            !showEphemeralHere &&
            !showStaleBannerHere &&
            measuredHeights[versionedKey] == null
                ? layout.heightsPx[idx]
                : undefined;

        rows.push(
            <ChatListV2WebRow
                key={item.key}
                item={item}
                store={store}
                capturedEpoch={snapshot.cacheEpoch}
                isExpanded={isExpanded}
                processSubState={turnId ? snapshot.processSubscriptionStates[turnId] : undefined}
                processError={turnId ? snapshot.processErrorsByTurn[turnId] : undefined}
                processHasMoreOlder={turnId ? snapshot.processHasMoreOlderByTurn[turnId] : false}
                processHasMoreNewer={turnId ? snapshot.processHasMoreNewerByTurn[turnId] : false}
                ephemeralSlots={turnId ? snapshot.ephemeralSlotsByTurn[turnId] : undefined}
                showEphemeralSlots={showEphemeralHere}
                showStaleEphemeralBanner={showStaleBannerHere}
                constrainedHeightPx={constrainedHeightPx}
                isDark={isDark}
                onToggleTurn={handleToggleTurn}
                onRetryTurnProcess={handleRetryTurnProcess}
                onLoadOlderProcess={handleLoadOlderProcess}
                onLoadNewerProcess={handleLoadNewerProcess}
                onJumpLatestProcess={handleJumpLatestProcess}
                onRespondCard={handleRespondCard}
                onLoadMissingBoundary={handleLoadMissingBoundary}
                refCallback={getRowRefCallback(item.key)}
            />,
        );
    }

    const activeMainSeq =
        snapshot.readingState.bottomVisibleBoundary.mainSeq ||
        snapshot.readingState.anchorMainSeq ||
        snapshot.latestMainSeq;

    const surfaceBg = isDark ? '#0b1120' : '#ffffff';
    const textMuted = isDark ? '#94a3b8' : '#64748b';

    return (
        <div
            data-v2-chatlist-root="true"
            data-v2-cache-epoch={snapshot.cacheEpoch}
            data-v2-window-epoch={snapshot.windowEpoch}
            data-v2-reading-mode={snapshot.readingState.mode}
            style={{
                display: 'flex',
                flexDirection: 'row',
                flex: 1,
                minHeight: 0,
                height: '100%',
                width: '100%',
                backgroundColor: surfaceBg,
                position: 'relative',
                overflow: 'hidden',
            }}
        >
            {/* Primary reverse-coordinate list column */}
            <div style={{ flex: 1, minWidth: 0, position: 'relative', height: '100%' }}>
                {snapshot.items.length === 0 ? (
                    <div
                        style={{
                            position: 'absolute',
                            inset: 0,
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: textMuted,
                            fontSize: 13,
                            paddingTop: headerInsetPx,
                        }}
                    >
                        {emptyComponent ??
                            (snapshot.isLoadingInitial || snapshot.needsRebuildAfterClear
                                ? 'Loading v2 messages...'
                                : 'No messages yet.')}
                    </div>
                ) : (
                    <div
                        ref={handleScrollerEl}
                        data-chat-scroller="true"
                        data-v2-scroller="true"
                        className={CHAT_SCROLLBAR_HIDE_CLASS}
                        tabIndex={0}
                        style={scrollerStyle}
                    >
                        <div style={contentColumnStyle}>
                            {/* Top inset + older page status indicator */}
                            <div
                                style={{
                                    height: Math.max(headerInsetPx, snapshot.hasMoreOlder ? 36 : 8),
                                    flexShrink: 0,
                                    position: 'relative',
                                    display: 'flex',
                                    alignItems: 'flex-end',
                                    justifyContent: 'center',
                                }}
                            >
                                {snapshot.hasMoreOlder && (
                                    <div
                                        data-v2-older-banner="true"
                                        style={{
                                            fontSize: 11,
                                            color: textMuted,
                                            padding: '6px 12px',
                                        }}
                                    >
                                        {snapshot.isLoadingOlder
                                            ? 'Loading older messages...'
                                            : 'Scroll up for older history'}
                                    </div>
                                )}
                            </div>

                            {/* Virtualized canvas with explicit height and single marginTop spacer */}
                            <div
                                data-v2-canvas="true"
                                style={{
                                    height: canvasHeightPx,
                                    position: 'relative',
                                    overflow: 'clip',
                                    flexShrink: 0,
                                }}
                            >
                                <div
                                    data-v2-window="true"
                                    style={{ ...windowColumnStyle, marginTop: windowMarginTopPx }}
                                >
                                    {rows}
                                </div>
                            </div>

                            {/* Visual bottom footer + newer-page banner when `hasMoreNewer` */}
                            <div ref={handleFooterEl} style={{ flexShrink: 0 }}>
                                {snapshot.hasMoreNewer && (
                                    <div
                                        data-v2-newer-banner="true"
                                        style={{
                                            textAlign: 'center',
                                            fontSize: 11,
                                            color: textMuted,
                                            padding: '8px 12px',
                                        }}
                                    >
                                        {snapshot.isLoadingNewer
                                            ? 'Loading newer messages...'
                                            : 'Scroll down for newer messages'}
                                    </div>
                                )}
                                {footer}
                            </div>
                        </div>
                    </div>
                )}

                {/* GPU Overlay Scrollbar */}
                {snapshot.items.length > 0 && (
                    <div
                        ref={proxyElRef}
                        data-chat-scrollbar="true"
                        onPointerDown={handleScrollbarPointerDown}
                        onPointerMove={handleScrollbarPointerMove}
                        onPointerUp={handleScrollbarPointerUp}
                        onPointerCancel={handleScrollbarPointerUp}
                    >
                        <div
                            ref={proxyThumbElRef}
                            data-chat-scrollbar-thumb="true"
                            style={{
                                backgroundColor: isDark
                                    ? 'rgba(255, 255, 255, 0.3)'
                                    : 'rgba(15, 23, 42, 0.28)',
                            }}
                        />
                    </div>
                )}

                {/* Status pill when jumping or resetting */}
                {(snapshot.isJumping || snapshot.resetState !== 'ready') && (
                    <div
                        data-v2-status-pill="true"
                        style={{
                            position: 'absolute',
                            top: headerInsetPx + 10,
                            left: '50%',
                            transform: 'translateX(-50%)',
                            zIndex: 3,
                            backgroundColor: isDark ? '#1e293b' : '#0f172a',
                            color: '#ffffff',
                            borderRadius: 999,
                            padding: '5px 14px',
                            fontSize: 12,
                            fontWeight: 500,
                            boxShadow: '0 4px 12px rgba(0,0,0,0.2)',
                            pointerEvents: 'none',
                        }}
                    >
                        {snapshot.resetState !== 'ready'
                            ? `Snapshot reset: ${snapshot.resetState}`
                            : 'Jumping to message...'}
                    </div>
                )}

                {/* Floating `v` Jump-to-Bottom Button with exact `unreadBadgeLabel` (`99+`) */}
                {snapshot.showJumpToBottomButton && (
                    <div
                        style={{
                            position: 'absolute',
                            right: 20,
                            bottom: 20,
                            zIndex: 4,
                        }}
                    >
                        <button
                            type="button"
                            data-v2-jump-bottom="true"
                            data-v2-unread-count={snapshot.unreadBelowCount}
                            data-v2-unread-label={snapshot.unreadBadgeLabel ?? ''}
                            onClick={() => void handleJumpToBottom()}
                            title="Jump to latest"
                            style={{
                                position: 'relative',
                                width: 42,
                                height: 42,
                                borderRadius: 21,
                                border: `1px solid ${isDark ? '#334155' : '#cbd5e1'}`,
                                backgroundColor: isDark ? '#1e293b' : '#ffffff',
                                color: isDark ? '#f8fafc' : '#0f172a',
                                boxShadow: '0 4px 14px rgba(15, 23, 42, 0.18)',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: 18,
                                fontWeight: 700,
                            }}
                        >
                            <span>↓</span>
                            {snapshot.unreadBadgeLabel && (
                                <span
                                    data-v2-unread-badge="true"
                                    style={{
                                        position: 'absolute',
                                        top: -7,
                                        right: -7,
                                        minWidth: 22,
                                        height: 20,
                                        padding: '0 6px',
                                        borderRadius: 999,
                                        backgroundColor: '#2563eb',
                                        color: '#ffffff',
                                        fontSize: 11,
                                        fontWeight: 700,
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        boxSizing: 'border-box',
                                    }}
                                >
                                    {snapshot.unreadBadgeLabel}
                                </span>
                            )}
                        </button>
                    </div>
                )}
            </div>

            {/* Deferred Minimap Landmarks Panel */}
            {showMinimap && (
                <ChatListV2WebMinimap
                    landmarks={snapshot.landmarks}
                    firstStableFrameNotified={snapshot.firstStableFrameNotified}
                    landmarksLoaded={snapshot.landmarksLoaded}
                    landmarksLoading={snapshot.landmarksLoading}
                    landmarksHasMore={snapshot.landmarksHasMore}
                    activeMainSeq={activeMainSeq}
                    isJumping={snapshot.isJumping}
                    isDark={isDark}
                    onJumpToMainSeq={handleJumpToMainSeq}
                    onLoadOlderLandmarks={handleLoadOlderLandmarks}
                />
            )}
        </div>
    );
});
