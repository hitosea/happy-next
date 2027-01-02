/**
 * Native Route-C Adapter Helpers for `ChatListV2.tsx` (Phase 2, Codex 6.3 R1 Hardened).
 *
 * Pure TypeScript / React-Native-safe logic separating:
 * - Native row anchor IDs (`chat-row-${itemId}`) matching `ChatScrollAnchorViewModule.swift/.kt`
 * - Explicit AnchorTransaction lifecycle (`requested -> positioning -> settled -> released | cancelled`)
 * - L3 windowed mount range calculation that releases priority on settle/cancel and never strands
 *   the visible viewport inside a blank spacer (P0-1)
 * - Unified coordinate visibility computation across `topInset`, `headerOffsetHeight`, system inset,
 *   and floating composer / keyboard overlap (P0-2)
 * - Strict component-level `UiOperationOwner` identity checks (`uiGeneration + store + account +
 *   session + cacheEpoch + visitEpoch + windowEpoch`) (P0-3)
 * - Exact versioned row-height lookup via shared `formatRowHeightCacheKey` (P0-5)
 * - Independent tail render entries for live ephemeral streaming slots vs historical banner (P1-3)
 * - Card capability classification (`approval | question | html_preview | resource | generic`) (P1-4)
 * - Ordered markdown block parsing preserving original text/table/code sequence (P1-7)
 * - OTA degradation JS `scrollTo` positioning fallback when native Track 2 view is unavailable
 */

import {
    type AnchorTransaction,
    type CacheEpoch,
    type CachePlatform,
    type MainSeq,
    type RowHeightCacheKey,
    type SessionMainMessageV2,
    type WindowEpoch,
    formatRowHeightCacheKey,
} from '../../sync/chatV2/contracts';
import {
    type EphemeralStreamSlotState,
    type ProjectedTimelineItem,
    resolveBottomVisibleBoundary,
} from '../../sync/chatV2/projection';
import type {
    ChatListV2Snapshot,
    ChatListV2Store,
    ViewportVisibilityUpdate,
} from '../../sync/chatV2/chatListV2StateMachine';
import type { MockDecodedPayload } from '../../sync/chatV2/mockScenarios';
import {
    type NativeAnchorReason,
    type NativeAnchorTransaction,
    normalizeAnchorTransaction,
} from '../NativeChatScrollAnchorView';

export const CHAT_V2_NATIVE_RENDERER_VERSION = 'v2-native-1';
export const CHAT_V2_NATIVE_LAYOUT_MODE = 'forward-route-c';
export const DEFAULT_L3_OVERSCAN_MULTIPLIER = 2.5;
export const DEFAULT_L3_MIN_OVERSCAN_PX = 960;
export const DEFAULT_L3_MAX_MOUNTED_ITEMS = 96;
export const DEFAULT_AT_BOTTOM_THRESHOLD_PX = 36;

export type AnchorLifecyclePhase =
    | 'idle'
    | 'requested'
    | 'positioning'
    | 'settled'
    | 'released'
    | 'cancelled';

export interface UiOperationOwner {
    readonly uiGeneration: number;
    readonly store: unknown;
    readonly accountKey: string;
    readonly sessionId: string;
    readonly cacheEpoch: CacheEpoch;
    readonly visitEpoch: number;
    readonly windowEpoch: WindowEpoch;
}

export type CaptureAnchorOutcome =
    | {
          readonly status: 'valid';
          readonly transaction: NativeAnchorTransaction;
          readonly owner: UiOperationOwner;
      }
    | {
          readonly status: 'aborted';
          readonly reason: 'empty' | 'stale_owner' | 'no_candidate' | 'capture_error';
      };

export interface TimelineItemLayout {
    readonly index: number;
    readonly key: string;
    readonly anchorItemId: string;
    readonly top: number;
    readonly height: number;
    readonly bottom: number;
    readonly trailingExtraHeight: number;
}

export interface TimelineLayoutMetrics {
    readonly layouts: readonly TimelineItemLayout[];
    readonly totalHeight: number;
    readonly indexByAnchorId: ReadonlyMap<string, number>;
}

export interface EphemeralTailLayoutOptions {
    readonly attachmentsByAfterKey: ReadonlyMap<string, readonly EphemeralTailAttachment[]>;
    readonly measuredTailHeights?: ReadonlyMap<string, number>;
}

export interface PhysicalScrollGeometry {
    readonly scrollY: number;
    readonly viewportHeight: number;
    readonly contentHeight: number;
    readonly contentInsetTop: number;
    readonly contentInsetBottom: number;
    readonly minScrollY: number;
    readonly maxScrollY: number;
    readonly distanceFromBottomPx: number;
    readonly isAtBottom: boolean;
}

export interface L3MountWindow {
    readonly startIndex: number;
    readonly endIndex: number;
    readonly mountedCount: number;
    readonly topSpacerHeight: number;
    readonly bottomSpacerHeight: number;
    readonly pinnedAnchorIndex: number | null;
}

export interface VisibleContentBounds {
    readonly visibleTopContentY: number;
    readonly visibleBottomContentY: number;
    readonly visibleHeight: number;
}

export interface ResolvedDisplayPayload {
    readonly kind: MockDecodedPayload['kind'] | 'plain';
    readonly title?: string;
    readonly text: string;
    readonly images?: MockDecodedPayload['images'];
    readonly hasWideTable?: boolean;
    readonly hasLongCodeBlock?: boolean;
    readonly toolName?: string;
    readonly htmlPreview?: string;
    readonly redacted?: boolean;
}

export type OrderedMarkdownBlock =
    | { readonly type: 'text'; readonly content: string }
    | { readonly type: 'table'; readonly rows: readonly string[] }
    | { readonly type: 'code'; readonly content: string };

export type NativeCardKind =
    | 'approval'
    | 'question'
    | 'html_preview'
    | 'resource'
    | 'generic';

export interface EphemeralTailAttachment {
    readonly turnId: string;
    readonly afterItemKey: string;
    readonly anchorItemId: string;
    readonly mode: 'live_slots' | 'jump_to_latest_banner';
    readonly slots: ReadonlyArray<readonly [string, EphemeralStreamSlotState]>;
}

export interface LayoutDimensionParams {
    readonly accountKey: string;
    readonly sessionId: string;
    readonly effectiveWidth: number;
    readonly fontScale: number;
    readonly platform: CachePlatform;
    readonly rendererVersion?: string;
    readonly layoutMode?: string;
}

/**
 * Verifies complete UI async ownership across store identity, account/session,
 * component generation, cacheEpoch, visitEpoch, and (by default) windowEpoch (P0-3).
 */
export function isUiOperationOwnerValid(
    captured: UiOperationOwner,
    current: UiOperationOwner,
    options?: { allowWindowEpochChange?: boolean },
): boolean {
    if (captured.uiGeneration !== current.uiGeneration) return false;
    if (captured.store !== current.store) return false;
    if (captured.accountKey !== current.accountKey) return false;
    if (captured.sessionId !== current.sessionId) return false;
    if (captured.cacheEpoch !== current.cacheEpoch) return false;
    if (captured.visitEpoch !== current.visitEpoch) return false;
    if (!options?.allowWindowEpochChange && captured.windowEpoch !== current.windowEpoch) {
        return false;
    }
    return true;
}

/**
 * Returns the canonical item ID used by both `ChatListV2Store` (`AnchorTransaction.itemId`)
 * and native `ChatScrollAnchorView` (`chat-row-${itemId}`).
 */
export function getTimelineItemAnchorId(item: ProjectedTimelineItem): string {
    switch (item.kind) {
        case 'main':
            return item.row.id;
        case 'process':
            return item.row.id;
        case 'process_boundary_placeholder':
            return item.key;
    }
}

export function getTimelineItemRevision(item: ProjectedTimelineItem): number {
    if (item.kind === 'process_boundary_placeholder') {
        return 1;
    }
    return item.row.rowRevision;
}

/**
 * Matches `ChatScrollAnchorViewModule.swift` (`"chat-row-\(itemId)"`) and
 * `ChatScrollAnchorViewModule.kt` (`"chat-row-${itemId}"`).
 */
export function getNativeRowTestId(anchorItemId: string): string {
    return `chat-row-${anchorItemId}`;
}

export function buildNativeLayoutSignature(params: {
    effectiveWidth: number;
    fontScale: number;
    platform: CachePlatform;
    rendererVersion?: string;
    layoutMode?: string;
}): string {
    const width = Math.max(1, Math.round(params.effectiveWidth));
    const fontScale = Number(Math.max(0.5, params.fontScale).toFixed(2));
    const rendererVersion = params.rendererVersion ?? CHAT_V2_NATIVE_RENDERER_VERSION;
    const layoutMode = params.layoutMode ?? CHAT_V2_NATIVE_LAYOUT_MODE;
    return `w${width}:fs${fontScale}:rv${rendererVersion}:lm${layoutMode}:p${params.platform}`;
}

export function buildRowHeightCacheKey(params: {
    accountKey: string;
    sessionId: string;
    item: ProjectedTimelineItem;
    effectiveWidth: number;
    fontScale: number;
    platform: CachePlatform;
    rendererVersion?: string;
    layoutMode?: string;
}): RowHeightCacheKey | null {
    if (params.item.kind === 'process_boundary_placeholder') {
        return null;
    }
    const stream = params.item.kind === 'main' ? 'main' : 'process';
    const row = params.item.row;
    return {
        accountKey: params.accountKey,
        sessionId: params.sessionId,
        stream,
        id: row.id,
        rowRevision: row.rowRevision,
        effectiveWidth: Math.max(1, Math.round(params.effectiveWidth)),
        fontScale: Number(Math.max(0.5, params.fontScale).toFixed(2)),
        rendererVersion: params.rendererVersion ?? CHAT_V2_NATIVE_RENDERER_VERSION,
        layoutMode: params.layoutMode ?? CHAT_V2_NATIVE_LAYOUT_MODE,
        platform: params.platform,
    };
}

/**
 * Formats exact cache key string using the shared Phase 0A `formatRowHeightCacheKey`
 * contract (P0-5: eliminates fragile `fullKey.split(':')[3]` parsing).
 */
export function buildFormattedRowHeightKey(
    item: ProjectedTimelineItem,
    layout: LayoutDimensionParams,
): string | null {
    const key = buildRowHeightCacheKey({
        accountKey: layout.accountKey,
        sessionId: layout.sessionId,
        item,
        effectiveWidth: layout.effectiveWidth,
        fontScale: layout.fontScale,
        platform: layout.platform,
        rendererVersion: layout.rendererVersion,
        layoutMode: layout.layoutMode,
    });
    return key ? formatRowHeightCacheKey(key) : null;
}

/**
 * Determines whether a row's measured height represents a stable static height eligible
 * for durable SQLite persistence (P0-5: excludes expanded turn capsules carrying dynamic
 * process pager / error banners so transient UI never poisons static capsule heights).
 */
export function isStaticRowHeightEligible(
    item: ProjectedTimelineItem,
    options?: {
        isExpandedTurn?: boolean;
        hasProcessError?: boolean;
        hasProcessPager?: boolean;
    },
): boolean {
    if (item.kind === 'process_boundary_placeholder') {
        return false;
    }
    if (item.kind === 'main' && item.row.itemType === 'turn_process') {
        if (options?.isExpandedTurn || options?.hasProcessError || options?.hasProcessPager) {
            return false;
        }
    }
    return true;
}

export function estimateTimelineItemHeight(item: ProjectedTimelineItem): number {
    if (item.kind === 'process_boundary_placeholder') {
        return 60;
    }
    if (item.kind === 'process') {
        switch (item.row.partKind) {
            case 'reasoning':
                return 74;
            case 'tool':
                return 68;
            case 'tool_result':
                return 78;
            case 'text':
                return 82;
        }
    }
    switch (item.row.itemType) {
        case 'user':
            return 84;
        case 'turn_process':
            return 76;
        case 'assistant':
            return 148;
        case 'card':
            return 136;
        case 'event':
            return 76;
    }
}

export function getEphemeralTailKey(attachment: EphemeralTailAttachment): string {
    return `ephemeral-tail:${attachment.turnId}:${attachment.mode}`;
}

/**
 * Estimates the rendered height of an independent ephemeral streaming tail unit or
 * historical-window notice banner for in-memory geometry accumulation (S8).
 * Ephemeral tail heights are NEVER persisted as static row heights.
 */
export function estimateEphemeralTailAttachmentHeight(
    attachment: EphemeralTailAttachment,
): number {
    if (attachment.mode === 'jump_to_latest_banner') {
        return 48;
    }
    let total = 24;
    for (const [, slot] of attachment.slots) {
        const lineCount = Math.min(
            6,
            Math.max(1, Math.ceil(slot.assembledPayload.length / 44)),
        );
        total += 22 + lineCount * 18;
    }
    return Math.max(56, total);
}

export function computeTimelineLayouts(
    items: readonly ProjectedTimelineItem[],
    measuredHeights:
        | ReadonlyMap<string, number>
        | ((item: ProjectedTimelineItem, anchorItemId: string) => number | undefined),
    layout?: LayoutDimensionParams,
    ephemeralTail?: EphemeralTailLayoutOptions,
): TimelineLayoutMetrics {
    const layouts: TimelineItemLayout[] = new Array(items.length);
    const indexByAnchorId = new Map<string, number>();
    let cursorY = 0;

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const anchorItemId = getTimelineItemAnchorId(item);
        let measured: number | undefined;
        if (typeof measuredHeights === 'function') {
            measured = measuredHeights(item, anchorItemId);
        } else {
            if (layout) {
                const fullKey = buildFormattedRowHeightKey(item, layout);
                if (fullKey) {
                    measured = measuredHeights.get(fullKey);
                }
            }
            if (measured === undefined) {
                measured = measuredHeights.get(anchorItemId);
            }
        }
        const height =
            typeof measured === 'number' && Number.isFinite(measured) && measured > 0
                ? measured
                : estimateTimelineItemHeight(item);
        const bottom = cursorY + height;

        // S8: Accumulate independent ephemeral tail sibling height in memory so
        // downstream cards/main rows keep accurate coordinates without polluting static cache.
        let trailingExtraHeight = 0;
        const attachments = ephemeralTail?.attachmentsByAfterKey.get(item.key);
        if (attachments && attachments.length > 0) {
            for (const att of attachments) {
                const tailKey = getEphemeralTailKey(att);
                const measuredTail = ephemeralTail?.measuredTailHeights?.get(tailKey);
                const tailH =
                    typeof measuredTail === 'number' &&
                    Number.isFinite(measuredTail) &&
                    measuredTail > 0
                        ? measuredTail
                        : estimateEphemeralTailAttachmentHeight(att);
                trailingExtraHeight += tailH;
            }
        }

        layouts[i] = {
            index: i,
            key: item.key,
            anchorItemId,
            top: cursorY,
            height,
            bottom,
            trailingExtraHeight,
        };
        indexByAnchorId.set(anchorItemId, i);
        cursorY = bottom + trailingExtraHeight;
    }

    return {
        layouts,
        totalHeight: cursorY,
        indexByAnchorId,
    };
}

/**
 * Computes the ScrollView's TRUE physical scroll range and `isAtBottom` strictly from
 * native `scrollY`, `contentHeight`, `viewportHeight`, and effective `contentInset` (S1).
 *
 * Floating composer occlusion (`bottomOcclusionPx`) is NEVER subtracted here — it only
 * governs which messages are visible above the composer, not whether the ScrollView has
 * reached its legal physical maximum offset.
 */
export function computePhysicalScrollGeometry(params: {
    platform: 'ios' | 'android' | 'web';
    scrollY: number;
    viewportHeight: number;
    contentHeight: number;
    contentInsetTop: number;
    contentInsetBottom: number;
    atBottomThresholdPx?: number;
}): PhysicalScrollGeometry {
    const {
        platform,
        scrollY,
        viewportHeight,
        contentHeight,
        contentInsetTop,
        contentInsetBottom,
        atBottomThresholdPx = DEFAULT_AT_BOTTOM_THRESHOLD_PX,
    } = params;
    const safeViewport = Math.max(1, viewportHeight);
    const safeContent = Math.max(0, contentHeight);
    const minScrollY = platform === 'ios' ? -contentInsetTop : 0;
    const maxScrollY =
        platform === 'ios'
            ? Math.max(minScrollY, safeContent - safeViewport + contentInsetBottom)
            : Math.max(0, safeContent - safeViewport);
    const distanceFromBottomPx = Math.max(0, maxScrollY - scrollY);
    const isAtBottom = scrollY >= maxScrollY - atBottomThresholdPx;

    return {
        scrollY,
        viewportHeight: safeViewport,
        contentHeight: safeContent,
        contentInsetTop,
        contentInsetBottom,
        minScrollY,
        maxScrollY,
        distanceFromBottomPx,
        isAtBottom,
    };
}

/**
 * Checks whether a target anchor item is already intersecting the current JS visible viewport
 * (used by S5 to separate native geometry convergence from JS viewport takeover).
 */
export function isAnchorItemVisibleInBounds(params: {
    itemId: string;
    metrics: TimelineLayoutMetrics;
    visibleBounds: VisibleContentBounds;
    rowsOriginY?: number;
    tolerancePx?: number;
}): boolean {
    const { itemId, metrics, visibleBounds, rowsOriginY = 0, tolerancePx = 24 } = params;
    const idx = metrics.indexByAnchorId.get(itemId);
    if (idx === undefined) return false;
    const layout = metrics.layouts[idx];
    const listVisibleTop = Math.max(0, visibleBounds.visibleTopContentY - rowsOriginY);
    const listVisibleBottom = Math.max(
        listVisibleTop + 1,
        visibleBounds.visibleBottomContentY - rowsOriginY,
    );
    return (
        layout.bottom > listVisibleTop - tolerancePx &&
        layout.top < listVisibleBottom + tolerancePx
    );
}

/**
 * Computes the visible content-space Y bounds across iOS (`adjustedContentInset`)
 * and Android (`paddingTop`/`paddingBottom`), plus optional bottom occlusions such as
 * a floating composer or IME overlap (P0-2).
 */
export function computeVisibleContentBounds(params: {
    platform: 'ios' | 'android' | 'web';
    scrollY: number;
    viewportHeight: number;
    contentInsetTop: number;
    contentInsetBottom: number;
    bottomOcclusionPx?: number;
}): VisibleContentBounds {
    const {
        platform,
        scrollY,
        viewportHeight,
        contentInsetTop,
        contentInsetBottom,
        bottomOcclusionPx = 0,
    } = params;
    const safeViewport = Math.max(1, viewportHeight);
    const effectiveBottom = Math.max(contentInsetBottom, bottomOcclusionPx);

    if (platform === 'ios') {
        const visibleHeight = Math.max(1, safeViewport - contentInsetTop - effectiveBottom);
        const visibleTopContentY = scrollY + contentInsetTop;
        return {
            visibleTopContentY,
            visibleBottomContentY: visibleTopContentY + visibleHeight,
            visibleHeight,
        };
    }

    const visibleHeight = Math.max(1, safeViewport - contentInsetTop - effectiveBottom);
    const visibleTopContentY = Math.max(0, scrollY);
    return {
        visibleTopContentY,
        visibleBottomContentY: visibleTopContentY + visibleHeight,
        visibleHeight,
    };
}

function findFirstIndexWithBottomAfter(
    layouts: readonly TimelineItemLayout[],
    y: number,
): number {
    let lo = 0;
    let hi = layouts.length - 1;
    let ans = layouts.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        // T3: Include host row's attached live ephemeral tail (`trailingExtraHeight`) in its
        // occupied span so a viewport lying completely inside the ephemeral tail selects the
        // host row instead of advancing prematurely to a downstream card below the fold!
        const effectiveBottom = layouts[mid].bottom + layouts[mid].trailingExtraHeight;
        if (effectiveBottom > y) {
            ans = mid;
            hi = mid - 1;
        } else {
            lo = mid + 1;
        }
    }
    return Math.max(0, ans);
}

function findLastIndexWithTopBefore(
    layouts: readonly TimelineItemLayout[],
    y: number,
): number {
    let lo = 0;
    let hi = layouts.length - 1;
    let ans = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (layouts[mid].top < y) {
            ans = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return Math.max(0, ans);
}

/**
 * Computes the bounded L3 mounted item slice around the current viewport with overscan.
 *
 * P0-1 Lifecycle Guarantee:
 * - Only centers on `pinnedAnchorItemId` while `prioritizeAnchorCenter === true` (active
 *   positioning of `restore`/`jump` BEFORE settle or user cancellation).
 * - Once settled, released, or cancelled (e.g. user drag or iOS `scrollsToTop`), L3
 *   immediately prioritizes the real visible viewport and NEVER strands the user inside
 *   a blank spacer!
 * - Even if an anchor is pinned without `prioritizeAnchorCenter`, it will only expand
 *   the window if doing so does NOT evict the real visible viewport rows.
 */
export function computeL3MountWindow(params: {
    metrics: TimelineLayoutMetrics;
    visibleBounds: VisibleContentBounds;
    rowsOriginY?: number;
    pinnedAnchorItemId?: string | null;
    prioritizeAnchorCenter?: boolean;
    overscanPx?: number;
    maxMountedItems?: number;
}): L3MountWindow {
    const {
        metrics,
        visibleBounds,
        rowsOriginY = 0,
        pinnedAnchorItemId,
        prioritizeAnchorCenter = false,
        overscanPx = Math.max(
            visibleBounds.visibleHeight * DEFAULT_L3_OVERSCAN_MULTIPLIER,
            DEFAULT_L3_MIN_OVERSCAN_PX,
        ),
        maxMountedItems = DEFAULT_L3_MAX_MOUNTED_ITEMS,
    } = params;

    const count = metrics.layouts.length;
    if (count === 0) {
        return {
            startIndex: 0,
            endIndex: -1,
            mountedCount: 0,
            topSpacerHeight: 0,
            bottomSpacerHeight: 0,
            pinnedAnchorIndex: null,
        };
    }

    const pinnedIdx =
        pinnedAnchorItemId && metrics.indexByAnchorId.has(pinnedAnchorItemId)
            ? (metrics.indexByAnchorId.get(pinnedAnchorItemId) ?? null)
            : null;

    if (count <= maxMountedItems) {
        return {
            startIndex: 0,
            endIndex: count - 1,
            mountedCount: count,
            topSpacerHeight: 0,
            bottomSpacerHeight: 0,
            pinnedAnchorIndex: pinnedIdx,
        };
    }

    const listVisibleTop = Math.max(0, visibleBounds.visibleTopContentY - rowsOriginY);
    const listVisibleBottom = Math.max(
        listVisibleTop + 1,
        visibleBounds.visibleBottomContentY - rowsOriginY,
    );

    let startIndex: number;
    let endIndex: number;

    if (prioritizeAnchorCenter && pinnedIdx !== null) {
        const half = Math.floor(maxMountedItems / 2);
        startIndex = Math.max(0, pinnedIdx - half);
        endIndex = Math.min(count - 1, startIndex + maxMountedItems - 1);
        startIndex = Math.max(0, endIndex - maxMountedItems + 1);
    } else {
        const visibleFirstIdx = findFirstIndexWithBottomAfter(metrics.layouts, listVisibleTop + 1);
        const visibleLastIdx = Math.max(
            visibleFirstIdx,
            findLastIndexWithTopBefore(metrics.layouts, Math.max(1, listVisibleBottom - 1)),
        );

        const windowTop = Math.max(0, listVisibleTop - overscanPx);
        const windowBottom = listVisibleBottom + overscanPx;
        startIndex = findFirstIndexWithBottomAfter(metrics.layouts, windowTop);
        endIndex = findLastIndexWithTopBefore(metrics.layouts, windowBottom);
        if (endIndex < startIndex) {
            endIndex = startIndex;
        }

        // Enforce mounted cap while keeping the real visible viewport centered.
        if (endIndex - startIndex + 1 > maxMountedItems) {
            const centerIdx = Math.floor((visibleFirstIdx + visibleLastIdx) / 2);
            const half = Math.floor(maxMountedItems / 2);
            startIndex = Math.max(0, centerIdx - half);
            endIndex = Math.min(count - 1, startIndex + maxMountedItems - 1);
            startIndex = Math.max(0, endIndex - maxMountedItems + 1);
        }

        // Only pull pinnedIdx into the window if it does NOT evict the visible viewport!
        if (pinnedIdx !== null) {
            if (pinnedIdx < startIndex) {
                const candidateStart = pinnedIdx;
                const candidateEnd = Math.min(count - 1, candidateStart + maxMountedItems - 1);
                if (candidateEnd >= visibleLastIdx) {
                    startIndex = candidateStart;
                    endIndex = candidateEnd;
                }
            } else if (pinnedIdx > endIndex) {
                const candidateEnd = pinnedIdx;
                const candidateStart = Math.max(0, candidateEnd - maxMountedItems + 1);
                if (candidateStart <= visibleFirstIdx) {
                    startIndex = candidateStart;
                    endIndex = candidateEnd;
                }
            }
        }
    }

    const topSpacerHeight = startIndex > 0 ? metrics.layouts[startIndex].top : 0;
    const bottomSpacerHeight =
        endIndex < count - 1
            ? Math.max(
                  0,
                  metrics.totalHeight -
                      (metrics.layouts[endIndex].bottom +
                          metrics.layouts[endIndex].trailingExtraHeight),
              )
            : 0;

    return {
        startIndex,
        endIndex,
        mountedCount: endIndex - startIndex + 1,
        topSpacerHeight,
        bottomSpacerHeight,
        pinnedAnchorIndex: pinnedIdx,
    };
}

/**
 * Computes the exact `ViewportVisibilityUpdate` payload required by Phase 1 `ChatListV2Store`,
 * ALWAYS carrying explicit `{ cacheEpoch, windowEpoch, visitEpoch }` captured from `snapshot`
 * and using unified `rowsOriginY = topPadding + headerOffsetHeight` coordinates (P0-2).
 */
export function computeViewportVisibilityUpdate(params: {
    snapshot: ChatListV2Snapshot;
    metrics: TimelineLayoutMetrics;
    visibleBounds: VisibleContentBounds;
    physicalScroll?: {
        platform: 'ios' | 'android' | 'web';
        scrollY: number;
        viewportHeight: number;
        contentInsetTop: number;
        contentInsetBottom: number;
    };
    headerOffsetHeight?: number;
    topPadding?: number;
    bottomPadding?: number;
    contentHeight?: number;
    layoutSignature: string;
    userInitiated: boolean;
    atBottomThresholdPx?: number;
}): ViewportVisibilityUpdate | null {
    const {
        snapshot,
        metrics,
        visibleBounds,
        physicalScroll,
        headerOffsetHeight = 0,
        topPadding = 0,
        bottomPadding = 0,
        contentHeight,
        layoutSignature,
        userInitiated,
        atBottomThresholdPx = DEFAULT_AT_BOTTOM_THRESHOLD_PX,
    } = params;

    const items = snapshot.items;
    if (items.length === 0 || metrics.layouts.length !== items.length) {
        return null;
    }

    const rowsOriginY = Math.max(0, topPadding + headerOffsetHeight);
    const listVisibleTop = Math.max(0, visibleBounds.visibleTopContentY - rowsOriginY);
    const listVisibleBottom = Math.max(
        listVisibleTop + 1,
        visibleBounds.visibleBottomContentY - rowsOriginY,
    );
    const estimatedContentHeight = rowsOriginY + metrics.totalHeight + bottomPadding;
    // T1: When native has provided a valid positive `contentSize.height`, physical reach
    // strictly trusts native `contentHeight` — NEVER allowing a stale/larger JS estimate to
    // override physical bottom geometry! Estimate is used ONLY as fallback before native reports.
    const physicalContentHeight =
        typeof contentHeight === 'number' && Number.isFinite(contentHeight) && contentHeight > 0
            ? contentHeight
            : estimatedContentHeight;

    const topVisibleIndex = findFirstIndexWithBottomAfter(metrics.layouts, listVisibleTop + 1);
    const bottomVisibleIndex = Math.min(
        items.length - 1,
        Math.max(
            topVisibleIndex,
            findLastIndexWithTopBefore(metrics.layouts, Math.max(1, listVisibleBottom - 1)),
        ),
    );

    // Resolve top anchor (prefer main row at or after topVisibleIndex; fall back backward if needed).
    let topAnchor: ViewportVisibilityUpdate['topAnchor'];
    const topItem = items[topVisibleIndex];
    const topTurnId = topItem?.kind === 'process' ? topItem.turnId : null;

    let mainAnchorIdx = -1;
    for (let i = topVisibleIndex; i < items.length; i++) {
        if (items[i].kind === 'main') {
            mainAnchorIdx = i;
            break;
        }
    }
    if (mainAnchorIdx === -1) {
        for (let i = topVisibleIndex - 1; i >= 0; i--) {
            if (items[i].kind === 'main') {
                mainAnchorIdx = i;
                break;
            }
        }
    }

    if (mainAnchorIdx !== -1) {
        const mainItem = items[mainAnchorIdx];
        if (mainItem.kind === 'main') {
            const layout = metrics.layouts[mainAnchorIdx];
            topAnchor = {
                mainId: mainItem.row.id,
                mainSeq: mainItem.row.mainSeq,
                offsetFromVisibleTop: Math.round(layout.top - listVisibleTop),
                turnId: topTurnId,
            };
        }
    }

    const bottomVisibleBoundary = resolveBottomVisibleBoundary(items, bottomVisibleIndex);
    // S1 / T1: Strictly split physical reach (`isAtBottom`) from composer-occluded visible bounds,
    // trusting native `contentSize.height` whenever available!
    const isAtBottom = physicalScroll
        ? computePhysicalScrollGeometry({
              platform: physicalScroll.platform,
              scrollY: physicalScroll.scrollY,
              viewportHeight: physicalScroll.viewportHeight,
              contentHeight: physicalContentHeight,
              contentInsetTop: physicalScroll.contentInsetTop,
              contentInsetBottom: physicalScroll.contentInsetBottom,
              atBottomThresholdPx,
          }).isAtBottom
        : physicalContentHeight <= visibleBounds.visibleHeight + atBottomThresholdPx ||
          visibleBounds.visibleBottomContentY >= physicalContentHeight - atBottomThresholdPx;

    return {
        topAnchor,
        bottomVisibleIndex,
        bottomVisibleBoundary,
        isAtBottom,
        layoutSignature,
        userInitiated,
        cacheEpoch: snapshot.cacheEpoch,
        windowEpoch: snapshot.windowEpoch,
        visitEpoch: snapshot.visitEpoch,
    };
}

/**
 * Selects the best visible row ID to anchor before a local prepend / expand / collapse mutation.
 */
export function pickVisibleAnchorItemId(params: {
    items: readonly ProjectedTimelineItem[];
    metrics: TimelineLayoutMetrics;
    visibleBounds: VisibleContentBounds;
    headerOffsetHeight?: number;
    topPadding?: number;
    preferredItemId?: string | null;
}): { itemId: string; estimatedViewportY: number } | null {
    const {
        items,
        metrics,
        visibleBounds,
        headerOffsetHeight = 0,
        topPadding = 0,
        preferredItemId,
    } = params;
    if (items.length === 0 || metrics.layouts.length !== items.length) {
        return null;
    }

    const rowsOriginY = Math.max(0, topPadding + headerOffsetHeight);
    const listVisibleTop = Math.max(0, visibleBounds.visibleTopContentY - rowsOriginY);

    if (preferredItemId && metrics.indexByAnchorId.has(preferredItemId)) {
        const idx = metrics.indexByAnchorId.get(preferredItemId)!;
        const layout = metrics.layouts[idx];
        return {
            itemId: preferredItemId,
            estimatedViewportY: layout.top - listVisibleTop,
        };
    }

    const topIdx = findFirstIndexWithBottomAfter(metrics.layouts, listVisibleTop + 1);
    const clampedIdx = Math.min(items.length - 1, Math.max(0, topIdx));
    const layout = metrics.layouts[clampedIdx];
    return {
        itemId: layout.anchorItemId,
        estimatedViewportY: layout.top - listVisibleTop,
    };
}

export function toNativeAnchorTransaction(
    tx: AnchorTransaction | NativeAnchorTransaction | null | undefined,
): NativeAnchorTransaction | null {
    if (!tx) return null;
    return normalizeAnchorTransaction({
        token: tx.token,
        reason: tx.reason as NativeAnchorReason,
        itemId: tx.itemId,
        targetViewportY: tx.targetViewportY,
        windowEpoch: tx.windowEpoch,
    });
}

/**
 * Reconciles local UI-captured anchor transactions with store-driven anchor transactions,
 * strictly enforcing:
 * 1. Matching `snapshotWindowEpoch` in the exact same React render commit
 * 2. Excluding dismissed/settled/cancelled tokens (P0-1)
 */
export function reconcileNativeAnchorTransaction(params: {
    snapshotWindowEpoch: WindowEpoch;
    storeAnchorTx: AnchorTransaction | null;
    localAnchorTx: NativeAnchorTransaction | null;
    dismissedTokens?: ReadonlySet<string>;
}): {
    windowEpoch: WindowEpoch;
    anchorTransaction: NativeAnchorTransaction | null;
    source: 'local' | 'store' | 'none';
} {
    const { snapshotWindowEpoch, storeAnchorTx, localAnchorTx, dismissedTokens } = params;

    const normalizedLocal = toNativeAnchorTransaction(localAnchorTx);
    if (
        normalizedLocal &&
        normalizedLocal.windowEpoch === snapshotWindowEpoch &&
        !dismissedTokens?.has(String(normalizedLocal.token))
    ) {
        return {
            windowEpoch: snapshotWindowEpoch,
            anchorTransaction: normalizedLocal,
            source: 'local',
        };
    }

    const normalizedStore = toNativeAnchorTransaction(storeAnchorTx);
    if (
        normalizedStore &&
        normalizedStore.windowEpoch === snapshotWindowEpoch &&
        !dismissedTokens?.has(String(normalizedStore.token))
    ) {
        return {
            windowEpoch: snapshotWindowEpoch,
            anchorTransaction: normalizedStore,
            source: 'store',
        };
    }

    return {
        windowEpoch: snapshotWindowEpoch,
        anchorTransaction: null,
        source: 'none',
    };
}

/**
 * OTA degradation fallback: computes target `ScrollView.scrollTo({ y })` offset when native
 * Track 2 `ChatScrollAnchorView` is unavailable on older binaries.
 */
export function computeJsFallbackScrollTargetY(params: {
    transaction: NativeAnchorTransaction;
    metrics: TimelineLayoutMetrics;
    rowsOriginY: number;
    contentInsetTop: number;
    contentInsetBottom: number;
    viewportHeight: number;
    totalContentHeight: number;
    platform: 'ios' | 'android' | 'web';
}): number | null {
    const {
        transaction,
        metrics,
        rowsOriginY,
        contentInsetTop,
        contentInsetBottom,
        viewportHeight,
        totalContentHeight,
        platform,
    } = params;
    const idx = metrics.indexByAnchorId.get(transaction.itemId);
    if (idx === undefined) return null;
    const layout = metrics.layouts[idx];
    const anchorContentY = rowsOriginY + layout.top;

    if (platform === 'ios') {
        const minY = -contentInsetTop;
        const maxY = Math.max(minY, totalContentHeight - viewportHeight + contentInsetBottom);
        const rawY = anchorContentY - transaction.targetViewportY - contentInsetTop;
        return Math.max(minY, Math.min(rawY, maxY));
    }

    const visibleHeight = Math.max(1, viewportHeight - contentInsetTop - contentInsetBottom);
    const maxY = Math.max(0, totalContentHeight - visibleHeight);
    const rawY = anchorContentY - transaction.targetViewportY;
    return Math.max(0, Math.min(rawY, maxY));
}

/**
 * Builds independent tail attachments for expanded turns with active ephemeral streaming slots (P1-3).
 * - When `!processHasMoreNewerByTurn[turnId]` (current process window covers the tail), renders
 *   live ephemeral streaming slots as an independent tail unit after the turn's last projected row.
 * - When `processHasMoreNewerByTurn[turnId]` is true (historical process window), renders ONLY a
 *   compact "有实时更新 · 回最新" banner so live tail tokens never pollute historical process pages.
 */
export function buildEphemeralTailAttachmentsByAfterKey(
    snapshot: ChatListV2Snapshot,
): ReadonlyMap<string, readonly EphemeralTailAttachment[]> {
    const result = new Map<string, EphemeralTailAttachment[]>();
    if (snapshot.expandedTurnIds.length === 0) {
        return result;
    }

    const expandedSet = new Set(snapshot.expandedTurnIds);
    const lastItemByTurn = new Map<string, { key: string; anchorItemId: string }>();

    for (const item of snapshot.items) {
        if (item.kind === 'process' && expandedSet.has(item.turnId)) {
            lastItemByTurn.set(item.turnId, {
                key: item.key,
                anchorItemId: getTimelineItemAnchorId(item),
            });
        } else if (
            item.kind === 'main' &&
            item.row.itemType === 'turn_process' &&
            item.row.turnId &&
            expandedSet.has(item.row.turnId) &&
            !lastItemByTurn.has(item.row.turnId)
        ) {
            lastItemByTurn.set(item.row.turnId, {
                key: item.key,
                anchorItemId: getTimelineItemAnchorId(item),
            });
        }
    }

    for (const turnId of snapshot.expandedTurnIds) {
        const slotsMap = snapshot.ephemeralSlotsByTurn[turnId];
        if (!slotsMap) continue;
        const activeSlots = Object.entries(slotsMap).filter(
            ([, slot]) => slot.status !== 'cleared' && slot.assembledPayload.length > 0,
        );
        if (activeSlots.length === 0) continue;

        const tailTarget = lastItemByTurn.get(turnId);
        if (!tailTarget) continue;

        const hasMoreNewer = Boolean(snapshot.processHasMoreNewerByTurn[turnId]);
        const attachment: EphemeralTailAttachment = {
            turnId,
            afterItemKey: tailTarget.key,
            anchorItemId: tailTarget.anchorItemId,
            mode: hasMoreNewer ? 'jump_to_latest_banner' : 'live_slots',
            slots: hasMoreNewer ? [] : activeSlots,
        };

        const existing = result.get(tailTarget.key);
        if (existing) {
            existing.push(attachment);
        } else {
            result.set(tailTarget.key, [attachment]);
        }
    }

    return result;
}

/**
 * Classifies interactive main cards by capability so non-approval cards (`html_preview`,
 * `resource`, `generic`) NEVER accidentally expose approval buttons or invoke `RespondCard` (P1-4).
 */
export function resolveNativeCardKind(
    row: SessionMainMessageV2,
    payload: ResolvedDisplayPayload,
): NativeCardKind {
    if (
        payload.kind === 'html_preview_card' ||
        payload.htmlPreview !== undefined ||
        row.landmark === 'preview' ||
        row.landmark === 'preview-answer'
    ) {
        return 'html_preview';
    }
    if (row.landmark === 'resource') {
        return 'resource';
    }
    if (payload.kind === 'approval_card') {
        return 'approval';
    }
    if (row.landmark === 'question' || row.landmark === 'question-answer') {
        return 'question';
    }
    return 'generic';
}

export function isCardActionableForResponse(
    row: SessionMainMessageV2,
    cardKind: NativeCardKind,
): boolean {
    if (row.cardState !== 'pending') return false;
    if (cardKind !== 'approval' && cardKind !== 'question') return false;
    return true;
}

/**
 * Parses markdown text into ordered content blocks (`text`, `table`, `code`) preserving
 * exact original document sequence (P1-7).
 */
export function parseOrderedMarkdownBlocks(text: string): OrderedMarkdownBlock[] {
    const lines = text.split('\n');
    const blocks: OrderedMarkdownBlock[] = [];
    let currentText: string[] = [];
    let currentTable: string[] = [];
    let currentCode: string[] = [];
    let inCode = false;

    const flushText = () => {
        if (currentText.length > 0) {
            blocks.push({ type: 'text', content: currentText.join('\n') });
            currentText = [];
        }
    };
    const flushTable = () => {
        if (currentTable.length > 0) {
            blocks.push({ type: 'table', rows: currentTable });
            currentTable = [];
        }
    };
    const flushCode = () => {
        if (currentCode.length > 0) {
            blocks.push({ type: 'code', content: currentCode.join('\n') });
            currentCode = [];
        }
    };

    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('```')) {
            if (!inCode) {
                flushText();
                flushTable();
                inCode = true;
            } else {
                flushCode();
                inCode = false;
            }
            continue;
        }
        if (inCode) {
            currentCode.push(line);
        } else if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
            flushText();
            currentTable.push(trimmed);
        } else if (trimmed.length > 0) {
            flushTable();
            currentText.push(line);
        } else {
            flushTable();
        }
    }

    flushCode();
    flushTable();
    flushText();
    return blocks;
}

/**
 * Decrypts a projected timeline item using the store's mandatory `capturedEpoch` contract (P0-8).
 */
export function decryptTimelineItemForEpoch<TDecrypted>(
    store: ChatListV2Store<TDecrypted>,
    item: ProjectedTimelineItem,
    capturedEpoch: CacheEpoch,
): ResolvedDisplayPayload {
    if (item.kind === 'process_boundary_placeholder') {
        return {
            kind: 'plain',
            title: `Missing boundary before #${item.missingBeforeMainSeq}`,
            text: `${item.count} process steps (${item.fromProcessSeq}..${item.toProcessSeq}) awaiting main boundary.`,
        };
    }

    const raw: unknown =
        item.kind === 'main'
            ? store.decryptMainRow(item.row, capturedEpoch)
            : store.decryptProcessRow(item.row, capturedEpoch);

    return normalizeDecodedDisplayPayload(raw);
}

export function normalizeDecodedDisplayPayload(raw: unknown): ResolvedDisplayPayload {
    if (raw && typeof raw === 'object' && 'text' in raw) {
        const candidate = raw as Partial<MockDecodedPayload>;
        return {
            kind: candidate.kind ?? 'markdown',
            title: typeof candidate.title === 'string' ? candidate.title : undefined,
            text: typeof candidate.text === 'string' ? candidate.text : String(candidate.text ?? ''),
            images: Array.isArray(candidate.images) ? candidate.images : undefined,
            hasWideTable: Boolean(candidate.hasWideTable),
            hasLongCodeBlock: Boolean(candidate.hasLongCodeBlock),
            toolName: typeof candidate.toolName === 'string' ? candidate.toolName : undefined,
            htmlPreview:
                typeof candidate.htmlPreview === 'string' ? candidate.htmlPreview : undefined,
            redacted: Boolean(candidate.redacted),
        };
    }

    if (typeof raw === 'string') {
        const stripped = raw.startsWith('decrypted:v2mock:')
            ? raw.slice('decrypted:v2mock:'.length)
            : raw.startsWith('v2mock:')
              ? raw.slice('v2mock:'.length)
              : null;
        if (stripped) {
            try {
                const parsed = JSON.parse(stripped) as Partial<MockDecodedPayload>;
                return normalizeDecodedDisplayPayload(parsed);
            } catch {
                // Fall through to plain text
            }
        }
        return {
            kind: 'plain',
            text: raw,
        };
    }

    return {
        kind: 'plain',
        text: raw == null ? '' : String(raw),
    };
}

/**
 * Helper to determine if scrolling near the top/bottom edges should trigger bidirectional pagination.
 */
export function resolvePaginationEdgeTrigger(params: {
    snapshot: ChatListV2Snapshot;
    visibleBounds: VisibleContentBounds;
    totalContentHeight: number;
    physicalDistanceFromBottomPx?: number;
    isScrollingToTop: boolean;
    edgeThresholdPx?: number;
}): 'older' | 'newer' | null {
    const {
        snapshot,
        visibleBounds,
        totalContentHeight,
        physicalDistanceFromBottomPx,
        isScrollingToTop,
        edgeThresholdPx = 240,
    } = params;

    if (
        !snapshot.isOpen ||
        snapshot.isLoadingInitial ||
        snapshot.isJumping ||
        snapshot.resetState !== 'ready' ||
        snapshot.readingState.mode === 'RestoringFrozen' ||
        isScrollingToTop ||
        snapshot.items.length === 0
    ) {
        return null;
    }

    if (
        snapshot.hasMoreOlder &&
        !snapshot.isLoadingOlder &&
        visibleBounds.visibleTopContentY <= edgeThresholdPx
    ) {
        return 'older';
    }

    const nearBottom =
        typeof physicalDistanceFromBottomPx === 'number'
            ? physicalDistanceFromBottomPx <= edgeThresholdPx
            : visibleBounds.visibleBottomContentY >= totalContentHeight - edgeThresholdPx;

    if (
        snapshot.hasMoreNewer &&
        !snapshot.isLoadingNewer &&
        totalContentHeight > 0 &&
        nearBottom
    ) {
        return 'newer';
    }

    return null;
}

/**
 * Finds the nearest landmark sequence for minimap active highlight.
 */
export function findNearestLandmarkMainSeq(
    landmarks: readonly { mainSeq: MainSeq }[],
    anchorMainSeq: number,
): MainSeq | null {
    if (landmarks.length === 0 || anchorMainSeq <= 0) {
        return null;
    }
    let best = landmarks[0].mainSeq;
    let bestDist = Math.abs(best - anchorMainSeq);
    for (let i = 1; i < landmarks.length; i++) {
        const seq = landmarks[i].mainSeq;
        const dist = Math.abs(seq - anchorMainSeq);
        if (dist < bestDist) {
            best = seq;
            bestDist = dist;
        }
    }
    return best;
}
