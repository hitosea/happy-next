import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { ImageViewer } from '@/components/ImageViewer';
import { peekCachedSharedFile } from '@/sync/sharedFileCache';
import { loadSharedImage, sharedFileCacheKey } from '@/sync/sharedFiles';
import type { Message } from '@/sync/typesMessage';
import { shareImage } from '@/utils/shareImage';
import { t } from '@/text';
import {
    collectSessionGalleryImages,
    fallbackGalleryImageForTarget,
    findSessionGalleryTargetIndex,
    type SessionGalleryImage,
    type SessionGalleryTarget,
} from './sessionImageGallery';
import { SessionImageGalleryContext } from './SessionImageGalleryContext';

type ViewerState = {
    items: SessionGalleryImage[];
    initialIndex: number;
};

function sharedOriginalKey(sessionId: string, item: Extract<SessionGalleryImage, { kind: 'shared' }>): string {
    return sharedFileCacheKey(sessionId, { path: item.file.path, version: item.file.version }, 'original');
}

function standInUri(sessionId: string, item: SessionGalleryImage): string | null {
    if (item.kind === 'url') return item.uri;
    const ref = { path: item.file.path, version: item.file.version };
    const cachedOriginal = peekCachedSharedFile(sharedFileCacheKey(sessionId, ref, 'original'));
    if (cachedOriginal) return cachedOriginal;
    if (item.file.thumbnail) {
        return peekCachedSharedFile(sharedFileCacheKey(sessionId, ref, 'thumbnail'));
    }
    return null;
}

/**
 * Fetches full-resolution originals for shared images around the current viewer page.
 * Retries transient errors while the viewer stays open, keeping cached thumbnails visible meanwhile.
 */
function useGalleryOriginals(sessionId: string, items: SessionGalleryImage[] | null, index: number) {
    const [originals, setOriginals] = React.useState<Record<string, string>>({});

    React.useEffect(() => {
        setOriginals({});
    }, [sessionId]);

    React.useEffect(() => {
        if (!items) return;
        let cancelled = false;
        const timers: ReturnType<typeof setTimeout>[] = [];

        for (const item of items.slice(Math.max(0, index - 1), index + 2)) {
            if (item.kind !== 'shared') continue;
            const ref = { path: item.file.path, version: item.file.version };
            const cacheKey = sharedFileCacheKey(sessionId, ref, 'original');
            if (originals[cacheKey]) continue;

            const load = (delay: number) => {
                loadSharedImage(sessionId, ref, 'original')
                    .then((uri) => {
                        if (!cancelled) {
                            setOriginals((current) => current[cacheKey] === uri ? current : { ...current, [cacheKey]: uri });
                        }
                    })
                    .catch(() => {
                        if (!cancelled) {
                            timers.push(setTimeout(() => load(Math.min(delay * 2, 30_000)), delay));
                        }
                    });
            };
            load(1000);
        }

        return () => {
            cancelled = true;
            timers.forEach(clearTimeout);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `originals` only gates what is already loaded
    }, [sessionId, items, index]);

    return originals;
}

export const SessionImageGalleryProvider = React.memo(function SessionImageGalleryProvider(props: {
    sessionId: string;
    getMessages: () => readonly Message[];
    getShowThinkingMessages: () => boolean;
    children: React.ReactNode;
}) {
    const [viewer, setViewer] = React.useState<ViewerState | null>(null);
    const [viewerIndex, setViewerIndex] = React.useState(0);
    const originals = useGalleryOriginals(props.sessionId, viewer?.items ?? null, viewerIndex);

    React.useEffect(() => {
        setViewer(null);
        setViewerIndex(0);
    }, [props.sessionId]);

    // Read getters via ref so the context value stays referentially stable across renders.
    const readersRef = React.useRef({
        getMessages: props.getMessages,
        getShowThinkingMessages: props.getShowThinkingMessages,
    });
    readersRef.current = {
        getMessages: props.getMessages,
        getShowThinkingMessages: props.getShowThinkingMessages,
    };

    const open = React.useCallback((target: SessionGalleryTarget) => {
        const items = collectSessionGalleryImages(readersRef.current.getMessages(), {
            showThinkingMessages: readersRef.current.getShowThinkingMessages(),
        });
        const foundIndex = findSessionGalleryTargetIndex(items, target);
        if (foundIndex >= 0) {
            setViewerIndex(foundIndex);
            setViewer({ items, initialIndex: foundIndex });
        } else {
            const fallback = fallbackGalleryImageForTarget(target);
            setViewerIndex(0);
            setViewer({ items: [fallback], initialIndex: 0 });
        }
    }, []);

    const contextValue = React.useMemo(() => ({ open }), [open]);

    const viewerImages = React.useMemo(() => (viewer?.items ?? []).map((item) => ({
        uri: (item.kind === 'shared' ? originals[sharedOriginalKey(props.sessionId, item)] : undefined)
            ?? standInUri(props.sessionId, item),
    })), [viewer, originals, props.sessionId]);

    const handleClose = React.useCallback(() => {
        setViewer(null);
    }, []);

    const footer = React.useCallback((index: number) => {
        const item = viewer?.items[index];
        if (!item) return null;
        const uri = viewerImages[index]?.uri;
        return (
            <View style={styles.viewerFooter}>
                <Text style={styles.viewerCounter}>{`${index + 1} / ${viewer.items.length}`}</Text>
                <View style={styles.viewerActions}>
                    <Pressable
                        style={styles.viewerButton}
                        disabled={!uri}
                        onPress={() => uri && void shareImage(uri, item.name, item.kind === 'url' ? item.mimeType : undefined)}
                        accessibilityRole="button"
                    >
                        <Ionicons name="share-outline" size={18} color={uri ? '#fff' : 'rgba(255,255,255,0.4)'} />
                        <Text style={[styles.viewerButtonText, !uri && { opacity: 0.4 }]}>{t('sessionResources.share')}</Text>
                    </Pressable>
                </View>
            </View>
        );
    }, [viewer, viewerImages]);

    return (
        <SessionImageGalleryContext.Provider value={contextValue}>
            {props.children}
            {viewer && (
                <ImageViewer
                    images={viewerImages}
                    visible
                    initialIndex={viewer.initialIndex}
                    onClose={handleClose}
                    onIndexChange={setViewerIndex}
                    footer={footer}
                />
            )}
        </SessionImageGalleryContext.Provider>
    );
});

const styles = StyleSheet.create({
    viewerFooter: {
        alignItems: 'center',
        gap: 12,
    },
    viewerCounter: {
        ...Typography.default(),
        fontSize: 13,
        color: 'rgba(255,255,255,0.7)',
    },
    viewerActions: {
        flexDirection: 'row',
        gap: 12,
    },
    viewerButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 40,
        paddingHorizontal: 16,
        borderRadius: 20,
        backgroundColor: 'rgba(255,255,255,0.16)',
    },
    viewerButtonText: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        color: '#fff',
    },
});
