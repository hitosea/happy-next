import * as React from 'react';
import { Platform, TextInput } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useShallow } from 'zustand/react/shallow';
import { toolTitle } from '@/components/tools/toolTitle';
import { shouldHideMessageInChatList } from '@/components/chatListVisibility';
import { readSelectedFindSeedText, useRegisterFindShortcut } from '@/hooks/useFindShortcut';
import { useModal } from '@/modal';
import { searchMachineSessionMessages } from '@/sync/machineMessageSearch';
import type { CachedMessageSearchMatch } from '@/sync/messagesStore/cachedMessageSearch';
import { storage, useSetting } from '@/sync/storage';
import type { Session } from '@/sync/storageTypes';
import { sync } from '@/sync/sync';
import type { Message, ToolCall } from '@/sync/typesMessage';
import { isMachineOnline } from '@/utils/machineUtils';
import {
    applySessionFindHighlights,
    clearSessionFindHighlights,
    type SessionFindViewportRect,
} from '@/utils/sessionFindHighlight';
import {
    mergeSessionFindHits,
    pickInitialSessionFindTarget,
    resolveActiveSessionFindIndex,
    searchLoadedSessionMessages,
    type SessionFindActiveTarget,
    type SessionFindOccurrence,
} from '@/utils/sessionFindSearch';
import type { SessionFindListController } from '@/utils/sessionFindTypes';

const EXTERNAL_SEARCH_DEBOUNCE_MS = 180;
const AUTO_PAGE_UNLOADED_DEBOUNCE_MS = 350;
// Top safe band inside scroller: clears the 38px floating FindBar + breathing room
const FIND_BAR_SAFE_TOP_PX = 58;
const COMPOSER_SAFE_BOTTOM_PX = 44;

export interface SessionFindBarProps {
    visible: boolean;
    query: string;
    caseSensitive: boolean;
    currentIndex: number;
    totalCount: number;
    isSearching: boolean;
    isPagingHistory: boolean;
    inputRef: React.RefObject<TextInput | null>;
    topOffset: number;
    maxWidth?: number;
    onChangeQuery: (text: string) => void;
    onToggleCaseSensitive: () => void;
    onStep: (delta: 1 | -1) => void;
    onClose: () => void;
}

export function useSessionFind(params: {
    sessionId: string;
    session: Session;
    messages: readonly Message[];
    isFocused: boolean;
    topOffset: number;
    contentWidth: number;
}) {
    const { sessionId, session, messages, isFocused, topOffset, contentWidth } = params;
    const { theme } = useUnistyles();
    const isDarkTheme = Boolean(theme.dark);
    const showThinkingMessages = useSetting('showThinkingMessages');
    const { state: modalState } = useModal();
    const hasTopModal = modalState.modals.length > 0;
    const pagination = storage(useShallow((state) => {
        const s = state.sessionMessages[sessionId];
        return {
            hasMore: s?.hasMore ?? false,
            oldestSeq: s?.oldestSeq ?? null,
            windowGeneration: s?.windowGeneration ?? 0,
        };
    }));

    const [visible, setVisible] = React.useState(false);
    const [query, setQuery] = React.useState('');
    const [caseSensitive, setCaseSensitive] = React.useState(false);
    const [activeTarget, setActiveTarget] = React.useState<SessionFindActiveTarget | null>(null);
    const [externalSources, setExternalSources] = React.useState<CachedMessageSearchMatch[][]>([]);
    const [isSearchingExternal, setIsSearchingExternal] = React.useState(false);
    const [isPagingHistory, setIsPagingHistory] = React.useState(false);
    const [domMatchCounts, setDomMatchCounts] = React.useState<ReadonlyMap<string, number>>(() => new Map());
    const [unreachableExternalIds, setUnreachableExternalIds] = React.useState<ReadonlySet<string>>(() => new Set());

    const inputRef = React.useRef<TextInput | null>(null);
    const controllerRef = React.useRef<SessionFindListController | null>(null);
    const [controllerVersion, setControllerVersion] = React.useState(0);
    const [stepNonce, setStepNonce] = React.useState(0);
    const activeRectRef = React.useRef<SessionFindViewportRect | null>(null);
    const navNonceRef = React.useRef(0);
    // Tracks whether a new query / step wants the viewport positioned onto `effectiveActiveTarget`.
    const pendingScrollIntentRef = React.useRef<'none' | 'typing' | 'explicit'>('none');

    const registerListController = React.useCallback((controller: SessionFindListController | null) => {
        controllerRef.current = controller;
        setControllerVersion((v) => v + 1);
    }, []);

    // Reset find state on session switch
    React.useEffect(() => {
        setVisible(false);
        setQuery('');
        setActiveTarget(null);
        setExternalSources([]);
        setIsSearchingExternal(false);
        setIsPagingHistory(false);
        setDomMatchCounts(new Map());
        setUnreachableExternalIds(new Set());
        pendingScrollIntentRef.current = 'none';
        activeRectRef.current = null;
        clearSessionFindHighlights(controllerRef.current?.getContainerElement());
    }, [sessionId]);

    React.useEffect(() => {
        return () => {
            clearSessionFindHighlights(controllerRef.current?.getContainerElement());
        };
    }, []);

    const focusAndSelectInput = React.useCallback(() => {
        setTimeout(() => {
            const input = inputRef.current as unknown as (TextInput & { select?: () => void }) | null;
            input?.focus();
            if (Platform.OS === 'web' && typeof input?.select === 'function') {
                input.select();
            }
        }, 0);
    }, []);

    const open = React.useCallback(() => {
        if (Platform.OS !== 'web') return;
        const alreadyFocusedInFind = typeof document !== 'undefined'
            && inputRef.current !== null
            && document.activeElement === (inputRef.current as unknown as Element);
        setVisible(true);
        if (!alreadyFocusedInFind) {
            const seed = readSelectedFindSeedText();
            if (seed !== null) {
                setQuery(seed);
                setActiveTarget(null);
                setDomMatchCounts(new Map());
                setUnreachableExternalIds(new Set());
                pendingScrollIntentRef.current = 'typing';
            }
        }
        focusAndSelectInput();
    }, [focusAndSelectInput]);

    const close = React.useCallback(() => {
        navNonceRef.current += 1;
        pendingScrollIntentRef.current = 'none';
        activeRectRef.current = null;
        setIsPagingHistory(false);
        setVisible(false);
        clearSessionFindHighlights(controllerRef.current?.getContainerElement());
    }, []);

    useRegisterFindShortcut(open, Platform.OS === 'web' && isFocused && !hasTopModal);

    const metadata = session.metadata;
    const headlineOf = React.useCallback(
        (tool: ToolCall) => toolTitle(tool, metadata)?.text ?? null,
        [metadata],
    );

    // Chronological ordered keys of loaded visible messages (oldest -> newest)
    const orderedLoadedKeys = React.useMemo(() => {
        const visibleList = messages.filter((m) => !shouldHideMessageInChatList(m, showThinkingMessages));
        const keys = new Array<string>(visibleList.length);
        for (let i = 0; i < visibleList.length; i++) {
            keys[visibleList.length - 1 - i] = visibleList[i]!.id;
        }
        return keys;
    }, [messages, showThinkingMessages]);

    // Source A: In-memory loaded messages (0ms synchronous)
    const loadedHits = React.useMemo(() => {
        if (!visible || !query.trim()) return [];
        return searchLoadedSessionMessages(messages, query, {
            showThinkingMessages,
            caseSensitive,
            headlineOf,
        });
    }, [visible, query, messages, showThinkingMessages, caseSensitive, headlineOf]);

    React.useEffect(() => {
        setUnreachableExternalIds(new Set());
    }, [pagination.windowGeneration]);

    // Source B (local encrypted cache) + Source C (single owning machine's `.jsonl` archive)
    // Only needed while `pagination.hasMore` is true; when the full session is already in memory,
    // `loadedHits` is 100% authoritative and external sources would only risk phantom hidden hits.
    const machineId = session.metadata?.machineId ?? null;
    React.useEffect(() => {
        if (!visible || !query.trim() || !pagination.hasMore) {
            setExternalSources([]);
            setIsSearchingExternal(false);
            return;
        }

        let cancelled = false;
        setExternalSources([]);
        setIsSearchingExternal(true);

        const timer = setTimeout(() => {
            const collected: CachedMessageSearchMatch[][] = [];
            const publish = (matches: CachedMessageSearchMatch[]) => {
                if (cancelled) return;
                collected.push(matches);
                setExternalSources([...collected]);
            };

            const tasks: Promise<unknown>[] = [
                sync.searchSessionCachedMessages(sessionId, query, { caseSensitive }).then(publish),
            ];

            if (machineId) {
                const machine = storage.getState().machines[machineId];
                if (machine && isMachineOnline(machine)) {
                    tasks.push(
                        searchMachineSessionMessages(machineId, sessionId, query, { caseSensitive }).then(publish),
                    );
                }
            }

            void Promise.all(tasks).finally(() => {
                if (!cancelled) setIsSearchingExternal(false);
            });
        }, EXTERNAL_SEARCH_DEBOUNCE_MS);

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [visible, query, caseSensitive, sessionId, machineId, pagination.hasMore, pagination.windowGeneration]);

    const merged = React.useMemo(
        () => mergeSessionFindHits({
            loadedHits,
            loadedMessages: messages,
            externalSources,
            domMatchCounts,
            showThinkingMessages,
            hasMore: pagination.hasMore,
            oldestLoadedSeqOverride: pagination.oldestSeq,
            unreachableExternalIds,
        }),
        [
            loadedHits,
            messages,
            externalSources,
            domMatchCounts,
            showThinkingMessages,
            pagination.hasMore,
            pagination.oldestSeq,
            unreachableExternalIds,
        ],
    );

    const occurrences = merged.occurrences;

    // Anchor to viewport proximity when no explicit target is chosen yet (or previous target disappeared)
    const resolvedIndex = React.useMemo(
        () => resolveActiveSessionFindIndex(occurrences, activeTarget),
        [occurrences, activeTarget],
    );

    const effectiveActiveTarget = React.useMemo<SessionFindActiveTarget | null>(() => {
        if (!visible || occurrences.length === 0) return null;
        if (resolvedIndex !== -1) {
            const occ = occurrences[resolvedIndex]!;
            return {
                messageId: occ.messageId,
                seq: occ.seq,
                localId: occ.localId,
                occurrenceInMessage: occ.occurrenceInMessage,
                collapsedRowOnly: occ.collapsedRowOnly,
            };
        }
        const snapshot = controllerRef.current?.getViewportSnapshot() ?? null;
        return pickInitialSessionFindTarget(occurrences, snapshot, orderedLoadedKeys);
    }, [visible, occurrences, resolvedIndex, orderedLoadedKeys]);

    const currentIndex = React.useMemo(
        () => resolveActiveSessionFindIndex(occurrences, effectiveActiveTarget),
        [occurrences, effectiveActiveTarget],
    );

    const nudgeActiveRectIntoView = React.useCallback((rect: SessionFindViewportRect | null) => {
        const controller = controllerRef.current;
        const scroller = controller?.getScrollerElement();
        if (!controller || !scroller || !rect) return;
        if (rect.right - rect.left <= 0 && rect.bottom - rect.top <= 0) return;
        const scrollerRect = scroller.getBoundingClientRect();
        if (scrollerRect.height <= 0) return;

        const topSafe = scrollerRect.top + FIND_BAR_SAFE_TOP_PX;
        const bottomSafe = scrollerRect.bottom - COMPOSER_SAFE_BOTTOM_PX;
        if (rect.top >= topSafe && rect.bottom <= bottomSafe) return;

        const desiredScreenY = scrollerRect.top + Math.max(FIND_BAR_SAFE_TOP_PX + 16, scrollerRect.height * 0.38);
        const deltaDistanceFromBottomPx = desiredScreenY - rect.top;
        controller.nudgeScrollDistancePx(deltaDistanceFromBottomPx);
    }, []);

    const syncDomHighlights = React.useCallback(() => {
        if (Platform.OS !== 'web') return;
        const container = controllerRef.current?.getContainerElement() ?? null;
        if (!visible || !query.trim()) {
            activeRectRef.current = null;
            clearSessionFindHighlights(container);
            return;
        }
        const { domCountsByMessageId, activeRect } = applySessionFindHighlights({
            container,
            query,
            caseSensitive,
            dark: isDarkTheme,
            activeTarget: effectiveActiveTarget,
        });
        activeRectRef.current = activeRect;

        if (domCountsByMessageId.size > 0) {
            setDomMatchCounts((prev) => {
                let changed = false;
                for (const [id, count] of domCountsByMessageId) {
                    if (prev.get(id) !== count) {
                        changed = true;
                        break;
                    }
                }
                if (!changed) return prev;
                const next = new Map(prev);
                for (const [id, count] of domCountsByMessageId) {
                    next.set(id, count);
                }
                return next;
            });
        }
    }, [visible, query, caseSensitive, isDarkTheme, effectiveActiveTarget]);

    // Refresh overlay highlights before paint on query / active target / theme changes and virtualizer updates
    React.useLayoutEffect(() => {
        syncDomHighlights();
    }, [syncDomHighlights, controllerVersion]);

    React.useEffect(() => {
        const controller = controllerRef.current;
        if (!visible || !controller) return;
        return controller.subscribeRenderedWindow(() => {
            syncDomHighlights();
        });
    }, [visible, controllerVersion, syncDomHighlights]);

    // Keep highlights glued to horizontally scrolled code blocks, wide tables, and pane width resizes
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !visible) return;
        const container = controllerRef.current?.getContainerElement();
        if (!container) return;
        let rafId: number | null = null;
        const scheduleResync = () => {
            if (rafId !== null) return;
            rafId = requestAnimationFrame(() => {
                rafId = null;
                syncDomHighlights();
            });
        };
        container.addEventListener('scroll', scheduleResync, { capture: true, passive: true });
        let resizeObserver: ResizeObserver | null = null;
        if (typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(scheduleResync);
            resizeObserver.observe(container);
        }
        return () => {
            container.removeEventListener('scroll', scheduleResync, { capture: true });
            resizeObserver?.disconnect();
            if (rafId !== null) cancelAnimationFrame(rafId);
        };
    }, [visible, controllerVersion, syncDomHighlights]);

    const navigateToOccurrence = React.useCallback(async (occ: SessionFindOccurrence) => {
        const controller = controllerRef.current;
        if (!controller) return;
        const nonce = ++navNonceRef.current;
        const container = controller.getContainerElement();
        const mountedRow = container?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(occ.messageId)}"]`) ?? null;
        const isMountedUnfolded = mountedRow !== null && mountedRow.getAttribute('data-message-folded') !== 'true';

        // If the row is already mounted and unfolded, measure/highlight directly without jumping
        if (isMountedUnfolded && occ.isLoaded) {
            syncDomHighlights();
            if (activeRectRef.current) {
                nudgeActiveRectIntoView(activeRectRef.current);
            }
            return;
        }

        // Row is either unloaded, unmounted off-screen, or folded: jump & unfold!
        if (!occ.isLoaded) {
            setIsPagingHistory(true);
        }
        try {
            const jumped = await controller.jumpToMessage(
                { id: occ.messageId, seq: occ.seq ?? undefined, localId: occ.localId },
                { silent: true },
            );
            if (navNonceRef.current !== nonce) return;
            if (!jumped && !occ.isLoaded) {
                // This external archive/cache entry did not materialize in the rendered chat list
                // (e.g. hidden thinking/system record). Prune it and advance cleanly on the next render.
                setUnreachableExternalIds((prev) => {
                    if (prev.has(occ.messageId)) return prev;
                    const next = new Set(prev);
                    next.add(occ.messageId);
                    return next;
                });
                pendingScrollIntentRef.current = 'explicit';
                return;
            }
            // Allow animation frame(s) for virtualizer measurement & unfold commit to paint DOM nodes
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            if (navNonceRef.current !== nonce) return;
            syncDomHighlights();
            if (!activeRectRef.current) {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
                if (navNonceRef.current !== nonce) return;
                syncDomHighlights();
            }
            if (activeRectRef.current) {
                nudgeActiveRectIntoView(activeRectRef.current);
            }
        } finally {
            if (navNonceRef.current === nonce) {
                setIsPagingHistory(false);
            }
        }
    }, [nudgeActiveRectIntoView, syncDomHighlights]);

    // Fulfill pending scroll intent when typing or stepping
    React.useEffect(() => {
        const intent = pendingScrollIntentRef.current;
        if (!visible || intent === 'none' || currentIndex === -1) return;
        const occ = occurrences[currentIndex];
        if (!occ) return;

        if (intent === 'explicit' || occ.isLoaded) {
            const container = controllerRef.current?.getContainerElement();
            const mountedRow = occ.isLoaded
                ? (container?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(occ.messageId)}"]`) ?? null)
                : null;
            const isMountedUnfolded = mountedRow !== null && mountedRow.getAttribute('data-message-folded') !== 'true';
            // If an unfolded mounted row just reconciled to 0 visible DOM rects, wait for the
            // immediate `domMatchCounts` re-render to advance to the real target before consuming intent.
            if (isMountedUnfolded && !activeRectRef.current && !occ.collapsedRowOnly) {
                return;
            }
            pendingScrollIntentRef.current = 'none';
            void navigateToOccurrence(occ);
            return;
        }

        // Unloaded historical match while typing: wait briefly so fast typing never floods `onLoadMore`
        const trimmed = query.trim();
        const shouldAutoPage = trimmed.length >= 2 || /[^\x00-\x7f]/.test(trimmed);
        if (!shouldAutoPage) return;

        const timer = setTimeout(() => {
            if (pendingScrollIntentRef.current === 'typing') {
                pendingScrollIntentRef.current = 'none';
                void navigateToOccurrence(occ);
            }
        }, AUTO_PAGE_UNLOADED_DEBOUNCE_MS);

        return () => clearTimeout(timer);
    }, [visible, currentIndex, occurrences, query, stepNonce, navigateToOccurrence]);

    const handleChangeQuery = React.useCallback((nextQuery: string) => {
        navNonceRef.current += 1;
        setIsPagingHistory(false);
        setQuery(nextQuery);
        setActiveTarget(null);
        setDomMatchCounts(new Map());
        setUnreachableExternalIds(new Set());
        pendingScrollIntentRef.current = nextQuery.trim() ? 'typing' : 'none';
    }, []);

    const handleToggleCaseSensitive = React.useCallback(() => {
        navNonceRef.current += 1;
        setCaseSensitive((prev) => !prev);
        setActiveTarget(null);
        setDomMatchCounts(new Map());
        setUnreachableExternalIds(new Set());
        pendingScrollIntentRef.current = query.trim() ? 'typing' : 'none';
        inputRef.current?.focus();
    }, [query]);

    const handleStep = React.useCallback((delta: 1 | -1) => {
        if (occurrences.length === 0) return;
        const base = currentIndex === -1 ? 0 : currentIndex;
        const nextIdx = (base + delta + occurrences.length) % occurrences.length;
        const nextOcc = occurrences[nextIdx]!;
        setActiveTarget({
            messageId: nextOcc.messageId,
            seq: nextOcc.seq,
            localId: nextOcc.localId,
            occurrenceInMessage: nextOcc.occurrenceInMessage,
            collapsedRowOnly: nextOcc.collapsedRowOnly,
        });
        pendingScrollIntentRef.current = 'explicit';
        setStepNonce((n) => n + 1);
    }, [occurrences, currentIndex]);

    // Global session shortcuts while Find Bar is open: ⌘G / F3 (Next), ⌘Shift+G / Shift+F3 (Prev), Esc (Close)
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !visible || !isFocused || hasTopModal) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
            const key = event.key.toLowerCase();
            if ((event.metaKey || event.ctrlKey) && !event.altKey && key === 'g') {
                event.preventDefault();
                event.stopPropagation();
                handleStep(event.shiftKey ? -1 : 1);
                return;
            }
            if (event.key === 'F3' && !event.metaKey && !event.ctrlKey && !event.altKey) {
                event.preventDefault();
                event.stopPropagation();
                handleStep(event.shiftKey ? -1 : 1);
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close();
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [visible, isFocused, hasTopModal, handleStep, close]);

    const barProps: SessionFindBarProps = React.useMemo(() => ({
        visible,
        query,
        caseSensitive,
        currentIndex,
        totalCount: occurrences.length,
        isSearching: isSearchingExternal,
        isPagingHistory,
        inputRef,
        topOffset,
        maxWidth: contentWidth > 48 ? contentWidth - 36 : undefined,
        onChangeQuery: handleChangeQuery,
        onToggleCaseSensitive: handleToggleCaseSensitive,
        onStep: handleStep,
        onClose: close,
    }), [
        visible,
        query,
        caseSensitive,
        currentIndex,
        occurrences.length,
        isSearchingExternal,
        isPagingHistory,
        topOffset,
        contentWidth,
        handleChangeQuery,
        handleToggleCaseSensitive,
        handleStep,
        close,
    ]);

    return {
        open,
        close,
        visible,
        registerListController,
        barProps,
    };
}
