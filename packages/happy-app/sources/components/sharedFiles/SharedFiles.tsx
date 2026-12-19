import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { getMediaFileInfo, showsAsImage, type SharedFile } from 'happy-wire';
import { Typography } from '@/constants/Typography';
import { FileIcon } from '@/components/FileIcon';
import { formatFileSize } from '@/components/FileAttachments';
import { ImageViewer } from '@/components/ImageViewer';
import { downloadFile } from '@/components/FilePreview/downloadFile';
import { useDownloadAndShare } from '@/components/FilePreview/useFileDownload';
import { useSharedImage } from '@/hooks/useSharedImage';
import { sharedFileRpc } from '@/sync/sharedFiles';
import { useSessionImageGallery } from '@/components/SessionImageGalleryContext';
import { t } from '@/text';
import { calculateChatImageSize, chatImageHitSlop, resolveChatImageMaxWidth } from './chatImageSize';
import { SharedAudioCard, SharedVideoCard } from './SharedMedia';

/**
 * A shared image in the chat. Its box takes the image's exact fitted dimensions before anything loads,
 * so the list does not jump and Yoga never distorts aspect ratios; a tap opens the original full screen.
 */
export const SharedImage = React.memo(function SharedImage(props: { sessionId: string; file: SharedFile; alt?: string; onPress?: () => void }) {
    const { theme } = useUnistyles();
    const { width: windowWidth } = useWindowDimensions();
    const { file } = props;
    const [viewerOpen, setViewerOpen] = React.useState(false);
    const [containerWidth, setContainerWidth] = React.useState<number | null>(null);
    const usesExternalViewer = !!props.onPress;
    const ref = React.useMemo(() => ({ path: file.path, version: file.version }), [file.path, file.version]);
    const preview = useSharedImage(props.sessionId, ref, file.thumbnail ? 'thumbnail' : 'original');
    const original = useSharedImage(props.sessionId, ref, 'original', !usesExternalViewer && viewerOpen && !!file.thumbnail);
    const handleRowLayout = React.useCallback((event: LayoutChangeEvent) => {
        const measured = Math.floor(event.nativeEvent.layout.width);
        if (measured > 0) {
            setContainerWidth((prev) => (prev === measured ? prev : measured));
        }
    }, []);
    const maxWidth = resolveChatImageMaxWidth(containerWidth, windowWidth);
    const size = calculateChatImageSize(file.image?.width ?? 0, file.image?.height ?? 0, maxWidth);
    const hitSlop = chatImageHitSlop(size);
    const placeholderIconSize = Math.min(28, Math.max(14, Math.floor(Math.min(size.width, size.height) * 0.5)));
    const viewerUri = (file.thumbnail ? original.uri : preview.uri) ?? preview.uri;

    if (preview.failure) return <SharedFileCard sessionId={props.sessionId} file={file} />;
    return (
        <View style={styles.imageRow} onLayout={handleRowLayout}>
            <Pressable
                onPress={props.onPress ?? (() => setViewerOpen(true))}
                disabled={!preview.uri}
                hitSlop={hitSlop}
                accessibilityRole="imagebutton"
                accessibilityLabel={props.alt || file.name}
                style={[styles.imageBox, { width: size.width, height: size.height }]}
            >
                {preview.uri ? (
                    <Image
                        source={{ uri: preview.uri }}
                        style={{ width: '100%', height: '100%', borderRadius: 8 }}
                        contentFit="contain"
                        transition={150}
                    />
                ) : (
                    <Ionicons name="image-outline" size={placeholderIconSize} color={theme.colors.textSecondary} />
                )}
            </Pressable>
            {!usesExternalViewer && viewerUri && (
                <ImageViewer images={[{ uri: viewerUri }]} visible={viewerOpen} onClose={() => setViewerOpen(false)} />
            )}
        </View>
    );
});

/** A shared file the user can save or open in another app; a tap downloads it and opens the share sheet. */
export const SharedFileCard = React.memo(function SharedFileCard(props: { sessionId: string; file: SharedFile }) {
    const { theme } = useUnistyles();
    const { sessionId, file } = props;
    const download = React.useCallback((signal: AbortSignal, sink: Parameters<typeof downloadFile>[3], onProgress: Parameters<typeof downloadFile>[4]) =>
        downloadFile({ sessionId, path: file.path, variant: 'original' as const }, sharedFileRpc(sessionId), signal, sink, onProgress),
    [sessionId, file.path]);
    const { start, progress } = useDownloadAndShare(`${sessionId}\0${file.path}\0${file.version}`, download);
    const subtitle = progress
        ? progress.total ? `${Math.floor((progress.received / progress.total) * 100)}%` : t('files.preview.loading')
        : formatFileSize(file.size);
    return (
        <Pressable style={styles.card} onPress={start} disabled={!!progress} accessibilityRole="button" accessibilityLabel={t('sharedFiles.save', { name: file.name })}>
            <View style={styles.cardIcon}>
                <FileIcon fileName={file.name} size={28} attachment />
            </View>
            <View style={styles.cardText}>
                <Text style={styles.cardName} numberOfLines={1}>{file.name}</Text>
                <Text style={styles.cardSubtitle} numberOfLines={1}>{subtitle}</Text>
            </View>
            {progress
                ? <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                : <Ionicons name="download-outline" size={18} color={theme.colors.textSecondary} />}
        </Pressable>
    );
});

/** The files one `send_file` call handed over: pictures first, then the rest as cards. */
export const SharedFileList = React.memo(function SharedFileList(props: { sessionId: string; files: SharedFile[]; messageId?: string }) {
    const gallery = useSessionImageGallery();
    return (
        <View style={styles.list}>
            {props.files.map((file, index) => {
                if (showsAsImage(file)) {
                    return (
                        <SharedImage
                            key={file.path}
                            sessionId={props.sessionId}
                            file={file}
                            onPress={gallery && props.messageId
                                ? () => gallery.open({ kind: 'send', messageId: props.messageId!, index, file })
                                : undefined}
                        />
                    );
                }
                const media = getMediaFileInfo(file.name, file.mimeType);
                if (media?.kind === 'audio') {
                    return <SharedAudioCard key={file.path} sessionId={props.sessionId} file={file} />;
                }
                if (media?.kind === 'video') {
                    return <SharedVideoCard key={file.path} sessionId={props.sessionId} file={file} />;
                }
                return <SharedFileCard key={file.path} sessionId={props.sessionId} file={file} />;
            })}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    list: {
        gap: 8,
    },
    imageRow: {
        width: '100%',
        marginVertical: 4,
    },
    imageBox: {
        borderRadius: 8,
        overflow: 'hidden',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceHighest,
    },
    card: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minWidth: 200,
        maxWidth: 320,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surfaceHighest,
    },
    cardIcon: {
        width: 24,
        alignItems: 'center',
    },
    cardText: {
        flex: 1,
        minWidth: 0,
    },
    cardName: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.text,
    },
    cardSubtitle: {
        ...Typography.default(),
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
}));
