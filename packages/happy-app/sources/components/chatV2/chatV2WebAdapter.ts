/**
 * Pure Web Virtual Layout, Safari Overscroll Protection, Bidirectional Compensation,
 * Real-DOM Viewport Sampling, Bounded Paging Arbitration, and Phase 1 Epoch-Contract Adapter
 * for `ChatListV2.web.tsx`.
 *
 * Zero React runtime dependencies — designed for exhaustive Vitest & real-DOM verification
 * across Chrome and macOS Safari/WebKit.
 */

import {
    type LayoutModel,
    buildLayoutModel,
    computeVisibleRange,
    distanceToCenterEntry,
    entryBottomFromBottom,
    entryTopFromBottom,
    pickCompensationAnchor,
    shiftForAnchorLine,
} from '@/components/chatListVirtualModel';
import {
    type ScrollElementLike,
    resolveRefusedWrite,
} from '@/components/scrollDistanceController';
import {
    type AnchorTransaction,
    type BottomVisibleBoundary,
    type ChatListV2Snapshot,
    type EphemeralStreamSlotState,
    type JumpToBottomHint,
    type MainSeq,
    type MockDecodedPayload,
    type ProjectedTimelineItem,
    type ReadingViewState,
    type RowHeightCacheKey,
    type SessionMainMessageV2,
    type V2RowHeightLayoutFilter,
    type ViewportVisibilityUpdate,
    formatLayoutSignature,
    formatRowHeightCacheKey,
    resolveBottomVisibleBoundary,
} from '@/sync/chatV2';

// ============================================================================
// 1. Constants & Versioned Row Height Helpers (P1-5)
// ============================================================================

export const CHAT_V2_WEB_RENDERER_VERSION = 'web-v2-2';
export const CHAT_V2_WEB_LAYOUT_MODE = 'default';
export const CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX = 24;
export const CHAT_V2_WEB_OLDER_LOAD_THRESHOLD_PX = 640;
export const CHAT_V2_WEB_NEWER_LOAD_THRESHOLD_PX = 480;
export const CHAT_V2_WEB_OVERSCAN_ROWS = 10;
export const CHAT_V2_WEB_DEFAULT_ESTIMATE_PX = 96;
export const CHAT_V2_WEB_MAX_PAGING_RETRIES = 2;
export const CHAT_V2_WEB_PAGING_RETRY_BASE_MS = 400;
export const CHAT_V2_WEB_PAGING_RETRY_MAX_MS = 3200;

/** Quantizes viewport width to 8px buckets so tiny sub-pixel jitters do not fragment height cache. */
export function quantizeEffectiveWidth(widthPx: number): number {
    if (!Number.isFinite(widthPx) || widthPx <= 0) return 800;
    return Math.max(240, Math.round(widthPx / 8) * 8);
}

export function createWebRowHeightLayoutFilter(
    effectiveWidthPx: number,
    fontScale = 1,
): V2RowHeightLayoutFilter {
    return {
        effectiveWidth: quantizeEffectiveWidth(effectiveWidthPx),
        fontScale:
            Number.isFinite(fontScale) && fontScale > 0
                ? Math.round(fontScale * 100) / 100
                : 1,
        rendererVersion: CHAT_V2_WEB_RENDERER_VERSION,
        layoutMode: CHAT_V2_WEB_LAYOUT_MODE,
        platform: 'web',
    };
}

export function getWebLayoutSignature(filter: V2RowHeightLayoutFilter): string {
    return formatLayoutSignature(filter);
}

export function estimateTimelineItemHeightPx(item: ProjectedTimelineItem): number {
    if (item.kind === 'process_boundary_placeholder') return 56;
    if (item.kind === 'process') {
        if (item.row.partKind === 'tool' || item.row.partKind === 'tool_result') return 72;
        return 60;
    }
    switch (item.row.itemType) {
        case 'turn_process':
            return 56;
        case 'card':
            return 144;
        case 'event':
            return 52;
        case 'user':
            return 84;
        case 'assistant':
            return 140;
        default:
            return CHAT_V2_WEB_DEFAULT_ESTIMATE_PX;
    }
}

/** Builds a versioned `RowHeightCacheKey` for persisted main/process items. */
export function buildWebRowHeightKey(
    item: ProjectedTimelineItem,
    accountKey: string,
    sessionId: string,
    layoutFilter: V2RowHeightLayoutFilter,
): RowHeightCacheKey | null {
    if (item.kind === 'process_boundary_placeholder') return null;
    if (item.kind === 'main') {
        return {
            accountKey,
            sessionId,
            stream: 'main',
            id: item.row.id,
            rowRevision: item.row.rowRevision,
            ...layoutFilter,
        };
    }
    return {
        accountKey,
        sessionId,
        stream: 'process',
        id: item.row.id,
        rowRevision: item.row.rowRevision,
        ...layoutFilter,
    };
}

/**
 * Computes the canonical versioned height cache key string using shared `formatRowHeightCacheKey`
 * so width, fontScale, rendererVersion, layoutMode, and `rowRevision` changes automatically
 * invalidate stale cached heights (P1-5).
 */
export function getVersionedItemHeightKey(
    item: ProjectedTimelineItem,
    accountKey: string,
    sessionId: string,
    layoutFilter: V2RowHeightLayoutFilter,
): string {
    const keyObj = buildWebRowHeightKey(item, accountKey, sessionId, layoutFilter);
    if (keyObj) {
        return formatRowHeightCacheKey(keyObj);
    }
    return `ephemeral_placeholder:${item.key}:${formatLayoutSignature(layoutFilter)}`;
}

/**
 * Builds the bottom-anchored layout model.
 * Supports lookup either by canonical versioned height key (preferred, P1-5) OR legacy `item.key`.
 */
export function buildV2LayoutModel(args: {
    items: readonly ProjectedTimelineItem[];
    measuredHeightsByKey: Readonly<Record<string, number>>;
    accountKey?: string;
    sessionId?: string;
    layoutFilter?: V2RowHeightLayoutFilter;
    defaultEstimatePx?: number;
}): LayoutModel {
    const { items, measuredHeightsByKey, accountKey, sessionId, layoutFilter } = args;
    const keys: string[] = new Array(items.length);
    const mergedHeights: Record<string, number> = {};
    const fallback = args.defaultEstimatePx ?? CHAT_V2_WEB_DEFAULT_ESTIMATE_PX;

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        keys[i] = item.key;
        let measured: number | undefined;
        if (accountKey && sessionId && layoutFilter) {
            const versionedKey = getVersionedItemHeightKey(
                item,
                accountKey,
                sessionId,
                layoutFilter,
            );
            measured = measuredHeightsByKey[versionedKey];
        }
        if (measured == null) {
            measured = measuredHeightsByKey[item.key];
        }
        mergedHeights[item.key] =
            measured != null && measured > 0 ? measured : estimateTimelineItemHeightPx(item);
    }

    return buildLayoutModel({
        keys,
        measuredHeightsByKey: mergedHeights,
        estimateHeightPx: fallback,
    });
}

// ============================================================================
// 2. Safari Overscroll Protection & Safe Reverse Coordinate Controller (P1-6)
// ============================================================================

/**
 * Safari rubber-band overscroll protection for `flex-direction: column-reverse` scrollers:
 * - Visual bottom is `scrollTop = 0`.
 * - Scrolling UP toward older content makes `scrollTop` negative down to `-maxDistance`.
 * - On macOS/iOS Safari, elastic rubber-banding past the bottom produces POSITIVE `scrollTop > 0`,
 *   and past the top produces `scrollTop < -maxDistance`.
 */
export function clampReverseDistanceFromBottom(
    scrollTop: number,
    scrollHeight: number,
    clientHeight: number,
): number {
    const maxDistance = Math.max(0, scrollHeight - clientHeight);
    const raw = -scrollTop;
    if (!Number.isFinite(raw)) return 0;
    if (raw <= 0) return 0;
    if (raw >= maxDistance) return maxDistance;
    return raw;
}

export function isReverseScrollerOverscrolling(
    scrollTop: number,
    scrollHeight: number,
    clientHeight: number,
    tolerancePx = 0.5,
): boolean {
    const maxDistance = Math.max(0, scrollHeight - clientHeight);
    const rawNeg = -scrollTop;
    if (!Number.isFinite(rawNeg)) return false;
    return rawNeg < -tolerancePx || rawNeg > maxDistance + tolerancePx;
}

export function isReverseScrollerAtBottom(
    scrollTop: number,
    scrollHeight: number,
    clientHeight: number,
    thresholdPx = CHAT_V2_WEB_AT_BOTTOM_THRESHOLD_PX,
): boolean {
    if (isReverseScrollerOverscrolling(scrollTop, scrollHeight, clientHeight)) {
        // Bottom bounce (`scrollTop > 0`) is at bottom; top bounce (`scrollTop < -maxDistance`) is not.
        return -scrollTop <= 0;
    }
    const distance = clampReverseDistanceFromBottom(scrollTop, scrollHeight, clientHeight);
    return distance <= thresholdPx;
}

export interface SafeReverseScrollController {
    readDistancePx(): number;
    readMaxDistancePx(): number;
    isOverscrolling(): boolean;
    getRequestedDistancePx(): number;
    setDistancePx(distancePx: number): { storedPx: number; refused: boolean; requestedPx: number };
    noteScrollEvent(): { distancePx: number; moved: boolean; overscrolling: boolean };
    adoptReportedDistancePx(): number;
    settleRefusedWrite(params: { requestedPx: number; atRest: boolean }): number | null;
    resetIntent(): void;
}

export function createSafeReverseScrollController(params: {
    getElement: () => ScrollElementLike | null;
}): SafeReverseScrollController {
    const { getElement } = params;

    let lastDistancePx: number | null = null;
    let pendingIntent: { requestedPx: number; storedPx: number } | null = null;

    function readMaxDistancePx(): number {
        const el = getElement();
        if (!el) return 0;
        return Math.max(0, el.scrollHeight - el.clientHeight);
    }

    function readDistancePx(): number {
        const el = getElement();
        if (!el) return 0;
        return clampReverseDistanceFromBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
    }

    function isOverscrolling(): boolean {
        const el = getElement();
        if (!el) return false;
        return isReverseScrollerOverscrolling(el.scrollTop, el.scrollHeight, el.clientHeight);
    }

    function getRequestedDistancePx(): number {
        const basePx = lastDistancePx ?? readDistancePx();
        if (pendingIntent != null && Math.abs(pendingIntent.storedPx - basePx) <= 0.5) {
            return pendingIntent.requestedPx;
        }
        return basePx;
    }

    function setDistancePx(
        distancePx: number,
    ): { storedPx: number; refused: boolean; requestedPx: number } {
        const el = getElement();
        const target = Math.max(0, Number.isFinite(distancePx) ? distancePx : 0);
        if (!el) return { storedPx: 0, refused: false, requestedPx: target };
        // Column-reverse coordinate write: 0 is bottom, negative is up.
        el.scrollTop = target === 0 ? 0 : -target;
        const storedPx = readDistancePx();
        lastDistancePx = storedPx;
        const refused = Math.abs(storedPx - target) > 1;
        pendingIntent =
            Math.abs(storedPx - target) <= 0.01 ? null : { requestedPx: target, storedPx };
        return { storedPx, refused, requestedPx: target };
    }

    function noteScrollEvent(): { distancePx: number; moved: boolean; overscrolling: boolean } {
        const el = getElement();
        if (!el) return { distancePx: 0, moved: false, overscrolling: false };
        const overscrolling = isReverseScrollerOverscrolling(
            el.scrollTop,
            el.scrollHeight,
            el.clientHeight,
        );
        const reportedPx = clampReverseDistanceFromBottom(
            el.scrollTop,
            el.scrollHeight,
            el.clientHeight,
        );
        const moved =
            lastDistancePx == null ? reportedPx > 0 : Math.abs(reportedPx - lastDistancePx) > 0.5;
        if (!overscrolling) {
            if (pendingIntent != null && Math.abs(pendingIntent.storedPx - reportedPx) > 0.5) {
                pendingIntent = null;
            }
            lastDistancePx = reportedPx;
        }
        return { distancePx: reportedPx, moved, overscrolling };
    }

    function adoptReportedDistancePx(): number {
        pendingIntent = null;
        lastDistancePx = readDistancePx();
        return lastDistancePx;
    }

    function settleRefusedWrite(opts: { requestedPx: number; atRest: boolean }): number | null {
        const el = getElement();
        if (!el) return null;
        return resolveRefusedWrite({
            requestedPx: opts.requestedPx,
            reportedPx: readDistancePx(),
            maxDistancePx: Math.max(0, el.scrollHeight - el.clientHeight),
            atRest: opts.atRest,
        });
    }

    function resetIntent(): void {
        pendingIntent = null;
        lastDistancePx = null;
    }

    return {
        readDistancePx,
        readMaxDistancePx,
        isOverscrolling,
        getRequestedDistancePx,
        setDistancePx,
        noteScrollEvent,
        adoptReportedDistancePx,
        settleRefusedWrite,
        resetIntent,
    };
}

// ============================================================================
// 3. Bidirectional Entry-Set Compensation & P0-1 Correct Anchor Positioning Math
// ============================================================================

export interface CompensationResult {
    anchorKey: string | null;
    deltaPx: number;
}

/**
 * Computes exact `distanceFromBottomPx` compensation when `snapshot.items` changes:
 * - Prepending older pages at top -> anchor's `bottomOffsetPx` is unchanged -> `deltaPx = 0` (zero jump).
 * - Appending newer pages at bottom (when `hasMoreNewer` pages down) -> anchor's `bottomOffsetPx`
 *   increases by the appended height -> `deltaPx = +addedBottomHeight` -> visible pixels stay frozen.
 * - Expanding/collapsing process rows below the anchor -> `deltaPx = ±changedHeight`.
 * - Evicting bottom rows -> `deltaPx = -evictedHeight`.
 */
export function computeCompensationDeltaForEntrySetChange(args: {
    previousLayout: LayoutModel;
    nextLayout: LayoutModel;
    distanceFromBottomPx: number;
    viewportHeightPx: number;
    measuredHeightsByKey: Readonly<Record<string, number>>;
    preferredAnchorKey?: string | null;
}): CompensationResult {
    const {
        previousLayout,
        nextLayout,
        distanceFromBottomPx,
        viewportHeightPx,
        measuredHeightsByKey,
        preferredAnchorKey,
    } = args;

    if (previousLayout.keys.length === 0 || nextLayout.keys.length === 0) {
        return { anchorKey: null, deltaPx: 0 };
    }

    let anchorKey: string | null = null;
    if (
        preferredAnchorKey &&
        previousLayout.indexByKey.has(preferredAnchorKey) &&
        nextLayout.indexByKey.has(preferredAnchorKey)
    ) {
        anchorKey = preferredAnchorKey;
    }

    if (!anchorKey) {
        anchorKey = pickCompensationAnchor({
            previousLayout,
            nextLayout,
            distanceFromBottomPx,
            viewportHeightPx,
            measuredHeightsByKey: measuredHeightsByKey as Record<string, number>,
            collapseEmptyRows: false,
        });
    }

    if (!anchorKey) {
        const visible = computeVisibleRange({
            layout: previousLayout,
            distanceFromBottomPx,
            viewportHeightPx,
            overscanCount: 0,
        });
        for (let i = visible.startIndex; i < visible.endIndex; i++) {
            const key = previousLayout.keys[i];
            if (key != null && nextLayout.indexByKey.has(key)) {
                anchorKey = key;
                break;
            }
        }
    }

    if (!anchorKey) {
        return { anchorKey: null, deltaPx: 0 };
    }

    const deltaPx = shiftForAnchorLine({
        previous: previousLayout,
        next: nextLayout,
        anchorKey,
    });
    return { anchorKey, deltaPx };
}

/** Finds the projected timeline item key corresponding to a main message ID or mainSeq. */
export function findMainItemKey(
    items: readonly ProjectedTimelineItem[],
    anchorMainId: string | null,
    anchorMainSeq: number,
): string | null {
    if (anchorMainId) {
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'main' && item.row.id === anchorMainId) {
                return item.key;
            }
        }
    }
    if (anchorMainSeq > 0) {
        let bestKey: string | null = null;
        let bestDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind !== 'main') continue;
            if (item.mainSeq === anchorMainSeq) return item.key;
            const dist = Math.abs(item.mainSeq - anchorMainSeq);
            if (dist < bestDist) {
                bestDist = dist;
                bestKey = item.key;
            }
        }
        return bestKey;
    }
    return null;
}

export type AnchorAlignmentMode = 'top' | 'bottom' | 'center';

/**
 * P0-1 Fix: Determines the exact anchor target and alignment mode for a `restore` or `jump`
 * transaction WITHOUT ever mistaking a saved top anchor (`anchorMainSeq = 52`) for the bottom row!
 *
 * Rules:
 * 1. `jump` -> centers short rows / top-aligns tall rows (`mode: 'center'`).
 * 2. `restore` where `readingState` has a distinct saved `bottomVisibleBoundary` AND `wasAtBottom`
 *    is NOT required to guess:
 *    - Ordinary real-saved positions store TOP anchor (`anchorMainSeq=52, offsetFromVisibleTop=-48`)
 *      and BOTTOM boundary (`bottomVisibleBoundary.mainSeq=60`). Aligning TOP anchor #52 at `-48`
 *      reproduces `[52..60]` identically — AND if we need bottom-edge alignment when `wasAtBottom`
 *      had a synthetic single-row anchor (`anchorMainId === bottomVisibleBoundary.mainId` AND
 *      `offsetFromVisibleTop === 0` AND `wasAtBottom === true`), we align `bottomVisibleBoundary`'s
 *      bottom edge to viewport bottom!
 *    - Never infer bottom alignment purely from `mode === 'RestoringFrozen'`.
 */
export function resolveRestoreAlignmentPlan(args: {
    transaction: AnchorTransaction;
    readingState: ReadingViewState;
}): {
    targetMainId: string | null;
    targetMainSeq: number;
    alignMode: AnchorAlignmentMode;
    targetViewportY: number;
} {
    const { transaction, readingState } = args;
    if (transaction.reason === 'jump') {
        return {
            targetMainId: transaction.itemId,
            targetMainSeq: readingState.anchorMainSeq,
            alignMode: 'center',
            targetViewportY: transaction.targetViewportY,
        };
    }

    const saved = readingState.pendingRestorePosition;
    const bottomBoundary = readingState.bottomVisibleBoundary;
    const hasDistinctBottomBoundary =
        bottomBoundary.mainId != null &&
        bottomBoundary.mainSeq > 0 &&
        bottomBoundary.mainId !== transaction.itemId &&
        bottomBoundary.mainSeq !== readingState.anchorMainSeq;

    // Synthetic tail-only saved position (e.g. Mock scenario seed where top anchor was set directly
    // to the last row with offset 0 and `wasAtBottom: true`, and no distinct top anchor exists):
    // align that bottom boundary row's BOTTOM edge to viewport bottom.
    const isSyntheticTailBottomAnchor =
        !hasDistinctBottomBoundary &&
        transaction.targetViewportY === 0 &&
        saved?.wasAtBottom === true &&
        bottomBoundary.mainId === transaction.itemId;

    if (isSyntheticTailBottomAnchor) {
        return {
            targetMainId: bottomBoundary.mainId,
            targetMainSeq: bottomBoundary.mainSeq,
            alignMode: 'bottom',
            targetViewportY: 0,
        };
    }

    // Standard Telegram top-anchor restore: strictly align top anchor at `offsetFromVisibleTop`!
    return {
        targetMainId: transaction.itemId,
        targetMainSeq: readingState.anchorMainSeq,
        alignMode: 'top',
        targetViewportY: transaction.targetViewportY,
    };
}

/**
 * Resolves model-space `distanceFromBottomPx` for an explicit `restore` or `jump` alignment plan.
 */
export function computeDistanceForAnchorTransaction(args: {
    layout: LayoutModel;
    items: readonly ProjectedTimelineItem[];
    transaction: AnchorTransaction;
    readingAnchorMainSeq: number;
    alignMode: AnchorAlignmentMode;
    targetMainIdOverride?: string | null;
    targetMainSeqOverride?: number;
    viewportHeightPx: number;
    headerInsetPx: number;
    maxExtraTopPx?: number;
}): { targetKey: string; distanceFromBottomPx: number } | null {
    const {
        layout,
        items,
        transaction,
        readingAnchorMainSeq,
        alignMode,
        targetMainIdOverride,
        targetMainSeqOverride,
        viewportHeightPx,
        headerInsetPx,
        maxExtraTopPx = 0,
    } = args;

    const targetKey = findMainItemKey(
        items,
        targetMainIdOverride ?? transaction.itemId,
        targetMainSeqOverride ?? readingAnchorMainSeq,
    );
    if (!targetKey) return null;

    const maxDistance = Math.max(0, layout.totalHeightPx + maxExtraTopPx - viewportHeightPx);

    if (alignMode === 'center') {
        const centered = distanceToCenterEntry({
            layout,
            key: targetKey,
            viewportHeightPx,
            topInsetPx: headerInsetPx,
            topMarginPx: 16,
            maxExtraTopPx,
        });
        if (centered == null) return null;
        return {
            targetKey,
            distanceFromBottomPx: Math.min(maxDistance, Math.max(0, centered)),
        };
    }

    if (alignMode === 'bottom') {
        const bottomOffset = entryBottomFromBottom(layout, targetKey);
        if (bottomOffset == null) return null;
        return {
            targetKey,
            distanceFromBottomPx: Math.min(maxDistance, Math.max(0, bottomOffset)),
        };
    }

    // `alignMode === 'top'`
    const topFromBottom = entryTopFromBottom(layout, targetKey);
    if (topFromBottom == null) return null;
    const effectiveViewportHeight = Math.max(1, viewportHeightPx - headerInsetPx);
    // `offsetFromVisibleTop = (distanceFromBottom + effectiveViewportHeight) - entryTopFromBottom`
    // => `distanceFromBottom = entryTopFromBottom + offsetFromVisibleTop - effectiveViewportHeight`
    const rawTarget = topFromBottom + transaction.targetViewportY - effectiveViewportHeight;
    return {
        targetKey,
        distanceFromBottomPx: Math.min(maxDistance, Math.max(0, rawTarget)),
    };
}

// ============================================================================
// 4. Real-DOM & Model Viewport Visibility Samplers (P0-2 + Mandatory Epoch Contract)
// ============================================================================

export interface DomRowRectEntry {
    key: string;
    top: number;
    bottom: number;
}

/**
 * Computes a Phase 1 `ViewportVisibilityUpdate` directly from real DOM `getBoundingClientRect()`
 * coordinates (P0-2), using the true visible viewport `[viewportTop + headerInsetPx, viewportBottom]`.
 *
 * Returns `null` when no mounted rows intersect the viewport (caller may fall back to model sampler).
 */
export function computeViewportVisibilityFromDomRects(args: {
    snapshot: Pick<ChatListV2Snapshot, 'items' | 'cacheEpoch' | 'windowEpoch' | 'visitEpoch'>;
    scrollerTop: number;
    scrollerBottom: number;
    headerInsetPx: number;
    rowRectsByKey: ReadonlyMap<string, { top: number; bottom: number }>;
    isPhysicalAtBottom: boolean;
    layoutSignature: string;
    userInitiated: boolean;
}): ViewportVisibilityUpdate | null {
    const {
        snapshot,
        scrollerTop,
        scrollerBottom,
        headerInsetPx,
        rowRectsByKey,
        isPhysicalAtBottom,
        layoutSignature,
        userInitiated,
    } = args;

    if (snapshot.items.length === 0 || scrollerBottom <= scrollerTop) {
        return null;
    }

    const effectiveTop = scrollerTop + Math.max(0, headerInsetPx);
    const effectiveBottom = scrollerBottom;
    if (effectiveBottom <= effectiveTop) return null;

    let firstVisibleIdx = -1;
    let lastVisibleIdx = -1;
    let topMainIdx = -1;
    let topMainRectTop = 0;

    for (let i = 0; i < snapshot.items.length; i++) {
        const item = snapshot.items[i];
        const rect = rowRectsByKey.get(item.key);
        if (!rect) continue;
        // Intersects effective viewport with 0.5px tolerance against subpixel borders
        if (rect.bottom > effectiveTop + 0.5 && rect.top < effectiveBottom - 0.5) {
            if (firstVisibleIdx === -1) firstVisibleIdx = i;
            lastVisibleIdx = i;
            if (topMainIdx === -1 && item.kind === 'main') {
                topMainIdx = i;
                topMainRectTop = rect.top;
            }
        }
    }

    if (firstVisibleIdx === -1 || lastVisibleIdx === -1) {
        return null;
    }

    let topProcessTurnId: string | null = null;
    const firstItem = snapshot.items[firstVisibleIdx];
    if (firstItem?.kind === 'process') {
        topProcessTurnId = firstItem.turnId;
    }

    if (topMainIdx === -1) {
        for (let i = firstVisibleIdx - 1; i >= 0; i--) {
            if (snapshot.items[i].kind === 'main') {
                topMainIdx = i;
                const rect = rowRectsByKey.get(snapshot.items[i].key);
                topMainRectTop = rect ? rect.top : effectiveTop;
                break;
            }
        }
    }

    let topAnchor: ViewportVisibilityUpdate['topAnchor'];
    if (topMainIdx !== -1) {
        const topMainItem = snapshot.items[topMainIdx];
        if (topMainItem.kind === 'main') {
            topAnchor = {
                mainId: topMainItem.row.id,
                mainSeq: topMainItem.mainSeq,
                offsetFromVisibleTop: Math.round(topMainRectTop - effectiveTop),
                turnId: topProcessTurnId ?? topMainItem.row.turnId,
            };
        }
    }

    const bottomVisibleIndex = isPhysicalAtBottom ? snapshot.items.length - 1 : lastVisibleIdx;
    const bottomVisibleBoundary: BottomVisibleBoundary = resolveBottomVisibleBoundary(
        snapshot.items,
        bottomVisibleIndex,
    );

    return {
        topAnchor,
        bottomVisibleIndex,
        bottomVisibleBoundary,
        isAtBottom: isPhysicalAtBottom,
        layoutSignature,
        userInitiated,
        cacheEpoch: snapshot.cacheEpoch,
        windowEpoch: snapshot.windowEpoch,
        visitEpoch: snapshot.visitEpoch,
    };
}

/**
 * Pure model-space fallback viewport sampler (always attaches `{ cacheEpoch, windowEpoch, visitEpoch }`).
 */
export function computeViewportVisibilitySample(args: {
    snapshot: Pick<ChatListV2Snapshot, 'items' | 'cacheEpoch' | 'windowEpoch' | 'visitEpoch'>;
    layout: LayoutModel;
    distanceFromBottomPx: number;
    viewportHeightPx: number;
    headerInsetPx: number;
    isPhysicalAtBottom: boolean;
    layoutSignature: string;
    userInitiated: boolean;
}): ViewportVisibilityUpdate | null {
    const {
        snapshot,
        layout,
        distanceFromBottomPx,
        viewportHeightPx,
        headerInsetPx,
        isPhysicalAtBottom,
        layoutSignature,
        userInitiated,
    } = args;

    if (snapshot.items.length === 0 || layout.keys.length === 0 || viewportHeightPx <= 0) {
        return null;
    }

    const effectiveViewportHeight = Math.max(1, viewportHeightPx - headerInsetPx);
    const clampedBottom = Math.min(Math.max(0, distanceFromBottomPx), layout.totalHeightPx);
    const visibleRange = computeVisibleRange({
        layout,
        distanceFromBottomPx: clampedBottom,
        viewportHeightPx: effectiveViewportHeight,
        overscanCount: 0,
    });

    if (visibleRange.endIndex <= visibleRange.startIndex) {
        return null;
    }

    const firstIdx = Math.max(0, Math.min(snapshot.items.length - 1, visibleRange.startIndex));
    const lastIdx = Math.max(
        firstIdx,
        Math.min(snapshot.items.length - 1, visibleRange.endIndex - 1),
    );

    let topMainIndex = -1;
    let topProcessTurnId: string | null = null;
    const firstItem = snapshot.items[firstIdx];
    if (firstItem?.kind === 'process') {
        topProcessTurnId = firstItem.turnId;
    }
    for (let i = firstIdx; i <= lastIdx; i++) {
        if (snapshot.items[i].kind === 'main') {
            topMainIndex = i;
            break;
        }
    }
    if (topMainIndex === -1) {
        for (let i = firstIdx - 1; i >= 0; i--) {
            if (snapshot.items[i].kind === 'main') {
                topMainIndex = i;
                break;
            }
        }
    }

    let topAnchor: ViewportVisibilityUpdate['topAnchor'];
    if (topMainIndex !== -1) {
        const topMainItem = snapshot.items[topMainIndex];
        if (topMainItem.kind === 'main') {
            const entryTop =
                (layout.bottomOffsetsPx[topMainIndex] ?? 0) + (layout.heightsPx[topMainIndex] ?? 0);
            const viewportEffectiveTop = clampedBottom + effectiveViewportHeight;
            const offsetFromVisibleTop = Math.round(viewportEffectiveTop - entryTop);
            topAnchor = {
                mainId: topMainItem.row.id,
                mainSeq: topMainItem.mainSeq,
                offsetFromVisibleTop,
                turnId: topProcessTurnId ?? topMainItem.row.turnId,
            };
        }
    }

    const bottomVisibleIndex = isPhysicalAtBottom ? snapshot.items.length - 1 : lastIdx;
    const bottomVisibleBoundary: BottomVisibleBoundary = resolveBottomVisibleBoundary(
        snapshot.items,
        bottomVisibleIndex,
    );

    return {
        topAnchor,
        bottomVisibleIndex,
        bottomVisibleBoundary,
        isAtBottom: isPhysicalAtBottom,
        layoutSignature,
        userInitiated,
        cacheEpoch: snapshot.cacheEpoch,
        windowEpoch: snapshot.windowEpoch,
        visitEpoch: snapshot.visitEpoch,
    };
}

// ============================================================================
// 5. Bounded Bidirectional Paging Triggers & Direction Arbitration (P0-4)
// ============================================================================

export function shouldTriggerOlderPage(args: {
    distanceFromBottomPx: number;
    viewportHeightPx: number;
    totalHeightPx: number;
    hasMoreOlder: boolean;
    isLoadingOlder: boolean;
    isJumping: boolean;
    isOnline?: boolean;
    resetState?: string;
    thresholdPx?: number;
}): boolean {
    if (args.isOnline === false) return false;
    if (args.resetState != null && args.resetState !== 'ready') return false;
    if (!args.hasMoreOlder || args.isLoadingOlder || args.isJumping) return false;
    if (args.viewportHeightPx <= 0 || args.totalHeightPx <= 0) return false;
    const threshold = args.thresholdPx ?? CHAT_V2_WEB_OLDER_LOAD_THRESHOLD_PX;
    const distanceToTop = args.totalHeightPx - (args.distanceFromBottomPx + args.viewportHeightPx);
    return distanceToTop <= threshold;
}

export function shouldTriggerNewerPage(args: {
    distanceFromBottomPx: number;
    hasMoreNewer: boolean;
    isLoadingNewer: boolean;
    isJumping: boolean;
    isOnline?: boolean;
    resetState?: string;
    thresholdPx?: number;
}): boolean {
    if (args.isOnline === false) return false;
    if (args.resetState != null && args.resetState !== 'ready') return false;
    if (!args.hasMoreNewer || args.isLoadingNewer || args.isJumping) return false;
    const threshold = args.thresholdPx ?? CHAT_V2_WEB_NEWER_LOAD_THRESHOLD_PX;
    return args.distanceFromBottomPx <= threshold;
}

export type PagingDirection = 'older' | 'newer';

/**
 * Arbitrates which paging direction to fetch when a short window sits near BOTH top and bottom
 * boundaries (P0-4), preventing ping-pong loops.
 */
export function pickPagingDirection(args: {
    wantOlder: boolean;
    wantNewer: boolean;
    olderBlocked: boolean;
    newerBlocked: boolean;
    preferredDirection: PagingDirection | null;
}): PagingDirection | null {
    const canOlder = args.wantOlder && !args.olderBlocked;
    const canNewer = args.wantNewer && !args.newerBlocked;
    if (!canOlder && !canNewer) return null;
    if (canOlder && !canNewer) return 'older';
    if (canNewer && !canOlder) return 'newer';
    return args.preferredDirection ?? 'older';
}

/**
 * Computes bounded exponential backoff delay on transient paging failures, or `null` when
 * automatic retries must stop (P0-4).
 */
export function computePagingRetryDelayMs(args: {
    attempt: number;
    maxRetries?: number;
    baseMs?: number;
    maxMs?: number;
}): number | null {
    const maxRetries = args.maxRetries ?? CHAT_V2_WEB_MAX_PAGING_RETRIES;
    if (args.attempt > maxRetries) return null;
    const base = args.baseMs ?? CHAT_V2_WEB_PAGING_RETRY_BASE_MS;
    const cap = args.maxMs ?? CHAT_V2_WEB_PAGING_RETRY_MAX_MS;
    return Math.min(cap, base * 2 ** Math.max(0, args.attempt - 1));
}

// ============================================================================
// 6. Single-Pass O(N) Ephemeral Stream Host Resolution (P1-3)
// ============================================================================

export interface EphemeralHostResolution {
    /** Maps `turnId` -> item key where live `EphemeralSlotsPanel` should mount (ONLY true tail window!). */
    liveHostKeyByTurn: Map<string, string>;
    /** Maps `turnId` -> item key where a "Live updates available · Jump to latest" banner should show (historical process window). */
    staleBannerHostKeyByTurn: Map<string, string>;
}

/**
 * P1-3 Fix: Single O(N) pass resolving where ephemeral streaming slots mount.
 * - If `processHasMoreNewerByTurn[turnId] === true`, the user is viewing a historical process window
 *   and MUST NOT see the newest live stream stitched beneath a historical step! Instead, we place
 *   an explicit "Jump to latest process tail" banner.
 * - Only when `!processHasMoreNewerByTurn[turnId]` (true tail window) do we mount live stream slots.
 */
export function resolveEphemeralHostMap(args: {
    items: readonly ProjectedTimelineItem[];
    expandedTurnIds: readonly string[];
    ephemeralSlotsByTurn: Readonly<Record<string, Readonly<Record<string, EphemeralStreamSlotState>>>>;
    processHasMoreNewerByTurn: Readonly<Record<string, boolean>>;
}): EphemeralHostResolution {
    const liveHostKeyByTurn = new Map<string, string>();
    const staleBannerHostKeyByTurn = new Map<string, string>();

    const activeTurns = new Set<string>();
    for (const turnId of args.expandedTurnIds) {
        const slots = args.ephemeralSlotsByTurn[turnId];
        if (!slots) continue;
        const hasLiveSlot = Object.values(slots).some(
            (s) => !s.turnTerminated && s.status !== 'cleared',
        );
        if (hasLiveSlot) activeTurns.add(turnId);
    }

    if (activeTurns.size === 0) {
        return { liveHostKeyByTurn, staleBannerHostKeyByTurn };
    }

    const lastProcessKeyByTurn = new Map<string, string>();
    const capsuleKeyByTurn = new Map<string, string>();

    // Single O(N) pass over projected timeline
    for (let i = 0; i < args.items.length; i++) {
        const item = args.items[i];
        if (item.kind === 'process' && activeTurns.has(item.turnId)) {
            lastProcessKeyByTurn.set(item.turnId, item.key);
        } else if (
            item.kind === 'main' &&
            item.row.itemType === 'turn_process' &&
            item.row.turnId &&
            activeTurns.has(item.row.turnId)
        ) {
            capsuleKeyByTurn.set(item.row.turnId, item.key);
        }
    }

    for (const turnId of activeTurns) {
        const isHistoricalWindow = args.processHasMoreNewerByTurn[turnId] === true;
        if (isHistoricalWindow) {
            const bannerHost = lastProcessKeyByTurn.get(turnId) ?? capsuleKeyByTurn.get(turnId);
            if (bannerHost) staleBannerHostKeyByTurn.set(turnId, bannerHost);
        } else {
            const liveHost = lastProcessKeyByTurn.get(turnId) ?? capsuleKeyByTurn.get(turnId);
            if (liveHost) liveHostKeyByTurn.set(turnId, liveHost);
        }
    }

    return { liveHostKeyByTurn, staleBannerHostKeyByTurn };
}

// ============================================================================
// 7. Interactive Card Capability Classification (P1-4)
// ============================================================================

export type WebCardCapability = 'approval' | 'question' | 'preview' | 'readonly';

/**
 * Classifies interactive `card` rows strictly by decoded payload kind & landmark (P1-4):
 * - Producer-managed preview cards (`html_preview_card`, `landmark === 'preview' | 'preview-answer'`)
 *   NEVER expose generic Approve/Reject actions.
 * - Approval cards expose Approve / Reject (`RespondCard`).
 * - Question cards (non-preview, `landmark === 'question'`) expose response input/options.
 */
export function classifyCardCapability(
    row: SessionMainMessageV2,
    decrypted: MockDecodedPayload,
): WebCardCapability {
    if (
        decrypted.kind === 'html_preview_card' ||
        row.landmark === 'preview' ||
        row.landmark === 'preview-answer' ||
        decrypted.htmlPreview != null
    ) {
        return 'preview';
    }
    if (decrypted.kind === 'approval_card') {
        return 'approval';
    }
    if (row.landmark === 'question') {
        return 'question';
    }
    return 'readonly';
}

export function extractMainSeqLabel(seq: MainSeq): string {
    return `#${seq}`;
}

// ============================================================================
// 8. S1: Per-Direction Paging Owner-Token Controller (Cross-WindowEpoch Safe)
// ============================================================================

export interface PagingDirectionSlot {
    activeOwnerToken: number | null;
    consecutiveFailures: number;
    exhaustedUntilUserAction: boolean;
}

export interface PagingOwnerController {
    /** Returns true when no active request currently owns `direction` for the current window. */
    canStart(direction: PagingDirection): boolean;
    /** Claims ownership for `direction`, returning a unique monotonic owner token. */
    acquire(direction: PagingDirection): number;
    /** Returns true iff `ownerToken` is still the active owner for `direction`. */
    isCurrentOwner(direction: PagingDirection, ownerToken: number): boolean;
    /** Releases `direction` ONLY if `ownerToken` still owns it (never unlocks a newer request). */
    release(direction: PagingDirection, ownerToken: number): boolean;
    /** Invalidates all in-flight owners and resets retry/exhaustion state (e.g. on `windowEpoch` or scope change). */
    invalidateAll(): void;
    /** Clears exhaustion flags when user scrolls or connection recovers. */
    clearExhaustion(resetFailures?: boolean): void;
    /** Marks `direction` exhausted until user interaction ONLY if `ownerToken` still owns it. */
    markExhaustedIfOwner(direction: PagingDirection, ownerToken: number): boolean;
    /** Records success ONLY if `ownerToken` still owns `direction`. */
    recordSuccessIfOwner(direction: PagingDirection, ownerToken: number): boolean;
    /** Records failure ONLY if `ownerToken` still owns `direction`, returning the new failure count (or null if stale). */
    recordFailureIfOwner(direction: PagingDirection, ownerToken: number): number | null;
    /** Read-only view of current direction state. */
    getState(direction: PagingDirection): Readonly<PagingDirectionSlot>;
}

export function createPagingOwnerController(): PagingOwnerController {
    let nextToken = 1;
    const state: Record<PagingDirection, PagingDirectionSlot> = {
        older: { activeOwnerToken: null, consecutiveFailures: 0, exhaustedUntilUserAction: false },
        newer: { activeOwnerToken: null, consecutiveFailures: 0, exhaustedUntilUserAction: false },
    };

    return {
        canStart(direction) {
            return state[direction].activeOwnerToken === null;
        },
        acquire(direction) {
            const token = nextToken++;
            state[direction].activeOwnerToken = token;
            return token;
        },
        isCurrentOwner(direction, ownerToken) {
            return state[direction].activeOwnerToken === ownerToken;
        },
        release(direction, ownerToken) {
            if (state[direction].activeOwnerToken !== ownerToken) return false;
            state[direction].activeOwnerToken = null;
            return true;
        },
        invalidateAll() {
            state.older.activeOwnerToken = null;
            state.older.consecutiveFailures = 0;
            state.older.exhaustedUntilUserAction = false;
            state.newer.activeOwnerToken = null;
            state.newer.consecutiveFailures = 0;
            state.newer.exhaustedUntilUserAction = false;
        },
        clearExhaustion(resetFailures = false) {
            state.older.exhaustedUntilUserAction = false;
            state.newer.exhaustedUntilUserAction = false;
            if (resetFailures) {
                state.older.consecutiveFailures = 0;
                state.newer.consecutiveFailures = 0;
            }
        },
        markExhaustedIfOwner(direction, ownerToken) {
            if (state[direction].activeOwnerToken !== ownerToken) return false;
            state[direction].exhaustedUntilUserAction = true;
            return true;
        },
        recordSuccessIfOwner(direction, ownerToken) {
            if (state[direction].activeOwnerToken !== ownerToken) return false;
            state[direction].consecutiveFailures = 0;
            state[direction].exhaustedUntilUserAction = false;
            return true;
        },
        recordFailureIfOwner(direction, ownerToken) {
            if (state[direction].activeOwnerToken !== ownerToken) return null;
            state[direction].consecutiveFailures += 1;
            return state[direction].consecutiveFailures;
        },
        getState(direction) {
            return state[direction];
        },
    };
}

// ============================================================================
// 9. S2: Same-Session Navigation Intent Validation
// ============================================================================

/**
 * Verifies that a resolved `JumpToBottomHint` still represents the store's active navigation
 * intent (i.e. was NOT superseded by a concurrent `jumpToMainSeq(...)` or another window switch).
 */
export function isJumpToBottomHintActive(args: {
    hint: JumpToBottomHint;
    snapshot: Pick<ChatListV2Snapshot, 'lastJumpHint' | 'windowEpoch' | 'isJumping'>;
}): boolean {
    const { hint, snapshot } = args;
    if (snapshot.isJumping) return false;
    if (!snapshot.lastJumpHint) return false;
    return (
        snapshot.lastJumpHint.issuedAt === hint.issuedAt &&
        snapshot.lastJumpHint.windowEpoch === hint.windowEpoch &&
        snapshot.windowEpoch === hint.windowEpoch
    );
}

// ============================================================================
// 10. S4: Bounded Height Cache & Persistence Dedupe Pruning
// ============================================================================

/**
 * Prunes BOTH `measuredHeights` and `persistedSavedHeights` against:
 * 1. Current layout signature invalidation (drops all keys from superseded widths/fontScales/versions).
 * 2. Active L2 versioned key budget (`maxEntries`, default 1200) so long browsing sessions cannot
 *    grow either map unboundedly.
 */
export function pruneVersionedHeightCaches(args: {
    measuredHeights: Readonly<Record<string, number>>;
    persistedSavedHeights: Map<string, number>;
    activeVersionedKeys: ReadonlySet<string>;
    currentLayoutSignature: string;
    maxEntries: number;
}): {
    nextMeasuredHeights: Record<string, number>;
    measuredChanged: boolean;
    persistedPrunedCount: number;
} {
    const {
        measuredHeights,
        persistedSavedHeights,
        activeVersionedKeys,
        currentLayoutSignature,
        maxEntries,
    } = args;

    const layoutSuffix = `:${currentLayoutSignature}`;
    const measuredKeys = Object.keys(measuredHeights);
    let nextMeasuredHeights: Record<string, number> = measuredHeights as Record<string, number>;
    let measuredChanged = false;

    const hasStaleMeasuredLayout = measuredKeys.some((k) => !k.endsWith(layoutSuffix));
    if (hasStaleMeasuredLayout || measuredKeys.length > maxEntries) {
        const pruned: Record<string, number> = {};
        let kept = 0;
        const requireActive = measuredKeys.length > maxEntries;
        for (const k of measuredKeys) {
            if (!k.endsWith(layoutSuffix)) continue;
            if (requireActive && !activeVersionedKeys.has(k)) continue;
            if (kept >= maxEntries) break;
            pruned[k] = measuredHeights[k];
            kept += 1;
        }
        nextMeasuredHeights = pruned;
        measuredChanged =
            Object.keys(pruned).length !== measuredKeys.length || hasStaleMeasuredLayout;
    }

    let persistedPrunedCount = 0;
    // Always evict keys belonging to superseded layout signatures
    for (const k of persistedSavedHeights.keys()) {
        if (!k.endsWith(layoutSuffix)) {
            persistedSavedHeights.delete(k);
            persistedPrunedCount += 1;
        }
    }
    // Enforce the same active-key & `maxEntries` budget on `persistedSavedHeights`
    if (persistedSavedHeights.size > maxEntries) {
        for (const k of persistedSavedHeights.keys()) {
            if (!activeVersionedKeys.has(k)) {
                persistedSavedHeights.delete(k);
                persistedPrunedCount += 1;
            }
        }
        while (persistedSavedHeights.size > maxEntries) {
            const oldestKey = persistedSavedHeights.keys().next().value;
            if (oldestKey === undefined) break;
            persistedSavedHeights.delete(oldestKey);
            persistedPrunedCount += 1;
        }
    }

    return {
        nextMeasuredHeights,
        measuredChanged,
        persistedPrunedCount,
    };
}

// ============================================================================
// 11. S5: Explicit Fail-Closed Dev Mock Allowlist
// ============================================================================

const DEV_MOCK_ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * S5: Explicit allowlist for `/dev/chat-v2-mock`.
 * Returns `true` ONLY when `__DEV__ === true` OR hostname is explicitly a loopback address.
 * Never defaults to open when `process.env.NODE_ENV` is undefined in static builds!
 */
export function isDevMockAccessAllowed(params: {
    isDevFlag: boolean;
    hostname: string | null;
}): boolean {
    if (params.isDevFlag) return true;
    if (params.hostname && DEV_MOCK_ALLOWED_HOSTNAMES.has(params.hostname.toLowerCase())) {
        return true;
    }
    return false;
}
