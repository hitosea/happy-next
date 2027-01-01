import * as React from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useSession, useSessionMessages, useProfile, useSetting, storage, useOrchestratorActiveRunIds } from "@/sync/storage";
import { sync } from '@/sync/sync';
import { hydrateCoveringFoldForJump, useSessionFoldPlaceholders } from '@/hooks/useSessionFoldPlaceholders';
import { ActivityIndicator, Platform, StyleSheet, Text, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewProps } from 'react-native';
import { useCallback, useRef, useState } from 'react';
import { LegendList, LegendListRef, LegendListRenderItemProps } from '@legendapp/list/react-native';
import { floatingComposerBottomInset } from './floatingComposer';
import { ChatScrollView } from './ChatScrollView';
import { GlassSurface, liquidGlassAvailable } from './GlassSurface';
import { ScrollToBottomButton } from './ScrollToBottomButton';
import { useChatOverlayStyle, useChatVisibleAreaStyle } from '@/hooks/useChatOverlayStyle';
import { useChatStickToEnd } from '@/hooks/useChatStickToEnd';
import { useTurnFolding } from '@/hooks/useTurnFolding';
import { useWatchedTurns } from '@/hooks/useWatchedTurns';
import { buildChatRowFolds } from './chatRowFold';
import { toolTitle } from './tools/toolTitle';
import Animated, { type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useUnistyles } from 'react-native-unistyles';
import { MessageView } from './MessageView';
import { ConversationMinimapItem } from './ConversationMinimap';
import { Metadata, Session } from '@/sync/storageTypes';
import { ChatFooter } from './ChatFooter';
import { AskUserQuestionMessage, DecryptedSessionFold, isAskUserQuestionToolCall, isPreviewHtmlToolCall, isSentFilesToolCall, Message, MessageJumpTarget, MinimapMessage, PreviewHtmlMessage, SentFilesMessage, toAskUserQuestionMessage, toPreviewHtmlMessage, toSentFilesMessage, UserTextMessage } from '@/sync/typesMessage';
import type { FoldDelegatedTaskKind } from 'happy-wire';
import { FoldPlaceholderRow, resolvePlaceholderDelegated } from './FoldPlaceholderRow';
import { foldPlaceholderKey, isFoldPlaceholderItem } from './chatListFoldEntries';
import { findMatchingMessage, findNearestMessageBySeq, messageMatchesTarget } from '@/sync/sessionMessageJump';
import { currentLandmark, shouldHideMessageInChatList, shouldHideMessageInMinimap } from './chatListVisibility';
import { useTurnAnalysis } from './messageTurnTiming';
import { useTurnInFlight } from '@/hooks/useTurnInFlight';
import { isSessionBusy } from '@/utils/sessionUtils';
import { layout } from './layout';
import { createScrollButtonVisibilityController } from './scrollButtonVisibilityController';
import { buildChatRowModels, chatRowModelsAreEqual, distanceFromEnd, toListOrder, type ChatRowModel } from './chatListRowModel';
import { CHAT_END_THRESHOLD_PX, CHAT_HISTORY_THRESHOLD, CHAT_JUMP_TOP_MARGIN_PX, CHAT_MAINTAIN_SCROLL_AT_END, chatEndThreshold, chatScrollToEndOptions, createChatHistoryPager, createNativeJumpSettler, waitForChatHistoryLayout } from './chatListScrollController';
import { buildChatKeyIndex, buildChatLandmarkRows, selectChatLandmarkMessages } from './chatListDerivedData';
import { t } from '@/text';
import { getSessionParentId, isSubsessionBusy } from './subsessionTree';
import type { SessionFindListController } from '@/utils/sessionFindTypes';

// Describes a fork initiated from a message's inline fork icon.
export interface ForkMessageRequest {
    // The user message to truncate before — the new session keeps everything
    // older than it. For a fork from an AI reply this is the user prompt that
    // FOLLOWS the reply (so the reply itself is kept); `null` means there is no
    // following prompt, so the whole session is duplicated with no truncation.
    target: UserTextMessage | null;
    // The message whose fork icon was tapped — drives the inline loading spinner.
    loadingMessageId: string;
    // Suppress the new-session draft. User-message forks pre-fill the tapped
    // prompt; AI-message forks continue after the reply, so there's nothing to
    // pre-fill.
    skipDraft: boolean;
}

export const ChatList = React.memo((props: { session: Session; onFillInput?: (text: string, allOptions?: string[]) => void; onLoadMore?: () => void | Promise<void>; onForkMessage?: (request: ForkMessageRequest) => void; forkingMessageId?: string | null; minimapCachedUserMessages?: MinimapMessage[]; onMinimapItemsChange?: (items: ConversationMinimapItem[]) => void; onActiveMessageIdChange?: (id: string | null) => void; onRegisterMinimapJump?: (jump: ((target: MessageJumpTarget) => void) | null) => void; onRegisterFindController?: (controller: SessionFindListController | null) => void; headerOverlayInset: number; keyboardChatScroll?: boolean; composerInset?: SharedValue<number>; emptyComponent?: React.ReactElement | null }) => {
    const { messages, hasMore, windowGeneration } = useSessionMessages(props.session.id);
    const profile = useProfile();
    const isSharedSession = !!(props.session.isShared || props.session.accessLevel);
    return (
        <ChatListInternal
            key={`${props.session.id}:${windowGeneration}`}
            metadata={props.session.metadata}
            sessionId={props.session.id}
            messages={messages}
            hasMore={hasMore}
            onFillInput={props.onFillInput}
            onLoadMore={props.onLoadMore}
            isSharedSession={isSharedSession}
            currentUserId={profile.id}
            onForkMessage={props.onForkMessage}
            busy={isSessionBusy(props.session)}
            taskCompleted={props.session.agentState?.taskCompleted}
            forkingMessageId={props.forkingMessageId}
            minimapCachedUserMessages={props.minimapCachedUserMessages}
            onMinimapItemsChange={props.onMinimapItemsChange}
            onActiveMessageIdChange={props.onActiveMessageIdChange}
            onRegisterMinimapJump={props.onRegisterMinimapJump}
            headerOverlayInset={props.headerOverlayInset}
            keyboardChatScroll={props.keyboardChatScroll}
            composerInset={props.composerInset}
            emptyComponent={props.emptyComponent}
        />
    )
});

/** The breathing room the list leaves under the overlay header, above the oldest message. */
const LIST_TOP_GAP = 32;
/** The load-older row's padding (16 × 2) plus its small spinner, for the header size hint below. */
const LOAD_OLDER_ROW_HEIGHT = 52;

const ListHeader = React.memo((props: { headerOverlayInset: number }) => {
    return <View style={{ flexDirection: 'row', alignItems: 'center', height: props.headerOverlayInset + LIST_TOP_GAP }} />;
});



const ListFooter = React.memo((props: { sessionId: string }) => {
    const session = useSession(props.sessionId)!;
    return (
        <ChatFooter controlledByUser={session.agentState?.controlledByUser || false} />
    )
});

// Only mount the keyboard-driven layout animation when the chat is actually empty so active
// conversations do not register an extra Reanimated `bottom` layout style on every frame.
const ChatEmptyOverlay = React.memo((props: {
    listTopInset: number;
    keyboardChatScroll: boolean;
    composerInset?: SharedValue<number>;
    children: React.ReactElement;
}) => {
    const emptyAreaStyle = useChatVisibleAreaStyle(props.keyboardChatScroll, props.composerInset);
    return (
        <Animated.View
            pointerEvents="box-none"
            style={[{ position: 'absolute', top: props.listTopInset, left: 0, right: 0, alignItems: 'center', justifyContent: 'center' }, emptyAreaStyle]}
        >
            {props.children}
        </Animated.View>
    );
});

// Avoid flashing the return-to-bottom button during transient layout adjustments.
const SHOW_SCROLL_BUTTON_DELAY_MS = 300;

/**
 * Roughly how tall a row is, before any has been measured. Only the first frame and a far jump read
 * it — `keyExtractor` keeps every height the list has measured, so a session opened once is exact
 * from then on. The value is a starting point, not a measurement: every row here carries a turn
 * header and margins, so it sits a little above the library's 100px default, and the way to settle
 * it is to read `getState().getAverageItemSizes()` off a session that has been open for a while.
 */
const ESTIMATED_ITEM_SIZE = 120;

/**
 * How far past the viewport rows are rendered in advance. The inverted FlatList ran FlatList's
 * default `windowSize` (21) — ten screens of mounted rows — and this list is full of code blocks
 * and diffs a screen or more tall, so a few of them are worth keeping ready without mounting the
 * conversation twice over.
 */
const DRAW_DISTANCE = 600;

/**
 * What every row of a conversation renders with, as opposed to what each row's own message brings:
 * the session it belongs to, who is reading it, and the two callbacks a row can raise. Held in one
 * object so `ChatRow` can compare it by reference, and handed to the list as `extraData` — the
 * mounted rows re-render when this changes, and only then.
 *
 * Both callbacks are taken by reference rather than passed straight through. `onFillInput` is
 * rebuilt by the session view on every keystroke in the input box (it reads the draft), and a row
 * needs *a* way to fill the input, not the newest closure — so holding it steady here is what keeps
 * typing from invalidating every row on screen.
 */
type ChatRowEnv = {
    metadata: Metadata | null;
    sessionId: string;
    isSharedSession: boolean;
    currentUserId: string;
    onFillInput?: (text: string, allOptions?: string[]) => void;
    onForkMessage?: (request: ForkMessageRequest) => void;
    /** Flip a turn's fold line, or a run's. Stable for the life of the list (see `useTurnFolding`). */
    onToggleFold: (headerId: string) => void;
    onToggleSegment: (startId: string) => void;
    onExpandRemoteFold: (fold: DecryptedSessionFold) => void;
};

type NativeFoldPlaceholderRow = {
    rowType: 'fold-placeholder';
    key: string;
    fold: DecryptedSessionFold;
    delegated?: string | null;
    delegatedKind?: FoldDelegatedTaskKind;
};

type NativeChatListRow = ChatRowModel | NativeFoldPlaceholderRow;

function isNativeFoldPlaceholderRow(row: NativeChatListRow): row is NativeFoldPlaceholderRow {
    return 'rowType' in row && row.rowType === 'fold-placeholder';
}

function nativeChatRowsAreEqual(a: NativeChatListRow, b: NativeChatListRow): boolean {
    if (a === b) return true;
    const aIsFold = isNativeFoldPlaceholderRow(a);
    const bIsFold = isNativeFoldPlaceholderRow(b);
    if (aIsFold || bIsFold) {
        if (!aIsFold || !bIsFold) return false;
        return a.key === b.key
            && a.fold === b.fold
            && a.delegated === b.delegated
            && a.delegatedKind === b.delegatedKind;
    }
    return chatRowModelsAreEqual(a, b);
}

/**
 * One message row.
 *
 * Memoized against the row model and the environment, and that comparison is the point of the pair:
 * a row re-renders when its own message changed, when its turn settled, when its fork spinner
 * turned on — and not when a token arrived somewhere else in the conversation. The heavy half of a
 * row is `MessageView` and the markdown, code and tool views under it, and before this it was
 * re-rendered for every mounted row on every streaming token, because the list's `renderItem`
 * closed over the whole conversation.
 */
const ChatRow = React.memo((props: { env: ChatRowEnv; model: ChatRowModel }) => {
    const { env, model } = props;
    const { message, fold } = model;

    // Fork is offered on user prompts and on AI replies (private sessions only):
    // - User message: fork truncates before this prompt; its text becomes the new session's draft.
    // - AI reply: fork keeps the conversation through this reply by truncating before the NEXT user
    //   prompt, which is the newer one (see `forkTarget`). Only the turn's last segment offers it.
    let onFork: (() => void) | undefined;
    if (env.onForkMessage && !env.isSharedSession) {
        if (message.kind === 'user-text') {
            const target = message;
            onFork = () => env.onForkMessage!({ target, loadingMessageId: message.id, skipDraft: false });
        } else if (message.kind === 'agent-text' && model.showActionBar) {
            onFork = () => env.onForkMessage!({ target: model.forkTarget, loadingMessageId: message.id, skipDraft: true });
        }
    }

    return (
        <MessageView
            message={message}
            metadata={env.metadata}
            sessionId={env.sessionId}
            isNewestMessage={model.isNewestMessage}
            onFillInput={env.onFillInput}
            onFork={onFork}
            showActionBar={model.showActionBar}
            forkLoading={model.forkLoading}
            isSharedSession={env.isSharedSession}
            currentUserId={env.currentUserId}
            showSenderName={model.showSenderName}
            isTurnStart={model.isTurnStart}
            turnStartedAt={model.turnStartedAt}
            turnCompletedAt={model.turnCompletedAt}
            foldFolded={fold?.foldFolded}
            foldKeepsRow={fold?.foldKeepsRow}
            foldDivides={fold?.foldDivides}
            foldSteps={fold?.foldSteps}
            foldSnapshot={fold?.foldSnapshot}
            foldSnapshotTool={fold?.foldSnapshotTool}
            foldSnapshotThinking={fold?.foldSnapshotThinking}
            foldTodoProgress={fold?.foldTodoProgress}
            foldDelegated={fold?.foldDelegated}
            foldDelegatedKind={fold?.foldDelegatedKind}
            onToggleFold={env.onToggleFold}
            segmentFolded={fold?.segmentFolded}
            segmentSteps={fold?.segmentSteps}
            segmentTool={fold?.segmentTool}
            segmentThinking={fold?.segmentThinking}
            segmentSnapshot={fold?.segmentSnapshot}
            segmentTodoProgress={fold?.segmentTodoProgress}
            segmentDelegated={fold?.segmentDelegated}
            segmentDelegatedKind={fold?.segmentDelegatedKind}
            segmentRunning={fold?.segmentRunning}
            onToggleSegment={env.onToggleSegment}
        />
    );
}, (previous, next) => previous.env === next.env && chatRowModelsAreEqual(previous.model, next.model));

const ChatListInternal = React.memo((props: {
    metadata: Metadata | null,
    sessionId: string,
    messages: Message[],
    hasMore: boolean,
    onFillInput?: (text: string, allOptions?: string[]) => void,
    onLoadMore?: () => void | Promise<void>,
    isSharedSession: boolean,
    currentUserId: string,
    onForkMessage?: (request: ForkMessageRequest) => void,
    /** `isSessionBusy` — the newest turn is in flight while this holds. */
    busy: boolean,
    /** `session.agentState.taskCompleted` — the CLI's stamp for the newest finished task. */
    taskCompleted?: number | null,
    forkingMessageId?: string | null,
    minimapCachedUserMessages?: MinimapMessage[],
    onMinimapItemsChange?: (items: ConversationMinimapItem[]) => void,
    /** The landmark the rail should mark as the reader's — see `currentLandmark`. */
    onActiveMessageIdChange?: (id: string | null) => void,
    onRegisterMinimapJump?: (jump: ((target: MessageJumpTarget) => void) | null) => void,
    /**
     * How much of the list's top a header drawn over it covers (the iOS chat runs under a
     * transparent native header); 0 where the header sits above the list.
     */
    headerOverlayInset: number,
    /** Scroll inside `KeyboardChatScrollView` (the iOS safe-area chat layout). */
    keyboardChatScroll?: boolean,
    /** Height of a composer floating over the list's bottom (see `AgentContentView`'s `floatingInput`). */
    composerInset?: SharedValue<number>,
    /**
     * Shown while there are no rows yet (loading, or an empty session), centered in what the header,
     * the keyboard and a floating composer leave visible. The list stays mounted under it, so the
     * scroll view under the header and a floating composer never changes.
     */
    emptyComponent?: React.ReactElement | null,
}) => {
    const { theme } = useUnistyles();
    const listTopInset = props.headerOverlayInset;
    const safeArea = useSafeAreaInsets();
    const listRef = useRef<LegendListRef | null>(null);
    const [viewportHeight, setViewportHeight] = useState(0);
    const stickToEnd = useChatStickToEnd(CHAT_END_THRESHOLD_PX);
    const showThinkingMessages = useSetting('showThinkingMessages');
    const visibleMessages = React.useMemo(
        () => props.messages.filter((message) => !shouldHideMessageInChatList(message, showThinkingMessages)),
        [props.messages, showThinkingMessages]
    );

    // Compute which user-text messages should show sender name labels.
    // The list is newest-first (index 0 = newest), so show the name when the next item
    // in the array (= the older message at a higher index) is from a different sender
    // or is not a user-text message, so only the first in a consecutive group shows it.
    const senderVisibility = React.useMemo(() => {
        if (!props.isSharedSession) return null;
        const map = new Map<string, boolean>();
        for (let i = 0; i < visibleMessages.length; i++) {
            const msg = visibleMessages[i];
            if (msg.kind !== 'user-text') continue;
            const nextMsg = visibleMessages[i + 1];
            const nextSentBy = nextMsg?.kind === 'user-text' ? nextMsg.sentBy : null;
            map.set(msg.id, msg.sentBy !== nextSentBy);
        }
        return map;
    }, [visibleMessages, props.isSharedSession]);

    // Which rows carry the action bar, which rows carry their turn's header, and
    // how long each turn took. See messageTurnTiming.ts for the rules.
    //
    // In flight is the same busy state the composer's stop button shows, so a
    // reply's bar appears exactly when the composer goes idle. It includes the
    // marker set on send, which lands with the message itself, so a reply's
    // header arrives with it instead of a CLI heartbeat later.
    // Busy can reach this client ahead of the prompt that made it so; see `useTurnInFlight`.
    const turnInFlight = useTurnInFlight({ busy: props.busy, visibleMessages: visibleMessages });
    const turns = useTurnAnalysis({
        visibleMessages,
        turnInFlight,
        taskCompletedAt: props.taskCompleted,
    });

    // Track which turns show their process and which show one line, and the same for the runs of
    // steps inside a turn — the same rules as web (see turnFold.ts). A folded row leaves the list's
    // data altogether: LegendList keeps the height it measured for the key, so it comes back at its size.
    const foldTurnProcess = useSetting('foldTurnProcess');
    // For the snapshot a running turn's folded line carries, and a run's icon.
    const messageById = React.useMemo(() => {
        const map = new Map<string, Message>();
        for (const message of props.messages) map.set(message.id, message);
        return map;
    }, [props.messages]);

    type PendingRemoteExpandAnchor = {
        placeholderKey: string;
        fromSeq: number;
        toSeq: number;
        desiredTopInViewport: number;
        phase: 'loading' | 'settling';
        targetKey: string | null;
        token: number;
    };
    const pendingRemoteExpandRef = useRef<PendingRemoteExpandAnchor | null>(null);
    const remoteExpandTokenRef = useRef(0);
    const remoteExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const cancelPendingRemoteExpand = useCallback(() => {
        remoteExpandTokenRef.current += 1;
        if (remoteExpandTimerRef.current !== null) {
            clearTimeout(remoteExpandTimerRef.current);
            remoteExpandTimerRef.current = null;
        }
        pendingRemoteExpandRef.current = null;
    }, []);

    React.useEffect(() => cancelPendingRemoteExpand, [cancelPendingRemoteExpand]);

    const handleBeforeExpandRemoteFold = useCallback((fold: DecryptedSessionFold) => {
        // Release bottom stickiness so hydrating a remote fold does not yank the viewport to the end.
        stickToEnd.release();
        jumpSettlerRef.current?.cancel();
        cancelPendingRemoteExpand();

        const placeholderKey = foldPlaceholderKey(fold.id);
        const state = listRef.current?.getState();
        const placeholderIdx = state?.indexByKey(placeholderKey);
        const placeholderPos = placeholderIdx !== undefined ? state?.positionAtIndex(placeholderIdx) : undefined;
        const desiredTopInViewport = state && placeholderPos !== undefined
            ? Math.max(listTopInsetRef.current, placeholderPos + listHeaderSizeRef.current - state.scroll)
            : listTopInsetRef.current + CHAT_JUMP_TOP_MARGIN_PX;

        pendingRemoteExpandRef.current = {
            placeholderKey,
            fromSeq: fold.fromSeq,
            toSeq: fold.toSeq,
            desiredTopInViewport,
            phase: 'loading',
            targetKey: null,
            token: ++remoteExpandTokenRef.current,
        };
    }, [stickToEnd.release, cancelPendingRemoteExpand]);

    const handleExpandRemoteFoldFailed = useCallback((fold: DecryptedSessionFold) => {
        if (pendingRemoteExpandRef.current?.placeholderKey === foldPlaceholderKey(fold.id)) {
            cancelPendingRemoteExpand();
        }
    }, [cancelPendingRemoteExpand]);

    const {
        displayEntries,
        coveredByPlaceholderIds,
        autoOpenHeaderIds,
        handleExpandRemoteFold,
    } = useSessionFoldPlaceholders({
        sessionId: props.sessionId,
        visibleMessages,
        messageById,
        foldById: turns.foldById,
        foldTurnProcess,
        onBeforeExpandRemoteFold: handleBeforeExpandRemoteFold,
        onExpandRemoteFoldFailed: handleExpandRemoteFoldFailed,
    });

    const watchedTurnIds = useWatchedTurns(turns.headerById);
    const folding = useTurnFolding({
        foldById: turns.foldById,
        newestHeaderId: turns.newestHeaderId,
        watchedHeaderIds: watchedTurnIds,
        // Here a turn the reader watched keeps its runs open until they leave the chat, rather than
        // folding the moment the next prompt lands: removing its rows from under a reader at the end
        // moves what they are looking at, and only coming back in folds it.
        keepsWatchedOpen: true,
        enabled: foldTurnProcess,
        autoOpenHeaderIds,
    });
    // Runs and active first-class subsessions of this session, for folded lines that hide their spawn.
    // Select only this session's busy subsession IDs with shallow equality so unrelated background
    // session updates never force the active ChatList to re-render.
    const activeOrchestratorRunIds = useOrchestratorActiveRunIds(props.sessionId);
    const busySubsessionIds = storage(useShallow((state) => {
        const ids: string[] = [];
        for (const s of Object.values(state.sessions)) {
            if (getSessionParentId(s) === props.sessionId && isSubsessionBusy(s)) {
                ids.push(s.id);
            }
        }
        return ids;
    }));
    const activeDelegatedIds = React.useMemo(() => (
        busySubsessionIds.length > 0
            ? [...activeOrchestratorRunIds, ...busySubsessionIds]
            : activeOrchestratorRunIds
    ), [busySubsessionIds, activeOrchestratorRunIds]);
    const rowFolds = React.useMemo(() => buildChatRowFolds({
        folding,
        foldById: turns.foldById,
        headerById: turns.headerById,
        messageById,
        activeRunIds: activeDelegatedIds,
        headlineOf: (tool) => toolTitle(tool, props.metadata),
        delegatedMore: (title, count) => t('message.delegatedMore', { title, count }),
    }), [folding.hiddenIds, folding.controlByHeaderId, folding.segmentControlByStartId, turns, messageById, activeDelegatedIds, props.metadata]);

    // Track if scroll-to-bottom button should be visible
    const [showScrollButton, setShowScrollButton] = useState(false);
    const visibilityControllerRef = useRef<ReturnType<typeof createScrollButtonVisibilityController> | null>(null);
    const visibleMessagesRef = useRef(visibleMessages);

    // Track the newest message timestamp when button became visible (for unread count)
    const lastSeenTimestampRef = useRef<number>(visibleMessages[0]?.createdAt ?? 0);

    // Calculate unread count: count messages newer than the last seen timestamp
    let unreadCount = 0;
    if (showScrollButton) {
        for (const msg of visibleMessages) {
            if (msg.createdAt > lastSeenTimestampRef.current) {
                unreadCount++;
            } else {
                break; // messages are sorted newest-first, no need to continue
            }
        }
    }

    // Reuse the last committed rows without mutating a dataset that LegendList may still read.
    const effectiveHeaderById = React.useMemo(() => {
        if (coveredByPlaceholderIds.size === 0) return turns.headerById;
        const filtered = new Map(turns.headerById);
        for (const id of coveredByPlaceholderIds) {
            filtered.delete(id);
        }
        return filtered;
    }, [turns.headerById, coveredByPlaceholderIds]);

    const committedRowsRef = useRef<ChatRowModel[]>([]);
    const rows = React.useMemo(
        () => buildChatRowModels({
            visibleMessages,
            completedIds: turns.completedIds,
            headerById: effectiveHeaderById,
            senderVisibility,
            forkingMessageId: props.forkingMessageId,
            folds: rowFolds,
            hiddenIds: folding.hiddenIds,
            previousRows: committedRowsRef.current,
        }),
        [visibleMessages, turns.completedIds, effectiveHeaderById, senderVisibility, props.forkingMessageId, rowFolds, folding.hiddenIds],
    );

    React.useLayoutEffect(() => { committedRowsRef.current = rows; }, [rows]);

    // The list renders oldest-first; everything else here — the turn analysis, the rail's landmark
    // indexes, `visibleMessages` itself — stays newest-first. Jumps look up the row's live oldest-first
    // index by key via LegendList's `indexByKey`, and viewability reports translate back by key.
    const listRows = React.useMemo<NativeChatListRow[]>(() => {
        if (displayEntries === visibleMessages) {
            return toListOrder(rows);
        }
        const rowById = new Map<string, ChatRowModel>();
        for (const row of rows) {
            rowById.set(row.key, row);
        }
        const combinedNewestFirst: NativeChatListRow[] = [];
        for (const entry of displayEntries) {
            if (isFoldPlaceholderItem(entry)) {
                const placeholderDelegated = resolvePlaceholderDelegated(entry.fold, activeDelegatedIds);
                combinedNewestFirst.push({
                    rowType: 'fold-placeholder',
                    key: entry.id,
                    fold: entry.fold,
                    delegated: placeholderDelegated.label,
                    delegatedKind: placeholderDelegated.kind,
                });
            } else {
                const row = rowById.get(entry.id);
                if (row) combinedNewestFirst.push(row);
            }
        }
        return combinedNewestFirst.reverse();
    }, [displayEntries, visibleMessages, rows, activeDelegatedIds]);

    // Where each row sits in the newest-first order, by key. A viewability report arrives with the
    // list's own positions in it, and this is how they are placed in the order the rail's landmarks
    // are in — by looking the row up where it now is, rather than by arithmetic on a row count the
    // two sides could briefly disagree about (the list reports before this component's effects run).
    const committedKeyIndexRef = useRef<ReadonlyMap<string, number> | undefined>(undefined);
    const newestFirstIndexByKey = React.useMemo(
        () => buildChatKeyIndex(visibleMessages, committedKeyIndexRef.current),
        [visibleMessages],
    );
    React.useLayoutEffect(() => { committedKeyIndexRef.current = newestFirstIndexByKey; }, [newestFirstIndexByKey]);
    const newestFirstIndexByKeyRef = useRef(newestFirstIndexByKey);
    React.useEffect(() => {
        newestFirstIndexByKeyRef.current = newestFirstIndexByKey;
    }, [newestFirstIndexByKey]);

    // The callbacks are read through refs so that their identity never enters `env`: the session
    // view rebuilds `onFillInput` on every keystroke, and a changed `env` invalidates every row.
    const envRef = useRef({ onFillInput: props.onFillInput, onForkMessage: props.onForkMessage });
    envRef.current = { onFillInput: props.onFillInput, onForkMessage: props.onForkMessage };
    const callFillInput = useCallback((text: string, allOptions?: string[]) => {
        envRef.current.onFillInput?.(text, allOptions);
    }, []);
    const callForkMessage = useCallback((request: ForkMessageRequest) => {
        envRef.current.onForkMessage?.(request);
    }, []);
    const handleToggleFold = useCallback((headerId: string) => {
        stickToEnd.release();
        folding.toggle(headerId);
    }, [stickToEnd.release, folding.toggle]);

    const handleToggleSegment = useCallback((startId: string) => {
        stickToEnd.release();
        folding.toggleSegment(startId);
    }, [stickToEnd.release, folding.toggleSegment]);

    const hasFillInput = !!props.onFillInput;
    const hasForkMessage = !!props.onForkMessage;
    const rowEnv = React.useMemo<ChatRowEnv>(() => ({
        metadata: props.metadata,
        sessionId: props.sessionId,
        isSharedSession: props.isSharedSession,
        currentUserId: props.currentUserId,
        onFillInput: hasFillInput ? callFillInput : undefined,
        onForkMessage: hasForkMessage ? callForkMessage : undefined,
        onToggleFold: handleToggleFold,
        onToggleSegment: handleToggleSegment,
        onExpandRemoteFold: handleExpandRemoteFold,
    }), [props.metadata, props.sessionId, props.isSharedSession, props.currentUserId, hasFillInput, hasForkMessage, callFillInput, callForkMessage, handleToggleFold, handleToggleSegment, handleExpandRemoteFold]);

    const keyExtractor = useCallback((row: NativeChatListRow) => row.key, []);
    const getItemType = useCallback((row: NativeChatListRow) => (
        isNativeFoldPlaceholderRow(row) ? 'fold-placeholder' : row.message.kind
    ), []);
    const itemsAreEqual = useCallback((previous: NativeChatListRow, next: NativeChatListRow) => nativeChatRowsAreEqual(previous, next), []);
    const renderItem = useCallback(({ item }: LegendListRenderItemProps<NativeChatListRow>) => (
        isNativeFoldPlaceholderRow(item)
            ? <FoldPlaceholderRow fold={item.fold} delegated={item.delegated} delegatedKind={item.delegatedKind} onExpand={rowEnv.onExpandRemoteFold} />
            : <ChatRow env={rowEnv} model={item} />
    ), [rowEnv]);

    // Streaming normal replies must not rebuild the minimap and trigger a parent SessionView
    // update. Tool landmark conversion still reruns when a question/preview's own message changes.
    const committedLandmarksRef = useRef<Message[]>([]);
    const landmarkMessages = React.useMemo(
        () => selectChatLandmarkMessages(visibleMessages, committedLandmarksRef.current),
        [visibleMessages],
    );
    React.useLayoutEffect(() => { committedLandmarksRef.current = landmarkMessages; }, [landmarkMessages]);
    const loadedUserMessages = React.useMemo(
        () => landmarkMessages.filter((message): message is UserTextMessage => message.kind === 'user-text').reverse(),
        [landmarkMessages],
    );

    // AskUserQuestion calls the rail places a marker for, in the same ascending order as
    // `loadedUserMessages`. Sub-agent (sidechain) questions live inside their parent's children and
    // are never top-level list rows, so they are not jump targets either.
    const loadedQuestionMessages = React.useMemo<MinimapMessage[]>(() => {
        return landmarkMessages
            .filter(isAskUserQuestionToolCall)
            .map(toAskUserQuestionMessage)
            .filter((message): message is AskUserQuestionMessage => message !== null)
            .reverse();
    }, [landmarkMessages]);

    // `preview_html` calls the rail places a marker for, in the same ascending order. Only calls
    // that produced a document qualify — see buildPreviewHtmlMessage.
    const loadedPreviewMessages = React.useMemo<MinimapMessage[]>(() => {
        return landmarkMessages
            .filter(isPreviewHtmlToolCall)
            .map(toPreviewHtmlMessage)
            .filter((message): message is PreviewHtmlMessage => message !== null)
            .reverse();
    }, [landmarkMessages]);

    // `send_file` calls that delivered files/images to the user, in the same ascending order.
    const loadedSentFilesMessages = React.useMemo<MinimapMessage[]>(() => {
        return landmarkMessages
            .filter(isSentFilesToolCall)
            .map(toSentFilesMessage)
            .filter((message): message is SentFilesMessage => message !== null)
            .reverse();
    }, [landmarkMessages]);

    // Merge offline-cached landmarks with the loaded ones so the minimap can show prompts,
    // questions, previews and sent files that live in the persistent cache but haven't been paged
    // into the list yet. Loaded messages win on id (they carry an accurate scroll position); rows
    // the rail leaves out (see shouldHideMessageInMinimap) are dropped from both sources.
    const minimapItems = React.useMemo<ConversationMinimapItem[]>(() => {
        // Loaded messages always win (they carry the store's id → accurate scroll position + active
        // highlight). A cached entry is dropped if a loaded message matches it by EITHER seq OR
        // localId: the same message can be represented differently on each side (e.g. loaded is the
        // just-sent optimistic copy with a localId and no seq, cache has the acked copy with a seq),
        // so a single-key match would leak duplicates.
        const loadedBySeq = new Set<number>();
        const loadedByLocalId = new Set<string>();
        const merged: MinimapMessage[] = [];
        for (const loaded of [
            ...loadedUserMessages,
            ...loadedQuestionMessages,
            ...loadedPreviewMessages,
            ...loadedSentFilesMessages,
        ]) {
            if (shouldHideMessageInMinimap(loaded)) continue;
            merged.push(loaded);
            if (loaded.seq != null) loadedBySeq.add(loaded.seq);
            if (loaded.localId) loadedByLocalId.add(loaded.localId);
        }
        for (const cached of props.minimapCachedUserMessages ?? []) {
            if (shouldHideMessageInMinimap(cached)) continue;
            if (cached.seq != null && loadedBySeq.has(cached.seq)) continue;
            if (cached.localId && loadedByLocalId.has(cached.localId)) continue;
            merged.push(cached);
        }
        // Order oldest→newest to match the list (which sorts by createdAt, seq as tiebreaker).
        // createdAt must be primary: just-sent messages have no seq yet, so keying on seq would
        // sort them as seq 0 and shove them to the very top instead of the bottom.
        return merged
            .sort((a, b) => a.createdAt - b.createdAt || (a.seq ?? 0) - (b.seq ?? 0))
            .map((message) => ({ message }));
    }, [props.minimapCachedUserMessages, loadedUserMessages, loadedQuestionMessages, loadedPreviewMessages, loadedSentFilesMessages]);

    // Landmark rows in the list's own order — newest first — carrying the index each has there. Only a
    // row the rail draws a mark for counts, so the landmark the rail is told to light is always one it
    // has; the rail's current landmark is read off these and the rows on screen, see `currentLandmark`.
    const landmarkRows = React.useMemo(
        () => buildChatLandmarkRows(newestFirstIndexByKey, minimapItems.map((item) => item.message.id)),
        [newestFirstIndexByKey, minimapItems],
    );
    const landmarkRowsRef = useRef(landmarkRows);
    const activeMessageIdRef = useRef<string | null>(null);
    const revealFoldedRef = useRef(folding.reveal);
    revealFoldedRef.current = folding.reveal;
    const listReadyRef = useRef(false);
    const listTopInsetRef = useRef(listTopInset);
    listTopInsetRef.current = listTopInset;
    const listHeaderSizeRef = useRef(0);
    const reportedBottomInsetRef = useRef(0);

    const resolveJumpTargetKey = useCallback((target: MessageJumpTarget): string | null => {
        // Among the rows in the list, not the loaded messages: a folded row is not one of them,
        // so reveal its fold first and let the settler land once React commits the expanded rows.
        const loaded = committedRowsRef.current;
        const match = loaded.find((row) => row.message.id === target.id)
            ?? loaded.find((row) => messageMatchesTarget(row.message, target));
        return match ? match.key : null;
    }, []);

    const revealFoldedTarget = useCallback((target: MessageJumpTarget) => {
        const foldedMatch = findMatchingMessage(visibleMessagesRef.current, target);
        if (foldedMatch) {
            revealFoldedRef.current(foldedMatch.id);
        }
    }, []);

    const jumpSettlerRef = useRef<ReturnType<typeof createNativeJumpSettler<MessageJumpTarget>> | null>(null);
    React.useLayoutEffect(() => {
        const settler = createNativeJumpSettler<MessageJumpTarget>({
            isListReady: () => listReadyRef.current,
            resolveKey: resolveJumpTargetKey,
            revealFolded: revealFoldedTarget,
            readList: () => {
                const state = listRef.current?.getState();
                if (!state) return null;
                return {
                    scroll: state.scroll,
                    scrollLength: state.scrollLength,
                    contentLength: state.contentLength,
                    headerSize: listHeaderSizeRef.current,
                    topInset: listTopInsetRef.current,
                    bottomInset: reportedBottomInsetRef.current,
                    indexByKey: state.indexByKey,
                    measuredSizeByKey: (key) => state.sizes.get(key),
                    positionAtIndex: state.positionAtIndex,
                };
            },
            scrollToIndex: (call) => {
                void listRef.current?.scrollToIndex(call);
            },
            resolveNearestFallback: (target) => {
                if (target.seq == null) return null;
                const nearest = findNearestMessageBySeq(visibleMessagesRef.current, target.seq);
                if (!nearest) return null;
                const nearestTarget: MessageJumpTarget = { id: nearest.id, seq: nearest.seq };
                activeJumpTargetRef.current = nearestTarget;
                return nearestTarget;
            },
        });
        jumpSettlerRef.current = settler;
        return () => {
            settler.dispose();
            jumpSettlerRef.current = null;
        };
    }, [props.sessionId, resolveJumpTargetKey, revealFoldedTarget]);

    // Guards against a jump-triggered load-more racing with the scroll-driven one.
    const isJumpingRef = useRef(false);
    const historyPagerRef = useRef<ReturnType<typeof createChatHistoryPager> | null>(null);
    const committedListRef = useRef({ messages: props.messages, rows: listRows, onLoadMore: props.onLoadMore });
    React.useLayoutEffect(() => {
        committedListRef.current = { messages: props.messages, rows: listRows, onLoadMore: props.onLoadMore };
    }, [props.messages, listRows, props.onLoadMore]);

    React.useLayoutEffect(() => {
        let cancelled = false;
        const pager = createChatHistoryPager({
            read: () => {
                const page = storage.getState().sessionMessages[props.sessionId];
                const list = listRef.current?.getState();
                return {
                    oldestSeq: page?.oldestSeq ?? null,
                    hasMore: !!page?.hasMore && !!committedListRef.current.onLoadMore,
                    nearStart: !!list && list.scrollLength > 0
                        && list.scroll <= list.scrollLength * CHAT_HISTORY_THRESHOLD,
                };
            },
            loadMore: () => committedListRef.current.onLoadMore?.(),
            isJumping: () => isJumpingRef.current,
            onError: (error) => console.warn('Failed to load older chat messages', error),
            // A completed request precedes React commit and native row measurements. Stop
            // rather than continuing against stale geometry if layout has not settled in time.
            waitForLayout: () => waitForChatHistoryLayout({
                isCancelled: () => cancelled,
                readGeometry: () => {
                    const committed = committedListRef.current;
                    const page = storage.getState().sessionMessages[props.sessionId];
                    const list = listRef.current?.getState();
                    if (!list || committed.messages !== page?.messages || list.data !== committed.rows) return null;
                    return `${list.contentLength}:${list.scroll}:${list.scrollLength}`;
                },
            }),
        });
        historyPagerRef.current = pager;
        return () => {
            cancelled = true;
            pager.dispose();
            historyPagerRef.current = null;
        };
    }, [props.sessionId]);
    // First-time remote fold expansion: once the hydrated turn rows replace the placeholder, pin
    // the new turn header row to the exact viewport Y offset the user tapped and hold it steady
    // while the newly mounted rows below it finish native measurement.
    React.useLayoutEffect(() => {
        const pending = pendingRemoteExpandRef.current;
        if (!pending || pending.phase !== 'loading') return;
        const stillHasPlaceholder = listRows.some((row) => row.key === pending.placeholderKey);
        if (stillHasPlaceholder) return;

        let targetKey: string | null = null;
        for (const msg of visibleMessages) {
            if (typeof msg.seq !== 'number' || msg.seq < pending.fromSeq || msg.seq > pending.toSeq) continue;
            if (turns.foldById.has(msg.id)) {
                targetKey = msg.id;
                break;
            }
        }
        if (!targetKey) {
            let oldestSeq = Number.POSITIVE_INFINITY;
            for (const msg of visibleMessages) {
                if (typeof msg.seq === 'number' && msg.seq >= pending.fromSeq && msg.seq <= pending.toSeq && msg.seq < oldestSeq) {
                    oldestSeq = msg.seq;
                    targetKey = msg.id;
                }
            }
        }
        if (!targetKey) {
            cancelPendingRemoteExpand();
            return;
        }

        const activeToken = pending.token;
        pending.phase = 'settling';
        pending.targetKey = targetKey;
        const desiredTopInViewport = pending.desiredTopInViewport;

        let attempts = 0;
        let stableChecks = 0;
        const MAX_ATTEMPTS = 20;
        const INTERVAL_MS = 32;

        const step = () => {
            remoteExpandTimerRef.current = null;
            if (remoteExpandTokenRef.current !== activeToken) return;
            const list = listRef.current;
            const state = list?.getState();
            const targetIdx = state?.indexByKey(targetKey);
            if (!list || !state || targetIdx === undefined || state.scrollLength <= 0) {
                attempts += 1;
                if (attempts < MAX_ATTEMPTS) {
                    remoteExpandTimerRef.current = setTimeout(step, INTERVAL_MS);
                } else {
                    cancelPendingRemoteExpand();
                }
                return;
            }

            attempts += 1;
            const targetPos = state.positionAtIndex(targetIdx);
            const targetMeasured = state.sizes.get(targetKey) !== undefined;
            const maxOffset = Math.max(0, state.contentLength - state.scrollLength);
            const expectedOffset = targetPos !== undefined
                ? Math.min(maxOffset, Math.max(0, targetPos + listHeaderSizeRef.current - desiredTopInViewport))
                : null;
            const drifted = expectedOffset === null || Math.abs(state.scroll - expectedOffset) > 2;

            if (drifted) {
                stableChecks = 0;
                void list.scrollToIndex({
                    index: targetIdx,
                    animated: false,
                    viewPosition: 0,
                    viewOffset: desiredTopInViewport,
                });
            } else if (targetMeasured) {
                stableChecks += 1;
                if (stableChecks >= 3) {
                    cancelPendingRemoteExpand();
                    return;
                }
            }

            if (attempts >= MAX_ATTEMPTS) {
                cancelPendingRemoteExpand();
                return;
            }
            remoteExpandTimerRef.current = setTimeout(step, INTERVAL_MS);
        };

        step();
    }, [listRows, visibleMessages, turns.foldById, cancelPendingRemoteExpand]);

    const maintainVisibleContentPosition = React.useMemo(() => ({
        data: true,
        size: true,
        shouldRestorePosition: (item: NativeChatListRow) => {
            const pending = pendingRemoteExpandRef.current;
            if (!pending) return true;
            // Never let MVCP anchor to the answer row (or hydrated steps) at/below the expanding
            // fold, or inserting newly hydrated rows above it will yank the viewport downward.
            const seq = isNativeFoldPlaceholderRow(item) ? item.fold.fromSeq : item.message.seq;
            if (typeof seq === 'number' && seq >= pending.fromSeq) return false;
            return true;
        },
    }), []);

    // The target of the in-flight jump. A second minimap click updates this so the running paging
    // loop retargets instead of the click being silently dropped.
    const activeJumpTargetRef = useRef<MessageJumpTarget | null>(null);
    // Shows a bottom-centered hint while a minimap jump pages in older history before locating.
    const [isLocating, setIsLocating] = useState(false);
    const handleJumpToMessage = useCallback(async (target: MessageJumpTarget) => {
        const pager = historyPagerRef.current;
        if (!pager) return;
        // The reader went somewhere: rows still measuring in at the end must not pull them back.
        stickToEnd.release();
        cancelPendingRemoteExpand();
        activeJumpTargetRef.current = target;
        // A paging jump is already running — it will pick up the new target above. Keep the hint.
        if (isJumpingRef.current) return;
        // Already loaded → settle onto it (waiting for list readiness, unfolding if needed, and
        // refining position once native layout measures the target and surrounding rows).
        if (resolveJumpTargetKey(target) !== null || findMatchingMessage(visibleMessagesRef.current, target)) {
            jumpSettlerRef.current?.start(target);
            return;
        }
        jumpSettlerRef.current?.cancel();
        isJumpingRef.current = true;
        setIsLocating(true);
        try {
            let locatedFold = await sync.locateMessageFold(props.sessionId, target);

            // Page older messages until the (possibly retargeted) message enters the list, there's
            // nothing older left, or a load can't make progress.
            const MAX_PAGES = 200;
            for (let i = 0; i < MAX_PAGES; i++) {
                if (historyPagerRef.current !== pager) return;
                const current = activeJumpTargetRef.current;
                if (!current) break;
                const state = storage.getState().sessionMessages[props.sessionId];
                if (!state) break;
                if (state.messages.some((m) => messageMatchesTarget(m, current))) break;

                if (await hydrateCoveringFoldForJump(props.sessionId, current, locatedFold)) break;

                if (!state.hasMore) break;
                if (current.seq != null && state.oldestSeq != null && state.oldestSeq <= current.seq) {
                    await hydrateCoveringFoldForJump(props.sessionId, current, locatedFold);
                    break;
                }
                const beforeOldestSeq = state.oldestSeq;
                if (!await pager.loadNext()) break;
                // Let the store subscription flush into visibleMessagesRef before re-checking.
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
                const loaded = storage.getState().sessionMessages[props.sessionId];
                if (!loaded) break;
                const retargeted = activeJumpTargetRef.current ?? current;
                if (retargeted !== current) {
                    locatedFold = await sync.locateMessageFold(props.sessionId, retargeted);
                }
                if (loaded.messages.some((m) => messageMatchesTarget(m, retargeted))) break;
                // Safety: if we've paged at/past the target's seq without finding it, hydrate covering fold if any and stop.
                if (retargeted.seq != null && loaded.oldestSeq != null && loaded.oldestSeq <= retargeted.seq) {
                    await hydrateCoveringFoldForJump(props.sessionId, retargeted, locatedFold);
                    break;
                }
                // No progress (e.g. encryption briefly unavailable, or oldestSeq null) — stop instead
                // of spinning through all MAX_PAGES iterations.
                if (loaded.oldestSeq === beforeOldestSeq) break;
            }
        } finally {
            isJumpingRef.current = false;
            if (historyPagerRef.current === pager) setIsLocating(false);
        }
        // Far target (just paged in): settle onto it without animation, refining position once
        // native layout measures the target and surrounding rows.
        if (historyPagerRef.current !== pager) return;
        const finalTarget = activeJumpTargetRef.current;
        if (finalTarget) {
            jumpSettlerRef.current?.start(finalTarget);
        }
    }, [resolveJumpTargetKey, stickToEnd.release, props.sessionId]);

    React.useEffect(() => {
        props.onRegisterMinimapJump?.(handleJumpToMessage);
        return () => props.onRegisterMinimapJump?.(null);
    }, [props.onRegisterMinimapJump, handleJumpToMessage]);

    React.useEffect(() => {
        props.onMinimapItemsChange?.(minimapItems);

        // A landmark the rail no longer carries cannot be marked — the reader was on it and it has left
        // the rail (a summary dropped by the list filter, a page reloaded away) — so rest on the newest.
        const activeId = activeMessageIdRef.current;
        if (activeId !== null && minimapItems.some((item) => item.message.id === activeId)) return;

        const newest = minimapItems[minimapItems.length - 1];
        activeMessageIdRef.current = newest ? newest.message.id : null;
        props.onActiveMessageIdChange?.(activeMessageIdRef.current);
    }, [props.onMinimapItemsChange, props.onActiveMessageIdChange, minimapItems]);

    const handleViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ReadonlyArray<{ key?: string; index?: number | null }> }) => {
        // The list indexes its rows from the oldest end, the rail's landmarks from the newest, so
        // each visible row is placed by its key rather than by its index. A row that is no longer
        // in the conversation is simply not placed.
        const positions = newestFirstIndexByKeyRef.current;
        const visibleIndexes: number[] = [];
        for (const viewable of viewableItems) {
            const index = viewable.key === undefined ? undefined : positions.get(viewable.key);
            if (typeof index === 'number') {
                visibleIndexes.push(index);
            }
        }

        // Which landmark the reader is on is a question about the whole list — where they sit among its
        // landmarks — not about the rows that happen to be on screen; see `currentLandmark`. The marker
        // follows them back through prompts, questions and previews alike, so no landmark on the rail is
        // unreachable.
        const next = currentLandmark(landmarkRowsRef.current, visibleIndexes);
        // No row measured at all, which RN reports now and then as the list settles: keep the last
        // answer rather than flicking the rail to an endpoint.
        if (next === null || next === activeMessageIdRef.current) return;
        activeMessageIdRef.current = next;
        props.onActiveMessageIdChange?.(next);
    }).current;

    const viewabilityConfig = useRef({
        itemVisiblePercentThreshold: 10,
        minimumViewTime: 80,
    }).current;

    React.useEffect(() => {
        visibleMessagesRef.current = visibleMessages;
    }, [visibleMessages]);

    React.useEffect(() => {
        landmarkRowsRef.current = landmarkRows;
    }, [landmarkRows]);

    React.useEffect(() => {
        const controller = createScrollButtonVisibilityController({
            showDelayMs: SHOW_SCROLL_BUTTON_DELAY_MS,
            onShow: () => {
                setShowScrollButton((prev) => {
                    if (prev) return prev;
                    lastSeenTimestampRef.current = visibleMessagesRef.current[0]?.createdAt ?? 0;
                    return true;
                });
            },
            onHide: () => {
                setShowScrollButton(false);
            },
        });

        visibilityControllerRef.current = controller;
        return () => {
            controller.dispose();
            visibilityControllerRef.current = null;
        };
    }, []);

    // Handle scroll position changes. The list is not inverted, so the reader's distance from the
    // newest message is arithmetic on the event rather than `contentOffset.y` itself.
    const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const shouldShow = distanceFromEnd(event.nativeEvent) > CHAT_END_THRESHOLD_PX;
        visibilityControllerRef.current?.update(shouldShow);
        // While a programmatic jump is paging or settling onto a target (which may sit near the
        // tail or briefly brush the bottom before re-aligning a tall message to its start), do not
        // let a transient end-contact re-arm `maintainScrollAtEnd` and yank the reader to the tail.
        const suppressAutoStick = isJumpingRef.current
            || (jumpSettlerRef.current?.isSettling() ?? false)
            || pendingRemoteExpandRef.current !== null;
        stickToEnd.onScroll(event, suppressAutoStick ? { suppressAutoStick: true } : undefined);
    }, [stickToEnd.onScroll]);

    const handleScrollBeginDrag = useCallback(() => {
        // User takes over scrolling: abort any in-flight jump settle so we never fight their finger.
        activeJumpTargetRef.current = null;
        jumpSettlerRef.current?.cancel();
        cancelPendingRemoteExpand();
        stickToEnd.onScrollBeginDrag();
    }, [stickToEnd.onScrollBeginDrag, cancelPendingRemoteExpand]);

    // Where the composer's padding ends above the screen's bottom, which its keyboard offset is
    // measured from: the floating composer sits lower than the safe-area layout's.
    const keyboardBottomInset = props.composerInset ? floatingComposerBottomInset(safeArea.bottom) : safeArea.bottom;
    const handleScrollToBottom = useCallback(() => {
        const list = listRef.current;
        if (!list) return;
        activeJumpTargetRef.current = null;
        jumpSettlerRef.current?.cancel();
        cancelPendingRemoteExpand();
        stickToEnd.stick();
        void list.scrollToEnd(chatScrollToEndOptions(list.getState()));
    }, [stickToEnd.stick, cancelPendingRemoteExpand]);

    const handleListLayout = useCallback((event: LayoutChangeEvent) => {
        setViewportHeight(event.nativeEvent.layout.height);
    }, []);

    const handleStartReached = useCallback(() => {
        void historyPagerRef.current?.loadNearStart();
    }, []);

    // The oldest end of the conversation: the space the overlay header takes, and the load-older
    // spinner while there is history left to page in. It is the list's HEADER now — the top of the
    // content is the oldest message once the list is not inverted.
    const isEmpty = listRows.length === 0;
    // An empty chat has no older history to page in, only its centered empty state below the header.
    // `hasMore` stays false until a fetch reports older history, so a new session's first prompt never
    // shows a spinner that would vanish — and pull the prompt up — a moment later.
    const showLoadOlder = props.hasMore && !isEmpty;
    // LegendList keeps the rows hidden until it has measured them and landed on the newest one, but
    // not its header — so until then the spinner would sit alone at the top of a blank list. Its
    // row keeps its height meanwhile: showing it later must not move the rows under it.
    const [readySessionId, setReadySessionId] = useState<string | null>(null);
    const listReady = readySessionId === props.sessionId;

    // The end can move after the list has landed on it without anything making the list follow: once
    // its initial scroll is done, a changed bottom inset (the composer measuring in) moves the end but
    // not the scroll, and the follow only runs when content changes. A reply streaming in hides that,
    // since every line it grows re-follows; a chat ending on a folded running line never grows, and was
    // left with its last row under the composer. So while the reader holds on to the end, a new inset
    // (and the list becoming ready) lands it there again — a no-op when it is already, as it is after
    // the keyboard's native lift.
    // Not before the list is ready: until then its own initial scroll to the end is in charge.
    // While a chat opens it is not animated: the distance is a few lines, and a slide reads as the
    // list moving on its own. It is checked at once, so a gap already there is closed before it is
    // drawn, and again a frame later for an inset the list takes in only after this call. Once the
    // chat is showing it slides: the composer shrinking back after a send to other than the height it
    // announced (see `ComposerInputHeight.expectSendShrink`) changes the inset while the list is
    // sliding to the sent prompt, and landing at once would cut that slide short.
    const settledRef = useRef(false);
    const followEndIfStuck = useCallback((reportedBottom?: number) => {
        if (typeof reportedBottom === 'number') {
            reportedBottomInsetRef.current = reportedBottom;
        }
        if (!listReadyRef.current) return;
        const land = () => {
            const list = listRef.current;
            if (!list || !stickToEnd.isStuck()) return;
            const state = list.getState();
            if (state.scrollLength <= 0 || state.contentLength - state.scroll - state.scrollLength <= 1) return;
            void list.scrollToEnd(settledRef.current ? chatScrollToEndOptions(state) : { animated: false });
        };
        land();
        if (!settledRef.current) requestAnimationFrame(land);
    }, [stickToEnd.isStuck]);
    // The list stays transparent for the two frames that landing takes, so a chat opened short of its
    // end is never drawn there first: LegendList reveals its rows the moment it calls `onReady`, and
    // the inset that moves the end can arrive a frame after. The third frame shows it on its end.
    const [settled, setSettled] = useState(false);
    const handleListReady = useCallback(() => {
        listReadyRef.current = true;
        setReadySessionId(props.sessionId);
        followEndIfStuck();
        jumpSettlerRef.current?.notifyListReady();
        requestAnimationFrame(() => requestAnimationFrame(() => {
            settledRef.current = true;
            setSettled(true);
        }));
    }, [props.sessionId, followEndIfStuck]);

    // A prompt landing as the newest message — sent from here, an option tapped, or another device —
    // lands at the end for a reader following it, and for one resting near it even if their last drag
    // let go, as it did when nearness alone decided. Asked for here rather than left to the list's own
    // follow: that one also needs the list to agree it is within its threshold, which it judges from
    // the last scroll it saw — and while a freshly opened chat is still measuring its rows in, the end
    // can have moved away since, so the prompt would land below the fold. Not before the list is ready:
    // until then its own initial scroll to the end is in charge.
    const newestMessage = visibleMessages[0];
    const newestPromptId = newestMessage?.kind === 'user-text' ? newestMessage.id : null;
    const seenPromptIdRef = useRef(newestPromptId);
    React.useLayoutEffect(() => {
        if (newestPromptId === seenPromptIdRef.current) return;
        seenPromptIdRef.current = newestPromptId;
        if (newestPromptId === null || !listReady || !stickToEnd.stickIfNear()) return;
        const list = listRef.current;
        if (list) void list.scrollToEnd(chatScrollToEndOptions(list.getState()));
    }, [newestPromptId, listReady, stickToEnd.stickIfNear]);
    const listHeader = React.useMemo(() => (
        <View>
            <ListHeader headerOverlayInset={props.headerOverlayInset} />
            {showLoadOlder && (
                <View style={{ paddingVertical: 16, alignItems: 'center' }}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} animating={listReady} hidesWhenStopped={false} style={!listReady && { opacity: 0 }} />
                </View>
            )}
        </View>
    ), [showLoadOlder, listReady, props.headerOverlayInset, theme.colors.textSecondary]);

    // Height of that header, so the list can lay out its first frame without waiting a commit to
    // measure it. Exact, not estimated: it is the same arithmetic `ListHeader` renders with.
    const listHeaderSize = listTopInset + LIST_TOP_GAP + (showLoadOlder ? LOAD_OLDER_ROW_HEIGHT : 0);
    listHeaderSizeRef.current = listHeaderSize;

    const renderScrollComponent = React.useCallback(
        (scrollProps: ScrollViewProps) => <ChatScrollView {...scrollProps} bottomInset={keyboardBottomInset} topInset={listTopInset} composerInset={props.composerInset} listRef={listRef} onBottomInsetReported={followEndIfStuck} />,
        [keyboardBottomInset, listTopInset, props.composerInset, followEndIfStuck],
    );

    // Keeps the controls floating over the list's bottom edge above the keyboard and the composer.
    const floatingControlsStyle = useChatOverlayStyle(!!props.keyboardChatScroll, props.composerInset);
    const listFooter = React.useMemo(
        () => (isEmpty ? undefined : <ListFooter sessionId={props.sessionId} />),
        [isEmpty, props.sessionId],
    );


    return (
        <View style={{ flex: 1 }}>
            <LegendList<NativeChatListRow>
                ref={listRef}
                data={listRows}
                renderItem={renderItem}
                keyExtractor={keyExtractor}
                getItemType={getItemType}
                itemsAreEqual={itemsAreEqual}
                // A different conversation is a different dataset: measured heights belong to the
                // session they were read in, so they are not carried across.
                dataKey={props.sessionId}
                style={settled ? styles.list : styles.listSettling}
                estimatedItemSize={ESTIMATED_ITEM_SIZE}
                estimatedHeaderSize={listHeaderSize}
                drawDistance={DRAW_DISTANCE}
                // Opening on the newest message and following the tail while the reader is at it —
                // what replaced `inverted`. A short chat starts at the top, like a new conversation;
                // `alignItemsAtEnd` would pad it down to the composer, and that padding lags the
                // follow and the keyboard. `maintainVisibleContentPosition` is the other half:
                // paging older history in above the viewport, and a new message arriving while the
                // reader is up in the history, both leave them where they were.
                initialScrollAtEnd
                // Followed only while the reader holds on to the end — see `useChatStickToEnd`.
                maintainScrollAtEnd={stickToEnd.stuck ? CHAT_MAINTAIN_SCROLL_AT_END : false}
                maintainScrollAtEndThreshold={chatEndThreshold(viewportHeight)}
                maintainVisibleContentPosition={maintainVisibleContentPosition}
                // `extraData` is the whole-list invalidation switch: it re-renders the mounted rows
                // with the current `renderItem`, which is what carries a changed `env` to them.
                // Held steady across keystrokes and streaming tokens (see `ChatRowEnv`), so this
                // only fires when a row's environment really changed.
                extraData={rowEnv}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'none'}
                ListHeaderComponent={listHeader}
                ListFooterComponent={listFooter}
                // An empty list has nothing to scroll: the composer's inset would otherwise leave
                // it a little room to.
                scrollEnabled={!isEmpty}
                onLayout={handleListLayout}
                onReady={handleListReady}
                onScroll={handleScroll}
                onScrollBeginDrag={handleScrollBeginDrag}
                onScrollEndDrag={stickToEnd.onScrollEndDrag}
                onMomentumScrollBegin={stickToEnd.onMomentumScrollBegin}
                onMomentumScrollEnd={stickToEnd.onMomentumScrollEnd}
                scrollEventThrottle={16}
                onStartReached={handleStartReached}
                onStartReachedThreshold={CHAT_HISTORY_THRESHOLD}
                onViewableItemsChanged={handleViewableItemsChanged}
                viewabilityConfig={viewabilityConfig}
                renderScrollComponent={props.keyboardChatScroll ? renderScrollComponent : undefined}
            />

            {isEmpty && props.emptyComponent && (
                <ChatEmptyOverlay
                    listTopInset={listTopInset}
                    keyboardChatScroll={!!props.keyboardChatScroll}
                    composerInset={props.composerInset}
                >
                    {props.emptyComponent}
                </ChatEmptyOverlay>
            )}

            <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, floatingControlsStyle]}>
            {/* Bottom-centered hint shown while a minimap jump is paging in older messages */}
            {isLocating && (
                <View
                    pointerEvents="none"
                    style={{
                        position: 'absolute',
                        bottom: 16,
                        left: 0,
                        right: 0,
                        alignItems: 'center',
                    }}
                >
                    <GlassSurface
                        glass={liquidGlassAvailable}
                        color={theme.colors.surfaceHighest}
                        style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            borderRadius: 20,
                            paddingHorizontal: 14,
                            height: 36,
                            ...(!liquidGlassAvailable && {
                                shadowColor: theme.colors.shadow.color,
                                shadowOffset: { width: 0, height: 2 },
                                shadowOpacity: theme.colors.shadow.opacity,
                                shadowRadius: 4,
                                elevation: 4,
                            }),
                        }}
                    >
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        <Text style={{ marginLeft: 8, color: theme.colors.text, fontSize: 14 }}>
                            {t('session.locatingMessage')}
                        </Text>
                    </GlassSurface>
                </View>
            )}

            {/* Scroll to bottom button - positioned relative to content area */}
            {showScrollButton && (
                <View
                    pointerEvents="box-none"
                    style={{
                        position: 'absolute',
                        bottom: 16,
                        left: 0,
                        right: 0,
                        alignItems: 'center',
                    }}
                >
                    <View
                        pointerEvents="box-none"
                        style={{
                            width: '100%',
                            maxWidth: layout.maxWidth,
                            alignItems: 'flex-end',
                            paddingRight: 16,
                        }}
                    >
                        <ScrollToBottomButton onPress={handleScrollToBottom} unreadCount={unreadCount} />
                    </View>
                </View>
            )}
            </Animated.View>
        </View>
    )
});

const styles = StyleSheet.create({
    list: { flex: 1 },
    listSettling: { flex: 1, opacity: 0 },
});
