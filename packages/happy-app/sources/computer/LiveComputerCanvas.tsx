import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import type {
    ComputerHostPlatform,
    ComputerStreamPacket,
    ComputerStreamQualityPreset,
    ComputerStreamTarget,
} from 'happy-wire';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import {
    computerScreenshot,
    sendComputerInput,
    subscribeComputerStream,
    type ComputerStreamSubscription,
    type ComputerStreamRoute,
    type ComputerStreamRouteDetail,
} from './computerClient';
import {
    classifyComputerStreamHealth,
    COMPUTER_QUALITY_SPECS,
    type ComputerTransportMode,
    type ComputerStreamHealth,
    type ComputerStreamStats,
} from './computerTypes';
import {
    base64ToUint8Array,
    buildAnnexBConfigSignature,
    computeComputerCanvasDisplaySize,
    extractAnnexBConfigBytes,
    extractSpsCodecString,
    FALLBACK_COMPUTER_H264_CODEC,
    hasIdrNalUnit,
    hasSpsNalUnit,
    isWebCodecsH264Supported,
    normalizeComputerPointerPoint,
    prependAnnexBConfig,
    shouldUpdateComputerAspectDims,
} from './computerVideoCodec';
import { QualitySwitchRenderTracker } from '@/emulator/qualitySwitchTracker';
import { stopComputerSession } from './computerPanelState';
import {
    buildDisplayKeyEvent,
    detectLocalHostPlatform,
    lockBrowserKeyboardForFullscreen,
    unlockBrowserKeyboard,
    type ComputerKeyboardMode,
} from './computerKeyboard';

const MOVE_THROTTLE_MS = 30;
const WHEEL_INTERVAL_MS = 33;
const FALLBACK_POLL_INTERVAL_MS = 220;
const STATS_INTERVAL_MS = 1000;
const MAX_DECODE_QUEUE_SIZE = 15;
const DOUBLE_CLICK_WINDOW_MS = 300;
const DOUBLE_CLICK_DISTANCE = 0.02;
const DRAG_THRESHOLD = 0.01;

const MODIFIER_ONLY_KEYS = new Set([
    'Shift',
    'Control',
    'Alt',
    'Meta',
    'CapsLock',
    'NumLock',
    'ScrollLock',
    'OS',
]);

function setWebTooltip(label?: string) {
    if (Platform.OS !== 'web') return undefined;
    return (node: any) => {
        if (!node || typeof node !== 'object') return;
        if (label) {
            if (typeof node.setAttribute === 'function') {
                node.setAttribute('title', label);
            } else {
                node.title = label;
            }
        } else if (typeof node.removeAttribute === 'function') {
            node.removeAttribute('title');
        }
    };
}

function modifierList(event: {
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
}): string[] | undefined {
    const list: string[] = [];
    if (event.ctrlKey || event.metaKey) list.push('CmdOrCtrl');
    if (event.altKey) list.push('Alt');
    if (event.shiftKey) list.push('Shift');
    return list.length > 0 ? list : undefined;
}

function normalizeHotkeyKey(key: string): string {
    if (key.length === 1) {
        return key.toUpperCase();
    }
    return key;
}

export interface LiveComputerCanvasProps {
    machineId: string;
    target: ComputerStreamTarget;
    targetKey: string;
    quality: ComputerStreamQualityPreset;
    restoreWindow: boolean;
    remotePlatform?: ComputerHostPlatform | null;
    keyboardMode?: ComputerKeyboardMode;
    switchingQuality: boolean;
    switchingLabel: string;
    qualitySwitchSeq?: number;
    qualitySwitchRpcCompleted?: boolean;
    shutterFlashKey: number;
    maxWidth: number;
    maxHeight: number;
    onStreamStats?: (stats: ComputerStreamStats) => void;
    onStreamRouteChange?: (route: ComputerStreamRoute, detail?: ComputerStreamRouteDetail) => void;
    onStreamDimensions?: (dims: { width: number; height: number; scale?: number }) => void;
    onStreamMeta?: (info: {
        width?: number;
        height?: number;
        scale?: number;
        codec?: 'h264' | 'jpeg';
        captureEngine?: string;
        deliveryMode?: 'background' | 'foreground';
    }) => void;
    onStreamConnected?: () => void;
    onQualitySwitchRendered?: (seq: number) => void;
    onStreamError?: (message: string) => void;
    onUserAction?: (summary: string, detail?: string) => void;
}

export const LiveComputerCanvas = memo(({
    machineId,
    target,
    targetKey,
    quality,
    restoreWindow,
    remotePlatform,
    keyboardMode = 'map',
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
    onStreamMeta,
    onStreamConnected,
    onQualitySwitchRendered,
    onStreamError,
    onUserAction,
}: LiveComputerCanvasProps) => {
    const { theme } = useUnistyles();

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [hasFrame, setHasFrame] = useState(false);
    const hasFrameRef = useRef(false);
    const [focused, setFocused] = useState(false);
    const [flashVisible, setFlashVisible] = useState(false);
    const [streamDims, setStreamDims] = useState<{ width: number; height: number }>({
        width: 1280,
        height: 720,
    });
    const [streamError, setStreamError] = useState<string | null>(null);
    const [fallbackPolling, setFallbackPolling] = useState<boolean>(
        () => !isWebCodecsH264Supported(),
    );
    const fallbackPollingRef = useRef(fallbackPolling);
    fallbackPollingRef.current = fallbackPolling;
    const [pasteBarOpen, setPasteBarOpen] = useState(false);
    const [pasteDraft, setPasteDraft] = useState('');

    const targetRef = useRef(target);
    targetRef.current = target;
    const restoreWindowRef = useRef(restoreWindow);
    restoreWindowRef.current = restoreWindow;
    const remotePlatformRef = useRef(remotePlatform);
    remotePlatformRef.current = remotePlatform;
    const keyboardModeRef = useRef<ComputerKeyboardMode>(keyboardMode);
    keyboardModeRef.current = keyboardMode;
    const localPlatformRef = useRef<'darwin' | 'win32' | 'linux'>(detectLocalHostPlatform());
    const heldCodesRef = useRef<Set<string>>(new Set());
    const hoverMoveRef = useRef({ lastSentAt: 0, lastX: -1, lastY: -1 });
    const qualityRef = useRef(quality);
    qualityRef.current = quality;
    const switchingQualityRef = useRef(switchingQuality);
    switchingQualityRef.current = switchingQuality;

    const callbacksRef = useRef({
        onStreamStats,
        onStreamRouteChange,
        onStreamDimensions,
        onStreamMeta,
        onStreamConnected,
        onQualitySwitchRendered,
        onStreamError,
        onUserAction,
    });
    callbacksRef.current = {
        onStreamStats,
        onStreamRouteChange,
        onStreamDimensions,
        onStreamMeta,
        onStreamConnected,
        onQualitySwitchRendered,
        onStreamError,
        onUserAction,
    };

    const qualitySwitchTrackerRef = useRef(new QualitySwitchRenderTracker());
    const liveStreamSnapshotRef = useRef<{
        codec: 'h264' | 'mjpeg' | null;
        configSignature: string | null;
        width: number;
        height: number;
    }>({
        codec: null,
        configSignature: null,
        width: 0,
        height: 0,
    });

    const streamStateRef = useRef<
        'starting' | 'live' | 'paused' | 'reconnecting' | 'stopped' | 'error'
    >('starting');
    const streamErrorRef = useRef<string | null>(null);
    const subscriptionRef = useRef<ComputerStreamSubscription | null>(null);

    const telemetryRef = useRef<{
        renderedFrames: number;
        incomingBytes: number;
        lastFrameAt: number;
        latencyEmaMs: number;
        hasLatencySample: boolean;
        lastHealth: ComputerStreamHealth;
        transport: ComputerTransportMode;
        frameWidth: number;
        frameHeight: number;
        reportedConnected: boolean;
    }>({
        renderedFrames: 0,
        incomingBytes: 0,
        lastFrameAt: 0,
        latencyEmaMs: 0,
        hasLatencySample: false,
        lastHealth: 'excellent',
        transport: !isWebCodecsH264Supported() ? 'ws-jpeg' : 'ws-webcodecs',
        frameWidth: 1280,
        frameHeight: 720,
        reportedConnected: false,
    });

    // Reset stream state when switching machine or target.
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
        telemetryRef.current.reportedConnected = false;
        telemetryRef.current.transport = !isWebCodecsH264Supported()
            ? 'ws-jpeg'
            : 'ws-webcodecs';
        setStreamDims({ width: 1280, height: 720 });
        setFallbackPolling(!isWebCodecsH264Supported());
        setPasteBarOpen(false);
        setPasteDraft('');
    }, [machineId, targetKey]);

    // Sync shutter flash animation when user takes a screenshot.
    useEffect(() => {
        if (shutterFlashKey <= 0) return undefined;
        setFlashVisible(true);
        const timer = setTimeout(() => setFlashVisible(false), 180);
        return () => clearTimeout(timer);
    }, [shutterFlashKey]);

    // Sync quality switch tracker with panel session state.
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

    const recordStreamDimensions = useCallback(
        (width: number, height: number, scale?: number) => {
            if (width <= 0 || height <= 0) return;
            telemetryRef.current.frameWidth = width;
            telemetryRef.current.frameHeight = height;
            setStreamDims((prev) =>
                shouldUpdateComputerAspectDims(prev, { width, height })
                    ? { width, height }
                    : prev,
            );
            callbacksRef.current.onStreamDimensions?.({ width, height, scale });
        },
        [],
    );

    const markFramePainted = useCallback(
        (info: {
            width: number;
            height: number;
            scale?: number;
            codec: 'h264' | 'jpeg';
            captureEngine?: string;
            deliveryMode?: 'background' | 'foreground';
        }) => {
            callbacksRef.current.onStreamMeta?.({
                width: info.width,
                height: info.height,
                scale: info.scale,
                codec: info.codec,
                captureEngine: info.captureEngine,
                deliveryMode: info.deliveryMode,
            });
            if (!telemetryRef.current.reportedConnected) {
                telemetryRef.current.reportedConnected = true;
                callbacksRef.current.onStreamConnected?.();
            }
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
                    return await new Promise<{ width: number; height: number } | null>(
                        (resolve, reject) => {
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
                            img.onerror = () =>
                                reject(new Error(t('computerPanel.previewUnavailable')));
                            img.src = url;
                        },
                    );
                } finally {
                    URL.revokeObjectURL(url);
                }
            }
            return null;
        },
        [drawSourceToCanvas, recordStreamDimensions],
    );

    // Stop the panel session when this canvas unmounts (panel close, target/machine switch,
    // or machine going offline) so connected indicators never stay lit.
    useEffect(() => {
        return () => {
            stopComputerSession(machineId, targetKey, { preserveError: true });
        };
    }, [machineId, targetKey]);

    // Real-time stream subscription: WebCodecs H.264 & JPEG frames.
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
        let lastPacketMeta: {
            captureEngine?: any;
            deliveryMode?: 'background' | 'foreground';
            scale?: number;
        } = {};

        // Latest-frame-wins slot for JPEG so slow decoders never build latency backlogs.
        let jpegBusy = false;
        let pendingJpeg: Extract<ComputerStreamPacket, { t: 'jpeg' }> | null = null;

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
                telemetryRef.current.transport = 'rpc-screenshot';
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
                    // Fall through to full close + recreate.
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
                                recordStreamDimensions(w, h, lastPacketMeta.scale);
                                liveStreamSnapshotRef.current = {
                                    codec: 'h264',
                                    configSignature: configuredConfigSignature,
                                    width: w,
                                    height: h,
                                };
                                markFramePainted({
                                    width: w,
                                    height: h,
                                    scale: lastPacketMeta.scale,
                                    codec: 'h264',
                                    captureEngine: lastPacketMeta.captureEngine,
                                    deliveryMode: lastPacketMeta.deliveryMode,
                                });
                            }
                            const settledSeq =
                                qualitySwitchTrackerRef.current.onH264FrameRendered(
                                    videoFrame.timestamp,
                                    w,
                                    h,
                                );
                            if (settledSeq !== null) {
                                callbacksRef.current.onQualitySwitchRendered?.(settledSeq);
                            }
                        } finally {
                            videoFrame.close();
                        }
                    },
                    error: () => {
                        consecutiveDecodeErrors += 1;
                        closeDecoder();
                        if (!decodedAnyH264 && consecutiveDecodeErrors >= 2) {
                            telemetryRef.current.transport = 'rpc-screenshot';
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
                telemetryRef.current.transport = 'rpc-screenshot';
                setFallbackPolling(true);
                return null;
            }
        };

        const drainJpeg = async (packet: Extract<ComputerStreamPacket, { t: 'jpeg' }>) => {
            jpegBusy = true;
            let current: Extract<ComputerStreamPacket, { t: 'jpeg' }> | null = packet;
            while (current && !disposed) {
                const next = current;
                pendingJpeg = null;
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
                        markFramePainted({
                            width: rendered.width,
                            height: rendered.height,
                            scale: next.scale,
                            codec: 'jpeg',
                            captureEngine: next.captureEngine,
                            deliveryMode: next.deliveryMode,
                        });
                        const settledSeq =
                            qualitySwitchTrackerRef.current.onMjpegFrameRendered(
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
                current = pendingJpeg;
            }
            jpegBusy = false;
        };

        const updateLatencyEstimate = (packetTimestampMs: number) => {
            const delta = Date.now() - packetTimestampMs;
            if (delta >= 0 && delta <= 10_000) {
                const prev = telemetryRef.current;
                prev.latencyEmaMs = prev.hasLatencySample
                    ? Math.round(prev.latencyEmaMs * 0.75 + delta * 0.25)
                    : delta;
                prev.hasLatencySample = true;
            }
        };

        const subscription = subscribeComputerStream(
            machineId,
            targetKey,
            (packet) => {
                if (disposed) return;

                if (packet.t === 'status') {
                    streamStateRef.current = packet.state;
                    qualitySwitchTrackerRef.current.onStatePacket(packet.state);
                    const info: any = {};
                    if (packet.width) info.width = packet.width;
                    if (packet.height) info.height = packet.height;
                    if (packet.scale) info.scale = packet.scale;
                    if (packet.codec) info.codec = packet.codec;
                    if (packet.captureEngine) info.captureEngine = packet.captureEngine;
                    if (packet.deliveryMode) info.deliveryMode = packet.deliveryMode;
                    if (Object.keys(info).length > 0) {
                        callbacksRef.current.onStreamMeta?.(info);
                    }
                    if (packet.captureEngine) lastPacketMeta.captureEngine = packet.captureEngine;
                    if (packet.deliveryMode) lastPacketMeta.deliveryMode = packet.deliveryMode;
                    if (packet.scale) lastPacketMeta.scale = packet.scale;

                    if (packet.state === 'error') {
                        const message =
                            packet.error || t('computerPanel.streamErrorTitle');
                        streamErrorRef.current = message;
                        setStreamError(message);
                        callbacksRef.current.onStreamError?.(message);
                    } else if (
                        packet.state === 'live' ||
                        packet.state === 'starting' ||
                        packet.state === 'reconnecting'
                    ) {
                        streamErrorRef.current = null;
                        setStreamError(null);
                    }
                    return;
                }

                if (packet.t === 'jpeg') {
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
                    lastPacketMeta = {
                        captureEngine: packet.captureEngine,
                        deliveryMode: packet.deliveryMode,
                        scale: packet.scale,
                    };
                    updateLatencyEstimate(packet.timestampMs);
                    telemetryRef.current.transport = 'ws-jpeg';
                    if (jpegBusy) {
                        pendingJpeg = packet;
                        return;
                    }
                    void drainJpeg(packet);
                    return;
                }

                // H.264 packets (config / keyFrame / delta) via WebCodecs.
                if (!isWebCodecsH264Supported()) {
                    telemetryRef.current.transport = 'rpc-screenshot';
                    setFallbackPolling(true);
                    return;
                }
                if (fallbackPollingRef.current) {
                    return;
                }

                pendingJpeg = null;
                streamStateRef.current = 'live';
                streamErrorRef.current = null;
                setStreamError(null);
                lastPacketMeta = {
                    captureEngine: packet.captureEngine,
                    deliveryMode: packet.deliveryMode,
                    scale: packet.scale,
                };
                updateLatencyEstimate(packet.timestampMs);

                let bytes: Uint8Array;
                try {
                    bytes = base64ToUint8Array(packet.dataBase64);
                } catch {
                    return;
                }
                telemetryRef.current.incomingBytes += bytes.byteLength;
                telemetryRef.current.transport = 'ws-webcodecs';

                const isConfig = packet.t === 'config';
                const isKeyFrame = packet.t === 'keyFrame';
                const containsSps = isConfig || hasSpsNalUnit(bytes);
                const containsIdr = isKeyFrame || hasIdrNalUnit(bytes);

                if (containsSps) {
                    const extractedConfig = extractAnnexBConfigBytes(bytes) ?? bytes;
                    const nextConfigSignature =
                        buildAnnexBConfigSignature(extractedConfig);
                    qualitySwitchTrackerRef.current.onH264ConfigPacket(
                        nextConfigSignature,
                        Date.now(),
                    );
                    liveStreamSnapshotRef.current.configSignature = nextConfigSignature;
                    configBytes = extractedConfig;
                    const codec = hasSpsNalUnit(extractedConfig)
                        ? extractSpsCodecString(extractedConfig)
                        : (configuredCodec ?? FALLBACK_COMPUTER_H264_CODEC);
                    const activeDecoder = ensureH264Decoder(codec, nextConfigSignature);
                    if (!activeDecoder) {
                        return;
                    }
                    if (isConfig && !containsIdr) {
                        waitingForKeyFrame = true;
                        return;
                    }
                }

                if (waitingForKeyFrame && !containsIdr) {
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
                        qualitySwitchTrackerRef.current.onH264KeyFrameSubmitted(
                            chunk.timestamp,
                        );
                    }
                } catch {
                    consecutiveDecodeErrors += 1;
                    closeDecoder();
                    if (!decodedAnyH264 && consecutiveDecodeErrors >= 2) {
                        telemetryRef.current.transport = 'rpc-screenshot';
                        setFallbackPolling(true);
                    }
                }
            },
            {
                target: targetRef.current,
                quality: qualityRef.current,
                onRouteChange: (route, detail) => {
                    if (!disposed) {
                        callbacksRef.current.onStreamRouteChange?.(route, detail);
                    }
                },
                onReconnected: () => {
                    waitingForKeyFrame = true;
                    streamStateRef.current = 'reconnecting';
                },
                onError: (err) => {
                    if (!disposed) {
                        streamStateRef.current = 'error';
                        streamErrorRef.current = err.message;
                        setStreamError(err.message);
                        callbacksRef.current.onStreamError?.(err.message);
                    }
                },
            },
        );
        subscriptionRef.current = subscription;

        return () => {
            disposed = true;
            pendingJpeg = null;
            if (subscriptionRef.current === subscription) {
                subscriptionRef.current = null;
            }
            subscription();
            closeDecoder();
        };
    }, [machineId, targetKey, drawSourceToCanvas, recordStreamDimensions, renderJpegBytes, markFramePainted]);

    // Update stream quality in place on the active transport without reconnecting or
    // restarting daemon capture.
    useEffect(() => {
        subscriptionRef.current?.updateQuality(quality);
    }, [quality]);

    // Non-WebCodecs fallback: periodic JPEG screenshot polling onto the same canvas.
    useEffect(() => {
        if (Platform.OS !== 'web' || !fallbackPolling) {
            return undefined;
        }
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        telemetryRef.current.transport = 'rpc-screenshot';

        const pollOnce = async () => {
            if (cancelled) return;
            const startedAt = Date.now();
            try {
                const targetNow = targetRef.current;
                const params: any = {
                    format: 'jpeg',
                    includeData: true,
                    maxEdge: COMPUTER_QUALITY_SPECS[qualityRef.current].maxSize || undefined,
                };
                if (targetNow.kind === 'window') {
                    params.app = targetNow.app;
                    if (targetNow.windowId) params.windowId = targetNow.windowId;
                    if (targetNow.windowIndex !== undefined) {
                        params.windowIndex = targetNow.windowIndex;
                    }
                } else {
                    params.app = 'display';
                }
                const shot = await computerScreenshot(machineId, params);
                if (cancelled) return;
                if (shot.dataBase64) {
                    const bytes = base64ToUint8Array(shot.dataBase64);
                    const rtt = Date.now() - startedAt;
                    telemetryRef.current.incomingBytes += bytes.byteLength;
                    telemetryRef.current.latencyEmaMs = telemetryRef.current.hasLatencySample
                        ? Math.round(telemetryRef.current.latencyEmaMs * 0.7 + rtt * 0.3)
                        : rtt;
                    telemetryRef.current.hasLatencySample = true;
                    const rendered = await renderJpegBytes(
                        bytes,
                        shot.width,
                        shot.height,
                    );
                    if (rendered && !cancelled) {
                        liveStreamSnapshotRef.current = {
                            codec: 'mjpeg',
                            configSignature: null,
                            width: rendered.width,
                            height: rendered.height,
                        };
                        markFramePainted({
                            width: rendered.width,
                            height: rendered.height,
                            codec: 'jpeg',
                        });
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
                    const msg =
                        error instanceof Error
                            ? error.message
                            : t('computerPanel.previewUnavailable');
                    streamErrorRef.current = msg;
                    if (!hasFrameRef.current) {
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
    }, [fallbackPolling, machineId, targetKey, renderJpegBytes, markFramePainted]);

    // Publish rendered FPS / kbps / freshness stats every second.
    useEffect(() => {
        const timer = setInterval(() => {
            const snap = telemetryRef.current;
            const fps = snap.renderedFrames;
            const kbps = Math.round((snap.incomingBytes * 8) / 1000);
            snap.renderedFrames = 0;
            snap.incomingBytes = 0;

            const spec = COMPUTER_QUALITY_SPECS[qualityRef.current];
            const streamState = streamStateRef.current;
            const hasError =
                streamErrorRef.current !== null ||
                streamState === 'error' ||
                streamState === 'stopped';
            const latencyMs = snap.hasLatencySample ? snap.latencyEmaMs : 0;
            const isTransitional =
                switchingQualityRef.current ||
                fallbackPolling ||
                streamState === 'reconnecting' ||
                streamState === 'paused' ||
                (streamState === 'starting' && snap.lastFrameAt === 0);
            const health = classifyComputerStreamHealth({
                hasError,
                isTransitional,
                latencyMs,
                hasLatencySample: snap.hasLatencySample,
                previousHealth: snap.lastHealth,
            });
            snap.lastHealth = health;

            callbacksRef.current.onStreamStats?.({
                fps,
                targetFps: spec.maxFps,
                kbps,
                latencyMs,
                health,
                transport: fallbackPolling ? 'rpc-screenshot' : snap.transport,
                frameWidth: snap.frameWidth,
                frameHeight: snap.frameHeight,
            });
        }, STATS_INTERVAL_MS);

        return () => clearInterval(timer);
    }, [fallbackPolling]);

    // ─── Interactive Desktop Pointer / Scroll / Keyboard / Paste ─────
    const pointerRef = useRef<{
        active: boolean;
        pointerId: number;
        button: number;
        startX: number;
        startY: number;
        startTime: number;
        lastX: number;
        lastY: number;
        lastMoveSentAt: number;
    }>({
        active: false,
        pointerId: -1,
        button: 0,
        startX: 0,
        startY: 0,
        startTime: 0,
        lastX: 0,
        lastY: 0,
        lastMoveSentAt: 0,
    });
    const singleClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingClickRef = useRef<{ time: number; x: number; y: number } | null>(null);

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
            if (singleClickTimerRef.current) {
                clearTimeout(singleClickTimerRef.current);
                singleClickTimerRef.current = null;
            }
        };
    }, []);

    const withRestoreWindow = useCallback(
        <T extends Record<string, unknown>>(event: T): T & { restoreWindow?: boolean } => ({
            ...event,
            ...(restoreWindowRef.current ? { restoreWindow: true } : {}),
        }),
        [],
    );

    const sendMouseEvent = useCallback(
        (event: Record<string, unknown>) => {
            void sendComputerInput(
                machineId,
                targetKey,
                withRestoreWindow({ kind: 'mouse', ...event }) as any,
            );
        },
        [machineId, targetKey, withRestoreWindow],
    );

    const getCanvasPoint = useCallback((clientX: number, clientY: number) => {
        const canvas = canvasRef.current;
        if (!canvas) return { x: 0.5, y: 0.5 };
        return normalizeComputerPointerPoint(
            clientX,
            clientY,
            canvas.getBoundingClientRect(),
        );
    }, []);

    const handlePointerDown = useCallback(
        (event: React.PointerEvent<HTMLCanvasElement>) => {
            if (event.button !== 0 && event.button !== 1 && event.button !== 2) return;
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
                button: event.button,
                startX: pt.x,
                startY: pt.y,
                startTime: Date.now(),
                lastX: pt.x,
                lastY: pt.y,
                lastMoveSentAt: Date.now(),
            };
        },
        [getCanvasPoint],
    );

    const handlePointerMove = useCallback(
        (event: React.PointerEvent<HTMLCanvasElement>) => {
            const p = pointerRef.current;
            if (p.active && p.pointerId === event.pointerId) {
                const pt = getCanvasPoint(event.clientX, event.clientY);
                p.lastX = pt.x;
                p.lastY = pt.y;
                const now = Date.now();
                if (now - p.lastMoveSentAt < MOVE_THROTTLE_MS) {
                    return;
                }
                p.lastMoveSentAt = now;
                sendMouseEvent({ event: 'move', x: pt.x, y: pt.y });
                return;
            }
            // Hover cursor tracking in full-display mode (desktop mouse only; keep background
            // single-window mode unobtrusive until clicked/dragged).
            if (
                p.active ||
                targetRef.current.kind !== 'display' ||
                !hasFrameRef.current ||
                event.pointerType === 'touch'
            ) {
                return;
            }
            const now = Date.now();
            const h = hoverMoveRef.current;
            if (now - h.lastSentAt < MOVE_THROTTLE_MS) {
                return;
            }
            const pt = getCanvasPoint(event.clientX, event.clientY);
            if (h.lastX >= 0 && Math.hypot(pt.x - h.lastX, pt.y - h.lastY) < 0.001) {
                return;
            }
            h.lastSentAt = now;
            h.lastX = pt.x;
            h.lastY = pt.y;
            sendMouseEvent({ event: 'move', x: pt.x, y: pt.y });
        },
        [getCanvasPoint, sendMouseEvent],
    );

    const flushSingleClick = useCallback(
        (x: number, y: number) => {
            if (singleClickTimerRef.current) {
                clearTimeout(singleClickTimerRef.current);
                singleClickTimerRef.current = null;
            }
            pendingClickRef.current = null;
            sendMouseEvent({ event: 'click', x, y });
            callbacksRef.current.onUserAction?.(`click (${x.toFixed(2)}, ${y.toFixed(2)})`);
        },
        [sendMouseEvent],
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
            if (cancelled) return;
            const pt = getCanvasPoint(event.clientX, event.clientY);
            const durationMs = Math.max(1, Math.min(30_000, Date.now() - p.startTime));
            const dist = Math.hypot(pt.x - p.startX, pt.y - p.startY);
            const modifiers = modifierList(event);

            if (dist > DRAG_THRESHOLD) {
                if (singleClickTimerRef.current) {
                    clearTimeout(singleClickTimerRef.current);
                    singleClickTimerRef.current = null;
                }
                pendingClickRef.current = null;
                sendMouseEvent({
                    event: 'drag',
                    fromX: p.startX,
                    fromY: p.startY,
                    toX: pt.x,
                    toY: pt.y,
                    durationMs,
                    ...(modifiers ? { modifiers } : {}),
                });
                callbacksRef.current.onUserAction?.(
                    'drag',
                    `(${p.startX.toFixed(2)}, ${p.startY.toFixed(2)}) → (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`,
                );
                return;
            }

            if (p.button === 2) {
                sendMouseEvent({
                    event: 'right-click',
                    x: pt.x,
                    y: pt.y,
                    ...(modifiers ? { modifiers } : {}),
                });
                callbacksRef.current.onUserAction?.(`right-click (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`);
                return;
            }
            if (p.button === 1) {
                sendMouseEvent({
                    event: 'middle-click',
                    x: pt.x,
                    y: pt.y,
                    ...(modifiers ? { modifiers } : {}),
                });
                callbacksRef.current.onUserAction?.(`middle-click (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`);
                return;
            }

            const now = Date.now();
            const pendingClick = pendingClickRef.current;
            if (
                pendingClick &&
                now - pendingClick.time <= DOUBLE_CLICK_WINDOW_MS &&
                Math.hypot(pt.x - pendingClick.x, pt.y - pendingClick.y) <=
                    DOUBLE_CLICK_DISTANCE
            ) {
                if (singleClickTimerRef.current) {
                    clearTimeout(singleClickTimerRef.current);
                    singleClickTimerRef.current = null;
                }
                pendingClickRef.current = null;
                sendMouseEvent({
                    event: 'double-click',
                    x: pt.x,
                    y: pt.y,
                    ...(modifiers ? { modifiers } : {}),
                });
                callbacksRef.current.onUserAction?.(
                    `double-click (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})`,
                );
                return;
            }

            // Flush any older pending single click before scheduling the next one.
            if (pendingClick) {
                if (singleClickTimerRef.current) {
                    clearTimeout(singleClickTimerRef.current);
                    singleClickTimerRef.current = null;
                }
                pendingClickRef.current = null;
                sendMouseEvent({
                    event: 'click',
                    x: pendingClick.x,
                    y: pendingClick.y,
                });
            }

            pendingClickRef.current = { time: now, x: pt.x, y: pt.y };
            if (singleClickTimerRef.current) {
                clearTimeout(singleClickTimerRef.current);
            }
            singleClickTimerRef.current = setTimeout(() => {
                singleClickTimerRef.current = null;
                if (pendingClickRef.current) {
                    flushSingleClick(pt.x, pt.y);
                }
            }, DOUBLE_CLICK_WINDOW_MS);
        },
        [flushSingleClick, getCanvasPoint, sendMouseEvent],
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
                sendMouseEvent({
                    event: 'scroll',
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
        [getCanvasPoint, sendMouseEvent],
    );

    const sendTextInput = useCallback(
        (kind: 'text' | 'paste', text: string) => {
            if (!text) return;
            void sendComputerInput(
                machineId,
                targetKey,
                withRestoreWindow({ kind, text }) as any,
            );
            callbacksRef.current.onUserAction?.(
                kind === 'paste' ? 'paste' : 'type',
                text.length > 24 ? `${text.slice(0, 24)}…` : text,
            );
        },
        [machineId, targetKey, withRestoreWindow],
    );

    const releaseAllHeldKeys = useCallback(() => {
        if (heldCodesRef.current.size === 0) {
            return;
        }
        heldCodesRef.current.clear();
        if (targetRef.current.kind === 'display') {
            void sendComputerInput(
                machineId,
                targetKey,
                withRestoreWindow({ kind: 'release-keys' }) as any,
            );
        }
    }, [machineId, targetKey, withRestoreWindow]);

    // Lock browser-reserved shortcuts (Ctrl+W, Ctrl+T, Esc, etc.) while in native fullscreen
    // with canvas focus, and release held keys on visibility loss / unmount to prevent stuck keys.
    useEffect(() => {
        if (Platform.OS !== 'web' || typeof document === 'undefined') {
            return;
        }
        const syncKeyboardLock = () => {
            const doc = document as Document & { webkitFullscreenElement?: Element | null };
            const inNativeFullscreen = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
            if (inNativeFullscreen && focused) {
                void lockBrowserKeyboardForFullscreen();
            } else {
                unlockBrowserKeyboard();
            }
        };
        const handleVisibilityChange = () => {
            if (document.visibilityState !== 'visible') {
                releaseAllHeldKeys();
                unlockBrowserKeyboard();
            }
        };
        syncKeyboardLock();
        document.addEventListener('fullscreenchange', syncKeyboardLock);
        document.addEventListener('webkitfullscreenchange', syncKeyboardLock as EventListener);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        window.addEventListener('blur', releaseAllHeldKeys);
        return () => {
            document.removeEventListener('fullscreenchange', syncKeyboardLock);
            document.removeEventListener('webkitfullscreenchange', syncKeyboardLock as EventListener);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            window.removeEventListener('blur', releaseAllHeldKeys);
            unlockBrowserKeyboard();
            releaseAllHeldKeys();
        };
    }, [focused, releaseAllHeldKeys]);

    const handleKeyDown = useCallback(
        (event: React.KeyboardEvent<HTMLCanvasElement>) => {
            if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.key === 'Process') {
                return;
            }
            const localIsMac = localPlatformRef.current === 'darwin';
            const isLocalPasteChord =
                keyboardModeRef.current === 'map' &&
                (localIsMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
                !event.altKey &&
                event.key.toLowerCase() === 'v';
            // Let local paste chord flow into onPaste so clipboard text transfers cleanly.
            if (isLocalPasteChord) {
                return;
            }

            if (targetRef.current.kind === 'display') {
                const payload = buildDisplayKeyEvent({
                    action: 'down',
                    event: {
                        key: event.key,
                        code: event.code,
                        repeat: event.repeat,
                        isComposing: event.nativeEvent?.isComposing,
                        keyCode: event.keyCode,
                        metaKey: event.metaKey,
                        ctrlKey: event.ctrlKey,
                        altKey: event.altKey,
                        shiftKey: event.shiftKey,
                    },
                    mode: keyboardModeRef.current,
                    localPlatform: localPlatformRef.current,
                    remotePlatform: remotePlatformRef.current,
                    restoreWindow: restoreWindowRef.current,
                });
                if (!payload) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                if (payload.code) {
                    heldCodesRef.current.add(payload.code);
                }
                void sendComputerInput(machineId, targetKey, payload);
                if (!event.repeat) {
                    callbacksRef.current.onUserAction?.(`key ${payload.code ?? payload.key}`);
                }
                return;
            }

            if (MODIFIER_ONLY_KEYS.has(event.key)) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();

            if (event.metaKey || event.ctrlKey || event.altKey) {
                const keys: string[] = [];
                if (event.metaKey || event.ctrlKey) keys.push('CmdOrCtrl');
                if (event.altKey) keys.push('Alt');
                if (event.shiftKey) keys.push('Shift');
                keys.push(normalizeHotkeyKey(event.key));
                void sendComputerInput(
                    machineId,
                    targetKey,
                    withRestoreWindow({ kind: 'hotkey', keys, allowSystemShortcut: true }) as any,
                );
                callbacksRef.current.onUserAction?.(`hotkey ${keys.join('+')}`);
                return;
            }

            if (event.key.length === 1) {
                sendTextInput('text', event.key);
                return;
            }
            void sendComputerInput(
                machineId,
                targetKey,
                withRestoreWindow({
                    kind: 'key',
                    action: 'press',
                    key: event.key,
                    ...(event.code ? { code: event.code } : {}),
                    ...(event.shiftKey ? { modifiers: ['Shift'] } : {}),
                    allowSystemShortcut: true,
                }) as any,
            );
            callbacksRef.current.onUserAction?.(`key ${event.key}`);
        },
        [machineId, targetKey, sendTextInput, withRestoreWindow],
    );

    const handleKeyUp = useCallback(
        (event: React.KeyboardEvent<HTMLCanvasElement>) => {
            if (targetRef.current.kind !== 'display') {
                return;
            }
            if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.key === 'Process') {
                return;
            }
            const payload = buildDisplayKeyEvent({
                action: 'up',
                event: {
                    key: event.key,
                    code: event.code,
                    repeat: false,
                    isComposing: event.nativeEvent?.isComposing,
                    keyCode: event.keyCode,
                    metaKey: event.metaKey,
                    ctrlKey: event.ctrlKey,
                    altKey: event.altKey,
                    shiftKey: event.shiftKey,
                },
                mode: keyboardModeRef.current,
                localPlatform: localPlatformRef.current,
                remotePlatform: remotePlatformRef.current,
                restoreWindow: restoreWindowRef.current,
            });
            if (!payload) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (payload.code) {
                heldCodesRef.current.delete(payload.code);
            }
            void sendComputerInput(machineId, targetKey, payload);
        },
        [machineId, targetKey],
    );

    const handlePaste = useCallback(
        (event: React.ClipboardEvent<HTMLCanvasElement>) => {
            const text = event.clipboardData?.getData('text');
            if (!text) return;
            event.preventDefault();
            sendTextInput('paste', text);
        },
        [sendTextInput],
    );

    const handlePasteBarSubmit = useCallback(() => {
        if (!pasteDraft) return;
        sendTextInput('paste', pasteDraft);
        setPasteDraft('');
    }, [pasteDraft, sendTextInput]);

    const displaySize = useMemo(
        () =>
            computeComputerCanvasDisplaySize(
                streamDims.width,
                streamDims.height,
                maxWidth,
                maxHeight,
                8,
            ),
        [streamDims.width, streamDims.height, maxWidth, maxHeight],
    );

    return (
        <View
            style={{
                width: displaySize.frameWidth,
                height: displaySize.frameHeight,
                borderRadius: 14,
                padding: 8,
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
                    borderRadius: 8,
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
                        onBlur={() => {
                            setFocused(false);
                            releaseAllHeldKeys();
                        }}
                        onPointerDown={handlePointerDown}
                        onPointerMove={handlePointerMove}
                        onPointerUp={(e) => finishPointer(e, false)}
                        onPointerCancel={(e) => finishPointer(e, true)}
                        onWheel={handleWheel}
                        onKeyDown={handleKeyDown}
                        onKeyUp={handleKeyUp}
                        onPaste={handlePaste}
                        onContextMenu={(e) => e.preventDefault()}
                        style={{
                            width: '100%',
                            height: '100%',
                            display: 'block',
                            outline: 'none',
                            touchAction: 'none',
                            cursor: 'default',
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
                            </>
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
                                        ? t('computerPanel.waitingForStream')
                                        : t('computerPanel.waitingForStream')}
                                </Text>
                            </>
                        )}
                    </View>
                ) : null}

                {/* Subtle fallback badge (only when WebCodecs H.264 is unavailable) */}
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
                            {t('computerPanel.fallbackBadge')}
                        </Text>
                    </View>
                ) : null}

                {/* Clipboard quick paste toggle + bar */}
                {Platform.OS === 'web' ? (
                    pasteBarOpen ? (
                        <View
                            style={{
                                position: 'absolute',
                                left: 10,
                                right: 10,
                                bottom: 10,
                                paddingHorizontal: 8,
                                paddingVertical: 6,
                                borderRadius: 10,
                                backgroundColor: 'rgba(28, 28, 30, 0.92)',
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 6,
                            }}
                        >
                            <TextInput
                                value={pasteDraft}
                                onChangeText={setPasteDraft}
                                placeholder={t('computerPanel.clipboardPastePlaceholder')}
                                placeholderTextColor="rgba(255,255,255,0.55)"
                                autoFocus
                                onSubmitEditing={handlePasteBarSubmit}
                                onKeyPress={(e: any) => {
                                    if (e?.nativeEvent?.key === 'Escape') {
                                        setPasteBarOpen(false);
                                    }
                                }}
                                style={{
                                    flex: 1,
                                    minWidth: 0,
                                    height: 28,
                                    borderRadius: 7,
                                    paddingHorizontal: 8,
                                    color: '#FFFFFF',
                                    backgroundColor: 'rgba(255,255,255,0.12)',
                                    fontSize: 12,
                                    ...Typography.default(),
                                }}
                            />
                            <Pressable
                                ref={setWebTooltip(t('computerPanel.paste'))}
                                accessibilityLabel={t('computerPanel.paste')}
                                onPress={handlePasteBarSubmit}
                                disabled={!pasteDraft}
                                style={{
                                    paddingHorizontal: 9,
                                    paddingVertical: 5,
                                    borderRadius: 7,
                                    backgroundColor: '#0A84FF',
                                    opacity: pasteDraft ? 1 : 0.5,
                                }}
                            >
                                <Text
                                    style={{
                                        color: '#FFFFFF',
                                        fontSize: 11.5,
                                        ...Typography.default('medium'),
                                    }}
                                >
                                    {t('computerPanel.paste')}
                                </Text>
                            </Pressable>
                        </View>
                    ) : (
                        <Pressable
                            ref={setWebTooltip(t('computerPanel.clipboardPasteBar'))}
                            accessibilityLabel={t('computerPanel.clipboardPasteBar')}
                            accessibilityRole="button"
                            onPress={() => setPasteBarOpen(true)}
                            style={{
                                position: 'absolute',
                                left: 8,
                                bottom: 8,
                                width: 28,
                                height: 28,
                                borderRadius: 14,
                                alignItems: 'center',
                                justifyContent: 'center',
                                backgroundColor: 'rgba(28, 28, 30, 0.72)',
                            }}
                        >
                            <Ionicons
                                name="clipboard-outline"
                                size={15}
                                color="#F5F5F7"
                            />
                        </Pressable>
                    )
                ) : null}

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
                            {t('computerPanel.switchingQuality')}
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
