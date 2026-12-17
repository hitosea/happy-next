import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import type {
    EmulatorOrientation,
    EmulatorQualityPreset,
    EmulatorStreamPacket,
} from 'happy-wire';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { isTauriDesktop } from '@/utils/tauri';
import {
    emulatorScreenshot,
    sendEmulatorInput,
    subscribeEmulatorStream,
    type EmulatorStreamRoute,
    type EmulatorStreamRouteDetail,
} from './emulatorClient';
import {
    classifyEmulatorStreamHealth,
    EMULATOR_QUALITY_SPECS,
    isEmulatorToggleShortcut,
    resolveInitialEmulatorTransport,
    resolveIosPhysicalSetupHint,
    shouldStartFallbackPolling,
    type EmulatorDevice,
    type EmulatorStreamHealth,
    type EmulatorStreamStats,
    type IosPhysicalSetupHint,
} from './emulatorTypes';
import {
    base64ToUint8Array,
    buildAnnexBConfigSignature,
    computeCanvasDisplaySize,
    extractAnnexBConfigBytes,
    extractSpsCodecString,
    FALLBACK_H264_CODEC,
    hasIdrNalUnit,
    hasSpsNalUnit,
    isWebCodecsH264Supported,
    normalizePointerPoint,
    prependAnnexBConfig,
    shouldUpdateCanvasAspectDims,
} from './emulatorVideoCodec';
import {
    QualitySwitchRenderTracker,
    type EmulatorLiveStreamSnapshot,
} from './qualitySwitchTracker';

const TOUCH_MOVE_INTERVAL_MS = 16; // ~60Hz
const WHEEL_INTERVAL_MS = 33; // ~30Hz
const FALLBACK_POLL_INTERVAL_MS = 220; // ~4.5fps
const STATS_INTERVAL_MS = 1000;
const MAX_DECODE_QUEUE_SIZE = 15;

const MODIFIER_ONLY_KEYS = new Set([
    'Shift',
    'Control',
    'Alt',
    'Meta',
    'CapsLock',
    'NumLock',
    'ScrollLock',
]);

export function iosPhysicalSetupHintMessage(hint: IosPhysicalSetupHint): string {
    switch (hint.kind) {
        case 'device-locked':
            return t('emulatorPanel.iosDeviceLockedHint');
        case 'wda':
            return t('emulatorPanel.iosWdaSetupHint');
        case 'developer-mode':
            return t('emulatorPanel.iosDeveloperModeHint');
        case 'wda-and-developer-mode':
            return t('emulatorPanel.iosPhysicalSetupCombinedHint');
    }
}

interface TouchRipple {
    id: number;
    x: number;
    y: number;
}

export interface LiveEmulatorCanvasProps {
    machineId: string;
    device: EmulatorDevice;
    orientation: EmulatorOrientation;
    quality: EmulatorQualityPreset;
    iosFfmpegAvailable?: boolean;
    switchingQuality: boolean;
    switchingLabel: string;
    qualitySwitchSeq?: number;
    qualitySwitchRpcCompleted?: boolean;
    shutterFlashKey: number;
    maxWidth: number;
    maxHeight: number;
    onStreamStats?: (stats: EmulatorStreamStats) => void;
    onStreamRouteChange?: (route: EmulatorStreamRoute, detail?: EmulatorStreamRouteDetail) => void;
    onStreamDimensions?: (dims: { width: number; height: number; orientation: EmulatorOrientation }) => void;
    onQualitySwitchRendered?: (seq: number) => void;
    onUserAction?: (summary: string, detail?: string) => void;
}

export const LiveEmulatorCanvas = memo(({
    machineId,
    device,
    orientation,
    quality,
    iosFfmpegAvailable,
    switchingQuality,
    switchingLabel,
    qualitySwitchSeq = 0,
    qualitySwitchRpcCompleted = false,
    shutterFlashKey,
    maxWidth,
    maxHeight,
    onStreamStats,
    onStreamRouteChange,
    onStreamDimensions,
    onQualitySwitchRendered,
    onUserAction,
}: LiveEmulatorCanvasProps) => {
    const { theme } = useUnistyles();

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [hasFrame, setHasFrame] = useState(false);
    const hasFrameRef = useRef(false);
    const [focused, setFocused] = useState(false);
    const [flashVisible, setFlashVisible] = useState(false);
    const [ripples, setRipples] = useState<TouchRipple[]>([]);
    const [streamDims, setStreamDims] = useState<{ width: number; height: number }>({
        width: device.resolution.width,
        height: device.resolution.height,
    });
    const [streamError, setStreamError] = useState<string | null>(null);
    const [fallbackPolling, setFallbackPolling] = useState<boolean>(() =>
        shouldStartFallbackPolling(device.platform, isWebCodecsH264Supported(), iosFfmpegAvailable),
    );
    const fallbackPollingRef = useRef(fallbackPolling);
    fallbackPollingRef.current = fallbackPolling;

    const iosFfmpegAvailableRef = useRef(iosFfmpegAvailable);
    iosFfmpegAvailableRef.current = iosFfmpegAvailable;

    // Keep latest callbacks in refs so long-lived stream effects don't re-subscribe on parent re-renders.
    const callbacksRef = useRef({
        onStreamStats,
        onStreamRouteChange,
        onStreamDimensions,
        onQualitySwitchRendered,
        onUserAction,
    });
    callbacksRef.current = {
        onStreamStats,
        onStreamRouteChange,
        onStreamDimensions,
        onQualitySwitchRendered,
        onUserAction,
    };

    const qualitySwitchTrackerRef = useRef(new QualitySwitchRenderTracker());
    const liveStreamSnapshotRef = useRef<EmulatorLiveStreamSnapshot>({
        codec: null,
        configSignature: null,
        width: 0,
        height: 0,
    });

    const qualityRef = useRef(quality);
    qualityRef.current = quality;

    const switchingQualityRef = useRef(switchingQuality);
    switchingQualityRef.current = switchingQuality;

    const devicePlatformRef = useRef(device.platform);
    devicePlatformRef.current = device.platform;

    const streamStateRef = useRef<'starting' | 'live' | 'paused' | 'reconnecting' | 'stopped' | 'error'>('starting');
    const streamErrorRef = useRef<string | null>(null);

    // Reset stream state when switching machine or device.
    useEffect(() => {
        hasFrameRef.current = false;
        setHasFrame(false);
        setStreamError(null);
        streamStateRef.current = 'starting';
        streamErrorRef.current = null;
        qualitySwitchTrackerRef.current.clear();
        liveStreamSnapshotRef.current = {
            codec: null,
            configSignature: null,
            width: 0,
            height: 0,
        };
        telemetryRef.current.lastFrameAt = 0;
        telemetryRef.current.latencyEmaMs = 0;
        telemetryRef.current.hasLatencySample = false;
        telemetryRef.current.lastHealth = 'excellent';
        telemetryRef.current.transport = resolveInitialEmulatorTransport(
            device.platform,
            isWebCodecsH264Supported(),
            iosFfmpegAvailableRef.current,
        );
        setStreamDims({
            width: device.resolution.width,
            height: device.resolution.height,
        });
        setFallbackPolling(
            shouldStartFallbackPolling(
                device.platform,
                isWebCodecsH264Supported(),
                iosFfmpegAvailableRef.current,
            ),
        );
    }, [machineId, device.id, device.platform]);

    // Sync shutter flash animation when user takes a screenshot.
    useEffect(() => {
        if (shutterFlashKey <= 0) return undefined;
        setFlashVisible(true);
        const timer = setTimeout(() => setFlashVisible(false), 180);
        return () => clearTimeout(timer);
    }, [shutterFlashKey]);

    // Sync pure-frontend quality switch tracker with session state so the loading overlay
    // stays visible until the first new-quality frame actually paints onto the canvas.
    useEffect(() => {
        const tracker = qualitySwitchTrackerRef.current;
        if (!switchingQuality || qualitySwitchSeq <= 0) {
            tracker.clear();
            return;
        }
        if (tracker.getActiveSeq() !== qualitySwitchSeq) {
            tracker.begin(qualitySwitchSeq, liveStreamSnapshotRef.current);
        }
        if (qualitySwitchRpcCompleted) {
            tracker.markRpcCompleted(qualitySwitchSeq, Date.now());
        }
    }, [switchingQuality, qualitySwitchSeq, qualitySwitchRpcCompleted]);

    // Live telemetry counters (mutated on hot frame path, sampled once per second).
    const telemetryRef = useRef({
        renderedFrames: 0,
        incomingBytes: 0,
        lastFrameAt: 0,
        latencyEmaMs: 0,
        hasLatencySample: false,
        lastHealth: 'excellent' as EmulatorStreamHealth,
        transport: resolveInitialEmulatorTransport(
            device.platform,
            isWebCodecsH264Supported(),
            iosFfmpegAvailable,
        ),
        frameWidth: device.resolution.width,
        frameHeight: device.resolution.height,
    });

    const recordStreamDimensions = useCallback(
        (width: number, height: number, nextOrientation?: EmulatorOrientation) => {
            if (width <= 0 || height <= 0) return;
            telemetryRef.current.frameWidth = width;
            telemetryRef.current.frameHeight = height;
            setStreamDims((prev) =>
                shouldUpdateCanvasAspectDims(prev, { width, height }) ? { width, height } : prev,
            );
            const resolvedOrientation: EmulatorOrientation =
                nextOrientation ?? (width > height ? 'landscape' : 'portrait');
            callbacksRef.current.onStreamDimensions?.({
                width,
                height,
                orientation: resolvedOrientation,
            });
        },
        [],
    );

    const drawSourceToCanvas = useCallback(
        (source: CanvasImageSource, width: number, height: number) => {
            const canvas = canvasRef.current;
            if (!canvas || width <= 0 || height <= 0) {
                return;
            }
            if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width;
                canvas.height = height;
            }
            const ctx = canvas.getContext('2d', { alpha: false });
            if (!ctx) {
                return;
            }
            ctx.drawImage(source, 0, 0, width, height);
            telemetryRef.current.renderedFrames += 1;
            telemetryRef.current.lastFrameAt = Date.now();
            hasFrameRef.current = true;
            setHasFrame((prev) => (prev ? prev : true));
        },
        [],
    );

    const renderJpegBytes = useCallback(
        async (
            bytes: Uint8Array,
            expectedWidth?: number,
            expectedHeight?: number,
        ): Promise<{ width: number; height: number } | null> => {
            if (Platform.OS !== 'web') return null;
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            const blob = new Blob([copy], { type: 'image/jpeg' });

            if (typeof createImageBitmap === 'function') {
                const bitmap = await createImageBitmap(blob);
                try {
                    const w = bitmap.width || expectedWidth || 0;
                    const h = bitmap.height || expectedHeight || 0;
                    drawSourceToCanvas(bitmap, w, h);
                    if (w > 0 && h > 0) {
                        recordStreamDimensions(w, h);
                        return { width: w, height: h };
                    }
                    return null;
                } finally {
                    bitmap.close();
                }
            }

            if (typeof URL !== 'undefined' && typeof Image !== 'undefined') {
                const url = URL.createObjectURL(blob);
                try {
                    return await new Promise<{ width: number; height: number } | null>((resolve, reject) => {
                        const img = new Image();
                        img.onload = () => {
                            const w = img.naturalWidth || expectedWidth || 0;
                            const h = img.naturalHeight || expectedHeight || 0;
                            drawSourceToCanvas(img, w, h);
                            if (w > 0 && h > 0) {
                                recordStreamDimensions(w, h);
                                resolve({ width: w, height: h });
                            } else {
                                resolve(null);
                            }
                        };
                        img.onerror = () => reject(new Error('Failed to decode JPEG frame'));
                        img.src = url;
                    });
                } finally {
                    URL.revokeObjectURL(url);
                }
            }
            return null;
        },
        [drawSourceToCanvas, recordStreamDimensions],
    );

    // Real-time stream subscription: WebCodecs H.264 (Android + iOS ffmpeg) & MJPEG (iOS fallback).
    useEffect(() => {
        if (Platform.OS !== 'web') return undefined;

        let disposed = false;
        let decoder: VideoDecoder | null = null;
        let configuredCodec: string | null = null;
        let configuredConfigSignature: string | null = null;
        let configBytes: Uint8Array | null = null;
        let waitingForKeyFrame = true;
        let decodedAnyH264 = false;
        let consecutiveDecodeErrors = 0;

        // Latest-frame-wins slot for MJPEG so slow devices never build latency backlogs.
        let mjpegBusy = false;
        let pendingMjpeg: Extract<EmulatorStreamPacket, { t: 'frame' }> | null = null;

        const closeDecoder = () => {
            if (decoder) {
                try {
                    if (decoder.state !== 'closed') {
                        decoder.close();
                    }
                } catch {
                    // Ignore close errors during teardown.
                }
                decoder = null;
            }
            configuredCodec = null;
            configuredConfigSignature = null;
            waitingForKeyFrame = true;
        };

        const ensureH264Decoder = (
            codecString: string,
            nextConfigSignature?: string | null,
        ): VideoDecoder | null => {
            if (!isWebCodecsH264Supported()) {
                telemetryRef.current.transport = 'rpc-polling';
                setFallbackPolling(true);
                return null;
            }
            const configChanged = Boolean(
                nextConfigSignature &&
                configuredConfigSignature &&
                nextConfigSignature !== configuredConfigSignature,
            );
            if (
                decoder &&
                decoder.state === 'configured' &&
                configuredCodec === codecString &&
                !configChanged
            ) {
                if (nextConfigSignature && !configuredConfigSignature) {
                    configuredConfigSignature = nextConfigSignature;
                }
                return decoder;
            }

            // When SPS/PPS changes mid-stream (e.g. quality hot-switch 720p -> 1440p
            // or orientation change) even with the same avc1.PPCCLL codec string,
            // safely reset() + re-configure() (or rebuild on failure) and wait for IDR.
            if (decoder && decoder.state !== 'closed') {
                try {
                    decoder.reset();
                    decoder.configure({
                        codec: codecString,
                        optimizeForLatency: true,
                    });
                    configuredCodec = codecString;
                    configuredConfigSignature = nextConfigSignature ?? null;
                    waitingForKeyFrame = true;
                    return decoder;
                } catch {
                    // Fall through to full close + recreate if reset/reconfigure throws.
                }
            }

            closeDecoder();
            try {
                const nextDecoder = new VideoDecoder({
                    output: (videoFrame: VideoFrame) => {
                        try {
                            if (disposed) {
                                return;
                            }
                            const w = videoFrame.displayWidth || videoFrame.codedWidth;
                            const h = videoFrame.displayHeight || videoFrame.codedHeight;
                            decodedAnyH264 = true;
                            consecutiveDecodeErrors = 0;
                            drawSourceToCanvas(videoFrame, w, h);
                            if (w > 0 && h > 0) {
                                recordStreamDimensions(w, h);
                                liveStreamSnapshotRef.current = {
                                    codec: 'h264',
                                    configSignature: configuredConfigSignature,
                                    width: w,
                                    height: h,
                                };
                            }
                            const settledSeq = qualitySwitchTrackerRef.current.onH264FrameRendered(
                                videoFrame.timestamp,
                                w,
                                h,
                            );
                            if (settledSeq !== null) {
                                callbacksRef.current.onQualitySwitchRendered?.(settledSeq);
                            }
                        } finally {
                            // Always release GPU surface immediately to prevent leaks.
                            videoFrame.close();
                        }
                    },
                    error: () => {
                        consecutiveDecodeErrors += 1;
                        closeDecoder();
                        if (!decodedAnyH264 && consecutiveDecodeErrors >= 2) {
                            telemetryRef.current.transport = 'rpc-polling';
                            setFallbackPolling(true);
                        }
                    },
                });
                nextDecoder.configure({
                    codec: codecString,
                    optimizeForLatency: true,
                });
                decoder = nextDecoder;
                configuredCodec = codecString;
                configuredConfigSignature = nextConfigSignature ?? null;
                waitingForKeyFrame = true;
                return decoder;
            } catch {
                closeDecoder();
                telemetryRef.current.transport = 'rpc-polling';
                setFallbackPolling(true);
                return null;
            }
        };

        const drainMjpeg = async (packet: Extract<EmulatorStreamPacket, { t: 'frame' }>) => {
            mjpegBusy = true;
            let current: Extract<EmulatorStreamPacket, { t: 'frame' }> | null = packet;
            while (current && !disposed) {
                const next = current;
                pendingMjpeg = null;
                try {
                    const bytes = base64ToUint8Array(next.dataBase64);
                    telemetryRef.current.incomingBytes += bytes.byteLength;
                    const rendered = await renderJpegBytes(bytes, next.width, next.height);
                    if (rendered && !disposed) {
                        liveStreamSnapshotRef.current = {
                            codec: 'mjpeg',
                            configSignature: null,
                            width: rendered.width,
                            height: rendered.height,
                        };
                        const settledSeq = qualitySwitchTrackerRef.current.onMjpegFrameRendered(
                            rendered.width,
                            rendered.height,
                            Date.now(),
                        );
                        if (settledSeq !== null) {
                            callbacksRef.current.onQualitySwitchRendered?.(settledSeq);
                        }
                    }
                } catch {
                    // Drop corrupted JPEG frame without breaking stream.
                }
                current = pendingMjpeg;
            }
            mjpegBusy = false;
        };

        const updateLatencyEstimate = (packetTimestampMs: number) => {
            const delta = Date.now() - packetTimestampMs;
            // Ignore cross-machine wall-clock skew outside a sane [0, 10000] ms window.
            if (delta >= 0 && delta <= 10_000) {
                const prev = telemetryRef.current;
                prev.latencyEmaMs = prev.hasLatencySample
                    ? Math.round(prev.latencyEmaMs * 0.75 + delta * 0.25)
                    : delta;
                prev.hasLatencySample = true;
            }
        };

        const unsubscribe = subscribeEmulatorStream(
            machineId,
            device.id,
            (packet) => {
                if (disposed) return;

                if (packet.t === 'state') {
                    streamStateRef.current = packet.state;
                    qualitySwitchTrackerRef.current.onStatePacket(packet.state);
                    if (packet.codec === 'mjpeg') {
                        if (!fallbackPollingRef.current) {
                            telemetryRef.current.transport = 'ws-mjpeg';
                        }
                    } else if (packet.codec === 'h264') {
                        if (!isWebCodecsH264Supported()) {
                            telemetryRef.current.transport = 'rpc-polling';
                            setFallbackPolling(true);
                        } else if (!fallbackPollingRef.current) {
                            telemetryRef.current.transport = 'ws-webcodecs';
                        }
                    }
                    if (
                        packet.width &&
                        packet.height &&
                        !hasFrameRef.current &&
                        !switchingQualityRef.current
                    ) {
                        recordStreamDimensions(packet.width, packet.height, packet.orientation);
                    }
                    if (packet.state === 'error' && packet.error) {
                        streamErrorRef.current = packet.error;
                        setStreamError(packet.error);
                    } else if (packet.state === 'error') {
                        streamErrorRef.current = 'Stream error';
                    } else if (packet.state === 'live' || packet.state === 'starting' || packet.state === 'reconnecting') {
                        streamErrorRef.current = null;
                        setStreamError(null);
                    }
                    return;
                }

                if (packet.codec === 'mjpeg') {
                    if (decoder) {
                        closeDecoder();
                        configBytes = null;
                    }
                    if (fallbackPollingRef.current) {
                        setFallbackPolling(false);
                    }
                    streamStateRef.current = 'live';
                    streamErrorRef.current = null;
                    setStreamError(null);
                    updateLatencyEstimate(packet.timestampMs);
                    telemetryRef.current.transport = 'ws-mjpeg';
                    if (mjpegBusy) {
                        pendingMjpeg = packet;
                        return;
                    }
                    void drainMjpeg(packet);
                    return;
                }

                // H.264 stream (Android scrcpy or iOS ffmpeg) via WebCodecs (or fallback polling if unavailable).
                if (!isWebCodecsH264Supported()) {
                    telemetryRef.current.transport = 'rpc-polling';
                    setFallbackPolling(true);
                    return;
                }
                if (fallbackPollingRef.current) {
                    return;
                }

                pendingMjpeg = null;
                streamStateRef.current = 'live';
                streamErrorRef.current = null;
                setStreamError(null);
                updateLatencyEstimate(packet.timestampMs);

                let bytes: Uint8Array;
                try {
                    bytes = base64ToUint8Array(packet.dataBase64);
                } catch {
                    return;
                }

                telemetryRef.current.incomingBytes += bytes.byteLength;
                telemetryRef.current.transport = 'ws-webcodecs';

                const containsSps = Boolean(packet.config) || hasSpsNalUnit(bytes);
                const containsIdr = Boolean(packet.keyFrame) || hasIdrNalUnit(bytes);

                if (containsSps) {
                    const extractedConfig = extractAnnexBConfigBytes(bytes) ?? bytes;
                    const nextConfigSignature = buildAnnexBConfigSignature(extractedConfig);
                    qualitySwitchTrackerRef.current.onH264ConfigPacket(
                        nextConfigSignature,
                        Date.now(),
                    );
                    liveStreamSnapshotRef.current.configSignature = nextConfigSignature;
                    configBytes = extractedConfig;
                    const codec = hasSpsNalUnit(extractedConfig)
                        ? extractSpsCodecString(extractedConfig)
                        : (configuredCodec ?? FALLBACK_H264_CODEC);
                    const activeDecoder = ensureH264Decoder(codec, nextConfigSignature);
                    if (!activeDecoder) {
                        return;
                    }
                    // Pure config packet (SPS/PPS without slice data): cache and wait for IDR.
                    if (packet.config && !containsIdr) {
                        waitingForKeyFrame = true;
                        return;
                    }
                }

                if (waitingForKeyFrame && !containsIdr) {
                    // Cannot decode delta frames before receiving the first keyframe.
                    return;
                }

                const activeDecoder =
                    decoder ??
                    ensureH264Decoder(
                        configuredCodec ?? extractSpsCodecString(configBytes ?? bytes),
                        buildAnnexBConfigSignature(configBytes),
                    );
                if (!activeDecoder || activeDecoder.state !== 'configured') {
                    return;
                }

                // Shed load cleanly if decoder falls behind, then recover on next keyframe.
                if (activeDecoder.decodeQueueSize > MAX_DECODE_QUEUE_SIZE && !containsIdr) {
                    waitingForKeyFrame = true;
                    return;
                }

                const payload = containsIdr
                    ? prependAnnexBConfig(configBytes, bytes)
                    : bytes;

                try {
                    const chunk = new EncodedVideoChunk({
                        type: containsIdr ? 'key' : 'delta',
                        timestamp: packet.timestampMs * 1000,
                        data: payload,
                    });
                    activeDecoder.decode(chunk);
                    if (containsIdr) {
                        waitingForKeyFrame = false;
                        qualitySwitchTrackerRef.current.onH264KeyFrameSubmitted(chunk.timestamp);
                    }
                } catch {
                    consecutiveDecodeErrors += 1;
                    closeDecoder();
                    if (!decodedAnyH264 && consecutiveDecodeErrors >= 2) {
                        telemetryRef.current.transport = 'rpc-polling';
                        setFallbackPolling(true);
                    }
                }
            },
            {
                onRouteChange: (route, detail) => {
                    if (!disposed) {
                        callbacksRef.current.onStreamRouteChange?.(route, detail);
                    }
                },
                onReconnected: () => {
                    // After socket reconnect, wait for a fresh keyframe before feeding delta chunks.
                    waitingForKeyFrame = true;
                    streamStateRef.current = 'reconnecting';
                },
                onError: (err) => {
                    if (!disposed) {
                        streamStateRef.current = 'error';
                        streamErrorRef.current = err.message;
                        setStreamError(err.message);
                    }
                },
            },
        );

        return () => {
            disposed = true;
            pendingMjpeg = null;
            unsubscribe();
            closeDecoder();
        };
    }, [machineId, device.id, drawSourceToCanvas, recordStreamDimensions, renderJpegBytes]);

    // Non-WebCodecs fallback: periodic JPEG screenshot polling (~4.5fps) onto the same canvas.
    useEffect(() => {
        if (Platform.OS !== 'web' || !fallbackPolling) {
            return undefined;
        }
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        telemetryRef.current.transport = 'rpc-polling';

        const pollOnce = async () => {
            if (cancelled) return;
            const startedAt = Date.now();
            try {
                const shot = await emulatorScreenshot(machineId, {
                    deviceId: device.id,
                    platform: device.platform,
                    format: 'jpeg',
                    quality: 65,
                    maxSize: 720,
                });
                if (cancelled) return;
                if (shot.dataBase64) {
                    const bytes = base64ToUint8Array(shot.dataBase64);
                    const rtt = Date.now() - startedAt;
                    telemetryRef.current.incomingBytes += bytes.byteLength;
                    telemetryRef.current.latencyEmaMs = telemetryRef.current.hasLatencySample
                        ? Math.round(telemetryRef.current.latencyEmaMs * 0.7 + rtt * 0.3)
                        : rtt;
                    telemetryRef.current.hasLatencySample = true;
                    const rendered = await renderJpegBytes(bytes, shot.width, shot.height);
                    if (rendered && !cancelled) {
                        const settledSeq =
                            qualitySwitchTrackerRef.current.onFallbackPollingFrameRendered();
                        if (settledSeq !== null) {
                            callbacksRef.current.onQualitySwitchRendered?.(settledSeq);
                        }
                    }
                    streamErrorRef.current = null;
                    setStreamError(null);
                }
            } catch (error) {
                if (!cancelled) {
                    const msg = error instanceof Error ? error.message : 'Preview unavailable';
                    streamErrorRef.current = msg;
                    if (!hasFrame) {
                        setStreamError(msg);
                    }
                }
            } finally {
                if (!cancelled) {
                    const elapsed = Date.now() - startedAt;
                    const delay = Math.max(40, FALLBACK_POLL_INTERVAL_MS - elapsed);
                    timer = setTimeout(() => {
                        void pollOnce();
                    }, delay);
                }
            }
        };

        void pollOnce();
        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
    }, [fallbackPolling, machineId, device.id, device.platform, renderJpegBytes]);

    // Publish real rendered FPS / kbps / freshness stats every second.
    useEffect(() => {
        const timer = setInterval(() => {
            const snap = telemetryRef.current;
            const fps = snap.renderedFrames;
            const kbps = Math.round((snap.incomingBytes * 8) / 1000);
            snap.renderedFrames = 0;
            snap.incomingBytes = 0;

            const spec = EMULATOR_QUALITY_SPECS[qualityRef.current];
            const targetFps = fallbackPolling
                ? 5
                : devicePlatformRef.current === 'ios'
                    ? spec.iosFps
                    : spec.androidFps;
            const streamState = streamStateRef.current;
            const hasError = streamErrorRef.current !== null || streamState === 'error' || streamState === 'stopped';

            // Keep the last real latency sample when the screen is static (0fps on Android scrcpy)
            // instead of treating idle frame age as high latency.
            const latencyMs = snap.hasLatencySample ? snap.latencyEmaMs : 0;

            const isTransitional =
                switchingQualityRef.current ||
                fallbackPolling ||
                streamState === 'reconnecting' ||
                streamState === 'paused' ||
                (streamState === 'starting' && snap.lastFrameAt === 0);

            const health = classifyEmulatorStreamHealth({
                hasError,
                isTransitional,
                latencyMs,
                hasLatencySample: snap.hasLatencySample,
                previousHealth: snap.lastHealth,
            });
            snap.lastHealth = health;

            callbacksRef.current.onStreamStats?.({
                fps,
                targetFps,
                kbps,
                latencyMs,
                health,
                transport: fallbackPolling ? 'rpc-polling' : snap.transport,
                frameWidth: snap.frameWidth,
                frameHeight: snap.frameHeight,
            });
        }, STATS_INTERVAL_MS);

        return () => clearInterval(timer);
    }, [fallbackPolling]);

    // ─── Interactive Pointer / Scroll / Keyboard Forwarding ──────────
    const pointerRef = useRef<{
        active: boolean;
        pointerId: number;
        startX: number;
        startY: number;
        lastX: number;
        lastY: number;
        lastMoveSentAt: number;
    }>({
        active: false,
        pointerId: -1,
        startX: 0,
        startY: 0,
        lastX: 0,
        lastY: 0,
        lastMoveSentAt: 0,
    });

    const wheelRef = useRef<{
        lastSentAt: number;
        accX: number;
        accY: number;
        timer: ReturnType<typeof setTimeout> | null;
        lastPoint: { x: number; y: number };
    }>({
        lastSentAt: 0,
        accX: 0,
        accY: 0,
        timer: null,
        lastPoint: { x: 0.5, y: 0.5 },
    });

    useEffect(() => {
        return () => {
            if (wheelRef.current.timer) {
                clearTimeout(wheelRef.current.timer);
                wheelRef.current.timer = null;
            }
        };
    }, []);

    const rippleIdRef = useRef(1);
    const spawnRipple = useCallback((x: number, y: number) => {
        const id = rippleIdRef.current++;
        setRipples((prev) => [...prev.slice(-4), { id, x, y }]);
        setTimeout(() => {
            setRipples((prev) => prev.filter((item) => item.id !== id));
        }, 420);
    }, []);

    const getCanvasPoint = useCallback((clientX: number, clientY: number) => {
        const canvas = canvasRef.current;
        if (!canvas) return { x: 0.5, y: 0.5 };
        return normalizePointerPoint(clientX, clientY, canvas.getBoundingClientRect());
    }, []);

    const handlePointerDown = useCallback(
        (event: React.PointerEvent<HTMLCanvasElement>) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.focus();
            try {
                event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
                // Pointer capture may fail in synthetic test events.
            }
            const pt = getCanvasPoint(event.clientX, event.clientY);
            pointerRef.current = {
                active: true,
                pointerId: event.pointerId,
                startX: pt.x,
                startY: pt.y,
                lastX: pt.x,
                lastY: pt.y,
                lastMoveSentAt: Date.now(),
            };
            spawnRipple(pt.x, pt.y);
            void sendEmulatorInput(machineId, device.id, {
                kind: 'touch',
                phase: 'down',
                x: pt.x,
                y: pt.y,
                pointerId: 0,
            });
        },
        [device.id, getCanvasPoint, machineId, spawnRipple],
    );

    const handlePointerMove = useCallback(
        (event: React.PointerEvent<HTMLCanvasElement>) => {
            const p = pointerRef.current;
            if (!p.active || p.pointerId !== event.pointerId) return;
            const pt = getCanvasPoint(event.clientX, event.clientY);
            p.lastX = pt.x;
            p.lastY = pt.y;
            const now = Date.now();
            if (now - p.lastMoveSentAt < TOUCH_MOVE_INTERVAL_MS) {
                return;
            }
            p.lastMoveSentAt = now;
            void sendEmulatorInput(machineId, device.id, {
                kind: 'touch',
                phase: 'move',
                x: pt.x,
                y: pt.y,
                pointerId: 0,
            });
        },
        [device.id, getCanvasPoint, machineId],
    );

    const finishPointer = useCallback(
        (event: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
            const p = pointerRef.current;
            if (!p.active || p.pointerId !== event.pointerId) return;
            p.active = false;
            try {
                event.currentTarget.releasePointerCapture(event.pointerId);
            } catch {
                // Ignore if capture already released.
            }
            const pt = getCanvasPoint(event.clientX, event.clientY);
            void sendEmulatorInput(machineId, device.id, {
                kind: 'touch',
                phase: cancelled ? 'cancel' : 'up',
                x: pt.x,
                y: pt.y,
                pointerId: 0,
            });

            if (!cancelled) {
                const dist = Math.hypot(pt.x - p.startX, pt.y - p.startY);
                if (dist > 0.03) {
                    callbacksRef.current.onUserAction?.(
                        'swipe',
                        `(${p.startX.toFixed(2)}, ${p.startY.toFixed(2)}) → (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`,
                    );
                } else {
                    callbacksRef.current.onUserAction?.(
                        `tap (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`,
                    );
                }
            }
        },
        [device.id, getCanvasPoint, machineId],
    );

    const handleWheel = useCallback(
        (event: React.WheelEvent<HTMLCanvasElement>) => {
            event.preventDefault();
            const pt = getCanvasPoint(event.clientX, event.clientY);
            const w = wheelRef.current;
            w.accX += event.deltaX;
            w.accY += event.deltaY;
            w.lastPoint = pt;

            const flush = () => {
                w.timer = null;
                const dx = w.accX;
                const dy = w.accY;
                w.accX = 0;
                w.accY = 0;
                w.lastSentAt = Date.now();
                if (dx === 0 && dy === 0) return;
                void sendEmulatorInput(machineId, device.id, {
                    kind: 'scroll',
                    x: w.lastPoint.x,
                    y: w.lastPoint.y,
                    deltaX: dx,
                    deltaY: dy,
                });
            };

            const elapsed = Date.now() - w.lastSentAt;
            if (elapsed >= WHEEL_INTERVAL_MS) {
                if (w.timer) {
                    clearTimeout(w.timer);
                    w.timer = null;
                }
                flush();
            } else if (!w.timer) {
                w.timer = setTimeout(flush, WHEEL_INTERVAL_MS - elapsed);
            }
        },
        [device.id, getCanvasPoint, machineId],
    );

    const handleKeyDown = useCallback(
        (event: React.KeyboardEvent<HTMLCanvasElement>) => {
            // Preserve platform-aware global panel toggle shortcut.
            if (isEmulatorToggleShortcut(event.nativeEvent, { isDesktop: isTauriDesktop() })) {
                return;
            }
            if (MODIFIER_ONLY_KEYS.has(event.key)) {
                return;
            }
            // Let Cmd/Ctrl+V flow into onPaste so pasted text transfers cleanly.
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
                return;
            }
            event.preventDefault();
            event.stopPropagation();

            if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                void sendEmulatorInput(machineId, device.id, {
                    kind: 'text',
                    text: event.key,
                    paste: false,
                });
                return;
            }

            void sendEmulatorInput(machineId, device.id, {
                kind: 'key',
                action: 'press',
                key: event.key,
                code: event.code,
                ctrlKey: event.ctrlKey || undefined,
                metaKey: event.metaKey || undefined,
                altKey: event.altKey || undefined,
                shiftKey: event.shiftKey || undefined,
            });
            callbacksRef.current.onUserAction?.(`key ${event.key}`);
        },
        [device.id, machineId],
    );

    const handlePaste = useCallback(
        (event: React.ClipboardEvent<HTMLCanvasElement>) => {
            const text = event.clipboardData?.getData('text');
            if (!text) return;
            event.preventDefault();
            void sendEmulatorInput(machineId, device.id, {
                kind: 'text',
                text,
                paste: true,
            });
            callbacksRef.current.onUserAction?.(
                'paste',
                text.length > 24 ? `${text.slice(0, 24)}…` : text,
            );
        },
        [device.id, machineId],
    );

    const displaySize = useMemo(
        () =>
            computeCanvasDisplaySize(
                streamDims.width,
                streamDims.height,
                orientation,
                maxWidth,
                maxHeight,
                10,
            ),
        [streamDims.width, streamDims.height, orientation, maxWidth, maxHeight],
    );

    const bezelRadius = Math.max(18, Math.round(Math.min(displaySize.frameWidth, displaySize.frameHeight) * 0.09));
    const screenRadius = Math.max(12, bezelRadius - 7);

    return (
        <View
            style={{
                width: displaySize.frameWidth,
                height: displaySize.frameHeight,
                borderRadius: bezelRadius,
                padding: 10,
                backgroundColor: theme.dark ? '#111114' : '#1C1C1E',
                borderWidth: 1,
                borderColor: focused
                    ? theme.colors.textLink
                    : theme.dark
                        ? 'rgba(255, 255, 255, 0.14)'
                        : 'rgba(0, 0, 0, 0.2)',
                shadowColor: '#000000',
                shadowOpacity: theme.dark ? 0.5 : 0.2,
                shadowRadius: 24,
                shadowOffset: { width: 0, height: 10 },
                position: 'relative',
            }}
        >
            <View
                style={{
                    width: displaySize.screenWidth,
                    height: displaySize.screenHeight,
                    borderRadius: screenRadius,
                    overflow: 'hidden',
                    backgroundColor: '#000000',
                    position: 'relative',
                }}
            >
                {Platform.OS === 'web' ? (
                    <canvas
                        ref={canvasRef}
                        tabIndex={0}
                        onFocus={() => setFocused(true)}
                        onBlur={() => setFocused(false)}
                        onPointerDown={handlePointerDown}
                        onPointerMove={handlePointerMove}
                        onPointerUp={(e) => finishPointer(e, false)}
                        onPointerCancel={(e) => finishPointer(e, true)}
                        onWheel={handleWheel}
                        onKeyDown={handleKeyDown}
                        onPaste={handlePaste}
                        onContextMenu={(e) => e.preventDefault()}
                        style={{
                            width: '100%',
                            height: '100%',
                            display: 'block',
                            outline: 'none',
                            touchAction: 'none',
                            cursor: 'pointer',
                            userSelect: 'none',
                        }}
                    />
                ) : null}

                {/* Waiting for first video frame overlay */}
                {!hasFrame ? (
                    <View
                        pointerEvents={streamError ? 'auto' : 'none'}
                        style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            right: 0,
                            bottom: 0,
                            alignItems: 'center',
                            justifyContent: 'center',
                            padding: 20,
                            gap: 10,
                            backgroundColor: '#0A0A0D',
                        }}
                    >
                        {streamError ? (
                            (() => {
                                const setupHint = resolveIosPhysicalSetupHint(device, streamError);
                                const hintMessage = setupHint ? iosPhysicalSetupHintMessage(setupHint) : null;
                                return (
                                    <>
                                        <Ionicons name="alert-circle-outline" size={24} color="#FF9500" />
                                        <Text
                                            style={{
                                                color: '#F5F5F7',
                                                fontSize: 12.5,
                                                textAlign: 'center',
                                                ...Typography.default('medium'),
                                            }}
                                        >
                                            {streamError}
                                        </Text>
                                        {hintMessage ? (
                                            <Text
                                                style={{
                                                    color: '#AEAEB2',
                                                    fontSize: 11.5,
                                                    lineHeight: 16,
                                                    textAlign: 'center',
                                                    ...Typography.default(),
                                                }}
                                            >
                                                {hintMessage}
                                            </Text>
                                        ) : null}
                                        {setupHint?.command ? (
                                            <Text
                                                selectable
                                                style={{
                                                    color: '#F5F5F7',
                                                    fontSize: 11,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 4,
                                                    borderRadius: 6,
                                                    backgroundColor: 'rgba(255, 255, 255, 0.1)',
                                                    ...Typography.mono('semiBold'),
                                                }}
                                            >
                                                {setupHint.command}
                                            </Text>
                                        ) : null}
                                    </>
                                );
                            })()
                        ) : (
                            <>
                                <ActivityIndicator size="small" color="#AEAEB2" />
                                <Text
                                    style={{
                                        color: '#AEAEB2',
                                        fontSize: 12,
                                        textAlign: 'center',
                                        ...Typography.default(),
                                    }}
                                >
                                    {fallbackPolling
                                        ? t('emulatorPanel.fallbackPollingConnecting')
                                        : t('emulatorPanel.waitingForStream')}
                                </Text>
                            </>
                        )}
                    </View>
                ) : null}

                {/* Subtle fallback polling badge (only when WebCodecs H.264 is unavailable) */}
                {fallbackPolling && hasFrame ? (
                    <View
                        pointerEvents="none"
                        style={{
                            position: 'absolute',
                            top: 8,
                            right: 8,
                            paddingHorizontal: 7,
                            paddingVertical: 3,
                            borderRadius: 999,
                            backgroundColor: 'rgba(28, 28, 30, 0.72)',
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 4,
                        }}
                    >
                        <View
                            style={{
                                width: 5,
                                height: 5,
                                borderRadius: 3,
                                backgroundColor: '#FF9500',
                            }}
                        />
                        <Text
                            style={{
                                color: '#F5F5F7',
                                fontSize: 10,
                                ...Typography.default('medium'),
                            }}
                        >
                            {t('emulatorPanel.fallbackBadge')}
                        </Text>
                    </View>
                ) : null}

                {/* Touch ripple feedback */}
                {ripples.map((ripple) => (
                    <View
                        key={ripple.id}
                        pointerEvents="none"
                        style={{
                            position: 'absolute',
                            left: ripple.x * displaySize.screenWidth - 15,
                            top: ripple.y * displaySize.screenHeight - 15,
                            width: 30,
                            height: 30,
                            borderRadius: 15,
                            borderWidth: 2,
                            borderColor: 'rgba(255, 255, 255, 0.85)',
                            backgroundColor: 'rgba(10, 132, 255, 0.24)',
                        }}
                    />
                ))}

                {/* Switching stream quality overlay */}
                {switchingQuality ? (
                    <View
                        pointerEvents="none"
                        style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            right: 0,
                            bottom: 0,
                            backgroundColor: 'rgba(0, 0, 0, 0.46)',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 8,
                            padding: 16,
                        }}
                    >
                        <ActivityIndicator size="small" color="#FFFFFF" />
                        <Text
                            style={{
                                color: '#FFFFFF',
                                fontSize: 12,
                                ...Typography.default('medium'),
                            }}
                        >
                            {t('emulatorPanel.switchingQuality')}
                        </Text>
                        {switchingLabel ? (
                            <Text
                                style={{
                                    color: 'rgba(255, 255, 255, 0.78)',
                                    fontSize: 11,
                                    ...Typography.mono(),
                                }}
                            >
                                {switchingLabel}
                            </Text>
                        ) : null}
                    </View>
                ) : null}

                {/* Camera shutter flash */}
                {flashVisible ? (
                    <View
                        pointerEvents="none"
                        style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            right: 0,
                            bottom: 0,
                            backgroundColor: 'rgba(255, 255, 255, 0.65)',
                        }}
                    />
                ) : null}
            </View>
        </View>
    );
});
