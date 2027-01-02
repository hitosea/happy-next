import * as React from 'react';
import {
    ActivityIndicator,
    Keyboard,
    PixelRatio,
    Platform,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    useWindowDimensions,
    View,
    type LayoutChangeEvent,
    type NativeScrollEvent,
    type NativeSyntheticEvent,
    type StyleProp,
    type ViewStyle,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
    type CacheEpoch,
    type CachePlatform,
    type CommandReceipt,
    type MainSeq,
    type SessionMainMessageV2,
    formatRowHeightCacheKey,
} from '../sync/chatV2/contracts';
import type { ChatListV2Store } from '../sync/chatV2/chatListV2StateMachine';
import {
    nativeChatScrollAnchorAvailable,
    NativeChatScrollAnchorView,
    type CapturedNativeAnchor,
    type ChatScrollAnchorDiagnostics,
    type InspectedItemGeometry,
    type NativeAnchorReason,
    type NativeAnchorSettledEvent,
    type NativeAnchorTransaction,
    type NativeChatScrollAnchorViewRef,
    type ScrollsToTopChangeEvent,
} from './NativeChatScrollAnchorView';
import {
    KeyboardDock,
    type KeyboardDockDiagnostics,
    type KeyboardDockRef,
} from './KeyboardDock';
import {
    COMPOSER_MARGIN,
    floatingComposerAvailable,
    floatingComposerBottomInset,
} from './floatingComposer';
import {
    type AnchorLifecyclePhase,
    buildEphemeralTailAttachmentsByAfterKey,
    buildNativeLayoutSignature,
    buildRowHeightCacheKey,
    type CaptureAnchorOutcome,
    CHAT_V2_NATIVE_LAYOUT_MODE,
    CHAT_V2_NATIVE_RENDERER_VERSION,
    computeJsFallbackScrollTargetY,
    computeL3MountWindow,
    computePhysicalScrollGeometry,
    computeTimelineLayouts,
    computeViewportVisibilityUpdate,
    computeVisibleContentBounds,
    getTimelineItemAnchorId,
    getTimelineItemRevision,
    isAnchorItemVisibleInBounds,
    isUiOperationOwnerValid,
    type LayoutDimensionParams,
    pickVisibleAnchorItemId,
    reconcileNativeAnchorTransaction,
    resolvePaginationEdgeTrigger,
    type UiOperationOwner,
} from './chatV2/chatV2NativeAdapter';
import {
    type CardRespondAction,
    ChatListV2EphemeralTailRow,
    ChatListV2NativeRow,
    type EphemeralTailLayoutReport,
    type RowLayoutReport,
} from './chatV2/ChatListV2NativeRow';
import { ChatListV2NativeMinimap } from './chatV2/ChatListV2NativeMinimap';

let nextInstanceId = 1;

export interface ChatListV2RuntimeMetrics {
    readonly effectiveDockId: string;
    readonly totalItems: number;
    readonly mountedCount: number;
    readonly mountStartIndex: number;
    readonly mountEndIndex: number;
    readonly topSpacerHeight: number;
    readonly bottomSpacerHeight: number;
    readonly scrollY: number;
    readonly contentHeight: number;
    readonly viewportHeight: number;
    readonly viewportWidth: number;
    readonly layoutSignature: string;
    readonly windowEpoch: number;
    readonly anchorLifecyclePhase: AnchorLifecyclePhase;
    readonly anchorTransaction: NativeAnchorTransaction | null;
    readonly lastSettledEvent: NativeAnchorSettledEvent['nativeEvent'] | null;
    readonly settleEventCount: number;
    readonly otaFallbackActive: boolean;
}

export interface ChatListV2Ref {
    getNativeDiagnostics: () => Promise<ChatScrollAnchorDiagnostics>;
    getDockDiagnostics: () => Promise<KeyboardDockDiagnostics | null>;
    captureAnchor: (itemId: string) => Promise<CapturedNativeAnchor>;
    inspectItemGeometry: (
        itemId: string,
        descendantTestId: string | null,
    ) => Promise<InspectedItemGeometry>;
    clearAnchor: () => Promise<void>;
    jumpToBottom: () => Promise<void>;
    jumpToMainSeq: (mainSeq: MainSeq) => Promise<void>;
    scrollToOffset: (y: number, animated?: boolean) => void;
    getRuntimeMetrics: () => ChatListV2RuntimeMetrics;
}

export interface ChatListV2Props<TDecrypted = unknown> {
    store: ChatListV2Store<TDecrypted>;
    /** Explicit dock registration ID shared between `NativeChatScrollAnchorView` and `KeyboardDock`. */
    dockId?: string;
    /** Optional composer element hosted in `KeyboardDock` (iOS) or `KeyboardStickyView` (Android). */
    composer?: React.ReactNode;
    /** Whether to float the composer over the list with iOS 26/27 soft scroll edge effect. */
    floatingComposer?: boolean;
    /** Enables iOS status-bar scrollsToTop on this primary chat list. */
    scrollsToTopEnabled?: boolean;
    /** Automatically opens the store on mount/change and notifies `navigate_away` on unmount/switch. */
    autoOpen?: boolean;
    /** Extra top content inset/padding (e.g. when overlaying a custom HUD bar). */
    topInset?: number;
    /** Extra bottom inset/padding beyond the composer height. */
    bottomInset?: number;
    /** Controlled minimap drawer visibility. */
    minimapVisible?: boolean;
    onMinimapVisibleChange?: (visible: boolean) => void;
    showMinimapToggle?: boolean;
    dark?: boolean;
    ListHeaderComponent?: React.ReactNode;
    ListFooterComponent?: React.ReactNode;
    onAnchorSettled?: (event: NativeAnchorSettledEvent['nativeEvent']) => void;
    onFirstStableFrame?: () => void;
    onFirstStableFrameDegraded?: (reason: string) => void;
    onRespondCardResult?: (receipt: CommandReceipt) => void;
    onRespondCardError?: (error: unknown) => void;
    onPaginationError?: (direction: 'older' | 'newer', error: unknown) => void;
    /** Internal/testing override for OTA native capability detection. */
    nativeAnchorAvailableOverride?: boolean;
    style?: StyleProp<ViewStyle>;
    testID?: string;
}

function getCachePlatform(): CachePlatform {
    if (Platform.OS === 'ios') return 'ios';
    if (Platform.OS === 'android') return 'android';
    return 'web';
}

function ChatListV2Inner<TDecrypted = unknown>(
    props: ChatListV2Props<TDecrypted>,
    forwardedRef: React.ForwardedRef<ChatListV2Ref>,
) {
    const {
        store,
        dockId,
        composer,
        floatingComposer = floatingComposerAvailable,
        scrollsToTopEnabled = true,
        autoOpen = true,
        topInset = 0,
        bottomInset = 0,
        minimapVisible: controlledMinimapVisible,
        onMinimapVisibleChange,
        showMinimapToggle = true,
        dark = false,
        ListHeaderComponent,
        ListFooterComponent,
        onAnchorSettled,
        onFirstStableFrame,
        onFirstStableFrameDegraded,
        onRespondCardResult,
        onRespondCardError,
        onPaginationError,
        nativeAnchorAvailableOverride,
        style,
        testID = 'chat-list-v2',
    } = props;

    const nativeAnchorAvailable =
        nativeAnchorAvailableOverride !== undefined
            ? nativeAnchorAvailableOverride
            : nativeChatScrollAnchorAvailable;

    // 1. Subscribe via React 19 `useSyncExternalStore`
    const snapshot = React.useSyncExternalStore(
        store.subscribe,
        store.getSnapshot,
        store.getSnapshot,
    );
    const latestSnapshotRef = React.useRef(snapshot);
    latestSnapshotRef.current = snapshot;
    const latestStoreRef = React.useRef(store);
    latestStoreRef.current = store;

    // 2. Stable per-mount / per-session explicit dockId (prevents KeyboardDock cross-binding)
    const instanceIdRef = React.useRef<number>(0);
    if (instanceIdRef.current === 0) {
        instanceIdRef.current = nextInstanceId++;
    }
    const effectiveDockId = React.useMemo(() => {
        const trimmed = dockId?.trim();
        if (trimmed) return trimmed;
        return `chat-v2-${store.sessionId}-${instanceIdRef.current}`;
    }, [dockId, store.sessionId]);

    const insets = useSafeAreaInsets();
    const windowDims = useWindowDimensions();
    const responsiveFontScale = React.useMemo(() => {
        if (
            typeof windowDims.fontScale === 'number' &&
            Number.isFinite(windowDims.fontScale) &&
            windowDims.fontScale > 0
        ) {
            return windowDims.fontScale;
        }
        try {
            return PixelRatio.getFontScale();
        } catch {
            return 1;
        }
    }, [windowDims.fontScale]);
    const cachePlatform = getCachePlatform();

    // 3. Refs for native scroll anchor coordinator, official RN ScrollView, and iOS KeyboardDock
    const nativeAnchorRef = React.useRef<NativeChatScrollAnchorViewRef>(null);
    const scrollViewRef = React.useRef<ScrollView>(null);
    const keyboardDockRef = React.useRef<KeyboardDockRef>(null);

    // 4. Component UI generation, navigation generation & ownership helpers (P0-3 / S2 / S3 / S4 / S7)
    const uiGenerationRef = React.useRef(1);
    const navigationGenerationRef = React.useRef(1);
    const prevStoreRenderRef = React.useRef(store);
    const prevEpochRenderRef = React.useRef<CacheEpoch>(snapshot.cacheEpoch);
    const prevWindowEpochRenderRef = React.useRef(snapshot.windowEpoch);
    const activeRafIdsRef = React.useRef<Set<number>>(new Set());

    // Per-direction pagination locks (S7: immediately revoked on windowEpoch/store/epoch change)
    const olderPaginationLockRef = React.useRef<{ id: number; owner: UiOperationOwner } | null>(
        null,
    );
    const newerPaginationLockRef = React.useRef<{ id: number; owner: UiOperationOwner } | null>(
        null,
    );

    // S5 / T2: Hold target L3 mount after native settle until JS scroll geometry covers the target
    interface SettledAnchorHold {
        readonly token: string;
        readonly itemId: string;
        readonly windowEpoch: number;
        readonly navGen: number;
        readonly owner: UiOperationOwner;
    }
    const [settledAnchorHold, setSettledAnchorHold] = React.useState<SettledAnchorHold | null>(
        null,
    );
    const settledAnchorHoldRef = React.useRef<SettledAnchorHold | null>(null);

    // Synchronously advance `uiGeneration` on store/cacheEpoch transition during render so
    // the very first rendered rows of a new store or epoch carry a fresh `renderGeneration` (S2/S3).
    if (
        prevStoreRenderRef.current !== store ||
        prevEpochRenderRef.current !== snapshot.cacheEpoch
    ) {
        prevStoreRenderRef.current = store;
        prevEpochRenderRef.current = snapshot.cacheEpoch;
        prevWindowEpochRenderRef.current = snapshot.windowEpoch;
        uiGenerationRef.current += 1;
        navigationGenerationRef.current += 1;
        olderPaginationLockRef.current = null;
        newerPaginationLockRef.current = null;
        settledAnchorHoldRef.current = null;
    } else if (prevWindowEpochRenderRef.current !== snapshot.windowEpoch) {
        prevWindowEpochRenderRef.current = snapshot.windowEpoch;
        // S7: Revoke stale pagination locks immediately on windowEpoch change
        olderPaginationLockRef.current = null;
        newerPaginationLockRef.current = null;
        if (
            settledAnchorHoldRef.current &&
            settledAnchorHoldRef.current.windowEpoch !== snapshot.windowEpoch
        ) {
            settledAnchorHoldRef.current = null;
        }
    }
    const currentRenderGeneration = uiGenerationRef.current;

    const captureOwner = React.useCallback((): UiOperationOwner => {
        const s = latestStoreRef.current;
        const snap = latestSnapshotRef.current;
        return {
            uiGeneration: uiGenerationRef.current,
            store: s,
            accountKey: s.accountKey,
            sessionId: s.sessionId,
            cacheEpoch: snap.cacheEpoch,
            visitEpoch: snap.visitEpoch,
            windowEpoch: snap.windowEpoch,
        };
    }, []);

    const isOwnerCurrent = React.useCallback(
        (owner: UiOperationOwner, options?: { allowWindowEpochChange?: boolean }) =>
            isUiOperationOwnerValid(owner, captureOwner(), options),
        [captureOwner],
    );

    const scheduleOwnedRaf = React.useCallback(
        (
            owner: UiOperationOwner,
            callback: () => void,
            options?: { allowWindowEpochChange?: boolean; expectedNavGen?: number },
        ) => {
            const checkValid = () => {
                if (!isOwnerCurrent(owner, options)) return false;
                if (
                    options?.expectedNavGen !== undefined &&
                    navigationGenerationRef.current !== options.expectedNavGen
                ) {
                    return false;
                }
                return true;
            };
            if (typeof requestAnimationFrame !== 'function') {
                if (checkValid()) callback();
                return;
            }
            let finished = false;
            let rafId: number | null = null;
            rafId = requestAnimationFrame(() => {
                finished = true;
                if (rafId !== null) {
                    activeRafIdsRef.current.delete(rafId);
                }
                if (!checkValid()) return;
                callback();
            });
            if (!finished && rafId !== null) {
                activeRafIdsRef.current.add(rafId);
            }
        },
        [isOwnerCurrent],
    );

    // 5. Local UI & geometry state (P1-5: actual ScrollView width & responsive fontScale)
    const [uncontrolledMinimapVisible, setUncontrolledMinimapVisible] = React.useState(false);
    const minimapOpen =
        controlledMinimapVisible !== undefined
            ? controlledMinimapVisible
            : uncontrolledMinimapVisible;
    const setMinimapOpen = React.useCallback(
        (next: boolean) => {
            if (controlledMinimapVisible === undefined) {
                setUncontrolledMinimapVisible(next);
            }
            onMinimapVisibleChange?.(next);
        },
        [controlledMinimapVisible, onMinimapVisibleChange],
    );

    const [composerMeasuredHeight, setComposerMeasuredHeight] = React.useState(0);
    const [headerMeasuredHeight, setHeaderMeasuredHeight] = React.useState(0);
    const headerMeasuredHeightRef = React.useRef(0);
    headerMeasuredHeightRef.current = headerMeasuredHeight;

    const [scrollViewWidth, setScrollViewWidth] = React.useState(0);
    const [scrollViewMeasured, setScrollViewMeasured] = React.useState(false);
    const scrollViewMeasuredRef = React.useRef(false);
    scrollViewMeasuredRef.current = scrollViewMeasured;

    const [keyboardHeight, setKeyboardHeight] = React.useState(0);
    const keyboardHeightRef = React.useRef(0);
    keyboardHeightRef.current = keyboardHeight;

    const effectiveContentWidth =
        scrollViewWidth > 0 ? scrollViewWidth : Math.max(1, windowDims.width || 390);

    const layoutDims = React.useMemo<LayoutDimensionParams>(
        () => ({
            accountKey: store.accountKey,
            sessionId: store.sessionId,
            effectiveWidth: effectiveContentWidth,
            fontScale: responsiveFontScale,
            platform: cachePlatform,
            rendererVersion: CHAT_V2_NATIVE_RENDERER_VERSION,
            layoutMode: CHAT_V2_NATIVE_LAYOUT_MODE,
        }),
        [
            store.accountKey,
            store.sessionId,
            effectiveContentWidth,
            responsiveFontScale,
            cachePlatform,
        ],
    );
    const layoutDimsRef = React.useRef(layoutDims);
    layoutDimsRef.current = layoutDims;

    const layoutSignature = React.useMemo(
        () =>
            buildNativeLayoutSignature({
                effectiveWidth: effectiveContentWidth,
                fontScale: responsiveFontScale,
                platform: cachePlatform,
            }),
        [effectiveContentWidth, responsiveFontScale, cachePlatform],
    );
    const layoutSignatureRef = React.useRef(layoutSignature);
    layoutSignatureRef.current = layoutSignature;

    // S6: Strictly separate exact native scroll geometry ref from 12px-throttled React render state!
    // NEVER write `exactScrollGeometryRef.current = renderScrollState` during render!
    const initialScrollGeometry = {
        scrollY: 0,
        viewportHeight: Math.max(300, (windowDims.height || 844) - 160),
        contentHeight: 0,
        contentInsetTop: 0,
        contentInsetBottom: 0,
    };
    const [renderScrollState, setRenderScrollState] = React.useState(initialScrollGeometry);
    const exactScrollGeometryRef = React.useRef(initialScrollGeometry);

    const [isPhysicallyAtBottom, setIsPhysicallyAtBottom] = React.useState(true);
    const [heightRevision, setHeightRevision] = React.useState(0);
    // P0-5: Strictly keyed by full `formatRowHeightCacheKey` (never bare IDs or `.split(':')[3]`)!
    const measuredHeightsRef = React.useRef<Map<string, number>>(new Map());
    // S8: In-memory-only measured heights for independent ephemeral tail units (NEVER persisted!)
    const measuredEphemeralTailHeightsRef = React.useRef<Map<string, number>>(new Map());
    const heightFlushTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    // P0-1: Anchor lifecycle & state-driven dismissed token set (triggers L3 reconciliation!)
    const [localAnchorTx, setLocalAnchorTx] = React.useState<NativeAnchorTransaction | null>(null);
    const [dismissedTokens, setDismissedTokens] = React.useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const dismissedTokensRef = React.useRef<ReadonlySet<string>>(dismissedTokens);
    dismissedTokensRef.current = dismissedTokens;
    const [anchorPhase, setAnchorPhase] = React.useState<AnchorLifecyclePhase>('idle');
    const localAnchorSeqRef = React.useRef(0);

    // Card feedback & submitting state scoped by `(renderGeneration, account, session, cacheEpoch)` (S3-B)
    const cardStateScopeKey = `${currentRenderGeneration}:${store.accountKey}:${store.sessionId}:${snapshot.cacheEpoch}`;
    const [scopedCardFeedback, setScopedCardFeedback] = React.useState<{
        scopeKey: string;
        map: Readonly<Record<string, string | null>>;
    }>({ scopeKey: cardStateScopeKey, map: {} });
    const [scopedCardSubmitting, setScopedCardSubmitting] = React.useState<{
        scopeKey: string;
        map: Readonly<Record<string, boolean>>;
    }>({ scopeKey: cardStateScopeKey, map: {} });
    const cardFeedbackById =
        scopedCardFeedback.scopeKey === cardStateScopeKey ? scopedCardFeedback.map : {};
    const cardSubmittingById =
        scopedCardSubmitting.scopeKey === cardStateScopeKey ? scopedCardSubmitting.map : {};
    const cardOperationIdMapRef = React.useRef<Map<string, string>>(new Map());

    // Timers & coordination refs
    const isUserDraggingRef = React.useRef(false);
    const isScrollingToTopRef = React.useRef(false);
    const paginationOwnerGenRef = React.useRef(0);
    const pendingScrollToBottomRef = React.useRef<{
        mode: 'instant' | 'smooth';
        owner: UiOperationOwner;
        navGen: number;
    } | null>(null);
    const programmaticScrollGuardUntilRef = React.useRef(0);
    const pendingPostGuardSettlementRef = React.useRef(false);
    const guardExpiryTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const finalSettlementTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastSettledEventRef = React.useRef<NativeAnchorSettledEvent['nativeEvent'] | null>(null);
    const settleEventCountRef = React.useRef(0);
    const firstStableKeyRef = React.useRef<string | null>(null);
    const initialBottomAlignedKeyRef = React.useRef<string | null>(null);
    const stableFallbackTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const visibilityThrottleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastOtaAppliedTokenRef = React.useRef<string | null>(null);
    const opCounterRef = React.useRef(0);

    const advanceNavigationGeneration = React.useCallback((): number => {
        pendingScrollToBottomRef.current = null;
        settledAnchorHoldRef.current = null;
        setSettledAnchorHold(null);
        navigationGenerationRef.current += 1;
        return navigationGenerationRef.current;
    }, []);

    const dismissToken = React.useCallback((token: string | number | null | undefined) => {
        if (token === null || token === undefined) return;
        const normalized = String(token).trim();
        if (!normalized || dismissedTokensRef.current.has(normalized)) return;
        const next = new Set(dismissedTokensRef.current);
        next.add(normalized);
        dismissedTokensRef.current = next;
        setDismissedTokens(next);
    }, []);

    const cancelAllPendingUiWork = React.useCallback(() => {
        if (typeof cancelAnimationFrame === 'function') {
            for (const id of activeRafIdsRef.current) {
                cancelAnimationFrame(id);
            }
        }
        activeRafIdsRef.current.clear();

        if (heightFlushTimerRef.current) {
            clearTimeout(heightFlushTimerRef.current);
            heightFlushTimerRef.current = null;
        }
        if (stableFallbackTimerRef.current) {
            clearTimeout(stableFallbackTimerRef.current);
            stableFallbackTimerRef.current = null;
        }
        if (visibilityThrottleTimerRef.current) {
            clearTimeout(visibilityThrottleTimerRef.current);
            visibilityThrottleTimerRef.current = null;
        }
        if (finalSettlementTimerRef.current) {
            clearTimeout(finalSettlementTimerRef.current);
            finalSettlementTimerRef.current = null;
        }
        if (guardExpiryTimerRef.current) {
            clearTimeout(guardExpiryTimerRef.current);
            guardExpiryTimerRef.current = null;
        }

        pendingScrollToBottomRef.current = null;
        pendingPostGuardSettlementRef.current = false;
        programmaticScrollGuardUntilRef.current = 0;
        olderPaginationLockRef.current = null;
        newerPaginationLockRef.current = null;
        paginationOwnerGenRef.current += 1;
        navigationGenerationRef.current += 1;
        settledAnchorHoldRef.current = null;
        setSettledAnchorHold(null);
        lastOtaAppliedTokenRef.current = null;
    }, []);

    const cancelActiveAnchorTransactions = React.useCallback(
        (reasonPhase: 'cancelled' | 'released') => {
            setLocalAnchorTx(null);
            settledAnchorHoldRef.current = null;
            setSettledAnchorHold(null);
            const currentStoreTx = latestSnapshotRef.current.readingState.activeAnchorTransaction;
            if (currentStoreTx) {
                dismissToken(currentStoreTx.token);
            }
            setAnchorPhase(reasonPhase);
            void nativeAnchorRef.current?.clearAnchor();
        },
        [dismissToken],
    );

    // 6. Store lifecycle, unmount cleanup & rapid switch isolation (P0-3 / S2 / S3)
    React.useLayoutEffect(() => {
        const anchorHandle = nativeAnchorRef.current;
        const effectGen = uiGenerationRef.current;
        return () => {
            // Only bump uiGeneration if a newer render has not already bumped it (e.g. unmount)
            if (uiGenerationRef.current === effectGen) {
                uiGenerationRef.current += 1;
            }
            void anchorHandle?.clearAnchor();
        };
    }, [store]);

    React.useEffect(() => {
        const effectGen = uiGenerationRef.current;
        cancelAllPendingUiWork();
        measuredHeightsRef.current.clear();
        measuredEphemeralTailHeightsRef.current.clear();
        dismissedTokensRef.current = new Set();
        setDismissedTokens(new Set());
        setLocalAnchorTx(null);
        setAnchorPhase('idle');
        setScopedCardFeedback({ scopeKey: '', map: {} });
        setScopedCardSubmitting({ scopeKey: '', map: {} });
        cardOperationIdMapRef.current.clear();
        isUserDraggingRef.current = false;
        isScrollingToTopRef.current = false;
        firstStableKeyRef.current = null;
        initialBottomAlignedKeyRef.current = null;
        setHeightRevision((v) => v + 1);

        if (autoOpen) {
            void store.openSession({ waitForRemote: false }).catch(() => {});
        }

        return () => {
            if (uiGenerationRef.current === effectGen) {
                uiGenerationRef.current += 1;
            }
            cancelAllPendingUiWork();
            void nativeAnchorRef.current?.clearAnchor();
            if (autoOpen) {
                store.onSessionLifecycle('navigate_away');
            }
        };
    }, [store, autoOpen, cancelAllPendingUiWork]);

    // Clear measured height cache, card temporary state & cancel stale UI work when cacheEpoch advances (P0-3 / P0-5 / S3-B)
    const prevCacheEpochRef = React.useRef<CacheEpoch>(snapshot.cacheEpoch);
    React.useEffect(() => {
        if (prevCacheEpochRef.current !== snapshot.cacheEpoch) {
            prevCacheEpochRef.current = snapshot.cacheEpoch;
            cancelAllPendingUiWork();
            measuredHeightsRef.current.clear();
            measuredEphemeralTailHeightsRef.current.clear();
            dismissedTokensRef.current = new Set();
            setDismissedTokens(new Set());
            setLocalAnchorTx(null);
            setAnchorPhase('idle');
            setScopedCardFeedback({ scopeKey: '', map: {} });
            setScopedCardSubmitting({ scopeKey: '', map: {} });
            cardOperationIdMapRef.current.clear();
            firstStableKeyRef.current = null;
            initialBottomAlignedKeyRef.current = null;
            setHeightRevision((v) => v + 1);
            void nativeAnchorRef.current?.clearAnchor();
        }
    }, [snapshot.cacheEpoch, cancelAllPendingUiWork]);

    // Hydrate cached row heights from SQLite/Repository keyed by EXACT `formatRowHeightCacheKey` (P0-5)
    React.useEffect(() => {
        let active = true;
        const owner = captureOwner();
        void store
            .getSessionRowHeights({
                effectiveWidth: Math.max(1, Math.round(effectiveContentWidth)),
                fontScale: Number(Math.max(0.5, responsiveFontScale).toFixed(2)),
                rendererVersion: CHAT_V2_NATIVE_RENDERER_VERSION,
                layoutMode: CHAT_V2_NATIVE_LAYOUT_MODE,
                platform: cachePlatform,
            })
            .then((map) => {
                if (!active || !isOwnerCurrent(owner, { allowWindowEpochChange: true })) {
                    return;
                }
                if (map.size === 0) return;
                let changed = false;
                for (const [fullKey, h] of map.entries()) {
                    if (typeof h === 'number' && Number.isFinite(h) && h > 0) {
                        const existing = measuredHeightsRef.current.get(fullKey);
                        if (existing === undefined || Math.abs(existing - h) > 0.05) {
                            measuredHeightsRef.current.set(fullKey, h);
                            changed = true;
                        }
                    }
                }
                if (changed) {
                    setHeightRevision((v) => v + 1);
                }
            })
            .catch(() => {
                // Non-fatal; fallback to estimated heights
            });

        return () => {
            active = false;
        };
    }, [
        store,
        snapshot.cacheEpoch,
        effectiveContentWidth,
        responsiveFontScale,
        cachePlatform,
        captureOwner,
        isOwnerCurrent,
    ]);

    // 7. Reconcile same-commit `windowEpoch` and `anchorTransaction` (P0-1)
    const reconciledAnchor = React.useMemo(
        () =>
            reconcileNativeAnchorTransaction({
                snapshotWindowEpoch: snapshot.windowEpoch,
                storeAnchorTx: snapshot.readingState.activeAnchorTransaction,
                localAnchorTx,
                dismissedTokens,
            }),
        [
            snapshot.windowEpoch,
            snapshot.readingState.activeAnchorTransaction,
            localAnchorTx,
            dismissedTokens,
        ],
    );
    const reconciledAnchorRef = React.useRef(reconciledAnchor);
    reconciledAnchorRef.current = reconciledAnchor;

    React.useEffect(() => {
        if (reconciledAnchor.anchorTransaction) {
            setAnchorPhase('positioning');
        }
    }, [reconciledAnchor.anchorTransaction?.token]);

    // P1-3 / S8: Independent tail ephemeral streaming units (only on latest window; banner on historical)
    const ephemeralTailByAfterKey = React.useMemo(
        () => buildEphemeralTailAttachmentsByAfterKey(snapshot),
        [snapshot],
    );
    const ephemeralTailByAfterKeyRef = React.useRef(ephemeralTailByAfterKey);
    ephemeralTailByAfterKeyRef.current = ephemeralTailByAfterKey;

    // 8. Compute unified coordinate bounds, timeline layouts & bounded L3 mount window (P0-1 / P0-2 / S5 / S8)
    const layoutMetrics = React.useMemo(
        () =>
            computeTimelineLayouts(snapshot.items, measuredHeightsRef.current, layoutDims, {
                attachmentsByAfterKey: ephemeralTailByAfterKey,
                measuredTailHeights: measuredEphemeralTailHeightsRef.current,
            }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [snapshot.items, layoutDims, ephemeralTailByAfterKey, heightRevision],
    );

    const floatingBottomSpace = React.useMemo(() => {
        if (!composer) return bottomInset + insets.bottom;
        if (Platform.OS === 'ios' && floatingComposer) {
            return (
                Math.max(composerMeasuredHeight, 68) +
                floatingComposerBottomInset(insets.bottom) +
                bottomInset
            );
        }
        return bottomInset + 12;
    }, [composer, floatingComposer, composerMeasuredHeight, insets.bottom, bottomInset]);

    const bottomOcclusionPx = React.useMemo(() => {
        if (Platform.OS === 'ios' && composer && floatingComposer) {
            return floatingBottomSpace + keyboardHeight;
        }
        return 0;
    }, [composer, floatingComposer, floatingBottomSpace, keyboardHeight]);
    const bottomOcclusionRef = React.useRef(bottomOcclusionPx);
    bottomOcclusionRef.current = bottomOcclusionPx;

    const rowsOriginY = Math.max(0, topInset + headerMeasuredHeight);
    const rowsOriginYRef = React.useRef(rowsOriginY);
    rowsOriginYRef.current = rowsOriginY;

    const visibleBounds = React.useMemo(
        () =>
            computeVisibleContentBounds({
                platform: cachePlatform,
                scrollY: renderScrollState.scrollY,
                viewportHeight: renderScrollState.viewportHeight,
                contentInsetTop: renderScrollState.contentInsetTop,
                contentInsetBottom: renderScrollState.contentInsetBottom,
                bottomOcclusionPx,
            }),
        [cachePlatform, renderScrollState, bottomOcclusionPx],
    );

    const activeAnchorTx = reconciledAnchor.anchorTransaction;
    const activeSettledHold =
        settledAnchorHold && settledAnchorHold.windowEpoch === snapshot.windowEpoch
            ? settledAnchorHold
            : null;
    const activeAnchorItemId = activeAnchorTx?.itemId ?? activeSettledHold?.itemId ?? null;
    // P0-1 & S5: Keep target mounted while actively positioning restore/jump OR while
    // native settle awaits JS scroll takeover (cleared immediately on user drag / scrollsToTop!)
    const prioritizeAnchorCenter =
        !isScrollingToTopRef.current &&
        !isUserDraggingRef.current &&
        ((activeAnchorTx !== null &&
            (activeAnchorTx.reason === 'restore' || activeAnchorTx.reason === 'jump')) ||
            activeSettledHold !== null);

    const l3Window = React.useMemo(
        () =>
            computeL3MountWindow({
                metrics: layoutMetrics,
                visibleBounds,
                rowsOriginY,
                pinnedAnchorItemId: activeAnchorItemId,
                prioritizeAnchorCenter,
            }),
        [layoutMetrics, visibleBounds, rowsOriginY, activeAnchorItemId, prioritizeAnchorCenter],
    );

    const mountedItems = React.useMemo(() => {
        if (l3Window.mountedCount <= 0) return [];
        return snapshot.items.slice(l3Window.startIndex, l3Window.endIndex + 1);
    }, [snapshot.items, l3Window.startIndex, l3Window.endIndex, l3Window.mountedCount]);

    const expandedTurnIdSet = React.useMemo(
        () => new Set(snapshot.expandedTurnIds),
        [snapshot.expandedTurnIds],
    );

    // 9. Exact Viewport Visibility Computation & Final Viewport Settlement (P0-2 / P0-4 / S1 / S6 / S8)
    const computeCurrentVisibilityPayload = React.useCallback(
        (userInitiated: boolean) => {
            const snap = latestSnapshotRef.current;
            if (!snap.isOpen || snap.items.length === 0) return null;
            const tailAttachments = buildEphemeralTailAttachmentsByAfterKey(snap);
            const currentMetrics = computeTimelineLayouts(
                snap.items,
                measuredHeightsRef.current,
                layoutDimsRef.current,
                {
                    attachmentsByAfterKey: tailAttachments,
                    measuredTailHeights: measuredEphemeralTailHeightsRef.current,
                },
            );
            const exact = exactScrollGeometryRef.current;
            const bounds = computeVisibleContentBounds({
                platform: cachePlatform,
                scrollY: exact.scrollY,
                viewportHeight: exact.viewportHeight,
                contentInsetTop: exact.contentInsetTop,
                contentInsetBottom: exact.contentInsetBottom,
                bottomOcclusionPx: bottomOcclusionRef.current,
            });
            return {
                metrics: currentMetrics,
                bounds,
                update: computeViewportVisibilityUpdate({
                    snapshot: snap,
                    metrics: currentMetrics,
                    visibleBounds: bounds,
                    physicalScroll: {
                        platform: cachePlatform,
                        scrollY: exact.scrollY,
                        viewportHeight: exact.viewportHeight,
                        contentInsetTop: exact.contentInsetTop,
                        contentInsetBottom: exact.contentInsetBottom,
                    },
                    headerOffsetHeight: headerMeasuredHeightRef.current,
                    topPadding: topInset,
                    bottomPadding: floatingBottomSpace,
                    contentHeight: exact.contentHeight,
                    layoutSignature: layoutSignatureRef.current,
                    userInitiated,
                }),
            };
        },
        [cachePlatform, topInset, floatingBottomSpace],
    );

    const flushViewportVisibilityNow = React.useCallback(
        async (userInitiated: boolean): Promise<{
            topAnchorMainId: string | null;
            committed: boolean;
        }> => {
            if (visibilityThrottleTimerRef.current) {
                clearTimeout(visibilityThrottleTimerRef.current);
                visibilityThrottleTimerRef.current = null;
            }
            const computed = computeCurrentVisibilityPayload(userInitiated);
            if (!computed?.update) {
                return { topAnchorMainId: null, committed: false };
            }
            setIsPhysicallyAtBottom(computed.update.isAtBottom);
            try {
                const committed = await latestStoreRef.current.updateViewportVisibility(
                    computed.update,
                );
                return {
                    topAnchorMainId: computed.update.topAnchor?.mainId ?? null,
                    committed,
                };
            } catch {
                return {
                    topAnchorMainId: computed.update.topAnchor?.mainId ?? null,
                    committed: false,
                };
            }
        },
        [computeCurrentVisibilityPayload],
    );

    const scheduleFinalViewportSettlement = React.useCallback(
        (options?: { userInitiated?: boolean; delayMs?: number }) => {
            const owner = captureOwner();
            if (finalSettlementTimerRef.current) {
                clearTimeout(finalSettlementTimerRef.current);
                finalSettlementTimerRef.current = null;
            }
            const delayMs = options?.delayMs ?? 32;
            finalSettlementTimerRef.current = setTimeout(() => {
                finalSettlementTimerRef.current = null;
                if (!isOwnerCurrent(owner)) return;
                if (
                    !options?.userInitiated &&
                    !isUserDraggingRef.current &&
                    Date.now() < programmaticScrollGuardUntilRef.current
                ) {
                    // Merge into post-guard settlement instead of dropping (P0-2)!
                    pendingPostGuardSettlementRef.current = true;
                    const waitMs = Math.max(
                        16,
                        programmaticScrollGuardUntilRef.current - Date.now() + 16,
                    );
                    if (guardExpiryTimerRef.current) {
                        clearTimeout(guardExpiryTimerRef.current);
                    }
                    guardExpiryTimerRef.current = setTimeout(() => {
                        guardExpiryTimerRef.current = null;
                        if (!isOwnerCurrent(owner)) return;
                        if (pendingPostGuardSettlementRef.current) {
                            pendingPostGuardSettlementRef.current = false;
                            void flushViewportVisibilityNow(false);
                        }
                    }, waitMs);
                    return;
                }
                void flushViewportVisibilityNow(Boolean(options?.userInitiated));
            }, delayMs);
        },
        [captureOwner, isOwnerCurrent, flushViewportVisibilityNow],
    );

    // Subscribe to keyboard show/hide for P0-2 visibility recalibration
    React.useEffect(() => {
        if (!Keyboard || typeof Keyboard.addListener !== 'function') return;
        const onShow = Keyboard.addListener('keyboardDidShow', (e) => {
            const h = e?.endCoordinates?.height ?? 0;
            if (Number.isFinite(h) && h >= 0) {
                keyboardHeightRef.current = h;
                setKeyboardHeight(h);
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 24 });
            }
        });
        const onHide = Keyboard.addListener('keyboardDidHide', () => {
            keyboardHeightRef.current = 0;
            setKeyboardHeight(0);
            scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 24 });
        });
        return () => {
            onShow.remove();
            onHide.remove();
        };
    }, [scheduleFinalViewportSettlement]);

    // P1-5: Recalibrate visibility when layoutSignature changes after initial mount
    const prevLayoutSigRef = React.useRef(layoutSignature);
    React.useEffect(() => {
        if (prevLayoutSigRef.current !== layoutSignature) {
            prevLayoutSigRef.current = layoutSignature;
            if (scrollViewMeasuredRef.current) {
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 32 });
            }
        }
    }, [layoutSignature, scheduleFinalViewportSettlement]);

    // 10. Pre-mutation native `captureAnchor` with STRICT `UiOperationOwner` gate (P0-3)
    const captureAnchorBeforeMutation = React.useCallback(
        async (
            reason: NativeAnchorReason,
            preferredItemId?: string | null,
        ): Promise<CaptureAnchorOutcome> => {
            const owner = captureOwner();
            const snap = latestSnapshotRef.current;
            if (snap.items.length === 0) {
                return { status: 'aborted', reason: 'empty' };
            }
            const tailAttachments = buildEphemeralTailAttachmentsByAfterKey(snap);
            const currentMetrics = computeTimelineLayouts(
                snap.items,
                measuredHeightsRef.current,
                layoutDimsRef.current,
                {
                    attachmentsByAfterKey: tailAttachments,
                    measuredTailHeights: measuredEphemeralTailHeightsRef.current,
                },
            );
            const exact = exactScrollGeometryRef.current;
            const bounds = computeVisibleContentBounds({
                platform: cachePlatform,
                scrollY: exact.scrollY,
                viewportHeight: exact.viewportHeight,
                contentInsetTop: exact.contentInsetTop,
                contentInsetBottom: exact.contentInsetBottom,
                bottomOcclusionPx: bottomOcclusionRef.current,
            });
            const candidate = pickVisibleAnchorItemId({
                items: snap.items,
                metrics: currentMetrics,
                visibleBounds: bounds,
                headerOffsetHeight: headerMeasuredHeightRef.current,
                topPadding: topInset,
                preferredItemId,
            });
            if (!candidate) {
                return { status: 'aborted', reason: 'no_candidate' };
            }

            let captured: CapturedNativeAnchor | undefined;
            try {
                captured = await nativeAnchorRef.current?.captureAnchor(candidate.itemId);
            } catch {
                return { status: 'aborted', reason: 'capture_error' };
            }

            // P0-3: Strict post-await ownership check INCLUDING original `windowEpoch`!
            // NEVER re-wrap an old candidate with a newer `windowEpoch`!
            if (!isOwnerCurrent(owner)) {
                return { status: 'aborted', reason: 'stale_owner' };
            }

            const targetViewportY =
                captured?.found &&
                typeof captured.viewportY === 'number' &&
                Number.isFinite(captured.viewportY)
                    ? captured.viewportY
                    : candidate.estimatedViewportY;

            const tx: NativeAnchorTransaction = {
                token: `local:${reason}:${owner.windowEpoch}:${candidate.itemId}:${++localAnchorSeqRef.current}`,
                reason,
                itemId: candidate.itemId,
                targetViewportY,
                windowEpoch: owner.windowEpoch,
            };
            setLocalAnchorTx(tx);
            setAnchorPhase('requested');
            return { status: 'valid', transaction: tx, owner };
        },
        [captureOwner, isOwnerCurrent, cachePlatform, topInset],
    );

    const releaseOwnedLocalAnchor = React.useCallback((token: string | number) => {
        const key = String(token);
        setLocalAnchorTx((prev) => (prev && String(prev.token) === key ? null : prev));
        setAnchorPhase((prev) => (prev === 'requested' || prev === 'positioning' ? 'released' : prev));
    }, []);

    // 11. First Stable Frame Gate (P1-1: requires real non-zero ScrollView layout & calls ONLY `notifyFirstStableFrame()`)
    const emitFirstStableFrameIfReady = React.useCallback(
        (options?: { degradedReason?: string }) => {
            const snap = latestSnapshotRef.current;
            if (!snap.isOpen || snap.isLoadingInitial) return;
            if (!scrollViewMeasuredRef.current) return;

            const visitKey = `${snap.sessionId}:${snap.cacheEpoch}:${snap.visitEpoch}`;
            if (firstStableKeyRef.current === visitKey || snap.firstStableFrameNotified) {
                return;
            }
            firstStableKeyRef.current = visitKey;
            if (stableFallbackTimerRef.current) {
                clearTimeout(stableFallbackTimerRef.current);
                stableFallbackTimerRef.current = null;
            }
            if (options?.degradedReason) {
                onFirstStableFrameDegraded?.(options.degradedReason);
            }
            // P1-1: `store.notifyFirstStableFrame()` internally invokes `loadLandmarksAfterFirstStableFrame()`.
            // Do NOT chain a duplicate `loadLandmarksAfterFirstStableFrame()` call!
            void latestStoreRef.current.notifyFirstStableFrame().catch(() => {});
            onFirstStableFrame?.();
        },
        [onFirstStableFrame, onFirstStableFrameDegraded],
    );

    // Handle initial positioning & first stable frame gating (ONLY after real ScrollView layout!)
    React.useEffect(() => {
        if (!snapshot.isOpen || snapshot.isLoadingInitial) return;
        if (!scrollViewMeasured) return;

        const visitKey = `${snapshot.sessionId}:${snapshot.cacheEpoch}:${snapshot.visitEpoch}`;
        const owner = captureOwner();

        if (snapshot.items.length === 0) {
            if (!snapshot.hasMoreOlder && !snapshot.hasMoreNewer) {
                emitFirstStableFrameIfReady();
            }
            return;
        }

        if (
            snapshot.readingState.mode === 'Following' &&
            !snapshot.hasMoreNewer &&
            initialBottomAlignedKeyRef.current !== visitKey
        ) {
            initialBottomAlignedKeyRef.current = visitKey;
            programmaticScrollGuardUntilRef.current = Date.now() + 350;
            scheduleOwnedRaf(owner, () => {
                scrollViewRef.current?.scrollToEnd({ animated: false });
                setIsPhysicallyAtBottom(true);
                scheduleOwnedRaf(owner, () => {
                    emitFirstStableFrameIfReady();
                    scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 24 });
                });
            });
            return;
        }

        if (firstStableKeyRef.current !== visitKey && !snapshot.firstStableFrameNotified) {
            if (!reconciledAnchor.anchorTransaction) {
                scheduleOwnedRaf(owner, () => {
                    emitFirstStableFrameIfReady();
                });
            } else if (!stableFallbackTimerRef.current) {
                stableFallbackTimerRef.current = setTimeout(() => {
                    stableFallbackTimerRef.current = null;
                    if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) return;
                    emitFirstStableFrameIfReady({ degradedReason: 'anchor_settle_timeout' });
                }, 400);
            }
        }
    }, [
        snapshot.isOpen,
        snapshot.isLoadingInitial,
        snapshot.items.length,
        snapshot.hasMoreOlder,
        snapshot.hasMoreNewer,
        snapshot.readingState.mode,
        snapshot.sessionId,
        snapshot.cacheEpoch,
        snapshot.visitEpoch,
        snapshot.firstStableFrameNotified,
        scrollViewMeasured,
        reconciledAnchor.anchorTransaction,
        captureOwner,
        isOwnerCurrent,
        scheduleOwnedRaf,
        emitFirstStableFrameIfReady,
        scheduleFinalViewportSettlement,
    ]);

    // OTA Degradation Fallback: When native Track 2 `ChatScrollAnchorView` is unavailable,
    // position `ScrollView` via JS `scrollTo({ y })` using measured/estimated heights!
    React.useEffect(() => {
        if (nativeAnchorAvailable) return;
        const tx = reconciledAnchor.anchorTransaction;
        if (!tx || !scrollViewMeasured) return;
        const tokenKey = String(tx.token);
        if (lastOtaAppliedTokenRef.current === tokenKey) return;

        const exact = exactScrollGeometryRef.current;
        const targetY = computeJsFallbackScrollTargetY({
            transaction: tx,
            metrics: layoutMetrics,
            rowsOriginY,
            contentInsetTop: exact.contentInsetTop,
            contentInsetBottom: exact.contentInsetBottom,
            viewportHeight: exact.viewportHeight,
            totalContentHeight: Math.max(
                exact.contentHeight,
                rowsOriginY + layoutMetrics.totalHeight + floatingBottomSpace,
            ),
            platform: cachePlatform,
        });
        if (targetY === null) return;

        lastOtaAppliedTokenRef.current = tokenKey;
        const owner = captureOwner();
        scheduleOwnedRaf(owner, () => {
            scrollViewRef.current?.scrollTo({ y: targetY, animated: false });
            const nextExact = {
                ...exactScrollGeometryRef.current,
                scrollY: targetY,
            };
            exactScrollGeometryRef.current = nextExact;
            setRenderScrollState(nextExact);
            dismissToken(tx.token);
            releaseOwnedLocalAnchor(tx.token);
            settledAnchorHoldRef.current = null;
            setSettledAnchorHold(null);
            setAnchorPhase('released');
            emitFirstStableFrameIfReady();
            scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 24 });
        });
    }, [
        nativeAnchorAvailable,
        reconciledAnchor.anchorTransaction,
        scrollViewMeasured,
        layoutMetrics,
        rowsOriginY,
        floatingBottomSpace,
        cachePlatform,
        captureOwner,
        scheduleOwnedRaf,
        dismissToken,
        releaseOwnedLocalAnchor,
        emitFirstStableFrameIfReady,
        scheduleFinalViewportSettlement,
    ]);

    // Execute pending scrollToBottom after jumpToBottom() commits (owner + navigationGeneration verified, P0-3 / S4)
    React.useEffect(() => {
        const pending = pendingScrollToBottomRef.current;
        if (!pending || snapshot.hasMoreNewer || snapshot.isJumping) return;
        // S4: If a newer jump/restore anchor transaction or navigation generation superseded
        // this pending jumpToBottom, discard it immediately without calling scrollToEnd!
        if (
            navigationGenerationRef.current !== pending.navGen ||
            !isOwnerCurrent(pending.owner, { allowWindowEpochChange: true }) ||
            (reconciledAnchor.anchorTransaction &&
                (reconciledAnchor.anchorTransaction.reason === 'jump' ||
                    reconciledAnchor.anchorTransaction.reason === 'restore'))
        ) {
            pendingScrollToBottomRef.current = null;
            return;
        }
        pendingScrollToBottomRef.current = null;
        const guardMs = pending.mode === 'smooth' ? 500 : 250;
        programmaticScrollGuardUntilRef.current = Date.now() + guardMs;
        const owner = captureOwner();
        const expectedNavGen = pending.navGen;
        scheduleOwnedRaf(
            owner,
            () => {
                scrollViewRef.current?.scrollToEnd({ animated: pending.mode === 'smooth' });
                setIsPhysicallyAtBottom(true);
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: guardMs + 20 });
            },
            { allowWindowEpochChange: true, expectedNavGen },
        );
    }, [
        snapshot.windowEpoch,
        snapshot.items.length,
        snapshot.hasMoreNewer,
        snapshot.isJumping,
        reconciledAnchor.anchorTransaction,
        captureOwner,
        isOwnerCurrent,
        scheduleOwnedRaf,
        scheduleFinalViewportSettlement,
    ]);

    // 12. Stable Action Handlers (P0-3 / P0-4 / P1-2 / P1-4 / P1-6 / P1-7 / S3 / S4 / S7)
    const isPaginationLockActive = React.useCallback(
        (lockRef: React.MutableRefObject<{ id: number; owner: UiOperationOwner } | null>) => {
            const current = lockRef.current;
            if (!current) return false;
            // S7: Auto-revoke stale pagination lock across windowEpoch / store / cacheEpoch changes!
            if (!isOwnerCurrent(current.owner)) {
                lockRef.current = null;
                return false;
            }
            return true;
        },
        [isOwnerCurrent],
    );

    const handleLoadOlderPage = React.useCallback(async () => {
        const snap = latestSnapshotRef.current;
        if (isPaginationLockActive(olderPaginationLockRef) || snap.isLoadingOlder || !snap.hasMoreOlder) {
            return;
        }

        const owner = captureOwner();
        const lockEntry = { id: ++paginationOwnerGenRef.current, owner };
        olderPaginationLockRef.current = lockEntry;
        let capturedToken: string | number | null = null;

        try {
            // P0-4: Synchronously flush exact current visible top/bottom anchor to Store FIRST!
            const flushed = await flushViewportVisibilityNow(true);
            if (!isOwnerCurrent(owner)) return;

            const capture = await captureAnchorBeforeMutation('prepend', flushed.topAnchorMainId);
            if (capture.status === 'aborted') return;
            capturedToken = capture.transaction.token;

            const loaded = await latestStoreRef.current.loadOlderPage();
            if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) return;
            if (!loaded && capturedToken !== null) {
                releaseOwnedLocalAnchor(capturedToken);
            } else {
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 48 });
            }
        } catch (error) {
            if (capturedToken !== null && isOwnerCurrent(owner, { allowWindowEpochChange: true })) {
                releaseOwnedLocalAnchor(capturedToken);
            }
            onPaginationError?.('older', error);
        } finally {
            // P0-3 / S7: Only the owning lock token may release the lock!
            if (olderPaginationLockRef.current?.id === lockEntry.id) {
                olderPaginationLockRef.current = null;
            }
        }
    }, [
        isPaginationLockActive,
        captureOwner,
        isOwnerCurrent,
        flushViewportVisibilityNow,
        captureAnchorBeforeMutation,
        releaseOwnedLocalAnchor,
        scheduleFinalViewportSettlement,
        onPaginationError,
    ]);

    const handleLoadNewerPage = React.useCallback(async () => {
        const snap = latestSnapshotRef.current;
        if (isPaginationLockActive(newerPaginationLockRef) || snap.isLoadingNewer || !snap.hasMoreNewer) {
            return;
        }

        const owner = captureOwner();
        const lockEntry = { id: ++paginationOwnerGenRef.current, owner };
        newerPaginationLockRef.current = lockEntry;
        let capturedToken: string | number | null = null;

        try {
            // P0-4: Synchronously flush exact current visible top/bottom anchor to Store FIRST!
            const flushed = await flushViewportVisibilityNow(true);
            if (!isOwnerCurrent(owner)) return;

            const capture = await captureAnchorBeforeMutation('prepend', flushed.topAnchorMainId);
            if (capture.status === 'aborted') return;
            capturedToken = capture.transaction.token;

            const loaded = await latestStoreRef.current.loadNewerPage();
            if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) return;
            if (!loaded && capturedToken !== null) {
                releaseOwnedLocalAnchor(capturedToken);
            } else {
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 48 });
            }
        } catch (error) {
            if (capturedToken !== null && isOwnerCurrent(owner, { allowWindowEpochChange: true })) {
                releaseOwnedLocalAnchor(capturedToken);
            }
            onPaginationError?.('newer', error);
        } finally {
            // P0-3 / S7: Only the owning lock token may release the lock!
            if (newerPaginationLockRef.current?.id === lockEntry.id) {
                newerPaginationLockRef.current = null;
            }
        }
    }, [
        isPaginationLockActive,
        captureOwner,
        isOwnerCurrent,
        flushViewportVisibilityNow,
        captureAnchorBeforeMutation,
        releaseOwnedLocalAnchor,
        scheduleFinalViewportSettlement,
        onPaginationError,
    ]);

    const handleToggleTurnExpand = React.useCallback(
        async (turnId: string, anchorItemId: string) => {
            const snap = latestSnapshotRef.current;
            const subState = snap.processSubscriptionStates[turnId];
            if (subState === 'subscribing' || subState === 'snapshot_loading') {
                return;
            }
            const isExpanded = snap.expandedTurnIds.includes(turnId);
            const capture = await captureAnchorBeforeMutation(
                isExpanded ? 'collapse' : 'expand',
                anchorItemId,
            );
            if (capture.status === 'aborted') return;
            try {
                await latestStoreRef.current.toggleTurnExpand(turnId);
                if (isOwnerCurrent(capture.owner)) {
                    scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 48 });
                }
            } catch {
                if (isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                }
            }
        },
        [
            captureAnchorBeforeMutation,
            isOwnerCurrent,
            releaseOwnedLocalAnchor,
            scheduleFinalViewportSettlement,
        ],
    );

    // P1-2: Dedicated retry handler explicitly calls `expandTurn(turnId)` (NEVER `toggleTurnExpand`)!
    const handleRetryTurn = React.useCallback(
        async (turnId: string, anchorItemId: string) => {
            const snap = latestSnapshotRef.current;
            const subState = snap.processSubscriptionStates[turnId];
            if (subState === 'subscribing' || subState === 'snapshot_loading') {
                return;
            }
            const capture = await captureAnchorBeforeMutation('expand', anchorItemId);
            if (capture.status === 'aborted') return;
            try {
                await latestStoreRef.current.expandTurn(turnId);
                if (isOwnerCurrent(capture.owner)) {
                    scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 48 });
                }
            } catch {
                if (isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                }
            }
        },
        [
            captureAnchorBeforeMutation,
            isOwnerCurrent,
            releaseOwnedLocalAnchor,
            scheduleFinalViewportSettlement,
        ],
    );

    const handleLoadOlderProcess = React.useCallback(
        async (turnId: string, anchorItemId: string) => {
            const capture = await captureAnchorBeforeMutation('prepend', anchorItemId);
            if (capture.status === 'aborted') return;
            try {
                const loaded = await latestStoreRef.current.loadOlderProcessPage(turnId);
                if (!loaded && isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                } else if (isOwnerCurrent(capture.owner)) {
                    scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 48 });
                }
            } catch {
                if (isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                }
            }
        },
        [
            captureAnchorBeforeMutation,
            isOwnerCurrent,
            releaseOwnedLocalAnchor,
            scheduleFinalViewportSettlement,
        ],
    );

    const handleLoadNewerProcess = React.useCallback(
        async (turnId: string, anchorItemId: string) => {
            const capture = await captureAnchorBeforeMutation('prepend', anchorItemId);
            if (capture.status === 'aborted') return;
            try {
                const loaded = await latestStoreRef.current.loadNewerProcessPage(turnId);
                if (!loaded && isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                } else if (isOwnerCurrent(capture.owner)) {
                    scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 48 });
                }
            } catch {
                if (isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                }
            }
        },
        [
            captureAnchorBeforeMutation,
            isOwnerCurrent,
            releaseOwnedLocalAnchor,
            scheduleFinalViewportSettlement,
        ],
    );

    const handleJumpLatestProcess = React.useCallback(
        async (turnId: string, anchorItemId: string) => {
            const capture = await captureAnchorBeforeMutation('jump', anchorItemId);
            if (capture.status === 'aborted') return;
            try {
                const loaded = await latestStoreRef.current.jumpToLatestProcessWindow(turnId);
                if (!loaded && isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                } else if (isOwnerCurrent(capture.owner)) {
                    scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 48 });
                }
            } catch {
                if (isOwnerCurrent(capture.owner)) {
                    releaseOwnedLocalAnchor(capture.transaction.token);
                }
            }
        },
        [
            captureAnchorBeforeMutation,
            isOwnerCurrent,
            releaseOwnedLocalAnchor,
            scheduleFinalViewportSettlement,
        ],
    );

    // P1-4 / S3-A / S3-B: Bind card approval strictly to render-time ownership (NEVER re-empower stale callbacks!)
    const handleRespondCard = React.useCallback(
        async (action: CardRespondAction<TDecrypted>) => {
            const { row, nextState } = action;
            if (!row.cardId || row.decisionVersion === null) return;
            const currentStore = latestStoreRef.current;
            const snap = latestSnapshotRef.current;

            // S3-A: Reject stale callbacks from another store, generation, account, session, or cacheEpoch
            if (
                action.sourceStore !== currentStore ||
                action.uiGeneration !== uiGenerationRef.current ||
                action.accountKey !== currentStore.accountKey ||
                action.sessionId !== currentStore.sessionId ||
                row.sessionId !== currentStore.sessionId ||
                action.capturedEpoch !== snap.cacheEpoch
            ) {
                return;
            }

            // Verify live card in current snapshot still matches sessionId, cardId, decisionVersion, and `pending` state
            const liveCardItem = snap.items.find(
                (candidate) =>
                    candidate.kind === 'main' &&
                    candidate.row.itemType === 'card' &&
                    candidate.row.sessionId === action.sessionId &&
                    candidate.row.cardId === row.cardId,
            );
            if (
                !liveCardItem ||
                liveCardItem.kind !== 'main' ||
                liveCardItem.row.cardState !== 'pending' ||
                liveCardItem.row.decisionVersion !== row.decisionVersion
            ) {
                return;
            }

            const cardId = row.cardId;
            const scopeKey = `${action.uiGeneration}:${action.accountKey}:${action.sessionId}:${action.capturedEpoch}`;
            const owner: UiOperationOwner = {
                uiGeneration: action.uiGeneration,
                store: action.sourceStore,
                accountKey: action.accountKey,
                sessionId: action.sessionId,
                cacheEpoch: action.capturedEpoch,
                visitEpoch: snap.visitEpoch,
                windowEpoch: snap.windowEpoch,
            };

            const idemKey = `${scopeKey}:${cardId}:${row.decisionVersion}:${nextState}`;
            let operationId = cardOperationIdMapRef.current.get(idemKey);
            if (!operationId) {
                operationId = `op_card_${cardId}_v${row.decisionVersion}_${nextState}_${++opCounterRef.current}`;
                cardOperationIdMapRef.current.set(idemKey, operationId);
            }

            setScopedCardSubmitting((prev) => ({
                scopeKey,
                map: { ...(prev.scopeKey === scopeKey ? prev.map : {}), [cardId]: true },
            }));
            setScopedCardFeedback((prev) => ({
                scopeKey,
                map: { ...(prev.scopeKey === scopeKey ? prev.map : {}), [cardId]: null },
            }));

            try {
                const receipt = await action.sourceStore.respondCard({
                    operationId,
                    cardId,
                    expectedDecisionVersion: row.decisionVersion,
                    nextState,
                });
                if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) {
                    return;
                }
                onRespondCardResult?.(receipt);

                if (receipt.status === 'applied') {
                    cardOperationIdMapRef.current.delete(idemKey);
                    setScopedCardFeedback((prev) => ({
                        scopeKey,
                        map: { ...(prev.scopeKey === scopeKey ? prev.map : {}), [cardId]: null },
                    }));
                } else {
                    cardOperationIdMapRef.current.delete(idemKey);
                    const code = receipt.errorCode ?? receipt.status;
                    const message =
                        receipt.status === 'conflict'
                            ? `Card state conflict (${code}) — refreshing latest status`
                            : `Card response rejected (${code})`;
                    setScopedCardFeedback((prev) => ({
                        scopeKey,
                        map: { ...(prev.scopeKey === scopeKey ? prev.map : {}), [cardId]: message },
                    }));
                    onRespondCardError?.(new Error(message));
                    if (receipt.status === 'conflict') {
                        void action.sourceStore.reconnectAndReconcile().catch(() => {});
                    }
                }
            } catch (error) {
                if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) {
                    return;
                }
                const message = error instanceof Error ? error.message : String(error);
                setScopedCardFeedback((prev) => ({
                    scopeKey,
                    map: {
                        ...(prev.scopeKey === scopeKey ? prev.map : {}),
                        [cardId]: `Submit failed (retryable): ${message}`,
                    },
                }));
                onRespondCardError?.(error);
            } finally {
                if (isOwnerCurrent(owner, { allowWindowEpochChange: true })) {
                    setScopedCardSubmitting((prev) => ({
                        scopeKey,
                        map: { ...(prev.scopeKey === scopeKey ? prev.map : {}), [cardId]: false },
                    }));
                }
            }
        },
        [isOwnerCurrent, onRespondCardResult, onRespondCardError],
    );

    // P0-3 / S4: Owner + independent `navigationGeneration` guarded `jumpToBottom`
    const handleJumpToBottom = React.useCallback(async () => {
        const owner = captureOwner();
        const myNavGen = advanceNavigationGeneration();
        cancelActiveAnchorTransactions('cancelled');
        try {
            const hint = await latestStoreRef.current.jumpToBottom();
            if (
                navigationGenerationRef.current !== myNavGen ||
                !isOwnerCurrent(owner, { allowWindowEpochChange: true })
            ) {
                return;
            }
            if (hint.mode === 'smooth' && !latestSnapshotRef.current.hasMoreNewer) {
                const guardMs = 500;
                programmaticScrollGuardUntilRef.current = Date.now() + guardMs;
                scrollViewRef.current?.scrollToEnd({ animated: true });
                setIsPhysicallyAtBottom(true);
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: guardMs + 20 });
            } else {
                pendingScrollToBottomRef.current = {
                    mode: hint.mode === 'smooth' ? 'smooth' : 'instant',
                    owner,
                    navGen: myNavGen,
                };
            }
        } catch {
            // Surfaced via snapshot.lastError
        }
    }, [
        captureOwner,
        advanceNavigationGeneration,
        isOwnerCurrent,
        cancelActiveAnchorTransactions,
        scheduleFinalViewportSettlement,
    ]);

    const handleJumpToMainSeq = React.useCallback(
        async (mainSeq: MainSeq) => {
            const owner = captureOwner();
            advanceNavigationGeneration();
            setLocalAnchorTx(null);
            setAnchorPhase('requested');
            try {
                await latestStoreRef.current.jumpToMainSeq(mainSeq);
                if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) {
                    return;
                }
            } catch {
                // Surfaced via snapshot.lastError
            }
        },
        [captureOwner, advanceNavigationGeneration, isOwnerCurrent],
    );

    const handleLoadOlderLandmarks = React.useCallback(() => {
        void latestStoreRef.current.loadOlderLandmarks().catch(() => {});
    }, []);

    // 13. Row Layout & Versioned Row Height Persistence (P0-5 / S2: STRICT sourceStore + uiGeneration + session guard!)
    const handleRowLayout = React.useCallback((report: RowLayoutReport) => {
        const snap = latestSnapshotRef.current;
        const currentStore = latestStoreRef.current;

        // S2 / P0-5: Reject stale store, generation, account, session, epoch, or layoutSignature BEFORE any Map write!
        if (
            report.sourceStore !== currentStore ||
            report.uiGeneration !== uiGenerationRef.current ||
            report.accountKey !== currentStore.accountKey ||
            report.sessionId !== currentStore.sessionId ||
            report.capturedEpoch !== snap.cacheEpoch ||
            report.layoutSignature !== layoutSignatureRef.current
        ) {
            return;
        }

        // Verify the row still exists in current snapshot with the exact same `kind` and `rowRevision`!
        const liveRow = snap.items.find(
            (candidate) =>
                candidate.kind === report.item.kind &&
                getTimelineItemAnchorId(candidate) === report.anchorItemId &&
                getTimelineItemRevision(candidate) === report.rowRevision,
        );
        if (!liveRow) {
            return;
        }

        const cacheKey = buildRowHeightCacheKey({
            accountKey: report.accountKey,
            sessionId: report.sessionId,
            item: report.item,
            effectiveWidth: layoutDimsRef.current.effectiveWidth,
            fontScale: layoutDimsRef.current.fontScale,
            platform: layoutDimsRef.current.platform,
        });
        if (!cacheKey) {
            return;
        }

        const fullKey = formatRowHeightCacheKey(cacheKey);
        const roundedHeight = Math.round(report.height * 10) / 10;
        const prev = measuredHeightsRef.current.get(fullKey);
        // T1: Always store exact in-memory row height for any real change (> 0.05px), separating
        // exact geometry tracking from React re-render batching so 1px deltas (84 -> 83px) NEVER accumulate!
        if (prev === undefined || Math.abs(prev - roundedHeight) > 0.05) {
            measuredHeightsRef.current.set(fullKey, roundedHeight);
            if (!heightFlushTimerRef.current) {
                const owner = captureOwner();
                heightFlushTimerRef.current = setTimeout(() => {
                    heightFlushTimerRef.current = null;
                    if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) return;
                    setHeightRevision((v) => v + 1);
                }, 32);
            }
        }

        // P0-5: Only persist static row heights via the verified `sourceStore`
        if (report.staticHeightEligible) {
            void (report.sourceStore as ChatListV2Store<TDecrypted>)
                .saveRowHeight(cacheKey, roundedHeight, report.capturedEpoch)
                .catch(() => {});
        }
    }, [captureOwner, isOwnerCurrent]);

    // S8: Measure independent ephemeral tail height in memory ONLY (NEVER persisted as static row height!)
    const handleEphemeralTailLayout = React.useCallback(
        (report: EphemeralTailLayoutReport) => {
            const snap = latestSnapshotRef.current;
            const currentStore = latestStoreRef.current;
            if (
                report.sourceStore !== currentStore ||
                report.uiGeneration !== uiGenerationRef.current ||
                report.accountKey !== currentStore.accountKey ||
                report.sessionId !== currentStore.sessionId ||
                report.capturedEpoch !== snap.cacheEpoch ||
                report.layoutSignature !== layoutSignatureRef.current
            ) {
                return;
            }
            const roundedHeight = Math.round(report.height * 10) / 10;
            const prev = measuredEphemeralTailHeightsRef.current.get(report.tailKey);
            if (prev === undefined || Math.abs(prev - roundedHeight) > 0.05) {
                measuredEphemeralTailHeightsRef.current.set(report.tailKey, roundedHeight);
                if (!heightFlushTimerRef.current) {
                    const owner = captureOwner();
                    heightFlushTimerRef.current = setTimeout(() => {
                        heightFlushTimerRef.current = null;
                        if (!isOwnerCurrent(owner, { allowWindowEpochChange: true })) return;
                        setHeightRevision((v) => v + 1);
                        scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 16 });
                    }, 24);
                }
            }
        },
        [captureOwner, isOwnerCurrent, scheduleFinalViewportSettlement],
    );

    // 14. Native Anchor & ScrollView Callbacks (P0-1 / P0-2 / S5 / S6)
    const isTargetCoveredByExactScroll = React.useCallback(
        (itemId: string): boolean => {
            const snap = latestSnapshotRef.current;
            if (snap.items.length === 0) return false;
            const tailAttachments = buildEphemeralTailAttachmentsByAfterKey(snap);
            const metrics = computeTimelineLayouts(
                snap.items,
                measuredHeightsRef.current,
                layoutDimsRef.current,
                {
                    attachmentsByAfterKey: tailAttachments,
                    measuredTailHeights: measuredEphemeralTailHeightsRef.current,
                },
            );
            const exact = exactScrollGeometryRef.current;
            const bounds = computeVisibleContentBounds({
                platform: cachePlatform,
                scrollY: exact.scrollY,
                viewportHeight: exact.viewportHeight,
                contentInsetTop: exact.contentInsetTop,
                contentInsetBottom: exact.contentInsetBottom,
                bottomOcclusionPx: bottomOcclusionRef.current,
            });
            return isAnchorItemVisibleInBounds({
                itemId,
                metrics,
                visibleBounds: bounds,
                rowsOriginY: rowsOriginYRef.current,
            });
        },
        [cachePlatform],
    );

    const tryCompleteSettledAnchorTakeover = React.useCallback(
        (source: 'settle' | 'diagnostics' | 'scroll'): boolean => {
            const hold = settledAnchorHoldRef.current;
            if (!hold) return false;
            if (
                !isOwnerCurrent(hold.owner) ||
                navigationGenerationRef.current !== hold.navGen ||
                isScrollingToTopRef.current ||
                isUserDraggingRef.current
            ) {
                if (settledAnchorHoldRef.current === hold) {
                    settledAnchorHoldRef.current = null;
                    setSettledAnchorHold(null);
                }
                return false;
            }
            if (!isTargetCoveredByExactScroll(hold.itemId)) {
                return false;
            }
            settledAnchorHoldRef.current = null;
            setSettledAnchorHold(null);
            setAnchorPhase('released');
            emitFirstStableFrameIfReady();
            if (source === 'diagnostics') {
                void flushViewportVisibilityNow(false);
            } else {
                scheduleFinalViewportSettlement({
                    userInitiated: source === 'scroll' && isUserDraggingRef.current,
                    delayMs: 16,
                });
            }
            return true;
        },
        [
            isOwnerCurrent,
            isTargetCoveredByExactScroll,
            emitFirstStableFrameIfReady,
            flushViewportVisibilityNow,
            scheduleFinalViewportSettlement,
        ],
    );

    const handleAnchorSettled = React.useCallback(
        (event: NativeAnchorSettledEvent) => {
            const payload = event.nativeEvent;
            const payloadToken = String(payload.token ?? '').trim();
            const currentTx = reconciledAnchorRef.current.anchorTransaction;
            const snap = latestSnapshotRef.current;
            // T2: Strictly require a LIVE, non-dismissed active transaction matching `payload.token`
            // and `windowEpoch`! When user already cancelled (e.g. scrollsToTop or drag, making
            // `currentTx === null`), discard late/duplicate settle immediately and NEVER create a hold!
            const payloadWindowEpoch = (payload as { windowEpoch?: unknown }).windowEpoch;
            if (
                !payloadToken ||
                !currentTx ||
                String(currentTx.token) !== payloadToken ||
                dismissedTokensRef.current.has(payloadToken) ||
                currentTx.windowEpoch !== snap.windowEpoch ||
                (typeof payloadWindowEpoch === 'number' &&
                    payloadWindowEpoch !== currentTx.windowEpoch) ||
                isScrollingToTopRef.current ||
                isUserDraggingRef.current
            ) {
                return;
            }
            lastSettledEventRef.current = payload;
            settleEventCountRef.current += 1;
            onAnchorSettled?.(payload);

            // P0-1 & S5: Split native convergence (`settled`) from JS viewport takeover (`released`)!
            const settled = Math.abs(payload.errorPx) <= 1.5 || payload.layoutPasses >= 2;
            if (!settled) return;

            setAnchorPhase('settled');
            dismissToken(payload.token);
            releaseOwnedLocalAnchor(payload.token);
            emitFirstStableFrameIfReady();

            // Check if JS exact scroll geometry ALREADY covers the settled target item
            if (isTargetCoveredByExactScroll(payload.itemId)) {
                settledAnchorHoldRef.current = null;
                setSettledAnchorHold(null);
                setAnchorPhase('released');
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 16 });
                return;
            }

            // S5 / T2: `onAnchorSettled` arrived BEFORE `onScroll` for a live transaction!
            // Hold target mounted in L3 bound to exact `hold` object identity, `owner`, and `navGen`.
            const owner = captureOwner();
            const capturedNavGen = navigationGenerationRef.current;
            const hold: SettledAnchorHold = {
                token: payloadToken,
                itemId: payload.itemId,
                windowEpoch: owner.windowEpoch,
                navGen: capturedNavGen,
                owner,
            };
            settledAnchorHoldRef.current = hold;
            setSettledAnchorHold(hold);

            const anchorHandle = nativeAnchorRef.current;
            if (anchorHandle && typeof anchorHandle.getDiagnostics === 'function') {
                void anchorHandle
                    .getDiagnostics()
                    .then((diag) => {
                        // T2: Check exact hold object identity, navigationGeneration, owner & active gesture state!
                        if (
                            settledAnchorHoldRef.current !== hold ||
                            navigationGenerationRef.current !== hold.navGen ||
                            !isOwnerCurrent(hold.owner) ||
                            isScrollingToTopRef.current ||
                            isUserDraggingRef.current
                        ) {
                            return;
                        }
                        if (
                            typeof diag?.scrollY === 'number' &&
                            Number.isFinite(diag.scrollY)
                        ) {
                            const prev = exactScrollGeometryRef.current;
                            const nextExact = {
                                scrollY: diag.scrollY,
                                viewportHeight: prev.viewportHeight,
                                contentHeight:
                                    typeof diag.contentHeight === 'number' && diag.contentHeight > 0
                                        ? diag.contentHeight
                                        : prev.contentHeight,
                                contentInsetTop:
                                    typeof diag.contentInsetTop === 'number'
                                        ? diag.contentInsetTop
                                        : prev.contentInsetTop,
                                contentInsetBottom:
                                    typeof diag.contentInsetBottom === 'number'
                                        ? diag.contentInsetBottom
                                        : prev.contentInsetBottom,
                            };
                            if (
                                Math.abs(nextExact.scrollY - prev.scrollY) > 0.5 ||
                                Math.abs(nextExact.contentHeight - prev.contentHeight) > 0.5
                            ) {
                                exactScrollGeometryRef.current = nextExact;
                                setRenderScrollState(nextExact);
                                tryCompleteSettledAnchorTakeover('diagnostics');
                            }
                        }
                    })
                    .catch(() => {
                        // Fall back to waiting for delayed `onScroll`
                    });
            }
        },
        [
            onAnchorSettled,
            dismissToken,
            releaseOwnedLocalAnchor,
            emitFirstStableFrameIfReady,
            isTargetCoveredByExactScroll,
            scheduleFinalViewportSettlement,
            captureOwner,
            isOwnerCurrent,
            tryCompleteSettledAnchorTakeover,
        ],
    );

    const handleScrollsToTopChange = React.useCallback(
        (event: ScrollsToTopChangeEvent) => {
            const { active, scrollY } = event.nativeEvent;
            isScrollingToTopRef.current = active;
            if (typeof scrollY === 'number' && Number.isFinite(scrollY)) {
                const nextExact = {
                    ...exactScrollGeometryRef.current,
                    scrollY,
                };
                exactScrollGeometryRef.current = nextExact;
                setRenderScrollState(nextExact);
            }
            if (active) {
                // P0-1 / S4 / S5: Immediately cancel & dismiss ALL anchor transactions, settle holds,
                // and prior navigation intents so L3 mounts the real top viewport!
                programmaticScrollGuardUntilRef.current = 0;
                advanceNavigationGeneration();
                cancelActiveAnchorTransactions('cancelled');
            } else {
                scheduleFinalViewportSettlement({ userInitiated: true, delayMs: 16 });
            }
        },
        [advanceNavigationGeneration, cancelActiveAnchorTransactions, scheduleFinalViewportSettlement],
    );

    const handleScrollBeginDrag = React.useCallback(() => {
        isUserDraggingRef.current = true;
        programmaticScrollGuardUntilRef.current = 0;
        pendingPostGuardSettlementRef.current = false;
        if (guardExpiryTimerRef.current) {
            clearTimeout(guardExpiryTimerRef.current);
            guardExpiryTimerRef.current = null;
        }
        advanceNavigationGeneration();
        cancelActiveAnchorTransactions('cancelled');
    }, [advanceNavigationGeneration, cancelActiveAnchorTransactions]);

    const applyExactScrollEvent = React.useCallback(
        (event: NativeSyntheticEvent<NativeScrollEvent> | undefined, forceRenderSync: boolean) => {
            const ne = event?.nativeEvent;
            if (!ne || !ne.contentOffset) return null;
            const prev = exactScrollGeometryRef.current;
            const nextExact = {
                scrollY: ne.contentOffset.y,
                viewportHeight:
                    ne.layoutMeasurement?.height && ne.layoutMeasurement.height > 0
                        ? ne.layoutMeasurement.height
                        : prev.viewportHeight,
                contentHeight:
                    typeof ne.contentSize?.height === 'number'
                        ? ne.contentSize.height
                        : prev.contentHeight,
                contentInsetTop:
                    typeof ne.contentInset?.top === 'number'
                        ? ne.contentInset.top
                        : prev.contentInsetTop,
                contentInsetBottom:
                    typeof ne.contentInset?.bottom === 'number'
                        ? ne.contentInset.bottom
                        : prev.contentInsetBottom,
            };
            exactScrollGeometryRef.current = nextExact;
            if (forceRenderSync || settledAnchorHoldRef.current !== null) {
                setRenderScrollState(nextExact);
            } else {
                setRenderScrollState((prevRender) => {
                    if (
                        Math.abs(prevRender.scrollY - nextExact.scrollY) < 12 &&
                        Math.abs(prevRender.viewportHeight - nextExact.viewportHeight) < 2 &&
                        Math.abs(prevRender.contentHeight - nextExact.contentHeight) < 2
                    ) {
                        return prevRender;
                    }
                    return nextExact;
                });
            }
            return nextExact;
        },
        [],
    );

    const handleScrollEndDrag = React.useCallback(
        (event?: NativeSyntheticEvent<NativeScrollEvent>) => {
            isUserDraggingRef.current = false;
            // S6: Sync exact native end geometry BEFORE flushing visibility!
            applyExactScrollEvent(event, true);
            tryCompleteSettledAnchorTakeover('scroll');
            void flushViewportVisibilityNow(true);
        },
        [applyExactScrollEvent, tryCompleteSettledAnchorTakeover, flushViewportVisibilityNow],
    );

    const handleMomentumScrollEnd = React.useCallback(
        (event?: NativeSyntheticEvent<NativeScrollEvent>) => {
            isUserDraggingRef.current = false;
            // S6: Sync exact native end geometry BEFORE flushing visibility!
            applyExactScrollEvent(event, true);
            tryCompleteSettledAnchorTakeover('scroll');
            void flushViewportVisibilityNow(true);
        },
        [applyExactScrollEvent, tryCompleteSettledAnchorTakeover, flushViewportVisibilityNow],
    );

    const handleScroll = React.useCallback(
        (event: NativeSyntheticEvent<NativeScrollEvent>) => {
            const nextExact = applyExactScrollEvent(event, false);
            if (!nextExact) return;

            // S5: If native settle was holding L3 waiting for JS scroll, check coverage now!
            if (settledAnchorHoldRef.current !== null) {
                tryCompleteSettledAnchorTakeover('scroll');
            }

            const bounds = computeVisibleContentBounds({
                platform: cachePlatform,
                scrollY: nextExact.scrollY,
                viewportHeight: nextExact.viewportHeight,
                contentInsetTop: nextExact.contentInsetTop,
                contentInsetBottom: nextExact.contentInsetBottom,
                bottomOcclusionPx: bottomOcclusionRef.current,
            });
            const physical = computePhysicalScrollGeometry({
                platform: cachePlatform,
                scrollY: nextExact.scrollY,
                viewportHeight: nextExact.viewportHeight,
                contentHeight: nextExact.contentHeight,
                contentInsetTop: nextExact.contentInsetTop,
                contentInsetBottom: nextExact.contentInsetBottom,
            });

            if (!visibilityThrottleTimerRef.current) {
                const owner = captureOwner();
                visibilityThrottleTimerRef.current = setTimeout(() => {
                    visibilityThrottleTimerRef.current = null;
                    if (!isOwnerCurrent(owner)) return;
                    if (
                        !isUserDraggingRef.current &&
                        Date.now() < programmaticScrollGuardUntilRef.current
                    ) {
                        // P0-2: Merge pending settlement after guard expires instead of silently dropping!
                        pendingPostGuardSettlementRef.current = true;
                        const remainingMs = Math.max(
                            16,
                            programmaticScrollGuardUntilRef.current - Date.now() + 16,
                        );
                        if (guardExpiryTimerRef.current) {
                            clearTimeout(guardExpiryTimerRef.current);
                        }
                        guardExpiryTimerRef.current = setTimeout(() => {
                            guardExpiryTimerRef.current = null;
                            if (!isOwnerCurrent(owner)) return;
                            if (pendingPostGuardSettlementRef.current) {
                                pendingPostGuardSettlementRef.current = false;
                                void flushViewportVisibilityNow(false);
                            }
                        }, remainingMs);
                        return;
                    }
                    void flushViewportVisibilityNow(isUserDraggingRef.current);
                }, 80);
            }

            const edge = resolvePaginationEdgeTrigger({
                snapshot: latestSnapshotRef.current,
                visibleBounds: bounds,
                totalContentHeight: nextExact.contentHeight,
                physicalDistanceFromBottomPx: physical.distanceFromBottomPx,
                isScrollingToTop: isScrollingToTopRef.current,
            });
            if (edge === 'older') {
                void handleLoadOlderPage();
            } else if (edge === 'newer') {
                void handleLoadNewerPage();
            }
        },
        [
            applyExactScrollEvent,
            tryCompleteSettledAnchorTakeover,
            cachePlatform,
            captureOwner,
            isOwnerCurrent,
            flushViewportVisibilityNow,
            handleLoadOlderPage,
            handleLoadNewerPage,
        ],
    );

    const handleContentSizeChange = React.useCallback(
        (_w: number, h: number) => {
            const prevH = exactScrollGeometryRef.current.contentHeight;
            exactScrollGeometryRef.current = {
                ...exactScrollGeometryRef.current,
                contentHeight: h,
            };
            const snap = latestSnapshotRef.current;
            if (
                snap.readingState.followLatest &&
                !snap.hasMoreNewer &&
                !isUserDraggingRef.current &&
                !isScrollingToTopRef.current &&
                !reconciledAnchorRef.current.anchorTransaction &&
                !settledAnchorHoldRef.current &&
                snap.items.length > 0
            ) {
                programmaticScrollGuardUntilRef.current = Date.now() + 260;
                scrollViewRef.current?.scrollToEnd({ animated: false });
                setIsPhysicallyAtBottom(true);
            }
            if (Math.abs(prevH - h) > 2 && scrollViewMeasuredRef.current) {
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 40 });
            }
        },
        [scheduleFinalViewportSettlement],
    );

    const handleScrollViewLayout = React.useCallback(
        (event: LayoutChangeEvent) => {
            const { width, height } = event.nativeEvent.layout;
            if (width <= 0 || height <= 0) return;

            let resized = false;
            if (!scrollViewMeasuredRef.current) {
                scrollViewMeasuredRef.current = true;
                setScrollViewMeasured(true);
            }
            if (Math.abs(scrollViewWidth - width) > 1) {
                setScrollViewWidth(width);
                resized = true;
            }
            if (Math.abs(exactScrollGeometryRef.current.viewportHeight - height) > 1) {
                const nextExact = {
                    ...exactScrollGeometryRef.current,
                    viewportHeight: height,
                };
                exactScrollGeometryRef.current = nextExact;
                setRenderScrollState(nextExact);
                resized = true;
            }
            if (resized) {
                // P0-2: Actively settle bottom boundary & `v` on viewport resize (e.g. 600px -> 300px)!
                scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 24 });
            }
        },
        [scrollViewWidth, scheduleFinalViewportSettlement],
    );

    const handleHeaderLayout = React.useCallback(
        (e: LayoutChangeEvent) => {
            const h = e.nativeEvent.layout.height;
            if (Math.abs(h - headerMeasuredHeightRef.current) > 1) {
                headerMeasuredHeightRef.current = h;
                setHeaderMeasuredHeight(h);
                if (scrollViewMeasuredRef.current) {
                    scheduleFinalViewportSettlement({ userInitiated: false, delayMs: 24 });
                }
            }
        },
        [scheduleFinalViewportSettlement],
    );

    // 15. Imperative Ref Handle
    React.useImperativeHandle(
        forwardedRef,
        () => ({
            getNativeDiagnostics: async () => {
                if (!nativeAnchorRef.current) {
                    return {
                        platform: 'fallback',
                        capabilityVersion: 0,
                        nativeAvailable: false,
                        route: 'JS_Fallback',
                        attachedScrollView: false,
                        scrollViewClass: 'none',
                        scrollY: exactScrollGeometryRef.current.scrollY,
                        contentHeight: exactScrollGeometryRef.current.contentHeight,
                        contentInsetTop: exactScrollGeometryRef.current.contentInsetTop,
                        contentInsetBottom: exactScrollGeometryRef.current.contentInsetBottom,
                        totalCompensations: 0,
                        negativeClampsCount: 0,
                    };
                }
                return nativeAnchorRef.current.getDiagnostics();
            },
            getDockDiagnostics: async () => {
                const dock = keyboardDockRef.current;
                if (!dock || typeof dock.getDockDiagnostics !== 'function') {
                    return null;
                }
                try {
                    return await dock.getDockDiagnostics();
                } catch {
                    return null;
                }
            },
            captureAnchor: async (itemId: string) => {
                if (!nativeAnchorRef.current) {
                    return { found: false, itemId };
                }
                return nativeAnchorRef.current.captureAnchor(itemId);
            },
            inspectItemGeometry: async (itemId: string, descendantTestId: string | null) => {
                if (!nativeAnchorRef.current) {
                    return { found: false, itemId, scrollY: 0, descendantFound: false };
                }
                return nativeAnchorRef.current.inspectItemGeometry(itemId, descendantTestId);
            },
            clearAnchor: async () => {
                cancelActiveAnchorTransactions('cancelled');
            },
            jumpToBottom: handleJumpToBottom,
            jumpToMainSeq: handleJumpToMainSeq,
            scrollToOffset: (y: number, animated = false) => {
                scrollViewRef.current?.scrollTo({ y, animated });
            },
            getRuntimeMetrics: () => ({
                effectiveDockId,
                totalItems: latestSnapshotRef.current.items.length,
                mountedCount: l3Window.mountedCount,
                mountStartIndex: l3Window.startIndex,
                mountEndIndex: l3Window.endIndex,
                topSpacerHeight: l3Window.topSpacerHeight,
                bottomSpacerHeight: l3Window.bottomSpacerHeight,
                scrollY: exactScrollGeometryRef.current.scrollY,
                contentHeight: exactScrollGeometryRef.current.contentHeight,
                viewportHeight: exactScrollGeometryRef.current.viewportHeight,
                viewportWidth: effectiveContentWidth,
                layoutSignature: layoutSignatureRef.current,
                windowEpoch: reconciledAnchor.windowEpoch,
                anchorLifecyclePhase: anchorPhase,
                anchorTransaction: reconciledAnchor.anchorTransaction,
                lastSettledEvent: lastSettledEventRef.current,
                settleEventCount: settleEventCountRef.current,
                otaFallbackActive: !nativeAnchorAvailable,
            }),
        }),
        [
            effectiveDockId,
            l3Window.mountedCount,
            l3Window.startIndex,
            l3Window.endIndex,
            l3Window.topSpacerHeight,
            l3Window.bottomSpacerHeight,
            effectiveContentWidth,
            reconciledAnchor.windowEpoch,
            reconciledAnchor.anchorTransaction,
            anchorPhase,
            nativeAnchorAvailable,
            cancelActiveAnchorTransactions,
            handleJumpToBottom,
            handleJumpToMainSeq,
        ],
    );

    const showJumpButton =
        snapshot.showJumpToBottomButton ||
        snapshot.hasMoreNewer ||
        (!isPhysicallyAtBottom && snapshot.items.length > 0);
    const jumpButtonBottomOffset =
        Platform.OS === 'ios' && composer && floatingComposer
            ? Math.max(composerMeasuredHeight, 68) +
              floatingComposerBottomInset(insets.bottom) +
              14
            : 18 + bottomInset;

    const listElement = (
        <View style={styles.listContainer}>
            <NativeChatScrollAnchorView
                ref={nativeAnchorRef}
                dockId={effectiveDockId}
                scrollsToTopEnabled={scrollsToTopEnabled}
                windowEpoch={reconciledAnchor.windowEpoch}
                anchorTransaction={reconciledAnchor.anchorTransaction}
                onAnchorSettled={handleAnchorSettled}
                onScrollsToTopChange={handleScrollsToTopChange}
                style={styles.anchorContainer}
            >
                <ScrollView
                    ref={scrollViewRef}
                    testID={`${testID}-scrollview`}
                    style={styles.scrollView}
                    contentContainerStyle={[
                        styles.scrollContent,
                        {
                            paddingTop: topInset,
                            paddingBottom: floatingBottomSpace,
                        },
                    ]}
                    contentInsetAdjustmentBehavior="automatic"
                    scrollsToTop={scrollsToTopEnabled}
                    keyboardShouldPersistTaps="handled"
                    keyboardDismissMode="interactive"
                    scrollEventThrottle={16}
                    onLayout={handleScrollViewLayout}
                    onScroll={handleScroll}
                    onScrollBeginDrag={handleScrollBeginDrag}
                    onScrollEndDrag={handleScrollEndDrag}
                    onMomentumScrollEnd={handleMomentumScrollEnd}
                    onContentSizeChange={handleContentSizeChange}
                >
                    <View onLayout={handleHeaderLayout}>
                        {ListHeaderComponent}
                        {snapshot.hasMoreOlder ? (
                            <View style={styles.edgeBar}>
                                {snapshot.isLoadingOlder ? (
                                    <ActivityIndicator size="small" color="#007AFF" />
                                ) : (
                                    <Pressable
                                        testID="chat-v2-load-older"
                                        onPress={handleLoadOlderPage}
                                        style={[styles.edgeButton, dark && styles.edgeButtonDark]}
                                    >
                                        <Text style={styles.edgeButtonText}>
                                            Load older messages
                                        </Text>
                                    </Pressable>
                                )}
                            </View>
                        ) : null}
                    </View>

                    {snapshot.isLoadingInitial && snapshot.items.length === 0 ? (
                        <View style={styles.emptyContainer}>
                            <ActivityIndicator size="small" color="#007AFF" />
                            <Text style={[styles.emptyText, dark && styles.subtextDark]}>
                                Loading conversation...
                            </Text>
                        </View>
                    ) : null}

                    {l3Window.topSpacerHeight > 0 ? (
                        <View
                            testID="chat-v2-top-spacer"
                            style={{ height: l3Window.topSpacerHeight }}
                        />
                    ) : null}

                    {mountedItems.map((item) => {
                        const turnId =
                            item.kind === 'main' && item.row.itemType === 'turn_process'
                                ? (item.row.turnId ?? undefined)
                                : undefined;
                        const cardId =
                            item.kind === 'main' && item.row.itemType === 'card'
                                ? (item.row.cardId ?? undefined)
                                : undefined;
                        const tailAttachments = ephemeralTailByAfterKey.get(item.key);

                        return (
                            <React.Fragment key={item.key}>
                                <ChatListV2NativeRow
                                    store={store}
                                    renderGeneration={currentRenderGeneration}
                                    item={item}
                                    capturedEpoch={snapshot.cacheEpoch}
                                    layoutSignature={layoutSignature}
                                    isExpandedTurn={
                                        turnId ? expandedTurnIdSet.has(turnId) : false
                                    }
                                    processSubscriptionState={
                                        turnId
                                            ? snapshot.processSubscriptionStates[turnId]
                                            : undefined
                                    }
                                    processError={
                                        turnId ? snapshot.processErrorsByTurn[turnId] : null
                                    }
                                    processHasMoreOlder={
                                        turnId
                                            ? Boolean(snapshot.processHasMoreOlderByTurn[turnId])
                                            : false
                                    }
                                    processHasMoreNewer={
                                        turnId
                                            ? Boolean(snapshot.processHasMoreNewerByTurn[turnId])
                                            : false
                                    }
                                    cardFeedback={cardId ? (cardFeedbackById[cardId] ?? null) : null}
                                    cardSubmitting={
                                        cardId ? Boolean(cardSubmittingById[cardId]) : false
                                    }
                                    onRowLayout={handleRowLayout}
                                    onToggleTurnExpand={handleToggleTurnExpand}
                                    onRetryTurn={handleRetryTurn}
                                    onLoadOlderProcess={handleLoadOlderProcess}
                                    onLoadNewerProcess={handleLoadNewerProcess}
                                    onJumpLatestProcess={handleJumpLatestProcess}
                                    onRespondCard={handleRespondCard}
                                    onLoadMissingBoundary={handleJumpToMainSeq}
                                    dark={dark}
                                />
                                {tailAttachments
                                    ? tailAttachments.map((att) => (
                                          <ChatListV2EphemeralTailRow
                                              key={`ephemeral-tail:${att.turnId}:${att.mode}`}
                                              store={store}
                                              renderGeneration={currentRenderGeneration}
                                              capturedEpoch={snapshot.cacheEpoch}
                                              layoutSignature={layoutSignature}
                                              attachment={att}
                                              onTailLayout={handleEphemeralTailLayout}
                                              onJumpLatestProcess={handleJumpLatestProcess}
                                              dark={dark}
                                          />
                                      ))
                                    : null}
                            </React.Fragment>
                        );
                    })}

                    {l3Window.bottomSpacerHeight > 0 ? (
                        <View
                            testID="chat-v2-bottom-spacer"
                            style={{ height: l3Window.bottomSpacerHeight }}
                        />
                    ) : null}

                    {snapshot.hasMoreNewer ? (
                        <View style={styles.edgeBar}>
                            {snapshot.isLoadingNewer ? (
                                <ActivityIndicator size="small" color="#007AFF" />
                            ) : (
                                <Pressable
                                    testID="chat-v2-load-newer"
                                    onPress={handleLoadNewerPage}
                                    style={[styles.edgeButton, dark && styles.edgeButtonDark]}
                                >
                                    <Text style={styles.edgeButtonText}>Load newer messages</Text>
                                </Pressable>
                            )}
                        </View>
                    ) : null}

                    {ListFooterComponent}
                </ScrollView>
            </NativeChatScrollAnchorView>

            {/* Minimap Toggle Button */}
            {showMinimapToggle ? (
                <Pressable
                    testID="chat-v2-minimap-toggle"
                    onPress={() => setMinimapOpen(!minimapOpen)}
                    style={[
                        styles.minimapToggleButton,
                        dark && styles.floatingButtonDark,
                        { top: Math.max(12, topInset + 12) },
                    ]}
                >
                    <Ionicons name="map-outline" size={16} color="#007AFF" />
                    <Text style={styles.minimapToggleCount}>{snapshot.landmarks.length}</Text>
                </Pressable>
            ) : null}

            {/* Deferred Minimap Landmark Drawer */}
            <ChatListV2NativeMinimap
                visible={minimapOpen}
                firstStableFrameNotified={snapshot.firstStableFrameNotified}
                landmarks={snapshot.landmarks}
                landmarksLoading={snapshot.landmarksLoading}
                landmarksHasMore={snapshot.landmarksHasMore}
                activeAnchorMainSeq={snapshot.readingState.anchorMainSeq}
                onJumpToMainSeq={handleJumpToMainSeq}
                onLoadOlderLandmarks={handleLoadOlderLandmarks}
                onClose={() => setMinimapOpen(false)}
                topOffset={Math.max(54, topInset + 54)}
                bottomOffset={jumpButtonBottomOffset + 56}
                dark={dark}
            />

            {/* Bottom-Right Floating `v` Jump-to-Bottom Button with Exact Unread Badge */}
            {showJumpButton ? (
                <Pressable
                    testID="chat-v2-jump-to-bottom"
                    onPress={handleJumpToBottom}
                    style={[
                        styles.jumpToBottomButton,
                        dark && styles.floatingButtonDark,
                        { bottom: jumpButtonBottomOffset },
                    ]}
                >
                    {snapshot.unreadBadgeLabel ? (
                        <View testID="chat-v2-unread-badge" style={styles.unreadBadge}>
                            <Text style={styles.unreadBadgeText}>{snapshot.unreadBadgeLabel}</Text>
                        </View>
                    ) : null}
                    <Ionicons
                        name="chevron-down"
                        size={20}
                        color={dark ? '#F2F2F7' : '#1C1C1E'}
                    />
                </Pressable>
            ) : null}
        </View>
    );

    if (!composer) {
        return (
            <View testID={testID} style={[styles.root, style]}>
                {listElement}
            </View>
        );
    }

    // iOS with explicit KeyboardDock (Liquid Glass bottom scroll edge effect + UIKit keyboardLayoutGuide)
    if (Platform.OS === 'ios' && KeyboardDock && floatingComposer) {
        const dockBottomInset = floatingComposerBottomInset(insets.bottom);
        return (
            <View testID={testID} style={[styles.root, style]}>
                {listElement}
                <KeyboardDock
                    ref={keyboardDockRef}
                    scrollViewId={effectiveDockId}
                    keyboardOffset={Math.max(0, dockBottomInset - COMPOSER_MARGIN)}
                    style={[styles.floatingDock, { paddingBottom: dockBottomInset }]}
                    onLayout={(e) => {
                        const h = e.nativeEvent.layout.height;
                        if (Math.abs(h - composerMeasuredHeight) > 1) {
                            setComposerMeasuredHeight(h);
                        }
                    }}
                >
                    {composer}
                </KeyboardDock>
            </View>
        );
    }

    // Android / non-floating fallback: KeyboardStickyView WITHOUT stacking KeyboardAvoidingView
    return (
        <View testID={testID} style={[styles.root, style]}>
            {listElement}
            <KeyboardStickyView
                offset={{
                    opened:
                        Platform.OS === 'ios'
                            ? Math.max(0, insets.bottom - COMPOSER_MARGIN)
                            : insets.bottom,
                }}
            >
                <View
                    style={{ paddingBottom: Math.max(COMPOSER_MARGIN, insets.bottom) }}
                    onLayout={(e) => {
                        const h = e.nativeEvent.layout.height;
                        if (Math.abs(h - composerMeasuredHeight) > 1) {
                            setComposerMeasuredHeight(h);
                        }
                    }}
                >
                    {composer}
                </View>
            </KeyboardStickyView>
        </View>
    );
}

export const ChatListV2 = React.forwardRef(ChatListV2Inner) as <TDecrypted = unknown>(
    props: ChatListV2Props<TDecrypted> & { ref?: React.Ref<ChatListV2Ref> },
) => React.ReactElement;

const styles = StyleSheet.create({
    root: {
        flex: 1,
    },
    listContainer: {
        flex: 1,
        minHeight: 0,
    },
    anchorContainer: {
        flex: 1,
    },
    scrollView: {
        flex: 1,
    },
    scrollContent: {
        flexGrow: 1,
    },
    floatingDock: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
    },
    edgeBar: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 10,
    },
    edgeButton: {
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: 14,
        backgroundColor: 'rgba(0,122,255,0.12)',
    },
    edgeButtonDark: {
        backgroundColor: 'rgba(10,132,255,0.22)',
    },
    edgeButtonText: {
        fontSize: 12,
        fontWeight: '600',
        color: '#007AFF',
    },
    emptyContainer: {
        paddingVertical: 48,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
    },
    emptyText: {
        fontSize: 13,
        color: '#636366',
    },
    subtextDark: {
        color: '#AEAEB2',
    },
    minimapToggleButton: {
        position: 'absolute',
        right: 12,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 16,
        backgroundColor: 'rgba(255,255,255,0.92)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(60,60,67,0.18)',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.12,
        shadowRadius: 6,
        elevation: 4,
        zIndex: 20,
    },
    minimapToggleCount: {
        fontSize: 11,
        fontWeight: '700',
        color: '#007AFF',
    },
    jumpToBottomButton: {
        position: 'absolute',
        right: 14,
        width: 42,
        height: 42,
        borderRadius: 21,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(255,255,255,0.95)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(60,60,67,0.18)',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.16,
        shadowRadius: 8,
        elevation: 6,
        zIndex: 25,
    },
    floatingButtonDark: {
        backgroundColor: 'rgba(44,44,46,0.94)',
        borderColor: 'rgba(255,255,255,0.18)',
    },
    unreadBadge: {
        position: 'absolute',
        top: -9,
        minWidth: 22,
        height: 18,
        paddingHorizontal: 5,
        borderRadius: 9,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#007AFF',
    },
    unreadBadgeText: {
        fontSize: 10,
        fontWeight: '800',
        color: '#FFFFFF',
    },
});
