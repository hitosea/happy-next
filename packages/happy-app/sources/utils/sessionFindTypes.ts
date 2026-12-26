import type { MessageJumpTarget } from '@/sync/typesMessage';

export interface SessionFindViewportSnapshot {
    /** Message IDs intersecting the visible viewport (chronological: oldest -> newest). */
    visibleIds: string[];
    /** Newest message ID immediately above (older than) the visible viewport, if any. */
    olderAnchorId: string | null;
}

export interface SessionFindListController {
    /** The DOM element wrapping the currently mounted virtualized message rows. */
    getContainerElement: () => HTMLElement | null;
    /** The scroller DOM element, used to compute visible reading bounds for intra-message Range scrolling. */
    getScrollerElement: () => HTMLElement | null;
    /** Snapshot of which messages are currently visible on screen, for viewport-proximity initial hit anchoring. */
    getViewportSnapshot: () => SessionFindViewportSnapshot;
    /** Subscribe to virtualized window / row layout commits so CSS.highlights stays synced on scroll & unfold. */
    subscribeRenderedWindow: (listener: () => void) => () => void;
    /** Jump to a message (paging older history & unfolding hidden turns/segments). Returns true once mounted. */
    jumpToMessage: (target: MessageJumpTarget, options?: { silent?: boolean }) => Promise<boolean>;
    /** Shift the column-reverse scroller by `deltaDistanceFromBottomPx` so an intra-message Range enters view. */
    nudgeScrollDistancePx: (deltaDistanceFromBottomPx: number) => void;
}
