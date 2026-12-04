import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { showsAsImage, type SharedFile } from 'happy-wire';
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

/** Tallest a shared image is drawn in the chat; a taller one is scaled down to fit. */
const MAX_IMAGE_HEIGHT = 360;

/**
 * A shared image in the chat. Its box takes the image's proportions before anything loads, so the
 * list does not jump; the thumbnail fills it and a tap opens the original full screen.
 */
export const SharedImage = React.memo(function SharedImage(props: { sessionId: string; file: SharedFile; alt?: string; onPress?: () => void }) {
    const { theme } = useUnistyles();
    const { file } = props;
    const [viewerOpen, setViewerOpen] = React.useState(false);
    const usesExternalViewer = !!props.onPress;
    const ref = React.useMemo(() => ({ path: file.path, version: file.version }), [file.path, file.version]);
    const preview = useSharedImage(props.sessionId, ref, file.thumbnail ? 'thumbnail' : 'original');
    const original = useSharedImage(props.sessionId, ref, 'original', !usesExternalViewer && viewerOpen && !!file.thumbnail);
    const width = file.image?.width ?? 1;
    const height = file.image?.height ?? 1;
    const ratio = width / height;
    const viewerUri = (file.thumbnail ? original.uri : preview.uri) ?? preview.uri;

    if (preview.failure) return <SharedFileCard sessionId={props.sessionId} file={file} />;
    return (
        <View style={styles.imageRow}>
            <Pressable
                onPress={props.onPress ?? (() => setViewerOpen(true))}
                disabled={!preview.uri}
                accessibilityRole="imagebutton"
                accessibilityLabel={props.alt || file.name}
                style={[styles.imageBox, { maxWidth: Math.min(width, MAX_IMAGE_HEIGHT * ratio), aspectRatio: ratio }]}
            >
                {preview.uri ? (
                    <Image
                        source={{ uri: preview.uri }}
                        style={{ width: '100%', height: '100%', borderRadius: 8 }}
                        contentFit="cover"
                        transition={150}
                    />
                ) : (
                    <Ionicons name="image-outline" size={28} color={theme.colors.textSecondary} />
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
            {props.files.map((file, index) => showsAsImage(file)
                ? (
                    <SharedImage
                        key={file.path}
                        sessionId={props.sessionId}
                        file={file}
                        onPress={gallery && props.messageId
                            ? () => gallery.open({ kind: 'send', messageId: props.messageId!, index, file })
                            : undefined}
                    />
                )
                : <SharedFileCard key={file.path} sessionId={props.sessionId} file={file} />)}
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
        width: '100%',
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
