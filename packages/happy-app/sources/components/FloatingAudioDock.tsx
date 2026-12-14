import * as React from 'react';
import {
    ActivityIndicator,
    Platform,
    Pressable,
    Text,
    useWindowDimensions,
    View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
    Easing,
    runOnJS,
    useAnimatedStyle,
    useSharedValue,
    withRepeat,
    withSequence,
    withTiming,
} from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { t } from '@/text';
import { getTtsQueueSnapshot, subscribeTtsQueue } from '@/tts/messageTtsQueue';
import {
    useMicrophoneMuted,
    useRealtimeMode,
    useRealtimeStatus,
} from '@/sync/storage';
import {
    getVoiceTranscriptSnapshot,
    subscribeVoiceTranscript,
} from '@/realtime/voiceTranscriptStore';
import { AnimatedSpeaker, TtsFloatingPanel, type FloatingSide } from './TtsFloatingPlayer';
import { registerVoiceFloatingToggle, VoiceFloatingPanel } from './VoiceFloatingPlayer';
import { VoiceBars } from './VoiceBars';

const PILL_SIZE = 40;
const DUAL_PILL_HEIGHT = 76;
const PILL_TUCK = 6;
const EDGE_MARGIN = 8;
const DESK_BREAKPOINT = 640;
const TIMING = { duration: 220, easing: Easing.out(Easing.cubic) };

// Shared dragged position/side survive hide/remount for the rest of the app run.
let savedY: number | null = null;
let savedSide: FloatingSide = 'right';

function clamp(v: number, min: number, max: number) {
    'worklet';
    return Math.min(max, Math.max(min, v));
}

type VoicePillVisualState =
    | 'connecting'
    | 'error'
    | 'muted'
    | 'speaking'
    | 'thinking'
    | 'recognizing'
    | 'user_speaking'
    | 'listening';

/**
 * Unified adaptive floating audio entry point mounted once at the app root.
 *
 * - Collapsed: renders a single edge-docked pill so Voice Assistant and TTS
 *   Read-Aloud never collide or clutter the edge:
 *     - Only TTS collapsed      -> 40x40 single half-pill
 *     - Only Voice collapsed    -> 40x40 single half-pill (8 clear states)
 *     - Both collapsed & active -> 40x76 unified dual-segment capsule
 *       (top segment = Voice Assistant, bottom segment = TTS queue)
 * - Expanded: keeps the two popups completely independent:
 *     - Voice Assistant opens `VoiceFloatingPanel` (desktop resizable window / mobile AppBottomSheet)
 *     - TTS Read-Aloud opens `TtsFloatingPanel` (compact edge-anchored queue card)
 */
export function FloatingAudioDock() {
    const ttsSnap = React.useSyncExternalStore(
        subscribeTtsQueue,
        getTtsQueueSnapshot,
        getTtsQueueSnapshot,
    );
    const realtimeStatus = useRealtimeStatus();
    const realtimeMode = useRealtimeMode();
    const microphoneMuted = useMicrophoneMuted();
    const transcript = React.useSyncExternalStore(
        subscribeVoiceTranscript,
        getVoiceTranscriptSnapshot,
        getVoiceTranscriptSnapshot,
    );

    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const { height: winH, width: winW } = useWindowDimensions();

    const isDesktop = Platform.OS === 'web' && winW >= DESK_BREAKPOINT;

    const isTtsActive = ttsSnap.current !== null;
    const isVoiceDisconnected = realtimeStatus === 'disconnected';
    const isVoiceConnected = realtimeStatus === 'connected';
    const isVoiceConnecting = realtimeStatus === 'connecting';
    const isVoiceError = realtimeStatus === 'error';
    const isVoiceMuted = isVoiceConnected && microphoneMuted;
    const isVoiceSpeaking = isVoiceConnected && realtimeMode === 'speaking';
    const isVoiceThinking = isVoiceConnected && realtimeMode === 'thinking';
    const isVoiceRecognizing =
        isVoiceConnected && !isVoiceMuted && !isVoiceSpeaking && !isVoiceThinking && transcript.isUserRecognizing;
    const isUserSpeaking =
        isVoiceConnected &&
        !isVoiceMuted &&
        !isVoiceSpeaking &&
        !isVoiceThinking &&
        !isVoiceRecognizing &&
        transcript.isUserSpeaking;

    const voiceVisualState: VoicePillVisualState = isVoiceConnecting
        ? 'connecting'
        : isVoiceError
            ? 'error'
            : isVoiceMuted
                ? 'muted'
                : isVoiceSpeaking
                    ? 'speaking'
                    : isVoiceThinking
                        ? 'thinking'
                        : isVoiceRecognizing
                            ? 'recognizing'
                            : isUserSpeaking
                                ? 'user_speaking'
                                : 'listening';

    const [voiceExpanded, setVoiceExpanded] = React.useState(false);
    const [voiceAnimatingOut, setVoiceAnimatingOut] = React.useState(false);
    const [ttsExpanded, setTtsExpanded] = React.useState(false);
    const [ttsAnimatingOut, setTtsAnimatingOut] = React.useState(false);

    // Auto-collapse TTS panel once playback queue finishes.
    React.useEffect(() => {
        if (!isTtsActive && ttsExpanded) {
            setTtsAnimatingOut(true);
            setTtsExpanded(false);
        }
    }, [isTtsActive, ttsExpanded]);

    // Wire external mobile composer mic button to toggle Voice popup independently.
    React.useEffect(() => {
        registerVoiceFloatingToggle(() => {
            setVoiceExpanded((prev) => {
                const next = !prev;
                if (next) {
                    setVoiceAnimatingOut(false);
                    if (!isDesktop) {
                        setTtsExpanded(false);
                    }
                } else if (isDesktop) {
                    setVoiceAnimatingOut(true);
                }
                return next;
            });
        });
        return () => {
            registerVoiceFloatingToggle(null);
        };
    }, [isDesktop]);

    const ttsPanelBusy = ttsExpanded || ttsAnimatingOut;
    const voicePanelBusy = voiceExpanded || (isDesktop && voiceAnimatingOut);
    const showVoiceInPill = !isVoiceDisconnected && !voicePanelBusy && !ttsPanelBusy;
    const showTtsInPill = isTtsActive && !ttsPanelBusy && !(!isDesktop && voiceExpanded);
    const showPill = showVoiceInPill || showTtsInPill;
    const isDualPill = showVoiceInPill && showTtsInPill;
    const pillHeight = isDualPill ? DUAL_PILL_HEIGHT : PILL_SIZE;

    const minY = insets.top + EDGE_MARGIN;
    const maxY = Math.max(minY, winH - insets.bottom - pillHeight - EDGE_MARGIN);

    const [side, setSide] = React.useState<FloatingSide>(savedSide);
    const [anchorY, setAnchorY] = React.useState<number>(() =>
        clamp(savedY ?? insets.top + 136, minY, maxY),
    );
    const [pillRound, setPillRound] = React.useState(false);
    const [hovered, setHovered] = React.useState(false);

    const y = useSharedValue(clamp(savedY ?? insets.top + 136, minY, maxY));
    const x = useSharedValue(savedSide === 'left' ? -PILL_TUCK : winW - PILL_SIZE + PILL_TUCK);
    const dragStartX = useSharedValue(0);
    const dragStartY = useSharedValue(0);

    // Pure opacity-only soft glow behind the static mic icon during local speech detection
    // (no scale transform so the mic icon never jitters).
    const speakingGlowOpacity = useSharedValue(0);

    React.useEffect(() => {
        if (showVoiceInPill && voiceVisualState === 'user_speaking') {
            speakingGlowOpacity.value = withRepeat(
                withSequence(
                    withTiming(0.32, { duration: 520, easing: Easing.inOut(Easing.quad) }),
                    withTiming(0.14, { duration: 520, easing: Easing.inOut(Easing.quad) }),
                ),
                -1,
                false,
            );
        } else {
            speakingGlowOpacity.value = withTiming(0, { duration: 160 });
        }
    }, [showVoiceInPill, voiceVisualState, speakingGlowOpacity]);

    const speakingGlowStyle = useAnimatedStyle(() => ({
        opacity: speakingGlowOpacity.value,
    }));

    const settlePill = React.useCallback(() => setPillRound(false), []);

    const draggingRef = React.useRef(false);
    const beginDrag = React.useCallback(() => {
        draggingRef.current = true;
        setHovered(false);
        setPillRound(true);
    }, []);
    const endDrag = React.useCallback(() => {
        setTimeout(() => {
            draggingRef.current = false;
        }, 150);
    }, []);

    const persistAnchor = React.useCallback((nextSide: FloatingSide, nextY: number) => {
        savedSide = nextSide;
        savedY = nextY;
        setSide(nextSide);
        setAnchorY(nextY);
    }, []);

    const handleTtsAnchorChange = React.useCallback((nextSide: FloatingSide, nextY: number) => {
        const clamped = clamp(nextY, minY, maxY);
        savedSide = nextSide;
        savedY = clamped;
        setSide(nextSide);
        setAnchorY(clamped);
        y.value = clamped;
        x.value = nextSide === 'left' ? -PILL_TUCK : winW - PILL_SIZE + PILL_TUCK;
    }, [maxY, minY, winW, x, y]);

    const openVoicePopup = React.useCallback(() => {
        if (draggingRef.current) return;
        setHovered(false);
        setVoiceAnimatingOut(false);
        if (!isDesktop) {
            setTtsExpanded(false);
        }
        setVoiceExpanded(true);
    }, [isDesktop]);

    const openTtsPopup = React.useCallback(() => {
        if (draggingRef.current) return;
        setHovered(false);
        if (!isDesktop) {
            setVoiceExpanded(false);
        }
        setTtsAnimatingOut(false);
        setTtsExpanded(true);
    }, [isDesktop]);

    const closeVoicePopup = React.useCallback(() => {
        if (isDesktop) {
            setVoiceAnimatingOut(true);
        }
        setVoiceExpanded(false);
    }, [isDesktop]);

    const handleVoiceDesktopCloseComplete = React.useCallback(() => {
        setVoiceAnimatingOut(false);
    }, []);

    const closeTtsPopup = React.useCallback(() => {
        setTtsAnimatingOut(true);
        setTtsExpanded(false);
    }, []);

    const handleTtsCollapseComplete = React.useCallback(() => {
        setTtsAnimatingOut(false);
    }, []);

    const pillPan = Gesture.Pan()
        .minDistance(6)
        .maxPointers(1)
        .onStart(() => {
            dragStartX.value = x.value;
            dragStartY.value = y.value;
            runOnJS(beginDrag)();
        })
        .onUpdate((e) => {
            x.value = clamp(dragStartX.value + e.translationX, 0, winW - PILL_SIZE);
            y.value = clamp(dragStartY.value + e.translationY, minY, maxY);
        })
        .onFinalize(() => {
            const nextSide: FloatingSide = x.value + PILL_SIZE / 2 < winW / 2 ? 'left' : 'right';
            x.value = withTiming(
                nextSide === 'left' ? -PILL_TUCK : winW - PILL_SIZE + PILL_TUCK,
                TIMING,
                (finished) => {
                    if (finished) runOnJS(settlePill)();
                },
            );
            runOnJS(persistAnchor)(nextSide, y.value);
            runOnJS(endDrag)();
        });

    const pillAnimatedStyle = useAnimatedStyle(() => ({
        transform: [{ translateX: x.value }, { translateY: y.value }],
    }));

    // Keep docked position clamped across viewport resizes or pill height changes (40 <-> 76).
    React.useEffect(() => {
        const clampedY = clamp(y.value, minY, maxY);
        y.value = clampedY;
        savedY = clampedY;
        setAnchorY(clampedY);
        const targetX = side === 'left' ? -PILL_TUCK : winW - PILL_SIZE + PILL_TUCK;
        x.value = withTiming(targetX, TIMING, (finished) => {
            'worklet';
            if (finished) runOnJS(settlePill)();
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [minY, maxY, winW, side, pillHeight]);

    // Clear hover state if pill disappears.
    React.useEffect(() => {
        if (!showPill && hovered) {
            setHovered(false);
        }
    }, [showPill, hovered]);

    // Theme-aligned semantic colors for all 8 voice states.
    const greenColor = theme.colors.status.connected;
    const amberColor = theme.colors.status.connecting;
    const redColor = theme.colors.status.error;
    const cyanColor = theme.dark ? '#38BDF8' : '#06B6D4';
    const blueColor = theme.colors.textLink;

    const voiceBorderColor = (() => {
        if (!showVoiceInPill) return theme.colors.divider;
        switch (voiceVisualState) {
            case 'connecting':
                return 'rgba(245, 158, 11, 0.5)';
            case 'error':
            case 'muted':
                return 'rgba(255, 59, 48, 0.52)';
            case 'recognizing':
                return 'rgba(6, 182, 212, 0.55)';
            case 'thinking':
                return 'rgba(0, 122, 255, 0.45)';
            case 'speaking':
            case 'user_speaking':
                return 'rgba(52, 199, 89, 0.55)';
            case 'listening':
                return 'rgba(52, 199, 89, 0.36)';
        }
    })();

    const voiceShortLabel = (() => {
        switch (voiceVisualState) {
            case 'connecting':
                return t('voiceFloating.shortConnecting');
            case 'error':
                return t('voiceFloating.shortDisconnected');
            case 'muted':
                return t('voiceFloating.shortMuted');
            case 'speaking':
                return t('voiceFloating.shortSpeaking');
            case 'thinking':
                return t('voiceFloating.shortThinking');
            case 'recognizing':
                return t('voiceFloating.recognizing');
            case 'user_speaking':
                return t('voiceFloating.shortUserSpeaking');
            case 'listening':
                return t('voiceFloating.shortListening');
        }
    })();

    const voiceDotColor = (() => {
        switch (voiceVisualState) {
            case 'connecting':
                return amberColor;
            case 'error':
            case 'muted':
                return redColor;
            case 'recognizing':
                return cyanColor;
            case 'thinking':
                return blueColor;
            case 'speaking':
            case 'user_speaking':
            case 'listening':
                return greenColor;
        }
    })();

    const renderVoiceGlyph = (compact: boolean) => {
        const iconSize = compact ? 16 : 18;
        switch (voiceVisualState) {
            case 'connecting':
                return (
                    <ActivityIndicator
                        size="small"
                        color={amberColor}
                        style={{ transform: [{ scale: compact ? 0.72 : 0.8 }] }}
                    />
                );
            case 'error':
                return <Ionicons name="alert-circle-outline" size={compact ? 17 : 20} color={redColor} />;
            case 'muted':
                return <Ionicons name="mic-off" size={iconSize} color={redColor} />;
            case 'speaking':
                return <VoiceBars isActive color={greenColor} size="small" mode="speaking" />;
            case 'thinking':
                return <VoiceBars isActive color={blueColor} size="small" mode="thinking" />;
            case 'recognizing':
                // Clean centered cyan bars only — no outer expanding ripple.
                return <VoiceBars isActive color={cyanColor} size="small" mode="speaking" />;
            case 'user_speaking':
                // Soft opacity-only green glow behind a completely stationary green mic icon (no icon scaling/jitter).
                return (
                    <View style={styles.micStack}>
                        <Animated.View
                            pointerEvents="none"
                            style={[
                                styles.speakingGlow,
                                compact ? styles.speakingGlowCompact : styles.speakingGlowSingle,
                                { backgroundColor: greenColor },
                                speakingGlowStyle,
                            ]}
                        />
                        <Ionicons name="mic" size={iconSize} color={greenColor} />
                    </View>
                );
            case 'listening':
                // Silent waiting: pure static green mic icon — no corner dot, no glow.
                return <Ionicons name="mic" size={iconSize} color={greenColor} />;
        }
    };

    const renderTtsGlyph = (compact: boolean) => {
        const badgePos = isDualPill
            ? (side === 'left' ? styles.badgeDualLeft : styles.badgeDualRight)
            : (side === 'left' ? styles.badgeSingleLeft : styles.badgeSingleRight);
        return (
            <>
                {ttsSnap.phase === 'loading' ? (
                    <ActivityIndicator
                        size="small"
                        color={theme.colors.textSecondary}
                        style={{ transform: [{ scale: compact ? 0.72 : 0.8 }] }}
                    />
                ) : (
                    <AnimatedSpeaker
                        size={compact ? 17 : 20}
                        color={theme.colors.textSecondary}
                        animate={ttsSnap.phase === 'playing'}
                        mirrored={side === 'left'}
                    />
                )}
                {ttsSnap.queue.length > 0 ? (
                    <View style={[styles.badge, badgePos]}>
                        <Text style={styles.badgeText}>{ttsSnap.queue.length}</Text>
                    </View>
                ) : null}
            </>
        );
    };

    const webHoverProps = Platform.OS === 'web'
        ? ({
            onMouseEnter: () => {
                if (!draggingRef.current) setHovered(true);
            },
            onMouseLeave: () => setHovered(false),
        } as any)
        : {};

    const pillPaddingStyle = pillRound
        ? null
        : (side === 'left' ? styles.pillPadLeft : styles.pillPadRight);

    // Exact screen-space center of the Voice trigger segment for desktop morph-from/to-button animation.
    const voiceAnchorCenter = React.useMemo(() => {
        const cx = side === 'left'
            ? -PILL_TUCK + PILL_SIZE / 2
            : winW - PILL_SIZE + PILL_TUCK + PILL_SIZE / 2;
        const voiceSegHeight = isTtsActive ? DUAL_PILL_HEIGHT / 2 : PILL_SIZE;
        const cy = anchorY + voiceSegHeight / 2;
        return { x: cx, y: cy };
    }, [side, winW, anchorY, isTtsActive]);

    return (
        <>
            {showPill ? (
                <View style={styles.overlay} pointerEvents="box-none">
                    <GestureDetector gesture={pillPan}>
                        <Animated.View
                            {...webHoverProps}
                            style={[
                                styles.pill,
                                {
                                    height: pillHeight,
                                    borderColor: voiceBorderColor,
                                },
                                pillRound
                                    ? styles.pillCircle
                                    : (side === 'left' ? styles.pillLeft : styles.pillRight),
                                pillPaddingStyle,
                                pillAnimatedStyle,
                            ]}
                        >
                            {isDualPill ? (
                                <View style={styles.dualColumn}>
                                    <Pressable
                                        style={styles.dualSegment}
                                        onPress={openVoicePopup}
                                        accessibilityLabel={t('voiceFloating.showControls')}
                                    >
                                        {renderVoiceGlyph(true)}
                                    </Pressable>
                                    <View style={styles.dualDivider} />
                                    <Pressable
                                        style={styles.dualSegment}
                                        onPress={openTtsPopup}
                                        accessibilityLabel={t('tts.showQueue')}
                                    >
                                        {renderTtsGlyph(true)}
                                    </Pressable>
                                </View>
                            ) : showVoiceInPill ? (
                                <Pressable
                                    style={styles.pillPress}
                                    onPress={openVoicePopup}
                                    accessibilityLabel={t('voiceFloating.showControls')}
                                >
                                    {renderVoiceGlyph(false)}
                                </Pressable>
                            ) : (
                                <Pressable
                                    style={styles.pillPress}
                                    onPress={openTtsPopup}
                                    accessibilityLabel={t('tts.showQueue')}
                                >
                                    {renderTtsGlyph(false)}
                                </Pressable>
                            )}

                            {Platform.OS === 'web' && hovered && !pillRound ? (
                                <View
                                    pointerEvents="none"
                                    style={[
                                        styles.hoverTooltip,
                                        side === 'left' ? styles.hoverTooltipLeft : styles.hoverTooltipRight,
                                    ]}
                                >
                                    {showVoiceInPill ? (
                                        <View style={styles.tooltipRow}>
                                            <View style={[styles.tooltipDot, { backgroundColor: voiceDotColor }]} />
                                            <Text style={styles.tooltipLabel} numberOfLines={1}>
                                                {voiceShortLabel}
                                            </Text>
                                        </View>
                                    ) : null}
                                    {showTtsInPill ? (
                                        <View style={styles.tooltipRow}>
                                            <View style={[styles.tooltipDot, { backgroundColor: blueColor }]} />
                                            <Text style={styles.tooltipLabel} numberOfLines={1}>
                                                {t('tts.queueTitle')}
                                                {ttsSnap.queue.length > 0 ? ` (+${ttsSnap.queue.length})` : ''}
                                            </Text>
                                        </View>
                                    ) : null}
                                </View>
                            ) : null}
                        </Animated.View>
                    </GestureDetector>
                </View>
            ) : null}

            {/* Independent Popup 1: TTS Read-Aloud Queue Popover Card */}
            <TtsFloatingPanel
                expanded={ttsExpanded}
                side={side}
                anchorY={anchorY}
                onCollapse={closeTtsPopup}
                onCollapseComplete={handleTtsCollapseComplete}
                onAnchorChange={handleTtsAnchorChange}
            />

            {/* Independent Popup 2: Voice Assistant Timeline Window / AppBottomSheet */}
            <VoiceFloatingPanel
                expanded={voiceExpanded}
                anchorCenter={voiceAnchorCenter}
                onClose={closeVoicePopup}
                onDesktopCloseComplete={handleVoiceDesktopCloseComplete}
            />
        </>
    );
}

const styles = StyleSheet.create((theme) => ({
    overlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 9999,
        overflow: 'hidden',
    },
    pill: {
        position: 'absolute',
        top: 0,
        left: 0,
        width: PILL_SIZE,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: theme.dark ? 0.4 : 0.15,
        shadowRadius: 6,
        elevation: 7,
    },
    pillCircle: {
        borderRadius: PILL_SIZE / 2,
    },
    pillRight: {
        borderTopLeftRadius: PILL_SIZE / 2,
        borderBottomLeftRadius: PILL_SIZE / 2,
        borderRightWidth: 0,
    },
    pillLeft: {
        borderTopRightRadius: PILL_SIZE / 2,
        borderBottomRightRadius: PILL_SIZE / 2,
        borderLeftWidth: 0,
    },
    pillPadRight: {
        paddingRight: 4,
    },
    pillPadLeft: {
        paddingLeft: 4,
    },
    pillPress: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    dualColumn: {
        flex: 1,
        flexDirection: 'column',
        alignItems: 'center',
        paddingVertical: 2,
    },
    dualSegment: {
        flex: 1,
        width: '100%',
        alignItems: 'center',
        justifyContent: 'center',
    },
    dualDivider: {
        width: 20,
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
    },
    micStack: {
        alignItems: 'center',
        justifyContent: 'center',
    },
    speakingGlow: {
        position: 'absolute',
    },
    speakingGlowSingle: {
        width: 28,
        height: 28,
        borderRadius: 14,
    },
    speakingGlowCompact: {
        width: 24,
        height: 24,
        borderRadius: 12,
    },
    badge: {
        position: 'absolute',
        minWidth: 14,
        height: 14,
        borderRadius: 7,
        paddingHorizontal: 3,
        backgroundColor: '#FF3B30',
        alignItems: 'center',
        justifyContent: 'center',
    },
    badgeSingleRight: {
        top: 0,
        left: 0,
    },
    badgeSingleLeft: {
        top: 0,
        right: 0,
    },
    badgeDualRight: {
        bottom: 1,
        left: -1,
    },
    badgeDualLeft: {
        bottom: 1,
        right: -1,
    },
    badgeText: {
        color: '#ffffff',
        fontSize: 9,
        fontWeight: '600',
    },
    hoverTooltip: {
        position: 'absolute',
        top: '50%',
        transform: [{ translateY: -18 }],
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 6,
        gap: 4,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: theme.dark ? 0.45 : 0.14,
        shadowRadius: 12,
        elevation: 8,
    },
    hoverTooltipRight: {
        right: PILL_SIZE + 8,
    },
    hoverTooltipLeft: {
        left: PILL_SIZE + 8,
    },
    tooltipRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    tooltipDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
    },
    tooltipLabel: {
        fontSize: 11.5,
        fontWeight: '600',
        color: theme.colors.text,
        ...(Platform.OS === 'web' ? ({ whiteSpace: 'nowrap' } as any) : {}),
    },
}));
