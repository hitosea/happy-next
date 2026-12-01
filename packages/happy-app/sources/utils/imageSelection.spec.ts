import { describe, expect, it } from 'vitest';
import {
    appendWithinLimit,
    isPickerImageAsset,
    isServerSupportedImageType,
    normalizeImageMimeType,
} from './imageSelection';

describe('appendWithinLimit', () => {
    it('fills only the remaining attachment slots', () => {
        expect(appendWithinLimit(['one', 'two', 'three'], ['four', 'five'], 4))
            .toEqual(['one', 'two', 'three', 'four']);
    });

    it('keeps the current array when it is already full', () => {
        const current = ['one', 'two'];
        expect(appendWithinLimit(current, ['three'], 2)).toBe(current);
    });
});

describe('image picker MIME helpers', () => {
    it('accepts iOS HEIC/HEIF and other raster image assets for transcoding', () => {
        expect(isPickerImageAsset({ type: 'image', mimeType: 'image/heic' })).toBe(true);
        expect(isPickerImageAsset({ type: 'image', mimeType: 'image/HEIF' })).toBe(true);
        expect(isPickerImageAsset({ type: 'image', mimeType: 'image/png' })).toBe(true);
        expect(isPickerImageAsset({ type: 'image', mimeType: undefined })).toBe(true);
        expect(isPickerImageAsset({ type: 'video', mimeType: 'video/mp4' })).toBe(false);
        expect(isPickerImageAsset({ type: 'image', mimeType: 'application/pdf' })).toBe(false);
    });

    it('distinguishes server-supported JPEG/PNG from formats that must be transcoded', () => {
        expect(normalizeImageMimeType('IMAGE/HEIC')).toBe('image/heic');
        expect(isServerSupportedImageType('image/jpeg')).toBe(true);
        expect(isServerSupportedImageType('image/PNG')).toBe(true);
        expect(isServerSupportedImageType('image/heic')).toBe(false);
        expect(isServerSupportedImageType('image/webp')).toBe(false);
    });
});
