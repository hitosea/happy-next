import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
    cancelAnimation,
    interpolate,
    runOnJS,
    useAnimatedStyle,
    useSharedValue,
    withSpring,
    withTiming,
} from 'react-native-reanimated';
import type { SharedFile } from 'happy-wire';
import { Typography } from '@/constants/Typography';
import { FilePreviewLoadError } from '@/components/FilePreview/loadFilePreview';
import type { DownloadProgress } from '@/components/FilePreview/downloadFile';
import { MediaVideoPlayer } from '@/components/sharedFiles/MediaVideoPlayer';
import { stopSharedAudioPlayback } from '@/components/sharedFiles/sharedAudioPlayback';
import { decodeSharedFileParam } from '@/components/sharedFiles/sharedMediaRoute';
import { useSharedFileSave } from '@/components/sharedFiles/useSharedFileSave';
import { loadSharedFileMedia, peekSharedFileMediaUri } from '@/sync/sharedFiles';
import { t } from '@/text';

type LoadError = 'load' | 'too_large' | 'denied';

const DISMISS_THRESHOLD = 130;
const SNAP_SPRING = { damping: 28, stiffness: 260, mass: 1 };
// Sit above the video's own bottom control strip so the two never cover each other.
const SAVE_BUTTON_ABOVE_CONTROLS = 72;
const CONTROLS_AUTO_HIDE_MS = 3000;

function loadErrorText(error: LoadError): string {
    if (error === 'too_large') return t('files.preview.downloadTooLarge');
    if (error === 'denied') return t('files.preview.denied');
    return t('sharedFiles.loadFailed');
}

function SharedMediaScreen({ sessionId, file }: { sessionId: string; file: SharedFile }) {
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const [uri, setUri] = React.useState<string | null>(() => peekSharedFileMediaUri(sessionId, file));
    const [progress, setProgress] = React.useState<DownloadProgress | null>(null);
    const [loadError, setLoadError] = React.useState<LoadError | null>(null);
    const [playError, setPlayError] = React.useState(false);
    const [attempt, setAttempt] = React.useState(0);
    const [controlsVisible, setControlsVisible] = React.useState(true);
    const [playing, setPlaying] = React.useState(false);
    const save = useSharedFileSave(sessionId, file);

    const dismissY = useSharedValue(0);
    const dismissProgress = useSharedValue(0);
    const footerOpacity = useSharedValue(1);
    const close = React.useCallback(() => router.back(), [router]);
    const toggleControls = React.useCallback(() => setControlsVisible((visible) => !visible), []);
    const handlePlaybackState = React.useCallback((nextPlaying: boolean) => {
        setPlaying(nextPlaying);
        if (!nextPlaying) setControlsVisible(true);
    }, []);

    React.useEffect(() => {
        stopSharedAudioPlayback();
    }, []);

    React.useEffect(() => {
        footerOpacity.value = withTiming(controlsVisible ? 1 : 0, { duration: 160 });
    }, [controlsVisible, footerOpacity]);

    React.useEffect(() => {
        if (loadError || playError || !uri) setControlsVisible(true);
    }, [loadError, playError, uri]);

    React.useEffect(() => {
        if (!playing || !controlsVisible || !uri || loadError || playError) return;
        const timer = setTimeout(() => setControlsVisible(false), CONTROLS_AUTO_HIDE_MS);
        return () => clearTimeout(timer);
    }, [playing, controlsVisible, uri, loadError, playError]);

    React.useEffect(() => {
        if (uri || loadError) return;
        const cached = peekSharedFileMediaUri(sessionId, file);
        if (cached) {
            setUri(cached);
            return;
        }
        const controller = new AbortController();
        setProgress({ received: 0, total: null });
        setPlayError(false);
        loadSharedFileMedia(sessionId, file, controller.signal, (value) => {
            if (!controller.signal.aborted) setProgress(value);
        })
            .then((result) => {
                if (controller.signal.aborted) return;
                setProgress(null);
                setUri(result);
            })
            .catch((error: unknown) => {
                if (controller.signal.aborted) return;
                setProgress(null);
                const code = error instanceof FilePreviewLoadError ? error.code : null;
                setLoadError(code === 'too_large' ? 'too_large' : code === 'denied' ? 'denied' : 'load');
            });
        return () => controller.abort();
    }, [sessionId, file, loadError, attempt]);

    const handlePlaybackError = React.useCallback(() => {
        setPlaying(false);
        setPlayError(true);
    }, []);
    const retry = React.useCallback(() => {
        setPlaying(false);
        if (loadError) {
            setLoadError(null);
            setAttempt((value) => value + 1);
            return;
        }
        setUri(peekSharedFileMediaUri(sessionId, file));
        setPlayError(false);
        setAttempt((value) => value + 1);
    }, [loadError, sessionId, file]);

    const panGesture = React.useMemo(
        () =>
            Gesture.Pan()
                .maxPointers(1)
                .enabled(Platform.OS !== 'web')
                .activeOffsetY([-10, 10])
                .failOffsetX([-20, 20])
                .onStart(() => {
                    'worklet';
                    cancelAnimation(dismissY);
                    cancelAnimation(dismissProgress);
                })
                .onUpdate((event) => {
                    'worklet';
                    dismissY.value = event.translationY;
                    dismissProgress.value = Math.min(
                        Math.abs(event.translationY) / DISMISS_THRESHOLD,
                        1,
                    );
                })
                .onEnd((event) => {
                    'worklet';
                    const distance = Math.abs(event.translationY);
                    if (
                        distance > DISMISS_THRESHOLD ||
                        (distance > 40 && Math.abs(event.velocityY) > 900)
                    ) {
                        runOnJS(close)();
                        return;
                    }
                    dismissY.value = withSpring(0, SNAP_SPRING);
                    dismissProgress.value = withSpring(0, SNAP_SPRING);
                }),
        [close, dismissProgress, dismissY],
    );

    const backdropStyle = useAnimatedStyle(() => ({
        opacity: interpolate(dismissProgress.value, [0, 1], [0.95, 0]),
    }));
    const surfaceStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: dismissY.value }],
    }));
    const footerStyle = useAnimatedStyle(() => ({
        opacity: footerOpacity.value * interpolate(dismissProgress.value, [0, 1], [1, 0]),
    }));

    const loadPercent =
        progress?.total && progress.total > 0
            ? Math.min(100, Math.floor((progress.received / progress.total) * 100))
            : null;
    const savePercent =
        save.progress?.total && save.progress.total > 0
            ? Math.min(100, Math.floor((save.progress.received / save.progress.total) * 100))
            : null;
    const saveLabel = save.downloading
        ? savePercent === null
            ? `${t('common.save')}…`
            : `${t('common.save')} ${savePercent}%`
        : t('common.save');

    let content: React.ReactNode;
    if (loadError) {
        content = (
            <View style={styles.center}>
                <Ionicons name="alert-circle-outline" size={42} color="rgba(255,255,255,0.75)" />
                <Text style={styles.errorTitle}>{loadErrorText(loadError)}</Text>
                <Pressable style={styles.actionButton} onPress={retry} accessibilityRole="button">
                    <Ionicons name="refresh-outline" size={18} color="#fff" />
                    <Text style={styles.actionText}>{t('files.preview.retry')}</Text>
                </Pressable>
            </View>
        );
    } else if (playError) {
        content = (
            <View style={styles.center}>
                <Ionicons name="alert-circle-outline" size={42} color="rgba(255,255,255,0.75)" />
                <Text style={styles.errorTitle}>{t('sharedFiles.playbackFailed')}</Text>
                <Pressable style={styles.actionButton} onPress={retry} accessibilityRole="button">
                    <Ionicons name="refresh-outline" size={18} color="#fff" />
                    <Text style={styles.actionText}>{t('files.preview.retry')}</Text>
                </Pressable>
            </View>
        );
    } else if (!uri) {
        content = (
            <View style={styles.center}>
                <ActivityIndicator color="#fff" />
                <Text style={styles.loadingTitle} numberOfLines={2}>{file.name}</Text>
                <Text style={styles.loadingSubtitle}>
                    {loadPercent === null
                        ? t('sharedFiles.loading')
                        : `${t('sharedFiles.loading')} ${loadPercent}%`}
                </Text>
                <View style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: `${loadPercent ?? 0}%` }]} />
                </View>
            </View>
        );
    } else {
        content = (
            <MediaVideoPlayer
                uri={uri}
                attempt={attempt}
                onError={handlePlaybackError}
                onTap={toggleControls}
                onPlaybackState={handlePlaybackState}
            />
        );
    }

    return (
        <View style={styles.root}>
            <StatusBar style="light" />
            <Animated.View pointerEvents="none" style={[styles.backdrop, backdropStyle]} />
            <GestureDetector gesture={panGesture}>
                <Animated.View
                    style={[styles.surface, { paddingBottom: insets.bottom }, surfaceStyle]}
                >
                    {content}
                </Animated.View>
            </GestureDetector>
            {Platform.OS === 'web' ? (
                <Pressable
                    onPress={close}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.back')}
                    style={[styles.webClose, { top: insets.top + 16 }]}
                >
                    <Ionicons name="close" size={26} color="#fff" />
                </Pressable>
            ) : null}
            <Animated.View
                pointerEvents={controlsVisible ? 'box-none' : 'none'}
                style={[
                    styles.footer,
                    { paddingBottom: insets.bottom + SAVE_BUTTON_ABOVE_CONTROLS },
                    footerStyle,
                ]}
            >
                <Pressable
                    onPress={() => save.start()}
                    disabled={save.downloading}
                    accessibilityRole="button"
                    accessibilityLabel={t('sharedFiles.save', { name: file.name })}
                    style={styles.saveButton}
                >
                    {save.downloading ? (
                        <ActivityIndicator size="small" color="#fff" />
                    ) : (
                        <Ionicons name="download-outline" size={18} color="#fff" />
                    )}
                    <Text style={styles.saveButtonText}>{saveLabel}</Text>
                </Pressable>
            </Animated.View>
        </View>
    );
}

export default React.memo(function SharedMediaRoute() {
    const { id, file: encoded } = useLocalSearchParams<{ id: string; file?: string }>();
    const router = useRouter();
    const file = React.useMemo(() => decodeSharedFileParam(encoded), [encoded]);
    if (!id || !file) {
        return (
            <View style={[styles.root, styles.invalid]}>
                <StatusBar style="light" />
                <Text style={styles.errorTitle}>{t('files.preview.unavailable')}</Text>
                <Pressable style={styles.actionButton} onPress={() => router.back()} accessibilityRole="button">
                    <Text style={styles.actionText}>{t('common.back')}</Text>
                </Pressable>
            </View>
        );
    }
    return <SharedMediaScreen sessionId={id} file={file} />;
});

const styles = StyleSheet.create({
    root: {
        flex: 1,
        backgroundColor: 'transparent',
    },
    invalid: {
        backgroundColor: '#000',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
        gap: 14,
    },
    backdrop: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: '#000',
    },
    surface: {
        flex: 1,
    },
    webClose: {
        position: 'absolute',
        right: 16,
        zIndex: 10,
        width: 44,
        height: 44,
        borderRadius: 22,
        backgroundColor: 'rgba(255, 255, 255, 0.2)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    center: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
        gap: 14,
    },
    loadingTitle: {
        color: '#fff',
        fontSize: 15,
        fontWeight: '600',
        textAlign: 'center',
    },
    loadingSubtitle: {
        color: 'rgba(255,255,255,0.7)',
        fontSize: 13,
    },
    progressTrack: {
        width: '100%',
        maxWidth: 280,
        height: 3,
        borderRadius: 2,
        backgroundColor: 'rgba(255,255,255,0.2)',
        overflow: 'hidden',
    },
    progressFill: {
        height: 3,
        backgroundColor: '#fff',
    },
    errorTitle: {
        color: '#fff',
        fontSize: 15,
        textAlign: 'center',
        lineHeight: 21,
    },
    actionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 40,
        paddingHorizontal: 16,
        borderRadius: 20,
        backgroundColor: 'rgba(255,255,255,0.16)',
    },
    actionText: {
        ...Typography.default('semiBold'),
        color: '#fff',
        fontSize: 14,
    },
    footer: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 10,
        alignItems: 'center',
    },
    saveButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        minWidth: 118,
        minHeight: 40,
        paddingHorizontal: 16,
        borderRadius: 20,
        backgroundColor: 'rgba(255,255,255,0.16)',
    },
    saveButtonText: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        color: '#fff',
        fontVariant: ['tabular-nums'],
    },
});
