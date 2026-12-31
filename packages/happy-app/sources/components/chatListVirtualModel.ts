// Pure layout math for the web ChatList virtualizer (ChatList.web.tsx).
//
// Port of the model at the core of Codex's thread virtualizer, at message
// granularity. Every coordinate is BOTTOM-ANCHORED:
//   - distanceFromBottomPx: how far the viewport's bottom edge sits above the
//     content's bottom edge (= |scrollTop| in a column-reverse scroller).
//   - bottomOffsetPx of an entry: the space below the entry's bottom edge.
// Entries are in chronological order (index 0 = oldest), so topOffsetsPx is
// ascending and bottomOffsetsPx is descending.
//
// Bottom-anchored coordinates are what make windowing safe here: estimate
// errors ABOVE the viewport never move it, and errors BELOW it are corrected
// by a single scroll adjustment computed from this model (no DOM reads).

export interface LayoutModel {
    /** Entry keys, oldest first. */
    keys: string[];
    heightsPx: number[];
    /** Distance from the content top to each entry's top edge (ascending). */
    topOffsetsPx: number[];
    /** Distance from the content bottom to each entry's bottom edge (descending). */
    bottomOffsetsPx: number[];
    totalHeightPx: number;
    indexByKey: Map<string, number>;
}

export interface RenderRange {
    startIndex: number;
    /** Exclusive. */
    endIndex: number;
}

export interface ViewportState {
    /** Model-space distance (footer padding already subtracted). */
    distanceFromBottomPx: number;
    renderedRange: RenderRange;
    /** The keys the range indexes into — detects entry-set changes. */
    keys: string[];
    viewportHeightPx: number;
}

export function buildLayoutModel(args: {
    keys: string[];
    measuredHeightsByKey: Record<string, number>;
    estimateHeightPx: number;
    /**
     * Entries folded away: they take no height at all. Their measured height
     * stays in `measuredHeightsByKey`, which is what makes the expand
     * animation possible — its endpoint is known before the first frame — and
     * what lets a fold be undone without re-measuring anything.
     *
     * (The reference reaches zero height by measuring zero, because its
     * animated element really is zero tall, and it drops the gap in front of
     * such an entry as well. Our list has no gaps, so a folded entry simply
     * loses its height here.)
     */
    collapsedKeys?: ReadonlySet<string>;
    /** Floor for a measured height, applied before a fold zeroes it. */
    minHeightsByKey?: Record<string, number>;
}): LayoutModel {
    const { keys, measuredHeightsByKey, estimateHeightPx, collapsedKeys, minHeightsByKey } = args;
    const count = keys.length;
    const heightsPx = new Array<number>(count);
    const topOffsetsPx = new Array<number>(count);
    const indexByKey = new Map<string, number>();
    let total = 0;
    for (let i = 0; i < count; i++) {
        const key = keys[i];
        const height = collapsedKeys?.has(key)
            ? 0
            : Math.max(minHeightsByKey?.[key] ?? 0, measuredHeightsByKey[key] ?? estimateHeightPx);
        indexByKey.set(key, i);
        topOffsetsPx[i] = total;
        heightsPx[i] = height;
        total += height;
    }
    const bottomOffsetsPx = new Array<number>(count);
    for (let i = 0; i < count; i++) {
        bottomOffsetsPx[i] = total - topOffsetsPx[i] - heightsPx[i];
    }
    return { keys, heightsPx, topOffsetsPx, bottomOffsetsPx, totalHeightPx: total, indexByKey };
}

// The entries intersecting [distance, distance + viewportHeight] from the
// bottom, padded by overscanCount on both sides.
export function computeVisibleRange(args: {
    layout: LayoutModel;
    distanceFromBottomPx: number;
    viewportHeightPx: number;
    overscanCount: number;
    /**
     * When entries can be zero-height (folded away), reaching either end of the
     * content drops the overscan on that side: at the very bottom the window
     * must run to the newest entry, and at the very top to the oldest, or the
     * end of the list would sit inside a gap of unmounted entries.
     */
    collapseEmptyRows?: boolean;
}): RenderRange {
    const { layout, overscanCount } = args;
    const count = layout.keys.length;
    if (count === 0) return { startIndex: 0, endIndex: 0 };
    const collapse = args.collapseEmptyRows === true;
    const bottomEdge = Math.min(Math.max(0, args.distanceFromBottomPx), layout.totalHeightPx);
    const topEdge = Math.min(bottomEdge + Math.max(0, args.viewportHeightPx), layout.totalHeightPx);
    const first = collapse && topEdge === layout.totalHeightPx
        ? 0
        : firstIndexWithBottomBelow(layout.bottomOffsetsPx, topEdge);
    const pastLast = collapse && bottomEdge === 0
        ? count
        : firstIndexWithTopAtOrBelow(layout.bottomOffsetsPx, layout.heightsPx, bottomEdge);
    return {
        startIndex: Math.max(0, first - overscanCount),
        endIndex: Math.min(count, Math.max(pastLast, first + 1) + overscanCount),
    };
}

// bottomOffsetsPx is descending: first index whose bottom edge is strictly
// below `limit` = the topmost entry that pokes under the viewport's top edge.
function firstIndexWithBottomBelow(bottomOffsetsPx: number[], limit: number): number {
    let lo = 0;
    let hi = bottomOffsetsPx.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((bottomOffsetsPx[mid] ?? 0) < limit) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    return lo;
}

// First index whose TOP edge (bottomOffset + height) is at or below `limit`
// = one past the bottommost entry still intersecting the viewport's bottom edge.
function firstIndexWithTopAtOrBelow(bottomOffsetsPx: number[], heightsPx: number[], limit: number): number {
    let lo = 0;
    let hi = bottomOffsetsPx.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((bottomOffsetsPx[mid] ?? 0) + (heightsPx[mid] ?? 0) <= limit) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    return lo;
}

// Teleport the window so it starts at the anchor, preserving the window size.
// Used when the entry set changes (the old range's indices no longer point at
// the same entries) and when jumping.
export function rangeAroundAnchor(args: {
    layout: LayoutModel;
    anchorKey: string;
    previousRange: RenderRange;
}): RenderRange | null {
    const index = args.layout.indexByKey.get(args.anchorKey);
    if (index == null) return null;
    const size = args.previousRange.endIndex - args.previousRange.startIndex;
    return { startIndex: index, endIndex: Math.min(args.layout.keys.length, index + size) };
}

// Distance from the content bottom to the entry's TOP edge.
export function entryTopFromBottom(layout: LayoutModel, key: string): number | null {
    const index = layout.indexByKey.get(key);
    if (index == null) return null;
    return (layout.bottomOffsetsPx[index] ?? 0) + (layout.heightsPx[index] ?? 0);
}

// Distance from the content bottom to the entry's BOTTOM edge — the edge an entry has in common
// with the one below it, and the one a change of its own height does not move.
export function entryBottomFromBottom(layout: LayoutModel, key: string): number | null {
    const index = layout.indexByKey.get(key);
    if (index == null) return null;
    return layout.bottomOffsetsPx[index] ?? 0;
}

/**
 * How far the distance from the bottom has to move for the reader's line to stay where it is.
 *
 * The line is the anchor's BOTTOM edge, and which edge that is is the whole of the rule:
 *
 *   - an entry's own height sits ABOVE its bottom edge, so an entry that changes its own height
 *     changes nothing under it — and a reader parked on a row that gives up 33px because a page of
 *     history arrived is reading the pixels BELOW that row, not the row's own box. Holding the top
 *     edge instead makes that row's height a shift of the whole screen, which is a 33px jump of the
 *     conversation under their eyes on every page;
 *   - an entry's own height sits BELOW the bottom edge of every entry above it, so a fold under the
 *     line pushes the line and comes back here as the line's movement. That is the fold's rule as
 *     the measurement batch states it (`absorptionLinePx` is the same edge), so both paths agree on
 *     which pixels stay: the line's, with everything under it sliding by what changed.
 *
 * Zero when either layout does not know the anchor, or when the line did not move.
 */
export function shiftForAnchorLine(args: {
    previous: LayoutModel;
    next: LayoutModel;
    anchorKey: string;
}): number {
    const before = entryBottomFromBottom(args.previous, args.anchorKey);
    const after = entryBottomFromBottom(args.next, args.anchorKey);
    if (before == null || after == null) return 0;
    return after - before;
}

// The canvas sits between the list's header spacer and footer inside the
// scroller. Keeping it at least as tall as the remaining viewport prevents a
// short, newly-mounted conversation from being clipped by the canvas while
// its estimated row heights are replaced with real measurements.
export function minimumCanvasHeightPx(args: {
    viewportHeightPx: number;
    headerInsetPx: number;
    footerHeightPx: number;
}): number {
    return Math.max(0, args.viewportHeightPx - args.headerInsetPx - args.footerHeightPx);
}

// First measured entry inside the strict viewport (no overscan) present in
// both layouts — the compensation anchor for an entry-set change. Measured
// only: an estimated height would make the compensation itself a guess.
export function pickCompensationAnchor(args: {
    previousLayout: LayoutModel;
    nextLayout: LayoutModel;
    distanceFromBottomPx: number;
    viewportHeightPx: number;
    measuredHeightsByKey: Record<string, number>;
    /** Entries that are pure spacing, never content: unusable as an anchor. */
    gapKeys?: Set<string>;
    /** With zero-height entries in play, one of them cannot anchor anything. */
    collapseEmptyRows?: boolean;
}): string | null {
    const range = computeVisibleRange({
        layout: args.previousLayout,
        distanceFromBottomPx: args.distanceFromBottomPx,
        viewportHeightPx: args.viewportHeightPx,
        overscanCount: 0,
    });
    for (let i = range.startIndex; i < range.endIndex; i++) {
        const key = args.previousLayout.keys[i];
        if (key == null) continue;
        if (args.gapKeys?.has(key)) continue;
        if (args.collapseEmptyRows === true && (args.previousLayout.heightsPx[i] ?? 0) <= 0) continue;
        if (args.measuredHeightsByKey[key] == null) continue;
        if (!args.nextLayout.indexByKey.has(key)) continue;
        return key;
    }
    return null;
}

/** Breathing room left below any floating top header when top-aligning a tall jump target. */
export const CHAT_JUMP_TOP_MARGIN_PX = 16;

/**
 * Shared viewport/alignment classification for message jumps on both web and native:
 * - Short entries that fit within `[topInset + topMargin, viewport - bottomInset - topMargin]`
 *   are vertically centered in the usable viewport.
 * - Tall entries that exceed that band are top-aligned so the reader starts at the beginning.
 */
export function resolveMessageJumpViewport(args: {
    viewportHeightPx: number;
    entryHeightPx?: number;
    topInsetPx?: number;
    bottomInsetPx?: number;
    topMarginPx?: number;
}): {
    viewportHeightPx: number;
    topInsetPx: number;
    bottomInsetPx: number;
    usableHeightPx: number;
    topMarginPx: number;
    topAligned: boolean;
} {
    const viewportHeightPx = Math.max(0, args.viewportHeightPx);
    const topInsetPx = Math.max(0, args.topInsetPx ?? 0);
    const bottomInsetPx = Math.max(0, args.bottomInsetPx ?? 0);
    const usableHeightPx = Math.max(0, viewportHeightPx - topInsetPx - bottomInsetPx);
    const topMarginPx = Math.min(Math.max(0, args.topMarginPx ?? 0), usableHeightPx / 4);
    const topAligned = args.entryHeightPx != null
        && args.entryHeightPx > usableHeightPx - 2 * topMarginPx;
    return {
        viewportHeightPx,
        topInsetPx,
        bottomInsetPx,
        usableHeightPx,
        topMarginPx,
        topAligned,
    };
}

// Distance that positions an entry in the viewport for a message jump:
// - Short entries that fit within the usable viewport (below any floating top inset, with optional
//   top/bottom breathing margin) are vertically centered in that usable area.
// - Tall entries that exceed the usable viewport are top-aligned so the reader starts from the
//   beginning of the message instead of landing mid-message.
// Clamped to the reachable scroll range `[0, totalHeightPx + maxExtraTopPx - viewportHeightPx]` so
// jumping to the topmost entry never asks for an unreachable scroll offset beyond the top edge.
export function distanceToCenterEntry(args: {
    layout: LayoutModel;
    key: string;
    viewportHeightPx: number;
    /** Floating header height covering the top edge of the viewport (px). */
    topInsetPx?: number;
    /** Breathing room below `topInsetPx` when top-aligning a tall entry (px). */
    topMarginPx?: number;
    /** Spacer height above the model canvas (e.g. header spacer) extending the reachable top scroll range. */
    maxExtraTopPx?: number;
}): number | null {
    const index = args.layout.indexByKey.get(args.key);
    if (index == null) return null;
    const entryBottomPx = args.layout.bottomOffsetsPx[index] ?? 0;
    const entryHeightPx = args.layout.heightsPx[index] ?? 0;
    const {
        viewportHeightPx,
        usableHeightPx,
        topMarginPx,
        topAligned,
    } = resolveMessageJumpViewport({
        viewportHeightPx: args.viewportHeightPx,
        entryHeightPx,
        topInsetPx: args.topInsetPx,
        topMarginPx: args.topMarginPx,
    });
    const maxExtraTopPx = Math.max(0, args.maxExtraTopPx ?? 0);
    const maxDistance = Math.max(0, args.layout.totalHeightPx + maxExtraTopPx - viewportHeightPx);

    // Both branches meet continuously at `entryHeightPx === usableHeightPx - 2 * topMarginPx`.
    const rawDistance = topAligned
        ? entryBottomPx + entryHeightPx - usableHeightPx + topMarginPx
        : entryBottomPx + entryHeightPx / 2 - usableHeightPx / 2;

    return Math.min(maxDistance, Math.max(0, rawDistance));
}

export function rangeContains(outer: RenderRange, inner: RenderRange): boolean {
    return outer.startIndex <= inner.startIndex && outer.endIndex >= inner.endIndex;
}

export function sameKeys(a: string[], b: string[]): boolean {
    return a === b || (a.length === b.length && a.every((key, i) => key === b[i]));
}

// Next viewport state for a scroll/resize. Hysteresis: while the current
// window still covers the needed range (and the entry set is unchanged), keep
// it — small scrolls then cause zero React commits. Returns the SAME object
// when nothing changes so callers can skip setState entirely.
export function nextViewportState(args: {
    current: ViewportState;
    layout: LayoutModel;
    distanceFromBottomPx: number;
    viewportHeightPx: number;
    overscanCount: number;
}): ViewportState {
    const { current, layout } = args;
    const clamped = Math.min(Math.max(0, args.distanceFromBottomPx), layout.totalHeightPx);
    const needed = computeVisibleRange({
        layout,
        distanceFromBottomPx: clamped,
        viewportHeightPx: args.viewportHeightPx,
        overscanCount: args.overscanCount,
    });
    const keysUnchanged = sameKeys(current.keys, layout.keys);
    const range = keysUnchanged && rangeContains(current.renderedRange, needed) ? current.renderedRange : needed;
    if (
        current.distanceFromBottomPx === clamped
        && current.viewportHeightPx === args.viewportHeightPx
        && current.renderedRange.startIndex === range.startIndex
        && current.renderedRange.endIndex === range.endIndex
        && keysUnchanged
    ) {
        return current;
    }
    return {
        distanceFromBottomPx: clamped,
        renderedRange: range,
        keys: layout.keys,
        viewportHeightPx: args.viewportHeightPx,
    };
}
