import { create } from 'zustand';
import type {
    BotAgentFlavor,
    BotConfigEnvelope,
    BotItemAsk,
    BotItemBodyEnvelope,
    BotItemEventAuthor,
    BotItemEventKind,
    BotItemStatus,
    BotLifecycleDigest,
    BotLifecycleEventType,
    BotManageState,
    BotScopeMode,
    BotStatus,
    BotWatchMode,
} from 'happy-wire';

export interface BotWatchRecord {
    id: string;
    botId: string;
    sessionId: string;
    mode: BotWatchMode;
    manageState: BotManageState;
    events: BotLifecycleEventType[];
    autoTurnCount: number;
    maxAutoTurns: number;
    lastEventSeq: number;
    pendingDigest: BotLifecycleDigest | null;
    scopedDataKey: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface BotItemEventRecord {
    id: string;
    itemId: string;
    kind: BotItemEventKind;
    authorKind: BotItemEventAuthor;
    requestId: string | null;
    mailState: string;
    mailDeliveredAt: number | null;
    sealedPayload: string;
    /** Decrypted payload in memory (never sent back in plaintext). */
    payload: any | null;
    createdAt: number;
}

export interface BotItemRecord {
    id: string;
    botId: string;
    seq: number;
    status: BotItemStatus;
    linkedSessionId: string | null;
    version: number;
    sealedBody: string;
    body: BotItemBodyEnvelope | null;
    events: BotItemEventRecord[];
    createdAt: number;
    updatedAt: number;
}

export interface BotItemCounts {
    needs_you: number;
    working: number;
    waiting: number;
    done: number;
}

export interface BotRecord {
    id: string;
    slug: string;
    hostMachineId: string | null;
    defaultAgent: BotAgentFlavor;
    scopeMode: BotScopeMode;
    status: BotStatus;
    sortOrder: number;
    homeSessionId: string | null;
    soulArtifactId: string | null;
    memoryArtifactId: string | null;
    nextItemSeq: number;
    sealedConfig: string;
    configVersion: number;
    config: BotConfigEnvelope;
    itemCounts: BotItemCounts;
    createdAt: number;
    updatedAt: number;
}

export type BotPanelTab = 'watches' | 'memory' | 'soul' | 'settings';
export type BotMemorySubTab = 'facts' | 'history';
export type BotWorkSubTab = 'items' | 'sessions' | 'automations';

export interface PendingBotAsk {
    bot: BotRecord;
    item: BotItemRecord;
    askEventId: string;
    ask: BotItemAsk;
}

interface BotStoreState {
    loaded: boolean;
    loading: boolean;
    bots: Record<string, BotRecord>;
    botOrder: string[];
    watchesByBotId: Record<string, BotWatchRecord[]>;
    watchesBySessionId: Record<string, BotWatchRecord[]>;
    itemsByBotId: Record<string, BotItemRecord[]>;
    /** Right panel state (mounted at outer root layout alongside <Stack>). */
    desktopPanelOpen: boolean;
    activePanelBotId: string | null;
    activePanelTab: BotPanelTab;
    activeWorkSubTab: BotWorkSubTab;
    activeMemorySubTab: BotMemorySubTab;
    /** One-shot composer draft injection for already-mounted sessions (e.g. "Change SOUL in chat"). */
    pendingComposerInject: { sessionId: string; text: string; nonce: number } | null;
    /** Soft-highlight linked sessions in the unified list when a Bot is selected. */
    highlightedBotId: string | null;

    setLoading: (loading: boolean) => void;
    applyBotsSnapshot: (bots: BotRecord[], watchesByBotId: Record<string, BotWatchRecord[]>) => void;
    upsertBot: (bot: BotRecord) => void;
    removeBot: (botId: string) => void;
    upsertWatch: (watch: BotWatchRecord) => void;
    removeWatch: (botId: string, sessionId: string) => void;
    setBotItems: (botId: string, items: BotItemRecord[]) => void;
    upsertItem: (item: BotItemRecord) => void;
    appendItemEvent: (botId: string, itemId: string, item: BotItemRecord | null, event: BotItemEventRecord) => void;

    openBotPanel: (botId: string, tab?: BotPanelTab, subTab?: BotMemorySubTab | BotWorkSubTab) => void;
    closeBotPanel: () => void;
    toggleBotPanel: (botId: string) => void;
    setPanelTab: (tab: BotPanelTab) => void;
    setWorkSubTab: (sub: BotWorkSubTab) => void;
    setMemorySubTab: (sub: BotMemorySubTab) => void;
    injectComposerDraft: (sessionId: string, text: string) => void;
    consumeComposerDraft: (sessionId: string) => void;
    setHighlightedBotId: (botId: string | null) => void;
    reset: () => void;
}

function rebuildWatchesBySession(
    watchesByBotId: Record<string, BotWatchRecord[]>,
): Record<string, BotWatchRecord[]> {
    const map: Record<string, BotWatchRecord[]> = {};
    for (const list of Object.values(watchesByBotId)) {
        for (const watch of list) {
            const arr = map[watch.sessionId] ?? [];
            arr.push(watch);
            map[watch.sessionId] = arr;
        }
    }
    // Sort each session's watches so `manage` comes first
    for (const sessionId of Object.keys(map)) {
        map[sessionId].sort((a, b) => {
            if (a.mode === 'manage' && b.mode !== 'manage') return -1;
            if (b.mode === 'manage' && a.mode !== 'manage') return 1;
            return b.updatedAt - a.updatedAt;
        });
    }
    return map;
}

function computeItemCounts(items: BotItemRecord[]): BotItemCounts {
    const counts: BotItemCounts = { needs_you: 0, working: 0, waiting: 0, done: 0 };
    for (const item of items) {
        if (item.status === 'needs_you') counts.needs_you += 1;
        else if (item.status === 'working') counts.working += 1;
        else if (item.status === 'waiting') counts.waiting += 1;
        else if (item.status === 'done') counts.done += 1;
    }
    return counts;
}

function sortBotIds(bots: Record<string, BotRecord>): string[] {
    return Object.values(bots)
        .filter((b) => b.status !== 'archived')
        .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
        .map((b) => b.id);
}

export const useBotStore = create<BotStoreState>((set) => ({
    loaded: false,
    loading: false,
    bots: {},
    botOrder: [],
    watchesByBotId: {},
    watchesBySessionId: {},
    itemsByBotId: {},
    desktopPanelOpen: false,
    activePanelBotId: null,
    activePanelTab: 'watches',
    activeWorkSubTab: 'items',
    activeMemorySubTab: 'facts',
    pendingComposerInject: null,
    highlightedBotId: null,

    setLoading: (loading) => set({ loading }),

    applyBotsSnapshot: (botsList, watchesByBotId) => {
        const bots: Record<string, BotRecord> = {};
        for (const bot of botsList) {
            bots[bot.id] = bot;
        }
        set({
            loaded: true,
            loading: false,
            bots,
            botOrder: sortBotIds(bots),
            watchesByBotId,
            watchesBySessionId: rebuildWatchesBySession(watchesByBotId),
        });
    },

    upsertBot: (bot) =>
        set((state) => {
            const bots = { ...state.bots, [bot.id]: bot };
            return {
                loaded: true,
                bots,
                botOrder: sortBotIds(bots),
            };
        }),

    removeBot: (botId) =>
        set((state) => {
            const bots = { ...state.bots };
            delete bots[botId];
            const watchesByBotId = { ...state.watchesByBotId };
            delete watchesByBotId[botId];
            const itemsByBotId = { ...state.itemsByBotId };
            delete itemsByBotId[botId];
            return {
                bots,
                botOrder: sortBotIds(bots),
                watchesByBotId,
                watchesBySessionId: rebuildWatchesBySession(watchesByBotId),
                itemsByBotId,
                ...(state.activePanelBotId === botId
                    ? { desktopPanelOpen: false, activePanelBotId: null }
                    : {}),
                ...(state.highlightedBotId === botId ? { highlightedBotId: null } : {}),
            };
        }),

    upsertWatch: (watch) =>
        set((state) => {
            const existing = state.watchesByBotId[watch.botId] ?? [];
            const nextBotWatches = [
                watch,
                ...existing.filter((w) => w.sessionId !== watch.sessionId),
            ];
            const watchesByBotId = {
                ...state.watchesByBotId,
                [watch.botId]: nextBotWatches,
            };
            return {
                watchesByBotId,
                watchesBySessionId: rebuildWatchesBySession(watchesByBotId),
            };
        }),

    removeWatch: (botId, sessionId) =>
        set((state) => {
            const existing = state.watchesByBotId[botId] ?? [];
            const watchesByBotId = {
                ...state.watchesByBotId,
                [botId]: existing.filter((w) => w.sessionId !== sessionId),
            };
            return {
                watchesByBotId,
                watchesBySessionId: rebuildWatchesBySession(watchesByBotId),
            };
        }),

    setBotItems: (botId, items) =>
        set((state) => {
            const bot = state.bots[botId];
            const bots = bot
                ? {
                    ...state.bots,
                    [botId]: { ...bot, itemCounts: computeItemCounts(items) },
                }
                : state.bots;
            return {
                bots,
                itemsByBotId: {
                    ...state.itemsByBotId,
                    [botId]: items,
                },
            };
        }),

    upsertItem: (item) =>
        set((state) => {
            const existing = state.itemsByBotId[item.botId] ?? [];
            const prev = existing.find((i) => i.id === item.id);
            const merged: BotItemRecord = {
                ...item,
                events: item.events.length > 0 ? item.events : (prev?.events ?? []),
            };
            const nextList = [merged, ...existing.filter((i) => i.id !== item.id)]
                .sort((a, b) => b.updatedAt - a.updatedAt);
            const bot = state.bots[item.botId];
            const bots = bot
                ? { ...state.bots, [item.botId]: { ...bot, itemCounts: computeItemCounts(nextList) } }
                : state.bots;
            return {
                bots,
                itemsByBotId: {
                    ...state.itemsByBotId,
                    [item.botId]: nextList,
                },
            };
        }),

    appendItemEvent: (botId, itemId, updatedItem, event) =>
        set((state) => {
            const existing = state.itemsByBotId[botId] ?? [];
            const prev = existing.find((i) => i.id === itemId);
            const nextEvents = prev
                ? [...prev.events.filter((e) => e.id !== event.id), event]
                : [event];
            const merged: BotItemRecord | null = updatedItem
                ? { ...updatedItem, events: nextEvents }
                : prev
                    ? { ...prev, events: nextEvents }
                    : null;
            if (!merged) return state;
            const nextList = [merged, ...existing.filter((i) => i.id !== itemId)]
                .sort((a, b) => b.updatedAt - a.updatedAt);
            const bot = state.bots[botId];
            const bots = bot
                ? { ...state.bots, [botId]: { ...bot, itemCounts: computeItemCounts(nextList) } }
                : state.bots;
            return {
                bots,
                itemsByBotId: {
                    ...state.itemsByBotId,
                    [botId]: nextList,
                },
            };
        }),

    openBotPanel: (botId, tab, subTab) =>
        set((state) => {
            const nextTab = tab ?? state.activePanelTab;
            const nextMemorySub =
                nextTab === 'memory' && (subTab === 'facts' || subTab === 'history')
                    ? subTab
                    : state.activeMemorySubTab;
            const nextWorkSub =
                nextTab === 'watches' && (subTab === 'items' || subTab === 'sessions' || subTab === 'automations')
                    ? subTab
                    : state.activeWorkSubTab;
            return {
                desktopPanelOpen: true,
                activePanelBotId: botId,
                activePanelTab: nextTab,
                activeWorkSubTab: nextWorkSub,
                activeMemorySubTab: nextMemorySub,
            };
        }),

    closeBotPanel: () => set({ desktopPanelOpen: false }),

    toggleBotPanel: (botId) =>
        set((state) => {
            if (state.desktopPanelOpen && state.activePanelBotId === botId) {
                return { desktopPanelOpen: false };
            }
            return { desktopPanelOpen: true, activePanelBotId: botId };
        }),

    setPanelTab: (tab) => set({ activePanelTab: tab }),

    setWorkSubTab: (sub) => set({ activeWorkSubTab: sub }),

    setMemorySubTab: (sub) => set({ activeMemorySubTab: sub }),

    injectComposerDraft: (sessionId, text) =>
        set({ pendingComposerInject: { sessionId, text, nonce: Date.now() } }),

    consumeComposerDraft: (sessionId) =>
        set((state) =>
            state.pendingComposerInject?.sessionId === sessionId
                ? { pendingComposerInject: null }
                : state,
        ),

    setHighlightedBotId: (botId) => set({ highlightedBotId: botId }),

    reset: () =>
        set({
            loaded: false,
            loading: false,
            bots: {},
            botOrder: [],
            watchesByBotId: {},
            watchesBySessionId: {},
            itemsByBotId: {},
            desktopPanelOpen: false,
            activePanelBotId: null,
            activePanelTab: 'watches',
            highlightedBotId: null,
        }),
}));

// ============================================================================
// Selectors & Pure Helpers
// ============================================================================

export function getPrimaryWatchForSession(
    watchesBySessionId: Record<string, BotWatchRecord[]>,
    sessionId: string,
): BotWatchRecord | null {
    const list = watchesBySessionId[sessionId];
    return list && list.length > 0 ? list[0] : null;
}

export function findBotByHomeSessionId(
    bots: Record<string, BotRecord>,
    sessionId: string,
): BotRecord | null {
    for (const bot of Object.values(bots)) {
        if (bot.homeSessionId === sessionId) {
            return bot;
        }
    }
    return null;
}

export function findPendingAskForBot(
    bot: BotRecord | null,
    items: BotItemRecord[] | undefined,
): PendingBotAsk | null {
    if (!bot || !items || items.length === 0) return null;
    for (const item of items) {
        if (item.status !== 'needs_you') continue;
        // Find the latest `ask` event with no subsequent `answer` event
        let latestAsk: BotItemEventRecord | null = null;
        let answeredAfter = false;
        for (const ev of item.events) {
            if (ev.kind === 'ask' && ev.payload?.ask?.questions?.length > 0) {
                latestAsk = ev;
                answeredAfter = false;
            } else if (ev.kind === 'answer' && latestAsk) {
                answeredAfter = true;
            }
        }
        if (latestAsk && !answeredAfter) {
            return {
                bot,
                item,
                askEventId: latestAsk.id,
                ask: latestAsk.payload.ask as BotItemAsk,
            };
        }
    }
    return null;
}
