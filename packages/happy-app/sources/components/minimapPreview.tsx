import * as React from 'react';
import { ActivityIndicator, LayoutChangeEvent, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { AskUserQuestionMessage, MinimapMessage, readAskUserQuestionAnswer, SentFilesMessage, UserTextMessage } from '@/sync/typesMessage';
import { formatMessageTime } from '@/utils/messageTime';
import { t } from '@/text';
import { computePrependScrollOffset, remapIndexById } from './minimapPrepend';

export const PREVIEW_WIDTH = 260;
/** Wider than the tooltip: the list is read row by row, so a row gets more room than a preview. */
export const LIST_CARD_WIDTH = 300;
/** Each row in the hover card is one line of the same height, so the rail can mirror the card. */
export const LIST_ROW_HEIGHT = 36;
/** Height of the top "load older landmarks" strip shown while older pages remain. */
export const LIST_LOAD_MORE_HEIGHT = 28;
export const LIST_CARD_VERTICAL_PADDING = 6;
const AUTO_LOAD_TOP_THRESHOLD = 4;
const MAX_PREVIEW_CHARS = 180;
/** How fast the list glides after the rail: about 95% of the way in three of these. */
const GLIDE_TIME_CONSTANT_MS = 45;
/**
 * Ignore synthetic row `onHoverIn` events while actively scrolling the card: Safari fires
 * `mouseenter` on every row passing under a stationary pointer during momentum scroll, which
 * previously remounted/re-shaped the multi-line `MinimapPreviewCard` tooltip via CoreText on
 * every 36px of scroll (~100% CPU jank).
 */
const SCROLL_HOVER_SUPPRESS_MS = 110;
/** Throttle syncing the side rail while fast-scrolling the card so WebKit doesn't recompute
 *  full-page compositing overlap bounds 60 times/sec just to shift identical rail ticks. */
const RAIL_SYNC_THROTTLE_MS = 100;
/** Windowed virtualization parameters for long landmark lists (fixed 36px row height). */
const VIRTUALIZE_THRESHOLD_ROWS = 60;
const VIRTUAL_OVERSCAN_ROWS = 20;
const VIRTUAL_CHUNK_ROWS = 16;

let minimapScrollerStyleInjected = false;
function ensureMinimapScrollerStyle() {
    if (minimapScrollerStyleInjected || Platform.OS !== 'web' || typeof document === 'undefined') return;
    minimapScrollerStyleInjected = true;
    const style = document.createElement('style');
    style.id = 'happy-minimap-scroller-style';
    style.textContent = [
        '[data-minimap-scroller="true"] { -webkit-overflow-scrolling: touch; overscroll-behavior: contain; will-change: scroll-position; transform: translate3d(0, 0, 0); contain: layout style paint; scrollbar-width: none; -ms-overflow-style: none; }',
        '[data-minimap-scroller="true"]::-webkit-scrollbar { display: none; }',
        '[data-minimap-row="true"] { contain: layout style; }',
    ].join('\n');
    document.head.appendChild(style);
}

/**
 * The minimap's cards in each scheme: a dark glass card on a dark screen, a light one on a light
 * screen. Two fixed objects rather than colours read off the theme at each use, so memoized rows
 * see the same strings until the scheme itself changes.
 */
const DARK_PALETTE = {
    previewBackground: 'rgba(18, 18, 20, 0.88)',
    cardBackground: 'rgba(18, 18, 20, 0.94)',
    border: 'rgba(255, 255, 255, 0.12)',
    shadowOpacity: 0.25,
    text: '#fff',
    textMuted: 'rgba(255, 255, 255, 0.72)',
    textFaint: 'rgba(255, 255, 255, 0.64)',
    highlight: 'rgba(255, 255, 255, 0.09)',
    thumb: 'rgba(255, 255, 255, 0.22)',
    thumbActive: 'rgba(255, 255, 255, 0.45)',
};
type MinimapPalette = typeof DARK_PALETTE;
const LIGHT_PALETTE: MinimapPalette = {
    previewBackground: 'rgba(255, 255, 255, 0.96)',
    cardBackground: 'rgba(255, 255, 255, 0.97)',
    border: 'rgba(0, 0, 0, 0.08)',
    shadowOpacity: 0.12,
    text: 'rgba(0, 0, 0, 0.88)',
    textMuted: 'rgba(0, 0, 0, 0.6)',
    textFaint: 'rgba(0, 0, 0, 0.5)',
    highlight: 'rgba(0, 0, 0, 0.06)',
    thumb: 'rgba(0, 0, 0, 0.18)',
    thumbActive: 'rgba(0, 0, 0, 0.36)',
};
function useMinimapPalette() {
    const { theme } = useUnistyles();
    return theme.dark ? DARK_PALETTE : LIGHT_PALETTE;
}

function truncatePreview(raw: string) {
    return raw.length > MAX_PREVIEW_CHARS ? `${raw.slice(0, MAX_PREVIEW_CHARS - 1)}…` : raw;
}

type MinimapRowIconName = React.ComponentProps<typeof Ionicons>['name'];

/**
 * Leading tool/artifact icon shown in front of special minimap rows so HTML previews, AI
 * questions, `send_file` deliverables, and user messages with image/file attachments stand out
 * cleanly from plain text prompts while matching the app's canonical tool icons.
 */
export function getMinimapRowIcon(message: MinimapMessage): MinimapRowIconName | null {
    if (message.kind === 'preview-html') {
        return 'earth-outline';
    }
    if (message.kind === 'ask-user-question') {
        return 'help-circle-outline';
    }
    if (message.kind === 'sent-files') {
        return message.files.length > 0 && message.files.every((file) => file.isImage)
            ? 'image-outline'
            : 'document-outline';
    }
    if ((message.images?.length ?? 0) > 0) {
        return 'image-outline';
    }
    if ((message.meta?.attachments?.length ?? 0) > 0) {
        return 'attach-outline';
    }
    return null;
}

function getSentFilesLabel(message: SentFilesMessage, expand = false) {
    const names = message.files.map((file) => file.name.trim()).filter(Boolean);
    if (names.length === 0) {
        return message.files.every((file) => file.isImage)
            ? t('sessionResources.images')
            : t('sessionResources.files');
    }
    if (expand) {
        return names.join('\n');
    }
    if (names.length === 1) {
        return truncatePreview(names[0]);
    }
    return truncatePreview(`${names[0]} (+${names.length - 1})`);
}

function getPromptPreviewText(message: UserTextMessage, expand = false) {
    const raw = (message.displayText || message.text || '').replace(/\s+/g, ' ').trim();
    if (!raw) {
        const attachments = message.meta?.attachments ?? [];
        if (attachments.length > 0) {
            const names = attachments.map((a) => a.name).filter(Boolean);
            if (names.length > 0) {
                return expand
                    ? names.join('\n')
                    : truncatePreview(names.length === 1 ? names[0] : `${names[0]} (+${names.length - 1})`);
            }
        }
        const imageCount = message.images?.length ?? 0;
        if (imageCount > 0) {
            return imageCount === 1 ? t('sessionResources.images') : `${t('sessionResources.images')} (${imageCount})`;
        }
        return '(empty message)';
    }
    return expand ? raw : truncatePreview(raw);
}

/** One line per question so a multi-question prompt stays readable in the preview. */
function getQuestionPreviewText(message: AskUserQuestionMessage, expand = false) {
    const raw = message.questions.map((question) => question.question.trim()).filter(Boolean).join('\n');
    return expand ? raw : truncatePreview(raw);
}

function getPreviewText(message: MinimapMessage, expand = false) {
    if (message.kind === 'ask-user-question') return getQuestionPreviewText(message, expand);
    if (message.kind === 'preview-html') {
        // The card is named by its title; an untitled one says what it is instead of showing blank.
        const title = message.title?.trim() || t('tools.names.previewHtml');
        return expand ? title : truncatePreview(title);
    }
    if (message.kind === 'sent-files') {
        return getSentFilesLabel(message, expand);
    }
    return getPromptPreviewText(message, expand);
}

/** The one line a row in the hover card gets, flat enough to be cut by the row's own width. */
function getRowLabel(message: MinimapMessage) {
    if (message.kind === 'ask-user-question') {
        const first = message.questions[0]?.question ?? '';
        return first.replace(/\s+/g, ' ').trim() || t('tools.names.question');
    }
    if (message.kind === 'preview-html') {
        return message.title?.trim() || t('tools.names.previewHtml');
    }
    if (message.kind === 'sent-files') {
        return getSentFilesLabel(message, false);
    }
    return getPromptPreviewText(message);
}

/**
 * Small heading above the preview body: the first question's header for a single question, the
 * question count otherwise; a preview's or sent-files' category name when its title/filenames follow.
 * Plain prompts have no heading.
 */
function getPreviewLabel(message: MinimapMessage) {
    if (message.kind === 'preview-html') {
        return message.title?.trim() ? t('tools.names.previewHtml') : null;
    }
    if (message.kind === 'sent-files') {
        return message.files.length > 0 && message.files.every((file) => file.isImage)
            ? t('sessionResources.images')
            : t('sessionResources.files');
    }
    if (message.kind !== 'ask-user-question') return null;
    if (message.questions.length > 1) {
        return t('tools.askUserQuestion.multipleQuestions', { count: message.questions.length });
    }
    return message.questions[0]?.header?.trim() || t('tools.names.question');
}

/** Secondary preview line: attachments for a prompt, the chosen answers for a question, file count
 * for sent files, nothing for an HTML preview card. */
function getPreviewDetail(message: MinimapMessage) {
    if (message.kind === 'ask-user-question') {
        const chosen = message.answers;
        if (!chosen) return null;
        const answers = message.questions
            .map((question) => readAskUserQuestionAnswer(chosen, question))
            .filter((answer): answer is string => !!answer);
        return answers.length > 0 ? t('tools.askUserQuestion.answered', { answer: answers.join(' · ') }) : null;
    }
    if (message.kind === 'sent-files') {
        if (message.files.length <= 1) return null;
        return `${message.files.length} files`;
    }
    if (message.kind !== 'user-text') return null;
    const images = message.images ?? [];
    const attachments = message.meta?.attachments ?? [];
    const total = images.length + attachments.length;
    if (total === 0) return null;
    const kinds = Array.from(new Set([
        ...images.map((image) => image.mimeType || 'image'),
        ...attachments.map((attachment) => attachment.mimeType || 'file'),
    ]));
    const kindText = kinds.length === 1 ? kinds[0] : kinds.join(', ');
    return `${total} attachment${total === 1 ? '' : 's'} · ${kindText}`;
}

const PREVIEW_BODY_LINE_HEIGHT = 18;
/** Room the card's padding, time, heading and detail lines take beside the body, at most. */
const PREVIEW_CHROME_HEIGHT = 100;

type MinimapPreviewCardProps = {
    message: MinimapMessage;
    style?: any;
    /** Show the whole text instead of a five-line excerpt — still cut to `maxHeight` when one is given. */
    expand?: boolean;
    /** The tallest the card may grow; a longer body is cut short with an ellipsis. */
    maxHeight?: number;
    onLayout?: (event: LayoutChangeEvent) => void;
};

/** What hovering (web) or landing on a landmark (touch) shows about it. */
export function MinimapPreviewCard({ message, style, expand = false, maxHeight, onLayout }: MinimapPreviewCardProps) {
    const palette = useMinimapPalette();
    const previewLabel = getPreviewLabel(message);
    const previewDetail = getPreviewDetail(message);
    const iconName = getMinimapRowIcon(message);
    // Cut by whole lines, so a long body ends on an ellipsis rather than half a line at the edge.
    const bodyLines = !expand
        ? 5
        : maxHeight === undefined
            ? undefined
            : Math.max(3, Math.floor((maxHeight - PREVIEW_CHROME_HEIGHT) / PREVIEW_BODY_LINE_HEIGHT));
    const detailLines = expand && maxHeight === undefined ? undefined : 2;
    return (
        <View
            pointerEvents="none"
            onLayout={onLayout}
            style={[{
                width: PREVIEW_WIDTH,
                maxHeight,
                overflow: 'hidden',
                borderRadius: 12,
                paddingHorizontal: 12,
                paddingVertical: 10,
                backgroundColor: palette.previewBackground,
                borderWidth: 1,
                borderColor: palette.border,
                shadowColor: '#000',
                shadowOpacity: palette.shadowOpacity,
                shadowRadius: 14,
                shadowOffset: { width: 0, height: 8 },
            }, style]}
        >
            <Text style={{ color: palette.textMuted, fontSize: 11, marginBottom: 6 }}>
                {formatMessageTime(message.createdAt)}
            </Text>
            {previewLabel ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 4 }}>
                    {iconName ? (
                        <Ionicons name={iconName} size={12} color={palette.textMuted} style={{ marginRight: 5, flexShrink: 0 }} />
                    ) : null}
                    <Text numberOfLines={expand ? undefined : 1} style={{ color: palette.textMuted, fontSize: 11, fontWeight: '600', flex: 1, minWidth: 0 }}>
                        {previewLabel}
                    </Text>
                </View>
            ) : null}
            <Text numberOfLines={bodyLines} style={{ color: palette.text, fontSize: 13, lineHeight: PREVIEW_BODY_LINE_HEIGHT }}>
                {getPreviewText(message, expand)}
            </Text>
            {previewDetail ? (
                <Text numberOfLines={detailLines} style={{ color: palette.textFaint, fontSize: 11, marginTop: 7 }}>
                    {previewDetail}
                </Text>
            ) : null}
        </View>
    );
}

export type MinimapListCardProps = {
    messages: MinimapMessage[];
    activeMessageId: string | null;
    /** The landmark the pointer is on, as an index into `messages`; a row or a rail mark. */
    hoveredIndex: number | null;
    onHoverIndex: (index: number | null) => void;
    onJump: (message: MinimapMessage) => void;
    maxHeight: number;
    /** Whether the card is showing; it stays mounted while away, and opens on the reader's row. */
    visible: boolean;
    /**
     * The hover comes from the rail: the list glides to bring the hovered row to its middle. A hover
     * from the list's own rows never scrolls it.
     */
    followHovered: boolean;
    /** The first and last rows the list shows, reported as it scrolls so the rail can follow. */
    onVisibleRange: (first: number, last: number) => void;
    /**
     * A drag on the scroll thumb began or ended. The pointer may leave the card mid-drag, so the
     * card must not hide meanwhile; `pointerInside` says where the drag let go.
     */
    onThumbDrag?: (dragging: boolean, pointerInside: boolean) => void;
    /** Whether older landmarks beyond `messages` can be paged in. */
    hasMore?: boolean;
    /** True while an older-landmarks page is currently being fetched. */
    loadingMore?: boolean;
    /** Request the next older page of landmarks. */
    onLoadMore?: () => void;
};

/** Inset of the scroll track from the card's top, bottom and right edges. */
const THUMB_INSET = 4;
const THUMB_WIDTH = 6;
/** The thumb thickens under the pointer, growing inwards from the card's edge. */
const THUMB_ACTIVE_WIDTH = 8;
/** Gap between the thumb and the card's right edge. */
const THUMB_RIGHT = 3;
/** The strip that catches the pointer, wider than the thumb so it is easy to take. */
const THUMB_HIT_WIDTH = 12;
const THUMB_MIN_HEIGHT = 24;

type ScrollThumbProps = {
    thumbNodeRef: React.MutableRefObject<HTMLElement | null>;
    viewportHeight: number;
    contentHeight: number;
    onDragScroll: (y: number) => void;
    getScrollY: () => number;
    onDrag?: (dragging: boolean, pointerInside: boolean) => void;
    containerRef: React.RefObject<View | null>;
};

/**
 * The list's own scroll thumb, drawn the same in every browser and always shown while the list
 * overflows, instead of a system bar that differs per platform and fades away. It sits along the
 * card's right edge, outside the rail's marks, and is moved directly via GPU `translate3d` on its
 * DOM node (no `Animated.Value` / RNW style compiler overhead per scroll event). Dragging it
 * scrolls the list. Web only, like the card itself.
 */
const ScrollThumb = React.memo(function ScrollThumb({ thumbNodeRef, viewportHeight, contentHeight, onDragScroll, getScrollY, onDrag, containerRef }: ScrollThumbProps) {
    const palette = useMinimapPalette();
    const [hovered, setHovered] = React.useState(false);
    const [dragging, setDragging] = React.useState(false);
    const cleanupRef = React.useRef<(() => void) | null>(null);
    React.useEffect(() => () => cleanupRef.current?.(), []);

    const maxScroll = contentHeight - viewportHeight;
    const trackHeight = viewportHeight - THUMB_INSET * 2;
    const hasOverflow = maxScroll > 1 && trackHeight > THUMB_MIN_HEIGHT;
    const thumbHeight = hasOverflow
        ? Math.max(THUMB_MIN_HEIGHT, trackHeight * (viewportHeight / contentHeight))
        : 0;
    const travel = hasOverflow ? trackHeight - thumbHeight : 0;

    const setThumbRef = React.useCallback((node: unknown) => {
        const el = (node as HTMLElement | null) ?? null;
        thumbNodeRef.current = el;
        if (el && hasOverflow) {
            const clamped = Math.max(0, Math.min(maxScroll, getScrollY()));
            const y = maxScroll > 0 ? (clamped / maxScroll) * travel : 0;
            el.style.transform = `translate3d(0px, ${y}px, 0px)`;
        }
    }, [getScrollY, hasOverflow, maxScroll, thumbNodeRef, travel]);

    React.useEffect(() => {
        const el = thumbNodeRef.current;
        if (!el || !hasOverflow) return;
        const clamped = Math.max(0, Math.min(maxScroll, getScrollY()));
        const y = maxScroll > 0 ? (clamped / maxScroll) * travel : 0;
        el.style.transform = `translate3d(0px, ${y}px, 0px)`;
    }, [getScrollY, hasOverflow, maxScroll, thumbNodeRef, travel]);

    if (!hasOverflow) {
        return null;
    }

    const onMouseDown = (event: any) => {
        if (typeof window === 'undefined' || event.button !== 0) return;
        // Keep the drag from selecting the rows' text.
        event.preventDefault();
        event.stopPropagation();
        const startY = event.clientY;
        const startScroll = getScrollY();
        const scrollPerPixel = travel > 0 ? maxScroll / travel : 0;
        const onMove = (move: MouseEvent) => {
            const next = Math.max(0, Math.min(maxScroll, startScroll + (move.clientY - startY) * scrollPerPixel));
            onDragScroll(next);
        };
        const onUp = (up: MouseEvent) => {
            cleanupRef.current?.();
            const node = containerRef.current as unknown as { contains?: (target: unknown) => boolean } | null;
            onDrag?.(false, !!node?.contains?.(up.target));
        };
        cleanupRef.current = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            cleanupRef.current = null;
            setDragging(false);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        setDragging(true);
        onDrag?.(true, true);
    };

    const active = hovered || dragging;
    return (
        <View
            pointerEvents="box-none"
            style={{ position: 'absolute', top: THUMB_INSET, bottom: THUMB_INSET, right: THUMB_RIGHT, width: THUMB_HIT_WIDTH }}
        >
            <View
                ref={setThumbRef}
                {...{
                    onMouseDown,
                    onMouseEnter: () => setHovered(true),
                    onMouseLeave: () => setHovered(false),
                }}
                style={{
                    width: THUMB_HIT_WIDTH,
                    height: thumbHeight,
                    alignItems: 'flex-end',
                    cursor: 'default' as any,
                    willChange: 'transform',
                } as any}
            >
                <View
                    style={{
                        width: active ? THUMB_ACTIVE_WIDTH : THUMB_WIDTH,
                        height: '100%',
                        // Fully round ends at either width.
                        borderRadius: 999,
                        backgroundColor: active ? palette.thumbActive : palette.thumb,
                        transitionProperty: 'width, background-color',
                        transitionDuration: '120ms',
                    } as any}
                />
            </View>
        </View>
    );
});

type ListRowProps = {
    message: MinimapMessage;
    index: number;
    isActive: boolean;
    isHovered: boolean;
    linkColor: string;
    palette: MinimapPalette;
    onHover: (index: number) => void;
    onJump: (message: MinimapMessage) => void;
};

// Memoized: a hover moves only two rows' state, and a card can list hundreds of landmarks.
const ListRow = React.memo(function ListRow({ message, index, isActive, isHovered, linkColor, palette, onHover, onJump }: ListRowProps) {
    const label = React.useMemo(() => getRowLabel(message), [message]);
    const iconName = React.useMemo(() => getMinimapRowIcon(message), [message]);
    const rowColor = isActive ? linkColor : isHovered ? palette.text : palette.textMuted;
    return (
        <Pressable
            onPress={() => onJump(message)}
            onHoverIn={() => onHover(index)}
            accessibilityRole="button"
            accessibilityLabel={label}
            {...({ dataSet: { minimapRow: 'true' } } as any)}
            style={{
                height: LIST_ROW_HEIGHT,
                marginHorizontal: 4,
                paddingLeft: 10,
                // The rail draws over the card's right edge, so the rows stop
                // short of it and stay clear of the marks.
                paddingRight: 26,
                flexDirection: 'row',
                alignItems: 'center',
                cursor: 'pointer' as any,
            }}
        >
            {iconName ? (
                <Ionicons
                    name={iconName}
                    size={14}
                    color={rowColor}
                    style={{ marginRight: 6, flexShrink: 0 }}
                />
            ) : null}
            <Text
                numberOfLines={1}
                style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 13,
                    color: rowColor,
                    transitionProperty: 'color',
                    transitionDuration: '140ms',
                } as any}
            >
                {label}
            </Text>
        </Pressable>
    );
});

/**
 * The rail's landmarks as a scrolling list, shown when the pointer reaches the rail: the rail is a
 * map without names, so this is where a mark can be read before it is jumped to. The row under the
 * pointer is named in full by a preview card beside the list.
 */
// Memoized: the rail re-renders as the list scrolls, and this list can hold hundreds of rows.
export const MinimapListCard = React.memo(function MinimapListCard({ messages, activeMessageId, hoveredIndex, onHoverIndex, onJump, maxHeight, visible, followHovered, onVisibleRange, onThumbDrag, hasMore, loadingMore, onLoadMore }: MinimapListCardProps) {
    ensureMinimapScrollerStyle();
    const { theme } = useUnistyles();
    const linkColor = theme.colors.textLink;
    const palette = useMinimapPalette();
    const scrollRef = React.useRef<ScrollView>(null);
    const showLoadMore = !!(hasMore && onLoadMore);
    const headerOffset = LIST_CARD_VERTICAL_PADDING + (showLoadMore ? LIST_LOAD_MORE_HEIGHT : 0);
    const headerOffsetRef = React.useRef(headerOffset);
    headerOffsetRef.current = headerOffset;
    const messagesLengthRef = React.useRef(messages.length);
    messagesLengthRef.current = messages.length;
    const [loadMoreHovered, setLoadMoreHovered] = React.useState(false);
    // The row the pointer is on in this list, as opposed to `hoveredIndex`, which may come from the
    // rail: the tooltip names a row only once the pointer is actually over it. Its top is fixed when
    // the row is entered, so scrolling does not re-render the list on every frame.
    const [tooltip, setTooltip] = React.useState<{ index: number; top: number } | null>(null);
    const tooltipOpenRef = React.useRef(false);
    tooltipOpenRef.current = tooltip !== null;
    const scrollYRef = React.useRef(0);
    const prevScrollYRef = React.useRef(0);
    const viewportRef = React.useRef(maxHeight);
    // Direct DOM node for the custom scroll thumb: updated imperatively via `translate3d` on scroll.
    const thumbNodeRef = React.useRef<HTMLElement | null>(null);
    // What sizes the thumb; changes only when the card or its rows do.
    const [scrollMetrics, setScrollMetrics] = React.useState({ viewport: 0, content: 0 });
    const cardRef = React.useRef<View>(null);
    // The tooltip's own height, so a tall one is lifted to end with the card instead of hanging below.
    const [tooltipHeight, setTooltipHeight] = React.useState(0);
    // The list card's drawn height: a few landmarks make a card shorter than `maxHeight`.
    const [cardHeight, setCardHeight] = React.useState(maxHeight);
    // Windowed virtual slice start index (chunk-aligned to multiples of VIRTUAL_CHUNK_ROWS).
    const [virtualStart, setVirtualStart] = React.useState(0);
    const scrollingRef = React.useRef(false);
    const scrollIdleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastPointerRef = React.useRef<{ x: number; y: number } | null>(null);
    const rangeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastRangeReportAtRef = React.useRef(0);
    const onHoverIndexRef = React.useRef(onHoverIndex);
    onHoverIndexRef.current = onHoverIndex;
    const onLoadMoreRef = React.useRef(onLoadMore);
    onLoadMoreRef.current = onLoadMore;
    const showLoadMoreRef = React.useRef(showLoadMore);
    showLoadMoreRef.current = showLoadMore;
    const loadingMoreRef = React.useRef(!!loadingMore);
    loadingMoreRef.current = !!loadingMore;
    const visibleRef = React.useRef(visible);
    visibleRef.current = visible;
    // Loading lock so scrolling/wheeling at the top triggers at most one load-more per cycle.
    const loadMoreLockRef = React.useRef(false);
    React.useEffect(() => {
        if (!loadingMore) {
            loadMoreLockRef.current = false;
        }
    }, [loadingMore, messages.length]);

    React.useEffect(() => () => {
        if (scrollIdleTimerRef.current !== null) {
            clearTimeout(scrollIdleTimerRef.current);
            scrollIdleTimerRef.current = null;
        }
        if (rangeTimerRef.current !== null) {
            clearTimeout(rangeTimerRef.current);
            rangeTimerRef.current = null;
        }
    }, []);

    const triggerLoadMore = React.useCallback(() => {
        if (!visibleRef.current || !showLoadMoreRef.current || loadingMoreRef.current || loadMoreLockRef.current) {
            return;
        }
        loadMoreLockRef.current = true;
        onLoadMoreRef.current?.();
    }, []);

    // The card hides by clearing the hover; a tooltip left over would greet the next visit.
    React.useEffect(() => {
        if (hoveredIndex === null) setTooltip(null);
    }, [hoveredIndex]);

    const contentHeightRef = React.useRef(0);
    const updateThumbTransform = React.useCallback((y: number) => {
        const el = thumbNodeRef.current;
        if (!el) return;
        const viewport = viewportRef.current;
        const content = contentHeightRef.current;
        const maxScroll = content - viewport;
        const trackHeight = viewport - THUMB_INSET * 2;
        if (maxScroll <= 1 || trackHeight <= THUMB_MIN_HEIGHT) return;
        const thumbHeight = Math.max(THUMB_MIN_HEIGHT, trackHeight * (viewport / content));
        const travel = trackHeight - thumbHeight;
        const clamped = Math.max(0, Math.min(maxScroll, y));
        const translateY = (clamped / maxScroll) * travel;
        el.style.transform = `translate3d(0px, ${translateY}px, 0px)`;
    }, []);

    const syncVirtualWindow = React.useCallback((scrollY: number) => {
        const total = messagesLengthRef.current;
        if (total <= VIRTUALIZE_THRESHOLD_ROWS) {
            setVirtualStart((prev) => (prev === 0 ? prev : 0));
            return;
        }
        const firstVisible = Math.max(0, Math.floor((scrollY - headerOffsetRef.current) / LIST_ROW_HEIGHT));
        const desiredStart = Math.max(
            0,
            Math.floor((firstVisible - VIRTUAL_OVERSCAN_ROWS) / VIRTUAL_CHUNK_ROWS) * VIRTUAL_CHUNK_ROWS,
        );
        setVirtualStart((prev) => (prev === desiredStart ? prev : desiredStart));
    }, []);

    const syncHoverUnderPointer = React.useCallback(() => {
        if (!visibleRef.current || scrollingRef.current) return;
        const pointer = lastPointerRef.current;
        if (!pointer) return;
        const node = cardRef.current as unknown as { getBoundingClientRect?: () => DOMRect } | null;
        const rect = node?.getBoundingClientRect?.();
        if (!rect) return;
        const rowRightBound = rect.right - (THUMB_RIGHT + THUMB_HIT_WIDTH + 2);
        if (pointer.x < rect.left || pointer.x > rowRightBound || pointer.y < rect.top || pointer.y > rect.bottom) {
            return;
        }
        const yInContent = (pointer.y - rect.top) + scrollYRef.current;
        const yFromRows = yInContent - headerOffsetRef.current;
        if (yFromRows < 0) {
            if (showLoadMoreRef.current && yInContent >= LIST_CARD_VERTICAL_PADDING) {
                setLoadMoreHovered(true);
                setTooltip(null);
                onHoverIndexRef.current(null);
            }
            return;
        }
        const index = Math.floor(yFromRows / LIST_ROW_HEIGHT);
        if (index < 0 || index >= messagesLengthRef.current) return;
        setLoadMoreHovered(false);
        const top = headerOffsetRef.current + index * LIST_ROW_HEIGHT - scrollYRef.current;
        setTooltip((prev) => (prev && prev.index === index && prev.top === top ? prev : { index, top }));
        onHoverIndexRef.current(index);
    }, []);

    const markUserScrolling = React.useCallback(() => {
        scrollingRef.current = true;
        if (tooltipOpenRef.current) {
            setTooltip(null);
        }
        if (scrollIdleTimerRef.current !== null) {
            clearTimeout(scrollIdleTimerRef.current);
        }
        scrollIdleTimerRef.current = setTimeout(() => {
            scrollIdleTimerRef.current = null;
            scrollingRef.current = false;
            syncHoverUnderPointer();
        }, SCROLL_HOVER_SUPPRESS_MS);
    }, [syncHoverUnderPointer]);

    // The hover the previous render saw: null means the card was hidden, so the highlight arrives
    // with the card instead of sliding over from where it last was.
    const prevHoveredRef = React.useRef<number | null>(null);
    const cameFromHidden = prevHoveredRef.current === null;
    React.useEffect(() => {
        prevHoveredRef.current = hoveredIndex;
    }, [hoveredIndex]);

    const onVisibleRangeRef = React.useRef(onVisibleRange);
    onVisibleRangeRef.current = onVisibleRange;
    const reportRangeNow = React.useCallback(() => {
        const count = messagesLengthRef.current;
        if (count === 0) return;
        lastRangeReportAtRef.current = performance.now();
        const y = scrollYRef.current - headerOffsetRef.current;
        const last = count - 1;
        const first = Math.max(0, Math.min(last, Math.floor(y / LIST_ROW_HEIGHT)));
        const lastShown = Math.max(first, Math.min(last, Math.floor((y + viewportRef.current - 1) / LIST_ROW_HEIGHT)));
        onVisibleRangeRef.current(first, lastShown);
    }, []);
    const reportRange = React.useCallback(() => {
        const elapsed = performance.now() - lastRangeReportAtRef.current;
        if (elapsed >= RAIL_SYNC_THROTTLE_MS) {
            if (rangeTimerRef.current !== null) {
                clearTimeout(rangeTimerRef.current);
                rangeTimerRef.current = null;
            }
            reportRangeNow();
            return;
        }
        if (rangeTimerRef.current !== null) return;
        rangeTimerRef.current = setTimeout(() => {
            rangeTimerRef.current = null;
            reportRangeNow();
        }, Math.max(16, RAIL_SYNC_THROTTLE_MS - elapsed));
    }, [reportRangeNow]);

    // Each time the card comes up it opens on the reader's own row, in the middle of the list —
    // the list is then browsed by scrolling, which the rail follows.
    const activeIndex = React.useMemo(() => {
        const index = messages.findIndex((message) => message.id === activeMessageId);
        return index >= 0 ? index : messages.length - 1;
    }, [messages, activeMessageId]);
    const activeIndexRef = React.useRef(activeIndex);
    activeIndexRef.current = activeIndex;
    const centreActive = React.useCallback(() => {
        const viewport = viewportRef.current;
        const maxScroll = Math.max(0, contentHeightRef.current - viewport);
        const rowCentre = headerOffsetRef.current + activeIndexRef.current * LIST_ROW_HEIGHT + LIST_ROW_HEIGHT / 2;
        const target = Math.max(0, Math.min(maxScroll, rowCentre - viewport / 2));
        scrollYRef.current = target;
        prevScrollYRef.current = target;
        updateThumbTransform(target);
        syncVirtualWindow(target);
        scrollRef.current?.scrollTo({ y: target, animated: false });
        reportRangeNow();
    }, [reportRangeNow, syncVirtualWindow, updateThumbTransform]);

    // The list glides after the rail instead of jumping: each frame closes a share of the gap to the
    // target, so a pointer that changes its mind mid-way just moves the target and the motion bends
    // towards it rather than queueing behind a finished animation.
    const glideTargetRef = React.useRef<number | null>(null);
    const glideFrameRef = React.useRef<number | null>(null);
    const lastFrameTimeRef = React.useRef(0);
    const stopGlide = React.useCallback(() => {
        if (glideFrameRef.current !== null) {
            cancelAnimationFrame(glideFrameRef.current);
            glideFrameRef.current = null;
        }
        glideTargetRef.current = null;
    }, []);
    React.useEffect(() => stopGlide, [stopGlide]);
    const glideTo = React.useCallback((target: number) => {
        glideTargetRef.current = target;
        if (glideFrameRef.current !== null) return;
        lastFrameTimeRef.current = performance.now();
        const step = (now: number) => {
            const goal = glideTargetRef.current;
            if (goal === null) {
                glideFrameRef.current = null;
                return;
            }
            const dt = Math.min(64, now - lastFrameTimeRef.current);
            lastFrameTimeRef.current = now;
            const current = scrollYRef.current;
            const gap = goal - current;
            const next = Math.abs(gap) < 0.5 ? goal : current + gap * (1 - Math.exp(-dt / GLIDE_TIME_CONSTANT_MS));
            scrollYRef.current = next;
            prevScrollYRef.current = next;
            updateThumbTransform(next);
            syncVirtualWindow(next);
            scrollRef.current?.scrollTo({ y: next, animated: false });
            reportRange();
            if (next === goal) {
                glideFrameRef.current = null;
                glideTargetRef.current = null;
                return;
            }
            glideFrameRef.current = requestAnimationFrame(step);
        };
        glideFrameRef.current = requestAnimationFrame(step);
    }, [reportRange, syncVirtualWindow, updateThumbTransform]);

    // A mark hovered on the rail brings its row to the middle of the list, so the list streams past
    // as the pointer runs down the rail; the first and last rows settle against the ends.
    React.useEffect(() => {
        if (!followHovered || hoveredIndex === null || contentHeightRef.current === 0) return;
        const viewport = viewportRef.current;
        const maxScroll = Math.max(0, contentHeightRef.current - viewport);
        const rowCentre = headerOffsetRef.current + hoveredIndex * LIST_ROW_HEIGHT + LIST_ROW_HEIGHT / 2;
        glideTo(Math.max(0, Math.min(maxScroll, rowCentre - viewport / 2)));
    }, [followHovered, hoveredIndex, glideTo]);

    const scrollFromThumb = React.useCallback((y: number) => {
        stopGlide();
        markUserScrolling();
        scrollYRef.current = y;
        prevScrollYRef.current = y;
        updateThumbTransform(y);
        syncVirtualWindow(y);
        scrollRef.current?.scrollTo({ y, animated: false });
        reportRange();
    }, [markUserScrolling, reportRange, stopGlide, syncVirtualWindow, updateThumbTransform]);
    const getScrollY = React.useCallback(() => scrollYRef.current, []);
    const wasVisibleRef = React.useRef(false);
    React.useEffect(() => {
        const opened = visible && !wasVisibleRef.current;
        wasVisibleRef.current = visible;
        if (opened) centreActive();
    }, [visible, centreActive]);

    // When older landmarks are prepended while the card is open (or the top "load older" bar
    // disappears on the final page), compensate scrollY synchronously before paint so the reader's
    // gaze, scroll thumb, and the row under the pointer stay pinned in place.
    const prevIdsRef = React.useRef<string[]>(messages.map((m) => m.id));
    const prevHeaderOffsetRef = React.useRef(headerOffset);
    React.useLayoutEffect(() => {
        const nextIds = messages.map((m) => m.id);
        const prevIds = prevIdsRef.current;
        const prevHeader = prevHeaderOffsetRef.current;
        prevIdsRef.current = nextIds;
        prevHeaderOffsetRef.current = headerOffset;

        if (!visibleRef.current || prevIds.length === 0) return;
        const expectedContentHeight = LIST_CARD_VERTICAL_PADDING * 2
            + (showLoadMore ? LIST_LOAD_MORE_HEIGHT : 0)
            + nextIds.length * LIST_ROW_HEIGHT;
        const comp = computePrependScrollOffset({
            prevIds,
            nextIds,
            prevScrollY: scrollYRef.current,
            prevHeaderOffset: prevHeader,
            nextHeaderOffset: headerOffset,
            rowHeight: LIST_ROW_HEIGHT,
            viewportHeight: viewportRef.current,
            nextContentHeight: expectedContentHeight,
        });
        if (!comp) return;
        contentHeightRef.current = expectedContentHeight;
        setScrollMetrics((prev) => (prev.content === expectedContentHeight ? prev : { ...prev, content: expectedContentHeight }));
        if (glideTargetRef.current !== null) {
            const maxScroll = Math.max(0, expectedContentHeight - viewportRef.current);
            glideTargetRef.current = Math.max(0, Math.min(maxScroll, glideTargetRef.current + comp.deltaY));
        }
        scrollYRef.current = comp.nextScrollY;
        prevScrollYRef.current = comp.nextScrollY;
        updateThumbTransform(comp.nextScrollY);
        syncVirtualWindow(comp.nextScrollY);
        scrollRef.current?.scrollTo({ y: comp.nextScrollY, animated: false });
        setTooltip((prev) => {
            if (!prev) return null;
            const remapped = remapIndexById(prevIds, nextIds, prev.index);
            return remapped === null ? null : { index: remapped, top: prev.top };
        });
        reportRangeNow();
    }, [messages, headerOffset, showLoadMore, reportRangeNow, syncVirtualWindow, updateThumbTransform]);

    const handleRowHover = React.useCallback((index: number) => {
        // Ignore synthetic hover events fired by Safari as rows stream past a stationary cursor
        // during wheel/trackpad scrolling.
        if (scrollingRef.current) return;
        // The pointer is in the list now; a glide still running would pull the rows from under it.
        stopGlide();
        const top = headerOffsetRef.current + index * LIST_ROW_HEIGHT - scrollYRef.current;
        setTooltip((prev) => (prev && prev.index === index && prev.top === top ? prev : { index, top }));
        onHoverIndexRef.current(index);
    }, [stopGlide]);

    // One highlight slides between rows rather than each row lighting up on its own, so the eye
    // follows the move. It keeps its last row while fading out, and comes back in place.
    const highlightIndexRef = React.useRef(0);
    if (hoveredIndex !== null) highlightIndexRef.current = hoveredIndex;
    const highlightTop = headerOffset + highlightIndexRef.current * LIST_ROW_HEIGHT;

    const tooltipMessage = tooltip !== null ? messages[tooltip.index] : undefined;
    const tooltipTop = tooltip === null
        ? 0
        : Math.max(0, Math.min(tooltip.top, Math.min(cardHeight, maxHeight) - tooltipHeight));

    const handleCardWheel = React.useCallback((event: any) => {
        if (typeof event?.clientX === 'number' && typeof event?.clientY === 'number') {
            lastPointerRef.current = { x: event.clientX, y: event.clientY };
        }
        stopGlide();
        markUserScrolling();
        if (event?.deltaY < 0 && scrollYRef.current <= AUTO_LOAD_TOP_THRESHOLD) {
            triggerLoadMore();
        }
    }, [markUserScrolling, stopGlide, triggerLoadMore]);

    const handleCardMouseMove = React.useCallback((event: any) => {
        if (typeof event?.clientX === 'number' && typeof event?.clientY === 'number') {
            lastPointerRef.current = { x: event.clientX, y: event.clientY };
        }
    }, []);

    const handleCardMouseLeave = React.useCallback(() => {
        lastPointerRef.current = null;
    }, []);

    // Compute visible window slice for fixed-height row virtualization.
    const isVirtualized = messages.length > VIRTUALIZE_THRESHOLD_ROWS;
    const visibleRowCount = Math.ceil(Math.max(180, maxHeight) / LIST_ROW_HEIGHT) + VIRTUAL_OVERSCAN_ROWS * 2 + VIRTUAL_CHUNK_ROWS;
    const sliceStart = isVirtualized ? Math.min(virtualStart, Math.max(0, messages.length - 1)) : 0;
    const sliceEnd = isVirtualized ? Math.min(messages.length, sliceStart + visibleRowCount) : messages.length;
    const topSpacerHeight = sliceStart * LIST_ROW_HEIGHT;
    const bottomSpacerHeight = Math.max(0, (messages.length - sliceEnd) * LIST_ROW_HEIGHT);

    return (
        <View style={{ width: LIST_CARD_WIDTH }}>
            <View
                ref={cardRef}
                {...({
                    onWheel: handleCardWheel,
                    onMouseMove: handleCardMouseMove,
                    onMouseLeave: handleCardMouseLeave,
                } as any)}
                onLayout={(event) => setCardHeight(event.nativeEvent.layout.height)}
                style={{
                    width: LIST_CARD_WIDTH,
                    maxHeight,
                    borderRadius: 14,
                    backgroundColor: palette.cardBackground,
                    borderWidth: 1,
                    borderColor: palette.border,
                    shadowColor: '#000',
                    shadowOpacity: palette.shadowOpacity,
                    shadowRadius: 14,
                    shadowOffset: { width: 0, height: 8 },
                    // `overflow: clip` on Web avoids turning the shadowed outer card into a
                    // scroll container, allowing Safari's compositor to scroll the inner list
                    // asynchronously without re-clipping & repainting the shadow every frame.
                    overflow: Platform.OS === 'web' ? ('clip' as any) : 'hidden',
                }}
            >
                <ScrollView
                    ref={scrollRef}
                    {...({ dataSet: { minimapScroller: 'true' } } as any)}
                    style={{ maxHeight }}
                    contentContainerStyle={{ paddingVertical: LIST_CARD_VERTICAL_PADDING }}
                    // The system bar differs per browser and fades out; the card draws its own thumb.
                    showsVerticalScrollIndicator={false}
                    scrollEventThrottle={16}
                    onScroll={(event) => {
                        // While gliding the glide owns the position: a scroll event reports the
                        // frame before, and taking it would pull the list back a step each frame.
                        if (glideFrameRef.current !== null) return;
                        const prevY = prevScrollYRef.current;
                        const y = event.nativeEvent.contentOffset.y;
                        const userScrolled = Math.abs(y - prevY) >= 1;
                        scrollYRef.current = y;
                        prevScrollYRef.current = y;
                        if (userScrolled) {
                            markUserScrolling();
                        }
                        updateThumbTransform(y);
                        syncVirtualWindow(y);
                        reportRange();
                        if (prevY > AUTO_LOAD_TOP_THRESHOLD && y <= AUTO_LOAD_TOP_THRESHOLD) {
                            triggerLoadMore();
                        }
                    }}
                    onLayout={(event) => {
                        const height = event.nativeEvent.layout.height;
                        viewportRef.current = height;
                        setScrollMetrics((prev) => (prev.viewport === height ? prev : { ...prev, viewport: height }));
                        reportRange();
                    }}
                    onContentSizeChange={(_width, height) => {
                        // The first measure can land after the card was asked to show; open on
                        // the reader's row once the list knows how tall it is.
                        const firstMeasure = contentHeightRef.current === 0;
                        contentHeightRef.current = height;
                        setScrollMetrics((prev) => (prev.content === height ? prev : { ...prev, content: height }));
                        if (firstMeasure && visible) centreActive();
                    }}
                >
                    <View
                        pointerEvents="none"
                        style={{
                            position: 'absolute',
                            top: 0,
                            left: 4,
                            right: 4,
                            height: LIST_ROW_HEIGHT,
                            borderRadius: 8,
                            backgroundColor: palette.highlight,
                            opacity: hoveredIndex === null ? 0 : 1,
                            transform: [{ translateY: highlightTop }],
                            transitionProperty: cameFromHidden ? 'opacity' : 'transform, opacity',
                            transitionDuration: '140ms',
                            transitionTimingFunction: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
                        } as any}
                    />
                    {showLoadMore ? (
                        <Pressable
                            onPress={triggerLoadMore}
                            onHoverIn={() => {
                                setLoadMoreHovered(true);
                                setTooltip(null);
                                onHoverIndexRef.current(null);
                            }}
                            onHoverOut={() => setLoadMoreHovered(false)}
                            disabled={!!loadingMore}
                            accessibilityRole="button"
                            accessibilityLabel={loadingMore ? t('session.minimapLoadingOlder') : t('session.minimapLoadOlder')}
                            style={{
                                height: LIST_LOAD_MORE_HEIGHT,
                                marginHorizontal: 4,
                                paddingLeft: 10,
                                paddingRight: 26,
                                borderRadius: 8,
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: 'center',
                                gap: 6,
                                backgroundColor: loadMoreHovered && !loadingMore ? palette.highlight : 'transparent',
                                cursor: (loadingMore ? 'default' : 'pointer') as any,
                                transitionProperty: 'background-color',
                                transitionDuration: '140ms',
                            } as any}
                        >
                            {loadingMore ? (
                                <ActivityIndicator size="small" color={palette.textFaint} style={{ transform: [{ scale: 0.7 }] }} />
                            ) : null}
                            <Text
                                numberOfLines={1}
                                style={{
                                    fontSize: 11,
                                    color: loadMoreHovered && !loadingMore ? palette.text : palette.textFaint,
                                }}
                            >
                                {loadingMore ? t('session.minimapLoadingOlder') : t('session.minimapLoadOlder')}
                            </Text>
                        </Pressable>
                    ) : null}
                    {topSpacerHeight > 0 ? <View style={{ height: topSpacerHeight }} /> : null}
                    {messages.slice(sliceStart, sliceEnd).map((message, offset) => {
                        const index = sliceStart + offset;
                        return (
                            <ListRow
                                key={message.id}
                                message={message}
                                index={index}
                                isActive={message.id === activeMessageId}
                                isHovered={hoveredIndex === index}
                                linkColor={linkColor}
                                palette={palette}
                                onHover={handleRowHover}
                                onJump={onJump}
                            />
                        );
                    })}
                    {bottomSpacerHeight > 0 ? <View style={{ height: bottomSpacerHeight }} /> : null}
                </ScrollView>
                <ScrollThumb
                    thumbNodeRef={thumbNodeRef}
                    viewportHeight={scrollMetrics.viewport}
                    contentHeight={scrollMetrics.content}
                    onDragScroll={scrollFromThumb}
                    getScrollY={getScrollY}
                    onDrag={onThumbDrag}
                    containerRef={cardRef}
                />
            </View>
            {tooltipMessage && tooltip ? (
                <MinimapPreviewCard
                    expand
                    message={tooltipMessage}
                    maxHeight={maxHeight}
                    onLayout={(event) => setTooltipHeight(event.nativeEvent.layout.height)}
                    style={{ position: 'absolute', right: LIST_CARD_WIDTH + 10, top: tooltipTop }}
                />
            ) : null}
        </View>
    );
});
