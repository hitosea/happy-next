import * as React from 'react';
import {
    ActivityIndicator,
    Platform,
    Pressable,
    Text,
    useWindowDimensions,
    View,
} from 'react-native';
import { BottomSheetFlatList, BottomSheetModal } from '@gorhom/bottom-sheet';
import { Ionicons } from '@expo/vector-icons';
import { usePathname } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { t } from '@/text';
import {
    useRealtimeStatus,
    useRealtimeMode,
    useRealtimeSessionId,
    useMicrophoneMuted,
    useSession,
} from '@/sync/storage';
import {
    startRealtimeSession,
    stopRealtimeSession,
    toggleMicrophoneMute,
} from '@/realtime/RealtimeSession';
import { voiceHooks } from '@/realtime/hooks/voiceHooks';
import {
    getVoiceTranscriptSnapshot,
    subscribeVoiceTranscript,
    type VoiceTimelineEvent,
} from '@/realtime/voiceTranscriptStore';
import { getSessionName } from '@/utils/sessionUtils';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { Typography } from '@/constants/Typography';
import { AppBottomSheet } from './AppBottomSheet';
import { sheetFill, sheetSafeAreaBottom } from './glassSheet';
import { StatusDot } from './StatusDot';
import { VoiceBars } from './VoiceBars';

const DESK_BREAKPOINT = 640;
const DESK_DEFAULT_W = 376;
const DESK_DEFAULT_H = 492;
const DESK_MIN_W = 300;
const DESK_MIN_H = 300;
const DESK_MARGIN = 12;

type TimelineFilter = 'all' | 'chat' | 'debug';
type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

interface DeskFrame {
    x: number;
    y: number;
    w: number;
    h: number;
}

// Desktop window geometry survives minimize/reopen for the app run.
let savedDeskFrame: DeskFrame | null = null;

// Allows the session composer mic button on mobile to open/minimize the voice sheet.
let toggleExpandedHandler: (() => void) | null = null;
export function registerVoiceFloatingToggle(handler: (() => void) | null): void {
    toggleExpandedHandler = handler;
}
export function toggleVoiceFloatingExpanded(): void {
    toggleExpandedHandler?.();
}

function clampDeskFrame(frame: DeskFrame, winW: number, winH: number): DeskFrame {
    const maxW = Math.max(DESK_MIN_W, winW - DESK_MARGIN * 2);
    const maxH = Math.max(DESK_MIN_H, winH - DESK_MARGIN * 2);
    const w = Math.min(maxW, Math.max(DESK_MIN_W, frame.w));
    const h = Math.min(maxH, Math.max(DESK_MIN_H, frame.h));
    const x = Math.min(Math.max(DESK_MARGIN, winW - w - DESK_MARGIN), Math.max(DESK_MARGIN, frame.x));
    const y = Math.min(Math.max(DESK_MARGIN, winH - h - DESK_MARGIN), Math.max(DESK_MARGIN, frame.y));
    return { x, y, w, h };
}

function defaultDeskFrame(winW: number, winH: number): DeskFrame {
    const w = Math.min(DESK_DEFAULT_W, Math.max(DESK_MIN_W, winW - DESK_MARGIN * 2));
    const h = Math.min(DESK_DEFAULT_H, Math.max(DESK_MIN_H, winH - DESK_MARGIN * 2));
    return {
        x: Math.max(DESK_MARGIN, winW - w - 16),
        y: Math.max(DESK_MARGIN, winH - h - 16),
        w,
        h,
    };
}

function getSessionIdFromPath(pathname: string): string | null {
    const match = pathname.match(/^\/session\/([^/]+)/);
    return match ? match[1] : null;
}

function formatClock(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatLatency(ms: number): string {
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function hasNonEmptyArgs(args: unknown): boolean {
    if (!args || typeof args !== 'object') return false;
    return Object.keys(args as Record<string, unknown>).length > 0;
}

function summarizeToolCall(toolName: string, args: unknown): string | null {
    if (!hasNonEmptyArgs(args)) return null;
    const obj = args as Record<string, unknown>;
    if (toolName === 'messageHappyCode' && typeof obj.message === 'string') {
        return obj.message.replace(/\s+/g, ' ').trim() || null;
    }
    if ((toolName === 'switchSession' || toolName === 'deleteSessionTool') && typeof obj.sessionId === 'string') {
        return obj.sessionId;
    }
    if (toolName === 'processPermissionRequest' && typeof obj.decision === 'string') {
        return obj.decision;
    }
    if (toolName === 'changeSessionSettings' && typeof obj.mode === 'string') {
        return obj.mode;
    }
    try {
        return JSON.stringify(obj);
    } catch {
        return Object.keys(obj).join(', ');
    }
}

function safePrettyJson(value: unknown): string {
    try {
        return JSON.stringify(value ?? {}, null, 2);
    } catch {
        return String(value ?? '');
    }
}

const RESIZE_CURSORS: Record<ResizeDir, string> = {
    n: 'ns-resize',
    s: 'ns-resize',
    e: 'ew-resize',
    w: 'ew-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
    nw: 'nwse-resize',
    se: 'nwse-resize',
};

export interface VoiceFloatingPanelProps {
    expanded: boolean;
    /** Screen-space center of the floating pill trigger for desktop expand/collapse animation. */
    anchorCenter?: { x: number; y: number } | null;
    onClose: () => void;
    /** Fired after desktop collapse-to-button animation finishes. */
    onDesktopCloseComplete?: () => void;
}

/**
 * Independent voice assistant timeline popup:
 * - Expanded on Desktop/Web (wide): draggable & 8-way resizable bottom-right floating
 *   window with NO backdrop so the underlying workspace stays fully interactive.
 * - Expanded on Mobile: reuses the global `AppBottomSheet` (same glass sheet as
 *   `MachineSwitcherSheet`) with an inverted `BottomSheetFlatList` timeline.
 *
 * The collapsed floating trigger lives in `FloatingAudioDock`.
 */
export function VoiceFloatingPanel({
    expanded,
    anchorCenter = null,
    onClose,
    onDesktopCloseComplete,
}: VoiceFloatingPanelProps) {
    const realtimeStatus = useRealtimeStatus();
    const realtimeMode = useRealtimeMode();
    const realtimeSessionId = useRealtimeSessionId();
    const microphoneMuted = useMicrophoneMuted();
    const transcript = React.useSyncExternalStore(
        subscribeVoiceTranscript,
        getVoiceTranscriptSnapshot,
        getVoiceTranscriptSnapshot,
    );
    const pathname = usePathname();
    const navigateToSession = useNavigateToSession();

    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const { height: winH, width: winW } = useWindowDimensions();

    const isDesktopFloating = Platform.OS === 'web' && winW >= DESK_BREAKPOINT;

    // Keep track of the last bound session so Reconnect still works after disconnect/error.
    const lastSessionIdRef = React.useRef<string | null>(null);
    if (realtimeSessionId) {
        lastSessionIdRef.current = realtimeSessionId;
    }
    const effectiveSessionId = realtimeSessionId ?? lastSessionIdRef.current ?? getSessionIdFromPath(pathname);
    const boundSession = useSession(effectiveSessionId ?? '');

    const [filter, setFilter] = React.useState<TimelineFilter>('all');
    const [filterMenuOpen, setFilterMenuOpen] = React.useState(false);
    const [expandedTools, setExpandedTools] = React.useState<Record<string, boolean>>({});

    // Desktop floating window geometry & DooTask-style morph-from/to-button Web Animation
    const [deskFrame, setDeskFrame] = React.useState<DeskFrame>(() =>
        clampDeskFrame(savedDeskFrame ?? defaultDeskFrame(winW, winH), winW, winH),
    );
    const deskFrameRef = React.useRef(deskFrame);
    deskFrameRef.current = deskFrame;
    const anchorCenterRef = React.useRef(anchorCenter);
    anchorCenterRef.current = anchorCenter;
    const onDesktopCloseCompleteRef = React.useRef(onDesktopCloseComplete);
    onDesktopCloseCompleteRef.current = onDesktopCloseComplete;

    const [deskMounted, setDeskMounted] = React.useState(expanded && isDesktopFloating);
    const deskWinRef = React.useRef<any>(null);
    const deskAnimRef = React.useRef<Animation | null>(null);
    const deskCloseFallbackRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const wasDeskOpenRef = React.useRef(false);

    // Re-clamp desktop window whenever viewport resizes
    React.useEffect(() => {
        if (!isDesktopFloating) return;
        setDeskFrame((prev) => {
            const next = clampDeskFrame(prev, winW, winH);
            savedDeskFrame = next;
            return next;
        });
    }, [isDesktopFloating, winW, winH]);

    const deskWantOpen = isDesktopFloating && expanded;
    const showDesktopWindow = isDesktopFloating && (expanded || deskMounted);
    const isDesktopClosing = isDesktopFloating && !expanded && deskMounted;

    React.useLayoutEffect(() => {
        if (!isDesktopFloating || Platform.OS !== 'web') {
            if (deskMounted) setDeskMounted(false);
            wasDeskOpenRef.current = false;
            return;
        }

        const clearCloseFallback = () => {
            if (deskCloseFallbackRef.current) {
                clearTimeout(deskCloseFallbackRef.current);
                deskCloseFallbackRef.current = null;
            }
        };

        const runWindowAnimation = (show: boolean) => {
            const el = deskWinRef.current as HTMLElement | null;
            if (!el || typeof el.animate !== 'function') {
                if (!show) {
                    setDeskMounted(false);
                    onDesktopCloseCompleteRef.current?.();
                }
                return;
            }
            try {
                deskAnimRef.current?.cancel();
            } catch { /* ignore */ }
            deskAnimRef.current = null;
            clearCloseFallback();

            const reducedMotion =
                typeof window !== 'undefined' &&
                typeof window.matchMedia === 'function' &&
                window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const anchor = reducedMotion ? null : anchorCenterRef.current;

            let frames: Keyframe[];
            if (anchor) {
                const frame = deskFrameRef.current;
                const dx = anchor.x - (frame.x + frame.w / 2);
                const dy = anchor.y - (frame.y + frame.h / 2);
                frames = [
                    { transform: `translate(${dx}px, ${dy}px) scale(0.1)`, opacity: 0 },
                    { transform: 'none', opacity: 1 },
                ];
            } else {
                frames = [{ opacity: 0 }, { opacity: 1 }];
            }

            const anim = el.animate(show ? frames : [...frames].reverse(), {
                duration: show ? 320 : 220,
                easing: show ? 'cubic-bezier(0.16, 1, 0.3, 1)' : 'cubic-bezier(0.4, 0, 1, 1)',
                fill: 'forwards',
            });
            deskAnimRef.current = anim;

            const finish = () => {
                if (deskAnimRef.current !== anim) return;
                clearCloseFallback();
                if (show) {
                    try {
                        anim.cancel();
                    } catch { /* ignore */ }
                    deskAnimRef.current = null;
                } else {
                    deskAnimRef.current = null;
                    setDeskMounted(false);
                    onDesktopCloseCompleteRef.current?.();
                }
            };

            anim.onfinish = finish;
            if (!show) {
                deskCloseFallbackRef.current = setTimeout(finish, 260);
            }
        };

        if (deskWantOpen && !wasDeskOpenRef.current) {
            setDeskMounted(true);
            runWindowAnimation(true);
        } else if (!deskWantOpen && wasDeskOpenRef.current) {
            runWindowAnimation(false);
        }
        wasDeskOpenRef.current = deskWantOpen;
    }, [deskWantOpen, isDesktopFloating, deskMounted]);

    React.useEffect(() => () => {
        if (deskCloseFallbackRef.current) {
            clearTimeout(deskCloseFallbackRef.current);
            deskCloseFallbackRef.current = null;
        }
        try {
            deskAnimRef.current?.cancel();
        } catch { /* ignore */ }
    }, []);

    // Mobile AppBottomSheet imperative ref
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const sheetPresentedRef = React.useRef(false);

    React.useEffect(() => {
        if (isDesktopFloating) {
            if (sheetPresentedRef.current) {
                sheetPresentedRef.current = false;
                sheetRef.current?.dismiss();
            }
            return;
        }
        if (expanded && !sheetPresentedRef.current) {
            sheetPresentedRef.current = true;
            sheetRef.current?.present();
        } else if (!expanded && sheetPresentedRef.current) {
            sheetPresentedRef.current = false;
            sheetRef.current?.dismiss();
        }
    }, [expanded, isDesktopFloating]);

    const handleSheetDismiss = React.useCallback(() => {
        sheetPresentedRef.current = false;
        setFilterMenuOpen(false);
        onClose();
    }, [onClose]);

    const minimizePanel = React.useCallback(() => {
        setFilterMenuOpen(false);
        onClose();
    }, [onClose]);

    React.useEffect(() => {
        setExpandedTools({});
    }, [transcript.startedAt]);

    const handleMuteToggle = React.useCallback(() => {
        if (realtimeStatus !== 'connected') return;
        void toggleMicrophoneMute();
    }, [realtimeStatus]);

    const handleEndCall = React.useCallback(() => {
        setFilterMenuOpen(false);
        stopRealtimeSession().catch((error) => {
            console.error('Error stopping voice session:', error);
        });
    }, []);

    const handleDismissDisconnected = React.useCallback(() => {
        setFilterMenuOpen(false);
        onClose();
        if (realtimeStatus !== 'disconnected') {
            stopRealtimeSession().catch((error) => {
                console.error('Error dismissing voice session:', error);
            });
        }
    }, [onClose, realtimeStatus]);

    const handleReconnect = React.useCallback(() => {
        if (!effectiveSessionId) return;
        setFilterMenuOpen(false);
        const initialPrompt = voiceHooks.onVoiceStarted(effectiveSessionId);
        startRealtimeSession(effectiveSessionId, initialPrompt).catch((error) => {
            console.error('Error reconnecting voice session:', error);
        });
    }, [effectiveSessionId]);

    const handleJumpToSession = React.useCallback((targetId?: string | null) => {
        const sid = targetId ?? effectiveSessionId;
        if (!sid) return;
        setFilterMenuOpen(false);
        if (!isDesktopFloating) {
            onClose();
        }
        navigateToSession(sid);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [effectiveSessionId, isDesktopFloating, onClose]);

    const toggleToolCard = React.useCallback((eventId: string) => {
        setExpandedTools((prev) => ({ ...prev, [eventId]: !prev[eventId] }));
    }, []);

    // Desktop header drag (web pointer capture — never fights inner scroll or buttons)
    const startDesktopDrag = React.useCallback((e: any) => {
        if (Platform.OS !== 'web' || typeof window === 'undefined') return;
        const target = e?.target as HTMLElement | null;
        if (target?.closest?.('[data-no-drag="true"]')) return;
        e.preventDefault?.();
        setFilterMenuOpen(false);
        const startX = e.clientX;
        const startY = e.clientY;
        const initial = deskFrameRef.current;

        const onMove = (ev: PointerEvent) => {
            const next = clampDeskFrame(
                {
                    ...initial,
                    x: initial.x + (ev.clientX - startX),
                    y: initial.y + (ev.clientY - startY),
                },
                window.innerWidth,
                window.innerHeight,
            );
            savedDeskFrame = next;
            setDeskFrame(next);
        };
        const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
    }, []);

    // Desktop 8-direction resize (web pointer events)
    const startDesktopResize = React.useCallback((dir: ResizeDir) => (e: any) => {
        if (Platform.OS !== 'web' || typeof window === 'undefined') return;
        e.preventDefault?.();
        e.stopPropagation?.();
        setFilterMenuOpen(false);
        const startX = e.clientX;
        const startY = e.clientY;
        const initial = deskFrameRef.current;

        const onMove = (ev: PointerEvent) => {
            const dx = ev.clientX - startX;
            const dy = ev.clientY - startY;
            const maxW = Math.max(DESK_MIN_W, window.innerWidth - DESK_MARGIN * 2);
            const maxH = Math.max(DESK_MIN_H, window.innerHeight - DESK_MARGIN * 2);

            let { x: nx, y: ny, w: nw, h: nh } = initial;

            if (dir.includes('e')) {
                nw = Math.min(maxW, Math.max(DESK_MIN_W, initial.w + dx));
                if (nx + nw > window.innerWidth - DESK_MARGIN) {
                    nw = Math.max(DESK_MIN_W, window.innerWidth - DESK_MARGIN - nx);
                }
            }
            if (dir.includes('s')) {
                nh = Math.min(maxH, Math.max(DESK_MIN_H, initial.h + dy));
                if (ny + nh > window.innerHeight - DESK_MARGIN) {
                    nh = Math.max(DESK_MIN_H, window.innerHeight - DESK_MARGIN - ny);
                }
            }
            if (dir.includes('w')) {
                const right = initial.x + initial.w;
                const clampedX = Math.max(DESK_MARGIN, Math.min(right - DESK_MIN_W, initial.x + dx));
                nx = clampedX;
                nw = Math.min(maxW, right - clampedX);
                nx = right - nw;
            }
            if (dir.includes('n')) {
                const bottom = initial.y + initial.h;
                const clampedY = Math.max(DESK_MARGIN, Math.min(bottom - DESK_MIN_H, initial.y + dy));
                ny = clampedY;
                nh = Math.min(maxH, bottom - clampedY);
                ny = bottom - nh;
            }

            const next = clampDeskFrame({ x: nx, y: ny, w: nw, h: nh }, window.innerWidth, window.innerHeight);
            savedDeskFrame = next;
            setDeskFrame(next);
        };
        const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
    }, []);

    const isConnected = realtimeStatus === 'connected';
    const isConnecting = realtimeStatus === 'connecting';
    const isError = realtimeStatus === 'error';
    const isDisconnected = realtimeStatus === 'disconnected';
    const isSpeaking = isConnected && realtimeMode === 'speaking';
    const isThinking = isConnected && realtimeMode === 'thinking';
    const isMuted = isConnected && microphoneMuted;
    const isRecognizing = isConnected && !isMuted && !isSpeaking && !isThinking && transcript.isUserRecognizing;
    const isUserSpeaking = isConnected && !isMuted && !isSpeaking && !isThinking && !isRecognizing && transcript.isUserSpeaking;

    // Inverted list data: newest event at index 0 → naturally anchored at bottom!
    const visibleEventsReversed = React.useMemo(() => {
        const filtered = transcript.events.filter((ev) => {
            if (filter === 'chat') {
                return ev.kind === 'user' || ev.kind === 'bot' || ev.kind === 'announce' || ev.kind === 'session';
            }
            if (filter === 'all') {
                return ev.kind !== 'debug';
            }
            return true;
        });
        return filtered.reverse();
    }, [transcript.events, filter]);

    const mutedColor = theme.colors.box.warning.text;
    const recognizingColor = theme.dark ? '#38BDF8' : '#00A3FF';

    const statusMeta = (() => {
        if (isConnecting) {
            return {
                label: t('voiceFloating.connecting'),
                dotColor: theme.colors.status.connecting,
                pulsing: true,
                barsMode: null as null | 'speaking' | 'thinking',
                barsColor: theme.colors.status.connecting,
            };
        }
        if (isError || isDisconnected) {
            return {
                label: t('voiceFloating.error'),
                dotColor: theme.colors.status.error,
                pulsing: false,
                barsMode: null as null | 'speaking' | 'thinking',
                barsColor: theme.colors.status.error,
            };
        }
        if (isMuted) {
            return {
                label: t('voiceFloating.muted'),
                dotColor: mutedColor,
                pulsing: false,
                barsMode: null as null | 'speaking' | 'thinking',
                barsColor: mutedColor,
            };
        }
        if (isSpeaking) {
            return {
                label: t('voiceFloating.speaking'),
                dotColor: theme.colors.status.connected,
                pulsing: false,
                barsMode: 'speaking' as const,
                barsColor: theme.colors.status.connected,
            };
        }
        if (isThinking) {
            return {
                label: t('voiceFloating.thinking'),
                dotColor: theme.colors.status.connecting,
                pulsing: true,
                barsMode: 'thinking' as const,
                barsColor: theme.colors.status.connecting,
            };
        }
        if (isRecognizing) {
            return {
                label: t('voiceFloating.recognizingStatus'),
                dotColor: recognizingColor,
                pulsing: true,
                barsMode: 'speaking' as const,
                barsColor: recognizingColor,
            };
        }
        if (isUserSpeaking) {
            return {
                label: t('voiceFloating.userSpeaking'),
                dotColor: theme.colors.status.connected,
                pulsing: true,
                barsMode: null as null | 'speaking' | 'thinking',
                barsColor: theme.colors.status.connected,
            };
        }
        return {
            label: t('voiceFloating.listening'),
            dotColor: theme.colors.status.connected,
            pulsing: false,
            barsMode: null as null | 'speaking' | 'thinking',
            barsColor: theme.colors.status.connected,
        };
    })();

    const filterLabel = (f: TimelineFilter) => {
        if (f === 'chat') return t('voiceFloating.filterChat');
        if (f === 'debug') return t('voiceFloating.filterDebug');
        return t('voiceFloating.filterAll');
    };

    const sessionReasonText = (reason: 'started' | 'switched' | 'focused') => {
        if (reason === 'started') return t('voiceFloating.sessionStarted');
        if (reason === 'switched') return t('voiceFloating.sessionSwitched');
        return t('voiceFloating.sessionFocused');
    };

    const boundSessionName = boundSession ? getSessionName(boundSession) : null;
    const viewingSessionId = getSessionIdFromPath(pathname);
    const isViewingBoundSession = !!effectiveSessionId && viewingSessionId === effectiveSessionId;

    const cardFill = !isDesktopFloating ? sheetFill(theme.colors.surface) : theme.colors.surfaceHigh;
    const controlFill = !isDesktopFloating ? sheetFill(theme.colors.surfaceHigh) : theme.colors.surfaceHigh;

    const renderTimelineItem = React.useCallback(({ item: ev }: { item: VoiceTimelineEvent }) => {
        if (ev.kind === 'session') {
            return (
                <View style={styles.sessionDivider}>
                    <View style={styles.sessionDividerLine} />
                    <Pressable
                        style={[styles.sessionDividerTag, { backgroundColor: cardFill }]}
                        onPress={() => handleJumpToSession(ev.sessionId)}
                    >
                        <Text style={styles.sessionDividerText} numberOfLines={1}>
                            {sessionReasonText(ev.reason)} · {ev.sessionName}
                        </Text>
                    </Pressable>
                    <View style={styles.sessionDividerLine} />
                </View>
            );
        }

        if (ev.kind === 'debug') {
            return (
                <View style={[styles.debugRow, { backgroundColor: cardFill }, ev.isError && styles.debugRowError]}>
                    <Text style={[styles.debugText, ev.isError && styles.debugTextError]}>
                        [{formatClock(ev.createdAt)}] {ev.text}
                    </Text>
                </View>
            );
        }

        if (ev.kind === 'user') {
            return (
                <View style={styles.userBlock}>
                    <View style={[styles.userBubble, ev.interim && styles.interimBubble]}>
                        <Text style={styles.userBubbleText}>{ev.text}</Text>
                    </View>
                    <Text style={styles.metaText}>
                        {t('voiceFloating.speakerYou')} · {formatClock(ev.createdAt)}
                        {ev.interim ? ` · ${t('voiceFloating.recognizing')}` : ''}
                    </Text>
                </View>
            );
        }

        if (ev.kind === 'bot') {
            return (
                <View style={styles.botBlock}>
                    <View style={[styles.botBubble, { backgroundColor: cardFill }, ev.interim && styles.interimBubble]}>
                        <Text style={styles.botBubbleText}>{ev.text}</Text>
                    </View>
                    <Text style={styles.metaText}>
                        {t('voiceFloating.speakerAssistant')} · {formatClock(ev.createdAt)}
                        {ev.latencyMs !== undefined ? ` · ${formatLatency(ev.latencyMs)}` : ''}
                    </Text>
                </View>
            );
        }

        if (ev.kind === 'announce') {
            const tagLabel = ev.announceKind === 'permission'
                ? t('voiceFloating.announcePermission')
                : t('voiceFloating.announceReady');
            return (
                <View style={styles.botBlock}>
                    <View style={styles.announceBubble}>
                        <View style={styles.announceTagRow}>
                            <View style={styles.announceBadge}>
                                <Text style={styles.announceBadgeText}>{tagLabel}</Text>
                            </View>
                            {ev.chunks && ev.chunks > 1 ? (
                                <Text style={styles.announceChunksText}>
                                    {t('voiceFloating.announceChunks', { count: ev.chunks })}
                                </Text>
                            ) : null}
                        </View>
                        <Text style={styles.botBubbleText}>{ev.text}</Text>
                    </View>
                    <Text style={styles.metaText}>
                        {t('voiceFloating.speakerApp')}
                        {ev.sessionName ? ` · ${ev.sessionName}` : ''} · {formatClock(ev.createdAt)}
                    </Text>
                </View>
            );
        }

        // ev.kind === 'tool' — hide empty args summary & empty args block completely!
        const isOpen = !!expandedTools[ev.id];
        const summary = summarizeToolCall(ev.toolName, ev.args);
        const showArgs = hasNonEmptyArgs(ev.args);
        return (
            <View style={[styles.toolCard, { backgroundColor: cardFill }]}>
                <Pressable
                    style={({ pressed }) => [styles.toolHead, pressed && styles.toolHeadPressed]}
                    onPress={() => toggleToolCard(ev.id)}
                >
                    <View style={styles.toolIcon}>
                        <Ionicons name="flash-outline" size={13} color={theme.colors.textLink} />
                    </View>
                    <View style={styles.toolMain}>
                        <Text style={styles.toolName} numberOfLines={1}>{ev.toolName}</Text>
                        {summary ? (
                            <Text style={styles.toolSummary} numberOfLines={1}>{summary}</Text>
                        ) : null}
                    </View>
                    <View style={styles.toolRight}>
                        {ev.status === 'running' ? (
                            <ActivityIndicator size="small" color={theme.colors.textLink} style={{ transform: [{ scale: 0.7 }] }} />
                        ) : ev.status === 'error' ? (
                            <Ionicons name="close-circle" size={14} color={theme.colors.status.error} />
                        ) : (
                            <Ionicons name="checkmark-circle" size={14} color={theme.colors.status.connected} />
                        )}
                        {ev.durationMs !== undefined ? (
                            <Text style={styles.toolDuration}>{ev.durationMs}ms</Text>
                        ) : null}
                        <Ionicons
                            name={isOpen ? 'chevron-down' : 'chevron-forward'}
                            size={14}
                            color={theme.colors.textSecondary}
                        />
                    </View>
                </Pressable>

                {isOpen ? (
                    <View style={styles.toolBody}>
                        <View style={styles.kvBlock}>
                            <Text style={styles.kvLabel}>{t('voiceFloating.toolSession')}</Text>
                            <View style={styles.kvBox}>
                                <Text style={styles.kvCode} selectable>
                                    {ev.sessionName || t('voiceFloating.noBoundSession')}
                                </Text>
                            </View>
                        </View>
                        {showArgs ? (
                            <View style={styles.kvBlock}>
                                <Text style={styles.kvLabel}>{t('voiceFloating.toolArgs')}</Text>
                                <View style={styles.kvBox}>
                                    <Text style={styles.kvCode} selectable>{safePrettyJson(ev.args)}</Text>
                                </View>
                            </View>
                        ) : null}
                        <View style={styles.kvBlock}>
                            <Text style={styles.kvLabel}>{t('voiceFloating.toolResult')}</Text>
                            <View style={styles.kvBox}>
                                <Text style={styles.kvCode} selectable>
                                    {ev.result ?? (ev.status === 'running' ? t('voiceFloating.toolRunning') : '')}
                                </Text>
                            </View>
                        </View>
                    </View>
                ) : null}
            </View>
        );
    }, [cardFill, expandedTools, handleJumpToSession, theme.colors.status.connected, theme.colors.status.error, theme.colors.textLink, theme.colors.textSecondary, toggleToolCard]);

    const keyExtractor = React.useCallback((item: VoiceTimelineEvent) => item.id, []);

    const renderPanelHeader = (draggableOnDesktop: boolean) => {
        const headerStyle = draggableOnDesktop ? styles.panelHeader : styles.panelHeaderSheet;
        const webHeaderProps = draggableOnDesktop && Platform.OS === 'web'
            ? ({ onPointerDown: startDesktopDrag, style: [headerStyle, { cursor: 'grab' } as any] } as any)
            : { style: headerStyle };
        return (
            <View {...webHeaderProps}>
                <View style={styles.panelTitleCol}>
                    <View style={styles.panelStatusLine}>
                        <StatusDot
                            color={statusMeta.dotColor}
                            isPulsing={statusMeta.pulsing}
                            size={draggableOnDesktop ? 8 : 9}
                        />
                        <Text
                            style={draggableOnDesktop ? styles.panelTitle : styles.panelTitleSheet}
                            numberOfLines={1}
                        >
                            {statusMeta.label}
                        </Text>
                        {statusMeta.barsMode ? (
                            <VoiceBars
                                isActive
                                color={statusMeta.barsColor}
                                size="small"
                                mode={statusMeta.barsMode}
                            />
                        ) : null}
                    </View>

                    {boundSessionName ? (
                        <Pressable
                            {...(Platform.OS === 'web' ? ({ dataSet: { noDrag: 'true' } } as any) : {})}
                            style={({ pressed }) => [
                                styles.boundPill,
                                { backgroundColor: controlFill },
                                pressed && !isViewingBoundSession && styles.boundPillPressed,
                            ]}
                            disabled={isViewingBoundSession}
                            onPress={() => handleJumpToSession(effectiveSessionId)}
                        >
                            <Ionicons name="mic-outline" size={12} color={theme.colors.textSecondary} />
                            <Text style={styles.boundPillText} numberOfLines={1}>
                                {boundSessionName}
                            </Text>
                            {isViewingBoundSession ? (
                                <Text
                                    style={[styles.boundHereText, Platform.OS === 'web' && ({ whiteSpace: 'nowrap' } as any)]}
                                    numberOfLines={1}
                                >
                                    {t('voiceFloating.currentScreen')}
                                </Text>
                            ) : (
                                <View style={styles.boundJumpWrap}>
                                    <Text
                                        style={[styles.boundJumpText, Platform.OS === 'web' && ({ whiteSpace: 'nowrap' } as any)]}
                                        numberOfLines={1}
                                    >
                                        {t('voiceFloating.openSession')}
                                    </Text>
                                    <Ionicons name="chevron-forward" size={12} color={theme.colors.textLink} />
                                </View>
                            )}
                        </Pressable>
                    ) : null}
                </View>

                <View
                    style={styles.headerRight}
                    {...(Platform.OS === 'web' ? ({ dataSet: { noDrag: 'true' } } as any) : {})}
                >
                    <Pressable
                        onPress={() => setFilterMenuOpen((v) => !v)}
                        hitSlop={4}
                        style={({ pressed }) => [
                            styles.filterPillBtn,
                            { backgroundColor: controlFill },
                            pressed && styles.actionButtonPressed,
                        ]}
                    >
                        <Text style={styles.filterPillText}>{filterLabel(filter)}</Text>
                        <Ionicons
                            name={filterMenuOpen ? 'chevron-up' : 'chevron-down'}
                            size={12}
                            color={theme.colors.textSecondary}
                        />
                    </Pressable>

                    <Pressable
                        onPress={isDisconnected ? handleDismissDisconnected : minimizePanel}
                        hitSlop={8}
                        style={({ pressed }) => [
                            styles.minimizeBtn,
                            { backgroundColor: controlFill },
                            pressed && styles.actionButtonPressed,
                        ]}
                        accessibilityLabel={t('common.cancel')}
                    >
                        <Ionicons
                            name={isDisconnected ? 'close' : 'chevron-down'}
                            size={17}
                            color={theme.colors.textSecondary}
                        />
                    </Pressable>
                </View>

                {filterMenuOpen ? (
                    <View
                        style={styles.filterMenu}
                        {...(Platform.OS === 'web' ? ({ dataSet: { noDrag: 'true' } } as any) : {})}
                    >
                        {(['all', 'chat', 'debug'] as const).map((k) => {
                            const active = filter === k;
                            return (
                                <Pressable
                                    key={k}
                                    onPress={() => {
                                        setFilter(k);
                                        setFilterMenuOpen(false);
                                    }}
                                    style={({ pressed }) => [
                                        styles.filterMenuItem,
                                        pressed && styles.filterMenuItemPressed,
                                    ]}
                                >
                                    <Text style={[styles.filterMenuText, active && styles.filterMenuTextActive]}>
                                        {filterLabel(k)}
                                    </Text>
                                    {active ? (
                                        <Ionicons name="checkmark" size={14} color={theme.colors.textLink} />
                                    ) : null}
                                </Pressable>
                            );
                        })}
                    </View>
                ) : null}
            </View>
        );
    };

    const renderPanelFooter = (bottomPadding: number, isSheet: boolean) => {
        const btnStyle = isSheet ? styles.actionButtonSheet : styles.actionButton;
        const txtStyle = isSheet ? styles.actionTextSheet : styles.actionText;
        const neutralFill = isSheet ? sheetFill(theme.colors.surface) : theme.colors.surfaceHigh;
        const iconSize = isSheet ? 18 : 16;
        return (
            <View
                style={[
                    isSheet ? styles.footerSheet : styles.footer,
                    { paddingBottom: Math.max(isSheet ? 12 : 10, bottomPadding) },
                ]}
            >
                {isConnected || isConnecting ? (
                    <>
                        <Pressable
                            onPress={handleMuteToggle}
                            disabled={!isConnected}
                            style={({ pressed }) => [
                                btnStyle,
                                isMuted ? styles.actionButtonPrimary : { backgroundColor: neutralFill },
                                !isConnected && styles.actionButtonDisabled,
                                pressed && isConnected && styles.actionButtonPressed,
                            ]}
                        >
                            <Ionicons
                                name={isMuted ? 'mic-off' : 'mic'}
                                size={iconSize}
                                color={isMuted ? theme.colors.button.primary.tint : theme.colors.text}
                            />
                            <Text
                                style={[
                                    txtStyle,
                                    isMuted && { color: theme.colors.button.primary.tint },
                                ]}
                            >
                                {isMuted ? t('voiceFloating.unmute') : t('voiceFloating.mute')}
                            </Text>
                        </Pressable>

                        <Pressable
                            onPress={handleEndCall}
                            style={({ pressed }) => [
                                btnStyle,
                                styles.actionButtonEndSolid,
                                pressed && styles.actionButtonPressed,
                            ]}
                        >
                            <Ionicons
                                name="close-circle-outline"
                                size={iconSize}
                                color="#FFFFFF"
                            />
                            <Text style={[txtStyle, styles.actionTextLight]}>
                                {t('voiceFloating.endCall')}
                            </Text>
                        </Pressable>
                    </>
                ) : (
                    <>
                        {effectiveSessionId ? (
                            <Pressable
                                onPress={handleReconnect}
                                style={({ pressed }) => [
                                    btnStyle,
                                    styles.actionButtonPrimary,
                                    pressed && styles.actionButtonPressed,
                                ]}
                            >
                                <Ionicons name="refresh" size={iconSize} color={theme.colors.button.primary.tint} />
                                <Text style={[txtStyle, { color: theme.colors.button.primary.tint }]}>
                                    {t('voiceFloating.reconnect')}
                                </Text>
                            </Pressable>
                        ) : null}

                        <Pressable
                            onPress={handleDismissDisconnected}
                            style={({ pressed }) => [
                                btnStyle,
                                { backgroundColor: neutralFill },
                                pressed && styles.actionButtonPressed,
                            ]}
                        >
                            <Text style={txtStyle}>{t('voiceFloating.close')}</Text>
                        </Pressable>
                    </>
                )}
            </View>
        );
    };

    const emptyComponent = (
        <View style={styles.emptyBox}>
            <Ionicons name="chatbubble-ellipses-outline" size={26} color={theme.colors.textSecondary} />
            <Text style={styles.emptyText}>{t('voiceFloating.emptyTimeline')}</Text>
        </View>
    );

    return (
        <>
            {/* Desktop draggable/resizable floating window (NO backdrop) */}
            {showDesktopWindow ? (
                <View style={styles.overlay} pointerEvents="box-none">
                    <View
                        ref={deskWinRef}
                        pointerEvents={isDesktopClosing ? 'none' : 'auto'}
                        style={[
                            styles.deskWindow,
                            {
                                left: deskFrame.x,
                                top: deskFrame.y,
                                width: deskFrame.w,
                                height: deskFrame.h,
                            },
                        ]}
                    >
                            {renderPanelHeader(true)}

                            {/* Desktop web uses a real flex-direction: column-reverse scroll container so
                                newest messages anchor at the bottom with native mouse-wheel direction. */}
                            <View
                                style={[
                                    styles.timeline,
                                    visibleEventsReversed.length === 0
                                        ? styles.timelineEmptyContent
                                        : styles.deskTimelineContent,
                                    { overflowY: 'auto', flexDirection: 'column-reverse' } as any,
                                ]}
                                onTouchStart={() => {
                                    if (filterMenuOpen) setFilterMenuOpen(false);
                                }}
                                {...({ onPointerDown: () => { if (filterMenuOpen) setFilterMenuOpen(false); } } as any)}
                            >
                                {visibleEventsReversed.length === 0
                                    ? emptyComponent
                                    : visibleEventsReversed.map((ev) => (
                                        <React.Fragment key={ev.id}>
                                            {renderTimelineItem({ item: ev })}
                                        </React.Fragment>
                                    ))}
                            </View>

                            {renderPanelFooter(10, false)}

                            {/* 8-direction desktop resize handles */}
                            {Platform.OS === 'web' ? (
                                <>
                                    <View {...({ onPointerDown: startDesktopResize('n'), style: [styles.resizeN, { cursor: RESIZE_CURSORS.n } as any] } as any)} />
                                    <View {...({ onPointerDown: startDesktopResize('s'), style: [styles.resizeS, { cursor: RESIZE_CURSORS.s } as any] } as any)} />
                                    <View {...({ onPointerDown: startDesktopResize('w'), style: [styles.resizeW, { cursor: RESIZE_CURSORS.w } as any] } as any)} />
                                    <View {...({ onPointerDown: startDesktopResize('e'), style: [styles.resizeE, { cursor: RESIZE_CURSORS.e } as any] } as any)} />
                                    <View {...({ onPointerDown: startDesktopResize('nw'), style: [styles.resizeNW, { cursor: RESIZE_CURSORS.nw } as any] } as any)} />
                                    <View {...({ onPointerDown: startDesktopResize('ne'), style: [styles.resizeNE, { cursor: RESIZE_CURSORS.ne } as any] } as any)} />
                                    <View {...({ onPointerDown: startDesktopResize('sw'), style: [styles.resizeSW, { cursor: RESIZE_CURSORS.sw } as any] } as any)} />
                                    <View {...({ onPointerDown: startDesktopResize('se'), style: [styles.resizeSE, { cursor: RESIZE_CURSORS.se } as any] } as any)} />
                                </>
                            ) : null}
                    </View>
                </View>
            ) : null}

            {/* Mobile Expanded Sheet: reuses global AppBottomSheet (same as MachineSwitcherSheet) */}
            {!isDesktopFloating ? (
                <AppBottomSheet
                    ref={sheetRef}
                    snapPoints={['76%']}
                    enableDynamicSizing={false}
                    onDismiss={handleSheetDismiss}
                >
                    <View style={styles.sheetContainer}>
                        {renderPanelHeader(false)}

                        <BottomSheetFlatList
                            data={visibleEventsReversed}
                            keyExtractor={keyExtractor}
                            renderItem={renderTimelineItem}
                            inverted
                            style={styles.timeline}
                            contentContainerStyle={
                                visibleEventsReversed.length === 0
                                    ? styles.timelineEmptyContent
                                    : styles.timelineContent
                            }
                            ListEmptyComponent={emptyComponent}
                            showsVerticalScrollIndicator={false}
                            keyboardShouldPersistTaps="handled"
                        />

                        {renderPanelFooter(sheetSafeAreaBottom(insets.bottom), true)}
                    </View>
                </AppBottomSheet>
            ) : null}
        </>
    );
}

const monoFont = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

const styles = StyleSheet.create((theme) => ({
    overlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 9997,
        overflow: 'hidden',
    },
    deskWindow: {
        position: 'absolute',
        borderRadius: 16,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        overflow: 'hidden',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 10 },
        shadowOpacity: theme.dark ? 0.45 : 0.18,
        shadowRadius: 24,
        elevation: 18,
    },
    sheetContainer: {
        flex: 1,
    },
    panelHeader: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        paddingHorizontal: 14,
        paddingTop: 10,
        paddingBottom: 10,
        gap: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
        zIndex: 20,
    },
    panelHeaderSheet: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        paddingHorizontal: 18,
        paddingTop: 2,
        paddingBottom: 12,
        gap: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
        zIndex: 20,
    },
    panelTitleCol: {
        flex: 1,
        minWidth: 0,
        gap: 5,
    },
    panelStatusLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
    },
    panelTitle: {
        flexShrink: 1,
        fontSize: 14.5,
        fontWeight: '700',
        color: theme.colors.text,
    },
    panelTitleSheet: {
        flexShrink: 1,
        fontSize: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    boundPill: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        maxWidth: '100%',
    },
    boundPillPressed: {
        opacity: 0.72,
    },
    boundPillText: {
        flexShrink: 1,
        minWidth: 0,
        fontSize: 11.5,
        fontWeight: '600',
        color: theme.colors.text,
    },
    boundHereText: {
        flexShrink: 0,
        fontSize: 11,
        color: theme.colors.textSecondary,
    },
    boundJumpWrap: {
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 1,
    },
    boundJumpText: {
        flexShrink: 0,
        fontSize: 11,
        fontWeight: '600',
        color: theme.colors.textLink,
    },
    headerRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    filterPillBtn: {
        height: 28,
        paddingHorizontal: 10,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    filterPillText: {
        fontSize: 11.5,
        fontWeight: '600',
        color: theme.colors.text,
    },
    filterMenu: {
        position: 'absolute',
        top: 44,
        right: 48,
        width: 128,
        borderRadius: 12,
        padding: 4,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: theme.dark ? 0.45 : 0.16,
        shadowRadius: 14,
        elevation: 16,
        zIndex: 40,
    },
    filterMenuItem: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
    },
    filterMenuItemPressed: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    filterMenuText: {
        fontSize: 12.5,
        fontWeight: '500',
        color: theme.colors.text,
    },
    filterMenuTextActive: {
        color: theme.colors.textLink,
        fontWeight: '600',
    },
    minimizeBtn: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    timeline: {
        flex: 1,
    },
    timelineContent: {
        paddingHorizontal: 13,
        paddingTop: 12,
        paddingBottom: 14,
        gap: 10,
    },
    deskTimelineContent: {
        paddingHorizontal: 13,
        paddingTop: 12,
        paddingBottom: 14,
        gap: 10,
    },
    timelineEmptyContent: {
        flexGrow: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 20,
    },
    emptyBox: {
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
    },
    emptyText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        textAlign: 'center',
    },
    sessionDivider: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        marginVertical: 2,
    },
    sessionDividerLine: {
        flex: 1,
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
    },
    sessionDividerTag: {
        maxWidth: '82%',
        paddingHorizontal: 10,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    sessionDividerText: {
        fontSize: 11,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    userBlock: {
        alignSelf: 'flex-end',
        alignItems: 'flex-end',
        maxWidth: '84%',
        gap: 3,
    },
    userBubble: {
        backgroundColor: theme.dark ? theme.colors.textLink : theme.colors.button.primary.background,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        borderBottomLeftRadius: 16,
        borderBottomRightRadius: 4,
    },
    userBubbleText: {
        fontSize: 13.5,
        lineHeight: 19,
        color: '#ffffff',
    },
    botBlock: {
        alignSelf: 'flex-start',
        alignItems: 'flex-start',
        maxWidth: '88%',
        gap: 3,
    },
    botBubble: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        borderBottomRightRadius: 16,
        borderBottomLeftRadius: 4,
    },
    botBubbleText: {
        fontSize: 13.5,
        lineHeight: 19.5,
        color: theme.colors.text,
    },
    interimBubble: {
        opacity: 0.72,
    },
    announceBubble: {
        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.14)' : 'rgba(0, 122, 255, 0.08)',
        borderWidth: 1,
        borderColor: theme.dark ? 'rgba(10, 132, 255, 0.28)' : 'rgba(0, 122, 255, 0.2)',
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderTopLeftRadius: 16,
        borderTopRightRadius: 16,
        borderBottomRightRadius: 16,
        borderBottomLeftRadius: 4,
        gap: 5,
    },
    announceTagRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    announceBadge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 999,
        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.24)' : 'rgba(0, 122, 255, 0.14)',
    },
    announceBadgeText: {
        fontSize: 10,
        fontWeight: '600',
        color: theme.colors.textLink,
    },
    announceChunksText: {
        fontSize: 10,
        color: theme.colors.textSecondary,
    },
    metaText: {
        fontSize: 10.5,
        color: theme.colors.textSecondary,
        paddingHorizontal: 2,
    },
    toolCard: {
        width: '100%',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        borderRadius: 12,
        overflow: 'hidden',
    },
    toolHead: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 8,
    },
    toolHeadPressed: {
        opacity: 0.75,
    },
    toolIcon: {
        width: 24,
        height: 24,
        borderRadius: 7,
        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.18)' : 'rgba(0, 122, 255, 0.12)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    toolMain: {
        flex: 1,
    },
    toolName: {
        fontSize: 12,
        fontWeight: '600',
        fontFamily: monoFont,
        color: theme.colors.textLink,
    },
    toolSummary: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        marginTop: 1,
    },
    toolRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
    },
    toolDuration: {
        fontSize: 10.5,
        color: theme.colors.textSecondary,
        fontFamily: monoFont,
    },
    toolBody: {
        paddingHorizontal: 10,
        paddingBottom: 10,
        paddingTop: 2,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        gap: 8,
    },
    kvBlock: {
        gap: 3,
    },
    kvLabel: {
        fontSize: 10,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    kvBox: {
        backgroundColor: theme.colors.surface,
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        paddingHorizontal: 8,
        paddingVertical: 6,
    },
    kvCode: {
        fontSize: 11,
        lineHeight: 16,
        fontFamily: monoFont,
        color: theme.colors.text,
    },
    debugRow: {
        borderLeftWidth: 2,
        borderLeftColor: theme.colors.textLink,
        borderRadius: 4,
        paddingHorizontal: 8,
        paddingVertical: 5,
    },
    debugRowError: {
        borderLeftColor: theme.colors.status.error,
    },
    debugText: {
        fontSize: 10.5,
        lineHeight: 15,
        fontFamily: monoFont,
        color: theme.colors.textSecondary,
    },
    debugTextError: {
        color: theme.colors.status.error,
    },
    footer: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 14,
        paddingTop: 10,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    footerSheet: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 16,
        paddingTop: 10,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    actionButton: {
        flex: 1,
        height: 38,
        borderRadius: 11,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    },
    actionButtonSheet: {
        flex: 1,
        height: 44,
        borderRadius: 12,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    },
    actionButtonPrimary: {
        backgroundColor: theme.colors.button.primary.background,
    },
    actionButtonEndSolid: {
        backgroundColor: theme.colors.status.error,
    },
    actionTextLight: {
        color: '#FFFFFF',
    },
    actionTextSheet: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    actionButtonDisabled: {
        opacity: 0.4,
    },
    actionButtonPressed: {
        opacity: 0.72,
    },
    actionText: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
    },
    // 8-direction desktop resize handles
    resizeN: { position: 'absolute', top: 0, left: 12, right: 12, height: 6, zIndex: 30 },
    resizeS: { position: 'absolute', bottom: 0, left: 12, right: 12, height: 6, zIndex: 30 },
    resizeW: { position: 'absolute', left: 0, top: 12, bottom: 12, width: 6, zIndex: 30 },
    resizeE: { position: 'absolute', right: 0, top: 12, bottom: 12, width: 6, zIndex: 30 },
    resizeNW: { position: 'absolute', top: 0, left: 0, width: 14, height: 14, zIndex: 35 },
    resizeNE: { position: 'absolute', top: 0, right: 0, width: 14, height: 14, zIndex: 35 },
    resizeSW: { position: 'absolute', bottom: 0, left: 0, width: 14, height: 14, zIndex: 35 },
    resizeSE: { position: 'absolute', bottom: 0, right: 0, width: 14, height: 14, zIndex: 35 },
}));
