import { describe, expect, it } from 'vitest';
import {
    buildQualityUiSpec,
    classifyEmulatorStreamHealth,
    EMULATOR_QUALITY_SPECS,
    isEmulatorToggleShortcut,
    isIosQualityLockedByMissingFfmpeg,
    resolveInitialEmulatorTransport,
    shouldStartFallbackPolling,
    type EmulatorAvailability,
} from './emulatorTypes';
import {
    FALLBACK_H264_CODEC,
    base64ToUint8Array,
    buildAnnexBConfigSignature,
    computeCanvasDisplaySize,
    extractAnnexBConfigBytes,
    extractSpsCodecString,
    hasIdrNalUnit,
    hasSpsNalUnit,
    normalizePointerPoint,
    prependAnnexBConfig,
    shouldUpdateCanvasAspectDims,
    splitAnnexBNalUnits,
} from './emulatorVideoCodec';

describe('emulatorVideoCodec', () => {
    it('splits 3-byte and 4-byte Annex-B NAL units', () => {
        // SPS (0x67, High profile 0x64 0x00 0x28) + PPS (0x68) + IDR (0x65)
        const bytes = new Uint8Array([
            0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28, 0xac,
            0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80,
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
        ]);

        const units = splitAnnexBNalUnits(bytes);
        expect(units.map((u) => u.type)).toEqual([7, 8, 5]);
        expect(hasSpsNalUnit(bytes)).toBe(true);
        expect(hasIdrNalUnit(bytes)).toBe(true);
        expect(extractSpsCodecString(bytes)).toBe('avc1.640028');
    });

    it('falls back to baseline codec when no SPS is present', () => {
        const deltaOnly = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22]);
        expect(hasSpsNalUnit(deltaOnly)).toBe(false);
        expect(hasIdrNalUnit(deltaOnly)).toBe(false);
        expect(extractSpsCodecString(deltaOnly)).toBe(FALLBACK_H264_CODEC);
    });

    it('extracts SPS/PPS config and prepends to IDR without duplicating when SPS is already present', () => {
        const combined = new Uint8Array([
            0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f,
            0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88,
        ]);
        const config = extractAnnexBConfigBytes(combined);
        expect(config).not.toBeNull();
        expect(splitAnnexBNalUnits(config!).map((u) => u.type)).toEqual([7, 8]);
        expect(extractSpsCodecString(config!)).toBe('avc1.42E01F');

        const bareIdr = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0xaa, 0xbb]);
        const merged = prependAnnexBConfig(config, bareIdr);
        expect(splitAnnexBNalUnits(merged).map((u) => u.type)).toEqual([7, 8, 5]);

        // Already contains SPS -> returned as-is without duplicate SPS/PPS.
        const unchanged = prependAnnexBConfig(config, combined);
        expect(unchanged).toBe(combined);
    });

    it('builds deterministic Annex-B config signatures and detects SPS changes under identical codec strings', () => {
        // Two SPS/PPS buffers sharing the exact same avc1.42001F profile/constraint/level,
        // but differing in later SPS payload bytes (e.g. 720p vs 1440p resolution hot-switch).
        const sps720p = new Uint8Array([
            0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x8d, 0x68, 0x05, 0x00,
            0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
        ]);
        const sps720pCopy = new Uint8Array(sps720p);
        const sps1440p = new Uint8Array([
            0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f, 0x8d, 0x68, 0x0a, 0x00,
            0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
        ]);

        expect(extractSpsCodecString(sps720p)).toBe('avc1.42001F');
        expect(extractSpsCodecString(sps1440p)).toBe('avc1.42001F');

        const sig720a = buildAnnexBConfigSignature(sps720p);
        const sig720b = buildAnnexBConfigSignature(sps720pCopy);
        const sig1440 = buildAnnexBConfigSignature(sps1440p);

        expect(sig720a).not.toBeNull();
        expect(sig720a).toBe(sig720b);
        expect(sig720a).not.toBe(sig1440);
        expect(buildAnnexBConfigSignature(null)).toBeNull();
        expect(buildAnnexBConfigSignature(undefined)).toBeNull();
        expect(buildAnnexBConfigSignature(new Uint8Array())).toBeNull();
    });

    it('decodes base64 cleanly', () => {
        const bytes = base64ToUint8Array(Buffer.from([1, 2, 3, 255]).toString('base64'));
        expect(Array.from(bytes)).toEqual([1, 2, 3, 255]);
    });

    it('normalizes and clamps pointer coordinates to [0, 1]', () => {
        const rect = { left: 100, top: 50, width: 200, height: 400 };
        expect(normalizePointerPoint(200, 250, rect)).toEqual({ x: 0.5, y: 0.5 });
        expect(normalizePointerPoint(50, 0, rect)).toEqual({ x: 0, y: 0 });
        expect(normalizePointerPoint(400, 600, rect)).toEqual({ x: 1, y: 1 });
    });

    it('preserves stream aspect ratio for portrait and landscape orientations', () => {
        const portrait = computeCanvasDisplaySize(1080, 2400, 'portrait', 360, 600, 10);
        expect(portrait.screenHeight).toBeGreaterThan(portrait.screenWidth);
        expect(portrait.frameWidth).toBeLessThanOrEqual(360);
        expect(portrait.frameHeight).toBeLessThanOrEqual(600);

        const landscape = computeCanvasDisplaySize(1080, 2400, 'landscape', 500, 400, 10);
        expect(landscape.screenWidth).toBeGreaterThan(landscape.screenHeight);
        expect(landscape.frameWidth).toBeLessThanOrEqual(500);
        expect(landscape.frameHeight).toBeLessThanOrEqual(400);
    });

    it('suppresses minor encoder rounding aspect jitter across quality presets while allowing genuine aspect changes', () => {
        // iPhone 18 Pro native (1206x2622) -> ffmpeg smooth (330x720) / hd (588x1280)
        expect(shouldUpdateCanvasAspectDims({ width: 1206, height: 2622 }, { width: 330, height: 720 })).toBe(false);
        expect(shouldUpdateCanvasAspectDims({ width: 330, height: 720 }, { width: 588, height: 1280 })).toBe(false);
        // Android Pixel 8 native (1080x2400) -> scrcpy 8px-aligned 720p (328x720)
        expect(shouldUpdateCanvasAspectDims({ width: 1080, height: 2400 }, { width: 328, height: 720 })).toBe(false);
        // Same phone rotated (landscape vs portrait has identical normalized ratio)
        expect(shouldUpdateCanvasAspectDims({ width: 1080, height: 2400 }, { width: 720, height: 328 })).toBe(false);
        // Genuine device / foldable aspect ratio change (phone -> iPad or unfolded)
        expect(shouldUpdateCanvasAspectDims({ width: 1080, height: 2400 }, { width: 1668, height: 2388 })).toBe(true);
        expect(shouldUpdateCanvasAspectDims({ width: 1080, height: 2400 }, { width: 1812, height: 2176 })).toBe(true);
    });
});

describe('classifyEmulatorStreamHealth', () => {
    it('classifies latency tiers <=100 green, 100-500 blue, 500-1000 yellow, >1000 orange and never red for latency', () => {
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 0, hasLatencySample: false })).toBe('excellent');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 100, hasLatencySample: true })).toBe('excellent');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 101, hasLatencySample: true })).toBe('good');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 500, hasLatencySample: true })).toBe('good');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 501, hasLatencySample: true })).toBe('fair');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 1000, hasLatencySample: true })).toBe('fair');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 1001, hasLatencySample: true })).toBe('warn');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 9500, hasLatencySample: true })).toBe('warn');
    });

    it('reserves red strictly for error states and orange for transitional states', () => {
        expect(classifyEmulatorStreamHealth({ hasError: true, isTransitional: false, latencyMs: 12, hasLatencySample: true })).toBe('poor');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: true, latencyMs: 12, hasLatencySample: true })).toBe('warn');
    });

    it('applies downward hysteresis near tier boundaries to prevent flicker', () => {
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 95, hasLatencySample: true, previousHealth: 'good' })).toBe('good');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 85, hasLatencySample: true, previousHealth: 'good' })).toBe('excellent');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 485, hasLatencySample: true, previousHealth: 'fair' })).toBe('fair');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 470, hasLatencySample: true, previousHealth: 'fair' })).toBe('good');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 970, hasLatencySample: true, previousHealth: 'warn' })).toBe('warn');
        expect(classifyEmulatorStreamHealth({ hasError: false, isTransitional: false, latencyMs: 950, hasLatencySample: true, previousHealth: 'warn' })).toBe('fair');
    });
});

describe('isEmulatorToggleShortcut', () => {
    it('matches Control+Shift+M on macOS web, Cmd/Control+Shift+M on macOS desktop, and Ctrl+Shift+M on Windows/Linux', () => {
        const ctrlShiftM = { code: 'KeyM', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false };
        const cmdShiftM = { code: 'KeyM', ctrlKey: false, metaKey: true, shiftKey: true, altKey: false };

        expect(isEmulatorToggleShortcut(ctrlShiftM, { isMac: true, isDesktop: false })).toBe(true);
        expect(isEmulatorToggleShortcut(cmdShiftM, { isMac: true, isDesktop: false })).toBe(false);
        expect(isEmulatorToggleShortcut(cmdShiftM, { isMac: true, isDesktop: true })).toBe(true);
        expect(isEmulatorToggleShortcut(ctrlShiftM, { isMac: true, isDesktop: true })).toBe(true);
        expect(isEmulatorToggleShortcut(ctrlShiftM, { isMac: false, isDesktop: false })).toBe(true);
        expect(isEmulatorToggleShortcut(cmdShiftM, { isMac: false, isDesktop: true })).toBe(false);
    });
});

describe('buildQualityUiSpec & EMULATOR_QUALITY_SPECS', () => {
    it('formats concise resolution and fps labels matching Android and iOS across all four tiers', () => {
        expect(EMULATOR_QUALITY_SPECS.smooth.iosLabel).toBe('720p · 24fps');
        expect(EMULATOR_QUALITY_SPECS.standard.iosLabel).toBe('1080p · 30fps');
        expect(EMULATOR_QUALITY_SPECS.hd.iosLabel).toBe('1280p · 30fps');
        expect(EMULATOR_QUALITY_SPECS.hd60.iosLabel).toBe('1440p · 60fps');

        expect(EMULATOR_QUALITY_SPECS.smooth.iosLabel).toBe(EMULATOR_QUALITY_SPECS.smooth.androidLabel);
        expect(EMULATOR_QUALITY_SPECS.standard.iosLabel).toBe(EMULATOR_QUALITY_SPECS.standard.androidLabel);
        expect(EMULATOR_QUALITY_SPECS.hd.iosLabel).toBe(EMULATOR_QUALITY_SPECS.hd.androidLabel);
        expect(EMULATOR_QUALITY_SPECS.hd60.iosLabel).toBe(EMULATOR_QUALITY_SPECS.hd60.androidLabel);
    });

    it('keeps resolution and fps label clean when wire ios.bitRateBps is absent', () => {
        const spec = buildQualityUiSpec('standard', {
            preset: 'standard',
            label: 'Standard',
            android: { maxSize: 1080, maxFps: 30, bitRateBps: 1_800_000 },
            ios: { maxSize: 1080, maxFps: 30, jpegQuality: 70 },
        });
        expect(spec.iosLabel).toBe('1080p · 30fps');
    });
});

describe('isIosQualityLockedByMissingFfmpeg', () => {
    const makeAvailability = (ffmpeg?: boolean): EmulatorAvailability => ({
        android: { available: true },
        ios: {
            available: true,
            ...(ffmpeg !== undefined ? { tools: { simctl: true, ffmpeg } } : {}),
        },
    });

    it('locks only when targeting iOS and daemon explicitly reports tools.ffmpeg === false', () => {
        expect(isIosQualityLockedByMissingFfmpeg('ios', makeAvailability(false))).toBe(true);
    });

    it('does not lock when ffmpeg is installed or omitted by legacy daemons', () => {
        expect(isIosQualityLockedByMissingFfmpeg('ios', makeAvailability(true))).toBe(false);
        expect(isIosQualityLockedByMissingFfmpeg('ios', makeAvailability(undefined))).toBe(false);
        expect(
            isIosQualityLockedByMissingFfmpeg('ios', {
                android: { available: true },
                ios: { available: true, tools: { simctl: true } },
            }),
        ).toBe(false);
        expect(isIosQualityLockedByMissingFfmpeg('ios', null)).toBe(false);
        expect(isIosQualityLockedByMissingFfmpeg('ios', undefined)).toBe(false);
    });

    it('never locks Android or missing platform even if iOS ffmpeg is false', () => {
        expect(isIosQualityLockedByMissingFfmpeg('android', makeAvailability(false))).toBe(false);
        expect(isIosQualityLockedByMissingFfmpeg(null, makeAvailability(false))).toBe(false);
        expect(isIosQualityLockedByMissingFfmpeg(undefined, makeAvailability(false))).toBe(false);
    });
});

describe('resolveInitialEmulatorTransport & shouldStartFallbackPolling', () => {
    it('selects accurate initial transport and fallback polling modes for Android and iOS', () => {
        expect(resolveInitialEmulatorTransport('android', true)).toBe('ws-webcodecs');
        expect(resolveInitialEmulatorTransport('android', false)).toBe('rpc-polling');
        expect(shouldStartFallbackPolling('android', true)).toBe(false);
        expect(shouldStartFallbackPolling('android', false)).toBe(true);

        expect(resolveInitialEmulatorTransport('ios', true, true)).toBe('ws-webcodecs');
        expect(resolveInitialEmulatorTransport('ios', false, true)).toBe('rpc-polling');
        expect(shouldStartFallbackPolling('ios', true, true)).toBe(false);
        expect(shouldStartFallbackPolling('ios', false, true)).toBe(true);

        expect(resolveInitialEmulatorTransport('ios', true, false)).toBe('ws-mjpeg');
        expect(resolveInitialEmulatorTransport('ios', false, false)).toBe('ws-mjpeg');
        expect(shouldStartFallbackPolling('ios', false, false)).toBe(false);

        expect(resolveInitialEmulatorTransport('ios', true, undefined)).toBe('ws-webcodecs');
        expect(resolveInitialEmulatorTransport('ios', false, undefined)).toBe('ws-mjpeg');
        expect(shouldStartFallbackPolling('ios', false, undefined)).toBe(false);
    });
});
