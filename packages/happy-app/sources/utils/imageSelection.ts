export const MAX_CHAT_IMAGES = 20;

const UPLOADABLE_PASSTHROUGH_TYPES = new Set(['image/jpeg', 'image/png']);

export function normalizeImageMimeType(mimeType?: string | null): string {
    return (mimeType || 'image/jpeg').trim().toLowerCase();
}

/** True for any raster image asset that can be uploaded directly or transcoded to JPEG. */
export function isPickerImageAsset(asset: { type?: string | null; mimeType?: string | null }): boolean {
    if (asset.type === 'video') return false;
    const mime = asset.mimeType?.trim().toLowerCase();
    if (!mime) return true;
    return mime.startsWith('image/');
}

/** Server `/v1/chat/upload-image` only accepts JPEG and PNG. */
export function isServerSupportedImageType(mimeType: string): boolean {
    return UPLOADABLE_PASSTHROUGH_TYPES.has(normalizeImageMimeType(mimeType));
}

export function appendWithinLimit<T>(current: T[], incoming: T[], limit: number): T[] {
    if (current.length >= limit || incoming.length === 0) return current;
    return [...current, ...incoming.slice(0, limit - current.length)];
}
