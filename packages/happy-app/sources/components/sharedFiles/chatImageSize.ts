/**
 * Proportional chat image sizing following the Element / Matrix (`matrix-react-sdk` ImageSize.suggestedSize)
 * approach: fit an image inside a max bounding box while strictly preserving its aspect ratio, never
 * upscaling smaller images and never cropping.
 *
 * Returning explicit pixel `{ width, height }` instead of combining `width: '100%'`, `maxWidth`, and
 * `aspectRatio` also avoids a React Native Yoga layout quirk where `aspectRatio` derives height from the
 * unclamped 100% width before `maxWidth` is applied.
 */

export const CHAT_IMAGE_MAX_HEIGHT = 360;
/** Upper bound on width in wide (desktop/tablet) layouts; mobile naturally clamps to the chat column width. */
export const CHAT_IMAGE_MAX_WIDTH = 640;
/** Default horizontal inset (16pt left + 16pt right) used before the container's onLayout reports its width. */
export const CHAT_IMAGE_HORIZONTAL_INSET = 32;
/** Minimum touch target dimension so very narrow or flat images remain easy to tap open. */
export const CHAT_IMAGE_MIN_TAP_SIZE = 44;

export type ChatImageSize = {
    width: number;
    height: number;
};

export type ChatImageHitSlop = {
    top: number;
    bottom: number;
    left: number;
    right: number;
};

/**
 * Available maximum width for a chat image, preferring the measured container width once `onLayout`
 * has fired and falling back to the window / layout column width on the initial frame.
 */
export function resolveChatImageMaxWidth(
    containerWidth: number | null | undefined,
    windowWidth: number,
    layoutMaxWidth?: number,
): number {
    if (typeof containerWidth === 'number' && Number.isFinite(containerWidth) && containerWidth > 0) {
        return Math.min(containerWidth, CHAT_IMAGE_MAX_WIDTH);
    }
    const safeWindowW = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : CHAT_IMAGE_MAX_WIDTH;
    const safeLayoutW = typeof layoutMaxWidth === 'number' && Number.isFinite(layoutMaxWidth) && layoutMaxWidth > 0
        ? layoutMaxWidth
        : safeWindowW;
    const estimatedColumnW = Math.max(1, Math.min(safeWindowW, safeLayoutW) - CHAT_IMAGE_HORIZONTAL_INSET);
    return Math.min(estimatedColumnW, CHAT_IMAGE_MAX_WIDTH);
}

/**
 * Compute the exact display `{ width, height }` for an image inside a `maxWidth x maxHeight` box.
 * Never upscales beyond `sourceWidth x sourceHeight` and never crops.
 */
export function calculateChatImageSize(
    sourceWidth: number,
    sourceHeight: number,
    maxWidth: number,
    maxHeight: number = CHAT_IMAGE_MAX_HEIGHT,
): ChatImageSize {
    const boundW = Math.min(
        Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : CHAT_IMAGE_MAX_WIDTH,
        CHAT_IMAGE_MAX_WIDTH,
    );
    const boundH = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : CHAT_IMAGE_MAX_HEIGHT;

    if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
        // 16:9 placeholder before an external image reports its natural dimensions
        const height = Math.min(boundH, boundW * (9 / 16));
        return {
            width: Math.max(1, Math.round(height * (16 / 9))),
            height: Math.max(1, Math.round(height)),
        };
    }

    const ratio = sourceWidth / sourceHeight;
    const constrainedW = Math.min(boundW, sourceWidth);
    const constrainedH = Math.min(boundH, sourceHeight);

    if (constrainedH * ratio < constrainedW) {
        return {
            width: Math.max(1, Math.round(constrainedH * ratio)),
            height: Math.max(1, Math.round(constrainedH)),
        };
    }

    return {
        width: Math.max(1, Math.round(constrainedW)),
        height: Math.max(1, Math.round(constrainedW / ratio)),
    };
}

/** Extra touch padding when an uncropped thin/flat image is smaller than the minimum tap target. */
export function chatImageHitSlop(size: ChatImageSize): ChatImageHitSlop | undefined {
    const horizontal = Math.max(0, Math.ceil((CHAT_IMAGE_MIN_TAP_SIZE - size.width) / 2));
    const vertical = Math.max(0, Math.ceil((CHAT_IMAGE_MIN_TAP_SIZE - size.height) / 2));
    if (horizontal === 0 && vertical === 0) return undefined;
    return { top: vertical, bottom: vertical, left: horizontal, right: horizontal };
}
