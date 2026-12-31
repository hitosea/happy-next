import * as React from 'react';
import { Platform, View } from 'react-native';
import { MinimapMessage } from '@/sync/typesMessage';
import { MIN_ITEMS } from './minimapScrubber';
import { LIST_CARD_VERTICAL_PADDING, LIST_CARD_WIDTH, LIST_LOAD_MORE_HEIGHT, LIST_ROW_HEIGHT, MinimapListCard } from './minimapPreview';
import { ConversationMinimapTouch } from './ConversationMinimapTouch';
import { proxyStripWidthPx } from './proxyScrollbarWidth';

export type ConversationMinimapItem = {
    message: MinimapMessage;
};

/** The moments a touch at the screen edge is reported at, once for each. */
export type ConversationMinimapEdgeTouchPhase = 'start' | 'move' | 'end';

/**
 * How the summoning swipe is reported from outside the rail, by a `View` that can see the touches the
 * message list is handling. The coordinates are in window space; see `ConversationMinimapTouch.onEdgeTouch`.
 */
export type ConversationMinimapEdgeTouch = (
    phase: ConversationMinimapEdgeTouchPhase,
    pageX: number,
    pageY: number,
) => void;

export type ConversationMinimapProps = {
    userMessages: ConversationMinimapItem[];
    /**
     * The landmark the reader is on, as the message list reports it — or `null` before the list has
     * said. The rail draws exactly one lit mark, so this is one id and not a set; see
     * `currentLandmark` for how the list decides which.
     */
    activeMessageId: string | null;
    /**
     * Move the reader to this landmark. A list that has to page older messages in before it can move
     * answers late, and reports that by returning a promise; see the touch rail, which stays up until
     * it settles.
     */
    onJumpToMessage: (message: MinimapMessage) => void | Promise<void>;
    contentWidth: number;
    /**
     * Touch has no hover, and the rail cannot watch the screen edge itself without taking the edge away
     * from the message list — a touch zone is a touch zone. So it listens from the outside instead: the
     * host screen hands it the edge's touches through here, and the rail decides what they mean. Not
     * used on web, where the rail is driven by hover.
     */
    onRegisterMinimapEdgeTouch?: (listener: ConversationMinimapEdgeTouch | null) => void;
    /** Whether older landmarks beyond `userMessages` can be loaded (used on web). */
    hasMore?: boolean;
    /** True while an older-landmarks page is currently being loaded (used on web). */
    loadingMore?: boolean;
    /** Request the next older page of minimap landmarks (used on web). */
    onLoadMore?: () => void;
};

/** Width of the right-edge trigger strip that stays interactive while collapsed. */
const RAIL_TRIGGER_WIDTH = 28;
/** Minimum distance from the browser's right edge to the minimap card (matches DeepSeek's 16px). */
const CARD_MIN_RIGHT_PX = 16;
/** Invisible hover cushion around the expanded card (left/top/bottom; right reaches the window edge). */
const EXPANDED_HOVER_CUSHION_PX = 16;
const MIN_CONTENT_WIDTH = 840;

// Memoized: the session view around it re-renders on every keystroke in the composer.
export const ConversationMinimap = React.memo(function ConversationMinimap(props: ConversationMinimapProps) {
    // A phone has no hover, so touch gets a rail that is swiped in from the right edge instead.
    if (Platform.OS !== 'web') {
        return <ConversationMinimapTouch {...props} />;
    }
    return <WebMinimap {...props} />;
});

/**
 * Unified single-list desktop minimap (DeepSeek-style):
 * There is no separate rail and card to synchronize. One virtualized `MinimapListCard` sits
 * anchored to the right edge inside a narrow 34px hover host (`overflow: visible`):
 * - At rest, the card shell is transparent & click-through and every row's text is `opacity: 0`,
 *   leaving only each row's right-edge tick mark visible inside the 34px trigger strip.
 * - Hovering the 34px trigger expands the same card in place — its background/border/shadow and
 *   every row's text smoothly fade in right beside the exact same ticks without moving a pixel.
 * - Because both the trigger and the expanded card live inside the same hover host, moving the
 *   pointer from the ticks into the labels never fires `mouseleave` or flickers.
 */
function WebMinimap(props: ConversationMinimapProps) {
    const [cardVisible, setCardVisible] = React.useState(false);
    const [availableHeight, setAvailableHeight] = React.useState(0);

    const hideTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const cancelHide = React.useCallback(() => {
        if (hideTimer.current !== null) {
            clearTimeout(hideTimer.current);
            hideTimer.current = null;
        }
    }, []);
    // A drag on the card's scroll thumb may carry the pointer outside the card; it stays up until
    // the drag lets go, and hides then only if the pointer let go outside it.
    const thumbDraggingRef = React.useRef(false);
    const scheduleHide = React.useCallback(() => {
        cancelHide();
        if (thumbDraggingRef.current) return;
        hideTimer.current = setTimeout(() => {
            hideTimer.current = null;
            setCardVisible(false);
        }, 60);
    }, [cancelHide]);
    React.useEffect(() => cancelHide, [cancelHide]);
    const handleThumbDrag = React.useCallback((dragging: boolean, pointerInside: boolean) => {
        thumbDraggingRef.current = dragging;
        if (!dragging && !pointerInside) scheduleHide();
    }, [scheduleHide]);

    const listMessages = React.useMemo(() => props.userMessages.map((item) => item.message), [props.userMessages]);
    const onJumpRef = React.useRef(props.onJumpToMessage);
    onJumpRef.current = props.onJumpToMessage;
    const handleJump = React.useCallback((message: MinimapMessage) => {
        onJumpRef.current(message);
    }, []);

    const showLoadMore = !!(props.hasMore && props.onLoadMore);
    // Whole rows only (vertical padding + N × row height): together with the grid-snapped scroll
    // positions in `MinimapListCard`, the collapsed ticks never get sliced in half by an edge.
    const rawCardMaxHeight = Math.max(180, Math.min(availableHeight || 360, 360));
    const cardMaxHeight = LIST_CARD_VERTICAL_PADDING * 2
        + Math.floor((rawCardMaxHeight - LIST_CARD_VERTICAL_PADDING * 2) / LIST_ROW_HEIGHT) * LIST_ROW_HEIGHT;
    const cardHeight = Math.min(
        LIST_CARD_VERTICAL_PADDING * 2
        + (showLoadMore ? LIST_LOAD_MORE_HEIGHT : 0)
        + props.userMessages.length * LIST_ROW_HEIGHT,
        cardMaxHeight,
    );

    const openCard = React.useCallback(() => {
        cancelHide();
        setCardVisible(true);
    }, [cancelHide]);
    const hostHoverHandlers = React.useMemo(
        () => ({ onMouseEnter: openCard, onMouseLeave: scheduleHide }),
        [openCard, scheduleHide],
    );

    if (props.contentWidth < MIN_CONTENT_WIDTH || props.userMessages.length < MIN_ITEMS) {
        return null;
    }

    const scrollbarWidth = proxyStripWidthPx();
    const cardRight = Math.max(CARD_MIN_RIGHT_PX, scrollbarWidth);

    return (
        <View
            pointerEvents="box-none"
            onLayout={(event) => setAvailableHeight(event.nativeEvent.layout.height)}
            style={{
                position: 'absolute',
                top: '15%',
                bottom: '15%',
                right: 0,
                width: cardRight + RAIL_TRIGGER_WIDTH,
                alignItems: 'flex-end',
                marginTop: -56, // offset for the top bar
                justifyContent: 'center',
                zIndex: 1001,
                isolation: 'isolate',
                overflow: 'visible',
            } as any}
        >
            <View
                pointerEvents="box-none"
                {...hostHoverHandlers}
                style={{
                    width: cardRight + RAIL_TRIGGER_WIDTH,
                    height: cardHeight,
                    alignItems: 'flex-end',
                    justifyContent: 'center',
                    overflow: 'visible',
                } as any}
            >
                {/* Invisible hover cushion mounted only while expanded: covers the entire area from
                    the card to the browser's right edge plus a 16px margin on top/bottom/left so
                    the list stays open whenever the pointer lingers nearby. */}
                {cardVisible ? (
                    <View
                        style={{
                            position: 'absolute',
                            top: -EXPANDED_HOVER_CUSHION_PX,
                            bottom: -EXPANDED_HOVER_CUSHION_PX,
                            right: 0,
                            width: cardRight + LIST_CARD_WIDTH + EXPANDED_HOVER_CUSHION_PX,
                            zIndex: 0,
                        }}
                    />
                ) : null}

                {/* Right-edge trigger surface covering the collapsed ticks, leaving `0..scrollbarWidth`
                    unobstructed at rest so dragging the chat's scrollbar still works. */}
                <View
                    style={{
                        position: 'absolute',
                        top: 0,
                        bottom: 0,
                        right: cardRight,
                        width: RAIL_TRIGGER_WIDTH,
                        borderRadius: 14,
                        zIndex: 1,
                    }}
                />

                {/* Single unified list: transparent + click-through at rest (ticks only),
                    expands in-place with card surface & row labels on hover */}
                <View
                    pointerEvents="box-none"
                    style={{
                        position: 'absolute',
                        right: cardRight,
                        top: 0,
                        bottom: 0,
                        justifyContent: 'center',
                        zIndex: 2,
                    }}
                >
                    <MinimapListCard
                        messages={listMessages}
                        activeMessageId={props.activeMessageId}
                        onJump={handleJump}
                        maxHeight={cardMaxHeight}
                        visible={cardVisible}
                        onThumbDrag={handleThumbDrag}
                        hasMore={props.hasMore}
                        loadingMore={props.loadingMore}
                        onLoadMore={props.onLoadMore}
                    />
                </View>
            </View>
        </View>
    );
}
