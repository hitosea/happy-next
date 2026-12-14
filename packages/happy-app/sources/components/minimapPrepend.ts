/**
 * Pure helpers for keeping scroll position, hover/selection indices, visible ranges, and frozen
 * rail windows anchored to the exact same landmarks when older minimap items are prepended (or
 * interleaved from another landmark category).
 */

export type IndexRange = {
    first: number;
    last: number;
};

/**
 * Resolve where the landmark that sat at `oldIndex` in `prevIds` now sits in `nextIds`.
 * Returns `null` if `oldIndex` is null, out of range, or the landmark is no longer present.
 */
export function remapIndexById(
    prevIds: readonly string[],
    nextIds: readonly string[],
    oldIndex: number | null,
): number | null {
    if (oldIndex === null || oldIndex < 0 || oldIndex >= prevIds.length) {
        return null;
    }
    const id = prevIds[oldIndex];
    const nextIndex = nextIds.indexOf(id);
    return nextIndex >= 0 ? nextIndex : null;
}

/**
 * Remap a visible `{ first, last }` row range by landmark id so the rail keeps highlighting the
 * exact same rows after prepending older landmarks.
 */
export function remapRangeById(
    prevIds: readonly string[],
    nextIds: readonly string[],
    range: IndexRange | null,
): IndexRange | null {
    if (range === null) return null;
    const nextFirst = remapIndexById(prevIds, nextIds, range.first);
    const nextLast = remapIndexById(prevIds, nextIds, range.last);
    if (nextFirst === null || nextLast === null) {
        return null;
    }
    return {
        first: Math.min(nextFirst, nextLast),
        last: Math.max(nextFirst, nextLast),
    };
}

export type PrependScrollCompensation = {
    nextScrollY: number;
    deltaRows: number;
    deltaY: number;
};

/**
 * Compute the exact new scrollY needed to keep the top visible landmark anchored at the same
 * vertical pixel when older landmarks are inserted above it and/or the top "load older" header
 * changes height (e.g. disappears once `hasMore` becomes `false`).
 */
export function computePrependScrollOffset(params: {
    prevIds: readonly string[];
    nextIds: readonly string[];
    prevScrollY: number;
    prevHeaderOffset: number;
    nextHeaderOffset: number;
    rowHeight: number;
    viewportHeight: number;
    nextContentHeight: number;
}): PrependScrollCompensation | null {
    const {
        prevIds,
        nextIds,
        prevScrollY,
        prevHeaderOffset,
        nextHeaderOffset,
        rowHeight,
        viewportHeight,
        nextContentHeight,
    } = params;
    if (prevIds.length === 0 || nextIds.length === 0 || rowHeight <= 0) {
        return null;
    }

    const rawTopRow = Math.floor((prevScrollY - prevHeaderOffset) / rowHeight);
    const anchorIndex = Math.max(0, Math.min(prevIds.length - 1, rawTopRow));
    const nextAnchorIndex = remapIndexById(prevIds, nextIds, anchorIndex);
    if (nextAnchorIndex === null) {
        return null;
    }

    const deltaRows = nextAnchorIndex - anchorIndex;
    const deltaHeader = nextHeaderOffset - prevHeaderOffset;
    const deltaY = deltaRows * rowHeight + deltaHeader;
    if (deltaY === 0) {
        return null;
    }

    const maxScroll = Math.max(0, nextContentHeight - viewportHeight);
    const nextScrollY = Math.max(0, Math.min(maxScroll, prevScrollY + deltaY));
    return {
        nextScrollY,
        deltaRows,
        deltaY,
    };
}
