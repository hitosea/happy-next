import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { Typography } from '@/constants/Typography';
import { hapticsLight } from '@/components/haptics';
import { showCopiedToast } from '@/components/Toast';
import { Modal } from '@/modal';
import { t } from '@/text';
import {
    getCachedMermaidRendererHtmlSync,
    loadMermaidRendererHtml,
} from './mermaidAsset';
import { MermaidFullscreenModal } from './MermaidFullscreenModal';
import {
    getCachedWebMermaidSvg,
    getInitialInlineMermaidLayout,
    saveCachedMermaidSize,
    saveCachedWebMermaidSvg,
} from './mermaidSizeCache';
import {
    buildWebViewCommandScript,
    DEFAULT_INLINE_MERMAID_HEIGHT,
    extractSvgDimensions,
    getMermaidThemeName,
    MAX_INLINE_MERMAID_HEIGHT,
    parseMermaidWebViewEvent,
    renderMermaidSvgOnWeb,
} from './mermaidUtils';

const STREAM_DEBOUNCE_MS = 180;

export const MermaidRenderer = React.memo(function MermaidRenderer(props: {
    content: string;
}) {
    if (Platform.OS === 'web') {
        return <WebMermaidRenderer content={props.content} />;
    }
    return <NativeMermaidRenderer content={props.content} />;
});

function MermaidCardHeader({
    content,
    canExpand,
    onExpand,
}: {
    content: string;
    canExpand: boolean;
    onExpand: () => void;
}) {
    const { theme } = useUnistyles();

    const handleCopy = React.useCallback(async () => {
        try {
            await Clipboard.setStringAsync(content);
            hapticsLight();
            showCopiedToast();
        } catch (error) {
            console.error('Failed to copy mermaid source:', error);
            Modal.alert(t('common.error'), t('markdown.copyFailed'), [{ text: t('common.ok'), style: 'cancel' }]);
        }
    }, [content]);

    return (
        <View style={style.cardHeader}>
            <Text style={style.cardLabel}>Mermaid</Text>
            <View style={style.cardActions}>
                <Pressable
                    style={({ pressed }) => [
                        style.headerActionButton,
                        pressed && style.headerActionButtonPressed,
                    ]}
                    onPress={handleCopy}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.copy')}
                    {...(Platform.OS === 'web' ? { title: t('common.copy') } : {})}
                >
                    <Ionicons name="copy-outline" size={16} color={theme.colors.textSecondary} />
                </Pressable>
                {canExpand && (
                    <Pressable
                        style={({ pressed }) => [
                            style.headerActionButton,
                            pressed && style.headerActionButtonPressed,
                        ]}
                        onPress={onExpand}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={t('files.preview.fullscreen')}
                        {...(Platform.OS === 'web' ? { title: t('files.preview.fullscreen') } : {})}
                    >
                        <Ionicons name="expand-outline" size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                )}
            </View>
        </View>
    );
}

function MermaidErrorCard({
    content,
    onExpand,
}: {
    content: string;
    onExpand: () => void;
}) {
    return (
        <View style={[style.container, style.card]}>
            <MermaidCardHeader content={content} canExpand={false} onExpand={onExpand} />
            <View style={style.errorContent}>
                <Text style={style.errorText}>{t('markdown.mermaidSyntaxError')}</Text>
                <View style={style.codeBlock}>
                    <Text selectable={Platform.OS === 'web'} style={style.codeText}>
                        {content}
                    </Text>
                </View>
            </View>
        </View>
    );
}

function ExpandHintBar({ onPress }: { onPress: () => void }) {
    const { theme } = useUnistyles();
    return (
        <Pressable
            onPress={onPress}
            style={({ pressed }) => [
                style.expandHintBar,
                pressed && style.expandHintBarPressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel={t('markdown.mermaidTapToExpand')}
        >
            <Ionicons name="expand-outline" size={13} color={theme.colors.textSecondary} />
            <Text style={style.expandHintText}>{t('markdown.mermaidTapToExpand')}</Text>
        </Pressable>
    );
}

function WebMermaidRenderer({ content }: { content: string }) {
    const { theme } = useUnistyles();
    const reactId = React.useId();
    const mermaidTheme = getMermaidThemeName(theme.dark);

    const initialSvg = getCachedWebMermaidSvg(content, mermaidTheme) ?? null;
    const initialLayout = getInitialInlineMermaidLayout(content);

    const [svgContent, setSvgContent] = React.useState<string | null>(initialSvg);
    const [hasError, setHasError] = React.useState(false);
    const [isClipped, setIsClipped] = React.useState(initialLayout?.clipped ?? false);
    const [placeholderHeight, setPlaceholderHeight] = React.useState(
        initialLayout?.height ?? DEFAULT_INLINE_MERMAID_HEIGHT
    );
    const [fullscreenVisible, setFullscreenVisible] = React.useState(false);
    const hasRenderedOnceRef = React.useRef(Boolean(initialSvg));
    const diagramBoxRef = React.useRef<HTMLDivElement | null>(null);

    React.useEffect(() => {
        const cached = getCachedWebMermaidSvg(content, mermaidTheme);
        if (cached) {
            hasRenderedOnceRef.current = true;
            setSvgContent(cached);
            setHasError(false);
            return;
        }

        let cancelled = false;
        const delay = hasRenderedOnceRef.current ? STREAM_DEBOUNCE_MS : 0;

        const timer = setTimeout(() => {
            void renderMermaidSvgOnWeb(content, mermaidTheme, reactId)
                .then((svg) => {
                    if (cancelled) return;
                    hasRenderedOnceRef.current = true;
                    saveCachedWebMermaidSvg(content, mermaidTheme, svg);
                    setSvgContent(svg);
                    setHasError(false);
                })
                .catch((error) => {
                    if (cancelled) return;
                    hasRenderedOnceRef.current = true;
                    console.warn(
                        `[Mermaid] ${t('markdown.mermaidRenderFailed')}: ${error instanceof Error ? error.message : String(error)}`
                    );
                    setHasError(true);
                });
        }, delay);

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [content, mermaidTheme, reactId]);

    React.useLayoutEffect(() => {
        const box = diagramBoxRef.current;
        if (!box || !svgContent) {
            return;
        }
        const svgEl = box.querySelector('svg');
        if (svgEl) {
            svgEl.style.maxWidth = '100%';
            svgEl.style.height = 'auto';
            svgEl.style.display = 'block';
            svgEl.style.margin = '0 auto';
        }
        const parsedDims = extractSvgDimensions(svgContent);
        let saveTimer: ReturnType<typeof setTimeout> | null = null;
        const measure = (debouncePersist: boolean) => {
            const clipped = box.scrollHeight > MAX_INLINE_MERMAID_HEIGHT + 4;
            const renderedH = Math.min(box.scrollHeight, MAX_INLINE_MERMAID_HEIGHT);
            setIsClipped(clipped);
            if (renderedH > 0) {
                setPlaceholderHeight(renderedH);
                const persist = () => {
                    saveCachedMermaidSize(content, {
                        svgWidth: parsedDims?.width,
                        svgHeight: parsedDims?.height,
                        inlineHeight: renderedH,
                        clipped,
                    });
                };
                if (debouncePersist) {
                    if (saveTimer) clearTimeout(saveTimer);
                    saveTimer = setTimeout(persist, 250);
                } else {
                    persist();
                }
            }
        };
        measure(false);
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => measure(true));
        observer.observe(box);
        return () => {
            observer.disconnect();
            if (saveTimer) clearTimeout(saveTimer);
        };
    }, [content, svgContent]);

    const openFullscreen = React.useCallback(() => {
        setFullscreenVisible(true);
    }, []);

    const closeFullscreen = React.useCallback(() => {
        setFullscreenVisible(false);
    }, []);

    if (hasError) {
        return <MermaidErrorCard content={content} onExpand={openFullscreen} />;
    }

    return (
        <>
            <View style={[style.container, style.card]}>
                <MermaidCardHeader
                    content={content}
                    canExpand={Boolean(svgContent)}
                    onExpand={openFullscreen}
                />
                {!svgContent ? (
                    <View style={[style.loadingContainer, { height: placeholderHeight }]}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : (
                    <>
                        {/* @ts-ignore - Web-only clickable diagram preview */}
                        <div
                            ref={diagramBoxRef}
                            role="button"
                            tabIndex={0}
                            title={t('markdown.mermaidTapToExpand')}
                            onClick={openFullscreen}
                            onKeyDown={(e: React.KeyboardEvent) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    openFullscreen();
                                }
                            }}
                            style={{
                                padding: 12,
                                maxHeight: MAX_INLINE_MERMAID_HEIGHT,
                                overflow: 'hidden',
                                cursor: 'zoom-in',
                                backgroundColor: theme.colors.surfaceHighest,
                            }}
                            dangerouslySetInnerHTML={{ __html: svgContent }}
                        />
                        {isClipped && <ExpandHintBar onPress={openFullscreen} />}
                    </>
                )}
            </View>

            <MermaidFullscreenModal
                visible={fullscreenVisible}
                content={content}
                svgContent={svgContent}
                onClose={closeFullscreen}
            />
        </>
    );
}

function NativeMermaidRenderer({ content }: { content: string }) {
    const { theme } = useUnistyles();
    const webViewRef = React.useRef<WebView>(null);
    const [rendererHtml, setRendererHtml] = React.useState<string | null>(
        () => getCachedMermaidRendererHtmlSync()
    );
    const [webViewKey, setWebViewKey] = React.useState(0);
    const [webViewReady, setWebViewReady] = React.useState(false);
    const [isRendered, setIsRendered] = React.useState(false);
    const [hasError, setHasError] = React.useState(false);
    const initialLayout = React.useMemo(() => getInitialInlineMermaidLayout(content), [content]);
    const [height, setHeight] = React.useState(
        () => initialLayout?.height ?? DEFAULT_INLINE_MERMAID_HEIGHT
    );
    const [isClipped, setIsClipped] = React.useState(() => initialLayout?.clipped ?? false);
    const [fullscreenVisible, setFullscreenVisible] = React.useState(false);
    const hasRenderedOnceRef = React.useRef(false);
    const prevContentRef = React.useRef(content);
    const containerWidthRef = React.useRef(0);
    const contentRef = React.useRef(content);
    contentRef.current = content;

    const mermaidTheme = getMermaidThemeName(theme.dark);
    const backgroundColor = theme.colors.surfaceHighest;

    // Immediately snap height on recycled list items when cached size is available.
    React.useEffect(() => {
        const predicted = getInitialInlineMermaidLayout(
            content,
            containerWidthRef.current > 0 ? containerWidthRef.current : undefined
        );
        if (predicted) {
            setHeight(predicted.height);
            setIsClipped(predicted.clipped);
        }
    }, [content]);

    const handleCardLayout = React.useCallback(
        (event: { nativeEvent: { layout: { width: number } } }) => {
            const width = event.nativeEvent.layout.width;
            if (width <= 0) return;
            containerWidthRef.current = width;
            if (isRendered) return;
            const predicted = getInitialInlineMermaidLayout(contentRef.current, width);
            if (predicted) {
                setHeight(predicted.height);
                setIsClipped(predicted.clipped);
            }
        },
        [isRendered]
    );

    React.useEffect(() => {
        if (rendererHtml) return;
        let cancelled = false;
        void loadMermaidRendererHtml()
            .then((html) => {
                if (!cancelled) setRendererHtml(html);
            })
            .catch((error) => {
                if (!cancelled) {
                    console.warn(
                        `[Mermaid] ${t('markdown.mermaidRenderFailed')}: ${error instanceof Error ? error.message : String(error)}`
                    );
                    setHasError(true);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [rendererHtml]);

    React.useEffect(() => {
        if (!webViewReady) return;
        const prev = prevContentRef.current;
        prevContentRef.current = content;
        // Only debounce incremental streaming edits; recycled/static diagrams render immediately.
        const isIncrementalStream =
            hasRenderedOnceRef.current &&
            prev !== content &&
            content.length > prev.length &&
            content.startsWith(prev);
        const delay = isIncrementalStream ? STREAM_DEBOUNCE_MS : 0;
        const timer = setTimeout(() => {
            const script = buildWebViewCommandScript({
                type: 'render',
                code: content,
                theme: mermaidTheme,
                backgroundColor,
                mode: 'inline',
                maxInlineHeight: MAX_INLINE_MERMAID_HEIGHT,
            });
            webViewRef.current?.injectJavaScript(script);
        }, delay);
        return () => clearTimeout(timer);
    }, [webViewReady, content, mermaidTheme, backgroundColor]);

    const source = React.useMemo(
        () => (rendererHtml ? { html: rendererHtml } : null),
        [rendererHtml]
    );

    const openFullscreen = React.useCallback(() => {
        setFullscreenVisible(true);
    }, []);

    const closeFullscreen = React.useCallback(() => {
        setFullscreenVisible(false);
    }, []);

    const handleShouldStartLoadWithRequest = React.useCallback(
        (request: { url: string }) =>
            request.url === 'about:blank' || request.url === 'about:srcdoc',
        []
    );

    const handleWebViewError = React.useCallback(() => {
        setHasError(true);
    }, []);

    const handleProcessTerminated = React.useCallback(() => {
        setWebViewReady(false);
        setIsRendered(false);
        setWebViewKey((prev) => prev + 1);
    }, []);

    const handleMessage = React.useCallback((event: WebViewMessageEvent) => {
        const parsed = parseMermaidWebViewEvent(event.nativeEvent.data);
        if (!parsed) return;
        if (parsed.type === 'ready') {
            setWebViewReady(true);
        } else if (parsed.type === 'rendered') {
            hasRenderedOnceRef.current = true;
            const nextHeight = Math.min(parsed.height, MAX_INLINE_MERMAID_HEIGHT);
            setIsRendered(true);
            setHasError(false);
            setHeight(nextHeight);
            setIsClipped(parsed.clipped);
            saveCachedMermaidSize(contentRef.current, {
                svgWidth: parsed.svgWidth,
                svgHeight: parsed.svgHeight,
                inlineHeight: nextHeight,
                clipped: parsed.clipped,
            });
        } else if (parsed.type === 'tap') {
            setFullscreenVisible(true);
        } else if (parsed.type === 'error') {
            hasRenderedOnceRef.current = true;
            setIsRendered(true);
            setHasError(true);
        }
    }, []);

    return (
        <>
            <View style={[style.container, style.card]} onLayout={handleCardLayout}>
                <MermaidCardHeader
                    content={content}
                    canExpand={isRendered && !hasError}
                    onExpand={openFullscreen}
                />
                {hasError && (
                    <View style={style.errorContent}>
                        <Text style={style.errorText}>{t('markdown.mermaidSyntaxError')}</Text>
                        <View style={style.codeBlock}>
                            <Text style={style.codeText}>{content}</Text>
                        </View>
                    </View>
                )}
                {/* Keep WebView warm even on transient syntax errors while streaming */}
                <View style={[style.webViewFrame, hasError ? style.webViewHidden : { height }]}>
                    {source && (
                        <WebView
                            key={webViewKey}
                            ref={webViewRef}
                            source={source}
                            containerStyle={style.webViewContainer}
                            style={[style.webView, { backgroundColor }]}
                            originWhitelist={['*']}
                            onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
                            javaScriptEnabled={true}
                            javaScriptCanOpenWindowsAutomatically={false}
                            allowFileAccess={false}
                            allowFileAccessFromFileURLs={false}
                            allowUniversalAccessFromFileURLs={false}
                            sharedCookiesEnabled={false}
                            thirdPartyCookiesEnabled={false}
                            domStorageEnabled={false}
                            mixedContentMode="never"
                            setSupportMultipleWindows={false}
                            scrollEnabled={false}
                            bounces={false}
                            overScrollMode="never"
                            showsHorizontalScrollIndicator={false}
                            showsVerticalScrollIndicator={false}
                            onMessage={handleMessage}
                            onError={handleWebViewError}
                            onContentProcessDidTerminate={handleProcessTerminated}
                            onRenderProcessGone={handleProcessTerminated}
                        />
                    )}
                    {!isRendered && !hasError && (
                        <View style={[style.loadingOverlay, { backgroundColor }]}>
                            <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        </View>
                    )}
                </View>
                {isClipped && !hasError && <ExpandHintBar onPress={openFullscreen} />}
            </View>

            <MermaidFullscreenModal
                visible={fullscreenVisible}
                content={content}
                onClose={closeFullscreen}
            />
        </>
    );
}

const style = StyleSheet.create((theme) => ({
    container: {
        marginVertical: 8,
        width: '100%',
        alignSelf: 'stretch',
    },
    card: {
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 8,
        overflow: 'hidden',
    },
    cardHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 12,
        paddingTop: 8,
        paddingBottom: 6,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    cardLabel: {
        ...Typography.mono(),
        color: theme.colors.textSecondary,
        fontSize: 12,
    },
    cardActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    headerActionButton: {
        padding: 4,
        borderRadius: 6,
    },
    headerActionButtonPressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    webViewFrame: {
        width: '100%',
        position: 'relative',
    },
    webViewHidden: {
        height: 0,
        overflow: 'hidden',
        opacity: 0,
    },
    webViewContainer: {
        flex: 1,
        width: '100%',
    },
    webView: {
        flex: 1,
        width: '100%',
    },
    loadingContainer: {
        justifyContent: 'center',
        alignItems: 'center',
        height: 120,
    },
    loadingOverlay: {
        ...StyleSheet.absoluteFillObject,
        justifyContent: 'center',
        alignItems: 'center',
    },
    expandHintBar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: 7,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        backgroundColor: theme.colors.surfaceHigh,
    },
    expandHintBarPressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    expandHintText: {
        ...Typography.default(),
        color: theme.colors.textSecondary,
        fontSize: 12,
    },
    errorContent: {
        flexDirection: 'column',
        gap: 10,
        padding: 12,
    },
    errorText: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
        fontSize: 14,
    },
    codeBlock: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 6,
        padding: 12,
    },
    codeText: {
        ...Typography.mono(),
        color: theme.colors.text,
        fontSize: 13,
        lineHeight: 20,
    },
}));
