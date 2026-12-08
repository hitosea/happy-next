export const IMAGE_VIEWER_RENDER_WINDOW = 2;

export function clampImageViewerIndex(initialIndex: number, imageCount: number): number {
  if (imageCount <= 0) {
    return 0;
  }

  return Math.min(Math.max(Math.trunc(initialIndex), 0), imageCount - 1);
}

/** Whether page `index` is inside the active render window around `currentIndex`. */
export function shouldRenderImageViewerPage(
  index: number,
  currentIndex: number,
  windowRadius: number = IMAGE_VIEWER_RENDER_WINDOW,
): boolean {
  return Math.abs(index - currentIndex) <= windowRadius;
}

/** Page index corresponding to horizontal scroll offset `offsetX`. */
export function imageViewerPageFromOffset(
  offsetX: number,
  pageWidth: number,
  imageCount: number,
): number {
  if (imageCount <= 0 || pageWidth <= 0) {
    return 0;
  }

  return clampImageViewerIndex(Math.round(offsetX / pageWidth), imageCount);
}

/**
 * Whether both the ScrollView viewport and its content have laid out far enough
 * to scroll reliably to `targetIndex`.
 */
export function isImageViewerLayoutReadyForIndex(
  layoutWidth: number,
  contentWidth: number,
  pageWidth: number,
  targetIndex: number,
): boolean {
  if (layoutWidth <= 0 || pageWidth <= 0 || targetIndex < 0) {
    return false;
  }

  return contentWidth >= targetIndex * pageWidth + pageWidth * 0.5;
}

/**
 * Resolves the next `currentIndex` on an `onScroll` event, ignoring stale
 * pre-layout or mid-jump offsets while an initial or programmatic scroll to
 * `pendingTarget` is still in flight.
 */
export function resolveImageViewerScrollUpdate(params: {
  offsetX: number;
  pageWidth: number;
  imageCount: number;
  pendingTarget: number | null;
}): { nextIndex: number | null; reachedPendingTarget: boolean } {
  const pageIndex = imageViewerPageFromOffset(params.offsetX, params.pageWidth, params.imageCount);
  if (params.pendingTarget === null) {
    return { nextIndex: pageIndex, reachedPendingTarget: false };
  }

  if (pageIndex === params.pendingTarget) {
    return { nextIndex: pageIndex, reachedPendingTarget: true };
  }

  return { nextIndex: null, reachedPendingTarget: false };
}
