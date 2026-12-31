import * as React from 'react';
import { ActivityIndicator, LayoutChangeEvent, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { AskUserQuestionMessage, MinimapMessage, readAskUserQuestionAnswer, SentFilesMessage, UserTextMessage } from '@/sync/typesMessage';
import { formatMessageTime } from '@/utils/messageTime';
import { t } from '@/text';
import { computePrependScrollOffset } from './minimapPrepend';

export const PREVIEW_WIDTH = 260;
/** Width of the expanded desktop minimap card (contains both row text and right-edge tick marks). */
export const LIST_CARD_WIDTH = 280;
/** Compact row height shared by collapsed ticks and expanded rows so ticks never shift on hover. */
export const LIST_ROW_HEIGHT = 30;
/** Height of the top "load older landmarks" strip shown while older pages remain. */
export const LIST_LOAD_MORE_HEIGHT = 28;
export const LIST_CARD_VERTICAL_PADDING = 6;
const AUTO_LOAD_TOP_THRESHOLD = 4;
const MAX_PREVIEW_CHARS = 180;
/** Windowed virtualization parameters for long landmark lists (fixed row height). */
const VIRTUALIZE_THRESHOLD_ROWS = 60;
const VIRTUAL_OVERSCAN_ROWS = 20;
const VIRTUAL_CHUNK_ROWS = 16;
/**
 * Longest auto-follow glide, in rows. The glide keeps both its start and end rows mounted, and the
 * virtual window (overscan + chunk slack) only guarantees ~21 rows of extra coverage; longer jumps
 * start the glide this many rows short of the target instead.
 */
const GLIDE_MAX_ROWS = 18;
/** CSS equivalents of the cubic easings the old rAF glide used. */
const GLIDE_EASE_OUT = 'cubic-bezier(0.33, 1, 0.68, 1)';
const GLIDE_EASE_IN_OUT = 'cubic-bezier(0.65, 0, 0.35, 1)';

type MinimapGlide = {
    animation: Animation;
    fromY: number;
    toY: number;
};

let minimapScrollerStyleInjected = false;
function ensureMinimapScrollerStyle() {
    if (minimapScrollerStyleInjected || Platform.OS !== 'web' || typeof document === 'undefined') return;
    minimapScrollerStyleInjected = true;
    let style = document.getElementById('happy-minimap-scroller-style') as HTMLStyleElement | null;
    if (!style) {
        style = document.createElement('style');
        style.id = 'happy-minimap-scroller-style';
        document.head.appendChild(style);
    }
    style.textContent = [
        '[data-minimap-scroller="true"] { position: relative; z-index: 1; -webkit-overflow-scrolling: touch; overscroll-behavior: contain; will-change: scroll-position; transform: translate3d(0, 0, 0); contain: layout style paint; scrollbar-width: none; -ms-overflow-style: none; }',
        '[data-minimap-scroller="true"]::-webkit-scrollbar { display: none; }',
        // Collapse react-native-web's default `position: relative; z-index: 0` on every `div`,
        // `span`, and `<button>` (Pressable) inside the minimap scroller so WebKit allocates
        // ZERO nested RenderLayers inside the list.
        '[data-minimap-scroller="true"] :is(div, span, button) { position: static !important; z-index: auto !important; }',
        '[data-minimap-row="true"] { border-radius: 8px; }',
        // DeepSeek-style show/hide transition:
        // - Card surface transitions background, border-color, and matching rgba box-shadow over 0.2s ease
        //   (using matching `0 8px 24px rgba(0,0,0,0)` at rest so shadow interpolates instead of snapping).
        // - Row text & scroll thumb fade in/out crisply over 0.1s so text clears first and the
        //   card shell melts smoothly around the stationary ticks.
        // - Subtle 28px top/bottom edge fade masks dissolve overflowing rows cleanly when expanded.
        '[data-minimap-card="true"] { position: relative; isolation: isolate; contain: layout style paint; transition: background-color 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease; }',
        '[data-minimap-card="true"]:not([data-minimap-expanded="true"]) { pointer-events: none !important; background-color: transparent !important; border-color: transparent !important; box-shadow: 0 8px 24px rgba(0, 0, 0, 0) !important; }',
        '[data-minimap-card="true"]:not([data-minimap-expanded="true"]) * { pointer-events: none !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="dark"] { box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22); }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="light"] { box-shadow: 0 8px 24px rgba(0, 0, 0, 0.10); }',
        '[data-minimap-card="true"]::before, [data-minimap-card="true"]::after { content: ""; position: absolute; left: 0; right: 0; height: 28px; pointer-events: none; z-index: 2; opacity: 0; transition: opacity 0.2s ease; }',
        '[data-minimap-card="true"]::before { top: 0; border-top-left-radius: 16px; border-top-right-radius: 16px; }',
        '[data-minimap-card="true"]::after { bottom: 0; border-bottom-left-radius: 16px; border-bottom-right-radius: 16px; }',
        '[data-minimap-card="true"][data-minimap-theme="dark"]::before { background: linear-gradient(180deg, rgba(40, 40, 42, 0.92) 20%, rgba(40, 40, 42, 0) 100%); }',
        '[data-minimap-card="true"][data-minimap-theme="dark"]::after { background: linear-gradient(0deg, rgba(40, 40, 42, 0.92) 20%, rgba(40, 40, 42, 0) 100%); }',
        '[data-minimap-card="true"][data-minimap-theme="light"]::before { background: linear-gradient(180deg, rgba(255, 255, 255, 0.97) 20%, rgba(255, 255, 255, 0) 100%); }',
        '[data-minimap-card="true"][data-minimap-theme="light"]::after { background: linear-gradient(0deg, rgba(255, 255, 255, 0.97) 20%, rgba(255, 255, 255, 0) 100%); }',
        // Match DeepSeek: fade masks engage immediately on expand (`transition: none`) so they
        // never lag behind the 100ms text reveal, then fade out over 0.2s when collapsing.
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-at-top="false"]::before { opacity: 1; transition: none; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-at-bottom="false"]::after { opacity: 1; transition: none; }',
        // Keep collapsed row labels hidden with `visibility: hidden` (ZERO RenderLayers at rest
        // across 50+ rows, vs `opacity: 0` which forced 50+ permanent RenderLayers in WebKit),
        // and play a crisp 100ms fade-in when expanded.
        '@keyframes happy-minimap-text-in { from { opacity: 0; } to { opacity: 1; } }',
        '[data-minimap-card="true"]:not([data-minimap-expanded="true"]) [data-minimap-row-content="true"], [data-minimap-card="true"]:not([data-minimap-expanded="true"]) [data-minimap-load-more="true"] { visibility: hidden; }',
        // Collapsed rows only draw their tick: drop the label/icon boxes entirely (the row-content
        // View stays as the flex spacer that keeps the tick in place). Each single-line label is an
        // `overflow: hidden` ellipsis box, i.e. a RenderLayer in WebKit even while invisible, so the
        // collapsed minimap otherwise keeps ~100 layers that every compositing update and every
        // wheel-event hit test walks while the chat scrolls.
        '[data-minimap-card="true"]:not([data-minimap-expanded="true"]) [data-minimap-row-content="true"] > * { display: none !important; }',
        '[data-minimap-thumb="true"] { opacity: 0; transition: opacity 0.1s ease-out; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"] [data-minimap-row-content="true"], [data-minimap-card="true"][data-minimap-expanded="true"] [data-minimap-load-more="true"] { visibility: visible; animation: happy-minimap-text-in 0.1s ease; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"] [data-minimap-thumb="true"] { opacity: 1; }',
        // Subtle text/tick brightening via native CSS `:hover` (zero DOM mutations during scroll);
        // the live row background highlight is rendered by a GPU-composited `translate3d` layer.
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="dark"] [data-minimap-row="true"]:not([data-minimap-active="true"]):hover [data-minimap-row-text="true"] { color: #fff !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="dark"] [data-minimap-row="true"]:not([data-minimap-active="true"]):hover [data-minimap-tick="true"] { background-color: rgba(255, 255, 255, 0.72) !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="dark"] [data-minimap-load-more="true"]:not([aria-disabled="true"]):hover { background-color: rgba(255, 255, 255, 0.07) !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="dark"] [data-minimap-load-more="true"]:not([aria-disabled="true"]):hover [data-minimap-load-more-text="true"] { color: #fff !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="light"] [data-minimap-row="true"]:not([data-minimap-active="true"]):hover [data-minimap-row-text="true"] { color: rgba(0, 0, 0, 0.88) !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="light"] [data-minimap-row="true"]:not([data-minimap-active="true"]):hover [data-minimap-tick="true"] { background-color: rgba(0, 0, 0, 0.65) !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="light"] [data-minimap-load-more="true"]:not([aria-disabled="true"]):hover { background-color: rgba(0, 0, 0, 0.06) !important; }',
        '[data-minimap-card="true"][data-minimap-expanded="true"][data-minimap-theme="light"] [data-minimap-load-more="true"]:not([aria-disabled="true"]):hover [data-minimap-load-more-text="true"] { color: rgba(0, 0, 0, 0.88) !important; }',
    ].join('\n');
}

/**
 * The minimap's cards in each scheme: a dark glass card on a dark screen, a light one on a light
 * screen. Two fixed objects rather than colours read off the theme at each use, so memoized rows
 * see the same strings until the scheme itself changes.
 */
const DARK_PALETTE = {
    previewBackground: 'rgba(40, 40, 42, 0.90)',
    cardBackground: 'rgba(40, 40, 42, 0.92)',
    border: 'rgba(255, 255, 255, 0.06)',
    shadowOpacity: 0.18,
    text: '#fff',
    textMuted: 'rgba(255, 255, 255, 0.72)',
    textFaint: 'rgba(255, 255, 255, 0.60)',
    highlight: 'rgba(255, 255, 255, 0.07)',
    thumb: 'rgba(255, 255, 255, 0.20)',
    thumbActive: 'rgba(255, 255, 255, 0.40)',
    tick: 'rgba(255, 255, 255, 0.24)',
    tickHover: 'rgba(255, 255, 255, 0.72)',
    tickActive: 'rgba(255, 255, 255, 0.92)',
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
    tick: 'rgba(0, 0, 0, 0.20)',
    tickHover: 'rgba(0, 0, 0, 0.65)',
    tickActive: 'rgba(0, 0, 0, 0.85)',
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
    onJump: (message: MinimapMessage) => void;
    maxHeight: number;
    /**
     * Whether the card is expanded (hovered). When false, the card stays mounted in place with a
     * transparent click-through shell so only each row's right-edge tick mark is visible.
     */
    visible: boolean;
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

/** Inset of the scroll track from the card's top and bottom edges (matches DeepSeek's 8px gutter). */
const THUMB_INSET = 8;
const THUMB_WIDTH = 6;
/** The thumb thickens slightly under the pointer, growing inwards from the card's edge. */
const THUMB_ACTIVE_WIDTH = 8;
/** Gap between the thumb and the card's right edge (matches DeepSeek's 2px). */
const THUMB_RIGHT = 2;
/** The strip that catches the pointer, wider than the thumb so it is easy to grab. */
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
            {...({ dataSet: { minimapThumb: 'true' } } as any)}
            style={{ position: 'absolute', top: THUMB_INSET, bottom: THUMB_INSET, right: THUMB_RIGHT, width: THUMB_HIT_WIDTH, zIndex: 3 }}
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
    isActive: boolean;
    palette: MinimapPalette;
    onJump: (message: MinimapMessage) => void;
};

// Memoized: only the previously-active and newly-active rows re-render when reading position
// changes. Every `div` inside `[data-minimap-scroller="true"]` is flattened to `position: static`
// so WebKit creates zero nested RenderLayers, and the hover pill is a single GPU `translate3d`
// overlay outside the scroller (zero style recalc / backing-store repaint during scroll).
const ListRow = React.memo(function ListRow({ message, isActive, palette, onJump }: ListRowProps) {
    const label = React.useMemo(() => getRowLabel(message), [message]);
    const tooltipTitle = React.useMemo(() => getPreviewText(message, false), [message]);
    const iconName = React.useMemo(() => getMinimapRowIcon(message), [message]);
    const rowColor = isActive ? palette.text : palette.textMuted;
    const tickColor = isActive ? palette.tickActive : palette.tick;
    const nodeRef = React.useRef<HTMLElement | null>(null);
    const titleRef = React.useRef(tooltipTitle);
    titleRef.current = tooltipTitle;
    const setNodeRef = React.useCallback((node: unknown) => {
        const el = (node as HTMLElement | null) ?? null;
        nodeRef.current = el;
        if (Platform.OS === 'web' && el) {
            el.title = titleRef.current;
        }
    }, []);
    React.useEffect(() => {
        if (Platform.OS === 'web' && nodeRef.current) {
            nodeRef.current.title = tooltipTitle;
        }
    }, [tooltipTitle]);
    return (
        <Pressable
            ref={setNodeRef as any}
            onPress={() => onJump(message)}
            accessibilityRole="button"
            accessibilityLabel={label}
            {...({
                dataSet: isActive
                    ? { minimapRow: 'true', minimapActive: 'true' }
                    : { minimapRow: 'true' },
            } as any)}
            style={{
                height: LIST_ROW_HEIGHT,
                flexShrink: 0,
                marginLeft: 4,
                marginRight: 4,
                paddingLeft: 10,
                paddingRight: 7,
                flexDirection: 'row',
                alignItems: 'center',
                cursor: 'pointer' as any,
            }}
        >
            <View
                {...({ dataSet: { minimapRowContent: 'true' } } as any)}
                style={{
                    flex: 1,
                    minWidth: 0,
                    flexDirection: 'row',
                    alignItems: 'center',
                    marginRight: 8,
                }}
            >
                {iconName ? (
                    <Ionicons
                        name={iconName}
                        size={13}
                        color={rowColor}
                        style={{ marginRight: 6, flexShrink: 0 }}
                    />
                ) : null}
                <Text
                    numberOfLines={1}
                    {...({ dataSet: { minimapRowText: 'true' } } as any)}
                    style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 13,
                        fontWeight: isActive ? '500' : '400',
                        color: rowColor,
                        transitionProperty: 'color',
                        transitionDuration: '160ms',
                    } as any}
                >
                    {label}
                </Text>
            </View>
            <View
                pointerEvents="none"
                style={{
                    width: 12,
                    height: 20,
                    alignItems: 'flex-end',
                    justifyContent: 'center',
                    flexShrink: 0,
                }}
            >
                <View
                    {...({ dataSet: { minimapTick: 'true' } } as any)}
                    style={{
                        width: 8,
                        height: 2,
                        borderRadius: 4,
                        backgroundColor: tickColor,
                        transitionProperty: 'background-color',
                        transitionDuration: '200ms',
                    } as any}
                />
            </View>
        </Pressable>
    );
});

/**
 * Unified desktop minimap list: at rest only each row's right-edge tick mark is visible; on hover
 * the card surface and row labels fade in smoothly around those exact same ticks.
 */
export const MinimapListCard = React.memo(function MinimapListCard({ messages, activeMessageId, onJump, maxHeight, visible, onThumbDrag, hasMore, loadingMore, onLoadMore }: MinimapListCardProps) {
    ensureMinimapScrollerStyle();
    const { theme } = useUnistyles();
    const palette = useMinimapPalette();
    const scrollerElRef = React.useRef<HTMLDivElement | null>(null);
    const showLoadMore = !!(hasMore && onLoadMore);
    const headerOffset = LIST_CARD_VERTICAL_PADDING + (showLoadMore ? LIST_LOAD_MORE_HEIGHT : 0);
    const headerOffsetRef = React.useRef(headerOffset);
    headerOffsetRef.current = headerOffset;
    const messagesLengthRef = React.useRef(messages.length);
    messagesLengthRef.current = messages.length;
    const exactContentHeight = LIST_CARD_VERTICAL_PADDING * 2
        + (showLoadMore ? LIST_LOAD_MORE_HEIGHT : 0)
        + messages.length * LIST_ROW_HEIGHT;
    const exactViewportHeight = Math.min(exactContentHeight, maxHeight);
    const scrollYRef = React.useRef(0);
    const prevScrollYRef = React.useRef(0);
    const viewportRef = React.useRef(exactViewportHeight);
    viewportRef.current = exactViewportHeight;
    const contentHeightRef = React.useRef(exactContentHeight);
    contentHeightRef.current = exactContentHeight;
    // Direct DOM node for the custom scroll thumb: updated imperatively via `translate3d` on scroll.
    const thumbNodeRef = React.useRef<HTMLElement | null>(null);
    const hoverPillElRef = React.useRef<HTMLDivElement | null>(null);
    const cardRef = React.useRef<View>(null);
    // GPU-composited hover pill tracker: moves a single `translate3d` pill behind the scroller on
    // mousemove / rAF scroll with ZERO DOM attribute mutations, ZERO Style::TreeResolver recalc,
    // and ZERO scroller backing-store repaint during scroll!
    const pointerYInCardRef = React.useRef<number | null>(null);
    const hoverPillVisibleRef = React.useRef(false);
    const clearHoveredRow = React.useCallback(() => {
        const pill = hoverPillElRef.current;
        if (pill && hoverPillVisibleRef.current) {
            pill.style.opacity = '0';
            hoverPillVisibleRef.current = false;
        }
    }, []);
    const syncHoveredRow = React.useCallback((scrollY: number) => {
        const pill = hoverPillElRef.current;
        const yInCard = pointerYInCardRef.current;
        if (!pill || !visibleRef.current || yInCard === null) {
            clearHoveredRow();
            return;
        }
        const yFromRows = yInCard + scrollY - headerOffsetRef.current;
        const index = yFromRows >= 0 ? Math.floor(yFromRows / LIST_ROW_HEIGHT) : -1;
        if (index < 0 || index >= messagesLengthRef.current) {
            clearHoveredRow();
            return;
        }
        const rowTopInCard = headerOffsetRef.current + index * LIST_ROW_HEIGHT - scrollY;
        pill.style.transform = `translate3d(0px, ${rowTopInCard}px, 0px)`;
        if (!hoverPillVisibleRef.current) {
            pill.style.opacity = '1';
            hoverPillVisibleRef.current = true;
        }
    }, [clearHoveredRow]);
    const updatePointerFromEvent = React.useCallback((event: any) => {
        if (typeof event?.clientX !== 'number' || typeof event?.clientY !== 'number') return;
        const node = cardRef.current as unknown as { getBoundingClientRect?: () => DOMRect } | null;
        const rect = node?.getBoundingClientRect?.();
        if (!rect) return;
        const rowRightBound = rect.right - (THUMB_RIGHT + THUMB_HIT_WIDTH);
        if (
            event.clientX < rect.left
            || event.clientX > rowRightBound
            || event.clientY < rect.top
            || event.clientY > rect.bottom
        ) {
            pointerYInCardRef.current = null;
            clearHoveredRow();
            return;
        }
        pointerYInCardRef.current = event.clientY - rect.top;
        syncHoveredRow(scrollYRef.current);
    }, [clearHoveredRow, syncHoveredRow]);
    // Windowed virtual slice start index (chunk-aligned to multiples of VIRTUAL_CHUNK_ROWS).
    const [virtualStart, setVirtualStart] = React.useState(0);
    const scrollRafRef = React.useRef<number | null>(null);
    // In-flight auto-follow glide. The scroller already sits at `toY`; the content carries a
    // compositor-driven transform animation from `toY - fromY` back to 0, so the glide keeps
    // running smoothly even while the chat list blocks the main thread mounting rows.
    const glideRef = React.useRef<MinimapGlide | null>(null);
    const contentElRef = React.useRef<HTMLDivElement | null>(null);
    const didInitialCenterRef = React.useRef(false);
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
        if (scrollRafRef.current !== null) {
            cancelAnimationFrame(scrollRafRef.current);
            scrollRafRef.current = null;
        }
        glideRef.current?.animation.cancel();
        glideRef.current = null;
    }, []);

    const triggerLoadMore = React.useCallback(() => {
        if (!visibleRef.current || !showLoadMoreRef.current || loadingMoreRef.current || loadMoreLockRef.current) {
            return;
        }
        loadMoreLockRef.current = true;
        onLoadMoreRef.current?.();
    }, []);

    const updateEdgeFadeMasks = React.useCallback((y: number) => {
        const cardEl = cardRef.current as unknown as HTMLElement | null;
        if (!cardEl?.dataset) return;
        const maxScroll = Math.max(0, contentHeightRef.current - viewportRef.current);
        const atTop = maxScroll <= 2 || y <= 2 ? 'true' : 'false';
        const atBottom = maxScroll <= 2 || y >= maxScroll - 2 ? 'true' : 'false';
        if (cardEl.dataset.minimapAtTop !== atTop) cardEl.dataset.minimapAtTop = atTop;
        if (cardEl.dataset.minimapAtBottom !== atBottom) cardEl.dataset.minimapAtBottom = atBottom;
    }, []);
    const updateThumbTransform = React.useCallback((y: number) => {
        updateEdgeFadeMasks(y);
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
    }, [updateEdgeFadeMasks]);

    const syncVirtualWindow = React.useCallback((scrollY: number) => {
        const total = messagesLengthRef.current;
        if (total <= VIRTUALIZE_THRESHOLD_ROWS) {
            setVirtualStart((prev) => (prev === 0 ? prev : 0));
            return;
        }
        // While a glide is in flight the visible rows move between `fromY` and `toY`; anchor on
        // the upper one so the window keeps both ends mounted (see GLIDE_MAX_ROWS).
        const glide = glideRef.current;
        const anchorY = glide ? Math.min(scrollY, glide.fromY, glide.toY) : scrollY;
        const firstVisible = Math.max(0, Math.floor((anchorY - headerOffsetRef.current) / LIST_ROW_HEIGHT));
        const desiredStart = Math.max(
            0,
            Math.floor((firstVisible - VIRTUAL_OVERSCAN_ROWS) / VIRTUAL_CHUNK_ROWS) * VIRTUAL_CHUNK_ROWS,
        );
        setVirtualStart((prev) => (prev === desiredStart ? prev : desiredStart));
    }, []);

    const activeIndex = React.useMemo(() => {
        const index = messages.findIndex((message) => message.id === activeMessageId);
        return index >= 0 ? index : messages.length - 1;
    }, [messages, activeMessageId]);
    const activeIndexRef = React.useRef(activeIndex);
    activeIndexRef.current = activeIndex;

    // Stop an in-flight glide and pin the scroller where the reader currently SEES the ticks, so
    // wheel / thumb / expand interrupts never make the list jump. Returns that committed Y.
    const cancelSmoothScroll = React.useCallback((): number | null => {
        const glide = glideRef.current;
        if (!glide) return null;
        let visualY = glide.toY;
        const content = contentElRef.current;
        if (content && typeof DOMMatrixReadOnly !== 'undefined') {
            const transform = getComputedStyle(content).transform;
            if (transform && transform !== 'none') {
                visualY = glide.toY - new DOMMatrixReadOnly(transform).m42;
            }
        }
        glideRef.current = null;
        glide.animation.cancel();
        scrollYRef.current = visualY;
        prevScrollYRef.current = visualY;
        updateThumbTransform(visualY);
        syncVirtualWindow(visualY);
        const el = scrollerElRef.current;
        if (el) el.scrollTop = visualY;
        return visualY;
    }, [syncVirtualWindow, updateThumbTransform]);

    const scrollToTarget = React.useCallback((
        target: number,
        animated: boolean,
        options?: { durationMs?: number; easing?: 'easeOut' | 'easeInOut' },
    ) => {
        const interruptedY = cancelSmoothScroll();
        const el = scrollerElRef.current;
        const jumpTo = () => {
            scrollYRef.current = target;
            prevScrollYRef.current = target;
            updateThumbTransform(target);
            syncVirtualWindow(target);
            if (el) el.scrollTop = target;
        };
        if (!el) {
            jumpTo();
            return;
        }
        const startY = interruptedY ?? el.scrollTop;
        const content = contentElRef.current;
        if (!animated || Math.abs(target - startY) < 1 || !content || typeof content.animate !== 'function') {
            jumpTo();
            return;
        }
        // FLIP glide: jump the native scroll position to the target right away, then let the
        // compositor animate the content from where it was back to rest. A rAF loop that writes
        // `scrollTop` every frame stalls whenever the chat list holds the main thread (mounting
        // rows, WebKit style recalc) — which is exactly while the reader is scrolling the chat.
        const maxGlide = GLIDE_MAX_ROWS * LIST_ROW_HEIGHT;
        const fromY = Math.abs(target - startY) > maxGlide
            ? target - Math.sign(target - startY) * maxGlide
            : startY;
        const distance = Math.abs(target - fromY);
        const durationMs = options?.durationMs ?? Math.min(460, Math.max(300, 260 + distance * 0.25));
        const easing = options?.easing ?? (distance > LIST_ROW_HEIGHT * 3 ? 'easeInOut' : 'easeOut');
        const animation = content.animate(
            [
                { transform: `translate3d(0px, ${target - fromY}px, 0px)` },
                { transform: 'translate3d(0px, 0px, 0px)' },
            ],
            { duration: durationMs, easing: easing === 'easeInOut' ? GLIDE_EASE_IN_OUT : GLIDE_EASE_OUT },
        );
        const glide: MinimapGlide = { animation, fromY, toY: target };
        // Set before syncing the virtual window so both ends of the glide stay mounted.
        glideRef.current = glide;
        jumpTo();
        animation.onfinish = () => {
            if (glideRef.current !== glide) return;
            glideRef.current = null;
            syncVirtualWindow(scrollYRef.current);
        };
    }, [cancelSmoothScroll, syncVirtualWindow, updateThumbTransform]);

    // Auto-follow scroll positions sit on the row grid: the top edge lands exactly one vertical
    // padding above a row and, because the card height is whole rows (see ConversationMinimap),
    // the bottom edge lands one padding below a row — no tick is ever cut in half by an edge.
    const snapToRowGrid = React.useCallback((y: number, maxScroll: number) => {
        const gridOrigin = headerOffsetRef.current - LIST_CARD_VERTICAL_PADDING;
        const minY = ((gridOrigin % LIST_ROW_HEIGHT) + LIST_ROW_HEIGHT) % LIST_ROW_HEIGHT;
        const snapped = gridOrigin + Math.round((y - gridOrigin) / LIST_ROW_HEIGHT) * LIST_ROW_HEIGHT;
        return Math.max(Math.min(minY, maxScroll), Math.min(maxScroll, snapped));
    }, []);

    const centreActive = React.useCallback((animated = false) => {
        const viewport = viewportRef.current;
        const content = contentHeightRef.current;
        if (viewport <= 0 || content <= 0) return;
        const maxScroll = Math.max(0, content - viewport);
        const rowCentre = headerOffsetRef.current + activeIndexRef.current * LIST_ROW_HEIGHT + LIST_ROW_HEIGHT / 2;
        const target = snapToRowGrid(rowCentre - viewport / 2, maxScroll);
        scrollToTarget(target, animated);
    }, [scrollToTarget, snapToRowGrid]);

    // DeepSeek-style tracking: while the active tick is already inside the visible minimap window,
    // leave the ticks stationary so the active indicator glides naturally from tick to tick as the
    // user scrolls the chat. Only scroll (smoothly) when the active tick actually leaves view.
    const ensureActiveVisible = React.useCallback((
        animated: boolean,
        options?: { durationMs?: number; easing?: 'easeOut' | 'easeInOut' },
    ) => {
        const viewport = viewportRef.current;
        const content = contentHeightRef.current;
        if (viewport <= 0 || content <= 0) return;
        const maxScroll = Math.max(0, content - viewport);
        const rowTop = headerOffsetRef.current + activeIndexRef.current * LIST_ROW_HEIGHT;
        const rowBottom = rowTop + LIST_ROW_HEIGHT;
        const currentY = scrollerElRef.current?.scrollTop ?? scrollYRef.current;
        const visibleTop = currentY + LIST_CARD_VERTICAL_PADDING;
        const visibleBottom = currentY + viewport - LIST_CARD_VERTICAL_PADDING;
        if (rowTop >= visibleTop && rowBottom <= visibleBottom) {
            return;
        }
        const rowCentre = rowTop + LIST_ROW_HEIGHT / 2;
        const target = snapToRowGrid(rowCentre - viewport / 2, maxScroll);
        if (Math.abs(target - currentY) < 1) return;
        scrollToTarget(target, animated, options);
    }, [scrollToTarget, snapToRowGrid]);

    const scrollFromThumb = React.useCallback((y: number) => {
        scrollToTarget(y, false);
    }, [scrollToTarget]);
    const getScrollY = React.useCallback(() => scrollYRef.current, []);

    // Center on initial mount and re-sync when viewport height changes while collapsed.
    React.useLayoutEffect(() => {
        if (!didInitialCenterRef.current && scrollerElRef.current) {
            didInitialCenterRef.current = true;
            centreActive(false);
        } else if (!visibleRef.current) {
            ensureActiveVisible(false);
        }
        updateEdgeFadeMasks(scrollYRef.current);
    }, [exactViewportHeight, centreActive, ensureActiveVisible, updateEdgeFadeMasks]);

    // Follow activeMessageId / newly appended messages while collapsed — ONLY when the reader
    // scrolls the chat (`activeIndex` changes) or sends a new message (`messages.length` grows).
    // Closing the minimap itself preserves where the user browsed (matching DeepSeek).
    const prevTrackedRef = React.useRef({ activeIndex, count: messages.length });
    React.useEffect(() => {
        const prev = prevTrackedRef.current;
        const changed = prev.activeIndex !== activeIndex || prev.count !== messages.length;
        prevTrackedRef.current = { activeIndex, count: messages.length };
        if (!changed || visible || contentHeightRef.current <= 0) return;
        ensureActiveVisible(true);
    }, [activeIndex, messages.length, visible, ensureActiveVisible]);

    // Opening the card cancels any in-flight glide so ticks never shift under the pointer; closing
    // only clears the hover pill without resetting the user's browsed scroll position.
    React.useEffect(() => {
        if (visible) {
            cancelSmoothScroll();
        } else {
            pointerYInCardRef.current = null;
            clearHoveredRow();
        }
    }, [visible, cancelSmoothScroll, clearHoveredRow]);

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
        scrollToTarget(comp.nextScrollY, false);
    }, [messages, headerOffset, showLoadMore, scrollToTarget]);

    const handleCardMouseLeave = React.useCallback(() => {
        pointerYInCardRef.current = null;
        clearHoveredRow();
    }, [clearHoveredRow]);

    // Passive native scroll + wheel listeners on the plain `<div>` scroller: keeps WebKit's
    // compositor thread scrolling 100% asynchronously without waiting for JS wheel handlers, and
    // coalesces thumb/fade/hover-pill GPU transforms to at most once per animation frame.
    const detachScrollerListenersRef = React.useRef<(() => void) | null>(null);
    const handleScrollerRef = React.useCallback((el: HTMLDivElement | null) => {
        if (scrollerElRef.current === el) return;
        detachScrollerListenersRef.current?.();
        detachScrollerListenersRef.current = null;
        scrollerElRef.current = el;
        if (!el) return;
        const flushScroll = () => {
            scrollRafRef.current = null;
            const node = scrollerElRef.current;
            if (!node) return;
            const prevY = prevScrollYRef.current;
            const y = node.scrollTop;
            scrollYRef.current = y;
            prevScrollYRef.current = y;
            updateThumbTransform(y);
            syncVirtualWindow(y);
            syncHoveredRow(y);
            if (visibleRef.current && prevY > AUTO_LOAD_TOP_THRESHOLD && y <= AUTO_LOAD_TOP_THRESHOLD) {
                triggerLoadMore();
            }
        };
        const onScroll = () => {
            if (scrollRafRef.current !== null) return;
            scrollRafRef.current = window.requestAnimationFrame(flushScroll);
        };
        const onWheel = (event: WheelEvent) => {
            cancelSmoothScroll();
            updatePointerFromEvent(event);
            if (event.deltaY < 0 && scrollYRef.current <= AUTO_LOAD_TOP_THRESHOLD) {
                triggerLoadMore();
            }
        };
        el.addEventListener('scroll', onScroll, { passive: true });
        el.addEventListener('wheel', onWheel, { passive: true });
        detachScrollerListenersRef.current = () => {
            el.removeEventListener('scroll', onScroll);
            el.removeEventListener('wheel', onWheel);
            if (scrollRafRef.current !== null) {
                window.cancelAnimationFrame(scrollRafRef.current);
                scrollRafRef.current = null;
            }
        };
        if (!didInitialCenterRef.current) {
            didInitialCenterRef.current = true;
            centreActive(false);
        }
    }, [cancelSmoothScroll, centreActive, syncHoveredRow, syncVirtualWindow, triggerLoadMore, updatePointerFromEvent, updateThumbTransform]);

    // Compute visible window slice for fixed-height row virtualization.
    const isVirtualized = messages.length > VIRTUALIZE_THRESHOLD_ROWS;
    const visibleRowCount = Math.ceil(Math.max(180, maxHeight) / LIST_ROW_HEIGHT) + VIRTUAL_OVERSCAN_ROWS * 2 + VIRTUAL_CHUNK_ROWS;
    const sliceStart = isVirtualized ? Math.min(virtualStart, Math.max(0, messages.length - 1)) : 0;
    const sliceEnd = isVirtualized ? Math.min(messages.length, sliceStart + visibleRowCount) : messages.length;
    const topSpacerHeight = sliceStart * LIST_ROW_HEIGHT;
    const bottomSpacerHeight = Math.max(0, (messages.length - sliceEnd) * LIST_ROW_HEIGHT);

    const currentMaxScroll = Math.max(0, exactContentHeight - exactViewportHeight);
    const renderedAtTop = currentMaxScroll <= 2 || scrollYRef.current <= 2 ? 'true' : 'false';
    const renderedAtBottom = currentMaxScroll <= 2 || scrollYRef.current >= currentMaxScroll - 2 ? 'true' : 'false';

    return (
        <View pointerEvents="box-none" style={{ width: LIST_CARD_WIDTH }}>
            <View
                ref={cardRef}
                {...({
                    dataSet: visible
                        ? {
                            minimapCard: 'true',
                            minimapExpanded: 'true',
                            minimapTheme: theme.dark ? 'dark' : 'light',
                            minimapAtTop: renderedAtTop,
                            minimapAtBottom: renderedAtBottom,
                        }
                        : {
                            minimapCard: 'true',
                            minimapTheme: theme.dark ? 'dark' : 'light',
                            minimapAtTop: renderedAtTop,
                            minimapAtBottom: renderedAtBottom,
                        },
                    onMouseEnter: updatePointerFromEvent,
                    onMouseMove: updatePointerFromEvent,
                    onMouseLeave: handleCardMouseLeave,
                } as any)}
                style={{
                    width: LIST_CARD_WIDTH,
                    maxHeight,
                    borderRadius: 16,
                    backgroundColor: palette.cardBackground,
                    borderWidth: 1,
                    borderColor: palette.border,
                    // `overflow: clip` on Web avoids turning the shadowed outer card into a
                    // scroll container, allowing Safari's compositor to scroll the inner list
                    // asynchronously without re-clipping & repainting the shadow every frame.
                    overflow: Platform.OS === 'web' ? ('clip' as any) : 'hidden',
                }}
            >
                {/* GPU-composited row hover highlight behind the scroller: tracks the pointer live
                    on every scroll frame via `translate3d` with zero style recalc or repaint. */}
                <div
                    ref={hoverPillElRef}
                    style={{
                        position: 'absolute',
                        top: 0,
                        left: 4,
                        right: 4,
                        height: LIST_ROW_HEIGHT,
                        borderRadius: 8,
                        backgroundColor: palette.highlight,
                        pointerEvents: 'none',
                        opacity: 0,
                        zIndex: 0,
                        willChange: 'transform, opacity',
                    }}
                />
                <div
                    ref={handleScrollerRef}
                    data-minimap-scroller="true"
                    style={{
                        maxHeight,
                        overflowY: 'auto',
                        overflowX: 'hidden',
                        paddingTop: LIST_CARD_VERTICAL_PADDING,
                        paddingBottom: LIST_CARD_VERTICAL_PADDING,
                        boxSizing: 'border-box',
                    }}
                >
                    <div ref={contentElRef} style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
                        {showLoadMore ? (
                            <Pressable
                                onPress={triggerLoadMore}
                                disabled={!!loadingMore}
                                accessibilityRole="button"
                                accessibilityLabel={loadingMore ? t('session.minimapLoadingOlder') : t('session.minimapLoadOlder')}
                                {...({ dataSet: { minimapLoadMore: 'true' } } as any)}
                                style={{
                                    height: LIST_LOAD_MORE_HEIGHT,
                                    flexShrink: 0,
                                    marginLeft: 4,
                                    marginRight: 4,
                                    paddingLeft: 10,
                                    paddingRight: 10,
                                    borderRadius: 8,
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    gap: 6,
                                    backgroundColor: 'transparent',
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
                                    {...({ dataSet: { minimapLoadMoreText: 'true' } } as any)}
                                    style={{
                                        fontSize: 11,
                                        color: palette.textFaint,
                                    }}
                                >
                                    {loadingMore ? t('session.minimapLoadingOlder') : t('session.minimapLoadOlder')}
                                </Text>
                            </Pressable>
                        ) : null}
                        {topSpacerHeight > 0 ? <div style={{ height: topSpacerHeight, flexShrink: 0 }} /> : null}
                        {messages.slice(sliceStart, sliceEnd).map((message) => (
                            <ListRow
                                key={message.id}
                                message={message}
                                isActive={message.id === activeMessageId}
                                palette={palette}
                                onJump={onJump}
                            />
                        ))}
                        {bottomSpacerHeight > 0 ? <div style={{ height: bottomSpacerHeight, flexShrink: 0 }} /> : null}
                    </div>
                </div>
                <ScrollThumb
                    thumbNodeRef={thumbNodeRef}
                    viewportHeight={exactViewportHeight}
                    contentHeight={exactContentHeight}
                    onDragScroll={scrollFromThumb}
                    getScrollY={getScrollY}
                    onDrag={onThumbDrag}
                    containerRef={cardRef}
                />
            </View>
        </View>
    );
});
