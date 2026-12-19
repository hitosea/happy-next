import * as React from 'react';
import { Pressable, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { getMediaFileInfo, showsAsImage, type SharedFile } from 'happy-wire';
import { ImageViewer } from '@/components/ImageViewer';
import { useSharedImage } from '@/hooks/useSharedImage';
import { useSessionImageGallery } from '@/components/SessionImageGalleryContext';
import { calculateChatImageSize, chatImageHitSlop, resolveChatImageMaxWidth } from './chatImageSize';
import { SharedAudioCard, SharedFileCard, SharedVideoCard } from './SharedMedia';

export { SharedFileCard };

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
}));
