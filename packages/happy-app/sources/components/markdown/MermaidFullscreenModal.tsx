import * as React from 'react';
import {
    ActivityIndicator,
    Modal as NativeModal,
    Platform,
    Pressable,
    ScrollView,
    Text,
    View,
} from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { KeyboardController } from 'react-native-keyboard-controller';
import * as Clipboard from 'expo-clipboard';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { Typography } from '@/constants/Typography';
import { SimpleSyntaxHighlighter } from '@/components/SimpleSyntaxHighlighter';
import { hapticsLight } from '@/components/haptics';
import { showCopiedToast } from '@/components/Toast';
import { Modal } from '@/modal';
import { t } from '@/text';
import {
    getCachedMermaidRendererHtmlSync,
    loadMermaidRendererHtml,
} from './mermaidAsset';
import {
    buildWebViewCommandScript,
    computeFitTransform,
    getMermaidThemeName,
    getRelativeZoomPercent,
    normalizeSvgForViewport,
    parseMermaidWebViewEvent,
    renderMermaidSvgOnWeb,
    zoomAroundPoint,
    type DiagramTransform,
    type MermaidWebViewCommand,
} from './mermaidUtils';

export type MermaidFullscreenModalProps = {
    visible: boolean;
    content: string;
    /** Pre-rendered SVG on Web so fullscreen opens immediately. */
    svgContent?: string | null;
    onClose: () => void;
};

const ZOOM_STEP = 1.35;

export const MermaidFullscreenModal = React.memo(function MermaidFullscreenModal({
    visible,
    content,
    svgContent,
    onClose,
}: MermaidFullscreenModalProps) {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const [iosModalVisible, setIosModalVisible] = React.useState(false);
    const [viewMode, setViewMode] = React.useState<'diagram' | 'source'>('diagram');
    const [zoomPercent, setZoomPercent] = React.useState(100);
    const [hasError, setHasError] = React.useState(false);

    const modalVisible = Platform.OS === 'ios' ? iosModalVisible : visible;
    const canvasBackground = theme.dark ? '#141416' : '#ffffff';

    const zoomHandlersRef = React.useRef<{
        zoomIn: () => void;
        zoomOut: () => void;
        resetZoom: () => void;
    }>({
        zoomIn: () => {},
        zoomOut: () => {},
        resetZoom: () => {},
    });

    React.useEffect(() => {
        if (visible) {
            setViewMode('diagram');
            setZoomPercent(100);
            setHasError(false);
        }
    }, [visible, content]);

    React.useEffect(() => {
        if (Platform.OS !== 'ios') return;
        if (!visible) {
            setIosModalVisible(false);
            return;
        }
        let cancelled = false;
        const present = async () => {
            if (KeyboardController.isVisible()) {
                await KeyboardController.dismiss();
            }
            if (!cancelled) setIosModalVisible(true);
        };
        void present();
        return () => {
            cancelled = true;
        };
    }, [visible]);

    // Web keyboard shortcuts: Esc to close, +/- to zoom, 0 to reset.
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !modalVisible) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                return;
            }
            if (viewMode !== 'diagram' || hasError) return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key === '+' || event.key === '=') {
                event.preventDefault();
                zoomHandlersRef.current.zoomIn();
            } else if (event.key === '-' || event.key === '_') {
                event.preventDefault();
                zoomHandlersRef.current.zoomOut();
            } else if (event.key === '0') {
                event.preventDefault();
                zoomHandlersRef.current.resetZoom();
            }
        };
        window.addEventListener('keydown', handleKeyDown, { capture: true });
        return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
    }, [modalVisible, onClose, viewMode, hasError]);

    const handleCopySource = React.useCallback(async () => {
        try {
            await Clipboard.setStringAsync(content);
            hapticsLight();
            showCopiedToast();
        } catch (error) {
            console.error('Failed to copy mermaid source:', error);
            Modal.alert(t('common.error'), t('markdown.copyFailed'), [{ text: t('common.ok'), style: 'cancel' }]);
        }
    }, [content]);

    const toggleViewMode = React.useCallback(() => {
        setViewMode((prev) => (prev === 'diagram' ? 'source' : 'diagram'));
    }, []);

    if (!modalVisible) return null;

    const showZoomBar = viewMode === 'diagram' && !hasError;

    return (
        <NativeModal
            visible={modalVisible}
            transparent={false}
            animationType="fade"
            presentationStyle="fullScreen"
            statusBarTranslucent={Platform.OS === 'android'}
            onRequestClose={onClose}
        >
            <View style={[styles.root, { backgroundColor: canvasBackground }]}>
                {/* Header toolbar */}
                <View
                    style={[
                        styles.header,
                        {
                            paddingTop: Math.max(insets.top, 8) + 4,
                            paddingLeft: Math.max(insets.left, 12),
                            paddingRight: Math.max(insets.right, 12),
                            backgroundColor: theme.colors.surface,
                            borderBottomColor: theme.colors.divider,
                        },
                    ]}
                >
                    <View style={styles.headerLeft}>
                        <Text style={[styles.headerTitle, { color: theme.colors.text }]}>
                            Mermaid
                        </Text>
                        {showZoomBar && (
                            <View style={[styles.zoomBadge, { backgroundColor: theme.colors.surfaceHighest }]}>
                                <Text style={[styles.zoomBadgeText, { color: theme.colors.textSecondary }]}>
                                    {zoomPercent}%
                                </Text>
                            </View>
                        )}
                    </View>

                    <View style={styles.headerActions}>
                        <Pressable
                            style={({ pressed }) => [
                                styles.iconButton,
                                pressed && { backgroundColor: theme.colors.surfacePressed },
                            ]}
                            onPress={toggleViewMode}
                            hitSlop={6}
                            accessibilityRole="button"
                            accessibilityLabel={
                                viewMode === 'diagram'
                                    ? t('markdown.mermaidViewSource')
                                    : t('markdown.mermaidViewDiagram')
                            }
                            {...(Platform.OS === 'web'
                                ? {
                                    title:
                                        viewMode === 'diagram'
                                            ? t('markdown.mermaidViewSource')
                                            : t('markdown.mermaidViewDiagram'),
                                }
                                : {})}
                        >
                            <Ionicons
                                name={viewMode === 'diagram' ? 'code-slash-outline' : 'eye-outline'}
                                size={20}
                                color={theme.colors.text}
                            />
                        </Pressable>

                        <Pressable
                            style={({ pressed }) => [
                                styles.iconButton,
                                pressed && { backgroundColor: theme.colors.surfacePressed },
                            ]}
                            onPress={handleCopySource}
                            hitSlop={6}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.copy')}
                            {...(Platform.OS === 'web' ? { title: t('common.copy') } : {})}
                        >
                            <Ionicons name="copy-outline" size={19} color={theme.colors.text} />
                        </Pressable>

                        <Pressable
                            style={({ pressed }) => [
                                styles.iconButton,
                                pressed && { backgroundColor: theme.colors.surfacePressed },
                            ]}
                            onPress={onClose}
                            hitSlop={6}
                            accessibilityRole="button"
                            accessibilityLabel={t('markdown.mermaidClose')}
                            {...(Platform.OS === 'web' ? { title: t('markdown.mermaidClose') } : {})}
                        >
                            <Ionicons name="close" size={24} color={theme.colors.text} />
                        </Pressable>
                    </View>
                </View>

                {/* Main body */}
                <View style={styles.body}>
                    {viewMode === 'source' ? (
                        <ScrollView
                            style={styles.sourceScroll}
                            contentContainerStyle={[
                                styles.sourceContent,
                                {
                                    paddingBottom: Math.max(insets.bottom, 16) + 16,
                                    paddingLeft: Math.max(insets.left, 16),
                                    paddingRight: Math.max(insets.right, 16),
                                },
                            ]}
                        >
                            <ScrollView horizontal showsHorizontalScrollIndicator={true}>
                                <SimpleSyntaxHighlighter
                                    code={content}
                                    language="mermaid"
                                    selectable={true}
                                />
                            </ScrollView>
                        </ScrollView>
                    ) : Platform.OS === 'web' ? (
                        <WebFullscreenCanvas
                            content={content}
                            initialSvg={svgContent ?? null}
                            isDark={theme.dark}
                            backgroundColor={canvasBackground}
                            zoomHandlersRef={zoomHandlersRef}
                            onZoomChange={setZoomPercent}
                            onErrorChange={setHasError}
                        />
                    ) : (
                        <NativeFullscreenCanvas
                            content={content}
                            isDark={theme.dark}
                            backgroundColor={canvasBackground}
                            zoomHandlersRef={zoomHandlersRef}
                            onZoomChange={setZoomPercent}
                            onErrorChange={setHasError}
                        />
                    )}

                    {/* Floating zoom control pill */}
                    {showZoomBar && (
                        <View
                            pointerEvents="box-none"
                            style={[
                                styles.zoomBarWrapper,
                                { bottom: Math.max(insets.bottom, 12) + 12 },
                            ]}
                        >
                            <View
                                style={[
                                    styles.zoomBar,
                                    {
                                        backgroundColor: theme.colors.surface,
                                        borderColor: theme.colors.divider,
                                    },
                                ]}
                            >
                                <Pressable
                                    style={({ pressed }) => [
                                        styles.zoomButton,
                                        pressed && { backgroundColor: theme.colors.surfacePressed },
                                    ]}
                                    onPress={() => zoomHandlersRef.current.zoomOut()}
                                    accessibilityRole="button"
                                    accessibilityLabel={t('files.preview.zoomOut')}
                                    {...(Platform.OS === 'web' ? { title: t('files.preview.zoomOut') } : {})}
                                >
                                    <Ionicons name="remove" size={20} color={theme.colors.text} />
                                </Pressable>

                                <Pressable
                                    style={({ pressed }) => [
                                        styles.zoomResetButton,
                                        pressed && { backgroundColor: theme.colors.surfacePressed },
                                    ]}
                                    onPress={() => zoomHandlersRef.current.resetZoom()}
                                    accessibilityRole="button"
                                    accessibilityLabel={t('markdown.mermaidResetZoom')}
                                    {...(Platform.OS === 'web' ? { title: t('markdown.mermaidResetZoom') } : {})}
                                >
                                    <Ionicons name="scan-outline" size={16} color={theme.colors.textSecondary} />
                                    <Text style={[styles.zoomResetText, { color: theme.colors.text }]}>
                                        {zoomPercent}%
                                    </Text>
                                </Pressable>

                                <Pressable
                                    style={({ pressed }) => [
                                        styles.zoomButton,
                                        pressed && { backgroundColor: theme.colors.surfacePressed },
                                    ]}
                                    onPress={() => zoomHandlersRef.current.zoomIn()}
                                    accessibilityRole="button"
                                    accessibilityLabel={t('files.preview.zoomIn')}
                                    {...(Platform.OS === 'web' ? { title: t('files.preview.zoomIn') } : {})}
                                >
                                    <Ionicons name="add" size={20} color={theme.colors.text} />
                                </Pressable>
                            </View>
                        </View>
                    )}
                </View>
            </View>
        </NativeModal>
    );
});

type FullscreenCanvasProps = {
    content: string;
    isDark: boolean;
    backgroundColor: string;
    zoomHandlersRef: React.MutableRefObject<{
        zoomIn: () => void;
        zoomOut: () => void;
        resetZoom: () => void;
    }>;
    onZoomChange: (percent: number) => void;
    onErrorChange: (hasError: boolean) => void;
};

function WebFullscreenCanvas({
    content,
    initialSvg,
    isDark,
    backgroundColor,
    zoomHandlersRef,
    onZoomChange,
    onErrorChange,
}: FullscreenCanvasProps & { initialSvg: string | null }) {
    const { theme } = useUnistyles();
    const reactId = React.useId();
    const [svg, setSvg] = React.useState<string | null>(initialSvg);
    const [hasError, setHasError] = React.useState(false);

    const viewportRef = React.useRef<HTMLDivElement | null>(null);
    const stageRef = React.useRef<HTMLDivElement | null>(null);
    const dragRef = React.useRef<{
        pointerId: number;
        startX: number;
        startY: number;
        startTx: number;
        startTy: number;
    } | null>(null);

    const transformRef = React.useRef<DiagramTransform>(
        computeFitTransform(800, 600, 400, 300)
    );
    const pendingFrameRef = React.useRef<number | null>(null);
    const pendingAnimateRef = React.useRef(false);
    const lastReportedZoomRef = React.useRef(-1);

    const normalizedSvg = React.useMemo(
        () => (svg ? normalizeSvgForViewport(svg) : null),
        [svg]
    );
    const svgInnerHtml = React.useMemo(
        () => (svg ? { __html: normalizedSvg ? normalizedSvg.svg : svg } : null),
        [svg, normalizedSvg]
    );

    const svgDimsRef = React.useRef<{ width: number; height: number }>({
        width: normalizedSvg?.width ?? 400,
        height: normalizedSvg?.height ?? 300,
    });

    const flushStageDom = React.useCallback(
        (animate: boolean) => {
            const stage = stageRef.current;
            if (!stage) return;
            const current = transformRef.current;
            const dims = svgDimsRef.current;
            stage.style.transition = animate
                ? 'width 180ms cubic-bezier(0.2, 0.8, 0.2, 1), height 180ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)'
                : 'none';
            stage.style.width = `${(dims.width * current.scale).toFixed(2)}px`;
            stage.style.height = `${(dims.height * current.scale).toFixed(2)}px`;
            stage.style.transform = `translate(${current.tx.toFixed(2)}px, ${current.ty.toFixed(2)}px)`;

            const pct = getRelativeZoomPercent(current);
            if (pct !== lastReportedZoomRef.current) {
                lastReportedZoomRef.current = pct;
                onZoomChange(pct);
            }
        },
        [onZoomChange]
    );

    const scheduleStageDom = React.useCallback(
        (next: DiagramTransform, animate: boolean) => {
            transformRef.current = next;
            pendingAnimateRef.current = animate;
            if (pendingFrameRef.current !== null) return;
            pendingFrameRef.current = requestAnimationFrame(() => {
                pendingFrameRef.current = null;
                flushStageDom(pendingAnimateRef.current);
            });
        },
        [flushStageDom]
    );

    React.useEffect(() => {
        return () => {
            if (pendingFrameRef.current !== null) {
                cancelAnimationFrame(pendingFrameRef.current);
                pendingFrameRef.current = null;
            }
        };
    }, []);

    React.useEffect(() => {
        if (initialSvg) {
            setSvg(initialSvg);
            setHasError(false);
            onErrorChange(false);
            return;
        }
        let cancelled = false;
        setHasError(false);
        onErrorChange(false);
        void renderMermaidSvgOnWeb(content, getMermaidThemeName(isDark), reactId)
            .then((rendered) => {
                if (!cancelled) {
                    setSvg(rendered);
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setHasError(true);
                    onErrorChange(true);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [content, initialSvg, isDark, onErrorChange, reactId]);

    const applyFit = React.useCallback(
        (animate: boolean, dimsOverride?: { width: number; height: number }) => {
            const vp = viewportRef.current;
            if (!vp) return;
            const rect = vp.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const { width, height } = dimsOverride ?? svgDimsRef.current;
            const next = computeFitTransform(rect.width, rect.height, width, height, {
                top: 24,
                right: 32,
                bottom: 80,
                left: 32,
            });
            transformRef.current = next;
            if (animate) {
                scheduleStageDom(next, true);
            } else {
                flushStageDom(false);
            }
        },
        [flushStageDom, scheduleStageDom]
    );

    // Resolve SVG intrinsic dimensions and fit cleanly into viewport.
    React.useLayoutEffect(() => {
        if (!svg) return;
        let width = normalizedSvg?.width ?? 0;
        let height = normalizedSvg?.height ?? 0;
        if ((width <= 0 || height <= 0) && stageRef.current) {
            const svgEl = stageRef.current.querySelector('svg');
            if (svgEl) {
                const rect = svgEl.getBoundingClientRect();
                width = rect.width > 0 ? rect.width : 400;
                height = rect.height > 0 ? rect.height : 300;
            }
        }
        if (width <= 0 || height <= 0) {
            width = 400;
            height = 300;
        }
        const dims = { width, height };
        svgDimsRef.current = dims;
        applyFit(false, dims);
    }, [svg, normalizedSvg, applyFit]);

    // Refit on viewport resize.
    React.useEffect(() => {
        const vp = viewportRef.current;
        if (!vp || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => {
            applyFit(false);
        });
        observer.observe(vp);
        return () => observer.disconnect();
    }, [applyFit, svg]);

    // Register toolbar zoom actions.
    React.useEffect(() => {
        const zoomByCenter = (factor: number) => {
            const vp = viewportRef.current;
            if (!vp) return;
            const rect = vp.getBoundingClientRect();
            const current = transformRef.current;
            const next = zoomAroundPoint(current, current.scale * factor, rect.width / 2, rect.height / 2);
            scheduleStageDom(next, true);
        };
        zoomHandlersRef.current = {
            zoomIn: () => zoomByCenter(ZOOM_STEP),
            zoomOut: () => zoomByCenter(1 / ZOOM_STEP),
            resetZoom: () => applyFit(true),
        };
    }, [applyFit, scheduleStageDom, zoomHandlersRef]);

    // Non-passive wheel listener for smooth focal-point zoom without React re-renders.
    React.useEffect(() => {
        const vp = viewportRef.current;
        if (!vp) return;
        const handleWheel = (event: WheelEvent) => {
            event.preventDefault();
            const rect = vp.getBoundingClientRect();
            const pivotX = event.clientX - rect.left;
            const pivotY = event.clientY - rect.top;
            const sensitivity = event.ctrlKey ? 0.01 : 0.0022;
            const factor = Math.exp(-event.deltaY * sensitivity);
            const current = transformRef.current;
            const next = zoomAroundPoint(current, current.scale * factor, pivotX, pivotY);
            scheduleStageDom(next, false);
        };
        vp.addEventListener('wheel', handleWheel, { passive: false });
        return () => vp.removeEventListener('wheel', handleWheel);
    }, [scheduleStageDom, svg]);

    if (hasError) {
        return (
            <ScrollView style={styles.sourceScroll} contentContainerStyle={styles.errorFullContent}>
                <Text style={[styles.errorTitle, { color: theme.colors.text }]}>
                    {t('markdown.mermaidSyntaxError')}
                </Text>
                <View style={[styles.errorCodeBox, { backgroundColor: theme.colors.surfaceHigh }]}>
                    <SimpleSyntaxHighlighter code={content} language="mermaid" selectable={true} />
                </View>
            </ScrollView>
        );
    }

    if (!svg || !svgInnerHtml) {
        return (
            <View style={styles.centered}>
                <ActivityIndicator size="large" color={theme.colors.textSecondary} />
            </View>
        );
    }

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            startTx: transformRef.current.tx,
            startTy: transformRef.current.ty,
        };
        event.currentTarget.style.cursor = 'grabbing';
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        const current = transformRef.current;
        scheduleStageDom(
            {
                ...current,
                tx: drag.startTx + dx,
                ty: drag.startTy + dy,
            },
            false
        );
    };

    const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        dragRef.current = null;
        event.currentTarget.style.cursor = 'grab';
        try {
            event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
            // Pointer capture may already be released.
        }
    };

    const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
        const vp = viewportRef.current;
        if (!vp) return;
        const current = transformRef.current;
        if (current.scale > current.fitScale * 1.15) {
            applyFit(true);
            return;
        }
        const rect = vp.getBoundingClientRect();
        const pivotX = event.clientX - rect.left;
        const pivotY = event.clientY - rect.top;
        const next = zoomAroundPoint(
            current,
            Math.min(current.maxScale, current.fitScale * 2.2),
            pivotX,
            pivotY
        );
        scheduleStageDom(next, true);
    };

    return (
        // @ts-ignore - Web-only DOM container for smooth SVG pan/zoom
        <div
            ref={viewportRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onDoubleClick={handleDoubleClick}
            style={{
                position: 'relative',
                flex: 1,
                width: '100%',
                height: '100%',
                overflow: 'hidden',
                backgroundColor,
                cursor: 'grab',
                userSelect: 'none',
                touchAction: 'none',
            }}
        >
            {/* @ts-ignore - Web-only crisp SVG viewport layer (resized directly, no bitmap scale blur) */}
            <div
                ref={stageRef}
                style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                }}
                dangerouslySetInnerHTML={svgInnerHtml}
            />
        </div>
    );
}

function NativeFullscreenCanvas({
    content,
    isDark,
    backgroundColor,
    zoomHandlersRef,
    onZoomChange,
    onErrorChange,
}: FullscreenCanvasProps) {
    const { theme } = useUnistyles();
    const webViewRef = React.useRef<WebView>(null);
    const [rendererHtml, setRendererHtml] = React.useState<string | null>(
        () => getCachedMermaidRendererHtmlSync()
    );
    const [webViewKey, setWebViewKey] = React.useState(0);
    const [webViewReady, setWebViewReady] = React.useState(false);
    const [isRendered, setIsRendered] = React.useState(false);
    const [hasError, setHasError] = React.useState(false);

    React.useEffect(() => {
        if (rendererHtml) return;
        let cancelled = false;
        void loadMermaidRendererHtml()
            .then((html) => {
                if (!cancelled) setRendererHtml(html);
            })
            .catch(() => {
                if (!cancelled) {
                    setHasError(true);
                    onErrorChange(true);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [rendererHtml, onErrorChange]);

    const sendCommand = React.useCallback((command: MermaidWebViewCommand) => {
        webViewRef.current?.injectJavaScript(buildWebViewCommandScript(command));
    }, []);

    React.useEffect(() => {
        zoomHandlersRef.current = {
            zoomIn: () => sendCommand({ type: 'zoomIn' }),
            zoomOut: () => sendCommand({ type: 'zoomOut' }),
            resetZoom: () => sendCommand({ type: 'resetZoom' }),
        };
    }, [sendCommand, zoomHandlersRef]);

    React.useEffect(() => {
        if (!webViewReady) return;
        setIsRendered(false);
        setHasError(false);
        onErrorChange(false);
        sendCommand({
            type: 'render',
            code: content,
            theme: getMermaidThemeName(isDark),
            backgroundColor,
            mode: 'fullscreen',
        });
    }, [webViewReady, content, isDark, backgroundColor, sendCommand, onErrorChange]);

    const source = React.useMemo(
        () => (rendererHtml ? { html: rendererHtml } : null),
        [rendererHtml]
    );

    const handleMessage = React.useCallback(
        (event: WebViewMessageEvent) => {
            const parsed = parseMermaidWebViewEvent(event.nativeEvent.data);
            if (!parsed) return;
            if (parsed.type === 'ready') {
                setWebViewReady(true);
            } else if (parsed.type === 'rendered') {
                setIsRendered(true);
                setHasError(false);
                onErrorChange(false);
            } else if (parsed.type === 'zoom') {
                onZoomChange(parsed.scale);
            } else if (parsed.type === 'error') {
                setIsRendered(true);
                setHasError(true);
                onErrorChange(true);
            }
        },
        [onErrorChange, onZoomChange]
    );

    const handleShouldStartLoadWithRequest = React.useCallback(
        (request: { url: string }) =>
            request.url === 'about:blank' || request.url === 'about:srcdoc',
        []
    );

    const handleWebViewError = React.useCallback(() => {
        setHasError(true);
        onErrorChange(true);
    }, [onErrorChange]);

    const handleProcessTerminated = React.useCallback(() => {
        setWebViewReady(false);
        setIsRendered(false);
        setWebViewKey((prev) => prev + 1);
    }, []);

    if (hasError) {
        return (
            <ScrollView style={styles.sourceScroll} contentContainerStyle={styles.errorFullContent}>
                <Text style={[styles.errorTitle, { color: theme.colors.text }]}>
                    {t('markdown.mermaidSyntaxError')}
                </Text>
                <View style={[styles.errorCodeBox, { backgroundColor: theme.colors.surfaceHigh }]}>
                    <SimpleSyntaxHighlighter code={content} language="mermaid" selectable={true} />
                </View>
            </ScrollView>
        );
    }

    if (!source) {
        return (
            <View style={styles.centered}>
                <ActivityIndicator size="large" color={theme.colors.textSecondary} />
            </View>
        );
    }

    return (
        <View style={styles.webViewContainer}>
            <WebView
                key={webViewKey}
                ref={webViewRef}
                source={source}
                style={[styles.webView, { backgroundColor }]}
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
            {!isRendered && (
                <View style={[styles.loadingOverlay, { backgroundColor }]}>
                    <ActivityIndicator size="large" color={theme.colors.textSecondary} />
                </View>
            )}
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingBottom: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    headerTitle: {
        ...Typography.default('semiBold'),
        fontSize: 16,
    },
    zoomBadge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 6,
    },
    zoomBadgeText: {
        ...Typography.mono(),
        fontSize: 12,
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    iconButton: {
        width: 36,
        height: 36,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    body: {
        flex: 1,
        position: 'relative',
    },
    webViewContainer: {
        flex: 1,
        position: 'relative',
    },
    webView: {
        flex: 1,
    },
    loadingOverlay: {
        ...StyleSheet.absoluteFillObject,
        alignItems: 'center',
        justifyContent: 'center',
    },
    centered: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    sourceScroll: {
        flex: 1,
    },
    sourceContent: {
        paddingTop: 16,
    },
    errorFullContent: {
        padding: 20,
        gap: 12,
    },
    errorTitle: {
        ...Typography.default('semiBold'),
        fontSize: 16,
    },
    errorCodeBox: {
        borderRadius: 8,
        padding: 14,
    },
    zoomBarWrapper: {
        position: 'absolute',
        left: 0,
        right: 0,
        alignItems: 'center',
    },
    zoomBar: {
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
        paddingHorizontal: 4,
        paddingVertical: 4,
        gap: 2,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.14,
        shadowRadius: 8,
        elevation: 4,
    },
    zoomButton: {
        width: 36,
        height: 32,
        borderRadius: 999,
        alignItems: 'center',
        justifyContent: 'center',
    },
    zoomResetButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        height: 32,
        paddingHorizontal: 10,
        borderRadius: 999,
    },
    zoomResetText: {
        ...Typography.mono(),
        fontSize: 13,
    },
}));
