import { create } from "zustand";
import { useShallow } from 'zustand/react/shallow'
import { Session, Metadata, SessionDraft, AskUserQuestionDraft, Machine, GitStatus, PendingMessage, SessionCapabilities } from "./storageTypes";
import { areSessionsShallowEqual } from "./sessionShallowEqual";
import { mergeThinkingState, reconcileThinkingStatesSnapshot } from "./thinkingStateMerge";
import { buildReplacedSessionMessagesState } from "./messageSyncCatchUp";
import type {
    DecryptedScheduledTask,
    DecryptedScheduledTaskRun,
    ScheduledTaskListBucket,
    ScheduledTaskRunsPage,
    ScheduledTaskTab,
    ScheduledTasksPage,
    ScheduledTasksSummary,
} from "./apiScheduledTasks";
import {
    appendScheduledTaskRunsPage,
    EMPTY_SCHEDULED_TASK_RUNS_PAGINATION,
    mergeScheduledTaskRunsHead,
    prependScheduledTaskRun,
    type ScheduledTaskRunsPagination,
} from '@/utils/scheduledTaskRuns';
import {
    appendScheduledTaskTabPage,
    applyScheduledTaskTabHead,
    clearSummaryUnread,
    createInitialScheduledTaskTabs,
    deriveScheduledTasksSummary,
    getScheduledTaskInactiveKind,
    mergeScheduledTasksCache,
    removeTaskFromScheduledTaskTabs,
    upsertTaskIntoScheduledTaskTabs,
    type ScheduledTaskTabState,
    type ScheduledTaskTabsState,
} from '@/utils/scheduledTaskList';
import { AskUserQuestionDraftMap, writeAskUserQuestionDraft } from "./askUserQuestionDraft";
import { createReducer, reducer, ReducerState } from "./reducer/reducer";
import { DecryptedSessionFold, FoldLoadStatus, Message } from "./typesMessage";
import { NormalizedMessage } from "./typesRaw";
import { isMachineOnline } from '@/utils/machineUtils';
import { sortMachines } from '@/utils/machineOrder';
import { applySettings, Settings } from "./settings";
import { LocalSettings, applyLocalSettings } from "./localSettings";
import { Profile } from "./profile";
import { UserProfile } from "./friendTypes";
import { loadSettings, loadLocalSettings, saveLocalSettings, saveSettings, loadProfile, saveProfile, loadSessionDrafts, saveSessionDrafts, loadAskUserQuestionDrafts, saveAskUserQuestionDrafts, normalizeDraft, loadDooTaskProfile, saveDooTaskProfile, loadDooTaskUserCache, loadDooTaskUserCacheAsync, saveDooTaskUserCache, clearDooTaskUserCache, loadDooTaskProjects, loadDooTaskProjectsAsync, saveDooTaskProjects, clearDooTaskProjects, loadDooTaskPriorities, loadDooTaskPrioritiesAsync, saveDooTaskPriorities, clearDooTaskPriorities, loadDooTaskColumns, loadDooTaskColumnsAsync, saveDooTaskColumns, clearDooTaskColumns, loadRegisteredReposLocal, saveRegisteredReposLocal, dootaskTasksCacheStorage, loadScheduledTaskLastViewedAt, saveScheduledTaskLastViewedAt } from "./persistence";
import { isWebCacheStoreAvailable } from "./webCacheStore";
import { getAggregatedScheduledTaskDot, getUnreadScheduledTasks, type ScheduledTaskDot } from '@/utils/scheduledTaskDot';
import { hasPendingScheduledTaskForSession } from '@/utils/scheduledTaskSessions';
import { DooTaskProfile, DooTaskProject, DooTaskItem, DooTaskFilters, DooTaskPager, DooTaskPriority, DooTaskColumn } from './dootask/types';
import { dootaskFetchProjects, dootaskFetchTasks, dootaskFetchUsersBasic, dootaskFetchPriorities, dootaskFetchProjectColumns } from './dootask/api';
import { dootaskTasksCacheKey, DOOTASK_TASKS_CACHE_MAX_AGE_MS, DOOTASK_TASKS_CACHE_MAX_SIZE, type DooTaskTasksCacheEntry } from './dootask/tasksCache';
import { createPersistedLruCache } from '@/utils/persistedLruCache';
import type { PermissionMode } from '@/components/PermissionModeSelector';
import React from "react";
import { sync } from "./sync";
import { getCurrentRealtimeSessionId, getVoiceSession } from '@/realtime/RealtimeSession';
import { isMutableTool } from "@/components/tools/knownTools";
import { projectManager } from "./projectManager";
import { FeedItem } from "./feedTypes";
import type { RegisteredRepo } from "@/utils/workspaceRepos";
import {
    applySessionModeConfigPatch,
    createEmptySessionModeConfig,
    getSessionModeForSession,
    resolveEffectiveSessionModes,
    type SessionModeAgentType,
    type SessionModeConfigDocument,
    type SessionModeConfigPatch,
} from "./sessionModeConfig";
import {
    applySessionAppearancePatch,
    createEmptySessionAppearance,
    type SessionAppearanceDocument,
    type SessionAppearancePatch,
} from './sessionAppearance';
import { emitDesktopPermissionRequest } from '@/desktop/desktopEvents';
import {
    removePendingMessageFromQueue,
    sortPendingQueue,
    upsertPendingMessageInQueue,
} from "./pendingQueue";
import { compareSessionsByLastMessage, sessionLastMessageAt, updateSessionDisplayOrder } from '@/utils/sessionLastMessageAt';
import { isSessionDisconnected } from '@/utils/sessionLifecycle';
import { agentChoiceOf, type AgentChoice } from '@/utils/agentChoice';

// Debounce timer for realtimeMode changes
let realtimeModeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const REALTIME_MODE_DEBOUNCE_MS = 150;

/**
 * Tracks session IDs that have been optimistically archived (active set to false locally).
 * While a session ID is in this set, incoming server updates (activity heartbeats, etc.)
 * will not overwrite the local `active: false` state, preventing the "disappear → reappear → disappear" flicker.
 */
const pendingArchiveSessionIds = new Set<string>();
// Sessions whose whole pending queue has been fetched. From then on socket updates keep the
// local queue complete, so it can answer the schedule icon by itself, without the server.
const fullyLoadedPendingQueues = new Set<string>();

function nextScheduledAt(queue: PendingMessage[]): number | null {
    let next: number | null = null;
    for (const m of queue) {
        if (m.deliverAt !== null && m.pausedAt === null && (next === null || m.deliverAt < next)) {
            next = m.deliverAt;
        }
    }
    return next;
}

function withNextScheduledAt(scheduled: Record<string, number>, sessionId: string, next: number | null): Record<string, number> {
    if ((scheduled[sessionId] ?? null) === next) {
        return scheduled;
    }
    const updated = { ...scheduled };
    if (next !== null) {
        updated[sessionId] = next;
    } else {
        delete updated[sessionId];
    }
    return updated;
}

// The schedule entry after a local queue change. A queue that was never fully fetched can only
// add a schedule it sees; what it may have cleared is left to the server summary.
function scheduledAfterQueueChange(scheduled: Record<string, number>, sessionId: string, queue: PendingMessage[]): Record<string, number> {
    const next = nextScheduledAt(queue);
    if (fullyLoadedPendingQueues.has(sessionId)) {
        return withNextScheduledAt(scheduled, sessionId, next);
    }
    const current = scheduled[sessionId];
    if (next !== null && (current === undefined || next < current)) {
        return withNextScheduledAt(scheduled, sessionId, next);
    }
    return scheduled;
}

/**
 * Centralized session online state resolver
 * Returns either "online" (string) or a timestamp (number) for last seen
 */
function resolveSessionOnlineState(session: { active: boolean; activeAt: number }): "online" | number {
    // Session is online if the active flag is true
    return session.active ? "online" : session.activeAt;
}

/**
 * Checks if a session should be shown in the active sessions group
 */
function isSessionActive(session: { active: boolean; activeAt: number }): boolean {
    // Use the active flag directly, no timeout checks
    return session.active;
}

export function supportsLivePermissionModeChange(flavor: string | null | undefined): boolean {
    return flavor === 'claude'
        || flavor === 'codex'
        || flavor === 'gemini'
        || flavor === 'qoder'
        || flavor === 'antigravity'
        || flavor === 'deepseek';
}

function resolveSessionModeAgentType(metadata: Metadata | null | undefined): SessionModeAgentType {
    const flavor = metadata?.flavor;
    if (flavor === 'codex' || flavor === 'gemini' || flavor === 'qoder' || flavor === 'antigravity' || flavor === 'deepseek') {
        return agentChoiceOf(flavor, metadata?.qoderBuild);
    }
    return 'claude';
}

interface SessionMessages {
    messages: Message[];
    messagesMap: Record<string, Message>;
    folds: Record<string, DecryptedSessionFold>;
    reducerState: ReducerState;
    isLoaded: boolean;
    oldestSeq: number | null;
    // False until a fetch reports older history: a prompt sent into a new session lands before its
    // first fetch, and a load-older spinner shown meanwhile would vanish under it a moment later.
    hasMore: boolean;
    fetchVersion: number; // Monotonically increasing counter bumped on every fetch completion
    // Monotonically bumped ONLY when the message window is replaced (e.g. tail-jump) so
    // minimap landmarks and cached search refresh without thrashing on incremental updates.
    windowGeneration: number;
}

// Machine type is now imported from storageTypes - represents persisted machine data

// Unified list item type for SessionsList component
export type SessionListViewItem =
    | { type: 'header'; title: string }
    | { type: 'active-sessions'; sessions: Session[] }
    | { type: 'project-group'; displayPath: string; machine: Machine }
    | { type: 'session'; session: Session; variant?: 'default' | 'no-path' };

// Legacy type for backward compatibility - to be removed
export type SessionListItem = string | Session;

interface StorageState {
    settings: Settings;
    settingsVersion: number | null;
    sessionModeConfig: SessionModeConfigDocument;
    sessionModeConfigVersion: number;
    sessionAppearance: SessionAppearanceDocument;
    sessionAppearanceVersion: number;
    // Whether the cloud copy has been read since launch: until then, pins are not known yet.
    sessionAppearanceLoaded: boolean;
    localSettings: LocalSettings;
    profile: Profile;
    sessions: Record<string, Session>;
    sessionCapabilities: Record<string, { capabilities: SessionCapabilities; version: number; updatedAt?: number }>;
    sessionsData: SessionListItem[] | null;  // Legacy - to be removed
    sessionListViewData: SessionListViewItem[] | null;
    sessionMessages: Record<string, SessionMessages>;
    sessionPendingMessages: Record<string, PendingMessage[]>;
    // Sessions with a scheduled (non-paused) pending message -> its earliest deliverAt. Kept apart
    // from sessionPendingMessages because the list needs it for sessions whose queue was never loaded.
    scheduledSessions: Record<string, number>;
    // Per-session input drafts. Single source of truth, mirrored to the `session-drafts`
    // MMKV key on every write. Deliberately NOT a field on Session — drafts must never
    // take part in session sync/merge/cache. See useDraft.
    drafts: Record<string, SessionDraft>;
    // Per-`AskUserQuestion` call drafts (ticked options + "Other" text), keyed
    // `sessionId -> CLI tool id`. Same reasoning as `drafts`: deliberately its own map, so the
    // row unmounting (virtualized list) or the whole list re-keying (message-syncing) can't
    // take an in-progress answer with it. Mirrored to the `ask-user-question-drafts-v1` MMKV key.
    askUserQuestionDrafts: AskUserQuestionDraftMap;
    // Per-session "message-list bootstrap (re)fetch is in flight" flag (transient, not persisted).
    // Set true while a focus/retry-triggered full reload (fetchMessagesV3 bootstrap) is loading,
    // cleared on success OR error. Drives the "refreshing" indicator in SessionView.
    sessionMessagesFetching: Record<string, boolean>;
    sessionGitStatus: Record<string, GitStatus | null>;
    machines: Record<string, Machine>;
    // Registered repositories per machine (loaded from UserKVStore)
    registeredRepos: Record<string, RegisteredRepo[]>;
    registeredReposVersions: Record<string, number>;  // KV versions for optimistic concurrency
    friends: Record<string, UserProfile>;  // All relationships (friends, pending, requested, etc.)
    users: Record<string, UserProfile | null>;  // Global user cache, null = 404/failed fetch
    feedItems: FeedItem[];  // Simple list of feed items
    feedHead: string | null;  // Newest cursor
    feedTail: string | null;  // Oldest cursor
    feedHasMore: boolean;
    feedLoaded: boolean;  // True after initial feed fetch
    friendsLoaded: boolean;  // True after initial friends fetch
    sharedSessions: Record<string, Session>;
    sharedSessionsLoaded: boolean;
    realtimeStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
    realtimeMode: 'idle' | 'speaking' | 'thinking';
    realtimeSessionId: string | null;
    microphoneMuted: boolean;
    socketStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
    orchestratorActivity: Record<string, Record<string, string[]>>;
    orchestratorTotalRunCount: Record<string, number>;
    scheduledTasks: DecryptedScheduledTask[];
    scheduledTasksLoaded: boolean;
    scheduledTaskTabs: ScheduledTaskTabsState;
    scheduledTasksSummary: ScheduledTasksSummary | null;
    scheduledTaskRunsByTaskId: Record<string, DecryptedScheduledTaskRun[]>;
    scheduledTaskRunsMetaByTaskId: Record<string, ScheduledTaskRunsPagination>;
    scheduledTaskLastViewedAt: Record<string, number>;
    socketLastConnectedAt: number | null;
    socketLastDisconnectedAt: number | null;
    isDataReady: boolean;
    nativeUpdateStatus: { available: boolean; updateUrl?: string } | null;
    // DooTask integration
    dootaskProfile: DooTaskProfile | null;
    dootaskTasks: DooTaskItem[];
    dootaskProjects: DooTaskProject[];
    /** First-page load with nothing cached to show. Silent revalidation keeps this false. */
    dootaskLoading: boolean;
    dootaskLoadingMore: boolean;
    dootaskError: string | null;
    dootaskFilters: DooTaskFilters;
    dootaskPager: DooTaskPager;
    dootaskUserCache: Record<number, string>;
    dootaskUserAvatars: Record<number, string | null>;
    dootaskUserDisabledAt: Record<number, string | null>;
    dootaskTaskDetailCache: Record<number, { task: DooTaskItem; content: string | null }>;
    dootaskProjectsFetchedAt: number | null;
    dootaskUserCacheFetchedAt: number | null;
    dootaskLastProjectId: number | null;
    dootaskLastColumnId: number | null;
    dootaskPriorities: DooTaskPriority[];
    dootaskPrioritiesFetchedAt: number | null;
    dootaskColumns: Record<number, DooTaskColumn[]>;
    dootaskColumnsFetchedAt: Record<number, number>;
    applySessions: (sessions: (Omit<Session, 'presence'> & { presence?: "online" | number })[]) => void;
    reconcileSessionThinkingStates: (
        thinkingSessionIds: ReadonlySet<string>,
        options?: { skipSessionIds?: ReadonlySet<string> }
    ) => void;
    applySessionCapabilities: (sessionId: string, capabilities: SessionCapabilities, version: number, updatedAt?: number) => void;
    applyMachines: (machines: Machine[], replace?: boolean) => void;
    applyLoaded: () => void;
    applyReady: () => void;
    applyMessages: (sessionId: string, messages: NormalizedMessage[]) => { changed: string[], hasReadyEvent: boolean };
    replaceSessionMessages: (sessionId: string, messages: NormalizedMessage[], pagination: { oldestSeq: number | null; hasMore: boolean; folds?: DecryptedSessionFold[] }) => void;
    applyMessagesLoaded: (sessionId: string) => void;
    setSessionPagination: (sessionId: string, oldestSeq: number | null, hasMore: boolean) => void;
    upsertSessionFolds: (sessionId: string, folds: DecryptedSessionFold[]) => void;
    setSessionFoldLoadState: (sessionId: string, foldId: string, status: FoldLoadStatus, error?: string | null) => void;
    clearSessionMessages: (sessionId: string) => void;
    evictInactiveSessionMessages: (keepSessionIds: ReadonlyArray<string>, maxEntries?: number) => string[];
    setSessionMessageSyncing: (sessionId: string, syncing: boolean) => void;
    setMessageDeliveryError: (sessionId: string, messageId: string, localId: string | null, error: string | null) => void;
    applyPendingMessages: (sessionId: string, messages: PendingMessage[]) => void;
    upsertPendingMessage: (sessionId: string, message: PendingMessage) => void;
    removePendingMessage: (sessionId: string, pendingId: string) => void;
    applyScheduledSessions: (sessions: { sessionId: string; nextDeliverAt: number }[]) => void;
    applySettings: (settings: Settings, version: number) => void;
    applySettingsLocal: (settings: Partial<Settings>) => void;
    applySessionModeConfigFromCloud: (doc: SessionModeConfigDocument, version: number) => void;
    applySessionModeConfigPatchLocal: (patch: SessionModeConfigPatch) => void;
    applySessionAppearanceFromCloud: (doc: SessionAppearanceDocument, version: number) => void;
    applySessionAppearancePatchLocal: (patch: SessionAppearancePatch) => void;
    applyLocalSettings: (settings: Partial<LocalSettings>) => void;
    applyProfile: (profile: Profile) => void;
    applyGitStatus: (sessionId: string, status: GitStatus | null) => void;
    applyNativeUpdateStatus: (status: { available: boolean; updateUrl?: string } | null) => void;
    isMutableToolCall: (sessionId: string, callId: string) => boolean;
    setRealtimeStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => void;
    setRealtimeMode: (mode: 'idle' | 'speaking' | 'thinking', immediate?: boolean) => void;
    setRealtimeSessionId: (sessionId: string | null) => void;
    clearRealtimeModeDebounce: () => void;
    setMicrophoneMuted: (muted: boolean) => void;
    setSocketStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => void;
    setOrchestratorActivity: (controllerSessionId: string, activity: Record<string, string[]>, totalRunCount?: number) => void;
    setOrchestratorActivityBatch: (activity: Record<string, Record<string, string[]>>, totalRunCounts?: Record<string, number>) => void;
    setScheduledTasks: (tasks: DecryptedScheduledTask[]) => void;
    setScheduledTasksSummary: (summary: ScheduledTasksSummary) => void;
    setScheduledTaskTabPage: (tab: ScheduledTaskListBucket, page: ScheduledTasksPage, options?: { preserveOlder?: boolean }) => void;
    appendScheduledTaskTabPage: (tab: ScheduledTaskListBucket, page: ScheduledTasksPage) => void;
    mergeScheduledTasksCache: (tasks: DecryptedScheduledTask[]) => void;
    upsertScheduledTask: (task: DecryptedScheduledTask) => void;
    removeScheduledTask: (taskId: string) => void;
    setScheduledTaskRuns: (taskId: string, runs: DecryptedScheduledTaskRun[], meta?: ScheduledTaskRunsPagination) => void;
    mergeScheduledTaskRunsHead: (taskId: string, runs: DecryptedScheduledTaskRun[], meta: ScheduledTaskRunsPagination) => void;
    appendScheduledTaskRuns: (taskId: string, page: ScheduledTaskRunsPage) => void;
    prependScheduledTaskRun: (taskId: string, run: DecryptedScheduledTaskRun) => void;
    markScheduledTaskViewed: (taskId: string, viewedAt?: number) => void;
    markScheduledTasksViewed: (taskIds: readonly string[], viewedAt?: number, options?: { dismissAll?: boolean }) => void;
    applyScheduledTaskViewed: (taskId: string, lastViewedAt: string) => void;
    applyScheduledTasksViewed: (updates: ReadonlyArray<{ taskId: string; lastViewedAt: string }>) => void;
    getActiveSessions: () => Session[];
    applyCachedSessions: (sessions: Record<string, Session>, sharedSessions: Record<string, Session>) => void;
    setDraft: (sessionId: string, draft: SessionDraft | null) => void;
    setAskUserQuestionDraft: (sessionId: string, toolKey: string, draft: AskUserQuestionDraft | null) => void;
    updateSessionActivity: (sessionId: string, active: boolean) => void;
    setAwaitingResponse: (sessionId: string, value: number | null) => void;
    setSessionMessagesFetching: (sessionId: string, fetching: boolean) => void;
    setSessionUpgrading: (sessionId: string, upgrading: boolean) => void;
    setSessionFastMode: (sessionId: string, fastMode: boolean) => void;
    updateSessionPermissionMode: (sessionId: string, mode: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'read-only' | 'on-failure' | 'full-auto' | 'auto_edit' | 'yolo') => void;
    updateSessionModelMode: (sessionId: string, mode: string) => void;
    deleteSession: (sessionId: string) => void;
    deleteSessions: (sessionIds: string[]) => void;
    // Project management methods
    getProjects: () => import('./projectManager').Project[];
    getProject: (projectId: string) => import('./projectManager').Project | null;
    getProjectForSession: (sessionId: string) => import('./projectManager').Project | null;
    getProjectSessions: (projectId: string) => string[];
    // Project git status methods
    getProjectGitStatus: (projectId: string) => import('./storageTypes').GitStatus | null;
    getProjectGitStatusByKey: (machineId: string, path: string) => import('./storageTypes').GitStatus | null;
    getSessionProjectGitStatus: (sessionId: string) => import('./storageTypes').GitStatus | null;
    updateSessionProjectGitStatus: (sessionId: string, status: import('./storageTypes').GitStatus | null) => void;
    // Friend management methods
    applyFriends: (friends: UserProfile[]) => void;
    getFriend: (userId: string) => UserProfile | undefined;
    getAcceptedFriends: () => UserProfile[];
    // Shared sessions methods
    applySharedSessions: (sessions: Session[]) => void;
    addSharedSession: (session: Session) => void;
    updateSharedSessionAccessLevel: (sessionId: string, accessLevel: 'view' | 'edit' | 'admin') => void;
    updateSharedSessionActivity: (sessionId: string, active: boolean, activeAt: number, thinking: boolean, hibernated?: boolean, hibernatedAt?: number | null) => void;
    removeSharedSession: (sessionId: string) => void;
    // User cache methods
    applyUsers: (users: Record<string, UserProfile | null>) => void;
    getUser: (userId: string) => UserProfile | null | undefined;
    assumeUsers: (userIds: string[]) => Promise<void>;
    // Feed methods
    applyFeedItems: (items: FeedItem[], hasMore?: boolean) => void;
    replaceFeedItems: (items: FeedItem[], hasMore?: boolean) => void;
    removeFeedItem: (itemId: string) => void;
    markFeedItemRead: (itemId: string) => void;
    markFeedItemUnread: (itemId: string) => void;
    updateFeedItemMeta: (itemId: string, meta: Record<string, unknown> | null) => void;
    markAllNoticesRead: () => void;
    removeReadNotices: () => void;
    clearFeed: () => void;
    // DooTask methods
    setDootaskProfile: (profile: DooTaskProfile | null) => void;
    fetchDootaskProjects: () => Promise<void>;
    fetchDootaskTasks: (opts?: { refresh?: boolean; loadMore?: boolean }) => Promise<void>;
    setDootaskFilter: (filters: Partial<DooTaskFilters>) => void;
    setDootaskLastSelection: (projectId: number, columnId: number) => void;
    refreshDootaskProjects: () => Promise<void>;
    fetchDootaskPriorities: () => Promise<void>;
    fetchDootaskColumns: (projectId: number) => Promise<void>;
    fetchDootaskUsers: (userIds: number[]) => Promise<Record<number, string>>;
    updateDootaskTask: (taskId: number, updates: Partial<DooTaskItem>) => void;
    clearDootaskData: () => void;
    // Registered repos methods
    setRegisteredRepos: (machineId: string, repos: RegisteredRepo[], version: number) => void;
}

// Cached inactive date-grouped items and shared items for `buildSessionListViewData`:
// Active sessions update frequently (every 1-2s during background AI runs) while hundreds of
// archived/inactive sessions rarely change. Reusing the date-grouped suffix avoids sorting and
// allocating hundreds of Date strings on every active-session tick.
let cachedInactiveSessions: Session[] | null = null;
let cachedInactiveDayKey = -1;
let cachedInactiveItems: SessionListViewItem[] = [];
let cachedSharedSessionsRef: Record<string, Session> | undefined = undefined;
let cachedSharedItems: SessionListViewItem[] = [];

function sameSessionArray(a: Session[] | null, b: Session[]): boolean {
    if (!a || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

// Helper function to build unified list view data from sessions and machines
function buildSessionListViewData(
    sessions: Record<string, Session>,
    sharedSessions?: Record<string, Session>
): SessionListViewItem[] {
    // Every session change that can move the order rebuilds this list, so refresh the shared order here
    updateSessionDisplayOrder([...Object.values(sessions), ...Object.values(sharedSessions ?? {})]);

    // Separate active and inactive sessions
    const activeSessions: Session[] = [];
    const inactiveSessions: Session[] = [];

    for (const session of Object.values(sessions)) {
        if (isSessionActive(session)) {
            activeSessions.push(session);
        } else {
            inactiveSessions.push(session);
        }
    }

    // Sort active sessions by last message time (newest first)
    activeSessions.sort(compareSessionsByLastMessage);

    // Build unified list view data
    const listData: SessionListViewItem[] = [];

    // Add active sessions as a single item at the top (if any)
    if (activeSessions.length > 0) {
        listData.push({ type: 'active-sessions', sessions: activeSessions });
    }

    // Group inactive sessions by date (reused when the inactive set and calendar day did not change)
    const now = new Date();
    const todayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (!sameSessionArray(cachedInactiveSessions, inactiveSessions) || cachedInactiveDayKey !== todayMs) {
        const sortedInactive = [...inactiveSessions].sort(compareSessionsByLastMessage);
        const yesterdayMs = todayMs - 24 * 60 * 60 * 1000;
        const inactiveItems: SessionListViewItem[] = [];

        let currentDateGroup: Session[] = [];
        let currentDateKey = -1;

        const flushDateGroup = () => {
            if (currentDateGroup.length === 0 || currentDateKey < 0) return;
            let headerTitle: string;
            if (currentDateKey === todayMs) {
                headerTitle = 'Today';
            } else if (currentDateKey === yesterdayMs) {
                headerTitle = 'Yesterday';
            } else {
                const diffDays = Math.floor((todayMs - currentDateKey) / (1000 * 60 * 60 * 24));
                headerTitle = `${diffDays} days ago`;
            }
            inactiveItems.push({ type: 'header', title: headerTitle });
            for (const sess of currentDateGroup) {
                inactiveItems.push({ type: 'session', session: sess });
            }
        };

        for (const session of sortedInactive) {
            const sessionDate = new Date(sessionLastMessageAt(session));
            const dayKey = new Date(sessionDate.getFullYear(), sessionDate.getMonth(), sessionDate.getDate()).getTime();
            if (currentDateKey !== dayKey) {
                flushDateGroup();
                currentDateKey = dayKey;
                currentDateGroup = [session];
            } else {
                currentDateGroup.push(session);
            }
        }
        flushDateGroup();

        cachedInactiveSessions = inactiveSessions;
        cachedInactiveDayKey = todayMs;
        cachedInactiveItems = inactiveItems;
    }

    for (let i = 0; i < cachedInactiveItems.length; i++) {
        listData.push(cachedInactiveItems[i]);
    }

    // Append shared sessions at the end (cached by map reference)
    if (sharedSessions !== cachedSharedSessionsRef) {
        cachedSharedSessionsRef = sharedSessions;
        const sharedList = Object.values(sharedSessions ?? {});
        if (sharedList.length > 0) {
            sharedList.sort(compareSessionsByLastMessage);
            const nextShared: SessionListViewItem[] = [{ type: 'header', title: 'Shared with me' }];
            for (const session of sharedList) {
                nextShared.push({ type: 'session', session });
            }
            cachedSharedItems = nextShared;
        } else {
            cachedSharedItems = [];
        }
    }

    for (let i = 0; i < cachedSharedItems.length; i++) {
        listData.push(cachedSharedItems[i]);
    }

    return listData;
}

function hasReferenceMapChanges<T>(prev: Record<string, T>, next: Record<string, T>): boolean {
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    if (prevKeys.length !== nextKeys.length) {
        return true;
    }
    for (const key of prevKeys) {
        if (prev[key] !== next[key]) {
            return true;
        }
    }
    return false;
}

const DOOTASK_DEFAULT_FILTERS: DooTaskFilters = { status: 'uncompleted' };
const DOOTASK_DEFAULT_PAGER: DooTaskPager = { page: 1, pagesize: 20, total: 0, hasMore: false };

// First page of each task-list filter combination, shown instantly while the
// list revalidates in the background.
const dootaskTasksCache = createPersistedLruCache<DooTaskTasksCacheEntry>({
    maxSize: DOOTASK_TASKS_CACHE_MAX_SIZE,
    maxAgeMs: DOOTASK_TASKS_CACHE_MAX_AGE_MS,
    maxSerializedChars: 128 * 1024,
    storage: dootaskTasksCacheStorage(),
    onHydrated: () => {
        const state = storage.getState();
        if (!state.dootaskProfile || state.dootaskTasks.length > 0) return;
        const cached = readDootaskTasksCache(state.dootaskProfile, state.dootaskFilters);
        if (!cached) return;
        storage.setState((current) => {
            if (!current.dootaskProfile || current.dootaskTasks.length > 0) return current;
            if (!sameDootaskFilters(current.dootaskFilters, state.dootaskFilters)) return current;
            return { dootaskTasks: cached.tasks, dootaskPager: cached.pager };
        });
    },
});
// Bumped by every first-page request so older responses cannot overwrite newer ones.
let dootaskTasksRequestSeq = 0;

function readDootaskTasksCache(profile: DooTaskProfile | null, filters: DooTaskFilters): DooTaskTasksCacheEntry | undefined {
    const key = dootaskTasksCacheKey(profile, filters);
    return key ? dootaskTasksCache.get(key) : undefined;
}

function sameDootaskFilters(a: DooTaskFilters, b: DooTaskFilters): boolean {
    return a.projectId === b.projectId
        && a.status === b.status
        && (a.search?.trim() || undefined) === (b.search?.trim() || undefined)
        && a.time === b.time
        && a.role === b.role;
}

// Insertion-ordered LRU tracker for in-memory `sessionMessages` so switching across dozens
// of sessions over hours in Web/Safari (or mobile) never causes unbounded memory or reducer churn.
const sessionMessagesAccessOrder = new Set<string>();
function touchSessionMessagesAccess(sessionId: string) {
    sessionMessagesAccessOrder.delete(sessionId);
    sessionMessagesAccessOrder.add(sessionId);
}
function deleteSessionMessagesAccess(sessionId: string) {
    sessionMessagesAccessOrder.delete(sessionId);
}

export const storage = create<StorageState>()((set, get) => {
    let { settings, version } = loadSettings();
    let localSettings = loadLocalSettings();
    let profile = loadProfile();
    const _cachedProjects = loadDooTaskProjects();
    const _cachedUsers = loadDooTaskUserCache();
    const _cachedPriorities = loadDooTaskPriorities();
    const _cachedColumns = loadDooTaskColumns();
    const _dootaskProfile = loadDooTaskProfile();
    const _cachedTasks = readDootaskTasksCache(_dootaskProfile, DOOTASK_DEFAULT_FILTERS);
    const cachedRepos = loadRegisteredReposLocal();
    return {
        settings,
        settingsVersion: version,
        sessionModeConfig: createEmptySessionModeConfig(),
        sessionModeConfigVersion: -1,
        sessionAppearance: createEmptySessionAppearance(),
        sessionAppearanceVersion: -1,
        sessionAppearanceLoaded: false,
        localSettings,
        profile,
        sessions: {},
        sessionCapabilities: {},
        machines: {},
        registeredRepos: cachedRepos.repos as Record<string, RegisteredRepo[]>,
        registeredReposVersions: cachedRepos.versions,
        friends: {},  // Initialize relationships cache
        users: {},  // Initialize global user cache
        feedItems: [],  // Initialize feed items list
        feedHead: null,
        feedTail: null,
        feedHasMore: false,
        feedLoaded: false,  // Initialize as false
        friendsLoaded: false,  // Initialize as false
        sharedSessions: {},
        sharedSessionsLoaded: false,
        sessionsData: null,  // Legacy - to be removed
        sessionListViewData: null,
        sessionMessages: {},
        sessionPendingMessages: {},
        scheduledSessions: {},
        drafts: loadSessionDrafts(),
        askUserQuestionDrafts: loadAskUserQuestionDrafts(),
        sessionMessagesFetching: {},
        sessionGitStatus: {},
        realtimeStatus: 'disconnected',
        realtimeMode: 'idle',
        realtimeSessionId: null,
        microphoneMuted: false,
        socketStatus: 'disconnected',
        orchestratorActivity: {},
        orchestratorTotalRunCount: {},
        scheduledTasks: [],
        scheduledTasksLoaded: false,
        scheduledTaskTabs: createInitialScheduledTaskTabs(),
        scheduledTasksSummary: null,
        scheduledTaskRunsByTaskId: {},
        scheduledTaskRunsMetaByTaskId: {},
        scheduledTaskLastViewedAt: loadScheduledTaskLastViewedAt(),
        socketLastConnectedAt: null,
        socketLastDisconnectedAt: null,
        isDataReady: false,
        nativeUpdateStatus: null,
        // DooTask integration
        dootaskProfile: _dootaskProfile,
        dootaskTasks: _cachedTasks?.tasks ?? [],
        dootaskProjects: _cachedProjects.projects,
        dootaskLoading: false,
        dootaskLoadingMore: false,
        dootaskError: null,
        dootaskFilters: DOOTASK_DEFAULT_FILTERS,
        dootaskPager: _cachedTasks?.pager ?? DOOTASK_DEFAULT_PAGER,
        dootaskUserCache: _cachedUsers.cache,
        dootaskUserAvatars: _cachedUsers.avatars,
        dootaskUserDisabledAt: _cachedUsers.disabledAt,
        dootaskTaskDetailCache: {},
        dootaskProjectsFetchedAt: _cachedProjects.fetchedAt,
        dootaskUserCacheFetchedAt: _cachedUsers.fetchedAt,
        dootaskLastProjectId: null,
        dootaskLastColumnId: null,
        dootaskPriorities: _cachedPriorities.priorities as DooTaskPriority[],
        dootaskPrioritiesFetchedAt: _cachedPriorities.fetchedAt,
        dootaskColumns: _cachedColumns.columns as Record<number, DooTaskColumn[]>,
        dootaskColumnsFetchedAt: _cachedColumns.fetchedAt,
        isMutableToolCall: (sessionId: string, callId: string) => {
            const sessionMessages = get().sessionMessages[sessionId];
            if (!sessionMessages) {
                return true;
            }
            const toolCall = sessionMessages.reducerState.toolIdToMessageId.get(callId);
            if (!toolCall) {
                return true;
            }
            const toolCallMessage = sessionMessages.messagesMap[toolCall];
            if (!toolCallMessage || toolCallMessage.kind !== 'tool-call') {
                return true;
            }
            return toolCallMessage.tool?.name ? isMutableTool(toolCallMessage.tool?.name) : true;
        },
        getActiveSessions: () => {
            const state = get();
            return Object.values(state.sessions).filter(s => s.active);
        },
        applyCachedSessions: (sessions, sharedSessions) => set((state) => {
            // Drafts live in their own `drafts` map (loaded at store init), never on the
            // Session object — so cache hydration does not touch them.
            const normalizedSessions = Object.fromEntries(
                Object.entries(sessions).map(([id, session]) => [
                    id,
                    {
                        ...session,
                        presence: resolveSessionOnlineState(session),
                        thinking: false,
                        thinkingAt: 0,
                        messageSyncing: false,
                    }
                ])
            );
            const normalizedSharedSessions = Object.fromEntries(
                Object.entries(sharedSessions).map(([id, session]) => [
                    id,
                    {
                        ...session,
                        presence: resolveSessionOnlineState(session),
                        thinking: false,
                        thinkingAt: 0,
                        messageSyncing: false,
                    }
                ])
            );

            const machineMetadataMap = new Map<string, any>();
            Object.values(state.machines).forEach(machine => {
                if (machine.metadata) {
                    machineMetadataMap.set(machine.id, machine.metadata);
                }
            });
            projectManager.updateSessions(
                [...Object.values(normalizedSessions), ...Object.values(normalizedSharedSessions)],
                machineMetadataMap
            );

            return {
                ...state,
                sessions: normalizedSessions as Record<string, Session>,
                sharedSessions: normalizedSharedSessions as Record<string, Session>,
                sharedSessionsLoaded: Object.keys(normalizedSharedSessions).length > 0 || state.sharedSessionsLoaded,
                sessionListViewData: buildSessionListViewData(
                    normalizedSessions as Record<string, Session>,
                    normalizedSharedSessions as Record<string, Session>
                ),
                isDataReady: true,
            };
        }),
        applySessionCapabilities: (sessionId, capabilities, version, updatedAt) => set((state) => {
            const existing = state.sessionCapabilities[sessionId];
            if (existing && existing.version >= version) {
                return state;
            }
            return {
                ...state,
                sessionCapabilities: {
                    ...state.sessionCapabilities,
                    [sessionId]: { capabilities, version, updatedAt },
                }
            };
        }),
        applySessions: (sessions: (Omit<Session, 'presence'> & { presence?: "online" | number })[]) => set((state) => {
            // Merge new sessions with existing ones
            const mergedSessions: Record<string, Session> = { ...state.sessions };

            // Update sessions with calculated presence using centralized resolver
            sessions.forEach(session => {
                // Use centralized resolver for consistent state management
                const presence = resolveSessionOnlineState(session);

                // Get existing session for version comparison
                const existing = state.sessions[session.id];

                // Only update metadata/agentState if new version is higher or equal
                // This prevents out-of-order updates from overwriting newer data
                const useExistingMetadata = existing &&
                    existing.metadataVersion >= session.metadataVersion;
                const useExistingAgentState = existing &&
                    existing.agentStateVersion >= session.agentStateVersion;

                const existingMessageSyncing = existing?.messageSyncing;
                const cloudSessionMode = getSessionModeForSession(state.sessionModeConfig, session.id);

                // If this session has a pending optimistic archive, preserve local active: false
                // to prevent stale server heartbeats from reverting the archive.
                // Clear the flag once the server confirms active: false.
                const isPendingArchive = pendingArchiveSessionIds.has(session.id);
                if (isPendingArchive && !session.active) {
                    pendingArchiveSessionIds.delete(session.id);
                }
                const resolvedActive = (isPendingArchive && existing && !existing.active && session.active)
                    ? false
                    : session.active;
                const isPreservingArchive = resolvedActive !== session.active;
                // An archived session is never online, even if a late server heartbeat says active.
                // Resuming writes lifecycleState: 'running', which lifts this again.
                const mergedMetadata = useExistingMetadata ? existing.metadata : session.metadata;
                const resolvedSubsessionStatus = session.subsessionStatus !== undefined
                    ? session.subsessionStatus
                    : existing?.subsessionStatus;
                const isArchived = mergedMetadata?.lifecycleState === 'archived'
                    || resolvedSubsessionStatus === 'archived';
                const finalActive = resolvedActive && !isArchived;
                const resolvedPresence = isPreservingArchive
                    ? resolveSessionOnlineState({ active: false, activeAt: existing!.activeAt })
                    : isArchived
                        ? resolveSessionOnlineState({ active: false, activeAt: session.activeAt })
                        : presence;

                // Keep the more recent thinking state so stale fetchSessions
                // data doesn't overwrite a fresh ephemeral activity update.
                // Offline or hibernated sessions can never remain thinking.
                const isHibernated = !isArchived && Boolean(session.hibernated);
                const { thinking: mergedThinking, thinkingAt: mergedThinkingAt } = mergeThinkingState(
                    existing,
                    session,
                    finalActive && !isHibernated,
                );
                // Preserve the local optimistic "awaiting response" marker across routine
                // session refreshes, but drop it once a real signal arrives: the CLI is now
                // thinking, or the session went offline.
                const mergedAwaitingResponseSince = (mergedThinking || finalActive === false)
                    ? null
                    : (existing?.awaitingResponseSince ?? null);

                const resolvedModes = resolveEffectiveSessionModes({
                    cloudMode: cloudSessionMode,
                    existingPermissionMode: existing?.permissionMode,
                    existingModelMode: existing?.modelMode,
                    existingMetadata: existing?.metadata,
                    incomingPermissionMode: session.permissionMode,
                    incomingModelMode: session.modelMode,
                    mergedMetadata,
                    hasExistingSession: Boolean(existing),
                });

                const mergedSession: Session = {
                    ...session,
                    // Preserve optimistic archive state
                    active: finalActive,
                    activeAt: isPreservingArchive ? existing!.activeAt : session.activeAt,
                    ...(isArchived ? { hibernated: false, hibernatedAt: null } : {}),
                    // A fetch that raced a live new-message update must not roll the time back
                    lastMessageAt: Math.max(existing?.lastMessageAt ?? 0, session.lastMessageAt ?? 0) || null,
                    // Use existing metadata/agentState if their versions are higher
                    metadata: mergedMetadata,
                    metadataVersion: useExistingMetadata ? existing.metadataVersion : session.metadataVersion,
                    agentState: useExistingAgentState ? existing.agentState : session.agentState,
                    agentStateVersion: useExistingAgentState ? existing.agentStateVersion : session.agentStateVersion,
                    thinking: mergedThinking,
                    thinkingAt: mergedThinkingAt,
                    awaitingResponseSince: mergedAwaitingResponseSince,
                    presence: resolvedPresence,
                    permissionMode: resolvedModes.permissionMode,
                    modelMode: resolvedModes.modelMode,
                    fastMode: cloudSessionMode?.fastMode ?? existing?.fastMode ?? session.fastMode,
                    messageSyncing: existingMessageSyncing ?? session.messageSyncing
                };

                // Keep object identity stable when nothing changed to avoid no-op render loops.
                mergedSessions[session.id] = existing && areSessionsShallowEqual(existing, mergedSession)
                    ? existing
                    : mergedSession;

                // A reuse-mode scheduled task or a peer/parent CLI command updated metadata.permissionMode
                // or metadata.modelMode on a known session; adopt it into cloud session mode config so
                // the app input bar and subsequent user messages stay aligned with what the CLI is running.
                const previousScheduledRunId = existing?.metadata?.scheduledTask?.runId;
                const scheduledTask = mergedMetadata?.scheduledTask;
                const scheduledRunChanged = Boolean(
                    previousScheduledRunId && scheduledTask && scheduledTask.runId !== previousScheduledRunId
                    && (scheduledTask.permissionMode || scheduledTask.modelMode)
                );
                if (scheduledRunChanged) {
                    queueMicrotask(() => sync.queueSessionModeConfigUpdate({
                        sessionId: session.id,
                        agentType: resolveSessionModeAgentType(mergedMetadata),
                        permissionMode: (scheduledTask!.permissionMode ?? mergedSession.permissionMode ?? 'default') as PermissionMode,
                        modelMode: scheduledTask!.modelMode ?? mergedSession.modelMode ?? 'default',
                        fastMode: mergedSession.fastMode,
                        includeSessionEntry: true,
                        includeLastUsed: false,
                    }));
                } else if (resolvedModes.shouldSyncCliModeToCloud) {
                    queueMicrotask(() => sync.queueSessionModeConfigUpdate({
                        sessionId: session.id,
                        agentType: resolveSessionModeAgentType(mergedMetadata),
                        permissionMode: (mergedSession.permissionMode ?? 'default') as PermissionMode,
                        modelMode: mergedSession.modelMode ?? 'default',
                        fastMode: mergedSession.fastMode,
                        includeSessionEntry: true,
                        includeLastUsed: false,
                    }));
                }
            });

            // Process AgentState updates for sessions that already have messages loaded
            const updatedSessionMessages = { ...state.sessionMessages };

            sessions.forEach(session => {
                const oldSession = state.sessions[session.id];
                const newSession = mergedSessions[session.id];

                // Check if sessionMessages exists AND agentStateVersion is newer
                const existingSessionMessages = updatedSessionMessages[session.id];
                if (existingSessionMessages && newSession.agentState &&
                    (!oldSession || newSession.agentStateVersion > (oldSession.agentStateVersion || 0))) {

                    // Check for NEW permission requests before processing
                    const currentRealtimeSessionId = getCurrentRealtimeSessionId();
                    const voiceSession = getVoiceSession();
                    const oldRequests = oldSession?.agentState?.requests || {};
                    const newRequests = newSession.agentState?.requests || {};

                    for (const [requestId, request] of Object.entries(newRequests)) {
                        if (!oldRequests[requestId]) {
                            emitDesktopPermissionRequest({
                                sessionId: session.id,
                                requestId,
                                toolName: request.tool,
                            });
                        }
                    }

                    // console.log('[REALTIME DEBUG] Permission check:', {
                    //     currentRealtimeSessionId,
                    //     sessionId: session.id,
                    //     match: currentRealtimeSessionId === session.id,
                    //     hasVoiceSession: !!voiceSession,
                    //     oldRequests: Object.keys(oldSession?.agentState?.requests || {}),
                    //     newRequests: Object.keys(newSession.agentState?.requests || {})
                    // });

                    if (currentRealtimeSessionId === session.id && voiceSession) {
                        // Find NEW permission requests only
                        for (const [requestId, request] of Object.entries(newRequests)) {
                            if (!oldRequests[requestId]) {
                                // This is a NEW permission request
                                const toolName = request.tool;
                                // console.log('[REALTIME DEBUG] Sending permission notification for:', toolName);
                                voiceSession.sendTextMessage(
                                    `Claude is requesting permission to use the ${toolName} tool`
                                );
                            }
                        }
                    }

                    // Process new AgentState through reducer
                    const reducerResult = reducer(existingSessionMessages.reducerState, [], newSession.agentState);
                    const processedMessages = reducerResult.messages;

                    // Only rebuild messagesMap/messagesArray when the reducer actually produced
                    // or updated messages; otherwise reducerState was already updated in-place
                    // and avoiding a full O(M log M) clone+sort prevents background churn.
                    if (processedMessages.length > 0) {
                        const mergedMessagesMap: Record<string, Message> = {};
                        processedMessages.forEach(message => {
                            mergedMessagesMap[message.id] = message;
                        });
                        for (const id in existingSessionMessages.messagesMap) {
                            if (!(id in mergedMessagesMap)) {
                                mergedMessagesMap[id] = existingSessionMessages.messagesMap[id];
                            }
                        }

                        const messagesArray = Object.values(mergedMessagesMap)
                            .sort((a, b) => b.createdAt - a.createdAt || (b.seq ?? 0) - (a.seq ?? 0));

                        updatedSessionMessages[session.id] = {
                            messages: messagesArray,
                            messagesMap: mergedMessagesMap,
                            folds: existingSessionMessages.folds ?? {},
                            reducerState: existingSessionMessages.reducerState, // The reducer modifies state in-place, so this has the updates
                            isLoaded: existingSessionMessages.isLoaded,
                            oldestSeq: existingSessionMessages.oldestSeq,
                            hasMore: existingSessionMessages.hasMore,
                            fetchVersion: existingSessionMessages.fetchVersion,
                            windowGeneration: existingSessionMessages.windowGeneration,
                        };
                    }

                    // IMPORTANT: Copy latestUsage from reducerState to Session for immediate availability
                    if (existingSessionMessages.reducerState.latestUsage) {
                        const nextSessionWithUsage: Session = {
                            ...newSession,
                            latestUsage: { ...existingSessionMessages.reducerState.latestUsage }
                        };
                        mergedSessions[session.id] = areSessionsShallowEqual(newSession, nextSessionWithUsage)
                            ? newSession
                            : nextSessionWithUsage;
                    }
                }
            });
            const hasSessionChanges = hasReferenceMapChanges(state.sessions, mergedSessions);
            const hasSessionMessageChanges = hasReferenceMapChanges(state.sessionMessages, updatedSessionMessages);

            if (!hasSessionChanges && !hasSessionMessageChanges) {
                return state;
            }

            let sessionListViewData: SessionListViewItem[] | null = state.sessionListViewData;
            if (hasSessionChanges) {
                sessionListViewData = buildSessionListViewData(mergedSessions, state.sharedSessions);

                // Incrementally sync only sessions whose project assignment (machineId/path)
                // changed or that are newly added, avoiding an O(N) full-store rebuild + Set/Map
                // allocations in `projectManager.updateSessions` on every websocket tick.
                for (let i = 0; i < sessions.length; i++) {
                    const id = sessions[i].id;
                    const oldSession = state.sessions[id];
                    const nextSession = mergedSessions[id];
                    if (!nextSession) continue;
                    const oldMachineId = oldSession?.metadata?.machineId;
                    const nextMachineId = nextSession.metadata?.machineId;
                    const oldPath = oldSession?.metadata?.path;
                    const nextPath = nextSession.metadata?.path;
                    if (!oldSession || oldMachineId !== nextMachineId || oldPath !== nextPath) {
                        if (nextMachineId && nextPath) {
                            projectManager.addSession(nextSession, state.machines[nextMachineId]?.metadata);
                        } else if (oldSession) {
                            projectManager.removeSession(id);
                        }
                    }
                }
            }

            return {
                ...state,
                sessions: hasSessionChanges ? mergedSessions : state.sessions,
                sessionListViewData: hasSessionChanges ? sessionListViewData : state.sessionListViewData,
                sessionMessages: hasSessionMessageChanges ? updatedSessionMessages : state.sessionMessages
            };
        }),
        reconcileSessionThinkingStates: (thinkingSessionIds, options) => set((state) => {
            const reconciled = reconcileThinkingStatesSnapshot(state.sessions, thinkingSessionIds, options);
            if (!reconciled.changed) {
                return state;
            }
            return {
                ...state,
                sessions: reconciled.sessions,
                sessionListViewData: buildSessionListViewData(reconciled.sessions, state.sharedSessions),
            };
        }),
        applyLoaded: () => set((state) => {
            const result = {
                ...state,
                sessionsData: []
            };
            return result;
        }),
        applyReady: () => set((state) => ({
            ...state,
            isDataReady: true
        })),
        applyMessages: (sessionId: string, messages: NormalizedMessage[]) => {
            let changed = new Set<string>();
            let hasReadyEvent = false;
            set((state) => {

                // Resolve session messages state
                const existingSession = state.sessionMessages[sessionId] || {
                    messages: [],
                    messagesMap: {},
                    folds: {},
                    reducerState: createReducer(),
                    isLoaded: false,
                    oldestSeq: null,
                    hasMore: false,
                    fetchVersion: 0,
                    windowGeneration: 0,
                };

                // Get the session's agentState if available (also check shared sessions)
                const session = state.sessions[sessionId];
                const agentState = session?.agentState ?? state.sharedSessions[sessionId]?.agentState;

                // Messages are already normalized, no need to process them again
                const normalizedMessages = messages;

                // Run reducer with agentState
                const reducerResult = reducer(existingSession.reducerState, normalizedMessages, agentState);
                const processedMessages = reducerResult.messages;
                for (let message of processedMessages) {
                    changed.add(message.id);
                }
                if (reducerResult.hasReadyEvent) {
                    hasReadyEvent = true;
                }

                // Merge messages — put new/updated messages first so that
                // Object.values() naturally reflects newest-first order
                // (matches the descending sort, provides correct stable-sort
                // tiebreak for same-createdAt messages)
                const dedupRemovals = new Set<string>();
                processedMessages.forEach(message => {
                    const localId = 'localId' in message ? message.localId : null;
                    if (localId && message.id !== localId && existingSession.messagesMap[localId]) {
                        dedupRemovals.add(localId);
                    }
                });
                const mergedMessagesMap: Record<string, Message> = {};
                processedMessages.forEach(message => {
                    mergedMessagesMap[message.id] = message;
                });
                for (const id in existingSession.messagesMap) {
                    if (!(id in mergedMessagesMap) && !dedupRemovals.has(id)) {
                        mergedMessagesMap[id] = existingSession.messagesMap[id];
                    }
                }

                // Convert to array and sort by createdAt, using seq as tiebreaker
                // for messages with identical timestamps (common in rapid agent output)
                const messagesArray = Object.values(mergedMessagesMap)
                    .sort((a, b) => b.createdAt - a.createdAt || (b.seq ?? 0) - (a.seq ?? 0));

                // Update session with latestUsage only when its values actually changed.
                // Unconditionally cloning `state.sessions` on every message batch invalidates every
                // `state.sessions` subscriber across the app even when usage is unchanged.
                let updatedSessions = state.sessions;
                const nextUsage = existingSession.reducerState.latestUsage;
                const prevUsage = session?.latestUsage;
                const usageChanged = Boolean(nextUsage && session) && (
                    !prevUsage
                    || prevUsage.timestamp !== nextUsage!.timestamp
                    || prevUsage.contextSize !== nextUsage!.contextSize
                    || prevUsage.inputTokens !== nextUsage!.inputTokens
                    || prevUsage.outputTokens !== nextUsage!.outputTokens
                    || prevUsage.cacheCreation !== nextUsage!.cacheCreation
                    || prevUsage.cacheRead !== nextUsage!.cacheRead
                    || prevUsage.contextWindowSize !== nextUsage!.contextWindowSize
                );

                if (usageChanged && session && nextUsage) {
                    updatedSessions = {
                        ...state.sessions,
                        [sessionId]: {
                            ...session,
                            latestUsage: { ...nextUsage }
                        }
                    };
                }

                touchSessionMessagesAccess(sessionId);

                return {
                    ...state,
                    sessions: updatedSessions,
                    sessionMessages: {
                        ...state.sessionMessages,
                        [sessionId]: {
                            ...existingSession,
                            messages: messagesArray,
                            messagesMap: mergedMessagesMap,
                            reducerState: existingSession.reducerState, // Explicitly include the mutated reducer state
                            isLoaded: true
                        }
                    }
                };
            });

            return { changed: Array.from(changed), hasReadyEvent };
        },
        applyMessagesLoaded: (sessionId: string) => set((state) => {
            touchSessionMessagesAccess(sessionId);
            const existingSession = state.sessionMessages[sessionId];
            let result: StorageState;

            if (!existingSession) {
                // First time loading - check for AgentState (also check shared sessions)
                const session = state.sessions[sessionId];
                const agentState = session?.agentState ?? state.sharedSessions[sessionId]?.agentState;

                // Create new reducer state
                const reducerState = createReducer();

                // Process AgentState if it exists
                let messages: Message[] = [];
                let messagesMap: Record<string, Message> = {};

                if (agentState) {
                    // Process AgentState through reducer to get initial permission messages
                    const reducerResult = reducer(reducerState, [], agentState);
                    const processedMessages = reducerResult.messages;

                    processedMessages.forEach(message => {
                        messagesMap[message.id] = message;
                    });

                    messages = Object.values(messagesMap)
                        .sort((a, b) => b.createdAt - a.createdAt || (b.seq ?? 0) - (a.seq ?? 0));
                }

                // Extract latestUsage from reducerState if available and update session
                let updatedSessions = state.sessions;
                if (session && reducerState.latestUsage) {
                    updatedSessions = {
                        ...state.sessions,
                        [sessionId]: {
                            ...session,
                            latestUsage: { ...reducerState.latestUsage }
                        }
                    };
                }

                result = {
                    ...state,
                    sessions: updatedSessions,
                    sessionMessages: {
                        ...state.sessionMessages,
                        [sessionId]: {
                            reducerState,
                            messages,
                            messagesMap,
                            folds: {},
                            isLoaded: true,
                            oldestSeq: null,
                            hasMore: false,
                            fetchVersion: 1,
                            windowGeneration: 0,
                        } satisfies SessionMessages
                    }
                };
            } else {
                result = {
                    ...state,
                    sessionMessages: {
                        ...state.sessionMessages,
                        [sessionId]: {
                            ...existingSession,
                            isLoaded: true,
                            fetchVersion: (existingSession.fetchVersion ?? 0) + 1,
                        } satisfies SessionMessages
                    }
                };
            }

            return result;
        }),
        setSessionPagination: (sessionId: string, oldestSeq: number | null, hasMore: boolean) => set((state) => {
            const existing = state.sessionMessages[sessionId];
            if (!existing) return state;

            // Only move oldestSeq backward (smaller), never forward.
            // This prevents re-fetching latest messages from resetting the cursor
            // when older messages are already cached in the store.
            let finalOldestSeq = oldestSeq;
            let finalHasMore = hasMore;
            if (existing.oldestSeq !== null && oldestSeq !== null && oldestSeq > existing.oldestSeq) {
                finalOldestSeq = existing.oldestSeq;
                finalHasMore = existing.hasMore;
            }

            return {
                ...state,
                sessionMessages: {
                    ...state.sessionMessages,
                    [sessionId]: { ...existing, oldestSeq: finalOldestSeq, hasMore: finalHasMore },
                },
            };
        }),
        upsertSessionFolds: (sessionId: string, folds: DecryptedSessionFold[]) => set((state) => {
            if (folds.length === 0) return state;
            const existing = state.sessionMessages[sessionId];
            if (!existing) return state;
            const nextFolds: Record<string, DecryptedSessionFold> = { ...(existing.folds ?? {}) };
            for (const fold of folds) {
                const prev = nextFolds[fold.id];
                // Preserve already-loaded status so re-receiving the same fold index never collapses an expanded turn.
                if (prev?.loadStatus === 'loaded') {
                    nextFolds[fold.id] = {
                        ...fold,
                        loadStatus: 'loaded',
                        loadError: null,
                    };
                } else {
                    nextFolds[fold.id] = fold;
                }
            }
            return {
                ...state,
                sessionMessages: {
                    ...state.sessionMessages,
                    [sessionId]: {
                        ...existing,
                        folds: nextFolds,
                    },
                },
            };
        }),
        setSessionFoldLoadState: (sessionId: string, foldId: string, status: FoldLoadStatus, error?: string | null) => set((state) => {
            const existing = state.sessionMessages[sessionId];
            const prev = existing?.folds?.[foldId];
            if (!existing || !prev) return state;
            if (prev.loadStatus === status && (prev.loadError ?? null) === (error ?? null)) return state;
            return {
                ...state,
                sessionMessages: {
                    ...state.sessionMessages,
                    [sessionId]: {
                        ...existing,
                        folds: {
                            ...existing.folds,
                            [foldId]: {
                                ...prev,
                                loadStatus: status,
                                loadError: error ?? null,
                            },
                        },
                    },
                },
            };
        }),
        clearSessionMessages: (sessionId: string) => set((state) => {
            deleteSessionMessagesAccess(sessionId);
            const { [sessionId]: _, ...remainingSessionMessages } = state.sessionMessages;
            return {
                ...state,
                sessionMessages: remainingSessionMessages
            };
        }),
        evictInactiveSessionMessages: (keepSessionIds: ReadonlyArray<string>, maxEntries = 10) => {
            const evictedIds: string[] = [];
            const keepSet = new Set(keepSessionIds);
            for (const id of keepSet) {
                touchSessionMessagesAccess(id);
            }
            set((state) => {
                const loadedIds = Object.keys(state.sessionMessages);
                if (loadedIds.length <= maxEntries) {
                    return state;
                }
                // Ensure any pre-existing loaded sessions not yet in the LRU set are ordered oldest-first.
                const candidates: string[] = [];
                for (const id of loadedIds) {
                    if (!sessionMessagesAccessOrder.has(id) && !keepSet.has(id)) {
                        candidates.push(id);
                    }
                }
                for (const id of sessionMessagesAccessOrder) {
                    if (id in state.sessionMessages && !keepSet.has(id)) {
                        candidates.push(id);
                    }
                }
                const targetEvictCount = loadedIds.length - maxEntries;
                if (targetEvictCount <= 0 || candidates.length === 0) {
                    return state;
                }
                const toEvict = candidates.slice(0, targetEvictCount);
                if (toEvict.length === 0) {
                    return state;
                }
                const nextSessionMessages = { ...state.sessionMessages };
                for (const id of toEvict) {
                    delete nextSessionMessages[id];
                    deleteSessionMessagesAccess(id);
                    evictedIds.push(id);
                }
                return {
                    ...state,
                    sessionMessages: nextSessionMessages,
                };
            });
            return evictedIds;
        },
        replaceSessionMessages: (sessionId: string, messages: NormalizedMessage[], pagination: { oldestSeq: number | null; hasMore: boolean; folds?: DecryptedSessionFold[] }) => set((state) => {
            touchSessionMessagesAccess(sessionId);
            const existingSession = state.sessionMessages[sessionId];
            const session = state.sessions[sessionId];
            const agentState = session?.agentState ?? state.sharedSessions[sessionId]?.agentState;

            const replaced = buildReplacedSessionMessagesState({
                normalizedMessages: messages,
                agentState,
                oldestSeq: pagination.oldestSeq,
                hasMore: pagination.hasMore,
                previousFetchVersion: existingSession?.fetchVersion ?? 0,
                previousWindowGeneration: existingSession?.windowGeneration ?? 0,
            });

            let updatedSessions = state.sessions;
            if (replaced.latestUsage && session) {
                updatedSessions = {
                    ...state.sessions,
                    [sessionId]: {
                        ...session,
                        latestUsage: replaced.latestUsage,
                    },
                };
            }

            const foldsMap: Record<string, DecryptedSessionFold> = {};
            if (pagination.folds) {
                for (const fold of pagination.folds) {
                    foldsMap[fold.id] = fold;
                }
            }

            return {
                ...state,
                sessions: updatedSessions,
                sessionMessages: {
                    ...state.sessionMessages,
                    [sessionId]: {
                        reducerState: replaced.reducerState,
                        messages: replaced.messages,
                        messagesMap: replaced.messagesMap,
                        folds: foldsMap,
                        isLoaded: replaced.isLoaded,
                        oldestSeq: replaced.oldestSeq,
                        hasMore: replaced.hasMore,
                        fetchVersion: replaced.fetchVersion,
                        windowGeneration: replaced.windowGeneration,
                    } satisfies SessionMessages,
                },
            };
        }),
        setSessionMessageSyncing: (sessionId: string, syncing: boolean) => set((state) => {
            const session = state.sessions[sessionId];
            if (!session) {
                return state;
            }
            const updatedSession: Session = {
                ...session,
                messageSyncing: syncing
            };
            const updatedSessions = {
                ...state.sessions,
                [sessionId]: updatedSession
            };
            const sessionListViewData = buildSessionListViewData(updatedSessions, state.sharedSessions);

            return {
                ...state,
                sessions: updatedSessions,
                sessionListViewData
            };
        }),
        setMessageDeliveryError: (sessionId: string, messageId: string, localId: string | null, error: string | null) => set((state) => {
            const existingSession = state.sessionMessages[sessionId];
            if (!existingSession) {
                return state;
            }

            const byMessageId = existingSession.reducerState.messageIds.get(messageId);
            const byLocalId = localId ? existingSession.reducerState.localIds.get(localId) : undefined;
            const targetId = byMessageId ?? byLocalId;
            if (!targetId) {
                return state;
            }

            const message = existingSession.messagesMap[targetId];
            if (!message || message.kind !== 'user-text') {
                return state;
            }

            const currentError = message.deliveryError ?? null;
            const nextError = error ?? null;
            if (currentError === nextError) {
                return state;
            }

            const updatedMessage: Message = {
                ...message,
                deliveryError: nextError
            };

            const updatedMessagesMap = {
                ...existingSession.messagesMap,
                [targetId]: updatedMessage
            };
            const updatedMessages = existingSession.messages.map((item) => (
                item.id === targetId ? updatedMessage : item
            ));

            return {
                ...state,
                sessionMessages: {
                    ...state.sessionMessages,
                    [sessionId]: {
                        ...existingSession,
                        messages: updatedMessages,
                        messagesMap: updatedMessagesMap
                    }
                }
            };
        }),
        applyPendingMessages: (sessionId: string, messages: PendingMessage[]) => set((state) => {
            fullyLoadedPendingQueues.add(sessionId);
            const sorted = sortPendingQueue(messages);
            const scheduledSessions = withNextScheduledAt(state.scheduledSessions, sessionId, nextScheduledAt(sorted));
            const existing = state.sessionPendingMessages[sessionId] ?? [];
            const unchanged = (
                existing.length === sorted.length &&
                existing.every((item, index) => (
                    item.id === sorted[index]?.id &&
                    item.updatedAt === sorted[index]?.updatedAt
                ))
            );

            if (unchanged) {
                return scheduledSessions === state.scheduledSessions ? state : { ...state, scheduledSessions };
            }

            return {
                ...state,
                scheduledSessions,
                sessionPendingMessages: {
                    ...state.sessionPendingMessages,
                    [sessionId]: sorted
                }
            };
        }),
        upsertPendingMessage: (sessionId: string, message: PendingMessage) => set((state) => {
            const existing = state.sessionPendingMessages[sessionId] ?? [];
            const updated = upsertPendingMessageInQueue(existing, message);
            return {
                ...state,
                scheduledSessions: scheduledAfterQueueChange(state.scheduledSessions, sessionId, updated),
                sessionPendingMessages: {
                    ...state.sessionPendingMessages,
                    [sessionId]: updated
                }
            };
        }),
        applyScheduledSessions: (sessions: { sessionId: string; nextDeliverAt: number }[]) => set((state) => {
            const existing = state.scheduledSessions;
            if (Object.keys(existing).length === sessions.length && sessions.every((s) => existing[s.sessionId] === s.nextDeliverAt)) {
                return state;
            }
            const next: Record<string, number> = {};
            for (const s of sessions) {
                next[s.sessionId] = s.nextDeliverAt;
            }
            return { ...state, scheduledSessions: next };
        }),
        removePendingMessage: (sessionId: string, pendingId: string) => set((state) => {
            const existing = state.sessionPendingMessages[sessionId] ?? [];
            const updated = removePendingMessageFromQueue(existing, pendingId);
            if (updated.length === existing.length) {
                return state;
            }
            return {
                ...state,
                scheduledSessions: scheduledAfterQueueChange(state.scheduledSessions, sessionId, updated),
                sessionPendingMessages: {
                    ...state.sessionPendingMessages,
                    [sessionId]: updated
                }
            };
        }),
        applySettingsLocal: (settings: Partial<Settings>) => set((state) => {
            saveSettings(applySettings(state.settings, settings), state.settingsVersion ?? 0);
            return {
                ...state,
                settings: applySettings(state.settings, settings)
            };
        }),
        applySettings: (settings: Settings, version: number) => set((state) => {
            if (state.settingsVersion === null || state.settingsVersion < version) {
                saveSettings(settings, version);
                return {
                    ...state,
                    settings,
                    settingsVersion: version
                };
            } else {
                return state;
            }
        }),
        applySessionModeConfigFromCloud: (doc: SessionModeConfigDocument, version: number) => set((state) => {
            if (version < state.sessionModeConfigVersion) {
                return state;
            }

            let sessionsChanged = false;
            const updatedSessions: Record<string, Session> = {};
            Object.entries(state.sessions).forEach(([id, sess]) => {
                const mode = getSessionModeForSession(doc, id);
                const permissionMode = mode?.permissionMode
                    ?? (sess.metadata?.permissionMode as Session['permissionMode'])
                    ?? (sess.metadata?.scheduledTask?.permissionMode as Session['permissionMode'])
                    ?? 'default';
                const modelMode = mode?.modelMode
                    ?? (sess.metadata?.modelMode as Session['modelMode'])
                    ?? (sess.metadata?.scheduledTask?.modelMode as Session['modelMode'])
                    ?? 'default';
                const fastMode = mode?.fastMode;
                if (sess.permissionMode !== permissionMode || sess.modelMode !== modelMode || sess.fastMode !== fastMode) {
                    sessionsChanged = true;
                    updatedSessions[id] = { ...sess, permissionMode, modelMode, fastMode };
                } else {
                    updatedSessions[id] = sess;
                }
            });

            let sharedChanged = false;
            const updatedSharedSessions: Record<string, Session> = {};
            Object.entries(state.sharedSessions).forEach(([id, sess]) => {
                const mode = getSessionModeForSession(doc, id);
                const permissionMode = mode?.permissionMode
                    ?? (sess.metadata?.permissionMode as Session['permissionMode'])
                    ?? (sess.metadata?.scheduledTask?.permissionMode as Session['permissionMode'])
                    ?? 'default';
                const modelMode = mode?.modelMode
                    ?? (sess.metadata?.modelMode as Session['modelMode'])
                    ?? (sess.metadata?.scheduledTask?.modelMode as Session['modelMode'])
                    ?? 'default';
                const fastMode = mode?.fastMode;
                if (sess.permissionMode !== permissionMode || sess.modelMode !== modelMode || sess.fastMode !== fastMode) {
                    sharedChanged = true;
                    updatedSharedSessions[id] = { ...sess, permissionMode, modelMode, fastMode };
                } else {
                    updatedSharedSessions[id] = sess;
                }
            });

            if (!sessionsChanged && !sharedChanged && state.sessionModeConfigVersion === version) {
                return state;
            }

            const nextSessions = sessionsChanged ? updatedSessions : state.sessions;
            const nextSharedSessions = sharedChanged ? updatedSharedSessions : state.sharedSessions;
            const sessionListViewData = (sessionsChanged || sharedChanged)
                ? buildSessionListViewData(nextSessions, nextSharedSessions)
                : state.sessionListViewData;

            return {
                ...state,
                sessionModeConfig: doc,
                sessionModeConfigVersion: version,
                sessions: nextSessions,
                sharedSessions: nextSharedSessions,
                sessionListViewData,
            };
        }),
        applySessionModeConfigPatchLocal: (patch: SessionModeConfigPatch) => set((state) => {
            const nextDoc = applySessionModeConfigPatch(state.sessionModeConfig, patch);

            if (!patch.includeSessionEntry || !patch.sessionId) {
                return {
                    ...state,
                    sessionModeConfig: nextDoc,
                };
            }

            const sessionId = patch.sessionId.trim();
            if (!sessionId) {
                return {
                    ...state,
                    sessionModeConfig: nextDoc,
                };
            }

            const existingSession = state.sessions[sessionId];
            const existingShared = state.sharedSessions[sessionId];
            const permissionMode = patch.permissionMode;
            const modelMode = patch.modelMode || 'default';
            const fastMode = typeof patch.fastMode === 'boolean' ? patch.fastMode : undefined;

            let sessions = state.sessions;
            let sharedSessions = state.sharedSessions;
            let hasSessionChange = false;

            if (existingSession && (existingSession.permissionMode !== permissionMode || existingSession.modelMode !== modelMode || (fastMode !== undefined && existingSession.fastMode !== fastMode))) {
                sessions = {
                    ...state.sessions,
                    [sessionId]: {
                        ...existingSession,
                        permissionMode,
                        modelMode,
                        ...(fastMode !== undefined ? { fastMode } : {}),
                    },
                };
                hasSessionChange = true;
            }

            if (existingShared && (existingShared.permissionMode !== permissionMode || existingShared.modelMode !== modelMode || (fastMode !== undefined && existingShared.fastMode !== fastMode))) {
                sharedSessions = {
                    ...state.sharedSessions,
                    [sessionId]: {
                        ...existingShared,
                        permissionMode,
                        modelMode,
                        ...(fastMode !== undefined ? { fastMode } : {}),
                    },
                };
                hasSessionChange = true;
            }

            return {
                ...state,
                sessionModeConfig: nextDoc,
                sessions,
                sharedSessions,
                sessionListViewData: hasSessionChange
                    ? buildSessionListViewData(sessions, sharedSessions)
                    : state.sessionListViewData,
            };
        }),
        applySessionAppearanceFromCloud: (doc: SessionAppearanceDocument, version: number) => set((state) => {
            if (version < state.sessionAppearanceVersion
                || (version === state.sessionAppearanceVersion && doc === state.sessionAppearance)) {
                return state.sessionAppearanceLoaded ? state : { ...state, sessionAppearanceLoaded: true };
            }
            return {
                ...state,
                sessionAppearance: doc,
                sessionAppearanceVersion: version,
                sessionAppearanceLoaded: true,
            };
        }),
        applySessionAppearancePatchLocal: (patch: SessionAppearancePatch) => set((state) => ({
            ...state,
            sessionAppearance: applySessionAppearancePatch(state.sessionAppearance, patch),
        })),
        applyLocalSettings: (delta: Partial<LocalSettings>) => set((state) => {
            const updatedLocalSettings = applyLocalSettings(state.localSettings, delta);
            saveLocalSettings(updatedLocalSettings);
            return {
                ...state,
                localSettings: updatedLocalSettings
            };
        }),
        applyProfile: (profile: Profile) => set((state) => {
            // Always save and update profile
            saveProfile(profile);
            return {
                ...state,
                profile
            };
        }),
        applyGitStatus: (sessionId: string, status: GitStatus | null) => set((state) => {
            // Update project git status as well
            projectManager.updateSessionProjectGitStatus(sessionId, status);

            const nextSessionGitStatus: Record<string, GitStatus | null> = {
                ...state.sessionGitStatus,
                [sessionId]: status,
            };
            const project = projectManager.getProjectForSession(sessionId);
            if (project) {
                for (const siblingId of project.sessionIds) {
                    nextSessionGitStatus[siblingId] = status;
                }
            }

            return {
                ...state,
                sessionGitStatus: nextSessionGitStatus,
            };
        }),
        applyNativeUpdateStatus: (status: { available: boolean; updateUrl?: string } | null) => set((state) => ({
            ...state,
            nativeUpdateStatus: status
        })),
        setRealtimeStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => set((state) => ({
            ...state,
            realtimeStatus: status
        })),
        setRealtimeSessionId: (sessionId: string | null) => set((state) => ({
            ...state,
            realtimeSessionId: sessionId
        })),
        setRealtimeMode: (mode: 'idle' | 'speaking' | 'thinking', immediate?: boolean) => {
            if (immediate) {
                // Clear any pending debounce and set immediately
                if (realtimeModeDebounceTimer) {
                    clearTimeout(realtimeModeDebounceTimer);
                    realtimeModeDebounceTimer = null;
                }
                set((state) => ({ ...state, realtimeMode: mode }));
            } else {
                // Debounce mode changes to avoid flickering
                if (realtimeModeDebounceTimer) {
                    clearTimeout(realtimeModeDebounceTimer);
                }
                realtimeModeDebounceTimer = setTimeout(() => {
                    realtimeModeDebounceTimer = null;
                    set((state) => ({ ...state, realtimeMode: mode }));
                }, REALTIME_MODE_DEBOUNCE_MS);
            }
        },
        clearRealtimeModeDebounce: () => {
            if (realtimeModeDebounceTimer) {
                clearTimeout(realtimeModeDebounceTimer);
                realtimeModeDebounceTimer = null;
            }
        },
        setMicrophoneMuted: (muted: boolean) => set((state) => ({
            ...state,
            microphoneMuted: muted
        })),
        setSocketStatus: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => set((state) => {
            const now = Date.now();
            const updates: Partial<StorageState> = {
                socketStatus: status
            };

            // Update timestamp based on status
            if (status === 'connected') {
                updates.socketLastConnectedAt = now;
            } else if (status === 'disconnected' || status === 'error') {
                updates.socketLastDisconnectedAt = now;
            }

            return {
                ...state,
                ...updates
            };
        }),
        setOrchestratorActivity: (controllerSessionId: string, activity: Record<string, string[]>, totalRunCount?: number) => set((state) => ({
            ...state,
            orchestratorActivity: { ...state.orchestratorActivity, [controllerSessionId]: activity },
            ...(totalRunCount !== undefined && {
                orchestratorTotalRunCount: { ...state.orchestratorTotalRunCount, [controllerSessionId]: totalRunCount },
            }),
        })),
        setOrchestratorActivityBatch: (activity: Record<string, Record<string, string[]>>, totalRunCounts?: Record<string, number>) => set((state) => ({
            ...state,
            // The batch endpoint returns the complete active-activity snapshot.
            // Replace instead of merge so sessions omitted after their runs finish
            // do not retain stale running-task badges after a foreground refresh.
            orchestratorActivity: activity,
            ...(totalRunCounts && {
                orchestratorTotalRunCount: { ...state.orchestratorTotalRunCount, ...totalRunCounts },
            }),
        })),
        setScheduledTasks: (tasks: DecryptedScheduledTask[]) => set((state) => {
            const liveIds = new Set(tasks.map((t) => t.id));
            let nextViewed = state.scheduledTaskLastViewedAt;
            let pruned = false;
            for (const id of Object.keys(nextViewed)) {
                if (!liveIds.has(id)) {
                    if (!pruned) {
                        nextViewed = { ...nextViewed };
                        pruned = true;
                    }
                    delete nextViewed[id];
                }
            }
            if (pruned) {
                saveScheduledTaskLastViewedAt(nextViewed);
            }
            const nowMs = Date.now();
            const enabledIds: string[] = [];
            const inactiveIds: string[] = [];
            const inactiveCompletedIds: string[] = [];
            const inactivePausedIds: string[] = [];
            for (const task of tasks) {
                if (task.enabled) {
                    enabledIds.push(task.id);
                } else {
                    inactiveIds.push(task.id);
                    if (getScheduledTaskInactiveKind(task, nowMs) === 'completed') {
                        inactiveCompletedIds.push(task.id);
                    } else {
                        inactivePausedIds.push(task.id);
                    }
                }
            }
            return {
                ...state,
                scheduledTasks: tasks,
                scheduledTasksLoaded: true,
                scheduledTaskTabs: {
                    enabled: { taskIds: enabledIds, loaded: true, hasMore: false, nextCursor: null },
                    inactive: { taskIds: inactiveIds, loaded: true, hasMore: false, nextCursor: null },
                    inactive_completed: { taskIds: inactiveCompletedIds, loaded: true, hasMore: false, nextCursor: null },
                    inactive_paused: { taskIds: inactivePausedIds, loaded: true, hasMore: false, nextCursor: null },
                },
                scheduledTasksSummary: deriveScheduledTasksSummary(tasks, nextViewed, nowMs),
                ...(pruned ? { scheduledTaskLastViewedAt: nextViewed } : {}),
            };
        }),
        setScheduledTasksSummary: (summary: ScheduledTasksSummary) => set((state) => ({
            ...state,
            scheduledTasksSummary: summary,
        })),
        setScheduledTaskTabPage: (tab: ScheduledTaskListBucket, page: ScheduledTasksPage, options?: { preserveOlder?: boolean }) => set((state) => {
            const nextTasks = mergeScheduledTasksCache(state.scheduledTasks, page.tasks);
            const tasksById = new Map<string, DecryptedScheduledTask>(nextTasks.map((t) => [t.id, t]));
            const nextTabState = applyScheduledTaskTabHead(
                state.scheduledTaskTabs[tab],
                page,
                tasksById,
                Boolean(options?.preserveOlder),
            );
            return {
                ...state,
                scheduledTasks: nextTasks,
                scheduledTasksLoaded: true,
                scheduledTaskTabs: {
                    ...state.scheduledTaskTabs,
                    [tab]: nextTabState,
                },
            };
        }),
        appendScheduledTaskTabPage: (tab: ScheduledTaskListBucket, page: ScheduledTasksPage) => set((state) => {
            const nextTasks = mergeScheduledTasksCache(state.scheduledTasks, page.tasks);
            const nextTabState = appendScheduledTaskTabPage(state.scheduledTaskTabs[tab], page);
            return {
                ...state,
                scheduledTasks: nextTasks,
                scheduledTasksLoaded: true,
                scheduledTaskTabs: {
                    ...state.scheduledTaskTabs,
                    [tab]: nextTabState,
                },
            };
        }),
        mergeScheduledTasksCache: (tasks: DecryptedScheduledTask[]) => set((state) => {
            if (tasks.length === 0) return state;
            return {
                ...state,
                scheduledTasks: mergeScheduledTasksCache(state.scheduledTasks, tasks),
            };
        }),
        upsertScheduledTask: (task: DecryptedScheduledTask) => set((state) => {
            const existingIdx = state.scheduledTasks.findIndex((t) => t.id === task.id);
            const prevTask = existingIdx >= 0 ? state.scheduledTasks[existingIdx] : undefined;
            const next = existingIdx >= 0
                ? state.scheduledTasks.map((t, i) => (i === existingIdx ? task : t))
                : [task, ...state.scheduledTasks];
            const nextTabs = upsertTaskIntoScheduledTaskTabs(state.scheduledTaskTabs, task, prevTask);
            return {
                ...state,
                scheduledTasks: next,
                scheduledTasksLoaded: true,
                scheduledTaskTabs: nextTabs,
            };
        }),
        removeScheduledTask: (taskId: string) => set((state) => {
            const nextRuns = { ...state.scheduledTaskRunsByTaskId };
            delete nextRuns[taskId];
            const nextMeta = { ...state.scheduledTaskRunsMetaByTaskId };
            delete nextMeta[taskId];
            let nextViewed = state.scheduledTaskLastViewedAt;
            if (taskId in nextViewed) {
                nextViewed = { ...nextViewed };
                delete nextViewed[taskId];
                saveScheduledTaskLastViewedAt(nextViewed);
            }
            return {
                ...state,
                scheduledTasks: state.scheduledTasks.filter((t) => t.id !== taskId),
                scheduledTaskTabs: removeTaskFromScheduledTaskTabs(state.scheduledTaskTabs, taskId),
                scheduledTaskRunsByTaskId: nextRuns,
                scheduledTaskRunsMetaByTaskId: nextMeta,
                scheduledTaskLastViewedAt: nextViewed,
            };
        }),
        setScheduledTaskRuns: (taskId: string, runs: DecryptedScheduledTaskRun[], meta?: ScheduledTaskRunsPagination) => set((state) => ({
            ...state,
            scheduledTaskRunsByTaskId: {
                ...state.scheduledTaskRunsByTaskId,
                [taskId]: runs,
            },
            ...(meta ? {
                scheduledTaskRunsMetaByTaskId: {
                    ...state.scheduledTaskRunsMetaByTaskId,
                    [taskId]: meta,
                },
            } : {}),
        })),
        mergeScheduledTaskRunsHead: (taskId: string, runs: DecryptedScheduledTaskRun[], meta: ScheduledTaskRunsPagination) => set((state) => {
            const merged = mergeScheduledTaskRunsHead(
                state.scheduledTaskRunsByTaskId[taskId] ?? EMPTY_SCHEDULED_RUNS,
                state.scheduledTaskRunsMetaByTaskId[taskId],
                runs,
                meta,
            );
            return {
                ...state,
                scheduledTaskRunsByTaskId: {
                    ...state.scheduledTaskRunsByTaskId,
                    [taskId]: merged.runs,
                },
                scheduledTaskRunsMetaByTaskId: {
                    ...state.scheduledTaskRunsMetaByTaskId,
                    [taskId]: merged.meta,
                },
            };
        }),
        appendScheduledTaskRuns: (taskId: string, page: ScheduledTaskRunsPage) => set((state) => {
            const appended = appendScheduledTaskRunsPage(
                state.scheduledTaskRunsByTaskId[taskId] ?? EMPTY_SCHEDULED_RUNS,
                state.scheduledTaskRunsMetaByTaskId[taskId],
                page,
            );
            return {
                ...state,
                scheduledTaskRunsByTaskId: {
                    ...state.scheduledTaskRunsByTaskId,
                    [taskId]: appended.runs,
                },
                scheduledTaskRunsMetaByTaskId: {
                    ...state.scheduledTaskRunsMetaByTaskId,
                    [taskId]: appended.meta,
                },
            };
        }),
        prependScheduledTaskRun: (taskId: string, run: DecryptedScheduledTaskRun) => set((state) => {
            const prepended = prependScheduledTaskRun(
                state.scheduledTaskRunsByTaskId[taskId] ?? EMPTY_SCHEDULED_RUNS,
                state.scheduledTaskRunsMetaByTaskId[taskId],
                run,
            );
            return {
                ...state,
                scheduledTaskRunsByTaskId: {
                    ...state.scheduledTaskRunsByTaskId,
                    [taskId]: prepended.runs,
                },
                scheduledTaskRunsMetaByTaskId: {
                    ...state.scheduledTaskRunsMetaByTaskId,
                    [taskId]: prepended.meta,
                },
            };
        }),
        markScheduledTaskViewed: (taskId: string, viewedAt?: number) => set((state) => {
            const prev = state.scheduledTaskLastViewedAt[taskId] ?? 0;
            const nextTs = Math.max(prev, viewedAt ?? Date.now());
            if (nextTs === prev) return state;
            const nextViewed = { ...state.scheduledTaskLastViewedAt, [taskId]: nextTs };
            saveScheduledTaskLastViewedAt(nextViewed);
            return {
                ...state,
                scheduledTaskLastViewedAt: nextViewed,
            };
        }),
        markScheduledTasksViewed: (taskIds: readonly string[], viewedAt?: number, options?: { dismissAll?: boolean }) => set((state) => {
            const dismissAll = Boolean(options?.dismissAll);
            if (taskIds.length === 0 && !dismissAll) return state;
            const ts = viewedAt ?? Date.now();
            let changed = false;
            const nextViewed = { ...state.scheduledTaskLastViewedAt };
            for (const taskId of taskIds) {
                const prev = nextViewed[taskId] ?? 0;
                const nextTs = Math.max(prev, ts);
                if (nextTs > prev) {
                    nextViewed[taskId] = nextTs;
                    changed = true;
                }
            }
            if (changed) {
                saveScheduledTaskLastViewedAt(nextViewed);
            }
            const nextSummary = dismissAll ? clearSummaryUnread(state.scheduledTasksSummary) : state.scheduledTasksSummary;
            if (!changed && nextSummary === state.scheduledTasksSummary) return state;
            return {
                ...state,
                ...(changed ? { scheduledTaskLastViewedAt: nextViewed } : {}),
                ...(nextSummary !== state.scheduledTasksSummary ? { scheduledTasksSummary: nextSummary } : {}),
            };
        }),
        applyScheduledTaskViewed: (taskId: string, lastViewedAt: string) => set((state) => {
            const parsedMs = Date.parse(lastViewedAt);
            if (Number.isNaN(parsedMs)) return state;

            let tasksChanged = false;
            const nextTasks = state.scheduledTasks.map((t) => {
                if (t.id !== taskId) return t;
                const prevMs = t.lastViewedAt ? Date.parse(t.lastViewedAt) : 0;
                if (!Number.isNaN(prevMs) && prevMs >= parsedMs) return t;
                tasksChanged = true;
                return { ...t, lastViewedAt };
            });

            const prevLocal = state.scheduledTaskLastViewedAt[taskId] ?? 0;
            const localChanged = parsedMs > prevLocal;
            let nextViewed = state.scheduledTaskLastViewedAt;
            if (localChanged) {
                nextViewed = { ...state.scheduledTaskLastViewedAt, [taskId]: parsedMs };
                saveScheduledTaskLastViewedAt(nextViewed);
            }

            if (!tasksChanged && !localChanged) return state;
            return {
                ...state,
                ...(tasksChanged ? { scheduledTasks: nextTasks } : {}),
                ...(localChanged ? { scheduledTaskLastViewedAt: nextViewed } : {}),
            };
        }),
        applyScheduledTasksViewed: (updates: ReadonlyArray<{ taskId: string; lastViewedAt: string }>) => set((state) => {
            if (updates.length === 0) return state;
            const parsedByTaskId = new Map<string, { iso: string; ms: number }>();
            for (const item of updates) {
                const ms = Date.parse(item.lastViewedAt);
                if (Number.isNaN(ms)) continue;
                const existing = parsedByTaskId.get(item.taskId);
                if (!existing || ms > existing.ms) {
                    parsedByTaskId.set(item.taskId, { iso: item.lastViewedAt, ms });
                }
            }
            if (parsedByTaskId.size === 0) return state;

            let tasksChanged = false;
            const nextTasks = state.scheduledTasks.map((t) => {
                const entry = parsedByTaskId.get(t.id);
                if (!entry) return t;
                const prevMs = t.lastViewedAt ? Date.parse(t.lastViewedAt) : 0;
                if (!Number.isNaN(prevMs) && prevMs >= entry.ms) return t;
                tasksChanged = true;
                return { ...t, lastViewedAt: entry.iso };
            });

            let localChanged = false;
            const nextViewed = { ...state.scheduledTaskLastViewedAt };
            for (const [taskId, entry] of parsedByTaskId) {
                const prevLocal = nextViewed[taskId] ?? 0;
                if (entry.ms > prevLocal) {
                    nextViewed[taskId] = entry.ms;
                    localChanged = true;
                }
            }
            if (localChanged) {
                saveScheduledTaskLastViewedAt(nextViewed);
            }

            if (!tasksChanged && !localChanged) return state;
            return {
                ...state,
                ...(tasksChanged ? { scheduledTasks: nextTasks } : {}),
                ...(localChanged ? { scheduledTaskLastViewedAt: nextViewed } : {}),
            };
        }),
        setDraft: (sessionId: string, draft: SessionDraft | null) => set((state) => {
            // Single source of truth for drafts. Independent of the Session object, so
            // it works for sessions that aren't mounted yet (e.g. fork pre-fill). The
            // list "has draft" indicator subscribes via useSessionHasDraft.
            const normalized = normalizeDraft(draft);
            const existing = state.drafts[sessionId] ?? null;
            if (normalized === null && existing === null) return state; // no-op
            if (normalized === existing) return state;
            const nextDrafts = { ...state.drafts };
            if (normalized === null) {
                delete nextDrafts[sessionId];
            } else {
                nextDrafts[sessionId] = normalized;
            }
            saveSessionDrafts(nextDrafts);
            return { ...state, drafts: nextDrafts };
        }),
        setAskUserQuestionDraft: (sessionId: string, toolKey: string, draft: AskUserQuestionDraft | null) => set((state) => {
            // Same rules as setDraft: normalize, bail out on a no-op, persist on a real write.
            // writeAskUserQuestionDraft returns the same map when nothing changed.
            const nextDrafts = writeAskUserQuestionDraft(state.askUserQuestionDrafts, sessionId, toolKey, draft);
            if (nextDrafts === state.askUserQuestionDrafts) return state;
            saveAskUserQuestionDrafts(nextDrafts);
            return { ...state, askUserQuestionDrafts: nextDrafts };
        }),
        setAwaitingResponse: (sessionId: string, value: number | null) => set((state) => {
            const session = state.sessions[sessionId];
            if (!session) return state;
            if ((session.awaitingResponseSince ?? null) === value) return state;
            const updatedSessions = {
                ...state.sessions,
                [sessionId]: { ...session, awaitingResponseSince: value }
            };
            return {
                ...state,
                sessions: updatedSessions,
                sessionListViewData: buildSessionListViewData(updatedSessions, state.sharedSessions)
            };
        }),
        setSessionMessagesFetching: (sessionId: string, fetching: boolean) => set((state) => {
            const current = !!state.sessionMessagesFetching[sessionId];
            if (current === fetching) return state;
            const next = { ...state.sessionMessagesFetching };
            if (fetching) {
                next[sessionId] = true;
            } else {
                delete next[sessionId];
            }
            return { ...state, sessionMessagesFetching: next };
        }),
        updateSessionActivity: (sessionId: string, active: boolean) => set((state) => {
            const session = state.sessions[sessionId];
            if (!session) return state;

            // Track optimistic archive to prevent stale server updates from reverting it
            if (!active) {
                pendingArchiveSessionIds.add(sessionId);
            } else {
                pendingArchiveSessionIds.delete(sessionId);
            }

            const nextActiveAt = active ? session.activeAt : Math.max(Date.now(), session.activeAt);
            const updatedSession: Session = {
                ...session,
                active,
                activeAt: nextActiveAt,
                ...(!active ? { hibernated: false, hibernatedAt: null } : {}),
                presence: resolveSessionOnlineState({ active, activeAt: nextActiveAt }),
            };

            const updatedSessions = {
                ...state.sessions,
                [sessionId]: updatedSession
            };

            const sessionListViewData = buildSessionListViewData(updatedSessions, state.sharedSessions);

            return {
                ...state,
                sessions: updatedSessions,
                sessionListViewData
            };
        }),
        setSessionUpgrading: (sessionId: string, upgrading: boolean) => set((state) => {
            const session = state.sessions[sessionId];
            if (!session) return state;
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    [sessionId]: { ...session, upgrading }
                }
            };
        }),
        setSessionFastMode: (sessionId: string, fastMode: boolean) => {
            const s = get();
            const session = s.sessions[sessionId] ?? s.sharedSessions[sessionId];
            if (!session || session.fastMode === fastMode) return;
            const agentType = resolveSessionModeAgentType(session.metadata);

            set((state) => {
                const isShared = sessionId in state.sharedSessions;
                const existing = state.sessions[sessionId] ?? state.sharedSessions[sessionId];
                if (!existing) return state;

                const updatedSession = { ...existing, fastMode };
                const updatedConfig = applySessionModeConfigPatch(state.sessionModeConfig, {
                    sessionId,
                    agentType,
                    permissionMode: existing.permissionMode || 'default',
                    modelMode: existing.modelMode || 'default',
                    fastMode,
                    updatedAt: Date.now(),
                    includeSessionEntry: true,
                    includeLastUsed: false,
                });

                if (isShared) {
                    return {
                        ...state,
                        sessionModeConfig: updatedConfig,
                        sharedSessions: { ...state.sharedSessions, [sessionId]: updatedSession },
                    };
                }
                return {
                    ...state,
                    sessionModeConfig: updatedConfig,
                    sessions: { ...state.sessions, [sessionId]: updatedSession },
                };
            });

            sync.queueSessionModeConfigUpdate({
                sessionId,
                agentType,
                permissionMode: session.permissionMode || 'default',
                modelMode: session.modelMode || 'default',
                fastMode,
                includeSessionEntry: true,
                includeLastUsed: false,
                applyLocalPatch: false,
            });
        },
        updateSessionPermissionMode: (sessionId: string, mode: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'read-only' | 'on-failure' | 'full-auto' | 'auto_edit' | 'yolo') => {
            const s = get();
            const session = s.sessions[sessionId] ?? s.sharedSessions[sessionId];
            if (!session) return;
            const flavor = session.metadata?.flavor;
            const agentType = resolveSessionModeAgentType(session.metadata);
            if (!session.hibernated && supportsLivePermissionModeChange(flavor)) {
                const previousMode = session.permissionMode || 'default';
                void sync.changePermissionMode(sessionId, mode).then((result) => {
                    // The CLI refused a mode it cannot run: go back to the one it keeps running,
                    // unless the user has picked another mode meanwhile
                    const current = get().sessions[sessionId] ?? get().sharedSessions[sessionId];
                    if (result === 'refused' && current?.permissionMode === mode && previousMode !== mode) {
                        get().updateSessionPermissionMode(sessionId, previousMode);
                    }
                });
            }
            set((state) => {
                const isShared = sessionId in state.sharedSessions;
                const existing = state.sessions[sessionId] ?? state.sharedSessions[sessionId];
                if (!existing) return state;

                const updatedSession = { ...existing, permissionMode: mode };
                const updatedConfig = applySessionModeConfigPatch(state.sessionModeConfig, {
                    sessionId,
                    agentType,
                    permissionMode: mode,
                    modelMode: existing.modelMode || 'default',
                    fastMode: existing.fastMode,
                    updatedAt: Date.now(),
                    includeSessionEntry: true,
                    includeLastUsed: false,
                });

                if (isShared) {
                    return {
                        ...state,
                        sessionModeConfig: updatedConfig,
                        sharedSessions: { ...state.sharedSessions, [sessionId]: updatedSession }
                    };
                }
                return {
                    ...state,
                    sessionModeConfig: updatedConfig,
                    sessions: { ...state.sessions, [sessionId]: updatedSession }
                };
            });

            sync.queueSessionModeConfigUpdate({
                sessionId,
                agentType,
                permissionMode: mode,
                modelMode: session.modelMode || 'default',
                fastMode: session.fastMode,
                includeSessionEntry: true,
                includeLastUsed: false,
                applyLocalPatch: false,
            });
        },
        updateSessionModelMode: (sessionId: string, mode: string) => {
            const s = get();
            const session = s.sessions[sessionId] ?? s.sharedSessions[sessionId];
            if (!session) return;
            const normalizedMode = mode || 'default';
            // Capture data derived from the latest state inside Zustand's synchronous set() callback,
            // then enqueue sync with that exact snapshot after set() returns.
            const queuedPatchRef: {
                current:
                | {
                    agentType: SessionModeAgentType;
                    permissionMode: PermissionMode;
                    fastMode?: boolean;
                }
                | null;
            } = { current: null };

            set((state) => {
                const isShared = sessionId in state.sharedSessions;
                const existing = state.sessions[sessionId] ?? state.sharedSessions[sessionId];
                if (!existing) return state;
                const agentType = resolveSessionModeAgentType(existing.metadata);

                const updatedSession = { ...existing, modelMode: normalizedMode };
                const updatedConfig = applySessionModeConfigPatch(state.sessionModeConfig, {
                    sessionId,
                    agentType,
                    permissionMode: existing.permissionMode || 'default',
                    modelMode: normalizedMode,
                    fastMode: existing.fastMode,
                    updatedAt: Date.now(),
                    includeSessionEntry: true,
                    includeLastUsed: false,
                });
                queuedPatchRef.current = {
                    agentType,
                    permissionMode: (existing.permissionMode || 'default') as PermissionMode,
                    fastMode: existing.fastMode,
                };

                if (isShared) {
                    return {
                        ...state,
                        sessionModeConfig: updatedConfig,
                        sharedSessions: { ...state.sharedSessions, [sessionId]: updatedSession }
                    };
                }
                return {
                    ...state,
                    sessionModeConfig: updatedConfig,
                    sessions: { ...state.sessions, [sessionId]: updatedSession }
                };
            });
            const queuedPatch = queuedPatchRef.current;
            if (!queuedPatch) return;

            sync.queueSessionModeConfigUpdate({
                sessionId,
                agentType: queuedPatch.agentType,
                permissionMode: queuedPatch.permissionMode,
                modelMode: normalizedMode,
                fastMode: queuedPatch.fastMode,
                includeSessionEntry: true,
                includeLastUsed: false,
                applyLocalPatch: false,
            });
        },
        // Project management methods
        getProjects: () => projectManager.getProjects(),
        getProject: (projectId: string) => projectManager.getProject(projectId),
        getProjectForSession: (sessionId: string) => projectManager.getProjectForSession(sessionId),
        getProjectSessions: (projectId: string) => projectManager.getProjectSessions(projectId),
        // Project git status methods
        getProjectGitStatus: (projectId: string) => projectManager.getProjectGitStatus(projectId),
        getProjectGitStatusByKey: (machineId: string, path: string) => projectManager.getProjectGitStatusByKey({ machineId, path }),
        getSessionProjectGitStatus: (sessionId: string) => projectManager.getSessionProjectGitStatus(sessionId),
        updateSessionProjectGitStatus: (sessionId: string, status: GitStatus | null) => {
            projectManager.updateSessionProjectGitStatus(sessionId, status);
            // Trigger a state update to notify hooks
            set((state) => ({ ...state }));
        },
        applyMachines: (machines: Machine[], replace: boolean = false) => set((state) => {
            // Either replace all machines or merge updates
            let mergedMachines: Record<string, Machine>;

            if (replace) {
                // Replace entire machine state (used by fetchMachines)
                mergedMachines = {};
                machines.forEach(machine => {
                    mergedMachines[machine.id] = machine;
                });
            } else {
                // Merge individual updates (used by update-machine)
                mergedMachines = { ...state.machines };
                machines.forEach(machine => {
                    mergedMachines[machine.id] = machine;
                });
            }

            // Rebuild sessionListViewData to reflect machine changes
            const sessionListViewData = buildSessionListViewData(
                state.sessions, state.sharedSessions
            );

            return {
                ...state,
                machines: mergedMachines,
                sessionListViewData
            };
        }),
        deleteSession: (sessionId: string) => get().deleteSessions([sessionId]),
        deleteSessions: (sessionIds: string[]) => set((state) => {
            if (sessionIds.length === 0) return state;
            const deleteSet = new Set(sessionIds);

            // Remove session from sessions
            const remainingSessions = Object.fromEntries(
                Object.entries(state.sessions).filter(([id]) => !deleteSet.has(id))
            );
            const remainingSharedSessions = Object.fromEntries(
                Object.entries(state.sharedSessions).filter(([id]) => !deleteSet.has(id))
            );
            
            // Remove session messages if they exist
            const remainingSessionMessages = Object.fromEntries(
                Object.entries(state.sessionMessages).filter(([id]) => !deleteSet.has(id))
            );

            // Remove pending queue if it exists
            const remainingPendingMessages = Object.fromEntries(
                Object.entries(state.sessionPendingMessages).filter(([id]) => !deleteSet.has(id))
            );
            
            // Remove session git status if it exists
            const remainingGitStatus = Object.fromEntries(
                Object.entries(state.sessionGitStatus).filter(([id]) => !deleteSet.has(id))
            );
            
            // Drop drafts for deleted sessions from the in-memory map and persist.
            const remainingDrafts = Object.fromEntries(
                Object.entries(state.drafts).filter(([id]) => !deleteSet.has(id))
            );
            saveSessionDrafts(remainingDrafts);

            // Same for the AskUserQuestion drafts filed under the deleted sessions.
            const remainingQuestionDrafts = Object.fromEntries(
                Object.entries(state.askUserQuestionDrafts).filter(([id]) => !deleteSet.has(id))
            );
            saveAskUserQuestionDrafts(remainingQuestionDrafts);

            for (const sessionId of deleteSet) {
                deleteSessionMessagesAccess(sessionId);
                projectManager.removeSession(sessionId);
            }

            // Rebuild sessionListViewData without the deleted session
            const sessionListViewData = buildSessionListViewData(
                remainingSessions as Record<string, Session>,
                remainingSharedSessions as Record<string, Session>
            );
            
            return {
                ...state,
                sessions: remainingSessions as Record<string, Session>,
                sharedSessions: remainingSharedSessions as Record<string, Session>,
                sessionMessages: remainingSessionMessages as Record<string, SessionMessages>,
                sessionPendingMessages: remainingPendingMessages as Record<string, PendingMessage[]>,
                sessionGitStatus: remainingGitStatus as Record<string, GitStatus | null>,
                drafts: remainingDrafts,
                askUserQuestionDrafts: remainingQuestionDrafts,
                sessionListViewData
            };
        }),
        // Friend management methods
        applyFriends: (friends: UserProfile[]) => set((state) => {
            const newFriends: Record<string, UserProfile> = {};
            friends.forEach(friend => {
                newFriends[friend.id] = friend;
            });
            return {
                ...state,
                friends: newFriends,
                friendsLoaded: true
            };
        }),
        getFriend: (userId: string) => {
            return get().friends[userId];
        },
        getAcceptedFriends: () => {
            const friends = get().friends;
            return Object.values(friends).filter(friend => friend.status === 'friend');
        },
        // Shared sessions methods
        applySharedSessions: (sessions) => set((state) => {
            const newSharedSessions = Object.fromEntries(sessions.map(s => [s.id, s]));
            // Register shared sessions with project manager so git status lookups work
            for (const s of sessions) {
                projectManager.addSession(s);
            }
            return {
                ...state,
                sharedSessions: newSharedSessions,
                sharedSessionsLoaded: true,
                sessionListViewData: buildSessionListViewData(state.sessions, newSharedSessions)
            };
        }),
        addSharedSession: (session) => set((state) => {
            const newSharedSessions = { ...state.sharedSessions, [session.id]: session };
            projectManager.addSession(session);
            return {
                ...state,
                sharedSessions: newSharedSessions,
                sessionListViewData: buildSessionListViewData(state.sessions, newSharedSessions)
            };
        }),
        updateSharedSessionAccessLevel: (sessionId, accessLevel) => set((state) => {
            const session = state.sharedSessions[sessionId];
            if (!session) return state;
            const newSharedSessions = {
                ...state.sharedSessions,
                [sessionId]: { ...session, accessLevel }
            };
            return {
                ...state,
                sharedSessions: newSharedSessions,
                sessionListViewData: buildSessionListViewData(state.sessions, newSharedSessions)
            };
        }),
        updateSharedSessionActivity: (sessionId, active, activeAt, thinking, hibernated, hibernatedAt) => set((state) => {
            const session = state.sharedSessions[sessionId];
            if (!session) return state;
            const presence = resolveSessionOnlineState({ active, activeAt });
            const nextHibernated = hibernated !== undefined ? hibernated : session.hibernated;
            const nextHibernatedAt = hibernatedAt !== undefined ? hibernatedAt : session.hibernatedAt;
            if (
                session.active === active
                && session.activeAt === activeAt
                && session.thinking === thinking
                && session.hibernated === nextHibernated
                && session.hibernatedAt === nextHibernatedAt
            ) return state;
            const newSharedSessions = {
                ...state.sharedSessions,
                [sessionId]: {
                    ...session,
                    active,
                    activeAt,
                    thinking,
                    thinkingAt: activeAt,
                    presence,
                    ...(hibernated !== undefined ? { hibernated } : {}),
                    ...(hibernatedAt !== undefined ? { hibernatedAt } : {}),
                }
            };
            return {
                ...state,
                sharedSessions: newSharedSessions,
                sessionListViewData: buildSessionListViewData(state.sessions, newSharedSessions)
            };
        }),
        removeSharedSession: (sessionId) => set((state) => {
            const { [sessionId]: _, ...rest } = state.sharedSessions;
            return {
                ...state,
                sharedSessions: rest,
                sessionListViewData: buildSessionListViewData(state.sessions, rest)
            };
        }),
        // User cache methods
        applyUsers: (users: Record<string, UserProfile | null>) => set((state) => ({
            ...state,
            users: { ...state.users, ...users }
        })),
        getUser: (userId: string) => {
            return get().users[userId];  // Returns UserProfile | null | undefined
        },
        assumeUsers: async (userIds: string[]) => {
            // This will be implemented in sync.ts as it needs access to credentials
            // Just a placeholder here for the interface
            const { sync } = await import('./sync');
            return sync.assumeUsers(userIds);
        },
        // Feed methods
        applyFeedItems: (items: FeedItem[], hasMore?: boolean) => set((state) => {
            // Always mark feed as loaded even if empty
            if (items.length === 0) {
                return {
                    ...state,
                    ...(hasMore !== undefined ? { feedHasMore: hasMore } : {}),
                    feedLoaded: true  // Mark as loaded even when empty
                };
            }

            // Create a map of existing items for quick lookup
            const existingMap = new Map<string, FeedItem>();
            state.feedItems.forEach(item => {
                existingMap.set(item.id, item);
            });

            // Process new items
            const updatedItems = [...state.feedItems];
            let head = state.feedHead;
            let tail = state.feedTail;

            items.forEach(newItem => {
                // Remove items with same repeatKey if it exists
                if (newItem.repeatKey) {
                    const indexToRemove = updatedItems.findIndex(item =>
                        item.repeatKey === newItem.repeatKey
                    );
                    if (indexToRemove !== -1) {
                        const removedItem = updatedItems[indexToRemove];
                        existingMap.delete(removedItem.id);
                        updatedItems.splice(indexToRemove, 1);
                    }
                }

                // Add or update item
                if (!existingMap.has(newItem.id)) {
                    updatedItems.push(newItem);
                    existingMap.set(newItem.id, newItem);
                }

                // Update head/tail cursors
                if (!head || newItem.counter > parseInt(head.substring(2), 10)) {
                    head = newItem.cursor;
                }
                if (!tail || newItem.counter < parseInt(tail.substring(2), 10)) {
                    tail = newItem.cursor;
                }
            });

            // Sort by counter (desc - newest first)
            updatedItems.sort((a, b) => b.counter - a.counter);

            return {
                ...state,
                feedItems: updatedItems,
                feedHead: head,
                feedTail: tail,
                ...(hasMore !== undefined ? { feedHasMore: hasMore } : {}),
                feedLoaded: true  // Mark as loaded after first fetch
            };
        }),
        replaceFeedItems: (items: FeedItem[], hasMore?: boolean) => set((state) => {
            let head: string | null = null;
            let tail: string | null = null;
            items.forEach(item => {
                if (!head || item.counter > parseInt(head.substring(2), 10)) {
                    head = item.cursor;
                }
                if (!tail || item.counter < parseInt(tail.substring(2), 10)) {
                    tail = item.cursor;
                }
            });
            const sorted = [...items].sort((a, b) => b.counter - a.counter);
            return {
                ...state,
                feedItems: sorted,
                feedHead: head,
                feedTail: tail,
                ...(hasMore !== undefined ? { feedHasMore: hasMore } : {}),
                feedLoaded: true
            };
        }),
        removeFeedItem: (itemId: string) => set((state) => ({
            ...state,
            feedItems: state.feedItems.filter(item => item.id !== itemId)
        })),
        markFeedItemRead: (itemId: string) => set((state) => ({
            ...state,
            feedItems: state.feedItems.map(item =>
                item.id === itemId ? { ...item, badge: false } : item
            )
        })),
        markFeedItemUnread: (itemId: string) => set((state) => ({
            ...state,
            feedItems: state.feedItems.map(item =>
                item.id === itemId ? { ...item, badge: true } : item
            )
        })),
        updateFeedItemMeta: (itemId: string, meta: Record<string, unknown> | null) => set((state) => ({
            ...state,
            feedItems: state.feedItems.map(item =>
                item.id === itemId ? { ...item, meta } : item
            )
        })),
        markAllNoticesRead: () => set((state) => ({
            ...state,
            feedItems: state.feedItems.map(item =>
                item.body.kind === 'notice' && item.badge ? { ...item, badge: false } : item
            )
        })),
        removeReadNotices: () => set((state) => ({
            ...state,
            feedItems: state.feedItems.filter(item =>
                !(item.body.kind === 'notice' && !item.badge)
            )
        })),
        clearFeed: () => set((state) => ({
            ...state,
            feedItems: [],
            feedHead: null,
            feedTail: null,
            feedHasMore: false,
            feedLoaded: false,  // Reset loading flag
            friendsLoaded: false  // Reset loading flag
        })),
        // DooTask methods
        setDootaskProfile: (profile) => {
            const prev = get().dootaskProfile;
            const isSameAccount = prev && profile
                && prev.serverUrl === profile.serverUrl
                && prev.userId === profile.userId;

            saveDooTaskProfile(profile);

            if (isSameAccount) {
                // Same account (token refresh): keep existing data
                set((state) => ({
                    ...state,
                    dootaskProfile: profile,
                    dootaskError: null,
                }));
            } else {
                // Account switch or first login: clear all data
                dootaskTasksCache.clear();
                dootaskTasksRequestSeq++;
                clearDooTaskUserCache();
                clearDooTaskProjects();
                clearDooTaskPriorities();
                clearDooTaskColumns();
                set((state) => ({
                    ...state,
                    dootaskProfile: profile,
                    dootaskError: null,
                    dootaskTasks: [],
                    dootaskLoading: false,
                    dootaskLoadingMore: false,
                    dootaskPager: DOOTASK_DEFAULT_PAGER,
                    dootaskProjects: [],
                    dootaskProjectsFetchedAt: null,
                    dootaskUserCache: {},
                    dootaskUserAvatars: {},
                    dootaskUserDisabledAt: {},
                    dootaskUserCacheFetchedAt: null,
                    dootaskTaskDetailCache: {},
                    dootaskPriorities: [],
                    dootaskPrioritiesFetchedAt: null,
                    dootaskColumns: {},
                    dootaskColumnsFetchedAt: {},
                }));
            }
        },

        fetchDootaskProjects: async () => {
            const { dootaskProfile } = get();
            if (!dootaskProfile) return;
            const profileKey = `${dootaskProfile.serverUrl}|${dootaskProfile.userId}|${dootaskProfile.token}`;
            try {
                const res = await dootaskFetchProjects(dootaskProfile.serverUrl, dootaskProfile.token);
                const cur = get().dootaskProfile;
                if (!cur || `${cur.serverUrl}|${cur.userId}|${cur.token}` !== profileKey) return; // account switched
                if (res.ret === 1) {
                    const projects = (res.data?.data || res.data || []).map((p: any) => ({
                        id: p.id, name: p.name
                    }));
                    const now = Date.now();
                    saveDooTaskProjects(projects, now);
                    set((state) => ({ ...state, dootaskProjects: projects, dootaskProjectsFetchedAt: now }));
                }
            } catch {
                // silent — projects are supplementary
            }
        },

        refreshDootaskProjects: async () => {
            set((state) => ({ ...state, dootaskProjectsFetchedAt: null }));
            await get().fetchDootaskProjects();
        },

        fetchDootaskPriorities: async () => {
            const { dootaskProfile } = get();
            if (!dootaskProfile) return;
            const profileKey = `${dootaskProfile.serverUrl}|${dootaskProfile.userId}|${dootaskProfile.token}`;
            try {
                const res = await dootaskFetchPriorities(dootaskProfile.serverUrl, dootaskProfile.token);
                const cur = get().dootaskProfile;
                if (!cur || `${cur.serverUrl}|${cur.userId}|${cur.token}` !== profileKey) return;
                if (res.ret === 1) {
                    const priorities: DooTaskPriority[] = (res.data || []).map((p: any) => ({
                        priority: p.priority,
                        name: p.name,
                        color: p.color,
                        days: p.days ?? 0,
                        is_default: p.is_default,
                    }));
                    const now = Date.now();
                    saveDooTaskPriorities(priorities, now);
                    set((state) => ({ ...state, dootaskPriorities: priorities, dootaskPrioritiesFetchedAt: now }));
                }
            } catch {
                // silent
            }
        },

        fetchDootaskColumns: async (projectId: number) => {
            const { dootaskProfile } = get();
            if (!dootaskProfile) return;
            const profileKey = `${dootaskProfile.serverUrl}|${dootaskProfile.userId}|${dootaskProfile.token}`;
            try {
                const res = await dootaskFetchProjectColumns(dootaskProfile.serverUrl, dootaskProfile.token, projectId);
                const cur = get().dootaskProfile;
                if (!cur || `${cur.serverUrl}|${cur.userId}|${cur.token}` !== profileKey) return;
                if (res.ret === 1) {
                    const rawCols = res.data?.data || res.data || [];
                    const cols: DooTaskColumn[] = (Array.isArray(rawCols) ? rawCols : []).map((c: any) => ({
                        id: c.id,
                        name: c.name,
                        sort: c.sort ?? 0,
                    }));
                    const now = Date.now();
                    const updatedColumns = { ...get().dootaskColumns, [projectId]: cols };
                    const updatedFetchedAt = { ...get().dootaskColumnsFetchedAt, [projectId]: now };
                    saveDooTaskColumns(updatedColumns, updatedFetchedAt);
                    set((state) => ({ ...state, dootaskColumns: updatedColumns, dootaskColumnsFetchedAt: updatedFetchedAt }));
                }
            } catch {
                // silent
            }
        },

        fetchDootaskTasks: async (opts) => {
            const { dootaskProfile, dootaskFilters, dootaskPager, dootaskLoadingMore } = get();
            if (!dootaskProfile) return;
            const loadMore = opts?.loadMore ?? false;
            if (loadMore && dootaskLoadingMore) return;
            const page = loadMore ? dootaskPager.page + 1 : 1;
            const profileKey = `${dootaskProfile.serverUrl}|${dootaskProfile.userId}|${dootaskProfile.token}`;
            const cacheKey = dootaskTasksCacheKey(dootaskProfile, dootaskFilters);
            const requestSeq = loadMore ? dootaskTasksRequestSeq : ++dootaskTasksRequestSeq;
            // Drop responses for another account, another filter set, or a
            // superseded first-page request.
            const isCurrent = () => {
                const state = get();
                const cur = state.dootaskProfile;
                return !!cur
                    && `${cur.serverUrl}|${cur.userId}|${cur.token}` === profileKey
                    && sameDootaskFilters(state.dootaskFilters, dootaskFilters)
                    && dootaskTasksRequestSeq === requestSeq;
            };

            if (loadMore) {
                set((state) => ({ ...state, dootaskLoadingMore: true, dootaskError: null }));
            } else {
                // With a cached first page the list stays visible and revalidates silently.
                const hasCache = cacheKey !== null && dootaskTasksCache.has(cacheKey);
                set((state) => ({ ...state, dootaskLoading: !hasCache, dootaskLoadingMore: false, dootaskError: null }));
            }
            const loadingKey = loadMore ? 'dootaskLoadingMore' : 'dootaskLoading';
            try {
                const keys: Record<string, string> = {};
                const search = dootaskFilters.search?.trim();
                if (dootaskFilters.status && dootaskFilters.status !== 'all') {
                    keys['status'] = dootaskFilters.status;
                }
                if (search) {
                    keys['name'] = search;
                }
                const ownerParam = dootaskFilters.role === 'owner' ? 1 : dootaskFilters.role === 'assist' ? 0 : undefined;
                const res = await dootaskFetchTasks(dootaskProfile.serverUrl, dootaskProfile.token, {
                    page,
                    pagesize: dootaskPager.pagesize,
                    project_id: dootaskFilters.projectId,
                    parent_id: -1,
                    keys: Object.keys(keys).length > 0 ? keys : undefined,
                    time: dootaskFilters.time,
                    owner: ownerParam,
                    with_extend: 'project_name,column_name',
                });

                if (!isCurrent()) return;

                if (res.ret === -1 || /身份已失效|请登录后继续/.test(res.msg)) {
                    set((state) => ({ ...state, [loadingKey]: false, dootaskError: 'token_expired' }));
                    return;
                }

                if (res.ret === 1) {
                    const newTasks: DooTaskItem[] = res.data.data || [];
                    set((state) => {
                        const pager: DooTaskPager = {
                            ...state.dootaskPager,
                            page: res.data.current_page,
                            total: res.data.total,
                            hasMore: res.data.current_page < res.data.last_page,
                        };
                        // Only the first page is cached so a cold start never shows more
                        // rows than the background refresh will return.
                        if (!loadMore && cacheKey) dootaskTasksCache.set(cacheKey, { tasks: newTasks, pager });
                        return {
                            ...state,
                            dootaskTasks: loadMore ? [...state.dootaskTasks, ...newTasks] : newTasks,
                            [loadingKey]: false,
                            dootaskPager: pager,
                        };
                    });
                } else {
                    set((state) => ({ ...state, [loadingKey]: false, dootaskError: res.msg }));
                }
            } catch (e) {
                if (!isCurrent()) return;
                set((state) => ({
                    ...state,
                    [loadingKey]: false,
                    dootaskError: e instanceof Error ? e.message : 'Failed to load tasks',
                }));
            }
        },

        setDootaskFilter: (filters) => {
            set((state) => {
                const nextFilters = { ...state.dootaskFilters, ...filters };
                if (sameDootaskFilters(state.dootaskFilters, nextFilters)) {
                    return { ...state, dootaskFilters: nextFilters };
                }
                // Show the new filter's cached first page right away; callers
                // follow up with a refresh that revalidates it.
                const cached = readDootaskTasksCache(state.dootaskProfile, nextFilters);
                return {
                    ...state,
                    dootaskFilters: nextFilters,
                    dootaskTasks: cached?.tasks ?? [],
                    dootaskPager: cached?.pager ?? DOOTASK_DEFAULT_PAGER,
                    dootaskLoadingMore: false,
                };
            });
        },

        setDootaskLastSelection: (projectId: number, columnId: number) => {
            set((state) => ({
                ...state,
                dootaskLastProjectId: projectId,
                dootaskLastColumnId: columnId,
            }));
        },

        fetchDootaskUsers: async (userIds) => {
            const { dootaskProfile, dootaskUserCache, dootaskUserCacheFetchedAt } = get();
            if (!dootaskProfile || userIds.length === 0) return dootaskUserCache;

            // If cache expired (>10 min), re-fetch all requested IDs; otherwise only missing ones
            // Also re-fetch users whose avatar or disabledAt status is missing from cache (e.g. after upgrade)
            const expired = !dootaskUserCacheFetchedAt || Date.now() - dootaskUserCacheFetchedAt >= 600_000;
            const avatarCache = get().dootaskUserAvatars;
            const disabledAtCache = get().dootaskUserDisabledAt;
            const missingIds = expired
                ? userIds
                : userIds.filter((id) => !(id in dootaskUserCache) || !(id in avatarCache) || !(id in disabledAtCache));
            if (missingIds.length === 0) return dootaskUserCache;

            const profileKey = `${dootaskProfile.serverUrl}|${dootaskProfile.userId}|${dootaskProfile.token}`;
            try {
                const res = await dootaskFetchUsersBasic(dootaskProfile.serverUrl, dootaskProfile.token, missingIds);
                const cur = get().dootaskProfile;
                if (!cur || `${cur.serverUrl}|${cur.userId}|${cur.token}` !== profileKey) return get().dootaskUserCache; // account switched
                if (res.ret === 1 && Array.isArray(res.data)) {
                    const newEntries: Record<number, string> = {};
                    const newAvatars: Record<number, string | null> = {};
                    const newDisabledAt: Record<number, string | null> = {};
                    for (const u of res.data) {
                        if (u.userid) {
                            newEntries[u.userid] = u.nickname || '';
                            newAvatars[u.userid] = u.userimg || null;
                            newDisabledAt[u.userid] = u.disable_at || null;
                        }
                    }
                    // When expired, strip requested IDs from old cache before merging
                    // so IDs not returned by API don't retain stale values
                    const oldCache = get().dootaskUserCache;
                    const base = expired
                        ? Object.fromEntries(Object.entries(oldCache).filter(([id]) => !missingIds.includes(Number(id))))
                        : oldCache;
                    const merged = { ...base, ...newEntries };
                    const mergedAvatars = { ...get().dootaskUserAvatars, ...newAvatars };
                    const mergedDisabledAt = { ...get().dootaskUserDisabledAt, ...newDisabledAt };
                    const now = Date.now();
                    saveDooTaskUserCache(merged, mergedAvatars, mergedDisabledAt, now);
                    set((state) => ({ ...state, dootaskUserCache: merged, dootaskUserAvatars: mergedAvatars, dootaskUserDisabledAt: mergedDisabledAt, dootaskUserCacheFetchedAt: now }));
                    return merged;
                }
            } catch { /* silent */ }
            return get().dootaskUserCache;
        },

        updateDootaskTask: (taskId, updates) => {
            const { dootaskProfile, dootaskFilters } = get();
            const cacheKey = dootaskTasksCacheKey(dootaskProfile, dootaskFilters);
            const cachedList = cacheKey ? dootaskTasksCache.get(cacheKey) : undefined;
            if (cacheKey && cachedList?.tasks.some((t) => t.id === taskId)) {
                dootaskTasksCache.set(cacheKey, {
                    ...cachedList,
                    tasks: cachedList.tasks.map((t) => t.id === taskId ? { ...t, ...updates } : t),
                });
            }
            set((state) => {
                const idx = state.dootaskTasks.findIndex((t) => t.id === taskId);
                const newState: Partial<StorageState> = {};

                // Update task in list
                if (idx !== -1) {
                    const updated = [...state.dootaskTasks];
                    updated[idx] = { ...updated[idx], ...updates };
                    newState.dootaskTasks = updated;
                }

                // Update task in detail cache (so detail page reacts too)
                const cached = state.dootaskTaskDetailCache[taskId];
                if (cached) {
                    newState.dootaskTaskDetailCache = {
                        ...state.dootaskTaskDetailCache,
                        [taskId]: { ...cached, task: { ...cached.task, ...updates } },
                    };
                }

                return Object.keys(newState).length > 0 ? { ...state, ...newState } : state;
            });
        },

        clearDootaskData: () => {
            saveDooTaskProfile(null);
            dootaskTasksCache.clear();
            dootaskTasksRequestSeq++;
            clearDooTaskUserCache();
            clearDooTaskProjects();
            clearDooTaskPriorities();
            clearDooTaskColumns();
            set((state) => ({
                ...state,
                dootaskProfile: null,
                dootaskTasks: [],
                dootaskProjects: [],
                dootaskLoading: false,
                dootaskLoadingMore: false,
                dootaskError: null,
                dootaskFilters: DOOTASK_DEFAULT_FILTERS,
                dootaskPager: DOOTASK_DEFAULT_PAGER,
                dootaskUserCache: {},
                dootaskUserAvatars: {},
                dootaskUserDisabledAt: {},
                dootaskTaskDetailCache: {},
                dootaskProjectsFetchedAt: null,
                dootaskUserCacheFetchedAt: null,
                dootaskLastProjectId: null,
                dootaskLastColumnId: null,
                dootaskPriorities: [],
                dootaskPrioritiesFetchedAt: null,
                dootaskColumns: {},
                dootaskColumnsFetchedAt: {},
            }));
        },

        // Registered repos
        setRegisteredRepos: (machineId: string, repos: RegisteredRepo[], version: number) => set((state) => {
            const updatedRepos = { ...state.registeredRepos, [machineId]: repos };
            const updatedVersions = { ...state.registeredReposVersions, [machineId]: version };
            saveRegisteredReposLocal(updatedRepos, updatedVersions);
            return { registeredRepos: updatedRepos, registeredReposVersions: updatedVersions };
        }),
    }
});

// On Web / macOS desktop, bulk DooTask caches live in IndexedDB rather than localStorage.
// Hydrate them asynchronously without clobbering fresher server responses.
if (isWebCacheStoreAvailable()) {
    void Promise.all([
        loadDooTaskProjectsAsync(),
        loadDooTaskUserCacheAsync(),
        loadDooTaskPrioritiesAsync(),
        loadDooTaskColumnsAsync(),
    ]).then(([projects, users, priorities, columns]) => {
        storage.setState((state) => {
            if (!state.dootaskProfile) return state;
            const patch: Partial<StorageState> = {};
            if (state.dootaskProjectsFetchedAt === null && projects.fetchedAt !== null) {
                patch.dootaskProjects = projects.projects;
                patch.dootaskProjectsFetchedAt = projects.fetchedAt;
            }
            if (state.dootaskUserCacheFetchedAt === null && users.fetchedAt !== null) {
                patch.dootaskUserCache = users.cache;
                patch.dootaskUserAvatars = users.avatars;
                patch.dootaskUserDisabledAt = users.disabledAt;
                patch.dootaskUserCacheFetchedAt = users.fetchedAt;
            }
            if (state.dootaskPrioritiesFetchedAt === null && priorities.fetchedAt !== null) {
                patch.dootaskPriorities = priorities.priorities as DooTaskPriority[];
                patch.dootaskPrioritiesFetchedAt = priorities.fetchedAt;
            }
            if (Object.keys(state.dootaskColumnsFetchedAt).length === 0 && Object.keys(columns.fetchedAt).length > 0) {
                patch.dootaskColumns = columns.columns as Record<number, DooTaskColumn[]>;
                patch.dootaskColumnsFetchedAt = columns.fetchedAt;
            }
            return Object.keys(patch).length > 0 ? patch : state;
        });
    }).catch(() => { /* best effort */ });
}

let cachedLegacySessionsRef: Record<string, Session> | null = null;
let cachedLegacySessionsData: SessionListItem[] = [];

/**
 * Lazily derives the legacy `['online', ...active, 'offline', ...inactive]` session list
 * from `state.sessions` only when a consumer screen (e.g. `/new` or `/machine/[id]`) reads it,
 * instead of eagerly re-sorting all 1k+ sessions inside `applySessions` on every websocket tick.
 */
export function selectSessionsData(state: Pick<StorageState, 'isDataReady' | 'sessions'>): SessionListItem[] | null {
    if (!state.isDataReady) return null;
    if (state.sessions === cachedLegacySessionsRef) {
        return cachedLegacySessionsData;
    }
    const activeSessions: Session[] = [];
    const inactiveSessions: Session[] = [];
    for (const id in state.sessions) {
        const session = state.sessions[id];
        if (!session) continue;
        if (isSessionActive(session)) {
            activeSessions.push(session);
        } else {
            inactiveSessions.push(session);
        }
    }
    activeSessions.sort((a, b) => b.createdAt - a.createdAt);
    inactiveSessions.sort((a, b) => b.createdAt - a.createdAt);

    const nextListData: SessionListItem[] = [];
    if (activeSessions.length > 0) {
        nextListData.push('online');
        nextListData.push(...activeSessions);
    }
    if (inactiveSessions.length > 0) {
        nextListData.push('offline');
        nextListData.push(...inactiveSessions);
    }
    cachedLegacySessionsRef = state.sessions;
    cachedLegacySessionsData = nextListData;
    return nextListData;
}

export function useSessions() {
    return storage(useShallow(selectSessionsData));
}

export function useSession(id: string): Session | null {
    return storage(useShallow((state) => state.sessions[id] ?? state.sharedSessions[id] ?? null));
}

/**
 * Subscribe to whether a session currently has a non-empty draft. Drafts live in
 * their own map (not on the Session object), so list rows read draft presence here.
 */
export function useSessionHasDraft(sessionId: string): boolean {
    return storage((state) => !!state.drafts[sessionId]);
}

/**
 * Non-hook version: look up a session by ID from both owned and shared sessions.
 */
export function getSession(id: string): Session | undefined {
    const state = storage.getState();
    return state.sessions[id] ?? state.sharedSessions[id];
}

const emptyArray: unknown[] = [];
const emptyPendingQueue: PendingMessage[] = [];
const emptyFoldsMap: Record<string, DecryptedSessionFold> = {};

export function useSessionFolds(sessionId: string): Record<string, DecryptedSessionFold> {
    return storage((state) => state.sessionMessages[sessionId]?.folds ?? emptyFoldsMap);
}

export function useSessionMessages(sessionId: string): { messages: Message[], isLoaded: boolean, hasMore: boolean, fetchVersion: number, windowGeneration: number } {
    return storage(useShallow((state) => {
        const session = state.sessionMessages[sessionId];
        return {
            messages: session?.messages ?? emptyArray,
            isLoaded: session?.isLoaded ?? false,
            hasMore: session?.hasMore ?? false,
            fetchVersion: session?.fetchVersion ?? 0,
            windowGeneration: session?.windowGeneration ?? 0,
        };
    }));
}

// Dedicated selector so consumers of the (heavy) useSessionMessages list don't
// re-render when only the bootstrap-fetch flag flips. See SessionView's refreshing indicator.
export function useSessionMessagesFetching(sessionId: string): boolean {
    return storage((state) => !!state.sessionMessagesFetching[sessionId]);
}

export function useSessionHasScheduled(sessionId: string): boolean {
    return storage((state) => state.scheduledSessions[sessionId] !== undefined);
}

export function useSessionNextScheduledAt(sessionId: string): number | null {
    return storage((state) => state.scheduledSessions[sessionId] ?? null);
}

// Whether the session's agent can take a queued message into the running turn ("插话")
export function useSessionCanSteer(sessionId: string): boolean {
    return storage((state) => state.sessionCapabilities[sessionId]?.capabilities.canSteer === true);
}

// Whether the session's agent natively supports isolated `/btw` (`/side`) side questions
export function useSessionSideQuestionCapability(sessionId: string) {
    return storage(useShallow((state) => {
        const capabilities = state.sessionCapabilities[sessionId]?.capabilities;
        return {
            supportsSideQuestion: capabilities?.supportsSideQuestion === true,
            sideQuestionMode: capabilities?.supportsSideQuestion === true ? capabilities.sideQuestionMode : undefined,
        };
    }));
}

export function useSessionPendingMessages(sessionId: string): PendingMessage[] {
    return storage(useShallow((state) => state.sessionPendingMessages[sessionId] ?? emptyPendingQueue));
}

export function useMessage(sessionId: string, messageId: string): Message | null {
    return storage(useShallow((state) => {
        const session = state.sessionMessages[sessionId];
        return session?.messagesMap[messageId] ?? null;
    }));
}

export function useSessionUsage(sessionId: string) {
    return storage(useShallow((state) => {
        const session = state.sessionMessages[sessionId];
        return session?.reducerState?.latestUsage ?? null;
    }));
}

export function useSettings(): Settings {
    return storage(useShallow((state) => state.settings));
}

export function useSessionModeConfig(): SessionModeConfigDocument {
    return storage(useShallow((state) => state.sessionModeConfig));
}

export function useSessionMarkerColor(sessionId: string) {
    return storage(useShallow((state) => state.sessionAppearance.sessions[sessionId]?.color ?? null));
}

export function useSessionPinned(sessionId: string): boolean {
    return storage((state) => state.sessionAppearance.sessions[sessionId]?.pinnedAt !== undefined);
}

/** sessionId -> when it was pinned, for every pinned session. */
export function useSessionPins(): Record<string, number> {
    const entries = storage((state) => state.sessionAppearance.sessions);
    return React.useMemo(() => {
        const pins: Record<string, number> = {};
        for (const [sessionId, entry] of Object.entries(entries)) {
            if (entry.pinnedAt !== undefined) pins[sessionId] = entry.pinnedAt;
        }
        return pins;
    }, [entries]);
}

/** Whether pins have been read from the cloud yet, so the list's order is final. */
export function useSessionAppearanceLoaded(): boolean {
    return storage((state) => state.sessionAppearanceLoaded);
}

/** The last model mode other than `default` this session ran with, else the agent's last used one. */
export function useRememberedModelMode(sessionId: string, agentType: SessionModeAgentType): string | undefined {
    return storage((state) => getSessionModeForSession(state.sessionModeConfig, sessionId)?.lastModelMode
        ?? state.sessionModeConfig.lastUsedByAgent[agentType]?.lastModelMode);
}

export function useSessionModeLastUsed(agentType: SessionModeAgentType) {
    return storage(useShallow((state) => state.sessionModeConfig.lastUsedByAgent[agentType] ?? null));
}

/**
 * The models the most recently updated session of `agent` reported (Qoder's and Antigravity's
 * sessions report the account's), the stand-ins until a machine has listed its own.
 */
export function useLatestSessionModels(agent: AgentChoice | null): Metadata['models'] {
    return storage((state) => {
        let latest: Session | null = null;
        for (const session of Object.values(state.sessions)) {
            const metadata = session.metadata;
            if (!agent || !metadata?.models?.length || resolveSessionModeAgentType(metadata) !== agent) continue;
            if (!latest || session.updatedAt > latest.updatedAt) latest = session;
        }
        return latest?.metadata?.models;
    });
}

export function useSettingMutable<K extends keyof Settings>(name: K): [Settings[K], (value: Settings[K]) => void] {
    const setValue = React.useCallback((value: Settings[K]) => {
        sync.applySettings({ [name]: value });
    }, [name]);
    const value = useSetting(name);
    return [value, setValue];
}

export function useSetting<K extends keyof Settings>(name: K): Settings[K] {
    return storage(useShallow((state) => state.settings[name]));
}

export function useLocalSettings(): LocalSettings {
    return storage(useShallow((state) => state.localSettings));
}

export function useAllMachines(): Machine[] {
    return storage(useShallow((state) => {
        if (!state.isDataReady) return [];
        // Online machines, in the order every machine list shares (settings > machines).
        return sortMachines(Object.values(state.machines).filter((v) => v.active), state.settings.machineOrder);
    }));
}

export function useMachine(machineId: string): Machine | null {
    return storage(useShallow((state) => state.machines[machineId] ?? null));
}

export function useSessionListViewData(): SessionListViewItem[] | null {
    return storage((state) => state.isDataReady ? state.sessionListViewData : null);
}

// Derived once per sessions change for every subscriber, and stable in between.
let disconnectedSessionsCache: { sessions: Record<string, Session>; result: Session[] } | null = null;
function selectDisconnectedSessions(state: { sessions: Record<string, Session> }): Session[] {
    if (disconnectedSessionsCache?.sessions !== state.sessions) {
        const result = Object.values(state.sessions)
            .filter(session => isSessionDisconnected(session))
            .sort((a, b) => b.activeAt - a.activeAt);
        // Most sessions changes touch live sessions only (a streamed batch's usage, say): keep the
        // previous array then, so subscribers don't re-render.
        const previous = disconnectedSessionsCache?.result;
        const unchanged = previous?.length === result.length && result.every((session, i) => session === previous[i]);
        disconnectedSessionsCache = { sessions: state.sessions, result: unchanged && previous ? previous : result };
    }
    return disconnectedSessionsCache.result;
}

// My sessions cut off by their machine dropping, newest first: see isSessionDisconnected.
export function useDisconnectedSessions(): Session[] {
    return storage(selectDisconnectedSessions);
}

export function useAllSessions(): Session[] {
    return storage(useShallow((state) => {
        if (!state.isDataReady) return [];
        return Object.values(state.sessions).sort((a, b) => b.updatedAt - a.updatedAt);
    }));
}

export function useLocalSettingMutable<K extends keyof LocalSettings>(name: K): [LocalSettings[K], (value: LocalSettings[K]) => void] {
    const setValue = React.useCallback((value: LocalSettings[K]) => {
        storage.getState().applyLocalSettings({ [name]: value });
    }, [name]);
    const value = useLocalSetting(name);
    return [value, setValue];
}

// Project management hooks
export function useProjects() {
    return storage(useShallow((state) => state.getProjects()));
}

export function useProject(projectId: string | null) {
    return storage(useShallow((state) => projectId ? state.getProject(projectId) : null));
}

export function useProjectForSession(sessionId: string | null) {
    return storage(useShallow((state) => sessionId ? state.getProjectForSession(sessionId) : null));
}

export function useProjectSessions(projectId: string | null) {
    return storage(useShallow((state) => projectId ? state.getProjectSessions(projectId) : []));
}

export function useProjectGitStatus(projectId: string | null) {
    return storage(useShallow((state) => projectId ? state.getProjectGitStatus(projectId) : null));
}

export function useProjectGitStatusByKey(machineId: string | null, path: string | null) {
    return storage(useShallow((state) => (machineId && path) ? state.getProjectGitStatusByKey(machineId, path) : null));
}

export function useSessionProjectGitStatus(sessionId: string | null) {
    return storage(useShallow((state) => sessionId ? state.getSessionProjectGitStatus(sessionId) : null));
}

export function useLocalSetting<K extends keyof LocalSettings>(name: K): LocalSettings[K] {
    return storage(useShallow((state) => state.localSettings[name]));
}

export function useRealtimeStatus(): 'disconnected' | 'connecting' | 'connected' | 'error' {
    return storage(useShallow((state) => state.realtimeStatus));
}

export function useRealtimeMode(): 'idle' | 'speaking' | 'thinking' {
    return storage(useShallow((state) => state.realtimeMode));
}

export function useRealtimeSessionId(): string | null {
    return storage(useShallow((state) => state.realtimeSessionId));
}

export function useMicrophoneMuted(): boolean {
    return storage(useShallow((state) => state.microphoneMuted));
}

export function useSocketStatus() {
    return storage(useShallow((state) => ({
        status: state.socketStatus,
        lastConnectedAt: state.socketLastConnectedAt,
        lastDisconnectedAt: state.socketLastDisconnectedAt
    })));
}

export function useOrchestratorRunningTaskCount(sessionId: string): number {
    return storage((state) => {
        const byRun = state.orchestratorActivity[sessionId] ?? {};
        return Object.values(byRun).reduce((sum, taskIds) => sum + taskIds.length, 0);
    });
}

export function useOrchestratorHasRuns(sessionId: string): boolean {
    return storage((state) => (state.orchestratorTotalRunCount[sessionId] ?? 0) > 0);
}

export function useOrchestratorActiveRunIds(sessionId: string): string[] {
    return storage(useShallow((state) => Object.keys(state.orchestratorActivity[sessionId] ?? {})));
}

const EMPTY_SCHEDULED_TASKS: DecryptedScheduledTask[] = [];

export function useScheduledTasks(): DecryptedScheduledTask[] {
    return storage((state) => state.scheduledTasks);
}

export function useScheduledTasksLoaded(): boolean {
    return storage((state) => state.scheduledTasksLoaded);
}

export function useScheduledTaskTabTasks(tab: ScheduledTaskListBucket): DecryptedScheduledTask[] {
    const taskIds = storage((state) => state.scheduledTaskTabs[tab].taskIds);
    const scheduledTasks = storage((state) => state.scheduledTasks);
    return React.useMemo(() => {
        if (taskIds.length === 0) return EMPTY_SCHEDULED_TASKS;
        const byId = new Map<string, DecryptedScheduledTask>();
        for (const task of scheduledTasks) {
            byId.set(task.id, task);
        }
        const list: DecryptedScheduledTask[] = [];
        for (const id of taskIds) {
            const task = byId.get(id);
            if (task) list.push(task);
        }
        return list;
    }, [taskIds, scheduledTasks]);
}

export function useScheduledTaskTabMeta(tab: ScheduledTaskListBucket): ScheduledTaskTabState {
    return storage((state) => state.scheduledTaskTabs[tab]);
}

export function useScheduledTasksSummary(): ScheduledTasksSummary | null {
    return storage((state) => state.scheduledTasksSummary);
}

export function useScheduledTask(taskId: string): DecryptedScheduledTask | null {
    return storage((state) => state.scheduledTasks.find((t) => t.id === taskId) ?? null);
}

export function useSessionHasPendingScheduledTask(sessionId: string): boolean {
    return storage((state) => {
        if (state.scheduledTasksSummary) {
            return state.scheduledTasksSummary.pendingReuseSessionIds.includes(sessionId);
        }
        return hasPendingScheduledTaskForSession(sessionId, state.scheduledTasks);
    });
}

export function useScheduledTaskRuns(taskId: string): DecryptedScheduledTaskRun[] {
    return storage((state) => state.scheduledTaskRunsByTaskId[taskId] ?? EMPTY_SCHEDULED_RUNS);
}

export function useScheduledTaskRunsMeta(taskId: string): ScheduledTaskRunsPagination {
    return storage((state) => state.scheduledTaskRunsMetaByTaskId[taskId] ?? EMPTY_SCHEDULED_TASK_RUNS_PAGINATION);
}

const EMPTY_SCHEDULED_RUNS: DecryptedScheduledTaskRun[] = [];

export function useEnabledScheduledTaskCount(): number {
    return storage((state) => (
        state.scheduledTasksSummary
            ? state.scheduledTasksSummary.enabledCount
            : state.scheduledTasks.filter((t) => t.enabled).length
    ));
}

export function useHasRunningScheduledTask(): boolean {
    return storage((state) => (
        state.scheduledTasksSummary
            ? state.scheduledTasksSummary.hasRunning
            : state.scheduledTasks.some((t) => t.lastRunStatus === 'running' || t.lastRunStatus === 'dispatching' || t.lastRunStatus === 'queued')
    ));
}

export function useScheduledTaskLastViewedAt(): Record<string, number> {
    return storage((state) => state.scheduledTaskLastViewedAt);
}

export function useScheduledTasksDot(): ScheduledTaskDot {
    return storage((state) => {
        if (state.scheduledTasksSummary) {
            return state.scheduledTasksSummary.dot;
        }
        return getAggregatedScheduledTaskDot(state.scheduledTasks, state.scheduledTaskLastViewedAt);
    });
}

export function useScheduledTaskTabDot(tab: ScheduledTaskTab): ScheduledTaskDot {
    return storage((state) => {
        const summary = state.scheduledTasksSummary;
        const summaryDot = tab === 'enabled' ? summary?.enabledDot : summary?.inactiveDot;
        if (summaryDot !== undefined) {
            return summaryDot;
        }
        const wantEnabled = tab === 'enabled';
        return getAggregatedScheduledTaskDot(
            state.scheduledTasks.filter((t) => t.enabled === wantEnabled),
            state.scheduledTaskLastViewedAt,
        );
    });
}

export function useUnreadScheduledTaskCount(): number {
    return storage((state) => {
        if (state.scheduledTasksSummary) {
            return state.scheduledTasksSummary.unreadCount;
        }
        return getUnreadScheduledTasks(state.scheduledTasks, state.scheduledTaskLastViewedAt).length;
    });
}

export function useSessionGitStatus(sessionId: string): GitStatus | null {
    return storage(useShallow((state) => state.sessionGitStatus[sessionId] ?? null));
}

export function useIsDataReady(): boolean {
    return storage(useShallow((state) => state.isDataReady));
}

export function useProfile() {
    return storage(useShallow((state) => state.profile));
}

export function useFriends() {
    return storage(useShallow((state) => state.friends));
}

export function useFriendRequests() {
    return storage(useShallow((state) => {
        // Filter friends to get pending requests (where status is 'pending')
        return Object.values(state.friends).filter(friend => friend.status === 'pending');
    }));
}

export function useAcceptedFriends() {
    return storage(useShallow((state) => {
        return Object.values(state.friends).filter(friend => friend.status === 'friend');
    }));
}

export function useFeedItems() {
    return storage(useShallow((state) => state.feedItems));
}
export function useFeedLoaded() {
    return storage((state) => state.feedLoaded);
}
export function useFeedHasMore() {
    return storage((state) => state.feedHasMore);
}
export function useFeedHasBadge() {
    return storage((state) => state.feedItems.some(item => item.badge));
}
export function useUnreadNoticeCount() {
    return storage((state) => {
        let count = 0;
        for (const item of state.feedItems) {
            if (item.body.kind === 'notice' && item.badge) {
                count += 1;
            }
        }
        return count;
    });
}
export function useFriendsLoaded() {
    return storage((state) => state.friendsLoaded);
}

export function useFriend(userId: string | undefined) {
    return storage(useShallow((state) => userId ? state.friends[userId] : undefined));
}

export function useUser(userId: string | undefined) {
    return storage(useShallow((state) => userId ? state.users[userId] : undefined));
}

export function useRequestedFriends() {
    return storage(useShallow((state) => {
        // Filter friends to get sent requests (where status is 'requested')
        return Object.values(state.friends).filter(friend => friend.status === 'requested');
    }));
}

// Shared sessions hooks
// Cached per map reference so unrelated store updates (messages, drafts, machines, UI) never
// re-allocate `Object.values(...)` arrays or scan all sessions for every subscriber.
let sharedSessionsListCache: { sharedSessions: Record<string, Session>; result: Session[] } | null = null;
function selectSharedSessions(state: { sharedSessions: Record<string, Session> }): Session[] {
    if (sharedSessionsListCache?.sharedSessions !== state.sharedSessions) {
        const result = Object.values(state.sharedSessions);
        const previous = sharedSessionsListCache?.result;
        const unchanged = previous?.length === result.length && result.every((session, i) => session === previous[i]);
        sharedSessionsListCache = { sharedSessions: state.sharedSessions, result: unchanged && previous ? previous : result };
    }
    return sharedSessionsListCache.result;
}

export function useSharedSessions() {
    return storage(selectSharedSessions);
}

let ownSessionsSharedByMeCache: { sessions: Record<string, Session>; result: Session[] } | null = null;
function selectOwnSessionsSharedByMe(state: { sessions: Record<string, Session> }): Session[] {
    if (ownSessionsSharedByMeCache?.sessions !== state.sessions) {
        const result: Session[] = [];
        for (const id in state.sessions) {
            if (!Object.prototype.hasOwnProperty.call(state.sessions, id)) continue;
            const session = state.sessions[id];
            if (session.isShared) {
                result.push(session);
            }
        }
        const previous = ownSessionsSharedByMeCache?.result;
        const unchanged = previous?.length === result.length && result.every((session, i) => session === previous[i]);
        ownSessionsSharedByMeCache = { sessions: state.sessions, result: unchanged && previous ? previous : result };
    }
    return ownSessionsSharedByMeCache.result;
}

export function useOwnSessionsSharedByMe() {
    return storage(selectOwnSessionsSharedByMe);
}

export function useSessionAccessLevel(sessionId: string) {
    return storage((state) => state.sharedSessions[sessionId]?.accessLevel);
}

export function useIsSessionOwner(sessionId: string) {
    return storage((state) => !!state.sessions[sessionId] && !state.sharedSessions[sessionId]);
}

// DooTask hooks
export function useDootaskProfile(): DooTaskProfile | null {
    return storage(useShallow((s) => s.dootaskProfile));
}

export function useDootaskTasks() {
    return storage(useShallow((s) => ({
        tasks: s.dootaskTasks,
        loading: s.dootaskLoading,
        loadingMore: s.dootaskLoadingMore,
        error: s.dootaskError,
        pager: s.dootaskPager,
    })));
}

export function useDootaskProjects(): DooTaskProject[] {
    return storage(useShallow((s) => s.dootaskProjects));
}

export function useDootaskFilters(): DooTaskFilters {
    return storage(useShallow((s) => s.dootaskFilters));
}

export function useDootaskUserCache(): Record<number, string> {
    return storage(useShallow((s) => s.dootaskUserCache));
}

export function useDootaskUserAvatars(): Record<number, string | null> {
    return storage(useShallow((s) => s.dootaskUserAvatars));
}

export function useDootaskUserDisabledAt(): Record<number, string | null> {
    return storage(useShallow((s) => s.dootaskUserDisabledAt));
}

export function useDootaskPriorities(): DooTaskPriority[] {
    return storage(useShallow((s) => s.dootaskPriorities));
}

export function useDootaskColumns(projectId: number | null): DooTaskColumn[] {
    return storage(useShallow((s) => (projectId != null ? s.dootaskColumns[projectId] : undefined) ?? []));
}

export function useDootaskLastSelection() {
    return storage(useShallow((s) => ({
        projectId: s.dootaskLastProjectId,
        columnId: s.dootaskLastColumnId,
    })));
}

export function useDootaskTaskDetailCache(taskId: number) {
    return storage(useShallow((s) => s.dootaskTaskDetailCache[taskId] ?? null));
}
