import { MarkdownSpan, OptionItem as OptionItemData, parseMarkdown } from './parseMarkdown';
import { resolveMarkdownLink, type ResolvedLocalLinkTarget } from './markdownLinkUtils';
import {
    getCachedLocalPathKind,
    resolveAmbiguousLocalLinkRoute,
} from '@/utils/sessionDirectoryNavigation';
import { useWebHorizontalScroll } from '@/hooks/useWebHorizontalScroll';
import { useIsTouchDevice } from '@/hooks/useIsTouchDevice';
import { Link } from 'expo-router';
import * as React from 'react';
import { Pressable, ScrollView, View, Platform, ActivityIndicator, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { Image } from 'expo-image';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '../StyledText';
import { Typography } from '@/constants/Typography';
import { SimpleSyntaxHighlighter } from '../SimpleSyntaxHighlighter';
import { Modal } from '@/modal';
import { storeTempText } from '@/sync/persistence';
import { useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { hapticsLight } from '@/components/haptics';
import { showCopiedToast } from '@/components/Toast';
import { MermaidRenderer } from './MermaidRenderer';
import { TableFullscreenModal } from './TableFullscreenModal';
import { ImageViewer } from '@/components/ImageViewer';
import { t } from '@/text';
import { LongPressCopy } from '@/components/LongPressCopy';
import { SharedImage as SharedImageView, SharedFileCard } from '@/components/sharedFiles/SharedFiles';
import { calculateChatImageSize, chatImageHitSlop, resolveChatImageMaxWidth } from '@/components/sharedFiles/chatImageSize';
import { useSessionImageGallery } from '@/components/SessionImageGalleryContext';
import { showsAsImage } from 'happy-wire';
import { localImagePathFromMarkdownUrl, type SharedImage } from 'happy-wire';

// Option type for callback
export type Option = {
    title: string;
    destructive?: boolean;
};

// Loading state for options - tracks which option is loading (by index)
export type OptionsLoadingState = {
    loadingIndex: number | null;
};

export const MarkdownView = React.memo((props: {
    markdown: string;
    /** What long-press opens for selection, read at the moment of the press; defaults to `markdown`. */
    getSelectionMarkdown?: () => string;
    onOptionPress?: (option: Option, allOptions: OptionItemData[]) => void;
    onOptionLongPress?: (option: Option, allOptions: OptionItemData[]) => void;
    optionsLoadingState?: OptionsLoadingState;
    sessionId?: string;
    messageId?: string;
    sessionWorkingDirectory?: string | null;
    sessionHomeDirectory?: string | null;
    hideOptions?: boolean;
    /** Local images the reply embeds, as the CLI granted them; drawn from the session's machine. */
    sharedImages?: SharedImage[];
}) => {
    const gallery = useSessionImageGallery();
    const useSessionGallery = !!(gallery && props.messageId);
    const blocks = React.useMemo(() => parseMarkdown(props.markdown), [props.markdown]);
    const sharedImages = React.useMemo(() => ({
        sessionId: props.sessionId,
        messageId: props.messageId,
        bySrc: new Map((props.sharedImages ?? []).map((image) => [image.src, image])),
    }), [props.sessionId, props.messageId, props.sharedImages]);

    const allImageUrls = React.useMemo(() => {
        if (useSessionGallery) return [];
        const urls: string[] = [];
        for (const block of blocks) {
            if (block.type === 'image') {
                urls.push(block.url);
            } else if (block.type === 'text' || block.type === 'header') {
                for (const span of block.content) {
                    if (span.imageUrl) urls.push(span.imageUrl);
                }
            }
        }
        // A shared image opens its own original, fetched from the machine
        return urls.filter((url) => !localImagePathFromMarkdownUrl(url));
    }, [blocks, useSessionGallery]);

    const [viewerVisible, setViewerVisible] = React.useState(false);
    const [viewerIndex, setViewerIndex] = React.useState(0);

    const onImagePress = React.useCallback((url: string, slot: string, alt?: string) => {
        if (gallery && props.messageId) {
            gallery.open({ kind: 'markdown-url', messageId: props.messageId, slot, url, alt });
            return;
        }
        const idx = allImageUrls.indexOf(url);
        setViewerIndex(idx >= 0 ? idx : 0);
        setViewerVisible(true);
    }, [allImageUrls, gallery, props.messageId]);

    const viewerImages = React.useMemo(() => allImageUrls.map((uri) => ({ uri })), [allImageUrls]);

    const selectable = Platform.OS === 'web';
    const router = useRouter();
    const pendingLocalLinkRef = React.useRef<string | null>(null);
    const onAmbiguousLocalLinkPress = React.useCallback((target: ResolvedLocalLinkTarget) => {
        const key = `${target.sessionId}:${target.path}`;
        if (pendingLocalLinkRef.current === key) {
            return;
        }
        pendingLocalLinkRef.current = key;
        void resolveAmbiguousLocalLinkRoute(target).then((href) => {
            if (pendingLocalLinkRef.current === key) {
                pendingLocalLinkRef.current = null;
            }
            router.push(href as any);
        });
    }, [router]);
    const onLocalLinkNavigate = React.useCallback((href: string) => {
        router.push(href as any);
    }, [router]);
    const linkContext = React.useMemo(() => ({
        sessionId: props.sessionId,
        sessionWorkingDirectory: props.sessionWorkingDirectory ?? null,
        sessionHomeDirectory: props.sessionHomeDirectory ?? null,
        onAmbiguousLocalLinkPress,
        onLocalLinkNavigate,
    }), [props.sessionId, props.sessionWorkingDirectory, props.sessionHomeDirectory, onAmbiguousLocalLinkPress, onLocalLinkNavigate]);

    const handleLongPress = React.useCallback(() => {
        try {
            const textId = storeTempText(props.getSelectionMarkdown?.() ?? props.markdown);
            router.push({ pathname: '/text-selection', params: { textId, format: 'markdown' } });
        } catch (error) {
            console.error('Error storing text for selection:', error);
            Modal.alert('Error', 'Failed to open text selection. Please try again.');
        }
    }, [props.getSelectionMarkdown, props.markdown, router]);

    const handleLongPressRef = React.useRef(handleLongPress);
    handleLongPressRef.current = handleLongPress;
    // Keep a single stable Gesture instance across streaming token updates so Android RNGH does
    // not tear down and re-register native gesture handlers on every chunk.
    const longPressGesture = React.useMemo(
        () => Gesture.LongPress()
            .minDuration(500)
            .onStart(() => {
                handleLongPressRef.current();
            })
            .runOnJS(true),
        [],
    );

    // Separate blocks into groups: options blocks need to be outside the parent GestureDetector
    // to prevent long press conflicts
    const renderBlockContent = (block: typeof blocks[number], index: number) => {
        if (block.type === 'text') {
            return <RenderTextBlock spans={block.content} blockIndex={index} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} />;
        } else if (block.type === 'header') {
            return <RenderHeaderBlock level={block.level} spans={block.content} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} />;
        } else if (block.type === 'horizontal-rule') {
            return <View style={style.horizontalRule} key={index} />;
        } else if (block.type === 'list') {
            return <RenderListBlock items={block.items} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} />;
        } else if (block.type === 'numbered-list') {
            return <RenderNumberedListBlock items={block.items} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} />;
        } else if (block.type === 'code-block') {
            return <RenderCodeBlock content={block.content} language={block.language} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} />;
        } else if (block.type === 'mermaid') {
            return <MermaidRenderer content={block.content} key={index} />;
        } else if (block.type === 'options') {
            if (props.hideOptions) return null;
            return <RenderOptionsBlock items={block.items} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} onOptionPress={props.onOptionPress} onOptionLongPress={props.onOptionLongPress} optionsLoadingState={props.optionsLoadingState} />;
        } else if (block.type === 'blockquote') {
            return <RenderBlockquoteBlock content={block.content} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} />;
        } else if (block.type === 'image') {
            return <RenderImageBlock url={block.url} alt={block.alt} slot={`${index}`} key={index} />;
        } else if (block.type === 'table') {
            return <RenderTableBlock headers={block.headers} rows={block.rows} raw={block.raw} key={index} first={index === 0} last={index === blocks.length - 1} />;
        } else {
            return null;
        }
    };

    const renderContent = () => {
        return (
            <View style={{ width: '100%', alignSelf: 'stretch' }}>
                {blocks.map((block, index) => renderBlockContent(block, index))}
            </View>
        );
    };

    // For web, render everything normally with native text selection
    if (Platform.OS === 'web') {
        return (
            <MarkdownLinkContext.Provider value={linkContext}>
                <MarkdownImageContext.Provider value={onImagePress}>
                    <SharedImagesContext.Provider value={sharedImages}>
                        {renderContent()}
                        {!useSessionGallery && viewerImages.length > 0 && (
                            <ImageViewer images={viewerImages} initialIndex={viewerIndex} visible={viewerVisible} onClose={() => setViewerVisible(false)} />
                        )}
                    </SharedImagesContext.Provider>
                </MarkdownImageContext.Provider>
            </MarkdownLinkContext.Provider>
        );
    }

    // For mobile, we need to render options blocks OUTSIDE
    // the parent GestureDetector to prevent long press conflicts

    // Group consecutive non-options blocks together, render options separately
    const elements: React.ReactNode[] = [];
    let currentNonOptionsGroup: { block: typeof blocks[number], index: number }[] = [];

    const flushNonOptionsGroup = () => {
        if (currentNonOptionsGroup.length > 0) {
            const groupKey = `group-${currentNonOptionsGroup[0].index}`;
            elements.push(
                <GestureDetector gesture={longPressGesture} key={groupKey}>
                    <View style={{ width: '100%' }}>
                        {currentNonOptionsGroup.map(({ block, index }) => renderBlockContent(block, index))}
                    </View>
                </GestureDetector>
            );
            currentNonOptionsGroup = [];
        }
    };

    blocks.forEach((block, index) => {
        if (block.type === 'options' || block.type === 'code-block' || block.type === 'mermaid') {
            if (block.type === 'options' && props.hideOptions) return;
            // Options, code blocks, and Mermaid diagrams handle their own touch/tap gestures
            // rather than opening the full Markdown message through the parent long-press gesture.
            flushNonOptionsGroup();
            // Render the block outside the parent GestureDetector
            elements.push(renderBlockContent(block, index));
        } else {
            // Accumulate non-options blocks
            currentNonOptionsGroup.push({ block, index });
        }
    });

    // Flush remaining non-options blocks
    flushNonOptionsGroup();

    return (
        <MarkdownLinkContext.Provider value={linkContext}>
            <MarkdownImageContext.Provider value={onImagePress}>
                <SharedImagesContext.Provider value={sharedImages}>
                    <View style={{ width: '100%', alignSelf: 'stretch' }}>
                        {elements}
                    </View>
                    {!useSessionGallery && viewerImages.length > 0 && (
                        <ImageViewer images={viewerImages} initialIndex={viewerIndex} visible={viewerVisible} onClose={() => setViewerVisible(false)} />
                    )}
                </SharedImagesContext.Provider>
            </MarkdownImageContext.Provider>
        </MarkdownLinkContext.Provider>
    );
});

const MarkdownLinkContext = React.createContext<{
    sessionId?: string;
    sessionWorkingDirectory?: string | null;
    sessionHomeDirectory?: string | null;
    onAmbiguousLocalLinkPress?: (target: ResolvedLocalLinkTarget) => void;
    onLocalLinkNavigate?: (href: string) => void;
}>({});

const MarkdownImageContext = React.createContext<(url: string, slot: string, alt?: string) => void>(() => {});
const SharedImagesContext = React.createContext<{ sessionId?: string; messageId?: string; bySrc: Map<string, SharedImage> }>({ bySrc: new Map() });

/** A local image the CLI shared, drawn from the machine; null for any other image URL. */
function useSharedMarkdownImage(url: string) {
    const { sessionId, messageId, bySrc } = React.useContext(SharedImagesContext);
    const path = localImagePathFromMarkdownUrl(url);
    const image = path ? bySrc.get(path) : undefined;
    return sessionId && image ? { sessionId, messageId, image } : null;
}

function RenderSharedImage(props: { sessionId: string; messageId?: string; image: SharedImage; alt: string; slot: string }) {
    const gallery = useSessionImageGallery();
    const handlePress = React.useMemo(() => (
        gallery && props.messageId
            ? () => gallery.open({ kind: 'markdown-shared', messageId: props.messageId!, slot: props.slot, file: props.image })
            : undefined
    ), [gallery, props.messageId, props.slot, props.image]);
    return showsAsImage(props.image)
        ? <SharedImageView sessionId={props.sessionId} file={props.image} alt={props.alt} onPress={handlePress} />
        : <SharedFileCard sessionId={props.sessionId} file={props.image} />;
}

const RenderTextBlock = React.memo(function RenderTextBlock(props: { spans: MarkdownSpan[], blockIndex: number, first: boolean, last: boolean, selectable: boolean }) {
    const hasImage = props.spans.some((s) => s.imageUrl);
    if (!hasImage) {
        return <Text selectable={props.selectable} style={[style.text, props.first && style.first, props.last && style.last]}><RenderSpans spans={props.spans} baseStyle={style.text} /></Text>;
    }
    // Split around inline images: render text spans as Text, images as Image
    const groups: Array<{ type: 'text'; spans: MarkdownSpan[] } | { type: 'image'; url: string; alt: string; slot: string }> = [];
    let textGroup: MarkdownSpan[] = [];
    props.spans.forEach((span, spanIndex) => {
        if (span.imageUrl) {
            if (textGroup.length > 0) {
                groups.push({ type: 'text', spans: textGroup });
                textGroup = [];
            }
            groups.push({ type: 'image', url: span.imageUrl, alt: span.text, slot: `${props.blockIndex}:${spanIndex}` });
        } else {
            textGroup.push(span);
        }
    });
    if (textGroup.length > 0) {
        groups.push({ type: 'text', spans: textGroup });
    }
    return (
        <View style={[props.first && style.first, props.last && style.last]}>
            {groups.map((g, i) =>
                g.type === 'image'
                    ? <RenderInlineImage key={i} url={g.url} alt={g.alt} slot={g.slot} />
                    : <Text key={i} selectable={props.selectable} style={style.text}><RenderSpans spans={g.spans} baseStyle={style.text} /></Text>
            )}
        </View>
    );
});

const RenderHeaderBlock = React.memo(function RenderHeaderBlock(props: { level: 1 | 2 | 3 | 4 | 5 | 6, spans: MarkdownSpan[], first: boolean, last: boolean, selectable: boolean }) {
    const s = (style as any)[`header${props.level}`];
    const headerStyle = [style.header, s, props.first && style.first, props.last && style.last];
    return <Text selectable={props.selectable} style={headerStyle}><RenderSpans spans={props.spans} baseStyle={headerStyle} isHeader={true} /></Text>;
});

const RenderListBlock = React.memo(function RenderListBlock(props: { items: { depth: number, spans: MarkdownSpan[] }[], first: boolean, last: boolean, selectable: boolean }) {
    const listStyle = [style.text, style.list];
    return (
        <View style={{ flexDirection: 'column', marginBottom: 8, gap: 1 }}>
            {props.items.map((item, index) => (
                <Text selectable={props.selectable} style={[listStyle, getListItemStyle(item.depth)]} key={index}>- <RenderSpans spans={item.spans} baseStyle={listStyle} /></Text>
            ))}
        </View>
    );
});

const RenderNumberedListBlock = React.memo(function RenderNumberedListBlock(props: { items: { number: number, depth: number, spans: MarkdownSpan[] }[], first: boolean, last: boolean, selectable: boolean }) {
    const listStyle = [style.text, style.list];
    return (
        <View style={{ flexDirection: 'column', marginBottom: 8, gap: 1 }}>
            {props.items.map((item, index) => (
                <Text selectable={props.selectable} style={[listStyle, getListItemStyle(item.depth)]} key={index}>{item.number.toString()}. <RenderSpans spans={item.spans} baseStyle={listStyle} /></Text>
            ))}
        </View>
    );
});

function getListItemStyle(depth: number) {
    if (depth <= 0) return null;
    return { paddingLeft: Math.min(depth, 6) * 18 };
}

// Canonical display names for common languages. Anything not listed falls back
// to first-letter capitalization (e.g. "scala" -> "Scala").
const LANGUAGE_DISPLAY_NAMES: Record<string, string> = Object.assign(Object.create(null), {
    js: 'JavaScript',
    javascript: 'JavaScript',
    mjs: 'JavaScript',
    cjs: 'JavaScript',
    jsx: 'JSX',
    ts: 'TypeScript',
    typescript: 'TypeScript',
    tsx: 'TSX',
    py: 'Python',
    python: 'Python',
    rb: 'Ruby',
    ruby: 'Ruby',
    go: 'Go',
    golang: 'Go',
    rs: 'Rust',
    rust: 'Rust',
    java: 'Java',
    kt: 'Kotlin',
    kotlin: 'Kotlin',
    swift: 'Swift',
    c: 'C',
    h: 'C',
    cpp: 'C++',
    'c++': 'C++',
    cc: 'C++',
    cs: 'C#',
    csharp: 'C#',
    'c#': 'C#',
    objc: 'Objective-C',
    'objective-c': 'Objective-C',
    php: 'PHP',
    html: 'HTML',
    htm: 'HTML',
    css: 'CSS',
    scss: 'SCSS',
    sass: 'Sass',
    less: 'Less',
    json: 'JSON',
    jsonc: 'JSONC',
    json5: 'JSON5',
    yaml: 'YAML',
    yml: 'YAML',
    toml: 'TOML',
    xml: 'XML',
    md: 'Markdown',
    markdown: 'Markdown',
    sql: 'SQL',
    sh: 'Shell',
    shell: 'Shell',
    bash: 'Bash',
    zsh: 'Zsh',
    ps1: 'PowerShell',
    powershell: 'PowerShell',
    dockerfile: 'Dockerfile',
    makefile: 'Makefile',
    graphql: 'GraphQL',
    gql: 'GraphQL',
    proto: 'Protobuf',
    scala: 'Scala',
    dart: 'Dart',
    r: 'R',
    lua: 'Lua',
    perl: 'Perl',
    pl: 'Perl',
    hs: 'Haskell',
    haskell: 'Haskell',
    ex: 'Elixir',
    elixir: 'Elixir',
    erlang: 'Erlang',
    clj: 'Clojure',
    clojure: 'Clojure',
    vue: 'Vue',
    svelte: 'Svelte',
    ini: 'INI',
    diff: 'Diff',
    tex: 'LaTeX',
    latex: 'LaTeX',
    txt: 'Text',
    text: 'Text',
    plain: 'Text',
    plaintext: 'Text',
});

function formatLanguageLabel(language: string | null): string {
    if (!language) return 'Text';
    const normalized = language.trim().toLowerCase();
    if (!normalized) return 'Text';
    return LANGUAGE_DISPLAY_NAMES[normalized] ?? language;
}

const RenderCodeBlock = React.memo(function RenderCodeBlock(props: { content: string, language: string | null, first: boolean, last: boolean, selectable: boolean }) {
    const [isHovered, setIsHovered] = React.useState(false);
    const [isCopyHovered, setIsCopyHovered] = React.useState(false);
    const { scrollViewProps, wheelProps } = useWebHorizontalScroll();
    const { theme } = useUnistyles();

    const displayLanguage = formatLanguageLabel(props.language);

    // Copy icon visibility:
    // - non-web: always at full opacity
    // - web: hidden until the code block is hovered, dimmed (0.6) while hovering
    //   the block, full opacity when hovering the icon itself
    const copyStateStyle = Platform.OS !== 'web'
        ? style.copyButtonVisible
        : !isHovered
            ? style.copyButtonHidden
            : isCopyHovered
                ? style.copyButtonVisible
                : style.copyButtonDimmed;

    const copyCode = React.useCallback(async () => {
        try {
            await Clipboard.setStringAsync(props.content);
            hapticsLight(); showCopiedToast();
        } catch (error) {
            console.error('Failed to copy code:', error);
            Modal.alert(t('common.error'), t('markdown.copyFailed'), [{ text: t('common.ok'), style: 'cancel' }]);
        }
    }, [props.content]);

    return (
        <LongPressCopy text={props.content} language={props.language ?? 'plaintext'}>
            <View
                style={[style.codeBlock, props.first && style.first, props.last && style.last]}
                // @ts-ignore - Web only events
                onMouseEnter={() => setIsHovered(true)}
                // @ts-ignore - Web only events
                onMouseLeave={() => setIsHovered(false)}
                {...wheelProps}
            >
                <View style={style.codeBlockHeader}>
                    <Text selectable={props.selectable} style={style.codeLanguage}>{displayLanguage}</Text>
                    <Pressable
                        style={[style.copyButton, copyStateStyle]}
                        onPress={copyCode}
                        hitSlop={8}
                        accessibilityLabel={t('common.copy')}
                        // @ts-ignore - Web only events
                        onMouseEnter={() => setIsCopyHovered(true)}
                        // @ts-ignore - Web only events
                        onMouseLeave={() => setIsCopyHovered(false)}
                    >
                        <Ionicons name="copy-outline" size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>
                <ScrollView
                    {...scrollViewProps}
                    style={{ flexGrow: 0, flexShrink: 0 }}
                    horizontal={true}
                    contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16 }}
                    showsHorizontalScrollIndicator={false}
                >
                    <SimpleSyntaxHighlighter
                        code={props.content}
                        language={props.language}
                        selectable={props.selectable}
                    />
                </ScrollView>
            </View>
        </LongPressCopy>
    );
});

// Individual option item component to use hooks properly
const OptionItem = React.memo((props: {
    item: OptionItemData,
    index: number,
    isThisLoading: boolean,
    isDisabled: boolean,
    onPress: () => void,
    onLongPress: () => void,
    onContextMenu?: () => void,
}) => {
    const latestRef = React.useRef({
        isDisabled: props.isDisabled,
        onPress: props.onPress,
        onLongPress: props.onLongPress,
    });
    latestRef.current = {
        isDisabled: props.isDisabled,
        onPress: props.onPress,
        onLongPress: props.onLongPress,
    };

    // Keep gesture objects stable across renders so Android RNGH does not re-attach handlers.
    const composedGesture = React.useMemo(() => {
        const longPressGesture = Gesture.LongPress()
            .minDuration(500)
            .onStart(() => {
                if (!latestRef.current.isDisabled) {
                    latestRef.current.onLongPress();
                }
            })
            .runOnJS(true);

        const tapGesture = Gesture.Tap()
            .onEnd(() => {
                if (!latestRef.current.isDisabled) {
                    latestRef.current.onPress();
                }
            })
            .runOnJS(true);

        return Gesture.Race(tapGesture, longPressGesture);
    }, []);

    // Web: right-click mirrors mobile long-press (fill input)
    const webHandlers = Platform.OS === 'web'
        ? {
            onContextMenu: (e: { preventDefault: () => void }) => {
                e.preventDefault();
                if (!props.isDisabled) {
                    props.onContextMenu?.();
                }
            },
        }
        : {};

    return (
        <GestureDetector gesture={composedGesture}>
            <View
                style={[
                    style.optionItem,
                    props.isDisabled && style.optionItemDisabled,
                ]}
                {...webHandlers}
            >
                <Text
                    selectable={false}
                    style={[
                        style.optionText,
                        props.item.destructive && style.optionTextDestructive,
                        props.isDisabled && style.optionTextDisabled,
                    ]}
                >
                    {props.item.title}
                </Text>
                {props.isThisLoading && (
                    <View style={style.optionLoadingOverlay}>
                        <ActivityIndicator size="small" />
                    </View>
                )}
            </View>
        </GestureDetector>
    );
});

function RenderOptionsBlock(props: {
    items: OptionItemData[],
    first: boolean,
    last: boolean,
    selectable: boolean,
    onOptionPress?: (option: Option, allOptions: OptionItemData[]) => void,
    onOptionLongPress?: (option: Option, allOptions: OptionItemData[]) => void,
    optionsLoadingState?: OptionsLoadingState
}) {
    const isLoading = props.optionsLoadingState?.loadingIndex !== null && props.optionsLoadingState?.loadingIndex !== undefined;

    const handleLongPress = React.useCallback((item: OptionItemData) => {
        // Only trigger long press on mobile
        if (Platform.OS !== 'web') {
            // Haptic feedback
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            props.onOptionLongPress?.(item, props.items);
        }
    }, [props.onOptionLongPress, props.items]);

    const handleContextMenu = React.useCallback((item: OptionItemData) => {
        props.onOptionLongPress?.(item, props.items);
    }, [props.onOptionLongPress, props.items]);

    return (
        <View style={[style.optionsContainer, props.first && style.first, props.last && style.last]}>
            <View style={style.optionsInner}>
                {props.items.map((item, index) => {
                    const isThisLoading = props.optionsLoadingState?.loadingIndex === index;
                    const isDisabled = isLoading && !isThisLoading;

                    if (props.onOptionPress) {
                        return (
                            <OptionItem
                                key={index}
                                item={item}
                                index={index}
                                isThisLoading={isThisLoading}
                                isDisabled={isDisabled}
                                onPress={() => props.onOptionPress?.(item, props.items)}
                                onLongPress={() => handleLongPress(item)}
                                onContextMenu={() => handleContextMenu(item)}
                            />
                        );
                    } else {
                        return (
                            <View key={index} style={style.optionItem}>
                                <Text selectable={props.selectable} style={[
                                    style.optionText,
                                    item.destructive && style.optionTextDestructive,
                                ]}>{item.title}</Text>
                            </View>
                        );
                    }
                })}
            </View>
        </View>
    );
}

function RenderBlockquoteBlock(props: { content: { depth: number, spans: MarkdownSpan[], list?: 'bullet' }[], first: boolean, last: boolean, selectable: boolean }) {
    return (
        <View style={[style.blockquote, props.first && style.first, props.last && style.last]}>
            {props.content.map((paragraph, index) => (
                <Text selectable={props.selectable} style={[style.blockquoteText, getBlockquoteItemStyle(paragraph.depth)]} key={index}>
                    {paragraph.list === 'bullet' ? '- ' : null}
                    <RenderSpans spans={paragraph.spans} baseStyle={style.blockquoteText} />
                </Text>
            ))}
        </View>
    );
}

function getBlockquoteItemStyle(depth: number) {
    if (depth <= 1) return null;
    return {
        borderLeftWidth: 3,
        borderLeftColor: 'rgba(142, 142, 147, 0.45)',
        paddingLeft: 12,
        marginLeft: Math.min(depth - 1, 5) * 18,
    };
}

function RenderExternalImage(props: { url: string; alt: string; slot: string; inline?: boolean }) {
    const { width: windowWidth } = useWindowDimensions();
    const [naturalSize, setNaturalSize] = React.useState<{ width: number; height: number } | null>(null);
    const [containerWidth, setContainerWidth] = React.useState<number | null>(null);
    const onImagePress = React.useContext(MarkdownImageContext);
    const handleRowLayout = React.useCallback((event: LayoutChangeEvent) => {
        const measured = Math.floor(event.nativeEvent.layout.width);
        if (measured > 0) {
            setContainerWidth((prev) => (prev === measured ? prev : measured));
        }
    }, []);
    const maxWidth = resolveChatImageMaxWidth(containerWidth, windowWidth);
    const size = calculateChatImageSize(naturalSize?.width ?? 0, naturalSize?.height ?? 0, maxWidth);
    const hitSlop = chatImageHitSlop(size);
    const borderRadius = props.inline ? 6 : 8;
    return (
        <View style={props.inline ? style.inlineImageRow : style.imageBlockRow} onLayout={handleRowLayout}>
            <Pressable
                style={[props.inline ? style.inlineImage : style.imageBlock, { width: size.width, height: size.height }]}
                hitSlop={hitSlop}
                onPress={() => onImagePress(props.url, props.slot, props.alt)}
            >
                <Image
                    source={{ uri: props.url }}
                    style={{ width: '100%', height: '100%', borderRadius }}
                    contentFit="contain"
                    transition={200}
                    onLoad={(e) => {
                        const { width, height } = e.source;
                        if (width > 0 && height > 0) {
                            setNaturalSize((prev) =>
                                prev && prev.width === width && prev.height === height ? prev : { width, height }
                            );
                        }
                    }}
                />
            </Pressable>
        </View>
    );
}

function RenderImageBlock(props: { url: string; alt: string; slot: string }) {
    const shared = useSharedMarkdownImage(props.url);
    if (shared) return <RenderSharedImage {...shared} alt={props.alt} slot={props.slot} />;
    return <RenderExternalImage {...props} />;
}

function RenderInlineImage(props: { url: string; alt: string; slot: string }) {
    const shared = useSharedMarkdownImage(props.url);
    if (shared) return <RenderSharedImage {...shared} alt={props.alt} slot={props.slot} />;
    return <RenderExternalImage {...props} inline />;
}

function RenderSpans(props: { spans: MarkdownSpan[], baseStyle?: any, isHeader?: boolean, disableCodeLineHeight?: boolean }) {
    const linkContext = React.useContext(MarkdownLinkContext);
    return (<>
        {props.spans.map((span, index) => {
            const isCode = span.styles.includes('code');
            const isBoldItalic = span.styles.includes('bold') && span.styles.includes('italic');
            const spanStyles = span.styles.map((s) => {
                if (isBoldItalic && (s === 'bold' || s === 'italic')) {
                    return null;
                }
                if ((props.isHeader || props.disableCodeLineHeight) && s === 'code') {
                    return style.codeHeader;
                }
                if (isCode && s === 'bold') {
                    return style.codeBold;
                }
                if (isCode && s === 'italic') {
                    return style.codeItalic;
                }
                return (style as any)[s];
            });
            if (isBoldItalic) {
                spanStyles.push(isCode ? style.codeBoldItalic : style.boldItalic);
            }
            if (span.url) {
                const link = resolveMarkdownLink({
                    rawUrl: span.url,
                    sessionId: linkContext.sessionId,
                    sessionWorkingDirectory: linkContext.sessionWorkingDirectory,
                    sessionHomeDirectory: linkContext.sessionHomeDirectory,
                });
                const cacheableLocalTarget =
                    link.localPath && !link.localPath.hasLineRef && link.localPath.kind !== 'directory'
                        ? link.localPath
                        : null;
                const cachedRenderKind = cacheableLocalTarget
                    ? getCachedLocalPathKind(cacheableLocalTarget.sessionId, cacheableLocalTarget.path)
                    : null;
                const effectiveHref =
                    cacheableLocalTarget && cachedRenderKind === 'directory'
                        ? cacheableLocalTarget.browserHref
                        : link.href;
                return (
                    <Link
                        key={index}
                        href={effectiveHref as any}
                        target={link.target}
                        style={style.linkWrapper}
                        onPress={cacheableLocalTarget
                            ? (event: any) => {
                                const nativeEvent = event?.nativeEvent ?? event;
                                if (
                                    nativeEvent?.metaKey ||
                                    nativeEvent?.ctrlKey ||
                                    nativeEvent?.shiftKey ||
                                    nativeEvent?.altKey ||
                                    (typeof nativeEvent?.button === 'number' && nativeEvent.button !== 0)
                                ) {
                                    return;
                                }
                                // Read fresh cache on press so corrected targets take effect even if MarkdownView did not re-render.
                                const latestCachedKind = getCachedLocalPathKind(
                                    cacheableLocalTarget.sessionId,
                                    cacheableLocalTarget.path,
                                );
                                if (latestCachedKind === 'directory') {
                                    if (effectiveHref !== cacheableLocalTarget.browserHref) {
                                        event?.preventDefault?.();
                                        linkContext.onLocalLinkNavigate?.(cacheableLocalTarget.browserHref);
                                    }
                                    return;
                                }
                                if (latestCachedKind === 'file') {
                                    if (effectiveHref !== cacheableLocalTarget.fileHref) {
                                        event?.preventDefault?.();
                                        linkContext.onLocalLinkNavigate?.(cacheableLocalTarget.fileHref);
                                    }
                                    return;
                                }
                                if (cacheableLocalTarget.kind === 'ambiguous' && linkContext.onAmbiguousLocalLinkPress) {
                                    event?.preventDefault?.();
                                    linkContext.onAmbiguousLocalLinkPress(cacheableLocalTarget);
                                }
                            }
                            : undefined}
                    >
                        <Text style={[style.link, spanStyles]}>{span.text}</Text>
                    </Link>
                );
            } else {
                return <Text key={index} selectable style={spanStyles}>{span.text}</Text>
            }
        })}
    </>)
}

const TABLE_LINE_HEIGHT = 24;

function countCellLines(spans: MarkdownSpan[] | undefined): number {
    if (!spans || spans.length === 0) return 1;
    let lines = 1;
    for (const span of spans) {
        for (let i = 0; i < span.text.length; i++) {
            if (span.text[i] === '\n') lines++;
        }
    }
    return lines;
}

function estimateTableRowHeight(cells: (MarkdownSpan[] | undefined)[]): number {
    let maxLines = 1;
    for (const cell of cells) {
        const lines = countCellLines(cell);
        if (lines > maxLines) maxLines = lines;
    }
    return maxLines * TABLE_LINE_HEIGHT;
}

// Web table rendering: native HTML table lets the browser compute column widths and synchronized
// row heights in a single synchronous layout pass (zero async onLayout jump, zero streaming jitter,
// and natural row-major text selection).
function WebTableGrid(props: {
    headers: MarkdownSpan[][],
    rows: MarkdownSpan[][][],
    fillWidth?: boolean,
}) {
    const { theme } = useUnistyles();
    const columnCount = props.headers.length;
    const rowCount = props.rows.length;
    const { scrollViewProps, wheelProps } = useWebHorizontalScroll();
    const dividerBorder = `1px solid ${theme.colors.divider}`;

    return (
        <ScrollView
            {...scrollViewProps}
            {...wheelProps}
            horizontal
            showsHorizontalScrollIndicator={false}
            nestedScrollEnabled={true}
            style={style.tableScrollView}
            contentContainerStyle={props.fillWidth ? style.tableFillScrollContent : undefined}
        >
            {/* @ts-ignore - Web-only semantic table for synchronous single-pass layout */}
            <table
                style={{
                    borderCollapse: 'separate',
                    borderSpacing: 0,
                    width: 'max-content',
                    minWidth: props.fillWidth ? '100%' : undefined,
                    flexGrow: props.fillWidth ? 1 : undefined,
                    flexShrink: 0,
                }}
            >
                <thead>
                    <tr>
                        {props.headers.map((headerSpans, colIndex) => (
                            <th
                                key={`header-${colIndex}`}
                                style={{
                                    padding: '8px 12px',
                                    backgroundColor: theme.colors.surfaceHigh,
                                    borderBottom: rowCount > 0 ? dividerBorder : 'none',
                                    borderRight: colIndex < columnCount - 1 ? dividerBorder : 'none',
                                    textAlign: 'left',
                                    verticalAlign: 'middle',
                                    fontWeight: 'normal',
                                    boxSizing: 'border-box',
                                }}
                            >
                                <Text style={style.tableHeaderText}>
                                    <RenderSpans spans={headerSpans} baseStyle={style.tableHeaderText} disableCodeLineHeight={true} />
                                </Text>
                            </th>
                        ))}
                    </tr>
                </thead>
                {rowCount > 0 && (
                    <tbody>
                        {props.rows.map((row, rowIndex) => {
                            const isLast = rowIndex === rowCount - 1;
                            return (
                                <tr key={`row-${rowIndex}`}>
                                    {props.headers.map((_, colIndex) => (
                                        <td
                                            key={`cell-${rowIndex}-${colIndex}`}
                                            style={{
                                                padding: '8px 12px',
                                                borderBottom: isLast ? 'none' : dividerBorder,
                                                borderRight: colIndex < columnCount - 1 ? dividerBorder : 'none',
                                                textAlign: 'left',
                                                verticalAlign: 'middle',
                                                boxSizing: 'border-box',
                                            }}
                                        >
                                            <Text style={style.tableCellText}>
                                                <RenderSpans spans={row[colIndex] ?? []} baseStyle={style.tableCellText} disableCodeLineHeight={true} />
                                            </Text>
                                        </td>
                                    ))}
                                </tr>
                            );
                        })}
                    </tbody>
                )}
            </table>
        </ScrollView>
    );
}

// Native table rendering: column-first layout for natural column widths, with synchronized row heights.
// Synchronous line-count estimates align rows on the first frame before onLayout fires; onLayout then
// refines any row whose measured height differs (e.g. font scaling or reflow during streaming).
function NativeTableGrid(props: {
    headers: MarkdownSpan[][],
    rows: MarkdownSpan[][][],
    fillWidth?: boolean,
}) {
    const columnCount = props.headers.length;
    const rowCount = props.rows.length;
    const totalRows = 1 + rowCount; // header + data rows

    const estimatedRowHeights = React.useMemo(() => {
        const estimates: number[] = [estimateTableRowHeight(props.headers)];
        for (let rowIndex = 0; rowIndex < props.rows.length; rowIndex++) {
            estimates.push(estimateTableRowHeight(props.rows[rowIndex]));
        }
        return estimates;
    }, [props.headers, props.rows]);

    const estimatedRowHeightsRef = React.useRef(estimatedRowHeights);
    estimatedRowHeightsRef.current = estimatedRowHeights;

    // Track measured natural content heights: rowHeights[rowIndex] = synced max height once measured
    const [rowHeights, setRowHeights] = React.useState<(number | undefined)[]>(() => new Array(totalRows).fill(undefined));
    const measuredRef = React.useRef<number[][]>(
        Array.from({ length: totalRows }, () => new Array(columnCount).fill(0))
    );

    if (measuredRef.current.length !== totalRows || (measuredRef.current[0]?.length ?? 0) !== columnCount) {
        measuredRef.current = Array.from({ length: totalRows }, (_, rowIndex) =>
            Array.from({ length: columnCount }, (_, colIndex) => measuredRef.current[rowIndex]?.[colIndex] ?? 0)
        );
    }

    React.useEffect(() => {
        setRowHeights((old) => {
            if (old.length === totalRows) return old;
            return Array.from({ length: totalRows }, (_, rowIndex) => old[rowIndex]);
        });
    }, [totalRows]);

    const handleCellContentLayout = React.useCallback((rowIndex: number, colIndex: number, height: number) => {
        const normalizedHeight = Math.ceil(height);
        if (normalizedHeight <= 1) return;

        const grid = measuredRef.current;
        if (!grid[rowIndex] || colIndex >= grid[rowIndex].length) return;
        if (grid[rowIndex][colIndex] === normalizedHeight) return;
        grid[rowIndex][colIndex] = normalizedHeight;

        const measuredMax = Math.max(...grid[rowIndex]);
        if (measuredMax <= 0) return;

        // Avoid shrinking a row below its synchronous estimate before sibling columns report layout.
        const allMeasured = grid[rowIndex].every((h) => h > 0);
        const estimated = estimatedRowHeightsRef.current[rowIndex] ?? 0;
        const targetHeight = allMeasured ? measuredMax : Math.max(measuredMax, estimated);

        setRowHeights((old) => {
            const currentHeight = old[rowIndex] ?? estimatedRowHeightsRef.current[rowIndex];
            // A cell can measure one point taller or shorter purely because its text frame lands on
            // a different pixel boundary while the message re-renders mid-stream. Applying that
            // change re-lays out the centered text, which often produces the opposite measurement
            // on the next pass — the row height then visibly oscillates. Each measurement is an
            // absolute height compared with the applied one, so ignoring a one-point difference
            // can only ever leave the row one point off; a real reflow is a whole line (24).
            if (
                old.length === totalRows &&
                currentHeight != null &&
                Math.abs(currentHeight - targetHeight) <= 1
            ) {
                return old;
            }
            const next = Array.from({ length: totalRows }, (_, i) => old[i]);
            next[rowIndex] = targetHeight;
            return next;
        });
    }, [totalRows]);

    const isLastRow = (rowIndex: number) => rowIndex === rowCount - 1;
    const { scrollViewProps, wheelProps } = useWebHorizontalScroll();

    return (
        <ScrollView
            {...scrollViewProps}
            {...wheelProps}
            horizontal
            showsHorizontalScrollIndicator={true}
            nestedScrollEnabled={true}
            style={style.tableScrollView}
            contentContainerStyle={props.fillWidth ? style.tableFillScrollContent : undefined}
        >
            <View style={[style.tableContent, props.fillWidth && style.tableFillContent]}>
                {props.headers.map((headerSpans, colIndex) => (
                    <View
                        key={`column-${colIndex}`}
                        style={[
                            style.tableColumn,
                            props.fillWidth && style.tableFillColumn,
                            colIndex < columnCount - 1 && style.tableCellRightBorder
                        ]}
                    >
                        {/* Header cell */}
                        <View
                            style={[
                                style.tableCell,
                                style.tableHeaderCell,
                            ]}
                        >
                            <View
                                style={[
                                    style.tableCellInner,
                                    { minHeight: rowHeights[0] ?? estimatedRowHeights[0] },
                                ]}
                            >
                                <View
                                    collapsable={false}
                                    onLayout={(e) => handleCellContentLayout(0, colIndex, e.nativeEvent.layout.height)}
                                >
                                    <Text style={style.tableHeaderText}>
                                        <RenderSpans spans={headerSpans} baseStyle={style.tableHeaderText} disableCodeLineHeight={true} />
                                    </Text>
                                </View>
                            </View>
                        </View>
                        {/* Data cells */}
                        {props.rows.map((row, rowIndex) => (
                            <View
                                key={`cell-${rowIndex}-${colIndex}`}
                                style={[
                                    style.tableCell,
                                    isLastRow(rowIndex) && style.tableCellLast,
                                ]}
                            >
                                <View
                                    style={[
                                        style.tableCellInner,
                                        { minHeight: rowHeights[rowIndex + 1] ?? estimatedRowHeights[rowIndex + 1] },
                                    ]}
                                >
                                    <View
                                        collapsable={false}
                                        onLayout={(e) => handleCellContentLayout(rowIndex + 1, colIndex, e.nativeEvent.layout.height)}
                                    >
                                        <Text style={style.tableCellText}>
                                            <RenderSpans spans={row[colIndex] ?? []} baseStyle={style.tableCellText} disableCodeLineHeight={true} />
                                        </Text>
                                    </View>
                                </View>
                            </View>
                        ))}
                    </View>
                ))}
            </View>
        </ScrollView>
    );
}

function TableGrid(props: {
    headers: MarkdownSpan[][],
    rows: MarkdownSpan[][][],
    /** Full screen: share spare width between columns so the table fills the frame. */
    fillWidth?: boolean,
}) {
    if (Platform.OS === 'web') {
        return <WebTableGrid {...props} />;
    }
    return <NativeTableGrid {...props} />;
}

function RenderTableBlock(props: {
    headers: MarkdownSpan[][],
    rows: MarkdownSpan[][][],
    raw: string,
    first: boolean,
    last: boolean,
}) {
    const { theme } = useUnistyles();
    const isTouchDevice = useIsTouchDevice();
    const [isHovered, setIsHovered] = React.useState(false);
    const [isCopyHovered, setIsCopyHovered] = React.useState(false);
    const [isExpandHovered, setIsExpandHovered] = React.useState(false);
    const [isFullscreen, setIsFullscreen] = React.useState(false);

    const openFullscreen = () => setIsFullscreen(true);
    const copyTable = React.useCallback(async () => {
        try {
            await Clipboard.setStringAsync(props.raw);
            hapticsLight(); showCopiedToast();
        } catch (error) {
            console.error('Failed to copy table:', error);
            Modal.alert(t('common.error'), t('markdown.copyFailed'), [{ text: t('common.ok'), style: 'cancel' }]);
        }
    }, [props.raw]);

    return (
        <View
            style={[style.tableContainer, props.first && style.first, props.last && style.last]}
            // @ts-ignore - Web only events
            onMouseEnter={() => setIsHovered(true)}
            // @ts-ignore - Web only events
            onMouseLeave={() => setIsHovered(false)}
        >
            <TableGrid headers={props.headers} rows={props.rows} />
            {isTouchDevice ? (
                // Touch has no hover: an explicit bar under the table, like the Mermaid viewer.
                <Pressable
                    style={({ pressed }) => [
                        style.tableExpandBar,
                        pressed && style.tableExpandBarPressed,
                    ]}
                    onPress={openFullscreen}
                    accessibilityRole="button"
                    accessibilityLabel={t('files.preview.fullscreen')}
                >
                    <Ionicons name="expand-outline" size={13} color={theme.colors.textSecondary} />
                    <Text style={style.tableExpandBarText}>{t('markdown.mermaidTapToExpand')}</Text>
                </Pressable>
            ) : (
                // Desktop pointer: the top-right controls fade in semi-transparent while the
                // table is hovered, and each button reaches full opacity under the pointer itself.
                <View
                    style={style.tableActionGroup}
                    pointerEvents={isHovered ? 'auto' : 'none'}
                >
                    <Pressable
                        style={[
                            style.tableActionButton,
                            !isHovered && style.tableActionButtonHidden,
                            isHovered && !isCopyHovered && style.tableActionButtonDimmed,
                        ]}
                        onPress={copyTable}
                        hitSlop={4}
                        accessibilityRole="button"
                        accessibilityLabel={t('common.copy')}
                        // @ts-ignore - Web only events
                        onMouseEnter={() => setIsCopyHovered(true)}
                        // @ts-ignore - Web only events
                        onMouseLeave={() => setIsCopyHovered(false)}
                        {...(Platform.OS === 'web' ? { title: t('common.copy') } : {})}
                    >
                        <Ionicons name="copy-outline" size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                    <Pressable
                        style={[
                            style.tableActionButton,
                            !isHovered && style.tableActionButtonHidden,
                            isHovered && !isExpandHovered && style.tableActionButtonDimmed,
                        ]}
                        onPress={openFullscreen}
                        hitSlop={4}
                        accessibilityRole="button"
                        accessibilityLabel={t('files.preview.fullscreen')}
                        // @ts-ignore - Web only events
                        onMouseEnter={() => setIsExpandHovered(true)}
                        // @ts-ignore - Web only events
                        onMouseLeave={() => setIsExpandHovered(false)}
                        {...(Platform.OS === 'web' ? { title: t('files.preview.fullscreen') } : {})}
                    >
                        <Ionicons name="expand-outline" size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>
            )}
            <TableFullscreenModal
                visible={isFullscreen}
                onClose={() => setIsFullscreen(false)}
                onCopy={copyTable}
            >
                <TableGrid headers={props.headers} rows={props.rows} fillWidth />
            </TableFullscreenModal>
        </View>
    );
}

const style = StyleSheet.create((theme) => ({

    // Plain text

    text: {
        ...Typography.default(),
        fontSize: 16,
        lineHeight: 24, // Reduced from 28 to 24
        marginTop: 8,
        marginBottom: 8,
        color: theme.colors.text,
        fontWeight: '400',
    },

    italic: {
        fontStyle: 'italic',
    },
    bold: {
        ...(Platform.OS === 'web' ? { fontWeight: '700' as const } : Typography.default('semiBold')),
    },
    boldItalic: {
        ...(Platform.OS === 'web' ? { fontWeight: '700' as const } : Typography.default('semiBold')),
        fontStyle: 'italic',
    },
    strikethrough: {
        textDecorationLine: 'line-through',
    },
    underline: {
        textDecorationLine: 'underline',
    },
    semibold: {
        fontWeight: '600',
    },
    code: {
        ...Typography.mono(),
        fontSize: 16,
        lineHeight: 21,  // Reduced from 24 to 21
        backgroundColor: theme.colors.surfaceHighest,
        color: theme.colors.text,
    },
    codeHeader: {
        ...Typography.mono(),
        fontSize: 16,
        backgroundColor: theme.colors.surfaceHighest,
        color: theme.colors.text,
    },
    codeBold: {
        ...Typography.mono('semiBold'),
    },
    codeItalic: {
        ...Typography.mono('italic'),
        fontStyle: 'italic',
    },
    codeBoldItalic: {
        ...Typography.mono('semiBold'),
        fontStyle: 'italic',
    },
    link: {
        ...Typography.default(),
        color: theme.colors.textLink,
        fontWeight: '400',
    },
    linkWrapper: {
        textDecorationLine: 'none',
    },

    // Headers

    header: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
    },
    header1: {
        fontSize: 24,
        lineHeight: 32,
        fontWeight: '800',
        marginTop: 20,
        marginBottom: 10
    },
    header2: {
        fontSize: 20,
        lineHeight: 28,
        fontWeight: '700',
        marginTop: 16,
        marginBottom: 8
    },
    header3: {
        fontSize: 18,
        lineHeight: 26,
        fontWeight: '700',
        marginTop: 14,
        marginBottom: 8,
    },
    header4: {
        fontSize: 16,
        lineHeight: 24,
        fontWeight: '600',
        marginTop: 8,
        marginBottom: 8,
    },
    header5: {
        fontSize: 16,
        lineHeight: 24,  // Reduced from 28 to 24
        fontWeight: '600'
    },
    header6: {
        fontSize: 16,
        lineHeight: 24, // Reduced from 28 to 24
        fontWeight: '600'
    },

    //
    // List
    //

    list: {
        ...Typography.default(),
        color: theme.colors.text,
        marginTop: 0,
        marginBottom: 0,
    },

    //
    // Common
    //

    first: {
        // marginTop: 0
    },
    last: {
        // marginBottom: 0
    },

    //
    // Code Block
    //

    codeBlock: {
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 8,
        marginVertical: 8,
        position: 'relative',
        zIndex: 1,
        maxWidth: '100%',
    },
    codeBlockHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingLeft: 16,
        paddingRight: 8,
        paddingTop: 8,
        minHeight: 28,
    },
    codeLanguage: {
        ...Typography.mono(),
        color: theme.colors.textSecondary,
        fontSize: 12,
        marginBottom: 0,
        opacity: 0.8,
    },
    codeText: {
        ...Typography.mono(),
        color: theme.colors.text,
        fontSize: 14,
        lineHeight: 20,
    },
    blockquote: {
        borderLeftWidth: 3,
        borderLeftColor: theme.colors.textSecondary,
        paddingLeft: 12,
        marginVertical: 8,
        gap: 8,
    },
    blockquoteText: {
        ...Typography.default(),
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.textSecondary,
    },
    imageBlockRow: {
        width: '100%',
        marginVertical: 8,
    },
    imageBlock: {
        borderRadius: 8,
        overflow: 'hidden',
        backgroundColor: theme.colors.divider,
    },
    inlineImageRow: {
        width: '100%',
        marginVertical: 4,
    },
    inlineImage: {
        borderRadius: 6,
        backgroundColor: theme.colors.divider,
        overflow: 'hidden',
    },
    horizontalRule: {
        height: 1,
        backgroundColor: theme.colors.divider,
        marginTop: 8,
        marginBottom: 8,
    },
    copyButton: {
        padding: 4,
        borderRadius: 4,
        cursor: 'pointer',
    },
    copyButtonHidden: {
        opacity: 0,
        pointerEvents: 'none',
    },
    copyButtonDimmed: {
        opacity: 0.8,
    },
    copyButtonVisible: {
        opacity: 1,
    },

    //
    // Options Block
    //

    optionsContainer: {
        marginVertical: 8,
    },
    optionsInner: {
        flexDirection: 'column',
        gap: 8,
        alignSelf: 'flex-start',
        maxWidth: '100%',
    },
    optionItem: {
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 8,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        flexDirection: 'row',
        alignItems: 'flex-start',
    },
    optionItemDisabled: {
        opacity: 0.5,
    },
    optionText: {
        ...Typography.default(),
        flexShrink: 1,
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.text,
    },
    optionTextDestructive: {
        color: theme.colors.textDestructive,
    },
    optionTextDisabled: {
        opacity: 0.6,
    },
    optionLoadingOverlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: theme.colors.surfaceHighest,
        opacity: 0.8,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },

    //
    // Table
    //

    tableContainer: {
        marginVertical: 8,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        borderRadius: 8,
        overflow: 'hidden',
        alignSelf: 'flex-start',
        maxWidth: '100%',
    },
    tableScrollView: {
        flexGrow: 0,
    },
    tableActionGroup: {
        position: 'absolute',
        top: 4,
        right: 4,
        zIndex: 2,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    tableActionButton: {
        width: 28,
        height: 28,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.12,
        shadowRadius: 3,
        elevation: 2,
        ...Platform.select({
            web: {
                cursor: 'pointer',
                transitionProperty: 'opacity',
                transitionDuration: '160ms',
                transitionTimingFunction: 'ease-out',
            } as any,
        }),
    },
    tableActionButtonHidden: {
        opacity: 0,
    },
    tableActionButtonDimmed: {
        // Slightly see-through while the pointer is on the table, like the code block's copy
        // button — still clearly readable, full opacity only under the pointer.
        opacity: 0.9,
    },
    tableExpandBar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: 7,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        backgroundColor: theme.colors.surfaceHigh,
    },
    tableExpandBarPressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    tableExpandBarText: {
        ...Typography.default(),
        color: theme.colors.textSecondary,
        fontSize: 12,
    },
    tableContent: {
        flexDirection: 'row',
    },
    tableColumn: {
        flexDirection: 'column',
    },
    tableFillScrollContent: {
        flexGrow: 1,
    },
    tableFillContent: {
        flexGrow: 1,
    },
    // Spare width is shared by the columns; content keeps its natural width as the basis,
    // and flexShrink stays 0 so an oversized table still scrolls instead of squeezing.
    tableFillColumn: {
        flexGrow: 1,
        flexShrink: 0,
    },
    tableCell: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.divider,
        alignItems: 'flex-start',
        justifyContent: 'center',
    },
    tableCellInner: {
        justifyContent: 'center',
    },
    tableCellRightBorder: {
        borderRightWidth: 1,
        borderRightColor: theme.colors.divider,
    },
    tableCellLast: {
        borderBottomWidth: 0,
    },
    tableHeaderCell: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    tableHeaderText: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
        fontSize: 16,
        lineHeight: 24,
    },
    tableCellText: {
        ...Typography.default(),
        color: theme.colors.text,
        fontSize: 16,
        lineHeight: 24,
    },

    // Add global style for Web platform (Unistyles supports this via compiler plugin)
    ...(Platform.OS === 'web' ? {
        // Web-only CSS styles
        _____web_global_styles: {}
    } : {}),
}));
