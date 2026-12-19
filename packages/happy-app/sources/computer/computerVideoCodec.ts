export const FALLBACK_COMPUTER_H264_CODEC = 'avc1.42E01F';

/**
 * Decodes a base64 string into a Uint8Array in both browser and Node environments.
 */
export function base64ToUint8Array(base64: string): Uint8Array {
    if (typeof atob === 'function') {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }
    if (typeof Buffer !== 'undefined') {
        const buf = Buffer.from(base64, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    throw new Error('No base64 decoder available');
}

export interface ComputerAnnexBNalUnit {
    type: number;
    startCodeOffset: number;
    nalOffset: number;
    data: Uint8Array;
}

export function splitAnnexBNalUnits(bytes: Uint8Array): ComputerAnnexBNalUnit[] {
    const startCodes: Array<{ startCodeOffset: number; nalOffset: number }> = [];

    for (let i = 0; i < bytes.length - 3; i++) {
        if (bytes[i] !== 0 || bytes[i + 1] !== 0) {
            continue;
        }
        if (bytes[i + 2] === 1) {
            startCodes.push({ startCodeOffset: i, nalOffset: i + 3 });
            i += 2;
        } else if (bytes[i + 2] === 0 && i + 3 < bytes.length && bytes[i + 3] === 1) {
            startCodes.push({ startCodeOffset: i, nalOffset: i + 4 });
            i += 3;
        }
    }

    const units: ComputerAnnexBNalUnit[] = [];
    for (let idx = 0; idx < startCodes.length; idx++) {
        const current = startCodes[idx];
        const nextStart =
            idx + 1 < startCodes.length ? startCodes[idx + 1].startCodeOffset : bytes.length;
        if (current.nalOffset >= nextStart) {
            continue;
        }
        const data = bytes.subarray(current.nalOffset, nextStart);
        units.push({
            type: data[0] & 0x1f,
            startCodeOffset: current.startCodeOffset,
            nalOffset: current.nalOffset,
            data,
        });
    }
    return units;
}

function toHexByte(value: number): string {
    return (value & 0xff).toString(16).padStart(2, '0').toUpperCase();
}

export function extractSpsCodecString(bytes: Uint8Array): string {
    const units = splitAnnexBNalUnits(bytes);
    for (const unit of units) {
        if (unit.type === 7 && unit.data.length >= 4) {
            return `avc1.${toHexByte(unit.data[1])}${toHexByte(unit.data[2])}${toHexByte(unit.data[3])}`;
        }
    }
    return FALLBACK_COMPUTER_H264_CODEC;
}

export function hasSpsNalUnit(bytes: Uint8Array): boolean {
    return splitAnnexBNalUnits(bytes).some((u) => u.type === 7);
}

export function hasIdrNalUnit(bytes: Uint8Array): boolean {
    return splitAnnexBNalUnits(bytes).some((u) => u.type === 5);
}

export function extractAnnexBConfigBytes(bytes: Uint8Array): Uint8Array | null {
    const units = splitAnnexBNalUnits(bytes);
    const slices: Uint8Array[] = [];
    let totalLength = 0;

    for (let i = 0; i < units.length; i++) {
        const u = units[i];
        if (u.type !== 7 && u.type !== 8) {
            continue;
        }
        const end = i + 1 < units.length ? units[i + 1].startCodeOffset : bytes.length;
        const slice = bytes.subarray(u.startCodeOffset, end);
        slices.push(slice);
        totalLength += slice.length;
    }

    if (totalLength === 0) {
        return null;
    }

    const out = new Uint8Array(totalLength);
    let offset = 0;
    for (const slice of slices) {
        out.set(slice, offset);
        offset += slice.length;
    }
    return out;
}

export function buildAnnexBConfigSignature(
    configBytes: Uint8Array | null | undefined,
): string | null {
    if (!configBytes || configBytes.byteLength === 0) {
        return null;
    }
    let hex = '';
    for (let i = 0; i < configBytes.byteLength; i++) {
        hex += toHexByte(configBytes[i]);
    }
    return hex;
}

export function prependAnnexBConfig(
    configBytes: Uint8Array | null,
    frameBytes: Uint8Array,
): Uint8Array {
    if (!configBytes || configBytes.length === 0 || hasSpsNalUnit(frameBytes)) {
        return frameBytes;
    }
    const merged = new Uint8Array(configBytes.length + frameBytes.length);
    merged.set(configBytes, 0);
    merged.set(frameBytes, configBytes.length);
    return merged;
}

export function isWebCodecsH264Supported(): boolean {
    if (typeof window === 'undefined') {
        return false;
    }
    if (typeof (globalThis as any).VideoDecoder === 'undefined') {
        return false;
    }
    if (typeof (globalThis as any).EncodedVideoChunk === 'undefined') {
        return false;
    }
    if (typeof window.isSecureContext === 'boolean' && !window.isSecureContext) {
        return false;
    }
    return true;
}

/**
 * Normalizes a DOM pointer coordinate into clamped `[0, 1]` target coordinates.
 */
export function normalizeComputerPointerPoint(
    clientX: number,
    clientY: number,
    rect: { left: number; top: number; width: number; height: number },
): { x: number; y: number } {
    if (rect.width <= 0 || rect.height <= 0) {
        return { x: 0.5, y: 0.5 };
    }
    const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return { x, y };
}

/**
 * Computes the largest desktop display dimensions preserving the stream's aspect ratio
 * within `maxWidth x maxHeight` (accounting for bezel padding).
 */
export function computeComputerCanvasDisplaySize(
    streamWidth: number,
    streamHeight: number,
    maxWidth: number,
    maxHeight: number,
    bezelPadding = 8,
): { screenWidth: number; screenHeight: number; frameWidth: number; frameHeight: number } {
    const safeW = Math.max(1, streamWidth);
    const safeH = Math.max(1, streamHeight);
    const aspect = safeW / safeH;

    const availW = Math.max(160, maxWidth - bezelPadding * 2);
    const availH = Math.max(120, maxHeight - bezelPadding * 2);

    let screenWidth = availW;
    let screenHeight = screenWidth / aspect;
    if (screenHeight > availH) {
        screenHeight = availH;
        screenWidth = screenHeight * aspect;
    }

    const roundedW = Math.max(160, Math.round(screenWidth));
    const roundedH = Math.max(120, Math.round(screenHeight));

    return {
        screenWidth: roundedW,
        screenHeight: roundedH,
        frameWidth: roundedW + bezelPadding * 2,
        frameHeight: roundedH + bezelPadding * 2,
    };
}

export function shouldUpdateComputerAspectDims(
    prev: { width: number; height: number },
    next: { width: number; height: number },
    tolerance = 0.025,
): boolean {
    if (next.width <= 0 || next.height <= 0) return false;
    if (prev.width <= 0 || prev.height <= 0) return true;
    const prevRatio = prev.width / prev.height;
    const nextRatio = next.width / next.height;
    if (prevRatio <= 0) return true;
    return Math.abs(nextRatio - prevRatio) / prevRatio > tolerance;
}
