/**
 * Image type and dimensions read from a file's first bytes, for the formats the app shows
 * (PNG, JPEG, GIF, WebP). Signatures, not extensions, decide — a renamed text file is no image.
 */

export type ImageInfo = { mimeType: string; width: number; height: number };

/** Bytes to read for `readImageInfo`; a JPEG's EXIF segment can push its frame header this far. */
export const IMAGE_INFO_HEAD_BYTES = 256 * 1024;

export function imageMimeType(data: Buffer): string | null {
    if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
    if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
    if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    return null;
}

/** EXIF orientation from an APP1 segment body (after the length), or 1 when absent. */
function exifOrientation(data: Buffer, start: number, end: number): number {
    if (data.subarray(start, start + 6).toString('binary') !== 'Exif\0\0') return 1;
    const tiff = start + 6;
    const little = data.subarray(tiff, tiff + 2).toString('ascii') === 'II';
    const u16 = (at: number) => little ? data.readUInt16LE(at) : data.readUInt16BE(at);
    const u32 = (at: number) => little ? data.readUInt32LE(at) : data.readUInt32BE(at);
    const ifd = tiff + u32(tiff + 4);
    if (ifd + 2 > end) return 1;
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > end) break;
        if (u16(entry) === 0x0112) return u16(entry + 8);
    }
    return 1;
}

function jpegSize(data: Buffer): { width: number; height: number } | null {
    let offset = 2;
    let orientation = 1;
    while (offset + 9 < data.length) {
        if (data[offset] !== 0xff) return null;
        const marker = data[offset + 1];
        // Fill bytes and markers without a length
        if (marker === 0xff) { offset += 1; continue; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
        const length = data.readUInt16BE(offset + 2);
        // Start-of-frame markers carry the size; C4 (DHT), C8 (JPG) and CC (DAC) share the range but do not
        if (marker === 0xe1) {
            try {
                orientation = exifOrientation(data, offset + 4, Math.min(data.length, offset + 2 + length));
            } catch {
                // A malformed EXIF block leaves the picture upright
            }
        }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            const height = data.readUInt16BE(offset + 5);
            const width = data.readUInt16BE(offset + 7);
            // Orientations 5–8 turn the picture a quarter, so it displays with the sides swapped
            return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
        }
        offset += 2 + length;
    }
    return null;
}

function webpSize(data: Buffer): { width: number; height: number } | null {
    if (data.length < 30) return null;
    const chunk = data.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X') return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
    if (chunk === 'VP8L') {
        const bits = data.readUInt32LE(21);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (chunk === 'VP8 ') return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    return null;
}

/** Type and size of an image from its head, or null when it is not one the app shows. */
export function readImageInfo(head: Buffer): ImageInfo | null {
    const mimeType = imageMimeType(head);
    if (!mimeType) return null;
    let size: { width: number; height: number } | null = null;
    try {
        if (mimeType === 'image/png' && head.length >= 24) size = { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
        else if (mimeType === 'image/gif' && head.length >= 10) size = { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
        else if (mimeType === 'image/jpeg') size = jpegSize(head);
        else size = webpSize(head);
    } catch {
        size = null;
    }
    if (!size || !(size.width > 0) || !(size.height > 0)) return null;
    return { mimeType, ...size };
}
