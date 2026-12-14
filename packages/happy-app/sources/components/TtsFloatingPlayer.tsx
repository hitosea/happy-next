import * as React from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { Easing, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Path } from 'react-native-svg';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { t } from '@/text';
import { getTtsQueueSnapshot, removeQueuedTts, skipCurrentTts, subscribeTtsQueue } from '@/tts/messageTtsQueue';
import type { TtsPhase, TtsQueueItem } from '@/tts/messageTtsQueue';
import { useSession } from '@/sync/storage';
import { getSessionName } from '@/utils/sessionUtils';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';

const PANEL_MAX_WIDTH = 300;
const EDGE_MARGIN = 8;
const AUTO_COLLAPSE_MS = 5000;
// Plain ease-out — snapping must not bounce.
const TIMING = { duration: 220, easing: Easing.out(Easing.cubic) };

export type FloatingSide = 'left' | 'right';

function clamp(v: number, min: number, max: number) {
    'worklet';
    return Math.min(max, Math.max(min, v));
}

export interface TtsFloatingPanelProps {
    expanded: boolean;
    side: FloatingSide;
    anchorY: number;
    /** Extra horizontal offset from screen edge (e.g. when a collapsed sibling pill sits on the same edge). */
    edgeOffset?: number;
    onCollapse: () => void;
    /** Fired after the collapse slide-out animation completes and the panel unmounts. */
    onCollapseComplete?: () => void;
    onAnchorChange: (side: FloatingSide, y: number) => void;
}

/**
 * Independent floating "read aloud" queue popover card.
 * Triggered from the unified edge floating pill (`FloatingAudioDock`): tap a row
 * to jump to its session, ✕ on the current row stops it (queue continues), ✕ on
 * a queued row removes it. Draggable by its title bar and snaps to left/right
 * edges while keeping the shared dock anchor in sync.
 */
export function TtsFloatingPanel({
    expanded,
    side,
    anchorY,
    edgeOffset = 0,
    onCollapse,
    onCollapseComplete,
    onAnchorChange,
}: TtsFloatingPanelProps) {
    const snap = React.useSyncExternalStore(subscribeTtsQueue, getTtsQueueSnapshot, getTtsQueueSnapshot);
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const { height: winH, width: winW } = useWindowDimensions();

    const minY = insets.top + EDGE_MARGIN;
    const maxY = winH - insets.bottom - 40 - EDGE_MARGIN;
    const panelW = Math.min(PANEL_MAX_WIDTH, winW - EDGE_MARGIN * 2);

    const dockLeftX = EDGE_MARGIN + edgeOffset;
    const dockRightX = Math.max(EDGE_MARGIN, winW - panelW - EDGE_MARGIN - edgeOffset);
    const collapsedEdgeX = side === 'left' ? -panelW + 34 : winW - 34;
    const offscreenEdgeX = side === 'left' ? -panelW - 12 : winW + 12;

    const active = snap.current !== null;
    const [mounted, setMounted] = React.useState(expanded && active);
    const lastActiveSnapRef = React.useRef(snap);
    if (active) {
        lastActiveSnapRef.current = snap;
    }

    const y = useSharedValue(clamp(anchorY, minY, maxY));
    const x = useSharedValue(collapsedEdgeX);
    const dragStartX = useSharedValue(0);
    const dragStartY = useSharedValue(0);
    const panelH = useSharedValue(0);
    const wasExpandedRef = React.useRef(false);
    const closeFallbackRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    const finishClose = React.useCallback(() => {
        if (closeFallbackRef.current) {
            clearTimeout(closeFallbackRef.current);
            closeFallbackRef.current = null;
        }
        setMounted(false);
        onCollapseComplete?.();
    }, [onCollapseComplete]);

    const collapseTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const draggingRef = React.useRef(false);
    const beginDrag = React.useCallback(() => {
        draggingRef.current = true;
    }, []);
    const endDrag = React.useCallback(() => {
        setTimeout(() => { draggingRef.current = false; }, 150);
    }, []);

    const clearCollapseTimer = React.useCallback(() => {
        if (collapseTimer.current) {
            clearTimeout(collapseTimer.current);
            collapseTimer.current = null;
        }
    }, []);

    const collapse = React.useCallback(() => {
        clearCollapseTimer();
        onCollapse();
    }, [clearCollapseTimer, onCollapse]);

    const armCollapseTimer = React.useCallback(() => {
        clearCollapseTimer();
        collapseTimer.current = setTimeout(() => {
            collapseTimer.current = null;
            onCollapse();
        }, AUTO_COLLAPSE_MS);
    }, [clearCollapseTimer, onCollapse]);

    const handleCollapsePress = React.useCallback(() => {
        if (draggingRef.current) return;
        collapse();
    }, [collapse]);

    const handleNavigate = React.useCallback((sessionId: string) => {
        collapse();
        navigateToSession(sessionId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [collapse]);

    const navigateToSession = useNavigateToSession();

    const headerPan = Gesture.Pan()
        .minDistance(6)
        .maxPointers(1)
        .onStart(() => {
            dragStartX.value = x.value;
            dragStartY.value = y.value;
            runOnJS(beginDrag)();
        })
        .onUpdate((e) => {
            x.value = clamp(dragStartX.value + e.translationX, 0, winW - panelW);
            y.value = clamp(dragStartY.value + e.translationY, minY, maxY);
            runOnJS(armCollapseTimer)();
        })
        .onFinalize(() => {
            const nextSide: FloatingSide = x.value + panelW / 2 < winW / 2 ? 'left' : 'right';
            x.value = withTiming(nextSide === 'left' ? dockLeftX : dockRightX, TIMING);
            runOnJS(onAnchorChange)(nextSide, y.value);
            runOnJS(endDrag)();
            runOnJS(armCollapseTimer)();
        });

    const panelAnimatedStyle = useAnimatedStyle(() => {
        const maxTop = winH - insets.bottom - EDGE_MARGIN - panelH.value;
        return {
            transform: [
                { translateX: x.value },
                { translateY: clamp(y.value, minY, Math.max(minY, maxTop)) },
            ],
        };
    });

    const onPanelLayout = React.useCallback((e: LayoutChangeEvent) => {
        panelH.value = e.nativeEvent.layout.height;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const shouldShow = expanded && active;

    React.useLayoutEffect(() => {
        const clampedY = clamp(anchorY, minY, maxY);
        y.value = clampedY;
        const target = side === 'left' ? dockLeftX : dockRightX;
        let rafId: number | null = null;

        if (shouldShow && !wasExpandedRef.current) {
            if (closeFallbackRef.current) {
                clearTimeout(closeFallbackRef.current);
                closeFallbackRef.current = null;
            }
            setMounted(true);
            // Paint the first frame at the pill's docked edge, then slide out smoothly.
            x.value = collapsedEdgeX;
            rafId = requestAnimationFrame(() => {
                x.value = withTiming(target, TIMING);
            });
        } else if (shouldShow) {
            x.value = withTiming(target, TIMING);
        } else if (wasExpandedRef.current && mounted) {
            // Slide smoothly back into the docked edge before unmounting & restoring the pill.
            if (closeFallbackRef.current) clearTimeout(closeFallbackRef.current);
            closeFallbackRef.current = setTimeout(finishClose, TIMING.duration + 40);
            x.value = withTiming(offscreenEdgeX, TIMING, (finished) => {
                'worklet';
                if (finished) runOnJS(finishClose)();
            });
        } else {
            x.value = collapsedEdgeX;
        }

        wasExpandedRef.current = shouldShow;
        return () => {
            if (rafId !== null) cancelAnimationFrame(rafId);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [anchorY, minY, maxY, winW, shouldShow, side, panelW, dockLeftX, dockRightX, collapsedEdgeX, offscreenEdgeX]);

    React.useEffect(() => {
        if (shouldShow) {
            armCollapseTimer();
        } else {
            clearCollapseTimer();
        }
    }, [shouldShow, armCollapseTimer, clearCollapseTimer]);

    React.useEffect(() => () => {
        clearCollapseTimer();
        if (closeFallbackRef.current) clearTimeout(closeFallbackRef.current);
    }, [clearCollapseTimer]);

    const displaySnap = active ? snap : lastActiveSnapRef.current;
    if (!mounted || !displaySnap.current) return null;

    return (
        <View style={styles.overlay} pointerEvents="box-none">
            <Animated.View
                style={[styles.panel, { width: panelW }, panelAnimatedStyle]}
                onLayout={onPanelLayout}
                // Any interaction inside the panel resets the auto-collapse
                // countdown, without claiming the touch.
                onStartShouldSetResponderCapture={() => {
                    armCollapseTimer();
                    return false;
                }}
            >
                <View style={styles.panelHeader}>
                    <GestureDetector gesture={headerPan}>
                        <View style={styles.panelTitleArea}>
                            <Text style={styles.panelTitle}>{t('tts.queueTitle')}</Text>
                        </View>
                    </GestureDetector>
                    <Pressable
                        onPress={handleCollapsePress}
                        hitSlop={8}
                        style={styles.panelCollapse}
                        accessibilityLabel={t('common.cancel')}
                    >
                        <Ionicons
                            name={side === 'left' ? 'chevron-back' : 'chevron-forward'}
                            size={18}
                            color={theme.colors.textSecondary}
                        />
                    </Pressable>
                </View>
                <ScrollView style={styles.panelList} bounces={false}>
                    <QueueRow
                        item={displaySnap.current}
                        isCurrent
                        phase={displaySnap.phase}
                        onNavigate={handleNavigate}
                        onInteract={armCollapseTimer}
                    />
                    {displaySnap.queue.map((q, i) => (
                        <QueueRow
                            key={q.messageId}
                            item={q}
                            index={i + 1}
                            onNavigate={handleNavigate}
                            onInteract={armCollapseTimer}
                        />
                    ))}
                </ScrollView>
            </Animated.View>
        </View>
    );
}

// Speaker "wave" animation, drawn as our own SVG: the speaker body and each
// wave are separate paths, and frames only flip wave opacity — nothing is ever
// laid out again, so the body cannot shift. (Icon-font approaches all failed:
// each volume-* glyph centers its ink differently, so the body drifted.)
// Rounded-corner body (user-picked variant C): every corner is curved, the
// speaker-mouth tips most of all, while the silhouette stays slim.
const SPEAKER_BODY = 'M3.5 10.2 Q3.5 9 4.7 9 L6.7 9 Q7.5 9 8.11 8.49 L11.43 5.7 Q12.5 4.8 12.5 6.2 L12.5 17.8 Q12.5 19.2 11.43 18.3 L8.11 15.51 Q7.5 15 6.7 15 L4.7 15 Q3.5 15 3.5 13.8 Z';
const SPEAKER_WAVES = [
    'M15 9.6 A4 4 0 0 1 15 14.4',
    'M17.2 7.6 A6.8 6.8 0 0 1 17.2 16.4',
    'M19.4 5.7 A9.6 9.6 0 0 1 19.4 18.3',
];

export function AnimatedSpeaker(props: { size: number; color: string; animate: boolean; mirrored?: boolean }) {
    const [frame, setFrame] = React.useState(SPEAKER_WAVES.length - 1);
    React.useEffect(() => {
        if (!props.animate) {
            setFrame(SPEAKER_WAVES.length - 1);
            return;
        }
        const id = setInterval(() => {
            setFrame((f) => (f + 1) % SPEAKER_WAVES.length);
        }, 350);
        return () => clearInterval(id);
    }, [props.animate]);
    return (
        <Svg
            width={props.size}
            height={props.size}
            viewBox="0 0 24 24"
            style={props.mirrored ? { transform: [{ scaleX: -1 }] } : undefined}
        >
            <Path d={SPEAKER_BODY} fill={props.color} />
            {SPEAKER_WAVES.map((d, i) => (
                <Path
                    key={d}
                    d={d}
                    stroke={props.color}
                    strokeWidth={2}
                    strokeLinecap="round"
                    fill="none"
                    opacity={i <= frame ? 1 : 0}
                />
            ))}
        </Svg>
    );
}

function QueueRow(props: {
    item: TtsQueueItem;
    isCurrent?: boolean;
    phase?: TtsPhase;
    index?: number;
    onNavigate: (sessionId: string) => void;
    onInteract: () => void;
}) {
    const { theme } = useUnistyles();
    const session = useSession(props.item.sessionId);
    const name = session ? getSessionName(session) : '';
    const preview = props.item.text.replace(/\s+/g, ' ').trim();
    return (
        <View style={[styles.row, props.isCurrent && styles.rowCurrent]}>
            <View style={styles.rowIcon}>
                {props.isCurrent ? (
                    props.phase === 'loading' ? (
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    ) : (
                        <AnimatedSpeaker size={20} color={theme.colors.text} animate={props.phase === 'playing'} />
                    )
                ) : (
                    <Text style={styles.rowIndex}>{props.index}</Text>
                )}
            </View>
            <Pressable style={styles.rowBody} onPress={() => props.onNavigate(props.item.sessionId)}>
                {name ? <Text style={styles.rowTitle} numberOfLines={1}>{name}</Text> : null}
                <Text style={styles.rowPreview} numberOfLines={1}>{preview}</Text>
            </Pressable>
            <Pressable
                style={styles.rowClose}
                hitSlop={8}
                accessibilityLabel={props.isCurrent ? t('tts.stopCurrent') : t('tts.removeFromQueue')}
                onPress={() => {
                    props.onInteract();
                    if (props.isCurrent) skipCurrentTts();
                    else removeQueuedTts(props.item.messageId);
                }}
            >
                <Ionicons name="close" size={16} color={theme.colors.textSecondary} />
            </Pressable>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    overlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 9998,
        // Prevents a stray horizontal scrollbar on web while sliding in/out.
        overflow: 'hidden',
    },
    panel: {
        position: 'absolute',
        top: 0,
        left: 0,
        borderRadius: 14,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        overflow: 'hidden',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.18,
        shadowRadius: 12,
        elevation: 10,
    },
    panelHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.divider,
    },
    panelTitleArea: {
        flex: 1,
        paddingLeft: 14,
        paddingVertical: 10,
    },
    panelTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    panelCollapse: {
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    panelList: {
        maxHeight: 320,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: 12,
        paddingRight: 8,
        paddingVertical: 10,
    },
    rowCurrent: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    rowIcon: {
        width: 24,
        alignItems: 'center',
        marginRight: 8,
    },
    rowIndex: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    rowBody: {
        flex: 1,
        marginRight: 8,
    },
    rowTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
        marginBottom: 2,
    },
    rowPreview: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    rowClose: {
        width: 28,
        height: 28,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
