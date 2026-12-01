import * as React from 'react';
import { ActivityIndicator, View, ScrollView, Pressable } from 'react-native';
import { Image } from 'expo-image';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { MAX_CHAT_IMAGES } from '@/utils/imageSelection';
import { ImagePreviewProps, LocalImage } from './types';
import { ImageViewer } from '../ImageViewer';

const THUMBNAIL_SIZE = 64;

export const ImagePreview = React.memo(function ImagePreview({
    images,
    onRemove,
    maxImages = MAX_CHAT_IMAGES,
    disabled = false,
}: ImagePreviewProps) {
    const { theme } = useUnistyles();
    const [viewerVisible, setViewerVisible] = React.useState(false);
    const [viewerIndex, setViewerIndex] = React.useState(0);

    const visibleImages = React.useMemo(
        () => images.slice(0, maxImages),
        [images, maxImages],
    );

    const viewerImages = React.useMemo(
        () => visibleImages.filter((img) => Boolean(img.uri)).map((img) => ({ uri: img.uri })),
        [visibleImages],
    );

    const handleImagePress = React.useCallback((image: LocalImage) => {
        if (!image.uri) return;
        const resolvedIndex = viewerImages.findIndex((item) => item.uri === image.uri);
        if (resolvedIndex < 0) return;
        setViewerIndex(resolvedIndex);
        setViewerVisible(true);
    }, [viewerImages]);

    if (images.length === 0) {
        return null;
    }

    return (
        <>
            <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.container}
                contentContainerStyle={styles.content}
            >
                {visibleImages.map((image, index) => (
                    <View key={image.id ?? `${image.uri}-${index}`} style={styles.imageWrapper}>
                        {image.uri ? (
                            <Pressable onPress={() => handleImagePress(image)}>
                                <Image
                                    source={{ uri: image.uri }}
                                    style={{ width: THUMBNAIL_SIZE, height: THUMBNAIL_SIZE, borderRadius: 8 }}
                                    contentFit="cover"
                                    transition={0}
                                />
                                {image.processing && (
                                    <View style={styles.processingOverlay} pointerEvents="none">
                                        <ActivityIndicator size="small" color="#FFFFFF" />
                                    </View>
                                )}
                            </Pressable>
                        ) : (
                            <View style={styles.loadingPlaceholder}>
                                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                            </View>
                        )}
                        {!disabled && (
                            <Pressable
                                style={styles.removeButton}
                                onPress={() => onRemove(index)}
                                hitSlop={8}
                            >
                                <View style={styles.removeIcon}>
                                    <View style={styles.removeLine1} />
                                    <View style={styles.removeLine2} />
                                </View>
                            </Pressable>
                        )}
                    </View>
                ))}
            </ScrollView>
            <ImageViewer
                images={viewerImages}
                initialIndex={viewerIndex}
                visible={viewerVisible}
                onClose={() => setViewerVisible(false)}
            />
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        maxHeight: THUMBNAIL_SIZE + 16,
    },
    content: {
        paddingHorizontal: 8,
        paddingVertical: 8,
        gap: 8,
        flexDirection: 'row',
    },
    imageWrapper: {
        position: 'relative',
    },
    processingOverlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        borderRadius: 8,
        backgroundColor: 'rgba(0, 0, 0, 0.28)',
        justifyContent: 'center',
        alignItems: 'center',
    },
    loadingPlaceholder: {
        width: THUMBNAIL_SIZE,
        height: THUMBNAIL_SIZE,
        borderRadius: 8,
        backgroundColor: theme.colors.surfaceHighest,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        justifyContent: 'center',
        alignItems: 'center',
    },
    removeButton: {
        position: 'absolute',
        top: -6,
        right: -6,
        width: 20,
        height: 20,
        borderRadius: 10,
        backgroundColor: theme.colors.deleteAction,
        justifyContent: 'center',
        alignItems: 'center',
    },
    removeIcon: {
        width: 10,
        height: 10,
        justifyContent: 'center',
        alignItems: 'center',
    },
    removeLine1: {
        position: 'absolute',
        width: 10,
        height: 2,
        backgroundColor: 'white',
        transform: [{ rotate: '45deg' }],
    },
    removeLine2: {
        position: 'absolute',
        width: 10,
        height: 2,
        backgroundColor: 'white',
        transform: [{ rotate: '-45deg' }],
    },
}));
