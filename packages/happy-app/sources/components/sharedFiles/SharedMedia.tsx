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
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { SharedFile } from 'happy-wire';
import type { DownloadProgress } from '@/components/FilePreview/downloadFile';
import { Typography } from '@/constants/Typography';
import { FileIcon } from '@/components/FileIcon';
import { formatFileSize } from '@/components/FileAttachments';
import { t } from '@/text';
import { formatMediaTime } from '@/utils/mediaTime';
import { useSharedAudioPlayer } from './sharedAudioPlayback';
import { encodeSharedFileParam } from './sharedMediaRoute';
import { useSharedFileSave } from './useSharedFileSave';

type SharedMediaVariant = 'card' | 'row';

type SaveState = ReturnType<typeof useSharedFileSave>;

const THUMB_SIZE = 10;
const SEEK_HEIGHT = 22;
const AUDIO_ACCENT = '#7C3AED';
const VIDEO_ACCENT = '#D33682';

function progressPercent(progress: DownloadProgress | null): number | null {
    return progress?.total && progress.total > 0
        ? Math.min(100, Math.floor((progress.received / progress.total) * 100))
        : null;
}

function ProgressLine({ label, percent }: { label: string; percent: number | null }) {
    const { theme } = useUnistyles();
    return (
        <>
            <Text style={[styles.subtitle, styles.loadingText]} numberOfLines={1}>
                {percent === null ? label : `${label} ${percent}%`}
            </Text>
            <View style={[styles.loadingTrack, { backgroundColor: theme.colors.textSecondary + '33' }]}>
                <View
                    style={[
                        styles.loadingFill,
                        {
                            width: `${percent ?? 0}%`,
                            backgroundColor: theme.colors.textLink,
                        },
                    ]}
                />
            </View>
        </>
    );
}

function SaveButton({
    save,
    name,
    showCompactPercent = false,
}: {
    save: SaveState;
    name: string;
    showCompactPercent?: boolean;
}) {
    const { theme } = useUnistyles();
    const percent = showCompactPercent ? progressPercent(save.progress) : null;
    return (
        <Pressable
            onPress={() => save.start()}
            disabled={save.downloading}
            accessibilityRole="button"
            accessibilityLabel={t('sharedFiles.save', { name })}
            hitSlop={8}
            style={styles.saveButton}
        >
            {save.downloading ? (
                percent !== null ? (
                    <Text style={styles.savePercent}>{percent}%</Text>
                ) : (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                )
            ) : (
                <Ionicons name="download-outline" size={19} color={theme.colors.textSecondary} />
            )}
        </Pressable>
    );
}

/** A compact, theme-matched progress track that supports tap and drag to seek. */
function SeekBar({
    value,
    maximum,
    onSeek,
}: {
    value: number;
    maximum: number;
    onSeek: (value: number) => void;
}) {
    const { theme } = useUnistyles();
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
            {...(Platform.OS === 'web' ? ({ dataSet: { chatRel: 'true' } } as any) : {})}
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
            <View style={[styles.seekTrack, { backgroundColor: theme.colors.textSecondary + '33' }]}>
                <View
                    style={[
                        styles.seekFill,
                        { width: `${ratio * 100}%`, backgroundColor: theme.colors.textLink },
                    ]}
                />
            </View>
            {max > 0 && width > 0 ? (
                <View
                    pointerEvents="none"
                    {...(Platform.OS === 'web' ? ({ dataSet: { chatAbs: 'true' } } as any) : {})}
                    style={[
                        styles.seekThumb,
                        { left: thumbLeft, backgroundColor: theme.colors.textLink },
                    ]}
                />
            ) : null}
        </View>
    );
}

function MediaShell(props: {
    variant: SharedMediaVariant;
    onPress: () => void;
    onLongPress?: () => void;
    accessibilityLabel: string;
    leading: React.ReactNode;
    name: string;
    children: React.ReactNode;
    save: SaveState;
    showCompactSavePercent?: boolean;
}) {
    return (
        <View style={props.variant === 'row' ? styles.row : styles.card}>
            <Pressable
                onPress={props.onPress}
                onLongPress={props.onLongPress}
                accessibilityRole="button"
                accessibilityLabel={props.accessibilityLabel}
                style={({ pressed }) => [
                    styles.main,
                    props.variant === 'row' && styles.mainRow,
                    pressed && styles.mainPressed,
                ]}
            >
                {props.leading}
                <View style={styles.text}>
                    <Text
                        style={props.variant === 'row' ? styles.nameRow : styles.nameCard}
                        numberOfLines={1}
                    >
                        {props.name}
                    </Text>
                    <View style={styles.secondary}>{props.children}</View>
                </View>
            </Pressable>
            <SaveButton
                save={props.save}
                name={props.name}
                showCompactPercent={props.showCompactSavePercent}
            />
        </View>
    );
}

function idleMeta(file: SharedFile, kind: 'audio' | 'video', subtitle?: string): string {
    const parts = [
        t(kind === 'audio' ? 'sharedFiles.audio' : 'sharedFiles.video'),
        formatFileSize(file.size),
    ];
    if (subtitle) parts.push(subtitle);
    return parts.join(' · ');
}

function audioErrorText(error: NonNullable<ReturnType<typeof useSharedAudioPlayer>['error']>): string {
    if (error === 'too_large') return t('files.preview.downloadTooLarge');
    if (error === 'denied') return t('files.preview.denied');
    if (error === 'load') return t('sharedFiles.loadFailed');
    return t('sharedFiles.playbackFailed');
}

/** An audio file agents shared: tap the row to fetch (once) and play it in place. */
export const SharedAudioCard = React.memo(function SharedAudioCard(props: {
    sessionId: string;
    file: SharedFile;
    subtitle?: string;
    variant?: SharedMediaVariant;
    onLongPress?: () => void;
}) {
    const { theme } = useUnistyles();
    const variant = props.variant ?? 'card';
    const audio = useSharedAudioPlayer(props.sessionId, props.file);
    const save = useSharedFileSave(props.sessionId, props.file);

    const loadingPercent = progressPercent(audio.progress);
    const savePercent = progressPercent(save.progress);
    const active = audio.playing || audio.paused;
    const secondaryBusy = Boolean(audio.error || audio.loading || active);

    let leading: React.ReactNode;
    if (audio.loading) {
        leading = (
            <View style={[styles.badge, { backgroundColor: AUDIO_ACCENT + '1F' }]}>
                <ActivityIndicator size="small" color={AUDIO_ACCENT} />
            </View>
        );
    } else if (audio.error) {
        leading = (
            <View style={[styles.badge, { backgroundColor: theme.colors.deleteAction + '1F' }]}>
                <Ionicons name="refresh" size={17} color={theme.colors.deleteAction} />
            </View>
        );
    } else if (active) {
        leading = (
            <View style={[styles.badge, { backgroundColor: AUDIO_ACCENT }]}>
                <Ionicons
                    name={audio.playing ? 'pause' : 'play'}
                    size={audio.playing ? 17 : 15}
                    color="#fff"
                    style={!audio.playing ? styles.playIcon : undefined}
                />
            </View>
        );
    } else {
        leading = (
            <View style={[styles.badge, { backgroundColor: AUDIO_ACCENT + '1F' }]}>
                <Ionicons name="volume-high" size={18} color={AUDIO_ACCENT} />
            </View>
        );
    }

    let content: React.ReactNode;
    if (audio.error) {
        content = (
            <Text style={[styles.subtitle, styles.subtitleError]} numberOfLines={1}>
                {audioErrorText(audio.error)}
            </Text>
        );
    } else if (audio.loading) {
        content = <ProgressLine label={t('sharedFiles.loading')} percent={loadingPercent} />;
    } else if (active && audio.duration > 0) {
        content = (
            <View style={styles.playerRow}>
                <Text style={styles.time}>{formatMediaTime(audio.currentTime)}</Text>
                <SeekBar value={audio.currentTime} maximum={audio.duration} onSeek={audio.seek} />
                <Text style={styles.time}>{formatMediaTime(audio.duration)}</Text>
            </View>
        );
    } else if (active) {
        content = (
            <Text style={styles.subtitle} numberOfLines={1}>
                {formatMediaTime(audio.currentTime)}
            </Text>
        );
    } else if (save.downloading && save.progress) {
        content = <ProgressLine label={t('common.save')} percent={savePercent} />;
    } else {
        content = (
            <Text style={styles.subtitle} numberOfLines={1}>
                {idleMeta(props.file, 'audio', props.subtitle)}
            </Text>
        );
    }

    const accessibilityLabel = audio.loading
        ? t('sharedFiles.loading')
        : audio.playing
          ? t('sharedFiles.pause', { name: props.file.name })
          : t('sharedFiles.play', { name: props.file.name });

    return (
        <MediaShell
            variant={variant}
            onPress={audio.toggle}
            onLongPress={props.onLongPress}
            accessibilityLabel={accessibilityLabel}
            leading={leading}
            name={props.file.name}
            save={save}
            showCompactSavePercent={secondaryBusy}
        >
            {content}
        </MediaShell>
    );
});

/** A video file agents shared: tapping opens the in-app player instead of saving it. */
export const SharedVideoCard = React.memo(function SharedVideoCard(props: {
    sessionId: string;
    file: SharedFile;
    subtitle?: string;
    variant?: SharedMediaVariant;
    onLongPress?: () => void;
}) {
    const router = useRouter();
    const variant = props.variant ?? 'card';
    const save = useSharedFileSave(props.sessionId, props.file);
    const savePercent = progressPercent(save.progress);
    const open = React.useCallback(() => {
        router.push(
            `/session/${props.sessionId}/media?file=${encodeURIComponent(encodeSharedFileParam(props.file))}`,
        );
    }, [props.sessionId, props.file, router]);
    const leading = (
        <View style={[styles.badge, { backgroundColor: VIDEO_ACCENT + '1F' }]}>
            <Ionicons name="videocam" size={18} color={VIDEO_ACCENT} />
        </View>
    );
    return (
        <MediaShell
            variant={variant}
            onPress={open}
            onLongPress={props.onLongPress}
            accessibilityLabel={t('sharedFiles.play', { name: props.file.name })}
            leading={leading}
            name={props.file.name}
            save={save}
        >
            {save.downloading && save.progress ? (
                <ProgressLine label={t('common.save')} percent={savePercent} />
            ) : (
                <Text style={styles.subtitle} numberOfLines={1}>
                    {idleMeta(props.file, 'video', props.subtitle)}
                </Text>
            )}
        </MediaShell>
    );
});

/** A regular shared file: shares the exact card/row geometry and progress bar of audio/video cards. */
export const SharedFileCard = React.memo(function SharedFileCard(props: {
    sessionId: string;
    file: SharedFile;
    subtitle?: string;
    variant?: SharedMediaVariant;
    onLongPress?: () => void;
}) {
    const { theme } = useUnistyles();
    const variant = props.variant ?? 'card';
    const save = useSharedFileSave(props.sessionId, props.file);
    const savePercent = progressPercent(save.progress);
    const meta = props.subtitle
        ? `${formatFileSize(props.file.size)} · ${props.subtitle}`
        : formatFileSize(props.file.size);
    return (
        <Pressable
            onPress={() => save.start()}
            onLongPress={props.onLongPress}
            disabled={save.downloading}
            accessibilityRole="button"
            accessibilityLabel={t('sharedFiles.save', { name: props.file.name })}
            style={({ pressed }) => [
                variant === 'row' ? styles.row : styles.card,
                pressed && styles.mainPressed,
            ]}
        >
            <View style={[styles.main, variant === 'row' && styles.mainRow]}>
                <View style={[styles.badge, { backgroundColor: theme.colors.textSecondary + '1F' }]}>
                    <FileIcon fileName={props.file.name} size={22} attachment />
                </View>
                <View style={styles.text}>
                    <Text
                        style={variant === 'row' ? styles.nameRow : styles.nameCard}
                        numberOfLines={1}
                    >
                        {props.file.name}
                    </Text>
                    <View style={styles.secondary}>
                        {save.downloading && save.progress ? (
                            <ProgressLine label={t('common.save')} percent={savePercent} />
                        ) : (
                            <Text style={styles.subtitle} numberOfLines={1}>
                                {meta}
                            </Text>
                        )}
                    </View>
                </View>
            </View>
            <View style={styles.saveButton}>
                {save.downloading ? (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                ) : (
                    <Ionicons name="download-outline" size={19} color={theme.colors.textSecondary} />
                )}
            </View>
        </Pressable>
    );
});

const styles = StyleSheet.create((theme) => ({
    card: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        minWidth: 220,
        maxWidth: 340,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 12,
        backgroundColor: theme.colors.surfaceHighest,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    main: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    mainRow: {
        gap: 12,
    },
    mainPressed: {
        opacity: 0.72,
    },
    badge: {
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    playIcon: {
        marginLeft: 2,
    },
    text: {
        flex: 1,
        minWidth: 0,
        gap: 1,
    },
    secondary: {
        height: SEEK_HEIGHT,
        justifyContent: 'center',
    },
    nameCard: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        lineHeight: 19,
        color: theme.colors.text,
    },
    nameRow: {
        ...Typography.default('semiBold'),
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.text,
    },
    subtitle: {
        ...Typography.default(),
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
    },
    loadingText: {
        fontSize: 11,
        lineHeight: 14,
    },
    subtitleError: {
        color: theme.colors.textDestructive,
    },
    playerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    time: {
        ...Typography.default(),
        fontSize: 11,
        lineHeight: 14,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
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
        overflow: 'hidden',
    },
    seekFill: {
        height: 4,
        borderRadius: 2,
    },
    seekThumb: {
        position: 'absolute',
        width: THUMB_SIZE,
        height: THUMB_SIZE,
        borderRadius: THUMB_SIZE / 2,
        top: (SEEK_HEIGHT - THUMB_SIZE) / 2,
    },
    loadingTrack: {
        height: 3,
        borderRadius: 1.5,
        overflow: 'hidden',
        marginTop: 2,
    },
    loadingFill: {
        height: 3,
        borderRadius: 1.5,
    },
    saveButton: {
        minWidth: 32,
        height: 32,
        marginRight: -6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    savePercent: {
        ...Typography.default('semiBold'),
        fontSize: 11,
        lineHeight: 14,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
    },
}));
