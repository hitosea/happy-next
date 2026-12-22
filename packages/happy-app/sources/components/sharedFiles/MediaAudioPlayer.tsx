import * as React from 'react';
import {
    ActivityIndicator,
    Platform,
    Pressable,
    Text,
    View,
    type GestureResponderEvent,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { formatMediaTime } from '@/utils/mediaTime';
import { setPlaybackAudioMode } from '@/utils/microphonePermissions';
import {
    openSharedAudioPlayback,
    primeSharedAudioPlayback,
    type SharedAudioBackendPlayer,
    type SharedAudioBackendStatus,
} from './sharedAudioBackend';

const THUMB_SIZE = 12;
const SEEK_HEIGHT = 28;
const LOAD_TIMEOUT_MS = 20_000;

function safeCall(fn: () => void) {
    try {
        fn();
    } catch {
        /* Player may already be released. */
    }
}

function DarkSeekBar({
    value,
    maximum,
    onSeek,
}: {
    value: number;
    maximum: number;
    onSeek: (seconds: number) => void;
}) {
    const [width, setWidth] = React.useState(0);
    const [dragValue, setDragValue] = React.useState<number | null>(null);
    const widthRef = React.useRef(0);
    const maxRef = React.useRef(maximum);
    const dragRef = React.useRef<number | null>(null);
    const onSeekRef = React.useRef(onSeek);
    widthRef.current = width;
    maxRef.current = maximum;
    onSeekRef.current = onSeek;

    const max = maximum > 0 ? maximum : 0;
    const displayValue = dragValue ?? value;
    const ratio = max > 0 ? Math.max(0, Math.min(1, displayValue / max)) : 0;

    const updateFromEvent = React.useCallback((event: GestureResponderEvent, commit: boolean) => {
        const total = maxRef.current;
        const trackWidth = widthRef.current;
        if (!total || !trackWidth) return;
        const rawX = event.nativeEvent.locationX;
        if (!Number.isFinite(rawX)) {
            const pending = dragRef.current;
            if (commit && pending !== null) {
                dragRef.current = null;
                setDragValue(null);
                onSeekRef.current(pending);
            }
            return;
        }
        const next = Math.max(0, Math.min(total, (rawX / trackWidth) * total));
        if (commit) {
            dragRef.current = null;
            setDragValue(null);
            onSeekRef.current(next);
        } else {
            dragRef.current = next;
            setDragValue(next);
        }
    }, []);

    const thumbLeft = width > 0
        ? Math.max(0, Math.min(width - THUMB_SIZE, ratio * width - THUMB_SIZE / 2))
        : 0;

    return (
        <View
            style={styles.seekHit}
            onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
            onStartShouldSetResponder={() => max > 0}
            onMoveShouldSetResponder={() => max > 0}
            onResponderGrant={(event) => updateFromEvent(event, false)}
            onResponderMove={(event) => updateFromEvent(event, false)}
            onResponderRelease={(event) => updateFromEvent(event, true)}
            onResponderTerminate={() => {
                dragRef.current = null;
                setDragValue(null);
            }}
            accessibilityRole="adjustable"
            accessibilityValue={{ min: 0, max: Math.round(max), now: Math.round(displayValue) }}
            accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
            onAccessibilityAction={(event) => {
                if (!max) return;
                const step = Math.max(1, max * 0.05);
                if (event.nativeEvent.actionName === 'increment') onSeek(Math.min(max, value + step));
                if (event.nativeEvent.actionName === 'decrement') onSeek(Math.max(0, value - step));
            }}
        >
            <View style={styles.seekTrack}>
                <View style={[styles.seekFill, { width: `${ratio * 100}%` }]} />
            </View>
            {max > 0 && width > 0 ? (
                <View pointerEvents="none" style={[styles.seekThumb, { left: thumbLeft }]} />
            ) : null}
        </View>
    );
}

/**
 * Centered audio playback surface matching the dark media viewer, backed by the shared audio
 * engine (expo-audio on native, persistent HTMLAudioElement on web).
 */
export function MediaAudioPlayer({
    uri,
    fileName,
    attempt,
    onError,
}: {
    uri: string;
    fileName: string;
    attempt: number;
    onError: () => void;
}) {
    const [loading, setLoading] = React.useState(true);
    const [playing, setPlaying] = React.useState(false);
    const [finished, setFinished] = React.useState(false);
    const [currentTime, setCurrentTime] = React.useState(0);
    const [duration, setDuration] = React.useState(0);

    const playerRef = React.useRef<SharedAudioBackendPlayer | null>(null);
    const onErrorRef = React.useRef(onError);
    onErrorRef.current = onError;

    React.useEffect(() => {
        let cancelled = false;
        let ready = false;
        let player: SharedAudioBackendPlayer | null = null;
        let startTimer: ReturnType<typeof setTimeout> | null = null;
        let pollTimer: ReturnType<typeof setInterval> | null = null;

        setLoading(true);
        setPlaying(false);
        setFinished(false);
        setCurrentTime(0);
        setDuration(0);

        const clearTimers = () => {
            if (startTimer) {
                clearTimeout(startTimer);
                startTimer = null;
            }
            if (pollTimer) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
        };

        const handleStatus = (status: SharedAudioBackendStatus) => {
            if (cancelled) return;
            if (status.failed) {
                clearTimers();
                setLoading(false);
                setPlaying(false);
                onErrorRef.current();
                return;
            }
            if (status.playing || status.loaded) {
                ready = true;
                if (startTimer) {
                    clearTimeout(startTimer);
                    startTimer = null;
                }
                setLoading(false);
            }
            if (status.duration > 0) setDuration(status.duration);
            if (status.finished) {
                setPlaying(false);
                setFinished(true);
                setCurrentTime(status.duration > 0 ? status.duration : status.currentTime);
                return;
            }
            setFinished(false);
            setPlaying(status.playing);
            setCurrentTime(status.currentTime);
        };

        void (async () => {
            if (Platform.OS !== 'web') {
                try {
                    await setPlaybackAudioMode();
                } catch {
                    /* Best effort; playback may still succeed. */
                }
            }
            if (cancelled) return;
            try {
                player = openSharedAudioPlayback(uri, handleStatus);
            } catch {
                if (!cancelled) onErrorRef.current();
                return;
            }
            playerRef.current = player;

            if (player.currentStatus() !== null) {
                pollTimer = setInterval(() => {
                    if (cancelled || !player) return;
                    const status = player.currentStatus();
                    if (status) handleStatus(status);
                }, 250);
            }

            startTimer = setTimeout(() => {
                if (!cancelled && !ready) {
                    setLoading(false);
                    onErrorRef.current();
                }
            }, LOAD_TIMEOUT_MS);

            // Auto-play on native to match video viewer; on web wait for user tap so browser
            // autoplay policy never triggers a spurious playback error.
            if (Platform.OS !== 'web') {
                try {
                    player.play();
                } catch {
                    clearTimers();
                    if (!cancelled) onErrorRef.current();
                }
            }
        })();

        return () => {
            cancelled = true;
            clearTimers();
            const current = player;
            player = null;
            if (playerRef.current === current) playerRef.current = null;
            if (current) {
                safeCall(() => current.pause());
                safeCall(() => current.remove());
            }
        };
    }, [uri, attempt]);

    const togglePlay = React.useCallback(() => {
        const player = playerRef.current;
        if (!player) return;
        primeSharedAudioPlayback();
        if (playing) {
            safeCall(() => player.pause());
            setPlaying(false);
            return;
        }
        if (finished || (duration > 0 && currentTime >= duration - 0.1)) {
            safeCall(() => player.seek(0));
            setCurrentTime(0);
            setFinished(false);
        }
        try {
            player.play();
            setPlaying(true);
        } catch {
            setPlaying(false);
            onErrorRef.current();
        }
    }, [playing, finished, duration, currentTime]);

    const handleSeek = React.useCallback((seconds: number) => {
        const player = playerRef.current;
        if (!player) return;
        const clamped = Math.max(0, duration > 0 ? Math.min(duration, seconds) : seconds);
        safeCall(() => player.seek(clamped));
        setCurrentTime(clamped);
        if (finished && clamped < duration - 0.1) setFinished(false);
    }, [duration, finished]);

    const accessibilityLabel = playing
        ? t('sharedFiles.pause', { name: fileName })
        : t('sharedFiles.play', { name: fileName });

    return (
        <View style={styles.root}>
            <View style={styles.card}>
                <View style={styles.badge}>
                    <Ionicons name="musical-notes" size={28} color="#fff" />
                </View>
                <Text style={styles.title} numberOfLines={2}>
                    {fileName}
                </Text>
                <View style={styles.controls}>
                    <Pressable
                        onPress={togglePlay}
                        disabled={loading}
                        accessibilityRole="button"
                        accessibilityLabel={accessibilityLabel}
                        style={({ pressed }) => [
                            styles.playButton,
                            pressed && styles.playButtonPressed,
                        ]}
                    >
                        {loading ? (
                            <ActivityIndicator size="small" color="#000" />
                        ) : (
                            <Ionicons
                                name={playing ? 'pause' : 'play'}
                                size={20}
                                color="#000"
                                style={!playing ? styles.playIcon : undefined}
                            />
                        )}
                    </Pressable>
                    <Text style={styles.time}>{formatMediaTime(currentTime)}</Text>
                    <DarkSeekBar value={currentTime} maximum={duration} onSeek={handleSeek} />
                    <Text style={styles.time}>{formatMediaTime(duration)}</Text>
                </View>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    root: {
        flex: 1,
        backgroundColor: '#000',
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 24,
    },
    card: {
        width: '100%',
        maxWidth: 420,
        alignItems: 'center',
        gap: 18,
    },
    badge: {
        width: 64,
        height: 64,
        borderRadius: 32,
        backgroundColor: 'rgba(255, 255, 255, 0.12)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    title: {
        ...Typography.default('semiBold'),
        color: '#fff',
        fontSize: 16,
        lineHeight: 22,
        textAlign: 'center',
    },
    controls: {
        width: '100%',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 12,
        borderRadius: 16,
        backgroundColor: 'rgba(255, 255, 255, 0.12)',
    },
    playButton: {
        width: 38,
        height: 38,
        borderRadius: 19,
        backgroundColor: '#fff',
        alignItems: 'center',
        justifyContent: 'center',
    },
    playButtonPressed: {
        opacity: 0.75,
    },
    playIcon: {
        marginLeft: 2,
    },
    time: {
        ...Typography.default(),
        fontSize: 12,
        lineHeight: 16,
        color: 'rgba(255, 255, 255, 0.78)',
        fontVariant: ['tabular-nums'],
        minWidth: 36,
        textAlign: 'center',
    },
    seekHit: {
        flex: 1,
        height: SEEK_HEIGHT,
        justifyContent: 'center',
        marginHorizontal: 2,
    },
    seekTrack: {
        height: 4,
        borderRadius: 2,
        backgroundColor: 'rgba(255, 255, 255, 0.24)',
        overflow: 'hidden',
    },
    seekFill: {
        height: 4,
        borderRadius: 2,
        backgroundColor: '#fff',
    },
    seekThumb: {
        position: 'absolute',
        width: THUMB_SIZE,
        height: THUMB_SIZE,
        borderRadius: THUMB_SIZE / 2,
        backgroundColor: '#fff',
        top: (SEEK_HEIGHT - THUMB_SIZE) / 2,
    },
});
