import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ImageViewer } from '@/components/ImageViewer';
import { CopyableText } from '@/components/LongPressCopy';
import { t } from '@/text';
import { useSharedImage, type SharedImageFailure } from '@/hooks/useSharedImage';
import { ToolError } from '../ToolError';
import { getToolImagePath, getToolImageDisplayPath } from '@/utils/toolImagePath';
import type { ToolViewProps } from './_all';

function failureText(failure: SharedImageFailure): string {
    switch (failure.reason) {
        case 'file_missing': return t('files.preview.imageMissing');
        case 'file_changed': return t('files.preview.imageChanged');
        case 'not_an_image': return t('files.preview.unsupported');
    }
    return failure.code === 'too_large' ? t('files.preview.tooLarge') : t('files.preview.denied');
}

export const ViewImageViewFull = React.memo(({ tool, sessionId, metadata, onUnavailable }: ToolViewProps) => {
    const { theme } = useUnistyles();
    const { height } = useWindowDimensions();
    const path = getToolImagePath(tool.name, tool.input);
    const displayPath = getToolImageDisplayPath(tool.name, tool.input, metadata?.homeDir);
    const label = displayPath ?? t('tools.names.viewImage');
    const shareable = tool.state === 'completed' && !!sessionId && !!tool.callId && !!path;
    const ref = React.useMemo(() => shareable ? { callId: tool.callId! } : null, [shareable, tool.callId]);
    const image = useSharedImage(sessionId ?? '', ref, 'original');
    const [renderFailed, setRenderFailed] = React.useState(false);
    const [fullscreen, setFullscreen] = React.useState(false);
    // A call with no registered image predates the preview — the page shows the ordinary tool body
    // for it, the way it did before this view existed. Only a missing page keeps the error.
    const notRegistered = tool.state === 'completed' && (!shareable || image.failure?.reason === 'file_not_shared');
    React.useEffect(() => {
        if (notRegistered) onUnavailable?.();
    }, [notRegistered, onUnavailable]);
    React.useEffect(() => {
        setRenderFailed(false);
        setFullscreen(false);
    }, [image.uri]);

    const error = notRegistered ? t('files.preview.imageNotRegistered')
        : image.failure ? failureText(image.failure)
        : renderFailed ? t('files.preview.renderError')
        : null;
    const retry = () => {
        setRenderFailed(false);
        image.retry();
    };

    const toolError = tool.state === 'error'
        ? typeof tool.result === 'string' ? tool.result : JSON.stringify(tool.result ?? t('common.error'))
        : null;

    return (
        <View style={styles.container}>
            {displayPath && <CopyableText style={styles.path}>{displayPath}</CopyableText>}
            {toolError ? <ToolError message={toolError} /> : (
                <View style={[styles.preview, { height: Math.max(240, Math.min(640, height - 220)) }]}>
                    {error ? (
                        <View style={styles.failure}>
                            <Ionicons name="image-outline" size={28} color={theme.colors.textSecondary} />
                            <Text style={styles.error} accessibilityRole="alert">{error}</Text>
                            <Pressable
                                style={styles.retry}
                                accessibilityRole="button"
                                accessibilityLabel={t('common.retry')}
                                onPress={retry}
                            >
                                <Ionicons name="reload" size={18} color={theme.colors.text} />
                                <Text style={styles.retryText}>{t('common.retry')}</Text>
                            </Pressable>
                        </View>
                    ) : image.uri ? (
                        <Pressable style={styles.image} onPress={() => setFullscreen(true)} accessibilityRole="button" accessibilityLabel={t('files.preview.fullscreen')}>
                            <Image
                                source={{ uri: image.uri }}
                                style={{ width: '100%', height: '100%' }}
                                contentFit="contain"
                                accessibilityLabel={label}
                                onError={() => setRenderFailed(true)}
                            />
                        </Pressable>
                    ) : (
                        <ActivityIndicator accessibilityLabel={t('files.preview.loading')} color={theme.colors.textSecondary} />
                    )}
                </View>
            )}
            {image.uri && !error && <ImageViewer images={[{ uri: image.uri }]} visible={fullscreen} onClose={() => setFullscreen(false)} />}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: { paddingHorizontal: 12, paddingBottom: 24, gap: 16 },
    path: { fontSize: 13, lineHeight: 20, color: theme.colors.textSecondary, flexShrink: 1 },
    preview: { width: '100%', alignItems: 'center', justifyContent: 'center' },
    image: { width: '100%', height: '100%' },
    failure: { alignItems: 'center', gap: 16, maxWidth: 420, padding: 16 },
    error: { fontSize: 14, lineHeight: 21, textAlign: 'center', color: theme.colors.textSecondary },
    retry: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 44, paddingHorizontal: 16 },
    retryText: { fontSize: 14, color: theme.colors.text },
}));
