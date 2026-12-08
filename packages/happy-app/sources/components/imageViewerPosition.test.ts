import { describe, expect, it } from 'vitest';

import {
  clampImageViewerIndex,
  imageViewerPageFromOffset,
  isImageViewerLayoutReadyForIndex,
  resolveImageViewerScrollUpdate,
  shouldRenderImageViewerPage,
} from './imageViewerPosition';

describe('image viewer positioning', () => {
  it('clamps indices to the available image range', () => {
    expect(clampImageViewerIndex(-1, 4)).toBe(0);
    expect(clampImageViewerIndex(4, 4)).toBe(3);
    expect(clampImageViewerIndex(2, 0)).toBe(0);
  });

  it('only renders pages inside the active window around currentIndex', () => {
    expect(shouldRenderImageViewerPage(19, 19)).toBe(true);
    expect(shouldRenderImageViewerPage(17, 19)).toBe(true);
    expect(shouldRenderImageViewerPage(16, 19)).toBe(false);
    expect(shouldRenderImageViewerPage(0, 19)).toBe(false);
  });

  it('maps scroll offsets to clamped page indices', () => {
    expect(imageViewerPageFromOffset(0, 400, 20)).toBe(0);
    expect(imageViewerPageFromOffset(19 * 400, 400, 20)).toBe(19);
    expect(imageViewerPageFromOffset(19 * 400 + 50, 400, 20)).toBe(19);
    expect(imageViewerPageFromOffset(-100, 400, 20)).toBe(0);
    expect(imageViewerPageFromOffset(400, 0, 20)).toBe(0);
  });

  it('waits until both viewport and content width cover the target page', () => {
    expect(isImageViewerLayoutReadyForIndex(0, 8000, 400, 19)).toBe(false);
    expect(isImageViewerLayoutReadyForIndex(400, 0, 400, 19)).toBe(false);
    expect(isImageViewerLayoutReadyForIndex(400, 4000, 400, 19)).toBe(false);
    expect(isImageViewerLayoutReadyForIndex(400, 8000, 400, 19)).toBe(true);
    // Tolerates minor subpixel rounding differences across many pages.
    expect(isImageViewerLayoutReadyForIndex(393, 393.33 * 20 - 5, 393.33, 19)).toBe(true);
  });

  it('ignores stale pre-layout or mid-jump scroll offsets until the target page is reached', () => {
    expect(resolveImageViewerScrollUpdate({
      offsetX: 0,
      pageWidth: 400,
      imageCount: 20,
      pendingTarget: 19,
    })).toEqual({ nextIndex: null, reachedPendingTarget: false });

    expect(resolveImageViewerScrollUpdate({
      offsetX: 10 * 400,
      pageWidth: 400,
      imageCount: 20,
      pendingTarget: 19,
    })).toEqual({ nextIndex: null, reachedPendingTarget: false });

    expect(resolveImageViewerScrollUpdate({
      offsetX: 19 * 400,
      pageWidth: 400,
      imageCount: 20,
      pendingTarget: 19,
    })).toEqual({ nextIndex: 19, reachedPendingTarget: true });

    expect(resolveImageViewerScrollUpdate({
      offsetX: 18 * 400,
      pageWidth: 400,
      imageCount: 20,
      pendingTarget: null,
    })).toEqual({ nextIndex: 18, reachedPendingTarget: false });
  });
});
