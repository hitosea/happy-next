import { describe, expect, it } from 'vitest';
import {
    CHAT_IMAGE_MAX_HEIGHT,
    CHAT_IMAGE_MAX_WIDTH,
    calculateChatImageSize,
    chatImageHitSlop,
    resolveChatImageMaxWidth,
} from './chatImageSize';

describe('calculateChatImageSize', () => {
    it('fits standard portrait phone screenshots to maxHeight without stretching or cropping', () => {
        // iPhone 9:19.5 screenshot on a 358pt mobile column
        expect(calculateChatImageSize(1170, 2532, 358)).toEqual({ width: 166, height: 360 });
    });

    it('fits tall screenshots (1:3, 1:4, 1:5, 1:10) proportionally inside maxHeight', () => {
        expect(calculateChatImageSize(1170, 3510, 358)).toEqual({ width: 120, height: 360 });
        expect(calculateChatImageSize(1170, 4680, 358)).toEqual({ width: 90, height: 360 });
        expect(calculateChatImageSize(1170, 5850, 358)).toEqual({ width: 72, height: 360 });
        expect(calculateChatImageSize(1170, 11700, 358)).toEqual({ width: 36, height: 360 });
    });

    it('fits landscape screenshots to column width on mobile and max width on desktop', () => {
        // 16:9 desktop screenshot
        expect(calculateChatImageSize(1920, 1080, 358)).toEqual({ width: 358, height: 201 });
        expect(calculateChatImageSize(1920, 1080, 768)).toEqual({ width: 640, height: 360 });
        // Wide banner
        expect(calculateChatImageSize(4000, 400, 358)).toEqual({ width: 358, height: 36 });
    });

    it('never upscales small images regardless of aspect ratio', () => {
        expect(calculateChatImageSize(60, 300, 358)).toEqual({ width: 60, height: 300 });
        expect(calculateChatImageSize(300, 50, 358)).toEqual({ width: 300, height: 50 });
        expect(calculateChatImageSize(80, 80, 358)).toEqual({ width: 80, height: 80 });
    });

    it('respects narrow containers for square and slightly tall images', () => {
        expect(calculateChatImageSize(1000, 1000, 200)).toEqual({ width: 200, height: 200 });
        expect(calculateChatImageSize(1000, 1200, 200)).toEqual({ width: 200, height: 240 });
    });

    it('falls back to a bounded 16:9 box when source dimensions are unknown', () => {
        expect(calculateChatImageSize(0, 0, 358)).toEqual({ width: 358, height: 201 });
        expect(calculateChatImageSize(Number.NaN, -10, 800)).toEqual({
            width: CHAT_IMAGE_MAX_WIDTH,
            height: CHAT_IMAGE_MAX_HEIGHT,
        });
    });
});

describe('resolveChatImageMaxWidth', () => {
    it('prefers measured container width and clamps to CHAT_IMAGE_MAX_WIDTH', () => {
        expect(resolveChatImageMaxWidth(340, 390, 844)).toBe(340);
        expect(resolveChatImageMaxWidth(900, 1200, 1400)).toBe(CHAT_IMAGE_MAX_WIDTH);
    });

    it('falls back to estimated column width before onLayout fires', () => {
        expect(resolveChatImageMaxWidth(null, 390, 844)).toBe(358);
        expect(resolveChatImageMaxWidth(undefined, 1200, 800)).toBe(CHAT_IMAGE_MAX_WIDTH);
        expect(resolveChatImageMaxWidth(0, 500, 800)).toBe(468);
    });
});

describe('chatImageHitSlop', () => {
    it('returns undefined when both dimensions meet the minimum tap size', () => {
        expect(chatImageHitSlop({ width: 166, height: 360 })).toBeUndefined();
        expect(chatImageHitSlop({ width: 44, height: 44 })).toBeUndefined();
    });

    it('pads only the narrow or flat axis up to the minimum tap size', () => {
        expect(chatImageHitSlop({ width: 36, height: 360 })).toEqual({ top: 0, bottom: 0, left: 4, right: 4 });
        expect(chatImageHitSlop({ width: 358, height: 36 })).toEqual({ top: 4, bottom: 4, left: 0, right: 0 });
        expect(chatImageHitSlop({ width: 20, height: 20 })).toEqual({ top: 12, bottom: 12, left: 12, right: 12 });
    });
});
