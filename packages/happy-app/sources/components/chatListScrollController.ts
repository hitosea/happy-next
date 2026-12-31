import { CHAT_JUMP_TOP_MARGIN_PX, resolveMessageJumpViewport } from './chatListVirtualModel';

export { CHAT_JUMP_TOP_MARGIN_PX };

/** Keep native chat's follow-tail decision and return-to-bottom button on the same pixel boundary. */
export const CHAT_END_THRESHOLD_PX = 100;
export const CHAT_HISTORY_THRESHOLD = 0.5;

// Match ChatList.web.tsx: short returns are readable animations; long ones skip the history.
const CHAT_END_ANIMATION_MAX_VIEWPORTS = 3;

export function chatScrollToEndOptions(metrics: {
    contentLength: number;
    scroll: number;
    scrollLength: number;
}): { animated: boolean } {
    const distance = Math.max(0, metrics.contentLength - metrics.scroll - metrics.scrollLength);
    return {
        animated: metrics.scrollLength > 0 && distance > 1
            && distance <= CHAT_END_ANIMATION_MAX_VIEWPORTS * metrics.scrollLength,
    };
}

// This controls HOW an eligible automatic follow scrolls, not WHEN it follows. When is
// useChatStickToEnd's call (the reader's last move), with the 100px maintainScrollAtEndThreshold
// still required on top, so reading history never opts into it.
export const CHAT_MAINTAIN_SCROLL_AT_END = { animated: true } as const;


export function chatEndThreshold(viewportHeight: number): number {
    return viewportHeight > 0 ? CHAT_END_THRESHOLD_PX / viewportHeight : 0;
}

/** Wait at most one second; null means React/LegendList still has the previous dataset. */
export async function waitForChatHistoryLayout(options: {
    readGeometry: () => string | null;
    isCancelled: () => boolean;
}): Promise<boolean> {
    let previousGeometry: string | null = null;
    for (let attempt = 0; attempt < 20 && !options.isCancelled(); attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        if (options.isCancelled()) return false;
        const geometry = options.readGeometry();
        if (geometry !== null && geometry === previousGeometry) return true;
        previousGeometry = geometry;
    }
    return false;
}

type HistorySnapshot = {
    oldestSeq: number | null;
    hasMore: boolean;
    nearStart: boolean;
};

/**
 * LegendList's reached-edge latch does not automatically refill a short page while still near the
 * edge. Continue explicitly, but only after the previous page has committed and layout has settled.
 * Minimap jumps share loadNext(), so both entry points use the same in-flight page.
 */
export function createChatHistoryPager(options: {
    read: () => HistorySnapshot;
    loadMore: () => void | Promise<void>;
    waitForLayout: () => Promise<boolean>;
    isJumping: () => boolean;
    onError: (error: unknown) => void;
    maxAutoPages?: number;
}) {
    let disposed = false;
    let inFlight: Promise<boolean> | null = null;
    let autoLoad: Promise<void> | null = null;

    function loadNext(): Promise<boolean> {
        if (disposed) return Promise.resolve(false);
        if (inFlight) return inFlight;
        const before = options.read();
        if (!before.hasMore || before.oldestSeq === null) return Promise.resolve(false);
        const beforeSeq = before.oldestSeq;
        // Defer invocation so even synchronous callbacks/re-entrant edge events see the lock.
        inFlight = Promise.resolve().then(async () => {
            if (disposed) return false;
            try {
                await options.loadMore();
                if (disposed) return false;
                const after = options.read();
                // A swallowed network error or an unavailable decryptor must not start a loop.
                if (after.oldestSeq === null || after.oldestSeq >= beforeSeq) return false;
                return true;
            } catch (error) {
                if (!disposed) options.onError(error);
                return false;
            }
        }).finally(() => { inFlight = null; });
        return inFlight;
    }

    function loadNearStart(): Promise<void> {
        if (autoLoad) return autoLoad;
        autoLoad = Promise.resolve().then(async () => {
            for (let page = 0; page < (options.maxAutoPages ?? 20); page++) {
                if (disposed || options.isJumping() || !options.read().nearStart) break;
                if (!await loadNext() || disposed || options.isJumping()) break;
                // Only automatic refill needs settled geometry. A far minimap jump must not
                // pay the native measurement delay on every intermediate history page.
                try {
                    if (!await options.waitForLayout()) break;
                } catch (error) {
                    if (!disposed) options.onError(error);
                    break;
                }
            }
        }).finally(() => { autoLoad = null; });
        return autoLoad;
    }

    return { loadNext, loadNearStart, dispose: () => { disposed = true; } };
}

/** Maximum acceptable scroll drift (px) for a native message jump to count as landed. */
export const CHAT_JUMP_LAND_TOLERANCE_PX = 4;

export interface NativeJumpAlignment {
    viewPosition: number;
    viewOffset: number;
    viewPositionFallback?: 'start';
    /** True when the target exceeds the usable viewport and is top-aligned from its beginning. */
    topAligned: boolean;
}

/**
 * Computes `LegendList.scrollToIndex` alignment parameters for jumping to a message:
 * - Short messages that fit within the usable viewport (between `topInset` and `bottomInset`,
 *   with `topMargin` breathing room) are centered in that usable area.
 * - Tall messages that exceed the usable viewport are top-aligned at `topInset + effectiveMargin`
 *   so the reader starts from the beginning of the message instead of landing mid-message.
 * - Before the row is measured (`itemSize == null`), uses centered alignment with
 *   `viewPositionFallback: 'start'` so the initial jump mounts the target near the viewport while
 *   letting the settle loop refine alignment once native layout reports the exact height.
 */
export function computeNativeJumpAlignment(params: {
    viewportHeight: number;
    itemSize?: number;
    topInset?: number;
    bottomInset?: number;
    topMargin?: number;
}): NativeJumpAlignment {
    const { topInsetPx, topMarginPx, topAligned } = resolveMessageJumpViewport({
        viewportHeightPx: params.viewportHeight,
        entryHeightPx: params.itemSize,
        topInsetPx: params.topInset,
        bottomInsetPx: params.bottomInset,
        topMarginPx: params.topMargin ?? CHAT_JUMP_TOP_MARGIN_PX,
    });

    if (topAligned) {
        return {
            viewPosition: 0,
            viewOffset: topInsetPx + topMarginPx,
            topAligned: true,
        };
    }

    return {
        viewPosition: 0.5,
        viewOffset: topInsetPx / 2,
        viewPositionFallback: 'start',
        topAligned: false,
    };
}

/**
 * Predicts the clamped scroll offset `LegendList.scrollToIndex` should settle at for a measured row.
 * Matches LegendList's `calculateOffsetWithOffsetPosition` + `clampScrollOffset` geometry.
 */
export function computeNativeJumpExpectedOffset(params: {
    itemPosition: number;
    itemSize: number;
    headerSize: number;
    viewportHeight: number;
    contentLength: number;
    topInset?: number;
    bottomInset?: number;
    topMargin?: number;
}): number {
    const alignment = computeNativeJumpAlignment(params);
    const bottomInset = Math.max(0, params.bottomInset ?? 0);
    const viewportHeight = Math.max(0, params.viewportHeight);
    const itemTop = params.itemPosition + Math.max(0, params.headerSize);

    // When `!alignment.topAligned`, `itemSize <= usableHeight <= viewportHeight - bottomInset`,
    // so `viewportHeight - bottomInset - itemSize >= 0` holds and LegendList keeps `viewPosition`.
    const offset = alignment.topAligned
        ? itemTop - alignment.viewOffset
        : itemTop - alignment.viewOffset - alignment.viewPosition * (viewportHeight - bottomInset - params.itemSize);

    const maxOffset = Math.max(0, params.contentLength - viewportHeight);
    return Math.min(maxOffset, Math.max(0, offset));
}

export interface NativeJumpListSnapshot {
    scroll: number;
    scrollLength: number;
    contentLength: number;
    headerSize: number;
    topInset: number;
    bottomInset: number;
    indexByKey: (key: string) => number | undefined;
    measuredSizeByKey: (key: string) => number | undefined;
    positionAtIndex: (index: number) => number | undefined;
}

export interface NativeJumpScrollCall {
    index: number;
    animated: boolean;
    viewPosition: number;
    viewOffset: number;
    viewPositionFallback?: 'start';
}

/**
 * Coordinates native `LegendList` message jumps so they:
 * 1. Wait until the list is ready (`onReady`) instead of racing `initialScrollAtEnd`.
 * 2. Jump without animation so distant rows are not measured frame-by-frame mid-flight.
 * 3. Re-align once the target and surrounding rows finish native layout measurement, switching tall
 *    messages to top-alignment and correcting drift caused by estimated item sizes.
 * 4. Yield immediately when cancelled (e.g. user drag, new jump, scroll-to-bottom, unmount).
 */
export function createNativeJumpSettler<TTarget>(options: {
    isListReady: () => boolean;
    resolveKey: (target: TTarget) => string | null;
    revealFolded: (target: TTarget) => void;
    readList: () => NativeJumpListSnapshot | null;
    scrollToIndex: (call: NativeJumpScrollCall) => void;
    resolveNearestFallback?: (target: TTarget) => TTarget | null;
    intervalMs?: number;
    maxMissingAttempts?: number;
    maxSettleAttempts?: number;
    readyTimeoutMs?: number;
    requiredStableChecks?: number;
    tolerancePx?: number;
}) {
    const intervalMs = options.intervalMs ?? 60;
    const maxMissingAttempts = options.maxMissingAttempts ?? 20;
    const maxSettleAttempts = options.maxSettleAttempts ?? 20;
    const readyTimeoutMs = options.readyTimeoutMs ?? 3000;
    const requiredStableChecks = options.requiredStableChecks ?? 2;
    const tolerancePx = options.tolerancePx ?? CHAT_JUMP_LAND_TOLERANCE_PX;

    let token = 0;
    let disposed = false;
    let settling = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    let waitingForReady: { token: number; target: TTarget; allowNearestFallback: boolean } | null = null;

    const clearTimers = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        if (readyTimer !== null) {
            clearTimeout(readyTimer);
            readyTimer = null;
        }
    };

    const finish = (activeToken: number) => {
        if (activeToken !== token) return;
        clearTimers();
        waitingForReady = null;
        settling = false;
    };

    const cancel = () => {
        token++;
        clearTimers();
        waitingForReady = null;
        settling = false;
    };

    const runLoop = (activeToken: number, target: TTarget, allowNearestFallback: boolean) => {
        let missingAttempts = 0;
        let settleAttempts = 0;
        let dispatches = 0;
        let stableChecks = 0;
        let lastIndex: number | null = null;
        let lastMeasuredSize: number | undefined = undefined;
        let lastItemPosition: number | undefined = undefined;
        let lastTopAligned: boolean | null = null;
        let lastDispatchSignature: string | null = null;
        let repeatedDispatchCount = 0;

        const scheduleNext = () => {
            if (disposed || activeToken !== token) return;
            timer = setTimeout(step, intervalMs);
        };

        const step = () => {
            timer = null;
            if (disposed || activeToken !== token) return;

            const key = options.resolveKey(target);
            const list = options.readList();
            const listIndex = key !== null && list ? list.indexByKey(key) : undefined;

            if (key === null || !list || listIndex === undefined || list.scrollLength <= 0) {
                if (key === null) {
                    options.revealFolded(target);
                }
                missingAttempts++;
                if (missingAttempts >= maxMissingAttempts) {
                    if (allowNearestFallback && options.resolveNearestFallback) {
                        const fallback = options.resolveNearestFallback(target);
                        if (fallback !== null) {
                            runLoop(activeToken, fallback, false);
                            return;
                        }
                    }
                    finish(activeToken);
                    return;
                }
                scheduleNext();
                return;
            }

            settleAttempts++;
            const measuredSize = list.measuredSizeByKey(key);
            const itemPosition = list.positionAtIndex(listIndex);
            const alignment = computeNativeJumpAlignment({
                viewportHeight: list.scrollLength,
                itemSize: measuredSize,
                topInset: list.topInset,
                bottomInset: list.bottomInset,
            });

            let expectedOffset: number | null = null;
            if (measuredSize !== undefined && itemPosition !== undefined) {
                expectedOffset = computeNativeJumpExpectedOffset({
                    itemPosition,
                    itemSize: measuredSize,
                    headerSize: list.headerSize,
                    viewportHeight: list.scrollLength,
                    contentLength: list.contentLength,
                    topInset: list.topInset,
                    bottomInset: list.bottomInset,
                });
            }

            const indexChanged = lastIndex !== null && listIndex !== lastIndex;
            const becameMeasured = lastMeasuredSize === undefined && measuredSize !== undefined;
            const sizeChanged = measuredSize !== undefined
                && lastMeasuredSize !== undefined
                && Math.abs(measuredSize - lastMeasuredSize) > 1;
            const positionChanged = itemPosition !== undefined
                && lastItemPosition !== undefined
                && Math.abs(itemPosition - lastItemPosition) > 1;
            const alignmentChanged = lastTopAligned !== null && alignment.topAligned !== lastTopAligned;
            const offsetDrifted = expectedOffset !== null
                && Math.abs(list.scroll - expectedOffset) > tolerancePx;

            const needsDispatch = dispatches === 0
                || indexChanged
                || becameMeasured
                || sizeChanged
                || positionChanged
                || alignmentChanged
                || offsetDrifted
                || (measuredSize === undefined && settleAttempts % 3 === 0);

            let dispatched = false;
            if (needsDispatch) {
                const signature = [
                    listIndex,
                    Math.round(itemPosition ?? -1),
                    Math.round(measuredSize ?? -1),
                    Math.round(expectedOffset ?? -1),
                    Math.round(list.scroll),
                    alignment.topAligned ? 1 : 0,
                ].join(':');
                const sameAsLast = signature === lastDispatchSignature;
                // Stop hammering scrollToIndex if geometry & scroll stopped changing across retries
                // (e.g. a small constant difference between estimated and measured header height).
                const exhaustedIdenticalRetry = sameAsLast && measuredSize !== undefined && repeatedDispatchCount >= 2;
                if (!exhaustedIdenticalRetry) {
                    dispatches++;
                    dispatched = true;
                    stableChecks = 0;
                    repeatedDispatchCount = sameAsLast ? repeatedDispatchCount + 1 : 1;
                    lastDispatchSignature = signature;
                    options.scrollToIndex({
                        index: listIndex,
                        animated: false,
                        viewPosition: alignment.viewPosition,
                        viewOffset: alignment.viewOffset,
                        ...(alignment.viewPositionFallback ? { viewPositionFallback: alignment.viewPositionFallback } : {}),
                    });
                }
            }

            lastIndex = listIndex;
            if (measuredSize !== undefined) lastMeasuredSize = measuredSize;
            if (itemPosition !== undefined) lastItemPosition = itemPosition;
            lastTopAligned = alignment.topAligned;

            if (!dispatched && dispatches > 0 && measuredSize !== undefined) {
                stableChecks++;
                if (stableChecks >= requiredStableChecks) {
                    finish(activeToken);
                    return;
                }
            }

            if (settleAttempts >= maxSettleAttempts) {
                finish(activeToken);
                return;
            }

            scheduleNext();
        };

        step();
    };

    const start = (target: TTarget, allowNearestFallback = true) => {
        if (disposed) return;
        const activeToken = ++token;
        clearTimers();
        waitingForReady = null;
        settling = true;

        // Expand any folded row up front so React can commit it while the list finishes initial layout.
        if (options.resolveKey(target) === null) {
            options.revealFolded(target);
        }

        if (!options.isListReady()) {
            waitingForReady = { token: activeToken, target, allowNearestFallback };
            readyTimer = setTimeout(() => {
                readyTimer = null;
                if (disposed || waitingForReady?.token !== activeToken) return;
                const pending = waitingForReady;
                waitingForReady = null;
                runLoop(activeToken, pending.target, pending.allowNearestFallback);
            }, readyTimeoutMs);
            return;
        }

        runLoop(activeToken, target, allowNearestFallback);
    };

    const notifyListReady = () => {
        if (disposed || !waitingForReady) return;
        const pending = waitingForReady;
        waitingForReady = null;
        clearTimers();
        if (pending.token !== token) return;
        runLoop(pending.token, pending.target, pending.allowNearestFallback);
    };

    return {
        start,
        notifyListReady,
        cancel,
        isSettling: () => settling,
        dispose: () => {
            disposed = true;
            cancel();
        },
    };
}
