import { cancelListScrollIdle, runWhenListScrollIdle } from '@/utils/listScrollActivity';
import Constants from 'expo-constants';
import { apiSocket } from '@/sync/apiSocket';
import { AuthCredentials } from '@/auth/tokenStorage';
import { Encryption } from '@/sync/encryption/encryption';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { storage, getSession } from './storage';
import { resolveSessionRowThinking } from './thinkingStateMerge';
import { SessionsBootstrapMachine } from './sessionsBootstrapMachine';
import {
    ApiEphemeralUpdateSchema,
    ApiMessage,
    ApiPendingMessage,
    ApiPendingMessageSchema,
    ApiPendingMessagesResponseSchema,
    ApiScheduledSessionsResponseSchema,
    ApiSendOrQueueResponseSchema,
    ApiUpdateContainerSchema
} from './apiTypes';
import type { ApiEphemeralActivityUpdate, ApiUpdateContainer } from './apiTypes';
import { Session, Machine, PendingMessage, SessionCapabilitiesSchema } from './storageTypes';
import type { DecryptedMessage } from './storageTypes';
import { InvalidateSync } from '@/utils/sync';
import { fetchJsonWithHardTimeout } from '@/utils/fetchWithHardTimeout';
import { ActivityUpdateAccumulator, isMinorActivityHeartbeat } from './reducer/activityUpdateAccumulator';
import { randomUUID, getRandomBytes } from 'expo-crypto';
import * as Notifications from 'expo-notifications';
import { deletePushToken, registerPushToken } from './apiPush';
import { PushTokenRegistrationGate } from './pushTokenRegistrationGate';
import { getExpoCompatibilityToken } from './expoCompatibilityToken';
import { acknowledgeDooPushTokenCleanup, registerDooPushIfSupported } from './doopush';
import {
    markExpoFallbackRegistered,
} from './expoPushMigrationState';
import { cleanupSupersededPushTokens } from './pushTokenCleanup';
import { getPushInstallationId } from './pushInstallationId';
import { userAttention } from './userAttention';
import { Platform, AppState } from 'react-native';
import { isRunningOnMac } from '@/utils/platform';
import { isTauriDesktop } from '@/utils/tauri';
import { getCurrentRealtimeSessionId } from '@/realtime/RealtimeSession';
import { NormalizedMessage, normalizeRawMessage, RawRecord, RawRecordSchema, ImageContent } from './typesRaw';
import { uploadChatImages } from './uploadChatImage';
import { LocalImage } from '@/components/ImagePreview';
import { applySettings, Settings, settingsDefaults, settingsParse, SUPPORTED_SCHEMA_VERSION } from './settings';
import { mirrorCrossMachinePolicyToKv } from './crossMachinePolicyKv';
import { Profile, profileParse } from './profile';
import { loadPendingSettings, savePendingSettings, loadSessionLastViewedAt, saveSessionLastViewedAt, loadSessionsCache, saveSessionsCache } from './persistence';
import { initializeTracking, tracking } from '@/track';
import { parseToken } from '@/utils/parseToken';
import { getServerUrl, onServerUrlChanged } from './serverConfig';
import {
    cancelScheduledTaskRun as apiCancelScheduledTaskRun,
    createScheduledTask as apiCreateScheduledTask,
    DEFAULT_SCHEDULED_TASK_RUNS_PAGE_SIZE,
    DEFAULT_SCHEDULED_TASKS_PAGE_SIZE,
    deleteScheduledTask as apiDeleteScheduledTask,
    fetchScheduledTaskDetail as apiFetchScheduledTaskDetail,
    fetchScheduledTaskRuns as apiFetchScheduledTaskRuns,
    fetchScheduledTasks as apiFetchScheduledTasks,
    fetchScheduledTasksPage as apiFetchScheduledTasksPage,
    fetchScheduledTasksSummary as apiFetchScheduledTasksSummary,
    markAllScheduledTasksViewed as apiMarkAllScheduledTasksViewed,
    markScheduledTaskViewed as apiMarkScheduledTaskViewed,
    ScheduledTaskApiError,
    triggerScheduledTaskNow as apiTriggerScheduledTaskNow,
    updateScheduledTask as apiUpdateScheduledTask,
    type DecryptedScheduledTask,
    type DecryptedScheduledTaskRun,
    type ScheduledTaskDetailResponse,
    type ScheduledTaskInput,
    type ScheduledTaskListBucket,
    type ScheduledTaskRunsPage,
    type ScheduledTasksPage,
    type ScheduledTasksSummary,
} from './apiScheduledTasks';
import {
    ALL_SCHEDULED_TASK_BUCKETS,
    getScheduledTaskBucketQuery,
    taskMatchesScheduledTaskBucket,
} from '@/utils/scheduledTaskList';
import { getUnreadScheduledTasks } from '@/utils/scheduledTaskDot';
import { setNativeCredentials } from './nativeCredentials';
import { clearGithubSession } from './github/client';
import { log } from '@/log';
import { signContentPublicKey } from './directShareEncryption';
import { uploadContentPublicKey, fetchSharedSessions as apiFetchSharedSessions } from './apiSharing';
import { gitStatusSync } from './gitStatusSync';
import { projectManager } from './projectManager';
import { AsyncLock } from '@/utils/lock';
import { voiceHooks } from '@/realtime/hooks/voiceHooks';
import { DecryptedSessionFold, Message, MessageJumpTarget, MinimapMessage } from './typesMessage';
import {
    MINIMAP_LOAD_MORE_LOCAL_SCAN,
    MINIMAP_LOAD_MORE_REMOTE_SCAN,
    MINIMAP_LOAD_MORE_STEP_MAX,
    MINIMAP_LOAD_MORE_TARGET,
    MINIMAP_MAX_LOCAL_SCAN,
    MINIMAP_MAX_PROMPTS,
    MINIMAP_MAX_REMOTE_SCAN,
    MINIMAP_MAX_TOTAL_LANDMARKS,
    MINIMAP_REMOTE_PAGE,
    MinimapMessagesResult,
    MinimapSessionState,
    advanceRemoteCursor,
    appendDiscoveredLandmarks,
    applyHeadLocalScan,
    buildMinimapAppendMessages,
    buildMinimapSeedAndOverflow,
    collectMinimapMessage,
    computeMinimapHasMore,
    createMinimapCollector,
    createMinimapSessionState,
    getInitialFullScanBeforeSeq,
    getVisibleMinimapMessages,
    mergeMinimapMessages,
    mergeToolResults,
    minimapCounts,
    minimapFilled,
    minimapKindsFilled,
    popOverflowToOlder,
    shouldRunUnmarkedFullScan,
} from './minimapPagination';
import { EncryptionCache } from './encryption/encryptionCache';
import { buildAppendSystemPrompt } from './prompt/systemPrompt';
import { getDootaskFromServer } from './dootask/api';
import type { SessionEncryption } from './encryption/sessionEncryption';
import { getFriendsList, getUserProfile } from './apiFriends';
import { fetchFeed, markAllNoticesRead as apiMarkAllNoticesRead } from './apiFeed';
import { isUnreadNotice } from '@/utils/inboxFeed';
import { PendingDeletionTracker } from './pendingQueue';
import { FeedItem } from './feedTypes';
import { UserProfile } from './friendTypes';
import {
    FOLD_INDEX_SCHEMA_VERSION,
    FoldLocateResponse,
    FoldSummaryPayloadSchema,
    SessionFoldIndexEntry,
    getClaudeContextWindowOptions,
    isSessionNotificationsMuted,
    resolveModelSelectionForFlavor,
    type MessageAttachment,
} from 'happy-wire';
import { buildSettledFoldIndexCandidates, encryptFoldIndexCandidates } from './foldIndexBuilder';
import { getOrchestratorActivity, getOrchestratorActivityBatch } from './apiOrchestrator';
import { sessionUpdateMetadataFields } from './ops';
import { shouldInvalidateGitStatusOnActivityTransition } from './gitStatusRefreshPolicy';
import { kvGet, kvMutate } from './apiKv';
import {
    SESSION_MODE_CONFIG_KV_KEY,
    applySessionModeConfigPatches,
    createEmptySessionModeConfig,
    decodeSessionModeConfigValue,
    encodeSessionModeConfigValue,
    normalizeSessionModeConfig,
    type SessionModeAgentType,
    type SessionModeConfigPatch,
} from './sessionModeConfig';
import {
    SESSION_APPEARANCE_KV_KEY,
    applySessionAppearancePatches,
    createEmptySessionAppearance,
    decodeSessionAppearanceValue,
    encodeSessionAppearanceValue,
    normalizeSessionAppearance,
    type SessionAppearancePatch,
    type SessionMarkerColor,
} from './sessionAppearance';
import { messageRepository } from './messagesStore/messageRepository';
import type { ResourcePageRow, ResourcePageSource } from './sessionResources';
import {
    buildCoverageStatePatch,
    canServeCachedOlderPage,
    clampForwardMaxSeq,
    getCachedOlderPageUiHasMore,
    getKnownContiguousMaxSeq,
    getKnownContiguousMinSeq,
    isPageInsideKnownCoverage,
    isRangeHydratedInCache,
    mergeOldestLoadedSeq,
    resolveNewerCoveragePatch,
} from './messagesStore/common';
import {
    classifyLiveWebSocketMessage,
    fetchIncrementalMessagesBounded,
    INCREMENTAL_CATCH_UP_PAGE_LIMIT,
    MAX_INCREMENTAL_CATCH_UP_PAGES,
    mergeUniqueApiMessagesById,
    resolveTailJumpCursor,
    shouldDeferLocalBootstrap,
} from './messageSyncCatchUp';
import type { MessageIndexPage, MessagePage, SessionMessageCacheState, SessionMessageCacheStatePatch } from './messagesStore/types';
import {
    cachedMessageMatchesQuery,
    cachedMessageSnippet,
    cachedVisibleMessageSearchText,
    countCachedMessageSubstringMatches,
    extractCachedMessageText,
    isReasoningRecord,
    normalizeCachedMessageSearchText,
    type CachedMessageSearchEntry,
    type CachedMessageSearchMatch,
} from './messagesStore/cachedMessageSearch';
import { emitDesktopFeedNotice, emitDesktopMessages } from '@/desktop/desktopEvents';

type PermissionMode = NonNullable<Session['permissionMode']>;

type SessionMessageDispatchTask = {
    reason: string;
    generation: number;
    run: () => Promise<void> | void;
    resolve: () => void;
};

type PreparedNewMessageUpdate = {
    updateData: ApiUpdateContainer;
    lastMessage: NormalizedMessage | null;
    isTaskComplete: boolean;
    isTaskStarted: boolean;
};

/**
 * Why a send failed, so the UI can name the real cause instead of inferring
 * "image upload failed" from the mere presence of attachments.
 *
 * - image-upload: an attached image could not be uploaded
 * - no-access: the server refused the session (deleted, or sharing revoked)
 * - network: no attempt got a response (timeout / offline)
 * - send: the request reached the server and was otherwise rejected
 */
export type SendFailureReason = 'image-upload' | 'no-access' | 'network' | 'send';

type SendMessageResult = {
    success: boolean;
    error?: string;
    reason?: SendFailureReason;
    localId: string;
};

type SendOrQueueResult = (
    { success: true; mode: 'sent'; localId: string; }
    | { success: true; mode: 'queued'; localId: string; pendingId: string; }
    | { success: true; mode: 'scheduled'; localId: string; pendingId: string; deliverAt: number; }
    | { success: false; localId: string; error?: string; reason: SendFailureReason; }
);

type PreparedOutgoingMessage = {
    localId: string;
    encryptedRawRecord: string;
    normalizedMessage: NormalizedMessage | null;
};

/**
 * Failure from the prepare step. `reason` is the UI-facing cause; `error` is the
 * raw string kept for logging.
 */
type PreparedOutgoingMessageFailure = {
    error: string;
    reason: SendFailureReason;
    localId: string;
};

type SessionMessagesResponse = {
    messages?: ApiMessage[];
    folds?: SessionFoldIndexEntry[];
    hasMore?: boolean;
    oldestSeq?: number | null;
    nextBeforeSeq?: number | null;
    view?: 'full' | 'folded';
    /** Said back by a server that filtered the page by it; absent one returned every record */
    landmark?: string;
};

/**
 * Tracks when the user last viewed each session (in-memory only).
 * Used by useSessionStatus to decide if taskCompleted should show a blue dot:
 * blue dot shows only when taskCompleted > lastViewedAt.
 */
export const sessionLastViewedAt = loadSessionLastViewedAt();
const SESSIONS_CACHE_SAVE_DEBOUNCE_MS = 1_000;
const SESSIONS_CACHE_SAVE_MIN_INTERVAL_MS = Platform.OS === 'web' ? 60_000 : 30_000;
const SESSIONS_CACHE_SCROLL_DEFER_MS = 1_500;
const SESSION_LAST_VIEWED_SAVE_DEBOUNCE_MS = 1_500;
let sessionLastViewedSaveTimer: ReturnType<typeof setTimeout> | null = null;
let sessionLastViewedSaveDirty = false;
let sessionLastViewedPageHideRegistered = false;

function flushSessionLastViewedAtSave() {
    if (sessionLastViewedSaveTimer !== null) {
        clearTimeout(sessionLastViewedSaveTimer);
        sessionLastViewedSaveTimer = null;
    }
    if (!sessionLastViewedSaveDirty) return;
    sessionLastViewedSaveDirty = false;
    saveSessionLastViewedAt(sessionLastViewedAt);
}

function scheduleSessionLastViewedAtSave() {
    sessionLastViewedSaveDirty = true;
    if (Platform.OS === 'web' && !sessionLastViewedPageHideRegistered && typeof window !== 'undefined') {
        sessionLastViewedPageHideRegistered = true;
        window.addEventListener('pagehide', flushSessionLastViewedAtSave);
    }
    if (sessionLastViewedSaveTimer !== null) return;
    sessionLastViewedSaveTimer = setTimeout(() => {
        sessionLastViewedSaveTimer = null;
        if (!sessionLastViewedSaveDirty) return;
        sessionLastViewedSaveDirty = false;
        saveSessionLastViewedAt(sessionLastViewedAt);
    }, SESSION_LAST_VIEWED_SAVE_DEBOUNCE_MS);
}

function markSessionViewed(sessionId: string, persist: boolean = true) {
    const state = storage.getState();
    const session = state.sessions[sessionId] ?? state.sharedSessions[sessionId];
    // Use max(now, taskCompleted) to handle clock skew between CLI and app
    const taskCompleted = session?.agentState?.taskCompleted ?? 0;
    const now = Math.max(Date.now(), taskCompleted);

    // Instant local update (no network latency)
    sessionLastViewedAt.set(sessionId, now);
    if (persist) {
        // Debounce MMKV/localStorage serialization so live `update-session` ticks on the
        // currently viewed session don't synchronously JSON.stringify + write localStorage every second.
        scheduleSessionLastViewedAtSave();
    }

    // Sync to other devices via metadata (throttled to avoid feedback loops).
    // Skip for inactive sessions: the server-side metadata update triggers
    // Prisma @updatedAt which would re-sort the session to the top of the
    // inactive list. Local-only update is sufficient for blue dot dismissal.
    // Also skip for sessions shared with me: `completionDismissedAt` lives on
    // the owner's metadata and recipients cannot write it.
    if (session?.metadata && session.active && !session.accessLevel) {
        const existing = session.metadata.completionDismissedAt ?? 0;
        if (now - existing > 5000) {
            sessionUpdateMetadataFields(
                sessionId,
                session.metadata,
                { completionDismissedAt: now },
                session.metadataVersion
            ).catch(() => {
                // Silently ignore - local state already updated, will retry on next view
            });
        }
    }
}

class Sync {
    // Spawned agents (especially in spawn mode) can take noticeable time to connect.
    // Per-session pacing for all message-list updates to avoid autoscroll races across websocket and fetch paths.
    private static readonly MESSAGE_LIST_DISPATCH_INTERVAL_MS = 400;
    // First load for a session should stay bounded; older history is loaded on demand.
    private static readonly INITIAL_MESSAGES_LIMIT = 100;
    private static readonly DEFERRED_LOCAL_BOOTSTRAP_FALLBACK_MS = 1500;
    // Per-request timeout for message fetches. Without it a hung request (socket that never
    // settles) would stall the session's InvalidateSync forever — and invalidate() on a running
    // sync is a no-op, so reopen/retry could never recover it. With it, a stall throws → backoff
    // retries → self-heals.
    private static readonly MESSAGE_FETCH_TIMEOUT_MS = 60000;

    encryption!: Encryption;
    serverID!: string;
    anonID!: string;
    private credentials!: AuthCredentials;
    public encryptionCache = new EncryptionCache();
    private sessionsSync: InvalidateSync;
    private messagesSync = new Map<string, InvalidateSync>();
    // In-flight message fetch aborter per session — lets resetMessagesSync cancel a hung request
    // and lets each request enforce MESSAGE_FETCH_TIMEOUT_MS.
    private messagesFetchAbort = new Map<string, AbortController>();
    // Monotonic token guarding the "refreshing" flag clear: a stale InvalidateSync that unwinds
    // after a reset must not clear a flag that a fresh cycle already re-armed.
    private messagesFetchingToken = new Map<string, number>();
    // Monotonic per-session fetch generation. Bumped by resetMessagesSync; a fetchMessagesV3 run
    // re-checks it after every awaited boundary and bails before mutating sessionLastSeq / the
    // dedupe set / applying, so a stale run that's already past its fetch can't write over a fresh
    // one (stop()/abort only cancel work still inside the network call).
    private messagesFetchGeneration = new Map<string, number>();
    private pendingMessagesSync = new Map<string, InvalidateSync>();
    private pendingMessagesFetchedAt = new Map<string, number>();
    private pendingDeletionTracker = new PendingDeletionTracker();
    private lastSessionsFetchedAt = 0;
    private lastSessionModeConfigFetchedAt = 0;
    private lastOrchestratorActivityBatchFetchedAt = 0;
    private inFlightOrchestratorActivityBatch: Promise<void> | null = null;
    private orchestratorActivityFetchedAt = new Map<string, number>();
    private inFlightOrchestratorActivity = new Map<string, Promise<void>>();
    private sessionReceivedMessages = new Map<string, Set<string>>();
    private messageSyncTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
    /** Monotonic per-session counter guarding message-syncing -> message-synced handoff against overlapping sync waves. */
    private messageSyncGeneration = new Map<string, number>();
    private sessionMessageUpdateQueues = new Map<string, ApiUpdateContainer[]>();
    private sessionMessageQueueRunning = new Set<string>();
    private sessionMessageDispatchQueues = new Map<string, SessionMessageDispatchTask[]>();
    private sessionMessageDispatchRunning = new Set<string>();
    private sessionMessageDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private sessionMessageDispatchLastRunAt = new Map<string, number>();
    private sessionMessageDispatchGeneration = new Map<string, number>();
    /** Idle heartbeats held back until the session's in-flight messages land — see `flushActivityUpdates`. */
    private heldIdleActivity = new Map<string, ApiEphemeralActivityUpdate>();
    /** Client wall-clock time of the newest live WS thinking/activity signal per session, used to avoid clobbering fresh pushes with an earlier HTTP snapshot. */
    private lastThinkingSignalAt = new Map<string, number>();
    private sessionDataKeys = new Map<string, Uint8Array>(); // Store session data encryption keys internally
    // Monotonic token guarding persistent message-cache writes. Bumped before any operation that
    // clears/invalidates a session cache so stale fetch/websocket handlers cannot enqueue writes
    // after the clear and resurrect obsolete messages on the next bootstrap.
    private messageCacheGeneration = new Map<string, number>();
    private messageCacheResetPromises = new Map<string, Promise<void>>();
    /** Per-session minimap traversal state (seed + paginated older landmarks, cursors, tool results). */
    private minimapStates = new Map<string, MinimapSessionState>();
    private static readonly MINIMAP_STATE_CACHE_MAX = 20;
    /** Deduplicates in-flight expandFold requests keyed by `${sessionId}:${foldId}`. */
    private inFlightFoldExpands = new Map<string, Promise<boolean>>();
    /** Tracks fold ids already uploaded or received from server so backfill stays idempotent. */
    private knownRemoteFoldIds = new Map<string, Set<string>>();
    /** Debounce timers for background fold index backfill per session. */
    private foldIndexBackfillTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** One initial remote seed walk per session at a time; refocusing joins the one under way. */
    private minimapRemoteInFlight = new Map<string, Promise<MinimapMessagesResult>>();
    /** One explicit "load older" pagination walk per session at a time. */
    private minimapLoadMoreInFlight = new Map<string, Promise<MinimapMessagesResult>>();
    /** Bumped to abandon a walk (session switch); the run drops its result at the next boundary. */
    private minimapRemoteGeneration = new Map<string, number>();
    // `normalizeRawMessage` runs Zod over the whole raw record, which is the bulk of a minimap
    // scan's cost, and a scan re-runs whenever the local message cache changes — i.e. on every new
    // message — so the result is memoized per message id. Raw records are immutable once persisted
    // and `normalizeRawMessage` reads nothing else that changes at runtime, so the entry stays
    // valid. Only read-only consumers (the minimap scan and the search index) take from this
    // cache: the batch fetch path keeps its own copies because the reducer mutates them.
    private normalizedMessageCache = new Map<string, NormalizedMessage | null>();
    private static readonly NORMALIZED_CACHE_MAX = Platform.OS === 'web' ? 1000 : 2000;
    /** Decrypted local message text used by Command+K search. Invalidated whenever cached rows change. */
    private cachedMessageSearchIndex = new Map<string, { signature: string; entries: CachedMessageSearchEntry[] }>();
    private static readonly MAX_CACHED_MESSAGE_SEARCH_SESSIONS = Platform.OS === 'web' ? 8 : 15;
    // On desktop Web/WKWebView, IndexedDB restores messages in milliseconds; keeping at most 4
    // sessions in RAM (vs 10 on mobile) prevents 1+ GB JSC heap buildup and critical WebKit
    // synchronous memory pressure sweeps after hours of switching across long sessions.
    private static readonly MAX_IN_MEMORY_SESSION_MESSAGES = Platform.OS === 'web' ? 4 : 10;
    private static readonly WEB_FOREGROUND_REFRESH_MIN_AWAY_MS = 15_000;
    private lastBackgroundedAt: number | null = null;
    /** Per-session last-known seq for v3 incremental fetch */
    private sessionLastSeq = new Map<string, number>();
    /** Callbacks to run before applying a sent message (keyed by localId).
     *  Ensures input is cleared before message appears, regardless of whether
     *  the HTTP response or WebSocket echo arrives first. */
    private pendingSendCallbacks = new Map<string, () => void>();
    /** Defer showing no_cli_connection so CLI cold-start has a chance to attach
     *  and clear via message-delivery-cleared before the user sees the badge. */
    private deliveryErrorTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** Per-session lock to serialize fetchMessagesV3 and websocket message application */
    private sessionMessageLocks = new Map<string, AsyncLock>();
    private encryptedSessionDataKeys = new Map<string, string | null>();
    private machineDataKeys = new Map<string, Uint8Array>(); // Store machine data encryption keys internally
    private settingsSync: InvalidateSync;
    private sessionModeConfigSync: InvalidateSync;
    private sessionAppearanceSync: InvalidateSync;
    private profileSync: InvalidateSync;
    private machinesSync: InvalidateSync;
    private pushTokenSync: InvalidateSync;
    private pushTokenRegistrationGate = new PushTokenRegistrationGate();
    private nativeUpdateSync: InvalidateSync;
    private friendsSync: InvalidateSync;
    private friendRequestsSync: InvalidateSync;
    private feedSync: InvalidateSync;
    private scheduledSessionsSync: InvalidateSync;
    private feedFullRefresh = false;
    private sharedSessionsSync: InvalidateSync;
    private activityAccumulator: ActivityUpdateAccumulator;
    private pendingSettings: Partial<Settings> = loadPendingSettings();
    private pendingSessionModePatches: SessionModeConfigPatch[] = [];
    private pendingSessionAppearancePatches: SessionAppearancePatch[] = [];

    // Track which session the user is currently viewing
    private viewingSessionId: string | null = null;
    // The session whose chat is the focused screen. Narrower than `viewingSessionId`, which stays set
    // on the session's other pages (files, info, …): only this one counts as reading it.
    private readingSessionId: string | null = null;
    // Coalesces background (non-viewed) session new-message metadata bumps so dozens of concurrent
    // AI sessions do not trigger per-message SQLite transactions, decryptions, or session-list rebuilds.
    private backgroundMessageSessionUpdates = new Map<string, { createdAt: number; seq: number }>();
    private backgroundMessageFlushTimer: ReturnType<typeof setTimeout> | null = null;
    private static readonly BACKGROUND_MESSAGE_FLUSH_MS = 1000;
    // Coalesces background desktop notification previews on Tauri desktop without writing to IndexedDB,
    // loading `sessionMessages` into RAM, or triggering `fetchMessagesV3` catch-ups for off-screen sessions.
    private backgroundDesktopNotifMessages = new Map<string, ApiMessage[]>();
    private backgroundDesktopNotifTimer: ReturnType<typeof setTimeout> | null = null;
    private static readonly BACKGROUND_DESKTOP_NOTIF_FLUSH_MS = 500;
    private static readonly MAX_BACKGROUND_DESKTOP_NOTIF_PER_SESSION = 32;

    private isSessionActivelyWatched(sessionId: string): boolean {
        return this.viewingSessionId === sessionId
            || this.readingSessionId === sessionId
            || getCurrentRealtimeSessionId() === sessionId;
    }

    private queueBackgroundDesktopNotificationMessage(sessionId: string, message: ApiMessage) {
        if (!isTauriDesktop()) return;
        const state = storage.getState();
        if (!state.localSettings.desktopNotificationsEnabled) return;
        const session = state.sessions[sessionId] ?? state.sharedSessions[sessionId];
        if (session && isSessionNotificationsMuted(session)) return;
        if (!this.encryption.getSessionEncryption(sessionId)) return;

        let queue = this.backgroundDesktopNotifMessages.get(sessionId);
        if (!queue) {
            queue = [];
            this.backgroundDesktopNotifMessages.set(sessionId, queue);
        }
        queue.push(message);
        if (queue.length > Sync.MAX_BACKGROUND_DESKTOP_NOTIF_PER_SESSION) {
            queue.splice(0, queue.length - Sync.MAX_BACKGROUND_DESKTOP_NOTIF_PER_SESSION);
        }
        if (this.backgroundDesktopNotifTimer === null) {
            this.backgroundDesktopNotifTimer = setTimeout(() => {
                this.backgroundDesktopNotifTimer = null;
                void this.flushBackgroundDesktopNotificationMessages();
            }, Sync.BACKGROUND_DESKTOP_NOTIF_FLUSH_MS);
        }
    }

    private flushBackgroundDesktopNotificationMessages = async () => {
        if (this.backgroundDesktopNotifMessages.size === 0) return;
        const pending = new Map(this.backgroundDesktopNotifMessages);
        this.backgroundDesktopNotifMessages.clear();

        const state = storage.getState();
        if (!state.localSettings.desktopNotificationsEnabled) return;

        for (const [sessionId, rawMessages] of pending) {
            if (rawMessages.length === 0) continue;
            const session = state.sessions[sessionId] ?? state.sharedSessions[sessionId];
            if (session && isSessionNotificationsMuted(session)) continue;
            const sessionEncryption = this.encryption.getSessionEncryption(sessionId);
            if (!sessionEncryption) continue;

            try {
                const decryptedMessages = await sessionEncryption.decryptMessages(rawMessages);
                const normalized: NormalizedMessage[] = [];
                for (const decrypted of decryptedMessages) {
                    if (!decrypted) continue;
                    const msg = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);
                    if (msg) {
                        msg.seq = decrypted.seq;
                        msg.sentBy = decrypted.sentBy;
                        msg.sentByName = decrypted.sentByName;
                        normalized.push(msg);
                    }
                }
                if (normalized.length > 0) {
                    emitDesktopMessages({ sessionId, messages: normalized });
                }
            } catch (error) {
                console.warn(`Failed to decrypt background desktop notification batch for ${sessionId}:`, error);
            }
        }
    }

    private queueBackgroundMessageSessionUpdate(sessionId: string, createdAt: number, seq: number) {
        const existing = this.backgroundMessageSessionUpdates.get(sessionId);
        if (!existing || createdAt >= existing.createdAt || seq >= existing.seq) {
            this.backgroundMessageSessionUpdates.set(sessionId, {
                createdAt: existing ? Math.max(existing.createdAt, createdAt) : createdAt,
                seq: existing ? Math.max(existing.seq, seq) : seq,
            });
        }
        if (this.backgroundMessageFlushTimer === null) {
            this.backgroundMessageFlushTimer = setTimeout(() => {
                this.backgroundMessageFlushTimer = null;
                // Re-sorting the session list mid-scroll costs a big commit and moves rows under
                // the reader; the batch keeps accumulating in place until the list settles.
                runWhenListScrollIdle('background-session-updates', () => this.flushBackgroundMessageSessionUpdates());
            }, Sync.BACKGROUND_MESSAGE_FLUSH_MS);
        }
    }

    private flushBackgroundMessageSessionUpdates() {
        if (this.backgroundMessageSessionUpdates.size === 0) return;
        const pending = new Map(this.backgroundMessageSessionUpdates);
        this.backgroundMessageSessionUpdates.clear();

        const state = storage.getState();
        const updates: Session[] = [];
        let missingSession = false;

        for (const [sessionId, meta] of pending) {
            const session = state.sessions[sessionId];
            if (!session) {
                missingSession = true;
                continue;
            }
            const nextUpdatedAt = Math.max(session.updatedAt, meta.createdAt);
            const nextLastMessageAt = Math.max(session.lastMessageAt ?? 0, meta.createdAt);
            const nextSeq = Math.max(session.seq, meta.seq);
            if (
                nextUpdatedAt !== session.updatedAt
                || nextLastMessageAt !== (session.lastMessageAt ?? 0)
                || nextSeq !== session.seq
            ) {
                updates.push({
                    ...session,
                    updatedAt: nextUpdatedAt,
                    lastMessageAt: nextLastMessageAt,
                    seq: nextSeq,
                });
            }
        }

        if (updates.length > 0) {
            this.applySessions(updates);
        }
        if (missingSession) {
            this.sessionsSync.invalidate();
        }
    }

    private getMessageAccountKey(): string | null {
        if (!this.serverID) {
            return null;
        }
        // Keep the durable message-cache namespace stable for the authenticated account.  The
        // server URL is user-editable in self-hosted setups; including it here made a URL change
        // orphan all previous rows and prevented normal cache reuse/cleanup.
        return this.serverID;
    }

    private getLegacyMessageAccountKey(): string | null {
        if (!this.serverID) {
            return null;
        }
        return `${getServerUrl()}|${this.serverID}`;
    }

    // Generic locking mechanism
    private recalculationLockCount = 0;
    private lastRecalculationTime = 0;
    private lastSessionsCursorMs = 0;
    private sessionsBootstrapMachine = new SessionsBootstrapMachine();
    private sessionsCacheSaveTimer: ReturnType<typeof setTimeout> | null = null;
    private lastSessionsCacheSaveAt = 0;

    /**
     * Reconcile the local DooTask connection with the account-scoped copy on
     * Happy Server.  A profile can be removed or replaced by another device,
     * so local presence alone is not authoritative.
     */
    private reconcileDootaskProfile = async () => {
        try {
            const serverProfile = await getDootaskFromServer();

            if (!serverProfile) {
                if (storage.getState().dootaskProfile) {
                    storage.getState().clearDootaskData();
                }
                return;
            }

            const current = storage.getState().dootaskProfile;
            const metadata = current
                && current.serverUrl === serverProfile.serverUrl
                && current.userId === serverProfile.userId
                ? {
                    tokenExpiredAt: current.tokenExpiredAt ?? null,
                    tokenRemainingSeconds: current.tokenRemainingSeconds ?? null,
                    lastCheckedAt: current.lastCheckedAt ?? null,
                }
                : {
                    tokenExpiredAt: null,
                    tokenRemainingSeconds: null,
                    lastCheckedAt: null,
                };

            // Avoid a redundant Zustand update when another device has not
            // changed the profile.  This also prevents needless WS reconnects.
            if (current
                && current.serverUrl === serverProfile.serverUrl
                && current.token === serverProfile.token
                && current.userId === serverProfile.userId
                && current.username === serverProfile.username
                && current.avatar === serverProfile.avatar
                && (current.mcpToken ?? null) === (serverProfile.mcpToken ?? null)
                && (current.mcpTokenId ?? null) === (serverProfile.mcpTokenId ?? null)) {
                return;
            }

            storage.getState().setDootaskProfile({
                ...serverProfile,
                ...metadata,
                mcpToken: serverProfile.mcpToken ?? current?.mcpToken ?? null,
                mcpTokenId: serverProfile.mcpTokenId ?? current?.mcpTokenId ?? null,
            });
        } catch {
            // A transient Happy Server/network failure must not log the user
            // out locally.  The next foreground event retries reconciliation.
        }
    };

    constructor() {
        this.sessionsSync = new InvalidateSync(this.runSessionsSync);
        this.settingsSync = new InvalidateSync(this.syncSettings);
        this.sessionModeConfigSync = new InvalidateSync(this.syncSessionModeConfig);
        this.sessionAppearanceSync = new InvalidateSync(this.syncSessionAppearance);
        this.profileSync = new InvalidateSync(this.fetchProfile);
        this.machinesSync = new InvalidateSync(this.fetchMachines);
        this.nativeUpdateSync = new InvalidateSync(this.fetchNativeUpdate);
        this.friendsSync = new InvalidateSync(this.fetchFriends);
        this.friendRequestsSync = new InvalidateSync(this.fetchFriendRequests);
        this.feedSync = new InvalidateSync(this.fetchFeed);
        this.scheduledSessionsSync = new InvalidateSync(this.fetchScheduledSessions);
        this.sharedSessionsSync = new InvalidateSync(this.fetchSharedSessions);

        const registerPushToken = async () => {
            // Keep push token registration enabled in dev builds too:
            // Android contributors often validate notifications on dev clients.
            await this.pushTokenRegistrationGate.run(
                (signal, startMutation) => this.registerPushToken(signal, startMutation),
            );
        }
        this.pushTokenSync = new InvalidateSync(registerPushToken);
        this.activityAccumulator = new ActivityUpdateAccumulator(this.flushActivityUpdatesWhenScrollIdle, 2000);

        // Web/desktop: an open session left unread while the window was unfocused or idle is read
        // the moment they are back at it.
        userAttention.onPresent(() => {
            if (this.readingSessionId) {
                markSessionViewed(this.readingSessionId);
                this.rerenderSessionRow(this.readingSessionId);
            }
        });

        // Refresh data when app becomes active
        AppState.addEventListener('change', (nextAppState) => {
            if (nextAppState === 'active') {
                const awayMs = this.lastBackgroundedAt !== null ? Date.now() - this.lastBackgroundedAt : null;
                this.lastBackgroundedAt = null;
                log.log('📱 App became active');
                void apiSocket.verifyConnectionOnForeground();
                // Refresh lastViewedAt so blue dot won't flash for the session user is viewing
                if (this.readingSessionId && userAttention.isPresent()) {
                    markSessionViewed(this.readingSessionId);
                    this.rerenderSessionRow(this.readingSessionId);
                }
                // On Web/Safari, quick tab switches (< 15s) while the WebSocket stays connected
                // should not invalidate all 13 sync loops + git status across every session.
                if (
                    Platform.OS === 'web'
                    && awayMs !== null
                    && awayMs < Sync.WEB_FOREGROUND_REFRESH_MIN_AWAY_MS
                    && storage.getState().socketStatus === 'connected'
                ) {
                    return;
                }
                this.profileSync.invalidate();
                this.machinesSync.invalidate();
                this.pushTokenSync.invalidate();
                this.sessionsSync.invalidate();
                this.sessionAppearanceSync.invalidate();
                this.nativeUpdateSync.invalidate();
                this.friendsSync.invalidate();
                this.friendRequestsSync.invalidate();
                this.feedFullRefresh = true;
                this.feedSync.invalidate();
                this.scheduledSessionsSync.invalidate();
                this.sharedSessionsSync.invalidate();
                gitStatusSync.invalidateForSessions([...Object.keys(storage.getState().sessions), ...Object.keys(storage.getState().sharedSessions)]);
                if (this.viewingSessionId) {
                    this.fetchOrchestratorActivity(this.viewingSessionId);
                }

                // Reconcile first so a disconnect made on another device is
                // reflected before any local token refresh can write stale
                // credentials back to the server.
                this.reconcileDootaskProfile().then(() => {
                    const dootaskProfile = storage.getState().dootaskProfile;
                    if (!dootaskProfile || !this.credentials) return;

                    // DooTask token refresh (throttled to 1h)
                    const lastChecked = dootaskProfile.lastCheckedAt
                        ? new Date(dootaskProfile.lastCheckedAt).getTime()
                        : 0;
                    const now = Date.now();
                    const ONE_HOUR = 60 * 60 * 1000;
                    if (now - lastChecked >= ONE_HOUR) {
                        // Refresh token via DooTask API
                        fetch(`${dootaskProfile.serverUrl}/api/users/token/expire?refresh=1`, {
                            method: 'GET',
                            headers: { 'Content-Type': 'application/json', 'dootask-token': dootaskProfile.token },
                        }).then(res => res.json()).then((json: any) => {
                            if (json.ret !== 1) throw new Error('refresh failed');
                            const current = storage.getState().dootaskProfile;
                            if (!current
                                || current.serverUrl !== dootaskProfile.serverUrl
                                || current.userId !== dootaskProfile.userId
                                || current.token !== dootaskProfile.token) {
                                return;
                            }
                            const newToken: string | null = json.data?.token ?? null;
                            const updatedProfile = {
                                ...dootaskProfile,
                                lastCheckedAt: new Date().toISOString(),
                                tokenExpiredAt: json.data?.expired_at ?? null,
                                tokenRemainingSeconds: json.data?.remaining_seconds ?? null,
                                ...(newToken ? { token: newToken } : {}),
                            };
                            storage.getState().setDootaskProfile(updatedProfile);

                            // Sync new token to server if refreshed
                            if (newToken && this.credentials) {
                                fetch(`${getServerUrl()}/v1/connect/dootask`, {
                                    method: 'POST',
                                    headers: {
                                        'Content-Type': 'application/json',
                                        'Authorization': `Bearer ${this.credentials.token}`,
                                    },
                                    body: JSON.stringify({
                                        serverUrl: updatedProfile.serverUrl,
                                        token: updatedProfile.token,
                                        userId: updatedProfile.userId,
                                        username: updatedProfile.username,
                                        avatar: updatedProfile.avatar,
                                    }),
                                }).catch(() => {});
                            }
                        }).catch(() => {
                            // No-op: keep existing data, retry on next foreground resume
                        });
                    }
                }).catch(() => {});
            } else {
                this.lastBackgroundedAt = Date.now();
                flushSessionLastViewedAtSave();
                log.log(`📱 App state changed to: ${nextAppState}`);
            }
        });
    }

    async create(credentials: AuthCredentials, encryption: Encryption) {
        this.credentials = credentials;
        this.encryption = encryption;
        this.anonID = encryption.anonID;
        this.serverID = parseToken(credentials.token);
        await this.#init();

        // Await settings sync to have fresh settings
        await this.settingsSync.awaitQueue();
        await this.sessionModeConfigSync.awaitQueue();
        await this.sessionAppearanceSync.awaitQueue();

        // Await profile sync to have fresh profile
        await this.profileSync.awaitQueue();

        // Upload content public key for direct sharing (fire-and-forget)
        this.#uploadContentPublicKey().catch(() => {});
    }

    async restore(credentials: AuthCredentials, encryption: Encryption) {
        // NOTE: No awaiting anything here, we're restoring from a disk (ie app restarted)
        // Purchases sync is invalidated in #init() and will complete asynchronously
        this.credentials = credentials;
        this.encryption = encryption;
        this.anonID = encryption.anonID;
        this.serverID = parseToken(credentials.token);
        await this.#init();

        // Upload content public key for direct sharing (fire-and-forget)
        this.#uploadContentPublicKey().catch(() => {});
    }

    async #uploadContentPublicKey() {
        if (!this.credentials || !this.encryption) return;
        const seed = decodeBase64(this.credentials.secret, 'base64url');
        const publicKey = this.encryption.contentDataKey; // X25519 public key
        const sig = await signContentPublicKey(publicKey, seed);
        await uploadContentPublicKey(
            this.credentials,
            encodeBase64(publicKey, 'base64'),
            encodeBase64(sig, 'base64')
        );
    }

    async #init() {

        // Subscribe to updates
        this.subscribeToUpdates();

        // Sync initial PostHog opt-out state with stored settings
        if (tracking) {
            const currentSettings = storage.getState().settings;
            if (currentSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }

        // Invalidate sync
        log.log('🔄 #init: Invalidating all syncs');
        this.lastSessionsCursorMs = 0;
        this.lastSessionsFetchedAt = 0;
        this.lastSessionModeConfigFetchedAt = 0;
        this.lastOrchestratorActivityBatchFetchedAt = 0;
        this.orchestratorActivityFetchedAt.clear();
        this.pendingMessagesFetchedAt.clear();
        this.pendingDeletionTracker.clear();
        this.lastThinkingSignalAt.clear();
        this.messageSyncGeneration.clear();
        this.sessionsBootstrapMachine.reset();
        const legacyMessageAccountKey = this.getLegacyMessageAccountKey();
        const messageAccountKey = this.getMessageAccountKey();
        if (legacyMessageAccountKey && messageAccountKey && legacyMessageAccountKey !== messageAccountKey) {
            void messageRepository.clearAccount(legacyMessageAccountKey).catch((error) => {
                console.warn('Failed to clear legacy URL-scoped message cache:', error);
            });
        }

        const cachedSessions = await loadSessionsCache(this.serverID);
        if (cachedSessions) {
            storage.getState().applyCachedSessions(cachedSessions.sessions, cachedSessions.sharedSessions);
            await this.restoreSessionEncryptionFromCache(cachedSessions.sessionDataKeys);
            this.lastSessionsCursorMs = cachedSessions.lastSessionsCursorMs;
            if (this.lastSessionsCursorMs > 0) {
                this.sessionsBootstrapMachine.markReady();
            }
            log.log(`📥 #init: hydrated ${Object.keys(cachedSessions.sessions).length} sessions from cache, cursor=${this.lastSessionsCursorMs}`);
        }

        this.sessionsSync.invalidate();
        this.settingsSync.invalidate();
        this.sessionModeConfigSync.invalidate();
        this.sessionAppearanceSync.invalidate();
        this.profileSync.invalidate();
        this.machinesSync.invalidate();
        this.pushTokenSync.invalidate();
        this.nativeUpdateSync.invalidate();
        this.friendsSync.invalidate();
        this.friendRequestsSync.invalidate();
        this.feedSync.invalidate();
        this.scheduledSessionsSync.invalidate();
        this.sharedSessionsSync.invalidate();
        log.log('🔄 #init: All syncs invalidated');

        // Wait for both sessions and machines to load, then mark as ready
        Promise.all([
            this.sessionsSync.awaitQueue(),
            this.machinesSync.awaitQueue()
        ]).then(() => {
            gitStatusSync.invalidateForSessions([...Object.keys(storage.getState().sessions), ...Object.keys(storage.getState().sharedSessions)]);
            storage.getState().applyReady();
            this.reconcileSessions().catch((error) => {
                console.warn('Failed to reconcile sessions after init:', error);
            });

            // Reconcile even when a local profile exists so another device's
            // disconnect or account switch is reflected here.
            this.reconcileDootaskProfile().catch(() => {});
        }).catch((error) => {
            console.error('Failed to load initial data:', error);
        });
    }

    private restoreSessionEncryptionFromCache = async (encryptedKeys: Record<string, string | null>) => {
        if (!this.encryption) return;

        this.encryptedSessionDataKeys = new Map(Object.entries(encryptedKeys));
        const sessionKeys = new Map<string, Uint8Array | null>();
        for (const [sessionId, encryptedKey] of Object.entries(encryptedKeys)) {
            if (!encryptedKey) {
                sessionKeys.set(sessionId, null);
                continue;
            }

            try {
                const decrypted = await this.encryption.decryptEncryptionKey(encryptedKey);
                if (decrypted) {
                    this.sessionDataKeys.set(sessionId, decrypted);
                    sessionKeys.set(sessionId, decrypted);
                }
            } catch (error) {
                console.warn(`Failed to restore cached session data key for ${sessionId}:`, error);
            }
        }

        await this.encryption.initializeSessions(sessionKeys);
    }

    private getMessageCacheGeneration = (sessionId: string): number => {
        return this.messageCacheGeneration.get(sessionId) ?? 0;
    }

    private bumpMessageCacheGeneration = (sessionId: string): number => {
        const next = this.getMessageCacheGeneration(sessionId) + 1;
        this.messageCacheGeneration.set(sessionId, next);
        // Any cache clear/invalidate must drop the memoized minimap state and cancel active walks too.
        this.cancelRemoteMinimap(sessionId);
        this.minimapStates.delete(sessionId);
        this.cachedMessageSearchIndex.delete(sessionId);
        this.knownRemoteFoldIds.delete(sessionId);
        const backfillTimer = this.foldIndexBackfillTimers.get(sessionId);
        if (backfillTimer) {
            clearTimeout(backfillTimer);
            this.foldIndexBackfillTimers.delete(sessionId);
        }
        return next;
    }

    private isMessageCacheGenerationCurrent = (sessionId: string, generation: number): boolean => {
        return this.getMessageCacheGeneration(sessionId) === generation;
    }

    // Drop a session's persisted message cache (rows + coverage state). This is public so archive
    // flows can release local storage after the server has confirmed the session is inactive.
    clearSessionMessageCache = async (sessionId: string): Promise<void> => {
        this.bumpMessageCacheGeneration(sessionId);
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) return;
        const resetPromise = messageRepository.clearSession(accountKey, sessionId).catch((error) => {
            console.warn(`Failed to clear local message cache for ${sessionId}:`, error);
        });
        this.messageCacheResetPromises.set(sessionId, resetPromise);
        try {
            await resetPromise;
        } finally {
            if (this.messageCacheResetPromises.get(sessionId) === resetPromise) {
                this.messageCacheResetPromises.delete(sessionId);
            }
        }
    }

    /**
     * Clears all persisted and in-memory message caches (including fold indexes, decrypted caches,
     * and pagination cursors) while preserving login credentials, encryption keys, and sessions list.
     */
    clearAllMessageCaches = async (): Promise<void> => {
        const sessionIds = new Set<string>([
            ...Object.keys(storage.getState().sessionMessages),
            ...this.sessionLastSeq.keys(),
            ...this.messagesSync.keys(),
            ...this.minimapStates.keys(),
            ...this.knownRemoteFoldIds.keys(),
            ...this.foldIndexBackfillTimers.keys(),
        ]);

        for (const sessionId of sessionIds) {
            this.resetMessagesSync(sessionId);
            this.bumpMessageCacheGeneration(sessionId);
            this.sessionLastSeq.delete(sessionId);
            storage.getState().clearSessionMessages(sessionId);
        }

        this.encryptionCache.clearAll();
        this.inFlightFoldExpands.clear();
        this.sessionScheduledTasksFetchedAt.clear();
        this.inFlightSessionScheduledTasks.clear();
        this.lastSessionsFetchedAt = 0;
        this.lastSessionModeConfigFetchedAt = 0;
        this.lastOrchestratorActivityBatchFetchedAt = 0;
        this.orchestratorActivityFetchedAt.clear();
        this.pendingMessagesFetchedAt.clear();
        this.pendingDeletionTracker.clear();
        await messageRepository.clearAll();
    }


    // Hard-reset a session's message sync. invalidate() on a *running* InvalidateSync is a no-op
    // (it only sets the double-flag), so if the current cycle is stuck awaiting a hung request it
    // can never recover — reopen/retry would do nothing. This aborts the in-flight request, stops
    // and drops the InvalidateSync so a fresh one is created on the next kick, and clears the
    // refreshing flag (bumping the token so the stale cycle's awaitQueue finally can't re-clear a
    // freshly re-armed flag).
    private resetMessagesSync = (sessionId: string) => {
        // Bump first: any in-flight fetchMessagesV3 that's already past its network call will see a
        // stale generation and bail before applying, even though stop()/abort can't unwind it.
        this.messagesFetchGeneration.set(sessionId, (this.messagesFetchGeneration.get(sessionId) ?? 0) + 1);
        // Drop the dedupe set: an aborted/stale run may have added message ids to it during decrypt
        // without ever applying them (its dispatch bails on the generation check). Clearing here
        // guarantees the fresh run re-decrypts and applies those messages instead of filtering them
        // out as "already seen". A reset is the only thing that makes a run bail, so this clear
        // always pairs with that bail — closing the stale-write/message-loss window.
        this.sessionReceivedMessages.delete(sessionId);
        const controller = this.messagesFetchAbort.get(sessionId);
        if (controller) {
            controller.abort();
            this.messagesFetchAbort.delete(sessionId);
        }
        const ex = this.messagesSync.get(sessionId);
        if (ex) {
            ex.stop();
            this.messagesSync.delete(sessionId);
        }
        this.messagesFetchingToken.set(sessionId, (this.messagesFetchingToken.get(sessionId) ?? 0) + 1);
        storage.getState().setSessionMessagesFetching(sessionId, false);
    }

    // Kick the per-session message sync. The underlying InvalidateSync wraps fetchMessagesV3 in
    // an infinite backoff, so a single fetch failure is followed by an automatic retry. When
    // surfaceIndicator is set (a user actually opened/focused the session), show the "refreshing"
    // indicator for the ENTIRE retry loop and clear it only once the whole cycle settles (a fetch
    // finally succeeded) — so a failed/slow load keeps reading as "refreshing" instead of flipping
    // back to "online" (or falling through to the 12s "refresh failed" state) while a background
    // retry is still running. The UI gates this behind a 3s delay, so fast catch-ups never flash.
    // Routine background kicks (per-batch ping, gap fill, message-syncing) pass surfaceIndicator
    // false so an active streaming session doesn't sit on a permanent spinner.
    private kickMessagesSync = (sessionId: string, surfaceIndicator: boolean = false) => {
        // A user open/retry forces a clean restart: tear down any stuck/in-flight cycle so we
        // don't just no-op invalidate() against a hung request that can never recover.
        if (surfaceIndicator) {
            this.resetMessagesSync(sessionId);
        }
        let ex = this.messagesSync.get(sessionId);
        if (!ex) {
            ex = new InvalidateSync(() => this.fetchMessagesV3(sessionId));
            this.messagesSync.set(sessionId, ex);
        }
        const alreadyFetching = !!storage.getState().sessionMessagesFetching[sessionId];
        ex.invalidate();
        if (surfaceIndicator && !alreadyFetching) {
            const token = (this.messagesFetchingToken.get(sessionId) ?? 0) + 1;
            this.messagesFetchingToken.set(sessionId, token);
            storage.getState().setSessionMessagesFetching(sessionId, true);
            ex.awaitQueue().finally(() => {
                if (this.messagesFetchingToken.get(sessionId) === token) {
                    storage.getState().setSessionMessagesFetching(sessionId, false);
                }
            });
        }
    }

    private invalidateVisibleSessionData = (sessionId: string, surfaceIndicator: boolean = false) => {
        this.kickMessagesSync(sessionId, surfaceIndicator);
        const pendingFetchedAt = this.pendingMessagesFetchedAt.get(sessionId) ?? 0;
        const pendingFresh = storage.getState().socketStatus === 'connected'
            && Date.now() - pendingFetchedAt < 15_000;
        if (!pendingFresh) {
            this.invalidatePendingMessagesSync(sessionId);
        }
    }

    private ensureSessionEncryptionReady = async (sessionId: string): Promise<boolean> => {
        if (this.encryption?.getSessionEncryption(sessionId)) {
            return true;
        }

        // Restored disk cache contains decrypted session metadata but not the
        // encrypted data keys needed to rebuild in-memory session encryption.
        // Force a fresh bootstrap so direct deep-links can recover that state.
        this.lastSessionsCursorMs = 0;
        this.sessionsBootstrapMachine.reset();
        await this.sessionsSync.invalidateAndAwait();
        return !!this.encryption?.getSessionEncryption(sessionId);
    }

    /**
     * Ensure a machine's metadata and encryption key are loaded in memory before deciding
     * whether a session RPC can route through its daemon. Prevents cold-load / deep-link
     * routes from prematurely falling back to `sessionRPC` (and waking hibernated sessions)
     * while `machinesSync` is still bootstrapping.
     */
    ensureMachineReady = async (machineId: string): Promise<boolean> => {
        if (storage.getState().machines[machineId] && this.encryption?.getMachineEncryption(machineId)) {
            return true;
        }
        this.machinesSync.invalidate();
        await this.machinesSync.awaitQueue();
        return Boolean(storage.getState().machines[machineId] && this.encryption?.getMachineEncryption(machineId));
    }

    onSessionVisible = (sessionId: string, userInitiated: boolean = false) => {
        // When user navigates into a session, decide between a full bootstrap and an
        // incremental catch-up. If the message list is already loaded in memory and we
        // still hold a seq cursor, keep the cursor so fetchMessagesV3 only fetches what
        // came after it (usually nothing — the websocket keeps the cursor current via the
        // contiguous-seq fast path) instead of re-downloading and re-decrypting the latest
        // 100 messages on every open. Gap detection and message-syncing reset the cursor on
        // their own paths, so the self-heal behavior for the cases that truly need a full
        // reload is preserved.
        if (userInitiated) {
            const existing = storage.getState().sessionMessages[sessionId];
            const canIncremental = !!existing?.isLoaded && this.sessionLastSeq.has(sessionId);
            if (!canIncremental) {
                this.sessionLastSeq.delete(sessionId);
            }
        }

        if (this.encryption?.getSessionEncryption(sessionId)) {
            this.invalidateVisibleSessionData(sessionId, userInitiated);
            if (userInitiated) {
                gitStatusSync.invalidate(sessionId);
            }
        } else {
            void this.ensureSessionEncryptionReady(sessionId)
                .then((ready) => {
                    if (ready) {
                        this.invalidateVisibleSessionData(sessionId, userInitiated);
                        if (userInitiated) {
                            gitStatusSync.invalidate(sessionId);
                        }
                    } else {
                        console.warn(`Session encryption still unavailable after sessions sync for ${sessionId}`);
                    }
                })
                .catch((error) => {
                    console.warn(`Failed to prepare session encryption for ${sessionId}:`, error);
                });
        }

        // Invalidate git status only on user-initiated navigation (not on every
        // websocket message batch) to avoid flooding the shell with git commands.
        if (userInitiated) {
            const modeConfigStale = this.pendingSessionModePatches.length > 0
                || storage.getState().socketStatus !== 'connected'
                || Date.now() - this.lastSessionModeConfigFetchedAt >= 60_000;
            if (modeConfigStale) {
                this.sessionModeConfigSync.invalidate();
            }
            this.fetchOrchestratorActivity(sessionId, { staleMs: 30_000 });
        }

        // Track which session user is viewing and trim oldest inactive sessions from RAM
        // so browsing dozens of sessions over hours never grows `sessionMessages` unboundedly.
        if (userInitiated) {
            this.viewingSessionId = sessionId;
            const keepIds = [sessionId];
            const realtimeId = getCurrentRealtimeSessionId();
            if (realtimeId && realtimeId !== sessionId) {
                keepIds.push(realtimeId);
            }
            const evictedIds = storage.getState().evictInactiveSessionMessages(
                keepIds,
                Sync.MAX_IN_MEMORY_SESSION_MESSAGES,
            );
            for (const evictedId of evictedIds) {
                this.sessionReceivedMessages.delete(evictedId);
                this.sessionLastSeq.delete(evictedId);
            }
        }

        // Notify voice assistant about session visibility (only for user-initiated navigation)
        const session = storage.getState().sessions[sessionId];
        if (session) {
            if (userInitiated) {
                voiceHooks.onSessionFocus(sessionId, session.metadata || undefined);
            }
        }
    }

    /**
     * The session's chat became the focused screen. Its other pages (files, info, a message's
     * details, …) keep the session open but do not read it, so only the chat calls this.
     */
    onSessionChatFocused = (sessionId: string) => {
        this.readingSessionId = sessionId;
        // Record view time for blue dot (taskCompleted) comparison. Opening it in an unfocused or
        // idle window is not reading it; `userAttention.onPresent` catches up once they are back.
        if (userAttention.isPresent()) {
            markSessionViewed(sessionId);
            // Trigger re-render so blue dot disappears on tablet sidebar
            this.rerenderSessionRow(sessionId);
        }
    }

    onSessionChatBlurred = (sessionId: string) => {
        if (this.readingSessionId === sessionId) {
            this.readingSessionId = null;
        }
    }

    onSessionHidden = () => {
        this.viewingSessionId = null;
        this.readingSessionId = null;
        voiceHooks.onSessionBlur();
    }

    /** Whether the session screen is open on this session. See `markSessionUnread`. */
    isViewingSession = (sessionId: string): boolean => this.viewingSessionId === sessionId;

    /** Whether this session's chat is the focused screen — where its notifications are redundant. */
    isReadingSession = (sessionId: string): boolean => this.readingSessionId === sessionId;

    /** Reading is exactly what opening the session already writes. */
    markSessionRead = (sessionId: string) => {
        markSessionViewed(sessionId);
        this.rerenderSessionRow(sessionId);
    };

    /** Batch version of `markSessionRead`: persists `lastViewedAt` once and re-renders in one pass. */
    markSessionsRead = (sessionIds: readonly string[]) => {
        if (sessionIds.length === 0) return;
        for (const sessionId of sessionIds) {
            markSessionViewed(sessionId, false);
        }
        saveSessionLastViewedAt(sessionLastViewedAt);

        const state = storage.getState();
        const ownToRerender: Session[] = [];
        for (const sessionId of sessionIds) {
            const session = state.sessions[sessionId];
            if (session) {
                ownToRerender.push({ ...session });
                continue;
            }
            const sharedSession = state.sharedSessions[sessionId];
            if (sharedSession) {
                storage.getState().addSharedSession({ ...sharedSession });
            }
        }
        if (ownToRerender.length > 0) {
            this.applySessions(ownToRerender);
        }
    };

    /**
     * There is no stored read flag — the blue dot is derived (`hasUnreadCompletionSince`) — so
     * unreading moves `lastViewedAt` and the synced `completionDismissedAt` back across
     * `taskCompleted`. Callers decide in advance whether there is anything to move across: a no-op
     * here is invisible to the person who clicked.
     */
    markSessionUnread = (sessionId: string) => {
        const state = storage.getState();
        const session = state.sessions[sessionId] ?? state.sharedSessions[sessionId];

        // 0 says "never seen", which is below any `taskCompleted` and readable in the stored map.
        sessionLastViewedAt.set(sessionId, 0);
        saveSessionLastViewedAt(sessionLastViewedAt);

        // Stop counting my own presence as reading it. `markSessionViewed` runs on every update to
        // the session being viewed, so a session left open re-reads itself before the dot could
        // show. Whether the screen stays open is the caller's business — see the context menu,
        // which leaves it.
        if (this.viewingSessionId === sessionId) {
            this.onSessionHidden();
        }

        // Rewind the synced dismissal too, or the `Math.max` in `hasUnreadCompletionSince` keeps
        // hiding the dot. Owners only: a session shared with me carries the owner's metadata,
        // which I cannot write, so there the dot stays hidden if the owner has already dismissed
        // it.
        if (session?.metadata && session.active && !session.accessLevel) {
            sessionUpdateMetadataFields(
                sessionId,
                session.metadata,
                { completionDismissedAt: 0 },
                session.metadataVersion
            ).catch(() => {
                // Local state is already rewritten; a later sync may bring the old value back.
            });
        }

        this.rerenderSessionRow(sessionId);
    };

    /**
     * The dot is derived at render time from `sessionLastViewedAt`, and that map is not reactive,
     * so moving it changes nothing on screen by itself. A copy with a fresh identity is enough —
     * the same nudge `onSessionVisible` makes on the way in.
     */
    private rerenderSessionRow = (sessionId: string) => {
        const state = storage.getState();
        const session = state.sessions[sessionId];
        if (session) {
            this.applySessions([{ ...session }]);
            return;
        }
        const sharedSession = state.sharedSessions[sessionId];
        if (sharedSession) {
            storage.getState().addSharedSession({ ...sharedSession });
        }
    };

    private fetchOrchestratorActivity = (sessionId: string, options?: { staleMs?: number }) => {
        if (!this.credentials) return;
        const staleMs = options?.staleMs ?? 0;
        if (staleMs > 0 && storage.getState().socketStatus === 'connected') {
            const fetchedAt = this.orchestratorActivityFetchedAt.get(sessionId) ?? 0;
            if (Date.now() - fetchedAt < staleMs) return;
        }
        if (this.inFlightOrchestratorActivity.has(sessionId)) return;
        const req = getOrchestratorActivity(this.credentials, sessionId)
            .then((data) => {
                this.orchestratorActivityFetchedAt.set(sessionId, Date.now());
                storage.getState().setOrchestratorActivity(sessionId, data.activity, data.totalRunCount);
            })
            .catch(() => { /* ignore — badge is best-effort */ })
            .finally(() => {
                if (this.inFlightOrchestratorActivity.get(sessionId) === req) {
                    this.inFlightOrchestratorActivity.delete(sessionId);
                }
            });
        this.inFlightOrchestratorActivity.set(sessionId, req);
    }

    private fetchOrchestratorActivityBatch = (options?: { staleMs?: number }) => {
        if (!this.credentials) return;
        const staleMs = options?.staleMs ?? 0;
        if (staleMs > 0 && storage.getState().socketStatus === 'connected') {
            if (Date.now() - this.lastOrchestratorActivityBatchFetchedAt < staleMs) return;
        }
        if (this.inFlightOrchestratorActivityBatch) return;
        const req = getOrchestratorActivityBatch(this.credentials)
            .then((data) => {
                this.lastOrchestratorActivityBatchFetchedAt = Date.now();
                storage.getState().setOrchestratorActivityBatch(data.activity, data.totalRunCounts);
            })
            .catch(() => { /* ignore — badge is best-effort */ })
            .finally(() => {
                if (this.inFlightOrchestratorActivityBatch === req) {
                    this.inFlightOrchestratorActivityBatch = null;
                }
            });
        this.inFlightOrchestratorActivityBatch = req;
    }

    private invalidateMessagesSync = (sessionId: string) => {
        this.kickMessagesSync(sessionId);
    }

    /**
     * Seamlessly hands off a completed/errored/timed-out `message-syncing` phase into the
     * subsequent `fetchMessagesV3` reload. When the user is currently viewing the session,
     * `messagesFetching` is armed BEFORE clearing `messageSyncing` so the UI never drops to
     * an idle/silent state while the newly-synced messages are still downloading and decrypting.
     */
    private finishMessageSync = (sessionId: string, expectedGeneration: number) => {
        void (this.messageCacheResetPromises.get(sessionId) ?? Promise.resolve()).finally(() => {
            if ((this.messageSyncGeneration.get(sessionId) ?? 0) !== expectedGeneration) {
                return;
            }
            const shouldSurfaceIndicator = this.viewingSessionId === sessionId;
            this.kickMessagesSync(sessionId, shouldSurfaceIndicator);
            storage.getState().setSessionMessageSyncing(sessionId, false);
        });
    }

    private invalidatePendingMessagesSync = (sessionId: string) => {
        let ex = this.pendingMessagesSync.get(sessionId);
        if (!ex) {
            ex = new InvalidateSync(() => this.fetchPendingMessages(sessionId));
            this.pendingMessagesSync.set(sessionId, ex);
        }
        ex.invalidate();
    }


    private buildSystemPrompt(sessionId: string): string {
        return buildAppendSystemPrompt(storage.getState().sessions[sessionId]?.metadata?.externalContext);
    }

    private buildPendingPreview(rawContent: unknown): { previewText: string; imageCount: number; fileCount: number } {
        const parsed = RawRecordSchema.safeParse(rawContent);
        if (!parsed.success) {
            return { previewText: '', imageCount: 0, fileCount: 0 };
        }

        const raw = parsed.data;
        if (raw.role !== 'user') {
            return { previewText: '', imageCount: 0, fileCount: 0 };
        }

        const fileCount = raw.meta?.attachments?.length ?? 0;
        if (raw.meta?.displayText) {
            return { previewText: raw.meta.displayText, imageCount: 0, fileCount };
        }

        if (raw.content.type === 'text') {
            return { previewText: raw.content.text, imageCount: 0, fileCount };
        }

        if (raw.content.type === 'mixed') {
            return { previewText: raw.content.text, imageCount: raw.content.images.length, fileCount };
        }

        return { previewText: '', imageCount: 0, fileCount };
    }

    private async decryptPendingMessage(sessionId: string, pending: ApiPendingMessage): Promise<PendingMessage | null> {
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return null;
        }

        const content = await encryption.decryptRaw(pending.content.c);
        const preview = this.buildPendingPreview(content);
        return {
            id: pending.id,
            localId: pending.localId,
            content,
            previewText: preview.previewText,
            imageCount: preview.imageCount,
            fileCount: preview.fileCount,
            sentBy: pending.sentBy ?? null,
            sentByName: pending.sentByName ?? null,
            trackCliDelivery: pending.trackCliDelivery,
            pinnedAt: pending.pinnedAt,
            pausedAt: pending.pausedAt,
            deliverAt: pending.deliverAt,
            steeringAt: pending.steeringAt,
            createdAt: pending.createdAt,
            updatedAt: pending.updatedAt,
        };
    }

    private removePendingMessageFromStore(sessionId: string, pendingId: string): void {
        this.pendingDeletionTracker.markDeleted(sessionId, pendingId);
        storage.getState().removePendingMessage(sessionId, pendingId);
    }

    private upsertPendingMessageIfNotDeleted(sessionId: string, pending: PendingMessage, deleteSeqBefore: number): void {
        if (this.pendingDeletionTracker.wasDeletedSince(sessionId, pending.id, deleteSeqBefore)) {
            return;
        }
        storage.getState().upsertPendingMessage(sessionId, pending);
    }

    fetchPendingMessages = async (sessionId: string) => {
        if (!this.credentials) {
            return;
        }

        if (!this.encryption.getSessionEncryption(sessionId)) {
            throw new Error(`Session encryption not ready for ${sessionId}`);
        }

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        const API_ENDPOINT = getServerUrl();
        const response = await fetch(
            `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages`,
            {
                headers: {
                    'Authorization': `Bearer ${this.credentials.token}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        // A 404 is permanent here (session gone / share revoked / no access):
        // throwing would make InvalidateSync's infinite backoff retry it forever.
        // Treat it as "no pending queue" — clear locally and settle the loop.
        if (response.status === 404) {
            this.pendingMessagesFetchedAt.set(sessionId, Date.now());
            storage.getState().applyPendingMessages(sessionId, []);
            return;
        }

        if (!response.ok) {
            throw new Error(`Failed to fetch pending messages: ${response.status}`);
        }

        const data = ApiPendingMessagesResponseSchema.parse(await response.json());
        const decrypted = await Promise.all(data.messages.map((pending) => this.decryptPendingMessage(sessionId, pending)));
        this.pendingMessagesFetchedAt.set(sessionId, Date.now());
        const visible = decrypted.filter(
            (item): item is PendingMessage =>
                item !== null && !this.pendingDeletionTracker.wasDeletedSince(sessionId, item.id, deleteSeqBefore),
        );
        storage.getState().applyPendingMessages(sessionId, visible);
    }

    private fetchScheduledSessions = async () => {
        if (!this.credentials) return;

        const response = await fetch(`${getServerUrl()}/v3/sessions/scheduled`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });
        // An older server without this endpoint: settle rather than let InvalidateSync's
        // backoff retry forever, which would also swallow every later invalidate.
        if (response.status === 404) {
            return;
        }
        if (!response.ok) {
            throw new Error(`Failed to fetch scheduled sessions: ${response.status}`);
        }

        const data = ApiScheduledSessionsResponseSchema.parse(await response.json());
        storage.getState().applyScheduledSessions(data.sessions);
    }

    async pinPendingMessage(sessionId: string, pendingId: string): Promise<boolean> {
        if (!this.credentials) {
            return false;
        }

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages/${pendingId}/pin`,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            if (!response.ok) {
                if (response.status === 404) {
                    this.removePendingMessageFromStore(sessionId, pendingId);
                    return true;
                }
                return false;
            }

            const body = await response.json();
            const pending = ApiPendingMessageSchema.safeParse(body?.message);
            if (!pending.success) {
                return false;
            }

            const decrypted = await this.decryptPendingMessage(sessionId, pending.data);
            if (decrypted) {
                this.upsertPendingMessageIfNotDeleted(sessionId, decrypted, deleteSeqBefore);
            }
            return true;
        } catch (error) {
            return false;
        }
    }

    // Toggle the paused (draft) state of a pending message. A paused message
    // stays in the session but is excluded from auto-dispatch until resumed.
    async pausePendingMessage(sessionId: string, pendingId: string): Promise<boolean> {
        if (!this.credentials) {
            return false;
        }

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages/${pendingId}/pause`,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            if (!response.ok) {
                if (response.status === 404) {
                    this.removePendingMessageFromStore(sessionId, pendingId);
                    return true;
                }
                return false;
            }

            const body = await response.json();
            if (body?.dispatched === true) {
                this.removePendingMessageFromStore(sessionId, pendingId);
                return true;
            }
            const pending = ApiPendingMessageSchema.safeParse(body?.message);
            if (!pending.success) {
                return false;
            }

            const decrypted = await this.decryptPendingMessage(sessionId, pending.data);
            if (decrypted) {
                this.upsertPendingMessageIfNotDeleted(sessionId, decrypted, deleteSeqBefore);
            }
            return true;
        } catch (error) {
            return false;
        }
    }

    // Replace the text of a queued message in place, preserving any attached
    // images and queue position. Rebuilds the user RawRecord from the existing
    // (decrypted) content, re-encrypts client-side, and PATCHes the ciphertext.
    async updatePendingMessageContent(sessionId: string, pendingId: string, newText: string): Promise<boolean> {
        if (!this.credentials) {
            return false;
        }

        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return false;
        }

        const existing = storage.getState().sessionPendingMessages[sessionId]?.find((m) => m.id === pendingId);
        if (!existing) {
            return false;
        }

        const parsed = RawRecordSchema.safeParse(existing.content);
        if (!parsed.success || parsed.data.role !== 'user') {
            // Only plain user messages (text / text+images) are editable.
            return false;
        }
        const raw = parsed.data;

        const nextContent: RawRecord = {
            ...raw,
            content: { ...raw.content, text: newText },
            meta: raw.meta?.displayText !== undefined
                ? { ...raw.meta, displayText: newText }
                : raw.meta,
        };

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        try {
            const encryptedRawRecord = await encryption.encryptRawRecord(nextContent);
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages/${pendingId}`,
                {
                    method: 'PATCH',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ content: encryptedRawRecord })
                }
            );

            if (!response.ok) {
                if (response.status === 404) {
                    this.removePendingMessageFromStore(sessionId, pendingId);
                }
                return false;
            }

            const body = await response.json();
            const pending = ApiPendingMessageSchema.safeParse(body?.message);
            if (!pending.success) {
                return false;
            }

            const decrypted = await this.decryptPendingMessage(sessionId, pending.data);
            if (decrypted) {
                this.upsertPendingMessageIfNotDeleted(sessionId, decrypted, deleteSeqBefore);
            }
            return true;
        } catch (error) {
            return false;
        }
    }

    // Resume + unschedule + pin the message server-side and dispatch it if the
    // session is idle. `dispatched: false` means the session is busy and the
    // message now sits at the head of the queue.
    async sendPendingMessageNow(sessionId: string, pendingId: string): Promise<{ success: boolean; dispatched: boolean }> {
        if (!this.credentials) {
            return { success: false, dispatched: false };
        }

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages/${pendingId}/send-now`,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            if (!response.ok) {
                if (response.status === 404) {
                    this.removePendingMessageFromStore(sessionId, pendingId);
                }
                return { success: false, dispatched: false };
            }

            const body = await response.json();
            if (body?.dispatched === true) {
                this.removePendingMessageFromStore(sessionId, pendingId);
                return { success: true, dispatched: true };
            }

            const pending = ApiPendingMessageSchema.safeParse(body?.pending);
            if (pending.success) {
                const decrypted = await this.decryptPendingMessage(sessionId, pending.data);
                if (decrypted) {
                    this.upsertPendingMessageIfNotDeleted(sessionId, decrypted, deleteSeqBefore);
                }
            }
            return { success: true, dispatched: false };
        } catch (error) {
            return { success: false, dispatched: false };
        }
    }

    // Change when a scheduled pending message goes out; `null` unschedules it.
    async updatePendingMessageDeliverAt(sessionId: string, pendingId: string, deliverAt: number | null): Promise<boolean> {
        if (!this.credentials) {
            return false;
        }

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages/${pendingId}`,
                {
                    method: 'PATCH',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ deliverAt })
                }
            );

            if (!response.ok) {
                if (response.status === 404) {
                    this.removePendingMessageFromStore(sessionId, pendingId);
                }
                return false;
            }

            const body = await response.json();
            const pending = ApiPendingMessageSchema.safeParse(body?.message);
            if (!pending.success) {
                return false;
            }

            const decrypted = await this.decryptPendingMessage(sessionId, pending.data);
            if (decrypted) {
                this.upsertPendingMessageIfNotDeleted(sessionId, decrypted, deleteSeqBefore);
            }
            return true;
        } catch (error) {
            return false;
        }
    }

    // Steer a queued message into the running turn ("插话"): the server hands it to the CLI and keeps
    // it queued, marked as steering, until the agent reads it.
    async steerPendingMessage(sessionId: string, pendingId: string): Promise<boolean> {
        if (!this.credentials) {
            return false;
        }

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages/${pendingId}/steer`,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                    }
                }
            );

            if (!response.ok) {
                if (response.status === 404) {
                    this.removePendingMessageFromStore(sessionId, pendingId);
                }
                return false;
            }

            const body = await response.json();
            const pending = ApiPendingMessageSchema.safeParse(body?.message);
            if (pending.success) {
                const decrypted = await this.decryptPendingMessage(sessionId, pending.data);
                if (decrypted) {
                    this.upsertPendingMessageIfNotDeleted(sessionId, decrypted, deleteSeqBefore);
                }
            }
            return true;
        } catch (error) {
            return false;
        }
    }

    async deletePendingMessage(sessionId: string, pendingId: string): Promise<boolean> {
        if (!this.credentials) {
            return false;
        }

        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/pending-messages/${pendingId}`,
                {
                    method: 'DELETE',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            if (!response.ok) {
                if (response.status === 404) {
                    this.removePendingMessageFromStore(sessionId, pendingId);
                    return true;
                }
                return false;
            }

            this.removePendingMessageFromStore(sessionId, pendingId);
            return true;
        } catch (error) {
            return false;
        }
    }



    private async prepareOutgoingMessage(
        sessionId: string,
        text: string,
        displayText?: string,
        images?: LocalImage[],
        existingLocalId?: string,
        attachments?: MessageAttachment[]
    ): Promise<PreparedOutgoingMessage | PreparedOutgoingMessageFailure> {
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return { error: 'Session encryption not found', reason: 'send', localId: '' };
        }

        const session = getSession(sessionId);
        if (!session) {
            // Local storage no longer has the session — for a shared session this
            // usually means the share was revoked on another device.
            return { error: 'Session not found', reason: 'no-access', localId: '' };
        }

        const permissionMode = session.permissionMode || 'default';
        const flavor = session.metadata?.flavor;
        const modelMode = session.modelMode || 'default';
        const fastMode = session.fastMode ?? false;
        const localId = existingLocalId || randomUUID();

        let sentFrom: string;
        if (Platform.OS === 'web') {
            sentFrom = 'web';
        } else if (Platform.OS === 'android') {
            sentFrom = 'android';
        } else if (Platform.OS === 'ios') {
            sentFrom = isRunningOnMac() ? 'mac' : 'ios';
        } else {
            sentFrom = 'web';
        }

        const { model: resolvedModel, reasoningEffort, contextWindow: pickedContextWindow } = resolveModelSelectionForFlavor(flavor, modelMode);
        // The picker highlights 200K until the session has reported the window it runs with, so a model picked
        // without touching the window runs with 200K whatever Claude Code's own setting says. `default` (the CLI's
        // own choice) picks no model and so no window.
        const contextWindow = pickedContextWindow
            ?? (flavor === 'claude' && resolvedModel && !session.agentState?.contextWindowSize
                ? getClaudeContextWindowOptions(resolvedModel)?.presets[0]
                : undefined);
        const model = (resolvedModel && fastMode) ? `${resolvedModel}-fast` : resolvedModel;
        const fallbackModel: string | null = null;

        let messageContent: { type: 'text'; text: string } | { type: 'mixed'; text: string; images: ImageContent[] };
        if (images && images.length > 0) {
            let uploadedImages: ImageContent[];
            const apiUrl = getServerUrl();
            const token = this.credentials.token;

            try {
                uploadedImages = await uploadChatImages(sessionId, images, token, apiUrl);
            } catch (error) {
                log.log(`[SEND_DEBUG][SYNC] image_upload_failed sid=${sessionId} localId=${localId} error=${error instanceof Error ? error.message : 'Unknown error'}`);
                return { error: 'Image upload failed', reason: 'image-upload', localId };
            }

            messageContent = {
                type: 'mixed',
                text,
                images: uploadedImages,
            };
        } else {
            messageContent = {
                type: 'text',
                text,
            };
        }

        const content: RawRecord = {
            role: 'user',
            content: messageContent,
            meta: {
                sentFrom,
                permissionMode: permissionMode || 'default',
                model,
                reasoningEffort,
                ...(contextWindow ? { contextWindow } : {}),
                fallbackModel,
                appendSystemPrompt: this.buildSystemPrompt(sessionId),
                // This turn's reader asked thinking stay off the server entirely
                suppressThinking: !storage.getState().settings.showThinkingMessages,
                ...(displayText && { displayText }),
                ...(attachments?.length ? { attachments } : {})
            }
        };

        const encryptedRawRecord = await encryption.encryptRawRecord(content);
        const createdAt = Date.now();
        const normalizedMessage = normalizeRawMessage(localId, localId, createdAt, content);
        if (normalizedMessage) {
            const profile = storage.getState().profile;
            normalizedMessage.sentBy = this.serverID;
            normalizedMessage.sentByName = profile.firstName || null;
        }

        return {
            localId,
            encryptedRawRecord,
            normalizedMessage,
        };
    }

    async sendMessage(
        sessionId: string,
        text: string,
        displayText?: string,
        images?: LocalImage[],
        existingLocalId?: string,
        onBeforeApply?: () => void
    ): Promise<SendMessageResult> {
        const prepared = await this.prepareOutgoingMessage(sessionId, text, displayText, images, existingLocalId);
        if ('error' in prepared) {
            return { success: false, error: prepared.error, reason: prepared.reason, localId: prepared.localId };
        }

        const { localId, encryptedRawRecord, normalizedMessage } = prepared;
        const sendStartedAt = Date.now();
        log.log(`[SEND_DEBUG][SYNC] start sid=${sessionId} localId=${localId} textLen=${text.length} images=${images?.length || 0} existingLocalId=${existingLocalId ? 'yes' : 'no'}`);

        if (onBeforeApply) {
            this.pendingSendCallbacks.set(localId, onBeforeApply);
        }

        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/messages`,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        messages: [{
                            content: encryptedRawRecord,
                            localId,
                            trackCliDelivery: true,
                            // The user's words, so a reader asking for the conversation alone gets them
                            kind: 'text',
                            // And a landmark, so the minimap can find them without the whole history
                            landmark: 'prompt'
                        }]
                    })
                }
            );

            if (!response.ok) {
                const errorText = await response.text().catch(() => 'Unknown error');
                log.log(`[SEND_DEBUG][SYNC] fail sid=${sessionId} localId=${localId} via=v3-http status=${response.status} error=${errorText}`);
                this.pendingSendCallbacks.delete(localId);
                return {
                    success: false,
                    error: `Send failed: ${response.status}`,
                    reason: response.status === 404 ? 'no-access' : 'send',
                    localId,
                };
            }

            const pending = this.pendingSendCallbacks.get(localId);
            if (pending) {
                this.pendingSendCallbacks.delete(localId);
                pending();
            }

            if (normalizedMessage) {
                const msg = normalizedMessage;
                void this.enqueueSessionMessageDispatch(sessionId, 'sendMessage:local-ack', async () => {
                    this.applyMessages(sessionId, [msg]);
                });
            }

            try {
                const responseData = await response.json();
                const responseMessages = Array.isArray(responseData.messages) ? responseData.messages : [];
                if (responseMessages.length > 0) {
                    const apiMessages: ApiMessage[] = [];
                    for (const m of responseMessages) {
                        const responseLocalId = m.localId ?? null;
                        const responseContent = m.content;
                        const hasEncryptedContent = responseContent?.t === 'encrypted' && typeof responseContent.c === 'string';
                        // The legacy POST response usually returns message metadata only.  Only
                        // reuse the ciphertext we just sent for the server row that can be tied to
                        // this local send.  Never stamp that ciphertext onto unrelated rows in a
                        // multi-message response; those must be fetched from the server with their
                        // own encrypted payloads.
                        const canReuseOutgoingCiphertext = responseLocalId === localId
                            || (responseMessages.length === 1 && responseLocalId === null && !hasEncryptedContent);
                        const content = hasEncryptedContent
                            ? { t: 'encrypted' as const, c: responseContent.c }
                            : canReuseOutgoingCiphertext
                                ? { t: 'encrypted' as const, c: encryptedRawRecord }
                                : null;

                        if (!content) {
                            continue;
                        }

                        apiMessages.push({
                            id: m.id,
                            seq: m.seq,
                            localId: responseLocalId ?? (canReuseOutgoingCiphertext ? localId : null),
                            content,
                            createdAt: m.createdAt,
                            updatedAt: m.updatedAt,
                            sentBy: m.sentBy ?? this.serverID,
                            sentByName: m.sentByName ?? storage.getState().profile.firstName ?? null,
                            deliveryIssue: m.deliveryIssue ?? undefined,
                        });
                    }

                    if (apiMessages.length < responseMessages.length) {
                        this.invalidateMessagesSync(sessionId);
                    }

                    if (apiMessages.length > 0) {
                        const maxSeq = Math.max(...apiMessages.map((m) => m.seq));
                        const cachedState = await this.getCachedMessageState(sessionId);
                        const coveragePatch = buildCoverageStatePatch(cachedState, {
                            direction: 'newer',
                            messages: apiMessages,
                        });
                        const wrote = coveragePatch
                            ? await this.upsertMessagesInLocalCache(sessionId, apiMessages, { statePatch: coveragePatch })
                            : false;
                        if (!wrote) {
                            // Coverage refused or the write failed — don't bump the cursor past
                            // coverage that never persisted; the paced fetch catches up instead.
                            this.invalidateMessagesSync(sessionId);
                        }
                        const currentSeq = this.sessionLastSeq.get(sessionId) ?? 0;
                        if (wrote && maxSeq > currentSeq) {
                            this.sessionLastSeq.set(sessionId, maxSeq);
                        }
                        const serverNormalizedMessages = await this.decryptAndNormalizeMessages(sessionId, apiMessages, this.encryption.getSessionEncryption(sessionId)!);
                        if (serverNormalizedMessages.length > 0) {
                            void this.enqueueSessionMessageDispatch(sessionId, 'sendMessage:server-ack', async () => {
                                this.applyMessages(sessionId, serverNormalizedMessages);
                            });
                        }
                    }
                }
            } catch {
                // no-op
            }

            log.log(`[SEND_DEBUG][SYNC] success sid=${sessionId} localId=${localId} via=v3-http elapsedMs=${Date.now() - sendStartedAt}`);
            return { success: true, localId };
        } catch (error) {
            log.log(`[SEND_DEBUG][SYNC] fail sid=${sessionId} localId=${localId} via=v3-exception error=${error instanceof Error ? error.message : 'Unknown error'}`);
            this.pendingSendCallbacks.delete(localId);
            return { success: false, error: error instanceof Error ? error.message : 'Unknown error', reason: 'network', localId };
        }
    }

    async sendOrQueueMessage(
        sessionId: string,
        text: string,
        displayText?: string,
        images?: LocalImage[],
        existingLocalId?: string,
        onBeforeApply?: () => void,
        deliverAt?: number,
        attachments?: MessageAttachment[],
        paused?: boolean
    ): Promise<SendOrQueueResult> {
        const prepared = await this.prepareOutgoingMessage(sessionId, text, displayText, images, existingLocalId, attachments);
        if ('error' in prepared) {
            return { success: false, error: prepared.error, reason: prepared.reason, localId: prepared.localId };
        }

        const { localId, encryptedRawRecord, normalizedMessage } = prepared;
        if (!this.credentials) {
            return { success: false, localId, error: 'Not authenticated', reason: 'send' };
        }
        if (onBeforeApply) {
            this.pendingSendCallbacks.set(localId, onBeforeApply);
        }

        const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
        try {
            const API_ENDPOINT = getServerUrl();
            let response: Response;
            try {
                response = await this.hedgedSend(
                    `${API_ENDPOINT}/v3/sessions/${sessionId}/send`,
                    {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${this.credentials.token}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify({
                            content: encryptedRawRecord,
                            localId,
                            trackCliDelivery: true,
                            ...(deliverAt !== undefined ? { deliverAt } : {}),
                            ...(paused ? { paused: true } : {})
                        })
                    }
                );
            } catch (error) {
                // hedgedSend only rejects when every attempt failed to get a response
                // (timeout or offline), never on an HTTP status.
                this.pendingSendCallbacks.delete(localId);
                return {
                    success: false,
                    localId,
                    error: error instanceof Error ? error.message : 'Unknown error',
                    reason: 'network',
                };
            }

            if (!response.ok) {
                this.pendingSendCallbacks.delete(localId);
                return {
                    success: false,
                    localId,
                    error: `Send failed: ${response.status}`,
                    reason: response.status === 404 ? 'no-access' : 'send',
                };
            }

            const parsed = ApiSendOrQueueResponseSchema.safeParse(await response.json());
            if (!parsed.success) {
                this.pendingSendCallbacks.delete(localId);
                return { success: false, localId, error: 'Invalid send response', reason: 'send' };
            }

            const responseData = parsed.data;
            if (responseData.mode === 'queued' || responseData.mode === 'scheduled') {
                const pending = this.pendingSendCallbacks.get(localId);
                if (pending) {
                    this.pendingSendCallbacks.delete(localId);
                    pending();
                }

                if (responseData.mode === 'queued' && responseData.dispatched === true) {
                    this.removePendingMessageFromStore(sessionId, responseData.pending.id);
                    return { success: true, mode: 'queued', localId, pendingId: responseData.pending.id };
                }

                const decryptedPending = await this.decryptPendingMessage(sessionId, responseData.pending);
                if (decryptedPending) {
                    this.upsertPendingMessageIfNotDeleted(sessionId, decryptedPending, deleteSeqBefore);
                }
                if (responseData.mode === 'scheduled') {
                    return {
                        success: true,
                        mode: 'scheduled',
                        localId,
                        pendingId: responseData.pending.id,
                        deliverAt: responseData.pending.deliverAt ?? deliverAt!,
                    };
                }
                return { success: true, mode: 'queued', localId, pendingId: responseData.pending.id };
            }

            const pending = this.pendingSendCallbacks.get(localId);
            if (pending) {
                this.pendingSendCallbacks.delete(localId);
                pending();
            }

            // Optimistically mark the session as awaiting a response so the UI shows
            // "processing…" immediately, without waiting for the CLI thinking heartbeat.
            // Mark it together with the prompt landing: busy ahead of the prompt reads as
            // the previous turn picking up again, and its action bar flickers off.
            const awaitingSince = Date.now();
            if (normalizedMessage) {
                const msg = normalizedMessage;
                void this.enqueueSessionMessageDispatch(sessionId, 'sendOrQueueMessage:sent-local-ack', async () => {
                    this.applyMessages(sessionId, [msg]);
                    storage.getState().setAwaitingResponse(sessionId, awaitingSince);
                });
            } else {
                storage.getState().setAwaitingResponse(sessionId, awaitingSince);
            }

            const apiMessage: ApiMessage = {
                id: responseData.message.id,
                seq: responseData.message.seq,
                localId: responseData.message.localId ?? localId,
                content: { t: 'encrypted', c: encryptedRawRecord },
                createdAt: responseData.message.createdAt,
                updatedAt: responseData.message.updatedAt,
                sentBy: responseData.message.sentBy ?? this.serverID,
                sentByName: responseData.message.sentByName ?? storage.getState().profile.firstName ?? null,
            };
            const cachedState = await this.getCachedMessageState(sessionId);
            const coveragePatch = buildCoverageStatePatch(cachedState, {
                direction: 'newer',
                messages: [apiMessage],
            });
            const wrote = coveragePatch
                ? await this.upsertMessagesInLocalCache(sessionId, [apiMessage], { statePatch: coveragePatch })
                : false;
            if (!wrote) {
                // Coverage refused or the write failed — don't bump the cursor past coverage
                // that never persisted; the paced fetch catches up instead.
                this.invalidateMessagesSync(sessionId);
            }
            const serverNormalizedMessages = await this.decryptAndNormalizeMessages(sessionId, [apiMessage], this.encryption.getSessionEncryption(sessionId)!);
            if (serverNormalizedMessages.length > 0) {
                void this.enqueueSessionMessageDispatch(sessionId, 'sendOrQueueMessage:sent-server-ack', async () => {
                    this.applyMessages(sessionId, serverNormalizedMessages);
                });
            }

            const currentSeq = this.sessionLastSeq.get(sessionId) ?? 0;
            if (wrote && responseData.message.seq > currentSeq) {
                this.sessionLastSeq.set(sessionId, responseData.message.seq);
            }

            return { success: true, mode: 'sent', localId };
        } catch (error) {
            // Response in hand, so this is a local post-processing failure, not a
            // network one — the server may well have accepted the message.
            this.pendingSendCallbacks.delete(localId);
            return {
                success: false,
                localId,
                error: error instanceof Error ? error.message : 'Unknown error',
                reason: 'send',
            };
        }
    }

    /**
     * Sends a request with hedging to survive flaky networks. Fires the request,
     * and if it hasn't produced a response yet, fires additional concurrent
     * attempts on the schedule below WITHOUT cancelling earlier ones. All attempts
     * share the same body (and localId), so the server's localId de-duplication
     * guarantees at most one message is created even if several attempts succeed.
     *
     * The first attempt to receive any HTTP response wins; the remaining in-flight
     * attempts are aborted. If no attempt produces a response within the total
     * budget, all attempts are aborted and the call rejects (treated as a failed
     * send by the caller, which keeps the draft for retry).
     */
    private async hedgedSend(url: string, init: RequestInit): Promise<Response> {
        // Attempt start offsets (ms). First fires immediately, then earlier-then-
        // wider spacing to catch stalled connections fast without flooding a slow
        // but live link. Total budget = last offset + tail wait.
        const SCHEDULE_MS = [0, 4000, 12000, 22000];
        const TOTAL_TIMEOUT_MS = 28000;

        return await new Promise<Response>((resolve, reject) => {
            const controllers: AbortController[] = [];
            const timers: ReturnType<typeof setTimeout>[] = [];
            let settled = false;
            let inFlight = 0;
            let scheduledRemaining = SCHEDULE_MS.length;

            const clearTimers = () => {
                for (const t of timers) clearTimeout(t);
            };

            const overallTimer = setTimeout(() => {
                if (settled) return;
                settled = true;
                clearTimers();
                for (const c of controllers) c.abort();
                reject(new Error('Send timed out'));
            }, TOTAL_TIMEOUT_MS);
            timers.push(overallTimer);

            const launch = () => {
                scheduledRemaining--;
                const controller = new AbortController();
                controllers.push(controller);
                inFlight++;
                fetch(url, { ...init, signal: controller.signal })
                    .then((response) => {
                        if (settled) return;
                        settled = true;
                        clearTimers();
                        // Abort the other attempts; keep this one's stream readable.
                        for (const c of controllers) {
                            if (c !== controller) c.abort();
                        }
                        resolve(response);
                    })
                    .catch(() => {
                        if (settled) return;
                        inFlight--;
                        // All attempts have been launched and all failed.
                        if (inFlight === 0 && scheduledRemaining === 0) {
                            settled = true;
                            clearTimers();
                            reject(new Error('Send failed: network error'));
                        }
                    });
            };

            for (const delay of SCHEDULE_MS) {
                if (delay === 0) {
                    launch();
                } else {
                    timers.push(setTimeout(() => {
                        if (!settled) launch();
                    }, delay));
                }
            }
        });
    }

    /**
     * 'refused' means the CLI answered that it cannot run the mode (e.g. Claude's bypass as root);
     * 'failed' means it could not be reached, and the mode still applies when the session next starts.
     */
    async changePermissionMode(sessionId: string, mode: PermissionMode): Promise<'applied' | 'refused' | 'failed'> {
        try {
            const accepted = await apiSocket.sessionRPC<boolean, { mode: PermissionMode }>(
                sessionId,
                'permission-mode-changed',
                { mode }
            );
            return accepted === false ? 'refused' : 'applied';
        } catch (error) {
            log.log(`Failed to change permission mode for ${sessionId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
            return 'failed';
        }
    }

    applySettings = (delta: Partial<Settings>) => {
        storage.getState().applySettingsLocal(delta);

        // Save pending settings
        this.pendingSettings = { ...this.pendingSettings, ...delta };
        savePendingSettings(this.pendingSettings);

        // Sync PostHog opt-out state if it was changed
        if (tracking && 'analyticsOptOut' in delta) {
            const currentSettings = storage.getState().settings;
            if (currentSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }

        // Mirror cross-machine authorization policy to KV so happy-cli can enforce it
        if ('crossMachinePolicy' in delta && delta.crossMachinePolicy) {
            void mirrorCrossMachinePolicyToKv(delta.crossMachinePolicy, this.credentials?.token);
        }

        // Invalidate settings sync
        this.settingsSync.invalidate();
    }

    queueSessionModeConfigUpdate = (params: {
        sessionId?: string;
        permissionMode: PermissionMode;
        modelMode: string;
        fastMode?: boolean;
        agentType: SessionModeAgentType;
        includeSessionEntry: boolean;
        includeLastUsed: boolean;
        updatedAt?: number;
        applyLocalPatch?: boolean;
    }) => {
        const patch: SessionModeConfigPatch = {
            sessionId: params.sessionId,
            permissionMode: params.permissionMode,
            modelMode: params.modelMode || 'default',
            ...(typeof params.fastMode === 'boolean' ? { fastMode: params.fastMode } : {}),
            agentType: params.agentType,
            includeSessionEntry: params.includeSessionEntry,
            includeLastUsed: params.includeLastUsed,
            updatedAt: params.updatedAt ?? Date.now(),
        };

        if (params.applyLocalPatch !== false) {
            storage.getState().applySessionModeConfigPatchLocal(patch);
        }

        this.pendingSessionModePatches.push(patch);
        this.sessionModeConfigSync.invalidate();
    }

    queueSessionMarkerColorUpdate = (
        sessionId: string,
        color: SessionMarkerColor | null,
        updatedAt: number = Date.now(),
    ) => {
        this.queueSessionAppearancePatch({ sessionId, color, updatedAt });
    }

    queueSessionPinUpdate = (sessionId: string, pinned: boolean, updatedAt: number = Date.now()) => {
        this.queueSessionAppearancePatch({ sessionId, pinnedAt: pinned ? updatedAt : null, updatedAt });
    }

    // A deleted session takes its marks along, so the shared document does not keep them forever.
    clearSessionAppearance = (sessionId: string) => {
        if (!storage.getState().sessionAppearance.sessions[sessionId]) return;
        this.queueSessionAppearancePatch({ sessionId, color: null, pinnedAt: null, updatedAt: Date.now() });
    }

    private queueSessionAppearancePatch(patch: SessionAppearancePatch) {
        storage.getState().applySessionAppearancePatchLocal(patch);
        this.pendingSessionAppearancePatches.push(patch);
        this.sessionAppearanceSync.invalidate();
    }

    refreshProfile = async () => {
        await this.profileSync.invalidateAndAwait();
    }

    async assumeUsers(userIds: string[]): Promise<void> {
        if (!this.credentials || userIds.length === 0) return;
        
        const state = storage.getState();
        // Filter out users we already have in cache (including null for 404s)
        const missingIds = userIds.filter(id => !(id in state.users));
        
        if (missingIds.length === 0) return;
        
        log.log(`👤 Fetching ${missingIds.length} missing users...`);
        
        // Fetch missing users in parallel
        const results = await Promise.all(
            missingIds.map(async (id) => {
                try {
                    const profile = await getUserProfile(this.credentials!, id);
                    return { id, profile };  // profile is null if 404
                } catch (error) {
                    console.error(`Failed to fetch user ${id}:`, error);
                    return { id, profile: null };  // Treat errors as 404
                }
            })
        );
        
        // Convert to Record<string, UserProfile | null>
        const usersMap: Record<string, UserProfile | null> = {};
        results.forEach(({ id, profile }) => {
            usersMap[id] = profile;
        });
        
        storage.getState().applyUsers(usersMap);
        log.log(`👤 Applied ${results.length} users to cache (${results.filter(r => r.profile).length} found, ${results.filter(r => !r.profile).length} not found)`);
    }

    //
    // Private
    //

    private runSessionsSync = async () => {
        const plan = this.sessionsBootstrapMachine.planNext();
        if (plan === 'skip') {
            // A bootstrap is already in flight; pending incremental is now
            // armed and will run when bootstrap completes.
            return;
        }
        if (plan === 'bootstrap') {
            this.sessionsBootstrapMachine.beginBootstrap();
            try {
                await this.bootstrapSessions();
            } catch (e) {
                this.sessionsBootstrapMachine.failBootstrap();
                throw e;
            }
            const followUp = this.sessionsBootstrapMachine.completeBootstrap();
            if (followUp === 'incremental') {
                await this.fetchSessionsIncremental();
            }
            return;
        }
        // plan === 'incremental'
        await this.fetchSessionsIncremental();
    }

    private bootstrapSessions = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const initialLimit = 150;
        // Bootstrap intentionally ignores lastSessionsCursorMs: it owns the
        // "I am the first full sync" semantics. Retries after a failure
        // re-run from scratch (storage merge is idempotent).
        const url = `${API_ENDPOINT}/v1/sessions`;
        const requestStartedAt = Date.now();
        const response = await fetch(url, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch sessions: ${response.status}`);
        }

        const data = await response.json();
        const sessions = data.sessions as Array<{
            id: string;
            seq: number;
            metadata: string;
            metadataVersion: number;
            agentState: string | null;
            agentStateVersion: number;
            dataEncryptionKey: string | null;
            active: boolean;
            activeAt: number;
            thinking?: boolean;
            hibernated?: boolean;
            hibernatedAt?: number | null;
            lastMessageAt?: number | null;
            createdAt: number;
            updatedAt: number;
            lastMessage: ApiMessage | null;
            isShared?: boolean;
        }>;

        if (sessions.length === 0) {
            this.lastSessionsFetchedAt = Date.now();
            this.reconcileThinkingStates(data.thinkingSessionIds, requestStartedAt);
            // Empty account — still keep orchestrator activity fresh.
            this.fetchOrchestratorActivityBatch();
            this.scheduleSessionsCacheSave();
            log.log(`📥 bootstrapSessions: empty account`);
            return;
        }

        const decryptedSessions = await this.decryptSessionRows(sessions, requestStartedAt);
        let maxUpdatedAt = 0;
        for (const session of decryptedSessions) {
            if (session.updatedAt > maxUpdatedAt) {
                maxUpdatedAt = session.updatedAt;
            }
        }

        this.lastSessionsCursorMs = maxUpdatedAt;
        this.applySessions(decryptedSessions);
        this.reconcileThinkingStates(data.thinkingSessionIds, requestStartedAt);

        // /v1/sessions intentionally keeps its first page ordered by createdAt desc
        // to avoid the list jitter introduced by updatedAt resorting (see 3af62d51).
        // If that page is full, it may omit old-created-but-recently-updated rows
        // that /session/recent's updatedAt-desc pagination would otherwise skip.
        // Backfill the updatedAt window covered by the first page before normal
        // older pagination starts.
        if (sessions.length >= initialLimit && decryptedSessions.length > 0) {
            await this.backfillInitialSessionUpdatedAtWindow(decryptedSessions, initialLimit);
        }

        this.lastSessionsFetchedAt = Date.now();
        this.fetchOrchestratorActivityBatch();
        log.log(`📥 bootstrapSessions completed - processed ${decryptedSessions.length} sessions, cursor=${maxUpdatedAt}`);
    }

    private fetchSessionsIncremental = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const cursor = this.lastSessionsCursorMs;
        if (cursor <= 0) {
            // Defensive: incremental should never run without a cursor.
            // If it does (state machine bug), fall back to bootstrap path
            // rather than issuing an unfiltered request.
            log.log(`⚠️ fetchSessionsIncremental called with cursor=${cursor}; falling back to bootstrap`);
            await this.bootstrapSessions();
            return;
        }
        const url = `${API_ENDPOINT}/v1/sessions?since=${cursor}`;
        const requestStartedAt = Date.now();
        const response = await fetch(url, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch sessions: ${response.status}`);
        }

        const data = await response.json();
        const sessions = data.sessions as Array<{
            id: string;
            seq: number;
            metadata: string;
            metadataVersion: number;
            agentState: string | null;
            agentStateVersion: number;
            dataEncryptionKey: string | null;
            active: boolean;
            activeAt: number;
            thinking?: boolean;
            hibernated?: boolean;
            hibernatedAt?: number | null;
            lastMessageAt?: number | null;
            createdAt: number;
            updatedAt: number;
            lastMessage: ApiMessage | null;
            isShared?: boolean;
        }>;
        const deletedSessionIds = Array.isArray(data.deletedSessionIds)
            ? data.deletedSessionIds as string[]
            : [];

        if (sessions.length === 0 && deletedSessionIds.length === 0) {
            this.lastSessionsFetchedAt = Date.now();
            this.reconcileThinkingStates(data.thinkingSessionIds, requestStartedAt);
            this.fetchOrchestratorActivityBatch({ staleMs: 30_000 });
            log.log(`📥 fetchSessionsIncremental: no changes since cursor=${cursor}`);
            return;
        }

        const decryptedSessions = await this.decryptSessionRows(sessions, requestStartedAt);
        let maxUpdatedAt = cursor;
        for (const session of decryptedSessions) {
            if (session.updatedAt > maxUpdatedAt) {
                maxUpdatedAt = session.updatedAt;
            }
        }
        if (typeof data.cursor === 'number' && data.cursor > maxUpdatedAt) {
            maxUpdatedAt = data.cursor;
        }

        this.lastSessionsCursorMs = maxUpdatedAt;
        if (deletedSessionIds.length > 0) {
            this.applyDeletedSessions(deletedSessionIds);
        }
        if (decryptedSessions.length > 0) {
            this.applySessions(decryptedSessions);
        } else {
            this.scheduleSessionsCacheSave();
        }
        this.lastSessionsFetchedAt = Date.now();
        this.reconcileThinkingStates(data.thinkingSessionIds, requestStartedAt);

        this.fetchOrchestratorActivityBatch({ staleMs: 30_000 });
        log.log(`📥 fetchSessionsIncremental completed - processed ${decryptedSessions.length} sessions, deleted ${deletedSessionIds.length}, cursor=${maxUpdatedAt}`);
    }

    private backfillInitialSessionUpdatedAtWindow = async (initialSessions: Session[], limit: number) => {
        const updatedAts = initialSessions.map(session => session.updatedAt);
        const maxUpdatedAt = Math.max(...updatedAts);
        const oldestUpdatedAt = Math.min(...updatedAts);
        let cursor: { updatedAt: number; id?: string } = { updatedAt: maxUpdatedAt + 1 };

        for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
            const page = await this.fetchOlderSessionsPage({
                beforeUpdatedAt: cursor.updatedAt,
                beforeId: cursor.id,
                limit,
            });
            if (page.length === 0) return;

            const last = page[page.length - 1];
            if (last.updatedAt < oldestUpdatedAt || page.length < limit) return;
            cursor = { updatedAt: last.updatedAt, id: last.id };
        }
    }

    private fetchSharedSessions = async () => {
        if (!this.credentials || !this.encryption) return;

        const requestStartedAt = Date.now();
        const sharedSessions = await apiFetchSharedSessions(this.credentials);
        log.log(`📥 fetchSharedSessions: received ${sharedSessions.length} shared sessions`);

        // Decrypt data keys and initialize session encryptions
        const sessionKeys = new Map<string, Uint8Array | null>();
        for (const ss of sharedSessions) {
            if (ss.encryptedDataKey) {
                try {
                    const decrypted = await this.encryption.decryptEncryptionKey(ss.encryptedDataKey);
                    if (decrypted) {
                        sessionKeys.set(ss.sessionId, decrypted);
                        this.sessionDataKeys.set(ss.sessionId, decrypted);
                        this.encryptedSessionDataKeys.set(ss.sessionId, ss.encryptedDataKey);
                    } else {
                        console.error(`Failed to decrypt data key for shared session ${ss.sessionId}`);
                    }
                } catch (error) {
                    console.error(`Error decrypting data key for shared session ${ss.sessionId}:`, error);
                }
            }
        }
        await this.encryption.initializeSessions(sessionKeys);

        // Decrypt metadata for each shared session
        const decryptedSessions: Session[] = [];
        for (const ss of sharedSessions) {
            const sessionEncryption = this.encryption.getSessionEncryption(ss.sessionId);
            if (!sessionEncryption) {
                console.error(`Session encryption not found for shared session ${ss.sessionId}`);
                continue;
            }

            const metadata = ss.metadata
                ? await sessionEncryption.decryptMetadata(ss.metadataVersion, ss.metadata)
                : null;

            const agentState = ss.agentState
                ? await sessionEncryption.decryptAgentState(ss.agentStateVersion, ss.agentState)
                : null;

            const existingShared = storage.getState().sharedSessions[ss.sessionId];
            const thinkingState = resolveSessionRowThinking({
                active: ss.active,
                activeAt: ss.activeAt,
                hibernated: ss.hibernated,
                serverThinking: ss.thinking,
                existing: existingShared,
                hasNewerLiveSignal: (this.lastThinkingSignalAt.get(ss.sessionId) ?? 0) >= requestStartedAt,
            });

            decryptedSessions.push({
                id: ss.sessionId,
                seq: ss.seq,
                createdAt: ss.createdAt,
                updatedAt: ss.updatedAt,
                lastMessageAt: ss.lastMessageAt ?? null,
                active: ss.active,
                activeAt: ss.activeAt,
                ...(ss.hibernated !== undefined ? { hibernated: ss.hibernated } : {}),
                ...(ss.hibernatedAt !== undefined ? { hibernatedAt: ss.hibernatedAt } : {}),
                metadata,
                metadataVersion: ss.metadataVersion,
                agentState,
                agentStateVersion: ss.agentStateVersion,
                thinking: thinkingState.thinking,
                thinkingAt: thinkingState.thinkingAt,
                presence: ss.active ? "online" : ss.activeAt,
                owner: ss.sharedBy.id,
                ownerProfile: {
                    id: ss.sharedBy.id,
                    username: ss.sharedBy.username ?? null,
                    firstName: ss.sharedBy.firstName ?? '',
                    lastName: ss.sharedBy.lastName,
                    avatar: ss.sharedBy.avatar,
                },
                accessLevel: ss.accessLevel,
            });
        }

        storage.getState().applySharedSessions(decryptedSessions);
        this.scheduleSessionsCacheSave();
        log.log(`📥 fetchSharedSessions completed - processed ${decryptedSessions.length} shared sessions`);
    }


    public fetchSessionCapabilities = async (sessionId: string) => {
        if (!this.credentials || !this.encryption) return null;

        const sessionEncryption = this.encryption.getSessionEncryption(sessionId);
        if (!sessionEncryption) {
            return null;
        }

        const response = await fetch(`${getServerUrl()}/v1/sessions/${encodeURIComponent(sessionId)}/capabilities`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (response.status === 404) {
            return null;
        }
        if (!response.ok) {
            throw new Error(`Failed to fetch session capabilities: ${response.status}`);
        }

        const data = await response.json();
        if (!data.capabilities?.payload) {
            return null;
        }

        const decrypted = await sessionEncryption.decryptRaw(data.capabilities.payload);
        const parsed = SessionCapabilitiesSchema.safeParse(decrypted);
        if (!parsed.success) {
            return null;
        }

        storage.getState().applySessionCapabilities(
            sessionId,
            parsed.data,
            data.capabilities.version,
            data.capabilities.updatedAt
        );
        return parsed.data;
    }

    public refreshMachines = async () => {
        return this.fetchMachines();
    }

    private scheduledTasksSummaryInFlight: Promise<ScheduledTasksSummary | null> | null = null;

    public refreshScheduledTasksSummary = async (): Promise<ScheduledTasksSummary | null> => {
        if (!this.credentials || !this.encryption) return null;
        if (this.scheduledTasksSummaryInFlight) {
            return this.scheduledTasksSummaryInFlight;
        }
        const credentials = this.credentials;
        const encryption = this.encryption;
        let request: Promise<ScheduledTasksSummary | null> | null = null;
        request = (async () => {
            try {
                const summary = await apiFetchScheduledTasksSummary(credentials);
                storage.getState().setScheduledTasksSummary(summary);
                return summary;
            } catch (error) {
                if (error instanceof ScheduledTaskApiError && error.status === 404) {
                    try {
                        const tasks = await apiFetchScheduledTasks(credentials, encryption);
                        storage.getState().setScheduledTasks(tasks);
                        return storage.getState().scheduledTasksSummary;
                    } catch (fallbackError) {
                        console.warn('[sync] Failed to fetch scheduled tasks (legacy fallback):', fallbackError);
                        return storage.getState().scheduledTasksSummary;
                    }
                }
                console.warn('[sync] Failed to fetch scheduled tasks summary:', error);
                return storage.getState().scheduledTasksSummary;
            } finally {
                if (this.scheduledTasksSummaryInFlight === request) {
                    this.scheduledTasksSummaryInFlight = null;
                }
            }
        })();
        this.scheduledTasksSummaryInFlight = request;
        return request;
    }

    public refreshScheduledTasksTab = async (
        tab: ScheduledTaskListBucket,
        options?: { preserveOlder?: boolean; limit?: number; includeSummary?: boolean },
    ): Promise<ScheduledTasksPage | null> => {
        if (!this.credentials || !this.encryption) return null;
        const limit = options?.limit ?? DEFAULT_SCHEDULED_TASKS_PAGE_SIZE;
        const query = getScheduledTaskBucketQuery(tab);
        try {
            const [rawPage] = await Promise.all([
                apiFetchScheduledTasksPage(this.credentials, this.encryption, {
                    ...query,
                    limit,
                }),
                options?.includeSummary === false ? Promise.resolve(null) : this.refreshScheduledTasksSummary(),
            ]);
            // Guard against older servers that ignore `inactiveKind` by filtering returned items locally.
            const page: ScheduledTasksPage = query.inactiveKind
                ? {
                    ...rawPage,
                    tasks: rawPage.tasks.filter((task) => taskMatchesScheduledTaskBucket(task, tab)),
                }
                : rawPage;
            storage.getState().setScheduledTaskTabPage(tab, page, {
                preserveOlder: options?.preserveOlder,
            });
            return page;
        } catch (error) {
            console.warn(`[sync] Failed to fetch scheduled tasks tab (${tab}):`, error);
            return null;
        }
    }

    public loadMoreScheduledTasksTab = async (
        tab: ScheduledTaskListBucket,
        limit = DEFAULT_SCHEDULED_TASKS_PAGE_SIZE,
    ): Promise<ScheduledTasksPage | null> => {
        if (!this.credentials || !this.encryption) return null;
        const meta = storage.getState().scheduledTaskTabs[tab];
        if (!meta.hasMore || !meta.nextCursor) return null;
        const query = getScheduledTaskBucketQuery(tab);
        const rawPage = await apiFetchScheduledTasksPage(this.credentials, this.encryption, {
            ...query,
            limit,
            beforeCursor: meta.nextCursor,
        });
        const page: ScheduledTasksPage = query.inactiveKind
            ? {
                ...rawPage,
                tasks: rawPage.tasks.filter((task) => taskMatchesScheduledTaskBucket(task, tab)),
            }
            : rawPage;
        storage.getState().appendScheduledTaskTabPage(tab, page);
        return page;
    }

    private sessionScheduledTasksFetchedAt = new Map<string, number>();
    private inFlightSessionScheduledTasks = new Map<string, Promise<DecryptedScheduledTask[]>>();

    private sessionScheduledTasksCacheKey = (sessionId: string, originTaskId?: string | null): string =>
        `${sessionId}:${originTaskId ?? ''}`;

    public invalidateSessionScheduledTasksCache = (): void => {
        this.sessionScheduledTasksFetchedAt.clear();
    }

    public isScheduledTasksForSessionFresh = (
        sessionId: string,
        originTaskId?: string | null,
        staleMs = 60_000,
    ): boolean => {
        if (staleMs <= 0) return false;
        const lastFetchedAt = this.sessionScheduledTasksFetchedAt.get(
            this.sessionScheduledTasksCacheKey(sessionId, originTaskId),
        );
        return lastFetchedAt != null && Date.now() - lastFetchedAt < staleMs;
    }

    public refreshScheduledTasksForSession = async (
        sessionId: string,
        originTaskId?: string | null,
        options?: { staleMs?: number },
    ): Promise<DecryptedScheduledTask[]> => {
        if (!this.credentials || !this.encryption) return [];
        const cacheKey = this.sessionScheduledTasksCacheKey(sessionId, originTaskId);
        const staleMs = options?.staleMs ?? 0;
        if (staleMs > 0) {
            const lastFetchedAt = this.sessionScheduledTasksFetchedAt.get(cacheKey);
            if (lastFetchedAt != null && Date.now() - lastFetchedAt < staleMs) {
                return storage.getState().scheduledTasks.filter(
                    (t) => t.reuseSessionId === sessionId || (originTaskId != null && t.id === originTaskId),
                );
            }
        }
        const existing = this.inFlightSessionScheduledTasks.get(cacheKey);
        if (existing) {
            return existing;
        }
        const task = (async (): Promise<DecryptedScheduledTask[]> => {
            if (!this.credentials || !this.encryption) return [];
            try {
                const boundTasks = await apiFetchScheduledTasks(this.credentials, this.encryption, {
                    reuseSessionId: sessionId,
                });
                if (boundTasks.length > 0) {
                    storage.getState().mergeScheduledTasksCache(boundTasks);
                }
                let result = boundTasks;
                if (
                    originTaskId
                    && !boundTasks.some((t) => t.id === originTaskId)
                    && !storage.getState().scheduledTasks.some((t) => t.id === originTaskId)
                ) {
                    try {
                        const detail = await apiFetchScheduledTaskDetail(this.credentials, this.encryption, originTaskId, 1);
                        storage.getState().mergeScheduledTasksCache([detail.task]);
                        result = [...boundTasks, detail.task];
                    } catch {
                        // Origin task may have been deleted; ignore 404.
                    }
                }
                this.sessionScheduledTasksFetchedAt.set(cacheKey, Date.now());
                return result;
            } catch (error) {
                console.warn('[sync] Failed to fetch session scheduled tasks:', error);
                return [];
            }
        })();
        this.inFlightSessionScheduledTasks.set(cacheKey, task);
        void task.finally(() => {
            if (this.inFlightSessionScheduledTasks.get(cacheKey) === task) {
                this.inFlightSessionScheduledTasks.delete(cacheKey);
            }
        });
        return task;
    }

    public refreshScheduledTasksForExternal = async (
        externalSource: 'dootask' | 'github',
        externalResourceId: string,
    ): Promise<DecryptedScheduledTask[]> => {
        if (!this.credentials || !this.encryption) return [];
        try {
            const tasks = await apiFetchScheduledTasks(this.credentials, this.encryption, {
                externalSource,
                externalResourceId,
            });
            if (tasks.length > 0) {
                storage.getState().mergeScheduledTasksCache(tasks);
            }
            return tasks;
        } catch (error) {
            console.warn('[sync] Failed to fetch external scheduled tasks:', error);
            return [];
        }
    }

    public refreshScheduledTasks = async (): Promise<DecryptedScheduledTask[]> => {
        if (!this.credentials || !this.encryption) return [];
        const tabs = storage.getState().scheduledTaskTabs;
        const refreshes: Array<Promise<unknown>> = [this.refreshScheduledTasksSummary()];
        for (const bucket of ALL_SCHEDULED_TASK_BUCKETS) {
            if (tabs[bucket].loaded) {
                refreshes.push(this.refreshScheduledTasksTab(bucket, { preserveOlder: true, includeSummary: false }));
            }
        }
        await Promise.all(refreshes);
        return storage.getState().scheduledTasks;
    }

    public refreshScheduledTaskDetail = async (
        taskId: string,
        options?: { preserveOlderRuns?: boolean; runsLimit?: number },
    ): Promise<ScheduledTaskDetailResponse | null> => {
        if (!this.credentials || !this.encryption) return null;
        const detail = await apiFetchScheduledTaskDetail(
            this.credentials,
            this.encryption,
            taskId,
            options?.runsLimit ?? DEFAULT_SCHEDULED_TASK_RUNS_PAGE_SIZE,
        );
        const meta = {
            hasMore: detail.runsHasMore,
            nextCursor: detail.runsNextCursor,
            totalCount: detail.runsTotalCount,
        };
        storage.getState().mergeScheduledTasksCache([detail.task]);
        if (options?.preserveOlderRuns) {
            storage.getState().mergeScheduledTaskRunsHead(taskId, detail.runs, meta);
        } else {
            storage.getState().setScheduledTaskRuns(taskId, detail.runs, meta);
        }
        return detail;
    }

    public loadMoreScheduledTaskRuns = async (
        taskId: string,
        limit = DEFAULT_SCHEDULED_TASK_RUNS_PAGE_SIZE,
    ): Promise<ScheduledTaskRunsPage | null> => {
        if (!this.credentials || !this.encryption) return null;
        const meta = storage.getState().scheduledTaskRunsMetaByTaskId[taskId];
        if (!meta?.hasMore || !meta.nextCursor) return null;
        const page = await apiFetchScheduledTaskRuns(this.credentials, this.encryption, taskId, {
            limit,
            beforeId: meta.nextCursor,
        });
        storage.getState().appendScheduledTaskRuns(taskId, page);
        return page;
    }

    public createScheduledTask = async (input: ScheduledTaskInput): Promise<DecryptedScheduledTask> => {
        if (!this.credentials || !this.encryption) throw new Error('Not authenticated');
        const created = await apiCreateScheduledTask(this.credentials, this.encryption, input);
        this.invalidateSessionScheduledTasksCache();
        storage.getState().upsertScheduledTask(created);
        void this.refreshScheduledTasksSummary();
        return created;
    }

    public updateScheduledTask = async (
        taskId: string,
        patch: { enabled?: boolean; reuseSessionId?: string | null; fullInput?: ScheduledTaskInput; nextPayloadVersion?: number },
    ): Promise<DecryptedScheduledTask> => {
        if (!this.credentials || !this.encryption) throw new Error('Not authenticated');
        const updated = await apiUpdateScheduledTask(this.credentials, this.encryption, taskId, patch);
        this.invalidateSessionScheduledTasksCache();
        storage.getState().upsertScheduledTask(updated);
        void this.refreshScheduledTasksSummary();
        return updated;
    }

    private scheduledTaskViewedReportedRunAt = new Map<string, number>();

    public markScheduledTaskViewed = (taskId: string, viewedAt?: number): void => {
        storage.getState().markScheduledTaskViewed(taskId, viewedAt);

        if (!this.credentials) return;
        const task = storage.getState().scheduledTasks.find((t) => t.id === taskId);
        if (!task?.lastRunAt) return;
        const lastRunMs = Date.parse(task.lastRunAt);
        if (Number.isNaN(lastRunMs)) return;

        const syncedViewedMs = task.lastViewedAt ? Date.parse(task.lastViewedAt) : 0;
        if (!Number.isNaN(syncedViewedMs) && syncedViewedMs >= lastRunMs) return;
        if (this.scheduledTaskViewedReportedRunAt.get(taskId) === lastRunMs) return;

        this.scheduledTaskViewedReportedRunAt.set(taskId, lastRunMs);
        void apiMarkScheduledTaskViewed(this.credentials, taskId)
            .then((res) => {
                storage.getState().applyScheduledTaskViewed(taskId, res.lastViewedAt);
                void this.refreshScheduledTasksSummary();
            })
            .catch(() => {
                if (this.scheduledTaskViewedReportedRunAt.get(taskId) === lastRunMs) {
                    this.scheduledTaskViewedReportedRunAt.delete(taskId);
                }
            });
    }

    public markAllScheduledTasksViewed = (): number => {
        const state = storage.getState();
        const unreadTasks = getUnreadScheduledTasks(state.scheduledTasks, state.scheduledTaskLastViewedAt);
        const summaryUnread = state.scheduledTasksSummary?.unreadCount ?? 0;
        const totalUnread = Math.max(unreadTasks.length, summaryUnread);
        if (totalUnread === 0) return 0;

        const now = Date.now();
        let maxViewedAt = now;
        const taskIds: string[] = [];
        const reportedRunAt = new Map<string, number>();

        for (const task of unreadTasks) {
            taskIds.push(task.id);
            const lastRunMs = task.lastRunAt ? Date.parse(task.lastRunAt) : NaN;
            if (!Number.isNaN(lastRunMs)) {
                if (lastRunMs > maxViewedAt) maxViewedAt = lastRunMs;
                reportedRunAt.set(task.id, lastRunMs);
            }
        }

        storage.getState().markScheduledTasksViewed(taskIds, maxViewedAt, { dismissAll: true });

        if (!this.credentials) return totalUnread;

        const credentials = this.credentials;
        const toSyncIds: string[] = [];
        for (const task of unreadTasks) {
            const lastRunMs = reportedRunAt.get(task.id);
            if (lastRunMs === undefined) continue;
            const syncedViewedMs = task.lastViewedAt ? Date.parse(task.lastViewedAt) : 0;
            if (!Number.isNaN(syncedViewedMs) && syncedViewedMs >= lastRunMs) continue;
            if (this.scheduledTaskViewedReportedRunAt.get(task.id) === lastRunMs) continue;
            this.scheduledTaskViewedReportedRunAt.set(task.id, lastRunMs);
            toSyncIds.push(task.id);
        }

        void apiMarkAllScheduledTasksViewed(credentials)
            .then((res) => {
                storage.getState().applyScheduledTasksViewed(res.updated);
                void this.refreshScheduledTasksSummary();
            })
            .catch(() => {
                for (const id of toSyncIds) {
                    const lastRunMs = reportedRunAt.get(id);
                    void apiMarkScheduledTaskViewed(credentials, id)
                        .then((res) => {
                            storage.getState().applyScheduledTaskViewed(id, res.lastViewedAt);
                        })
                        .catch(() => {
                            if (lastRunMs !== undefined && this.scheduledTaskViewedReportedRunAt.get(id) === lastRunMs) {
                                this.scheduledTaskViewedReportedRunAt.delete(id);
                            }
                        });
                }
            });

        return totalUnread;
    }

    public deleteScheduledTask = async (taskId: string): Promise<void> => {
        if (!this.credentials) throw new Error('Not authenticated');
        await apiDeleteScheduledTask(this.credentials, taskId);
        this.invalidateSessionScheduledTasksCache();
        this.scheduledTaskViewedReportedRunAt.delete(taskId);
        storage.getState().removeScheduledTask(taskId);
        void this.refreshScheduledTasksSummary();
    }

    public triggerScheduledTaskNow = async (taskId: string, machineId: string): Promise<DecryptedScheduledTaskRun> => {
        if (!this.credentials || !this.encryption) throw new Error('Not authenticated');
        const run = await apiTriggerScheduledTaskNow(this.credentials, this.encryption, taskId, machineId);
        this.invalidateSessionScheduledTasksCache();
        storage.getState().prependScheduledTaskRun(taskId, run);
        void this.refreshScheduledTasks();
        return run;
    }

    public cancelScheduledTaskRun = async (taskId: string, runId: string): Promise<DecryptedScheduledTaskRun> => {
        if (!this.credentials || !this.encryption) throw new Error('Not authenticated');
        const run = await apiCancelScheduledTaskRun(this.credentials, this.encryption, runId);
        this.invalidateSessionScheduledTasksCache();
        const existingRuns = storage.getState().scheduledTaskRunsByTaskId[taskId] ?? [];
        storage.getState().setScheduledTaskRuns(taskId, existingRuns.map((r) => (r.id === run.id ? run : r)));
        void this.refreshScheduledTasks();
        return run;
    }

    private reconcileThinkingStates = (thinkingSessionIds: unknown, requestStartedAt: number) => {
        if (!Array.isArray(thinkingSessionIds)) return;
        const thinkingSet = new Set<string>(
            thinkingSessionIds.filter((id): id is string => typeof id === 'string')
        );
        const skipSessionIds = new Set<string>();
        for (const [sessionId, signalAt] of this.lastThinkingSignalAt.entries()) {
            if (signalAt >= requestStartedAt) {
                skipSessionIds.add(sessionId);
            }
        }
        storage.getState().reconcileSessionThinkingStates(thinkingSet, { skipSessionIds });
    }

    private decryptSessionRows = async (sessions: Array<{
        id: string;
        seq: number;
        metadata: string;
        metadataVersion: number;
        agentState: string | null;
        agentStateVersion: number;
        dataEncryptionKey: string | null;
        active: boolean;
        activeAt: number;
        thinking?: boolean;
        hibernated?: boolean;
        hibernatedAt?: number | null;
        lastMessageAt?: number | null;
        parentSessionId?: string | null;
        subsessionDepth?: number;
        subsessionBatchId?: string | null;
        subsessionStatus?: string | null;
        createdAt: number;
        updatedAt: number;
        lastMessage?: ApiMessage | null;
        isShared?: boolean;
    }>, requestStartedAt?: number): Promise<Session[]> => {
        const sessionKeys = new Map<string, Uint8Array | null>();
        for (const session of sessions) {
            if (session.dataEncryptionKey) {
                const decrypted = await this.encryption.decryptEncryptionKey(session.dataEncryptionKey);
                if (!decrypted) {
                    console.error(`Failed to decrypt data encryption key for session ${session.id}`);
                    continue;
                }
                sessionKeys.set(session.id, decrypted);
                this.sessionDataKeys.set(session.id, decrypted);
                this.encryptedSessionDataKeys.set(session.id, session.dataEncryptionKey);
            } else {
                sessionKeys.set(session.id, null);
                this.encryptedSessionDataKeys.set(session.id, null);
            }
        }
        await this.encryption.initializeSessions(sessionKeys);

        const decryptedSessions: Session[] = [];
        for (const session of sessions) {
            const sessionEncryption = this.encryption.getSessionEncryption(session.id);
            if (!sessionEncryption) {
                console.error(`Session encryption not found for ${session.id} - this should never happen`);
                continue;
            }

            const metadata = await sessionEncryption.decryptMetadata(session.metadataVersion, session.metadata);
            const agentState = await sessionEncryption.decryptAgentState(session.agentStateVersion, session.agentState);
            const existingSession = storage.getState().sessions[session.id];
            const hasNewerLiveSignal = requestStartedAt !== undefined
                && (this.lastThinkingSignalAt.get(session.id) ?? 0) >= requestStartedAt;
            const thinkingState = resolveSessionRowThinking({
                active: session.active,
                activeAt: session.activeAt,
                hibernated: session.hibernated,
                serverThinking: session.thinking,
                existing: existingSession,
                hasNewerLiveSignal,
            });

            decryptedSessions.push({
                ...session,
                thinking: thinkingState.thinking,
                thinkingAt: thinkingState.thinkingAt,
                metadata,
                agentState,
                presence: session.active ? 'online' : session.activeAt,
            });
        }

        return decryptedSessions;
    }

    public fetchOlderSessionsPage = async (params: { beforeUpdatedAt: number; beforeId?: string; limit?: number; persistToStore?: boolean }): Promise<Session[]> => {
        if (!this.credentials || !this.encryption) return [];

        const API_ENDPOINT = getServerUrl();
        const query = new URLSearchParams({
            beforeUpdatedAt: String(params.beforeUpdatedAt),
            limit: String(params.limit ?? 150),
        });
        if (params.beforeId) {
            query.set('beforeId', params.beforeId);
        }

        const requestStartedAt = Date.now();
        const response = await fetch(`${API_ENDPOINT}/v1/sessions?${query.toString()}`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch older sessions: ${response.status}`);
        }

        const data = await response.json();
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        const decryptedSessions = await this.decryptSessionRows(sessions, requestStartedAt);
        const persist = params.persistToStore ?? true;
        if (decryptedSessions.length > 0 && persist) {
            this.applySessions(decryptedSessions);
        }
        return decryptedSessions;
    }

    public refreshSessions = async () => {
        await this.sessionsSync.invalidateAndAwait();
    }

    public refreshSessionsIfStale = async (staleMs: number) => {
        if (
            staleMs > 0
            && storage.getState().socketStatus === 'connected'
            && Date.now() - this.lastSessionsFetchedAt < staleMs
        ) {
            return;
        }
        await this.sessionsSync.invalidateAndAwait();
    }

    public refreshSessionsWithReconcile = async () => {
        await this.refreshSessions();
        await this.reconcileSessions();
    }

    public refreshFriends = () => {
        this.friendsSync.invalidate();
        this.friendRequestsSync.invalidate();
        this.feedSync.invalidate();
    }

    public refreshInbox = async () => {
        this.feedFullRefresh = true;
        await Promise.all([
            this.feedSync.invalidateAndAwait(),
            this.friendsSync.invalidateAndAwait(),
            this.friendRequestsSync.invalidateAndAwait(),
        ]);
    }

    public loadMoreNotices = async (): Promise<boolean> => {
        if (!this.credentials) return false;
        const tail = storage.getState().feedTail;
        if (!tail) return false;
        const response = await fetchFeed(this.credentials, {
            limit: 50,
            before: tail,
            kind: 'notice',
        });
        storage.getState().applyFeedItems(response.items, response.hasMore);
        return response.hasMore;
    }

    public markAllNoticesRead = (): number => {
        const unreadNoticeIds = storage.getState().feedItems
            .filter(isUnreadNotice)
            .map((item) => item.id);
        if (unreadNoticeIds.length === 0) return 0;

        storage.getState().markAllNoticesRead();
        if (this.credentials) {
            void apiMarkAllNoticesRead(this.credentials, unreadNoticeIds).catch((error) => {
                console.error('Failed to mark all notices as read:', error);
            });
        }
        return unreadNoticeIds.length;
    }

    public getCredentials() {
        return this.credentials;
    }

    public reconcileSessions = async () => {
        if (!this.credentials || !this.encryption) return;

        const state = storage.getState();
        const known: Record<string, number> = {};
        for (const session of Object.values(state.sessions)) {
            known[session.id] = session.updatedAt;
        }

        const requestStartedAt = Date.now();
        const response = await fetch(`${getServerUrl()}/v1/sessions/diff`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                since: this.lastSessionsCursorMs > 0 ? this.lastSessionsCursorMs : undefined,
                known
            })
        });

        // Older self-hosted servers may not have the diff endpoint yet. Keep
        // normal incremental sync working and simply skip the reconcile pass.
        if (response.status === 404) {
            log.log('📥 reconcileSessions skipped: server does not support /v1/sessions/diff');
            return;
        }

        if (!response.ok) {
            throw new Error(`Failed to diff sessions: ${response.status}`);
        }

        const data = await response.json();
        const sessions = Array.isArray(data.sessions) ? data.sessions as Array<{
            id: string;
            seq: number;
            metadata: string;
            metadataVersion: number;
            agentState: string | null;
            agentStateVersion: number;
            dataEncryptionKey: string | null;
            active: boolean;
            activeAt: number;
            lastMessageAt?: number | null;
            createdAt: number;
            updatedAt: number;
            lastMessage: ApiMessage | null;
            isShared?: boolean;
        }> : [];
        const deletedSessionIds = Array.isArray(data.deletedSessionIds)
            ? data.deletedSessionIds as string[]
            : [];

        let maxCursor = this.lastSessionsCursorMs;
        if (typeof data.cursor === 'number' && data.cursor > maxCursor) {
            maxCursor = data.cursor;
        }
        for (const row of sessions) {
            if (row.updatedAt > maxCursor) maxCursor = row.updatedAt;
        }

        if (deletedSessionIds.length > 0) {
            this.applyDeletedSessions(deletedSessionIds);
        }
        if (sessions.length > 0) {
            const decryptedSessions = await this.decryptSessionRows(sessions, requestStartedAt);
            this.applySessions(decryptedSessions);
        }
        this.reconcileThinkingStates(data.thinkingSessionIds, requestStartedAt);
        this.lastSessionsCursorMs = maxCursor;
        this.scheduleSessionsCacheSave();

        log.log(`📥 reconcileSessions completed - updated ${sessions.length}, deleted ${deletedSessionIds.length}, cursor=${maxCursor}`);
    }

    /**
     * Get the decrypted data encryption key for a session.
     * Returns null if the key hasn't been fetched/decrypted yet.
     */
    public getSessionDataKey(sessionId: string): Uint8Array | null {
        const key = this.sessionDataKeys.get(sessionId);
        if (!key) return null;
        return new Uint8Array(key);
    }

    async #handOrchestratorKey(machines: Array<{ id: string; orchestratorKey?: string | null }>) {
        const key = encodeBase64(this.encryption.orchestratorKey);
        for (const machine of machines) {
            const machineEncryption = this.encryption.getMachineEncryption(machine.id);
            const held = machine.orchestratorKey && machineEncryption ? await machineEncryption.decryptRaw(machine.orchestratorKey) : null;
            if (!machineEncryption || held?.key === key) {
                continue;
            }
            await fetch(`${getServerUrl()}/v1/machines/${encodeURIComponent(machine.id)}/orchestrator-key`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.credentials.token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ orchestratorKey: await machineEncryption.encryptRaw({ key }) }),
            });
        }
    }

    private fetchMachines = async () => {
        if (!this.credentials) return;

        console.log('📊 Sync: Fetching machines...');
        const API_ENDPOINT = getServerUrl();
        const response = await fetch(`${API_ENDPOINT}/v1/machines`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            console.error(`Failed to fetch machines: ${response.status}`);
            return;
        }

        const data = await response.json();
        console.log(`📊 Sync: Fetched ${Array.isArray(data) ? data.length : 0} machines from server`);
        const machines = data as Array<{
            id: string;
            metadata: string;
            metadataVersion: number;
            daemonState?: string | null;
            daemonStateVersion?: number;
            dataEncryptionKey?: string | null; // Add support for per-machine encryption keys
            orchestratorKey?: string | null;
            seq: number;
            active: boolean;
            activeAt: number;  // Changed from lastActiveAt
            createdAt: number;
            updatedAt: number;
        }>;

        // First, collect and decrypt encryption keys for all machines
        const machineKeysMap = new Map<string, Uint8Array | null>();
        for (const machine of machines) {
            if (machine.dataEncryptionKey) {
                const decryptedKey = await this.encryption.decryptEncryptionKey(machine.dataEncryptionKey);
                if (!decryptedKey) {
                    console.error(`Failed to decrypt data encryption key for machine ${machine.id}`);
                    continue;
                }
                machineKeysMap.set(machine.id, decryptedKey);
                this.machineDataKeys.set(machine.id, decryptedKey);
            } else {
                machineKeysMap.set(machine.id, null);
            }
        }

        // Initialize machine encryptions
        await this.encryption.initializeMachines(machineKeysMap);

        // Hand the orchestrator key to machines that cannot derive it (signed in by the app, with a
        // data key) and do not hold it yet, sealed with the machine's data key (fire-and-forget:
        // the next fetch retries)
        this.#handOrchestratorKey(machines.filter((machine) => machineKeysMap.get(machine.id))).catch(() => {});

        // Process all machines first, then update state once
        const decryptedMachines: Machine[] = [];

        for (const machine of machines) {
            // Get machine-specific encryption (might exist from previous initialization)
            const machineEncryption = this.encryption.getMachineEncryption(machine.id);
            if (!machineEncryption) {
                console.error(`Machine encryption not found for ${machine.id} - this should never happen`);
                continue;
            }

            try {

                // Use machine-specific encryption (which handles fallback internally)
                const metadata = machine.metadata
                    ? await machineEncryption.decryptMetadata(machine.metadataVersion, machine.metadata)
                    : null;

                const daemonState = machine.daemonState
                    ? await machineEncryption.decryptDaemonState(machine.daemonStateVersion || 0, machine.daemonState)
                    : null;

                decryptedMachines.push({
                    id: machine.id,
                    seq: machine.seq,
                    createdAt: machine.createdAt,
                    updatedAt: machine.updatedAt,
                    active: machine.active,
                    activeAt: machine.activeAt,
                    metadata,
                    metadataVersion: machine.metadataVersion,
                    daemonState,
                    daemonStateVersion: machine.daemonStateVersion || 0
                });
            } catch (error) {
                console.error(`Failed to decrypt machine ${machine.id}:`, error);
                // Still add the machine with null metadata
                decryptedMachines.push({
                    id: machine.id,
                    seq: machine.seq,
                    createdAt: machine.createdAt,
                    updatedAt: machine.updatedAt,
                    active: machine.active,
                    activeAt: machine.activeAt,
                    metadata: null,
                    metadataVersion: machine.metadataVersion,
                    daemonState: null,
                    daemonStateVersion: 0
                });
            }
        }

        // Replace entire machine state with fetched machines, keeping metadata and daemon state that
        // update-machine brought in while the fetch was in flight (newer than what it returned)
        const current = storage.getState().machines;
        const mergedMachines = decryptedMachines.map((machine) => {
            const local = current[machine.id];
            if (!local) return machine;
            const merged = { ...machine };
            if (local.metadataVersion > machine.metadataVersion) {
                merged.metadata = local.metadata;
                merged.metadataVersion = local.metadataVersion;
            }
            if (local.daemonStateVersion > machine.daemonStateVersion) {
                merged.daemonState = local.daemonState;
                merged.daemonStateVersion = local.daemonStateVersion;
            }
            return merged;
        });
        storage.getState().applyMachines(mergedMachines, true);
        log.log(`🖥️ fetchMachines completed - processed ${decryptedMachines.length} machines`);
    }

    private fetchFriends = async () => {
        if (!this.credentials) return;
        
        try {
            log.log('👥 Fetching friends list...');
            const friendsList = await getFriendsList(this.credentials);
            storage.getState().applyFriends(friendsList);
            log.log(`👥 fetchFriends completed - processed ${friendsList.length} friends`);
        } catch (error) {
            console.error('Failed to fetch friends:', error);
            // Silently handle error - UI will show appropriate state
        }
    }

    private fetchFriendRequests = async () => {
        // Friend requests are now included in the friends list with status='pending'
        // This method is kept for backward compatibility but does nothing
        log.log('👥 fetchFriendRequests called - now handled by fetchFriends');
    }

    private fetchFeed = async () => {
        if (!this.credentials) return;

        // Full refresh mode: treat as fresh load (ignore existing cursors) so cross-device
        // read/unread/delete changes made while offline or backgrounded are reconciled.
        const isFullRefresh = this.feedFullRefresh;
        this.feedFullRefresh = false;

        try {
            log.log('📰 Fetching feed...' + (isFullRefresh ? ' (full refresh)' : ''));
            const state = storage.getState();
            const existingItems = state.feedItems;
            const head = isFullRefresh ? null : state.feedHead;

            let allItems: FeedItem[] = [];
            let hasMore = true;
            let cursor: { before?: string; after?: string } | undefined = head ? { after: head } : undefined;
            let loadedCount = 0;
            const maxItems = 500;

            while (hasMore && loadedCount < maxItems) {
                const response = await fetchFeed(this.credentials, {
                    limit: 100,
                    ...cursor
                });

                const foundKnown = !!head && response.items.some(item =>
                    existingItems.some(existing => existing.id === item.id)
                );

                allItems.push(...response.items);
                loadedCount += response.items.length;
                hasMore = response.hasMore && !foundKnown;

                if (response.items.length > 0) {
                    const lastItem = response.items[response.items.length - 1];
                    cursor = head ? { after: lastItem.cursor } : { before: lastItem.cursor };
                } else {
                    hasMore = false;
                }
            }
            
            // Collect user IDs from friend-related feed items
            const userIds = new Set<string>();
            allItems.forEach(item => {
                if (item.body && (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted')) {
                    userIds.add(item.body.uid);
                }
            });
            
            // Fetch missing users
            if (userIds.size > 0) {
                await this.assumeUsers(Array.from(userIds));
            }
            
            // Filter out items where user is not found (404)
            const users = storage.getState().users;
            const compatibleItems = allItems.filter(item => {
                // Keep text items
                if (item.body.kind === 'text') return true;
                
                // For friend-related items, check if user exists and is not null (404)
                if (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted') {
                    const userProfile = users[item.body.uid];
                    // Keep item only if user exists and is not null
                    return userProfile !== null && userProfile !== undefined;
                }
                
                return true;
            });
            
            // Full refresh replaces all items; incremental merges new ones
            const isFullOrInitialLoad = isFullRefresh || !head;
            if (isFullRefresh) {
                storage.getState().replaceFeedItems(compatibleItems, hasMore);
            } else {
                storage.getState().applyFeedItems(compatibleItems, isFullOrInitialLoad ? hasMore : undefined);
            }
            log.log(`📰 fetchFeed completed - loaded ${compatibleItems.length} compatible items (${allItems.length - compatibleItems.length} filtered)${isFullRefresh ? ' (replaced)' : ''}`);
        } catch (error) {
            if (isFullRefresh) {
                this.feedFullRefresh = true;
            }
            console.error('Failed to fetch feed:', error);
        }
    }

    private syncSessionModeConfig = async () => {
        if (!this.credentials) return;

        let pending = this.pendingSessionModePatches.splice(0);
        const maxRetries = 3;
        let retryCount = 0;
        let didWriteSuccessfully = false;

        if (pending.length > 0) {
            let baseVersion = storage.getState().sessionModeConfigVersion;
            let baseDoc = normalizeSessionModeConfig(storage.getState().sessionModeConfig);

            while (retryCount < maxRetries) {
                const mergedDoc = applySessionModeConfigPatches(baseDoc, pending);
                const value = encodeSessionModeConfigValue(mergedDoc);

                const result = await kvMutate(this.credentials, [{
                    key: SESSION_MODE_CONFIG_KV_KEY,
                    value,
                    version: baseVersion,
                }]);

                if (result.success) {
                    const nextVersion = result.results[0]?.version ?? baseVersion;
                    storage.getState().applySessionModeConfigFromCloud(mergedDoc, nextVersion);
                    pending = [];
                    didWriteSuccessfully = true;
                    break;
                }

                const mismatch = result.errors.find(e => e.key === SESSION_MODE_CONFIG_KV_KEY);
                if (!mismatch) {
                    this.pendingSessionModePatches = [...pending, ...this.pendingSessionModePatches];
                    throw new Error('Failed to update session mode config: missing mismatch payload');
                }

                baseVersion = mismatch.version;
                baseDoc = mismatch.value
                    ? decodeSessionModeConfigValue(mismatch.value)
                    : createEmptySessionModeConfig();

                storage.getState().applySessionModeConfigFromCloud(baseDoc, baseVersion);
                retryCount += 1;
            }

            if (pending.length > 0) {
                this.pendingSessionModePatches = [...pending, ...this.pendingSessionModePatches];
                throw new Error(`Session mode config sync failed after ${maxRetries} retries due to version conflicts`);
            }
        }

        if (didWriteSuccessfully) {
            this.lastSessionModeConfigFetchedAt = Date.now();
            return;
        }

        const latest = await kvGet(this.credentials, SESSION_MODE_CONFIG_KV_KEY);
        this.lastSessionModeConfigFetchedAt = Date.now();
        if (!latest) {
            storage.getState().applySessionModeConfigFromCloud(createEmptySessionModeConfig(), -1);
            return;
        }
        const doc = decodeSessionModeConfigValue(latest.value);
        storage.getState().applySessionModeConfigFromCloud(doc, latest.version);
    }

    private syncSessionAppearance = async () => {
        if (!this.credentials) return;

        let pending = this.pendingSessionAppearancePatches.splice(0);
        const maxRetries = 3;
        let retryCount = 0;
        let didWriteSuccessfully = false;

        if (pending.length > 0) {
            let baseVersion = storage.getState().sessionAppearanceVersion;
            let baseDoc = normalizeSessionAppearance(storage.getState().sessionAppearance);

            while (retryCount < maxRetries) {
                const mergedDoc = applySessionAppearancePatches(baseDoc, pending);
                const result = await kvMutate(this.credentials, [{
                    key: SESSION_APPEARANCE_KV_KEY,
                    value: encodeSessionAppearanceValue(mergedDoc),
                    version: baseVersion,
                }]);

                if (result.success) {
                    const nextVersion = result.results[0]?.version ?? baseVersion;
                    storage.getState().applySessionAppearanceFromCloud(mergedDoc, nextVersion);
                    pending = [];
                    didWriteSuccessfully = true;
                    break;
                }

                const mismatch = result.errors.find(error => error.key === SESSION_APPEARANCE_KV_KEY);
                if (!mismatch) {
                    this.pendingSessionAppearancePatches = [...pending, ...this.pendingSessionAppearancePatches];
                    throw new Error('Failed to update session appearance: missing mismatch payload');
                }

                baseVersion = mismatch.version;
                baseDoc = mismatch.value
                    ? decodeSessionAppearanceValue(mismatch.value)
                    : createEmptySessionAppearance();
                storage.getState().applySessionAppearanceFromCloud(baseDoc, baseVersion);
                retryCount += 1;
            }

            if (pending.length > 0) {
                this.pendingSessionAppearancePatches = [...pending, ...this.pendingSessionAppearancePatches];
                throw new Error(`Session appearance sync failed after ${maxRetries} retries due to version conflicts`);
            }
        }

        if (didWriteSuccessfully) return;

        const latest = await kvGet(this.credentials, SESSION_APPEARANCE_KV_KEY);
        if (!latest) {
            storage.getState().applySessionAppearanceFromCloud(createEmptySessionAppearance(), -1);
            return;
        }
        storage.getState().applySessionAppearanceFromCloud(
            decodeSessionAppearanceValue(latest.value),
            latest.version,
        );
    }

    private syncSettings = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const maxRetries = 3;
        let retryCount = 0;

        // Apply pending settings
        if (Object.keys(this.pendingSettings).length > 0) {

            while (retryCount < maxRetries) {
                let version = storage.getState().settingsVersion;
                let settings = applySettings(storage.getState().settings, this.pendingSettings);
                const response = await fetch(`${API_ENDPOINT}/v1/account/settings`, {
                    method: 'POST',
                    body: JSON.stringify({
                        settings: await this.encryption.encryptRaw(settings),
                        expectedVersion: version ?? 0
                    }),
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json'
                    }
                });
                const data = await response.json() as {
                    success: false,
                    error: string,
                    currentVersion: number,
                    currentSettings: string | null
                } | {
                    success: true
                };
                if (data.success) {
                    this.pendingSettings = {};
                    savePendingSettings({});
                    break;
                }
                if (data.error === 'version-mismatch') {
                    // Parse server settings
                    const serverSettings = data.currentSettings
                        ? settingsParse(await this.encryption.decryptRaw(data.currentSettings))
                        : { ...settingsDefaults };

                    // Merge: server base + our pending changes (our changes win)
                    const mergedSettings = applySettings(serverSettings, this.pendingSettings);

                    // Update local storage with merged result at server's version
                    storage.getState().applySettings(mergedSettings, data.currentVersion);

                    // Sync tracking state with merged settings
                    if (tracking) {
                        mergedSettings.analyticsOptOut ? tracking.optOut() : tracking.optIn();
                    }

                    // Log and retry
                    console.log('settings version-mismatch, retrying', {
                        serverVersion: data.currentVersion,
                        retry: retryCount + 1,
                        pendingKeys: Object.keys(this.pendingSettings)
                    });
                    retryCount++;
                    continue;
                } else {
                    throw new Error(`Failed to sync settings: ${data.error}`);
                }
            }
        }

        // If exhausted retries, throw to trigger outer backoff delay
        if (retryCount >= maxRetries) {
            throw new Error(`Settings sync failed after ${maxRetries} retries due to version conflicts`);
        }

        // Run request
        const response = await fetch(`${API_ENDPOINT}/v1/account/settings`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });
        if (!response.ok) {
            throw new Error(`Failed to fetch settings: ${response.status}`);
        }
        const data = await response.json() as {
            settings: string | null,
            settingsVersion: number
        };

        // Parse response
        let parsedSettings: Settings;
        if (data.settings) {
            parsedSettings = settingsParse(await this.encryption.decryptRaw(data.settings));
        } else {
            parsedSettings = { ...settingsDefaults };
        }

        // Log
        console.log('settings', JSON.stringify({
            settings: parsedSettings,
            version: data.settingsVersion
        }));

        // Apply settings to storage
        storage.getState().applySettings(parsedSettings, data.settingsVersion);

        // Sync PostHog opt-out state with settings
        if (tracking) {
            if (parsedSettings.analyticsOptOut) {
                tracking.optOut();
            } else {
                tracking.optIn();
            }
        }
    }

    private fetchProfile = async () => {
        if (!this.credentials) return;

        const API_ENDPOINT = getServerUrl();
        const response = await fetch(`${API_ENDPOINT}/v1/account/profile`, {
            headers: {
                'Authorization': `Bearer ${this.credentials.token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch profile: ${response.status}`);
        }

        const data = await response.json();
        const parsedProfile = profileParse(data);

        // Log profile data for debugging
        console.log('profile', JSON.stringify({
            id: parsedProfile.id,
            timestamp: parsedProfile.timestamp,
            firstName: parsedProfile.firstName,
            lastName: parsedProfile.lastName,
            hasAvatar: !!parsedProfile.avatar,
            hasGitHub: !!parsedProfile.github
        }));

        if (storage.getState().profile.github?.id !== parsedProfile.github?.id) {
            clearGithubSession();
        }
        // Apply profile to storage
        storage.getState().applyProfile(parsedProfile);
    }

    private fetchNativeUpdate = async () => {
        try {
            // Skip in development
            if ((Platform.OS !== 'android' && Platform.OS !== 'ios') || !Constants.expoConfig?.version) {
                return;
            }
            if (Platform.OS === 'ios' && !Constants.expoConfig?.ios?.bundleIdentifier) {
                return;
            }
            if (Platform.OS === 'android' && !Constants.expoConfig?.android?.package) {
                return;
            }

            const serverUrl = getServerUrl();

            // Get platform and app identifiers
            const platform = Platform.OS;
            const version = Constants.expoConfig?.version!;
            const appId = (Platform.OS === 'ios' ? Constants.expoConfig?.ios?.bundleIdentifier! : Constants.expoConfig?.android?.package!);

            const response = await fetch(`${serverUrl}/v1/version`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    platform,
                    version,
                    app_id: appId,
                }),
            });

            if (!response.ok) {
                console.log(`[fetchNativeUpdate] Request failed: ${response.status}`);
                return;
            }

            const data = await response.json();
            console.log('[fetchNativeUpdate] Data:', data);

            // Apply update status to storage
            if (data.update_required && data.update_url) {
                storage.getState().applyNativeUpdateStatus({
                    available: true,
                    updateUrl: data.update_url
                });
            } else {
                storage.getState().applyNativeUpdateStatus({
                    available: false
                });
            }
        } catch (error) {
            console.log('[fetchNativeUpdate] Error:', error);
            storage.getState().applyNativeUpdateStatus(null);
        }
    }

    private upsertMessagesInLocalCache = async (
        sessionId: string,
        messages: ApiMessage[],
        options?: {
            cacheGeneration?: number;
            isCurrent?: () => boolean;
            statePatch?: SessionMessageCacheStatePatch;
        },
    ): Promise<boolean> => {
        if (messages.length === 0 && !options?.statePatch) {
            return true;
        }
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return false;
        }
        const cacheGeneration = options?.cacheGeneration ?? this.getMessageCacheGeneration(sessionId);
        const isCurrent = () =>
            this.isMessageCacheGenerationCurrent(sessionId, cacheGeneration)
            && (options?.isCurrent?.() ?? true);

        try {
            if (!isCurrent()) {
                return false;
            }
            // If a cache clear is already queued/running, wait for it before allowing fresh writes.
            // Stale writers captured before the clear will fail the generation check after the wait.
            await (this.messageCacheResetPromises.get(sessionId) ?? Promise.resolve());
            if (!isCurrent()) {
                return false;
            }
            if (options?.statePatch) {
                await messageRepository.upsertMessagesAndUpdateState(accountKey, sessionId, messages, options.statePatch);
            } else {
                await messageRepository.upsertMessages(accountKey, sessionId, messages);
            }
            this.cachedMessageSearchIndex.delete(sessionId);
            if (!isCurrent()) {
                return false;
            }
            return true;
        } catch (error) {
            console.warn(`Failed to upsert local message cache for ${sessionId}:`, error);
            return false;
        }
    }

    private getCachedMessageState = async (sessionId: string): Promise<SessionMessageCacheState | null> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return null;
        }
        try {
            return await messageRepository.getSessionState(accountKey, sessionId);
        } catch (error) {
            console.warn(`Failed to read local message cache state for ${sessionId}:`, error);
            return null;
        }
    }

    private updateCachedMessageState = async (
        sessionId: string,
        patch: SessionMessageCacheStatePatch,
    ): Promise<SessionMessageCacheState | null> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return null;
        }
        try {
            return await messageRepository.updateSessionState(accountKey, sessionId, patch);
        } catch (error) {
            console.warn(`Failed to update local message cache state for ${sessionId}:`, error);
            return null;
        }
    }

    private readCachedLatestMessages = async (sessionId: string, limit: number): Promise<MessagePage | null> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return null;
        }
        try {
            return await messageRepository.getLatestMessages(accountKey, sessionId, limit);
        } catch (error) {
            console.warn(`Failed to read latest local messages for ${sessionId}:`, error);
            return null;
        }
    }

    /**
     * Reads one page of the local message cache, newest first, together with the content of every
     * row on it. Only the rows whose content has not been decrypted yet in this app run are read out
     * of SQLite in full — the ciphertext column is the bulk of a cached row — and decrypted, so a
     * read-only consumer that rescans the same history (the minimap scan on every new message, the
     * search index) pays for the index alone once the page is already in the decryption cache.
     * Content comes back null for rows that failed to decrypt, and in page order, newest first.
     */
    private readCachedMessagePage = async (sessionId: string, encryption: SessionEncryption, beforeSeq: number | null, limit: number): Promise<{ page: MessageIndexPage; messages: (DecryptedMessage | null)[] } | null> => {
        const page = beforeSeq === null
            ? await this.readCachedMessageIndexesLatest(sessionId, limit)
            : await this.readCachedMessageIndexesBefore(sessionId, beforeSeq, limit);
        if (!page || page.rows.length === 0) {
            return null;
        }

        const messages: (DecryptedMessage | null)[] = new Array(page.rows.length);
        const missingIds: string[] = [];
        for (let index = 0; index < page.rows.length; index++) {
            const cached = encryption.getCachedDecryptedMessage(page.rows[index].id);
            messages[index] = cached;
            if (!cached) {
                missingIds.push(page.rows[index].id);
            }
        }

        if (missingIds.length > 0) {
            const fullRows = await this.readCachedMessagesByIds(sessionId, missingIds);
            const decryptedRows = await encryption.decryptMessages(fullRows);
            const decryptedById = new Map<string, DecryptedMessage | null>();
            for (let index = 0; index < fullRows.length; index++) {
                decryptedById.set(fullRows[index].id, decryptedRows[index] ?? null);
            }
            for (let index = 0; index < page.rows.length; index++) {
                if (!messages[index]) {
                    messages[index] = decryptedById.get(page.rows[index].id) ?? null;
                }
            }
        }

        return { page, messages };
    }

    private readCachedMessageIndexesLatest = async (sessionId: string, limit: number): Promise<MessageIndexPage | null> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return null;
        }
        try {
            return await messageRepository.getLatestMessageIndexes(accountKey, sessionId, limit);
        } catch (error) {
            console.warn(`Failed to read latest local message indexes for ${sessionId}:`, error);
            return null;
        }
    }

    private readCachedMessageIndexesBefore = async (sessionId: string, beforeSeq: number, limit: number): Promise<MessageIndexPage | null> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return null;
        }
        try {
            return await messageRepository.getMessageIndexesBefore(accountKey, sessionId, beforeSeq, limit);
        } catch (error) {
            console.warn(`Failed to read older local message indexes for ${sessionId}:`, error);
            return null;
        }
    }

    private readCachedMessagesByIds = async (sessionId: string, ids: readonly string[]) => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return [];
        }
        try {
            return await messageRepository.getMessagesByIds(accountKey, sessionId, ids);
        } catch (error) {
            console.warn(`Failed to read local messages by id for ${sessionId}:`, error);
            return [];
        }
    }

    private readCachedMessagesBefore = async (sessionId: string, beforeSeq: number, limit: number): Promise<MessagePage | null> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return null;
        }
        try {
            return await messageRepository.getMessagesBefore(accountKey, sessionId, beforeSeq, limit);
        } catch (error) {
            console.warn(`Failed to read older local messages for ${sessionId}:`, error);
            return null;
        }
    }

    private readCachedMessagesAfterCursor = async (sessionId: string, afterSeq: number, limit: number): Promise<MessagePage | null> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return null;
        }
        try {
            return await messageRepository.getMessagesAfter(accountKey, sessionId, afterSeq, limit);
        } catch (error) {
            console.warn(`Failed to read newer local messages for ${sessionId}:`, error);
            return null;
        }
    }

    // Read ALL locally-cached minimap landmarks for a session, decrypted+normalized into
    // UserTextMessage / AskUserQuestionMessage objects. Used only to populate the conversation
    // minimap so it can show prompts and questions that live in the offline cache but haven't been
    // loaded into the message list yet. This deliberately does NOT touch `sessionReceivedMessages`
    // (the dedup set used by `decryptAndNormalizeMessages`): if it did, the real fetch paths would
    // later treat these messages as "already received" and skip applying them to the list.
    private getMinimapState = (sessionId: string): MinimapSessionState | undefined => {
        const state = this.minimapStates.get(sessionId);
        if (state) {
            // Touch for LRU ordering (Map preserves insertion order).
            this.minimapStates.delete(sessionId);
            this.minimapStates.set(sessionId, state);
        }
        return state;
    }

    private setMinimapState = (sessionId: string, state: MinimapSessionState): void => {
        if (this.minimapStates.has(sessionId)) {
            this.minimapStates.delete(sessionId);
        }
        this.minimapStates.set(sessionId, state);
        if (this.minimapStates.size <= Sync.MINIMAP_STATE_CACHE_MAX) {
            return;
        }
        for (const candidateId of this.minimapStates.keys()) {
            if (this.minimapStates.size <= Sync.MINIMAP_STATE_CACHE_MAX) {
                break;
            }
            if (
                candidateId === sessionId
                || this.minimapRemoteInFlight.has(candidateId)
                || this.minimapLoadMoreInFlight.has(candidateId)
            ) {
                continue;
            }
            this.minimapStates.delete(candidateId);
        }
    }

    getCachedMinimapMessages = async (sessionId: string): Promise<MinimapMessage[]> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) {
            return [];
        }
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return [];
        }
        const cacheGen = this.getMessageCacheGeneration(sessionId);

        // Skip the (expensive) scan+decrypt when the cache hasn't changed since we last computed it.
        // The cache state's updatedAt bumps on every write, so it's a cheap freshness signature —
        // this keeps refocusing the same session from re-decrypting the whole history each time.
        const cacheState = await this.getCachedMessageState(sessionId);
        if (!this.isMessageCacheGenerationCurrent(sessionId, cacheGen)) {
            return [];
        }
        const signature = cacheState
            ? `${cacheState.updatedAt}:${cacheState.contiguousMinSeq}:${cacheState.contiguousMaxSeq}:${cacheState.oldestLoadedSeq}`
            : 'empty';
        const existing = this.getMinimapState(sessionId);
        if (existing && existing.headSignature === signature) {
            return getVisibleMinimapMessages(existing);
        }

        const collector = createMinimapCollector(existing?.resultsByToolUseId);
        const PAGE = Sync.INITIAL_MESSAGES_LIMIT;
        let scanned = 0;
        let hitScanCap = false;
        let nextBeforeSeq: number | null = null;
        let localExhausted = false;
        try {
            let beforeSeq: number | null = null;
            while (!minimapKindsFilled(collector)) {
                if (scanned >= MINIMAP_MAX_LOCAL_SCAN) {
                    hitScanCap = true;
                    break;
                }
                const loaded = await this.readCachedMessagePage(sessionId, encryption, beforeSeq, PAGE);
                if (!this.isMessageCacheGenerationCurrent(sessionId, cacheGen)) {
                    return [];
                }
                if (!loaded) {
                    localExhausted = true;
                    break;
                }
                const { page, messages: pageMessages } = loaded;
                scanned += page.rows.length;
                for (const item of pageMessages) {
                    if (!item) continue;
                    const normalized = this.normalizeMessageCached(item.id, item.localId, item.createdAt, item.content);
                    if (!normalized) continue;
                    collectMinimapMessage(collector, normalized, item.seq, item.sentBy, item.sentByName);
                }
                nextBeforeSeq = page.minSeq;
                if (!page.hasMoreLocal || page.minSeq === null) {
                    localExhausted = true;
                    break;
                }
                beforeSeq = page.minSeq;
            }
        } catch (error) {
            console.warn(`Failed to read cached messages for minimap ${sessionId}:`, error);
            if (!this.isMessageCacheGenerationCurrent(sessionId, cacheGen)) {
                return [];
            }
            return existing ? getVisibleMinimapMessages(existing) : [];
        }
        if (!this.isMessageCacheGenerationCurrent(sessionId, cacheGen)) {
            return [];
        }
        if (hitScanCap && collector.prompts.length < MINIMAP_MAX_PROMPTS) {
            log.log(`💬 getCachedMinimapMessages scanned MINIMAP_MAX_LOCAL_SCAN=${MINIMAP_MAX_LOCAL_SCAN} cached messages for ${sessionId} without reaching ${MINIMAP_MAX_PROMPTS} prompts; older prompts are omitted from the minimap`);
        }

        const { seed, overflow } = buildMinimapSeedAndOverflow(collector);
        const state = this.getMinimapState(sessionId) ?? existing ?? createMinimapSessionState(signature);
        applyHeadLocalScan(state, {
            signature,
            seed,
            overflow,
            nextBeforeSeq,
            localExhausted,
            resultsByToolUseId: collector.resultsByToolUseId,
        });
        this.setMinimapState(sessionId, state);
        return getVisibleMinimapMessages(state);
    }

    /**
     * History pages for the session resources scan (see sessionResources.ts), read from the server
     * with the range it has marked. Like the minimap scan this never touches the message list's
     * dedup state.
     */
    readonly resourcePages: ResourcePageSource = (() => {
        const readPage = async (sessionId: string, params: URLSearchParams) => {
            const encryption = this.encryption.getSessionEncryption(sessionId);
            if (!encryption || !this.credentials) {
                throw new Error(`Session encryption not ready for ${sessionId}`);
            }
            params.set('limit', String(MINIMAP_REMOTE_PAGE));
            const data = await this.fetchSessionMessages(
                `${getServerUrl()}/v3/sessions/${sessionId}/messages?${params.toString()}`,
                new AbortController(),
                'Failed to fetch session resources',
            );
            const apiRows = data.messages ?? [];
            const decrypted = await encryption.decryptMessages(apiRows);
            const rows: ResourcePageRow[] = [];
            decrypted.forEach((item, index) => {
                if (!item?.content) return;
                const message = this.normalizeMessageCached(item.id, item.localId ?? null, item.createdAt, item.content);
                if (message) rows.push({ message, seq: apiRows[index].seq });
            });
            // Undecryptable rows still count as read, so the range they lie in is not read again
            const seqs = apiRows.map((row) => row.seq);
            return { rows, seqs, hasMore: !!data.hasMore };
        };
        const marksUrl = (sessionId: string) => `${getServerUrl()}/v3/sessions/${sessionId}/resource-marks`;
        return {
            readMarkedRange: async (sessionId) => {
                const response = await fetch(marksUrl(sessionId), {
                    headers: { 'Authorization': `Bearer ${this.credentials.token}` },
                });
                if (!response.ok) throw new Error(`Failed to fetch resource marks: ${response.status}`);
                const data = await response.json() as { fromSeq: number | null; toSeq: number | null };
                return data.fromSeq !== null && data.toSeq !== null ? { fromSeq: data.fromSeq, toSeq: data.toSeq } : null;
            },
            readOlder: (sessionId, beforeSeq, marked) => {
                const params = new URLSearchParams();
                if (beforeSeq !== null) params.set('before_seq', String(beforeSeq));
                if (marked) params.set('landmark', 'any');
                return readPage(sessionId, params);
            },
            readNewer: (sessionId, afterSeq) => readPage(sessionId, new URLSearchParams({ after_seq: String(afterSeq) })),
            writeMarks: async (sessionId, range, seqs) => {
                const response = await fetch(marksUrl(sessionId), {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${this.credentials.token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...range, seqs }),
                });
                if (!response.ok) throw new Error(`Failed to write resource marks: ${response.status}`);
            },
        };
    })();

    /**
     * The minimap beyond the local cache: walk the server's older landmark rows and return the local
     * landmarks together with those found. A screen calls this after `getCachedMinimapMessages` has
     * put its half up; calling it again while a walk runs joins that walk, and once the walk is over
     * it only reports what was found.
     *
     * A server that filters by `landmark` says so back in the response; one that predates the field
     * returns every record, which is the same walk with more to decrypt per page. The landed rows are
     * landmarks from before records were marked nothing at all, so if the marks stop short of the
     * session's oldest record the history is read once more without the filter and what it finds is
     * kept.
     */
    getRemoteMinimapMessages = async (sessionId: string): Promise<MinimapMessagesResult> => {
        const inFlight = this.minimapRemoteInFlight.get(sessionId);
        if (inFlight) {
            return inFlight;
        }
        const run = this.scanRemoteMinimap(sessionId)
            .catch(async (error) => {
                console.warn(`Failed to complete the minimap from the server for ${sessionId}:`, error);
                const messages = await this.getCachedMinimapMessages(sessionId);
                const state = this.getMinimapState(sessionId);
                return {
                    messages,
                    hasMore: state ? computeMinimapHasMore(state) : false,
                };
            })
            .finally(() => {
                if (this.minimapRemoteInFlight.get(sessionId) === run) {
                    this.minimapRemoteInFlight.delete(sessionId);
                }
            });
        this.minimapRemoteInFlight.set(sessionId, run);
        return run;
    }

    /**
     * Incrementally load an older page of minimap landmarks: reveals buffered overflow first, then
     * continues scanning the offline cache (up to 1000 rows), then walks the server (up to 1500
     * rows / 3 pages). Preserves traversal depth across cache updates and caps at 900 landmarks.
     */
    loadMoreMinimapMessages = async (sessionId: string): Promise<MinimapMessagesResult> => {
        const inFlight = this.minimapLoadMoreInFlight.get(sessionId);
        if (inFlight) {
            return inFlight;
        }
        const run = this.scanLoadMoreMinimap(sessionId)
            .catch(async (error) => {
                console.warn(`Failed to load older minimap messages for ${sessionId}:`, error);
                const messages = await this.getCachedMinimapMessages(sessionId);
                const state = this.getMinimapState(sessionId);
                return {
                    messages,
                    hasMore: state ? computeMinimapHasMore(state) : false,
                };
            })
            .finally(() => {
                if (this.minimapLoadMoreInFlight.get(sessionId) === run) {
                    this.minimapLoadMoreInFlight.delete(sessionId);
                }
            });
        this.minimapLoadMoreInFlight.set(sessionId, run);
        return run;
    }

    /** A screen that leaves abandons its walk; the pages already kept are resumed on the next focus. */
    cancelRemoteMinimap = (sessionId: string) => {
        if (!this.minimapRemoteInFlight.has(sessionId) && !this.minimapLoadMoreInFlight.has(sessionId)) {
            return;
        }
        this.minimapRemoteGeneration.set(sessionId, (this.minimapRemoteGeneration.get(sessionId) ?? 0) + 1);
        this.minimapRemoteInFlight.delete(sessionId);
        this.minimapLoadMoreInFlight.delete(sessionId);
    }

    private fetchMinimapRemotePage = (
        sessionId: string,
        before: number | null,
        landmarkOnly: boolean,
    ): Promise<SessionMessagesResponse> => {
        const params = new URLSearchParams({ limit: String(MINIMAP_REMOTE_PAGE) });
        if (before !== null) {
            params.set('before_seq', String(before));
        }
        if (landmarkOnly) {
            params.set('landmark', 'any');
        }
        return this.fetchSessionMessages(
            `${getServerUrl()}/v3/sessions/${sessionId}/messages?${params.toString()}`,
            new AbortController(),
            'Failed to fetch minimap messages',
        );
    }

    private decryptRemotePageIntoCollector = async (
        encryption: SessionEncryption,
        state: MinimapSessionState,
        collector: ReturnType<typeof createMinimapCollector>,
        data: SessionMessagesResponse,
        isCurrent?: () => boolean,
    ): Promise<ApiMessage[]> => {
        const rows = data.messages ?? [];
        const decrypted = await encryption.decryptMessages(rows);
        if (isCurrent && !isCurrent()) {
            return rows;
        }
        if (typeof data.oldestSeq === 'number') {
            state.oldestSeq = data.oldestSeq;
        }
        for (const message of decrypted) {
            if (!message?.content) continue;
            const normalized = this.normalizeMessageCached(message.id, message.localId ?? null, message.createdAt, message.content);
            if (!normalized) continue;
            collectMinimapMessage(collector, normalized, message.seq, message.sentBy ?? null, message.sentByName ?? null);
        }
        mergeToolResults(state.resultsByToolUseId, collector.resultsByToolUseId);
        return rows;
    }

    private finalizeRemoteExhaustion = (state: MinimapSessionState) => {
        if (!state.filteredExhausted) return;
        if (!state.sawFilteredPage || !shouldRunUnmarkedFullScan(state) || state.fullScanDone) {
            state.fullScanDone = true;
            state.fullScanActive = false;
            state.remoteExhausted = true;
            const localCoveredByRemote = state.localNextBeforeSeq === null
                || (state.remoteNextBeforeSeq !== null && state.remoteNextBeforeSeq <= state.localNextBeforeSeq)
                || (state.oldestSeq !== null && state.localNextBeforeSeq !== null && state.localNextBeforeSeq <= state.oldestSeq);
            if (localCoveredByRemote) {
                state.localExhausted = true;
            }
        }
    }

    private scanRemoteMinimap = async (sessionId: string): Promise<MinimapMessagesResult> => {
        const generation = this.minimapRemoteGeneration.get(sessionId) ?? 0;
        const isCurrent = () => (this.minimapRemoteGeneration.get(sessionId) ?? 0) === generation;
        const local = await this.getCachedMinimapMessages(sessionId);
        const state = this.getMinimapState(sessionId);
        if (!isCurrent()) {
            return { messages: local, hasMore: state ? computeMinimapHasMore(state) : false };
        }
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!state || !encryption || !this.credentials) {
            return { messages: local, hasMore: state ? computeMinimapHasMore(state) : false };
        }
        if (state.initialRemoteDone) {
            return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
        }
        if (state.remoteNextBeforeSeq === null) {
            state.remoteNextBeforeSeq = state.localNextBeforeSeq;
        }
        if (minimapFilled(state.headMessages, state.olderMessages)) {
            state.initialRemoteDone = true;
            return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
        }

        const commitSeedPage = (collector: ReturnType<typeof createMinimapCollector>) => {
            const visible = getVisibleMinimapMessages(state);
            const { seed, overflow } = buildMinimapSeedAndOverflow(collector, minimapCounts(visible));
            if (seed.length > 0) {
                state.olderMessages = mergeMinimapMessages(state.olderMessages, seed);
            }
            if (overflow.length > 0) {
                const visibleIds = new Set(getVisibleMinimapMessages(state).map((m) => m.id));
                state.overflowMessages = mergeMinimapMessages(state.overflowMessages, overflow)
                    .filter((m) => !visibleIds.has(m.id));
            }
        };

        let scanned = 0;
        let hadFetchError = false;
        try {
            while (!state.filteredExhausted) {
                if (!isCurrent() || scanned >= MINIMAP_MAX_REMOTE_SCAN) break;
                if (minimapFilled(state.headMessages, state.olderMessages)) break;
                const data = await this.fetchMinimapRemotePage(sessionId, state.remoteNextBeforeSeq, true);
                if (!isCurrent()) {
                    return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
                }
                const collector = createMinimapCollector(state.resultsByToolUseId);
                const rows = await this.decryptRemotePageIntoCollector(encryption, state, collector, data, isCurrent);
                if (!isCurrent()) {
                    return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
                }
                if (data.landmark === 'any') state.sawFilteredPage = true;
                scanned += rows.length;
                if (rows.length === 0) {
                    state.filteredExhausted = true;
                    break;
                }
                advanceRemoteCursor(state, Math.min(...rows.map((row) => row.seq)));
                commitSeedPage(collector);
                if (!data.hasMore) {
                    state.filteredExhausted = true;
                    break;
                }
            }
        } catch (error) {
            hadFetchError = true;
            console.warn(`Failed to read remote messages for minimap ${sessionId}:`, error);
        }

        if (isCurrent() && !hadFetchError && shouldRunUnmarkedFullScan(state)) {
            if (!minimapFilled(state.headMessages, state.olderMessages)) {
                if (state.fullScanNextBeforeSeq === null) {
                    state.fullScanNextBeforeSeq = getInitialFullScanBeforeSeq(state);
                }
                state.fullScanActive = true;
                try {
                    while (scanned < MINIMAP_MAX_REMOTE_SCAN) {
                        if (!isCurrent() || minimapFilled(state.headMessages, state.olderMessages)) break;
                        const data = await this.fetchMinimapRemotePage(sessionId, state.fullScanNextBeforeSeq, false);
                        if (!isCurrent()) break;
                        const collector = createMinimapCollector(state.resultsByToolUseId);
                        const rows = await this.decryptRemotePageIntoCollector(encryption, state, collector, data, isCurrent);
                        if (!isCurrent()) break;
                        scanned += rows.length;
                        if (rows.length === 0) {
                            state.fullScanDone = true;
                            state.fullScanActive = false;
                            break;
                        }
                        const pageMin = Math.min(...rows.map((row) => row.seq));
                        state.fullScanNextBeforeSeq = state.fullScanNextBeforeSeq === null
                            ? pageMin
                            : Math.min(state.fullScanNextBeforeSeq, pageMin);
                        advanceRemoteCursor(state, pageMin);
                        commitSeedPage(collector);
                        if (!data.hasMore || (state.oldestSeq !== null && pageMin <= state.oldestSeq)) {
                            state.fullScanDone = true;
                            state.fullScanActive = false;
                            break;
                        }
                    }
                } catch (error) {
                    hadFetchError = true;
                    console.warn(`Failed to read the full history for minimap ${sessionId}:`, error);
                }
            }
        }

        if (isCurrent() && !hadFetchError) {
            this.finalizeRemoteExhaustion(state);
            state.initialRemoteDone = true;
        }
        return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
    }

    private scanLoadMoreMinimap = async (sessionId: string): Promise<MinimapMessagesResult> => {
        const generation = this.minimapRemoteGeneration.get(sessionId) ?? 0;
        const isCurrent = () => (this.minimapRemoteGeneration.get(sessionId) ?? 0) === generation;

        const initialInFlight = this.minimapRemoteInFlight.get(sessionId);
        if (initialInFlight) {
            await initialInFlight;
        }
        if (!isCurrent()) {
            const state = this.getMinimapState(sessionId);
            return {
                messages: state ? getVisibleMinimapMessages(state) : [],
                hasMore: state ? computeMinimapHasMore(state) : false,
            };
        }

        const local = await this.getCachedMinimapMessages(sessionId);
        const state = this.getMinimapState(sessionId);
        if (!isCurrent() || !state) {
            return { messages: local, hasMore: state ? computeMinimapHasMore(state) : false };
        }
        if (getVisibleMinimapMessages(state).length >= MINIMAP_MAX_TOTAL_LANDMARKS) {
            return { messages: getVisibleMinimapMessages(state), hasMore: false };
        }

        // 1) Reveal buffered overflow first (already decrypted during an earlier pass).
        let added = popOverflowToOlder(state, MINIMAP_LOAD_MORE_STEP_MAX);
        if (added >= MINIMAP_LOAD_MORE_TARGET || getVisibleMinimapMessages(state).length >= MINIMAP_MAX_TOTAL_LANDMARKS) {
            return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
        }

        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
        }

        // 2) Continue scanning the offline local cache (up to 1000 rows per step).
        const PAGE = Sync.INITIAL_MESSAGES_LIMIT;
        let localScanned = 0;
        while (
            isCurrent()
            && !state.localExhausted
            && localScanned < MINIMAP_LOAD_MORE_LOCAL_SCAN
            && added < MINIMAP_LOAD_MORE_TARGET
            && getVisibleMinimapMessages(state).length < MINIMAP_MAX_TOTAL_LANDMARKS
        ) {
            const loaded = await this.readCachedMessagePage(sessionId, encryption, state.localNextBeforeSeq, PAGE);
            if (!isCurrent()) {
                return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
            }
            if (!loaded) {
                state.localExhausted = true;
                break;
            }
            const { page, messages: pageMessages } = loaded;
            localScanned += page.rows.length;
            const collector = createMinimapCollector(state.resultsByToolUseId);
            for (const item of pageMessages) {
                if (!item) continue;
                const normalized = this.normalizeMessageCached(item.id, item.localId, item.createdAt, item.content);
                if (!normalized) continue;
                collectMinimapMessage(collector, normalized, item.seq, item.sentBy, item.sentByName);
            }
            mergeToolResults(state.resultsByToolUseId, collector.resultsByToolUseId);
            if (page.minSeq !== null) {
                state.localNextBeforeSeq = page.minSeq;
                if (state.lowestFullLocalSeq === null || page.minSeq < state.lowestFullLocalSeq) {
                    state.lowestFullLocalSeq = page.minSeq;
                }
                state.remoteNextBeforeSeq = state.remoteNextBeforeSeq === null
                    ? page.minSeq
                    : Math.min(state.remoteNextBeforeSeq, page.minSeq);
            }
            if (!page.hasMoreLocal || page.minSeq === null) {
                state.localExhausted = true;
            }
            added += appendDiscoveredLandmarks(state, buildMinimapAppendMessages(collector), MINIMAP_LOAD_MORE_STEP_MAX - added);
        }

        // 3) Continue walking the server (up to 1500 rows / 3 pages) when local is exhausted
        //    or when the local chunk yielded no landmarks.
        const shouldWalkRemote = isCurrent()
            && !state.remoteExhausted
            && !!this.credentials
            && added < MINIMAP_LOAD_MORE_TARGET
            && getVisibleMinimapMessages(state).length < MINIMAP_MAX_TOTAL_LANDMARKS
            && (state.localExhausted || added === 0);

        if (shouldWalkRemote) {
            if (state.remoteNextBeforeSeq === null) {
                state.remoteNextBeforeSeq = state.localNextBeforeSeq;
            }
            let remoteScanned = 0;
            let hadFetchError = false;
            try {
                while (
                    isCurrent()
                    && !state.filteredExhausted
                    && remoteScanned < MINIMAP_LOAD_MORE_REMOTE_SCAN
                    && added < MINIMAP_LOAD_MORE_TARGET
                    && getVisibleMinimapMessages(state).length < MINIMAP_MAX_TOTAL_LANDMARKS
                ) {
                    const data = await this.fetchMinimapRemotePage(sessionId, state.remoteNextBeforeSeq, true);
                    if (!isCurrent()) {
                        return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
                    }
                    const collector = createMinimapCollector(state.resultsByToolUseId);
                    const rows = await this.decryptRemotePageIntoCollector(encryption, state, collector, data, isCurrent);
                    if (!isCurrent()) {
                        return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
                    }
                    if (data.landmark === 'any') state.sawFilteredPage = true;
                    remoteScanned += rows.length;
                    if (rows.length === 0) {
                        state.filteredExhausted = true;
                        break;
                    }
                    advanceRemoteCursor(state, Math.min(...rows.map((row) => row.seq)));
                    added += appendDiscoveredLandmarks(state, buildMinimapAppendMessages(collector), MINIMAP_LOAD_MORE_STEP_MAX - added);
                    if (!data.hasMore) {
                        state.filteredExhausted = true;
                        break;
                    }
                }
            } catch (error) {
                hadFetchError = true;
                console.warn(`Failed to load older remote messages for minimap ${sessionId}:`, error);
            }

            if (
                isCurrent()
                && !hadFetchError
                && shouldRunUnmarkedFullScan(state)
                && remoteScanned < MINIMAP_LOAD_MORE_REMOTE_SCAN
                && added < MINIMAP_LOAD_MORE_TARGET
                && getVisibleMinimapMessages(state).length < MINIMAP_MAX_TOTAL_LANDMARKS
            ) {
                if (state.fullScanNextBeforeSeq === null) {
                    state.fullScanNextBeforeSeq = getInitialFullScanBeforeSeq(state);
                }
                state.fullScanActive = true;
                try {
                    while (
                        isCurrent()
                        && remoteScanned < MINIMAP_LOAD_MORE_REMOTE_SCAN
                        && added < MINIMAP_LOAD_MORE_TARGET
                        && getVisibleMinimapMessages(state).length < MINIMAP_MAX_TOTAL_LANDMARKS
                    ) {
                        const data = await this.fetchMinimapRemotePage(sessionId, state.fullScanNextBeforeSeq, false);
                        if (!isCurrent()) break;
                        const collector = createMinimapCollector(state.resultsByToolUseId);
                        const rows = await this.decryptRemotePageIntoCollector(encryption, state, collector, data, isCurrent);
                        if (!isCurrent()) break;
                        remoteScanned += rows.length;
                        if (rows.length === 0) {
                            state.fullScanDone = true;
                            state.fullScanActive = false;
                            break;
                        }
                        const pageMin = Math.min(...rows.map((row) => row.seq));
                        state.fullScanNextBeforeSeq = state.fullScanNextBeforeSeq === null
                            ? pageMin
                            : Math.min(state.fullScanNextBeforeSeq, pageMin);
                        advanceRemoteCursor(state, pageMin);
                        added += appendDiscoveredLandmarks(state, buildMinimapAppendMessages(collector), MINIMAP_LOAD_MORE_STEP_MAX - added);
                        if (!data.hasMore || (state.oldestSeq !== null && pageMin <= state.oldestSeq)) {
                            state.fullScanDone = true;
                            state.fullScanActive = false;
                            break;
                        }
                    }
                } catch (error) {
                    hadFetchError = true;
                    console.warn(`Failed to load older full history for minimap ${sessionId}:`, error);
                }
            }

            if (isCurrent() && !hadFetchError) {
                this.finalizeRemoteExhaustion(state);
            }
        }

        return { messages: getVisibleMinimapMessages(state), hasMore: computeMinimapHasMore(state) };
    }

    private normalizeMessageCached(id: string, localId: string | null, createdAt: number, raw: RawRecord): NormalizedMessage | null {
        const cached = this.normalizedMessageCache.get(id);
        if (cached !== undefined) {
            return cached;
        }
        const normalized = normalizeRawMessage(id, localId, createdAt, raw);
        if (this.normalizedMessageCache.size >= Sync.NORMALIZED_CACHE_MAX) {
            const oldest = this.normalizedMessageCache.keys().next();
            if (!oldest.done) {
                this.normalizedMessageCache.delete(oldest.value);
            }
        }
        this.normalizedMessageCache.set(id, normalized);
        return normalized;
    }

    private getCachedMessageSearchEntries = async (sessionId: string): Promise<CachedMessageSearchEntry[]> => {
        const accountKey = this.getMessageAccountKey();
        if (!accountKey) return [];
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) return [];

        const cacheState = await this.getCachedMessageState(sessionId);
        const signature = cacheState
            ? `${cacheState.updatedAt}:${cacheState.contiguousMinSeq}:${cacheState.contiguousMaxSeq}:${cacheState.oldestLoadedSeq}`
            : 'empty';
        const memo = this.cachedMessageSearchIndex.get(sessionId);
        if (memo?.signature === signature) {
            // Refresh LRU recency
            this.cachedMessageSearchIndex.delete(sessionId);
            this.cachedMessageSearchIndex.set(sessionId, memo);
            return memo.entries;
        }

        const PAGE_SIZE = Sync.INITIAL_MESSAGES_LIMIT;
        const entries: CachedMessageSearchEntry[] = [];
        let beforeSeq: number | null = null;

        try {
            while (true) {
                const loaded = await this.readCachedMessagePage(sessionId, encryption, beforeSeq, PAGE_SIZE);
                if (!loaded) break;
                const { page, messages: decrypted } = loaded;
                for (const item of decrypted) {
                    if (!item) continue;
                    const normalized = this.normalizeMessageCached(item.id, item.localId, item.createdAt, item.content);
                    if (!normalized) continue;
                    // `normalized` comes from the shared per-id cache, so it is read-only here: the
                    // seq that goes into the entry below is the page row's, not the normalized
                    // record's.
                    const text = isReasoningRecord(item.content) ? null : extractCachedMessageText(normalized);
                    if (!text) continue;
                    entries.push({
                        id: item.id,
                        localId: item.localId,
                        role: normalized.role === 'user' ? 'user' : 'agent',
                        text,
                        createdAt: item.createdAt,
                        normalizedText: normalizeCachedMessageSearchText(text),
                        visibleText: cachedVisibleMessageSearchText(text),
                        seq: item.seq ?? 0,
                    });
                }

                if (!page.hasMoreLocal || page.minSeq === null) break;
                beforeSeq = page.minSeq;
            }
        } catch (error) {
            console.warn(`Failed to build cached message search index for ${sessionId}:`, error);
            return [];
        }

        entries.sort((a, b) => b.seq - a.seq);
        this.cachedMessageSearchIndex.delete(sessionId);
        this.cachedMessageSearchIndex.set(sessionId, { signature, entries });
        while (this.cachedMessageSearchIndex.size > Sync.MAX_CACHED_MESSAGE_SEARCH_SESSIONS) {
            const oldestKey = this.cachedMessageSearchIndex.keys().next().value;
            if (oldestKey === undefined) break;
            this.cachedMessageSearchIndex.delete(oldestKey);
        }
        return entries;
    }

    /** Search only locally persisted, already-encrypted message cache. Never makes a network request. */
    searchCachedMessages = async (
        rawQuery: string,
        sessionIds: string[],
        limit = 50,
        perSessionLimit = 10,
    ): Promise<CachedMessageSearchMatch[]> => {
        const query = normalizeCachedMessageSearchText(rawQuery);
        if (query.length < 2 || sessionIds.length === 0) return [];

        const matches: CachedMessageSearchMatch[] = [];
        const CONCURRENCY = 3;
        for (let offset = 0; offset < sessionIds.length && matches.length < limit; offset += CONCURRENCY) {
            const batch = sessionIds.slice(offset, offset + CONCURRENCY);
            const batchMatches = await Promise.all(batch.map(async (sessionId) => {
                const entries = await this.getCachedMessageSearchEntries(sessionId);
                const hits: CachedMessageSearchMatch[] = [];
                for (const entry of entries) {
                    if (!cachedMessageMatchesQuery(entry.normalizedText, query)) continue;
                    hits.push({
                        sessionId,
                        snippet: cachedMessageSnippet(entry.text, query),
                        messageId: entry.id,
                        role: entry.role,
                        seq: entry.seq,
                        createdAt: entry.createdAt,
                    });
                    if (hits.length >= perSessionLimit) break;
                }
                return hits;
            }));
            for (const hits of batchMatches) {
                matches.push(...hits.slice(0, limit - matches.length));
                if (matches.length >= limit) break;
            }
        }
        return matches;
    }

    /**
     * Scoped contiguous-substring search across all locally cached encrypted pages of a single session,
     * used by the in-session `⌘F` find bar (works offline without network requests).
     */
    searchSessionCachedMessages = async (
        sessionId: string,
        rawQuery: string,
        options?: { caseSensitive?: boolean; limit?: number },
    ): Promise<CachedMessageSearchMatch[]> => {
        if (!rawQuery || !rawQuery.trim() || !sessionId) return [];
        const caseSensitive = options?.caseSensitive === true;
        const limit = options?.limit ?? 500;
        const entries = await this.getCachedMessageSearchEntries(sessionId);
        const hits: CachedMessageSearchMatch[] = [];
        for (const entry of entries) {
            const visible = entry.visibleText ?? cachedVisibleMessageSearchText(entry.text);
            const matchCount = countCachedMessageSubstringMatches(visible, rawQuery, { caseSensitive });
            if (matchCount === 0) continue;
            hits.push({
                sessionId,
                snippet: cachedMessageSnippet(entry.text, rawQuery),
                messageId: entry.id,
                localId: entry.localId ?? null,
                role: entry.role,
                seq: entry.seq,
                createdAt: entry.createdAt,
                matchCount,
            });
            if (hits.length >= limit) break;
        }
        return hits;
    }

    private decryptAndNormalizeMessages = async (
        sessionId: string,
        apiMessages: ApiMessage[],
        encryption: { decryptMessages: (messages: ApiMessage[]) => Promise<any[]> },
        options?: {
            skipDedupe?: boolean;
            collectedDecryptedIds?: Set<string>;
        },
    ): Promise<NormalizedMessage[]> => {
        const skipDedupe = options?.skipDedupe === true;
        // Collect existing messages for dedup unless caller is building a fresh replacement window
        let existingMessages: Set<string> | null = null;
        if (!skipDedupe) {
            existingMessages = this.sessionReceivedMessages.get(sessionId) ?? null;
            if (!existingMessages) {
                existingMessages = new Set<string>();
                this.sessionReceivedMessages.set(sessionId, existingMessages);
            }
        }

        // Filter out existing messages and prepare for batch decryption
        const messagesToDecrypt: ApiMessage[] = [];
        const seenInBatch = skipDedupe ? new Set<string>() : null;
        for (const msg of [...apiMessages].reverse()) {
            if (seenInBatch) {
                if (seenInBatch.has(msg.id)) continue;
                seenInBatch.add(msg.id);
                messagesToDecrypt.push(msg);
            } else if (!existingMessages!.has(msg.id)) {
                messagesToDecrypt.push(msg);
            }
        }

        // Batch decrypt all messages at once
        const start = Date.now();
        const decryptedMessages = await encryption.decryptMessages(messagesToDecrypt);

        // Process decrypted messages
        const normalizedMessages: NormalizedMessage[] = [];
        for (let i = 0; i < decryptedMessages.length; i++) {
            const decrypted = decryptedMessages[i];
            if (decrypted) {
                if (existingMessages) {
                    existingMessages.add(decrypted.id);
                }
                options?.collectedDecryptedIds?.add(decrypted.id);
                const normalized = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);
                if (normalized) {
                    normalized.seq = decrypted.seq;
                    normalized.sentBy = decrypted.sentBy;
                    normalized.sentByName = decrypted.sentByName;
                    const deliveryIssue = messagesToDecrypt[i]?.deliveryIssue;
                    if (deliveryIssue?.status === 'error') {
                        normalized.deliveryError = deliveryIssue.reason || 'unknown_error';
                    }
                    normalizedMessages.push(normalized);
                }
            }
        }
        console.log('Batch decrypted and normalized messages in', Date.now() - start, 'ms');

        return normalizedMessages;
    }

    private getSessionMessageLock(sessionId: string): AsyncLock {
        let lock = this.sessionMessageLocks.get(sessionId);
        if (!lock) {
            lock = new AsyncLock();
            this.sessionMessageLocks.set(sessionId, lock);
        }
        return lock;
    }

    // Fetch a page of session messages with a true hard timeout and immediate abort settlement.
    // Racing against both the timer and controller.signal guarantees that even if React Native
    // Android fails to interrupt response.json() on AbortController.abort(), the call still
    // rejects immediately and releases sessionMessageLocks.
    private fetchSessionMessages = async (url: string, controller: AbortController, errorLabel: string): Promise<SessionMessagesResponse> => {
        return fetchJsonWithHardTimeout<SessionMessagesResponse>({
            url,
            headers: { 'Authorization': `Bearer ${this.credentials.token}` },
            controller,
            timeoutMs: Sync.MESSAGE_FETCH_TIMEOUT_MS,
            errorLabel,
        });
    }

    private flushPendingSendCallbacks = (messages: readonly NormalizedMessage[]): void => {
        for (const msg of messages) {
            if (msg.localId) {
                const pending = this.pendingSendCallbacks.get(msg.localId);
                if (pending) {
                    this.pendingSendCallbacks.delete(msg.localId);
                    pending();
                }
            }
        }
    }

    private commitTailJumpWindow = (params: {
        sessionId: string;
        normalizedMessages: NormalizedMessage[];
        collectedDecryptedIds: Set<string>;
        oldestSeq: number | null;
        maxSeq: number | null;
        hasMore: boolean;
        folds?: DecryptedSessionFold[];
    }): void => {
        const { sessionId, normalizedMessages, collectedDecryptedIds, oldestSeq, maxSeq, hasMore, folds } = params;
        this.flushPendingSendCallbacks(normalizedMessages);
        this.sessionReceivedMessages.set(sessionId, collectedDecryptedIds);
        storage.getState().replaceSessionMessages(sessionId, normalizedMessages, {
            oldestSeq,
            hasMore,
            ...(folds ? { folds } : {}),
        });
        voiceHooks.onHistoryLoaded(sessionId);

        const { nextCursor, needsFollowUpSync } = resolveTailJumpCursor(
            this.sessionLastSeq.get(sessionId),
            maxSeq,
        );
        this.sessionLastSeq.set(sessionId, nextCursor);
        if (needsFollowUpSync) {
            this.invalidateMessagesSync(sessionId);
        }
    }

    /**
     * Builds the latest-page query string for initial bootstrap and tail-jump fetches.
     * Settled sessions with turn-process folding enabled request `view=folded` so hidden
     * process rows stay unloaded until expanded on demand.
     */
    private buildLatestMessagesQuery = (sessionId: string): URLSearchParams => {
        const session = storage.getState().sessions[sessionId] ?? storage.getState().sharedSessions[sessionId];
        const useFoldedView = storage.getState().settings.foldTurnProcess !== false
            && !session?.thinking;
        const query = new URLSearchParams({
            limit: String(Sync.INITIAL_MESSAGES_LIMIT),
        });
        if (useFoldedView) {
            query.set('view', 'folded');
            query.set('fold_version', String(FOLD_INDEX_SCHEMA_VERSION));
        }
        return query;
    }

    private fetchMessagesV3 = async (sessionId: string) => {
        if (!this.credentials) return;

        // Capture generation at entry (before any async encryption refresh or lock wait) so a
        // run superseded by resetMessagesSync at ANY point bails immediately and never clobbers
        // the active run's AbortController.
        const generation = this.messagesFetchGeneration.get(sessionId) ?? 0;
        const isCurrent = () => (this.messagesFetchGeneration.get(sessionId) ?? 0) === generation;

        let encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            log.log(`💬 fetchMessagesV3: Session encryption not ready for ${sessionId}, refreshing sessions`);
            await this.sessionsSync.invalidateAndAwait();
            if (!this.credentials || !isCurrent()) return;
            encryption = this.encryption.getSessionEncryption(sessionId);
            if (!encryption) {
                await this.sharedSessionsSync.invalidateAndAwait();
                if (!this.credentials || !isCurrent()) return;
                encryption = this.encryption.getSessionEncryption(sessionId);
            }
            if (!encryption) {
                // Session was likely deleted or share access was revoked; stop retrying instead of looping forever.
                log.log(`💬 fetchMessagesV3: Session encryption still unavailable for ${sessionId} after refresh, skipping`);
                return;
            }
        }

        const lock = this.getSessionMessageLock(sessionId);
        let controller: AbortController | null = null;
        await lock.inLock(async () => {
            if (!isCurrent()) return;
            controller = new AbortController();
            this.messagesFetchAbort.set(sessionId, controller);
            const cacheGeneration = this.getMessageCacheGeneration(sessionId);
            let currentCursor = this.sessionLastSeq.get(sessionId);
            let deferredLocalBootstrap: {
                cachedPage: MessagePage;
                cachedState: SessionMessageCacheState;
                knownMinSeq: number | null;
                knownMaxSeq: number | null;
                cachedForwardSeq: number;
                hasMoreOlder: boolean;
            } | null = null;

            if (currentCursor === undefined) {
                const cachedPage = await this.readCachedLatestMessages(sessionId, Sync.INITIAL_MESSAGES_LIMIT);
                if (!isCurrent()) return;

                if (cachedPage && cachedPage.messages.length > 0) {
                    const cachedState = await this.getCachedMessageState(sessionId);
                    if (!isCurrent()) return;
                    if (!cachedState || !isPageInsideKnownCoverage(cachedState, cachedPage)) {
                        log.log(`💬 fetchMessagesV3 found local messages without verified coverage for ${sessionId}; refreshing from server`);
                    } else {
                        const knownMinSeq = getKnownContiguousMinSeq(cachedState);
                        const knownMaxSeq = getKnownContiguousMaxSeq(cachedState);
                        const cachedForwardSeq = clampForwardMaxSeq(knownMaxSeq, cachedPage.maxSeq);
                        const hasMoreOlder = cachedPage.hasMoreLocal || cachedState.hasMoreOlder;
                        const cachedMaxCreatedAt = cachedPage.messages.reduce<number | null>(
                            (max, msg) => (max === null || msg.createdAt > max ? msg.createdAt : max),
                            null,
                        );
                        const sessionForCacheCheck = storage.getState().sessions[sessionId] ?? storage.getState().sharedSessions[sessionId];
                        const deferLocalRender = shouldDeferLocalBootstrap({
                            sessionThinking: Boolean(sessionForCacheCheck?.thinking),
                            sessionLastMessageAt: sessionForCacheCheck?.lastMessageAt ?? null,
                            cachedMaxCreatedAt,
                            socketStatus: storage.getState().socketStatus,
                        });

                        if (deferLocalRender) {
                            // Local cache is known stale (new messages arrived while away or turn is active):
                            // hold off painting the stale snapshot until catch-up / tail-jump settles so the
                            // list renders once instead of flashing stale rows and then appending/replacing them.
                            deferredLocalBootstrap = {
                                cachedPage,
                                cachedState,
                                knownMinSeq,
                                knownMaxSeq,
                                cachedForwardSeq,
                                hasMoreOlder,
                            };
                            currentCursor = cachedForwardSeq;
                            log.log(`💬 fetchMessagesV3 deferred stale local cache for ${sessionId}, catching up from seq=${currentCursor}`);
                        } else {
                            const normalizedMessages = await this.decryptAndNormalizeMessages(sessionId, cachedPage.messages, encryption);
                            if (!isCurrent()) return;

                            await this.enqueueSessionMessageDispatch(sessionId, 'fetchMessagesV3:local-bootstrap', async () => {
                                if (!isCurrent()) return;
                                if (normalizedMessages.length > 0) {
                                    this.applyMessages(sessionId, normalizedMessages, { isHistory: true });
                                }
                                this.sessionLastSeq.set(sessionId, cachedForwardSeq);
                                storage.getState().applyMessagesLoaded(sessionId);
                                storage.getState().setSessionPagination(sessionId, cachedPage.minSeq, hasMoreOlder);
                                await this.updateCachedMessageState(sessionId, {
                                    forwardMaxSeq: cachedForwardSeq,
                                    oldestLoadedSeq: knownMinSeq,
                                    contiguousMinSeq: knownMinSeq,
                                    contiguousMaxSeq: knownMaxSeq,
                                    remoteOldestSeq: cachedState.remoteOldestSeq,
                                    hasMoreOlder: cachedState.hasMoreOlder,
                                });
                            });

                            currentCursor = cachedForwardSeq;
                            log.log(`💬 fetchMessagesV3 restored session ${sessionId} from local cache, lastSeq=${currentCursor}`);
                        }
                    }
                }
            }

            if (currentCursor === undefined) {
                // Bootstrap with latest page only to avoid loading very large histories at once.
                // For settled (non-busy) sessions when process folding is enabled, request the
                // folded view directly so opening an indexed long session skips hidden process
                // rows right from the initial viewport and hydrates any fold on demand.
                const API_ENDPOINT = getServerUrl();
                const bootstrapQuery = this.buildLatestMessagesQuery(sessionId);

                const data = await this.fetchSessionMessages(
                    `${API_ENDPOINT}/v3/sessions/${sessionId}/messages?${bootstrapQuery.toString()}`,
                    controller,
                    'Failed to fetch initial messages',
                );
                if (!isCurrent()) return;
                const apiMessages = (data.messages ?? []) as ApiMessage[];
                const remoteFolds = (data.view === 'folded' && Array.isArray(data.folds)) ? data.folds : [];
                const hasMoreOlder: boolean = data.hasMore ?? false;

                // Folded bootstrap path: server returned visible trunk rows + encrypted fold summaries.
                if (data.view === 'folded' && remoteFolds.length > 0) {
                    await this.applyFoldedMessagesPage({
                        sessionId,
                        apiMessages,
                        remoteFolds,
                        remoteHasMore: hasMoreOlder,
                        dataOldestSeq: data.oldestSeq,
                        dataNextBeforeSeq: data.nextBeforeSeq,
                        fallbackOldestSeq: null,
                        encryption,
                        cacheGeneration,
                        isCurrent,
                        mode: 'bootstrap',
                    });
                    return;
                }

                const bootstrapMaxSeq = apiMessages.length > 0
                    ? Math.max(...apiMessages.map((m) => m.seq))
                    : null;
                const minSeq = apiMessages.length > 0
                    ? Math.min(...apiMessages.map((m) => m.seq))
                    : null;

                const existingCacheState = await this.getCachedMessageState(sessionId);
                if (!isCurrent()) return;
                const remoteOldestSeq = typeof data.oldestSeq === 'number'
                    ? data.oldestSeq
                    : (!hasMoreOlder ? minSeq : existingCacheState?.remoteOldestSeq ?? null);
                const coveragePatch = buildCoverageStatePatch(existingCacheState, {
                    direction: 'latest',
                    messages: apiMessages,
                    hasMoreOlder,
                    remoteOldestSeq,
                });
                if (!coveragePatch && apiMessages.length > 0) {
                    // The cached coverage no longer connects to the server's latest page (e.g. the
                    // session advanced past a hole while unopened). Retrying with the same stale
                    // coverage would refuse forever, so drop the cached state and let the backoff
                    // retry re-initialize coverage cleanly from this page.
                    console.warn(`💬 fetchMessagesV3 refused to cache non-contiguous bootstrap page for ${sessionId}; clearing stale message cache`);
                    await this.clearSessionMessageCache(sessionId);
                    throw new Error(`Non-contiguous bootstrap message page for ${sessionId}`);
                }
                const cacheWriteOk = coveragePatch
                    ? await this.upsertMessagesInLocalCache(sessionId, apiMessages, { cacheGeneration, isCurrent, statePatch: coveragePatch })
                    : apiMessages.length === 0;
                if (!isCurrent()) return;

                const cachedPage = cacheWriteOk
                    ? await this.readCachedLatestMessages(sessionId, Sync.INITIAL_MESSAGES_LIMIT)
                    : null;
                if (!isCurrent()) return;
                const sourceMessages = cachedPage && cachedPage.messages.length > 0
                    ? cachedPage.messages
                    : apiMessages;
                const normalizedMessages = sourceMessages.length > 0
                    ? await this.decryptAndNormalizeMessages(sessionId, sourceMessages, encryption)
                    : [];
                if (!isCurrent()) return;

                const finalMinSeq = cachedPage?.minSeq ?? minSeq;
                const finalHasMoreOlder = (cachedPage?.hasMoreLocal ?? false) || hasMoreOlder;

                await this.enqueueSessionMessageDispatch(sessionId, 'fetchMessagesV3:bootstrap', async () => {
                    // The dispatch runs later (queue + pacing); a reset may have superseded us in the
                    // meantime, so re-check before applying stale results.
                    if (!isCurrent()) return;
                    if (normalizedMessages.length > 0) {
                        this.applyMessages(sessionId, normalizedMessages, { isHistory: true });
                    }
                    if (bootstrapMaxSeq !== null) {
                        this.sessionLastSeq.set(sessionId, Math.max(this.sessionLastSeq.get(sessionId) ?? 0, bootstrapMaxSeq));
                    } else if (!this.sessionLastSeq.has(sessionId)) {
                        this.sessionLastSeq.set(sessionId, 0);
                    }
                    storage.getState().applyMessagesLoaded(sessionId);
                    storage.getState().setSessionPagination(sessionId, finalMinSeq, finalHasMoreOlder);
                    if (!coveragePatch) {
                        await this.updateCachedMessageState(sessionId, { invalidatedAt: null });
                    }
                });

                log.log(`💬 fetchMessagesV3 bootstrap completed for session ${sessionId}, lastSeq=${this.sessionLastSeq.get(sessionId) ?? 0}`);
                return;
            }

            let networkCatchUpFinished = false;
            let deferredFallbackStarted = false;
            let deferredFallbackDispatched = false;
            let skipFallbackOnError = false;
            let deferredFallbackTimer: ReturnType<typeof setTimeout> | null = null;

            const cancelDeferredFallback = () => {
                networkCatchUpFinished = true;
                if (deferredFallbackTimer !== null) {
                    clearTimeout(deferredFallbackTimer);
                    deferredFallbackTimer = null;
                }
            };

            const commitDeferredLocalFallback = async (force: boolean) => {
                if (!deferredLocalBootstrap || deferredFallbackDispatched || !isCurrent()) return;
                if (!force && (networkCatchUpFinished || deferredFallbackStarted)) return;
                deferredFallbackStarted = true;
                const deferred = deferredLocalBootstrap;
                // Decrypt with skipDedupe so a cancelled fallback (when network catch-up lands
                // during decryption) never pollutes sessionReceivedMessages and drops cached rows
                // from the subsequent single-pass incremental commit.
                const collectedFallbackIds = new Set<string>();
                const normalizedCached = await this.decryptAndNormalizeMessages(
                    sessionId,
                    deferred.cachedPage.messages,
                    encryption,
                    { skipDedupe: true, collectedDecryptedIds: collectedFallbackIds },
                );
                if ((!force && networkCatchUpFinished) || !isCurrent()) return;
                await this.enqueueSessionMessageDispatch(sessionId, 'fetchMessagesV3:local-bootstrap-fallback', async () => {
                    if ((!force && networkCatchUpFinished) || deferredFallbackDispatched || !isCurrent()) return;
                    deferredFallbackDispatched = true;
                    let received = this.sessionReceivedMessages.get(sessionId);
                    if (!received) {
                        received = new Set<string>();
                        this.sessionReceivedMessages.set(sessionId, received);
                    }
                    for (const id of collectedFallbackIds) {
                        received.add(id);
                    }
                    if (normalizedCached.length > 0) {
                        this.applyMessages(sessionId, normalizedCached, { isHistory: true });
                    }
                    this.sessionLastSeq.set(sessionId, deferred.cachedForwardSeq);
                    storage.getState().applyMessagesLoaded(sessionId);
                    storage.getState().setSessionPagination(sessionId, deferred.cachedPage.minSeq, deferred.hasMoreOlder);
                });
            };

            if (deferredLocalBootstrap) {
                // On a slow/half-open connection, fall back to showing the cached history after a
                // short grace window instead of holding a spinner for the full 60s fetch timeout.
                deferredFallbackTimer = setTimeout(() => {
                    deferredFallbackTimer = null;
                    void commitDeferredLocalFallback(false).catch(() => {});
                }, Sync.DEFERRED_LOCAL_BOOTSTRAP_FALLBACK_MS);
            }

            try {
                const catchUp = await fetchIncrementalMessagesBounded<ApiMessage>({
                    afterSeq: currentCursor,
                    maxPages: MAX_INCREMENTAL_CATCH_UP_PAGES,
                    pageLimit: INCREMENTAL_CATCH_UP_PAGE_LIMIT,
                    isCurrent,
                    fetchPage: (cursor, limit) => {
                        const API_ENDPOINT = getServerUrl();
                        return this.fetchSessionMessages(
                            `${API_ENDPOINT}/v3/sessions/${sessionId}/messages?after_seq=${cursor}&limit=${limit}`,
                            controller!,
                            'Failed to fetch v3 messages',
                        );
                    },
                });
                if (catchUp.kind === 'aborted' || !isCurrent()) return;

                if (catchUp.kind === 'tail-jump') {
                    log.log(`💬 fetchMessagesV3 exceeded ${catchUp.pagesFetched} incremental pages from seq=${currentCursor} for ${sessionId}; jumping to latest page`);
                    await this.fetchAndApplyTailJumpMessages(sessionId, encryption, controller, isCurrent, cancelDeferredFallback);
                    return;
                }

                const pendingApiMessages = catchUp.messages;
                const nextLastSeq = catchUp.nextLastSeq;

                if (!isCurrent()) return;
                const existingCacheState = await this.getCachedMessageState(sessionId);
                if (!isCurrent()) return;
                // cursorSeq proves the pages are the next existing rows above the cursor — seq
                // holes (deleted messages) are not gaps.
                const coverageResolution = resolveNewerCoveragePatch(existingCacheState, pendingApiMessages, currentCursor);
                if (coverageResolution.action === 'reset-stale-coverage') {
                    // The persisted coverage no longer connects to the cursor (e.g. the cursor
                    // advanced past a lost cache write). Self-invalidating here would re-run
                    // immediately with the same cursor and the same state and refuse the same
                    // page forever — a zero-delay same-after_seq request loop. Heal like the
                    // bootstrap path instead: drop the stale cache and throw, so the backoff-paced
                    // retry re-initializes coverage cleanly from this cursor.
                    skipFallbackOnError = true;
                    cancelDeferredFallback();
                    console.warn(`💬 fetchMessagesV3 refused to cache non-contiguous incremental page for ${sessionId}; clearing stale message cache`);
                    await this.clearSessionMessageCache(sessionId);
                    throw new Error(`Non-contiguous incremental message page for ${sessionId}`);
                }
                const coveragePatch = coverageResolution.action === 'apply' ? coverageResolution.patch : null;
                const cacheWriteOk = await this.upsertMessagesInLocalCache(
                    sessionId,
                    pendingApiMessages,
                    { cacheGeneration, isCurrent, ...(coveragePatch ? { statePatch: coveragePatch } : {}) },
                );
                if (!isCurrent()) return;
                const cachedPage = cacheWriteOk && pendingApiMessages.length > 0
                    ? await this.readCachedMessagesAfterCursor(sessionId, currentCursor, Math.max(pendingApiMessages.length, 1000))
                    : null;
                if (!isCurrent()) return;
                const incrementalSourceMessages = cachedPage && cachedPage.messages.length > 0
                    ? cachedPage.messages
                    : pendingApiMessages;

                // Stop any pending slow-network fallback before choosing whether to commit a
                // combined single-pass snapshot (cached + incremental) or incremental-only delta.
                cancelDeferredFallback();
                const includeDeferredCacheInDispatch = Boolean(deferredLocalBootstrap && !deferredFallbackDispatched);
                const sourceMessages = includeDeferredCacheInDispatch
                    ? mergeUniqueApiMessagesById(deferredLocalBootstrap!.cachedPage.messages, incrementalSourceMessages)
                    : incrementalSourceMessages;
                const pendingNormalizedMessages = sourceMessages.length > 0
                    ? await this.decryptAndNormalizeMessages(sessionId, sourceMessages, encryption)
                    : [];

                if (!isCurrent()) return;
                await this.enqueueSessionMessageDispatch(
                    sessionId,
                    includeDeferredCacheInDispatch ? 'fetchMessagesV3:incremental-hydrated' : 'fetchMessagesV3:incremental',
                    async () => {
                        // The dispatch runs later (queue + pacing); a reset may have superseded us in the
                        // meantime, so re-check before applying stale results.
                        if (!isCurrent()) return;
                        this.flushPendingSendCallbacks(pendingNormalizedMessages);

                        if (pendingNormalizedMessages.length > 0) {
                            this.applyMessages(sessionId, pendingNormalizedMessages, { isHistory: true });
                        }
                        // Commit the cursor atomically with the apply, under the same generation guard.
                        const committedSeq = Math.max(
                            this.sessionLastSeq.get(sessionId) ?? 0,
                            nextLastSeq,
                            includeDeferredCacheInDispatch ? deferredLocalBootstrap!.cachedForwardSeq : 0,
                        );
                        this.sessionLastSeq.set(sessionId, committedSeq);

                        storage.getState().applyMessagesLoaded(sessionId);

                        if (includeDeferredCacheInDispatch && deferredLocalBootstrap) {
                            storage.getState().setSessionPagination(
                                sessionId,
                                deferredLocalBootstrap.cachedPage.minSeq,
                                deferredLocalBootstrap.hasMoreOlder,
                            );
                            if (pendingApiMessages.length === 0) {
                                await this.updateCachedMessageState(sessionId, {
                                    forwardMaxSeq: deferredLocalBootstrap.cachedForwardSeq,
                                    oldestLoadedSeq: deferredLocalBootstrap.knownMinSeq,
                                    contiguousMinSeq: deferredLocalBootstrap.knownMinSeq,
                                    contiguousMaxSeq: deferredLocalBootstrap.knownMaxSeq,
                                    remoteOldestSeq: deferredLocalBootstrap.cachedState.remoteOldestSeq,
                                    hasMoreOlder: deferredLocalBootstrap.cachedState.hasMoreOlder,
                                });
                            }
                        } else {
                            // If we got here, cursor-based incremental sync is active and older pagination
                            // state should already be established by the initial bootstrap load.
                            const sessionState = storage.getState().sessionMessages[sessionId];
                            if (sessionState && sessionState.oldestSeq === null) {
                                storage.getState().setSessionPagination(sessionId, 1, false);
                                await this.updateCachedMessageState(sessionId, { oldestLoadedSeq: 1, hasMoreOlder: false });
                            }
                        }
                    },
                );

                log.log(`💬 fetchMessagesV3 completed for session ${sessionId}, lastSeq=${this.sessionLastSeq.get(sessionId) ?? 0}`);
            } catch (error) {
                cancelDeferredFallback();
                if (deferredLocalBootstrap && !deferredFallbackDispatched && !skipFallbackOnError && isCurrent()) {
                    await commitDeferredLocalFallback(true).catch(() => {});
                }
                throw error;
            } finally {
                cancelDeferredFallback();
            }
        }).finally(() => {
            // Drop the in-flight aborter only if it's still ours (a concurrent reset may have
            // swapped in a new one).
            if (controller && this.messagesFetchAbort.get(sessionId) === controller) {
                this.messagesFetchAbort.delete(sessionId);
            }
        });
    }

    /**
     * Replaces a stale message window (both SQLite cache and in-memory store) with the server's
     * latest page when incremental catch-up exceeds `MAX_INCREMENTAL_CATCH_UP_PAGES`.
     *
     * Network fetch runs BEFORE touching existing local cache or memory so failed/offline
     * attempts keep showing the previously cached messages instead of clearing to a blank screen.
     */
    private fetchAndApplyTailJumpMessages = async (
        sessionId: string,
        encryption: SessionEncryption,
        controller: AbortController,
        isCurrent: () => boolean,
        onBeforeCommit?: () => void,
    ): Promise<void> => {
        const API_ENDPOINT = getServerUrl();
        const latestQuery = this.buildLatestMessagesQuery(sessionId);
        const data = await this.fetchSessionMessages(
            `${API_ENDPOINT}/v3/sessions/${sessionId}/messages?${latestQuery.toString()}`,
            controller,
            'Failed to fetch latest messages for tail-jump',
        );
        if (!isCurrent()) return;
        const apiMessages = (data.messages ?? []) as ApiMessage[];
        const remoteFolds = (data.view === 'folded' && Array.isArray(data.folds)) ? data.folds : [];
        const hasMoreOlder: boolean = data.hasMore ?? false;

        if (data.view === 'folded' && remoteFolds.length > 0) {
            onBeforeCommit?.();
            await this.clearSessionMessageCache(sessionId);
            if (!isCurrent()) return;
            const cacheGeneration = this.getMessageCacheGeneration(sessionId);
            await this.applyFoldedMessagesPage({
                sessionId,
                apiMessages,
                remoteFolds,
                remoteHasMore: hasMoreOlder,
                dataOldestSeq: data.oldestSeq,
                dataNextBeforeSeq: data.nextBeforeSeq,
                fallbackOldestSeq: null,
                encryption,
                cacheGeneration,
                isCurrent,
                mode: 'tail-jump',
            });
            return;
        }

        const bootstrapMaxSeq = apiMessages.length > 0
            ? Math.max(...apiMessages.map((m) => m.seq))
            : null;
        const minSeq = apiMessages.length > 0
            ? Math.min(...apiMessages.map((m) => m.seq))
            : null;
        const remoteOldestSeq = typeof data.oldestSeq === 'number'
            ? data.oldestSeq
            : (!hasMoreOlder ? minSeq : null);

        const coveragePatch = buildCoverageStatePatch(null, {
            direction: 'latest',
            messages: apiMessages,
            hasMoreOlder,
            remoteOldestSeq,
        });

        onBeforeCommit?.();
        await this.clearSessionMessageCache(sessionId);
        if (!isCurrent()) return;
        const cacheGeneration = this.getMessageCacheGeneration(sessionId);

        const cacheWriteOk = coveragePatch
            ? await this.upsertMessagesInLocalCache(sessionId, apiMessages, {
                cacheGeneration,
                isCurrent,
                statePatch: coveragePatch,
            })
            : apiMessages.length === 0;
        if (!isCurrent()) return;

        const cachedPage = cacheWriteOk
            ? await this.readCachedLatestMessages(sessionId, Sync.INITIAL_MESSAGES_LIMIT)
            : null;
        if (!isCurrent()) return;
        const sourceMessages = cachedPage && cachedPage.messages.length > 0
            ? cachedPage.messages
            : apiMessages;
        const collectedDecryptedIds = new Set<string>();
        const normalizedMessages = sourceMessages.length > 0
            ? await this.decryptAndNormalizeMessages(sessionId, sourceMessages, encryption, {
                skipDedupe: true,
                collectedDecryptedIds,
            })
            : [];
        if (!isCurrent()) return;

        const finalMinSeq = cachedPage?.minSeq ?? minSeq;
        const finalMaxSeq = cachedPage?.maxSeq ?? bootstrapMaxSeq;
        const finalHasMoreOlder = (cachedPage?.hasMoreLocal ?? false) || hasMoreOlder;

        await this.enqueueSessionMessageDispatch(sessionId, 'fetchMessagesV3:tail-jump', async () => {
            if (!isCurrent()) return;
            this.commitTailJumpWindow({
                sessionId,
                normalizedMessages,
                collectedDecryptedIds,
                oldestSeq: finalMinSeq,
                maxSeq: finalMaxSeq,
                hasMore: finalHasMoreOlder,
            });
        });

        log.log(`💬 fetchMessagesV3 tail-jump completed for session ${sessionId}, lastSeq=${this.sessionLastSeq.get(sessionId) ?? 0}, oldestSeq=${finalMinSeq}, hasMore=${finalHasMoreOlder}`);
    }


    private decryptFoldEntries = async (
        entries: readonly SessionFoldIndexEntry[],
        encryption: SessionEncryption,
    ): Promise<DecryptedSessionFold[]> => {
        const decrypted: DecryptedSessionFold[] = [];
        for (const entry of entries) {
            if (entry.schemaVersion !== FOLD_INDEX_SCHEMA_VERSION) continue;
            const raw = await encryption.decryptRaw(entry.summaryCiphertext);
            const parsed = FoldSummaryPayloadSchema.safeParse(raw);
            if (!parsed.success) continue;
            decrypted.push({
                id: entry.id,
                fromSeq: entry.fromSeq,
                toSeq: entry.toSeq,
                anchorSeq: entry.anchorSeq,
                visibleSeqs: [...entry.visibleSeqs],
                schemaVersion: entry.schemaVersion,
                summary: parsed.data,
                loadStatus: 'idle',
                loadError: null,
            });
        }
        return decrypted;
    }

    private canWriteFoldIndex(sessionId: string): boolean {
        const state = storage.getState();
        if (state.sessions[sessionId]) return true;
        const shared = state.sharedSessions[sessionId];
        return shared?.accessLevel === 'admin';
    }

    private rememberKnownRemoteFolds(sessionId: string, foldIds: Iterable<string>) {
        let set = this.knownRemoteFoldIds.get(sessionId);
        if (!set) {
            set = new Set<string>();
            this.knownRemoteFoldIds.set(sessionId, set);
        }
        for (const id of foldIds) {
            set.add(id);
        }
    }

    /**
     * Schedules a debounced, silent fold-index upload for settled turns inside full contiguous
     * local coverage. Only owner and admin sessions upload; view-only sessions skip safely.
     */
    scheduleFoldIndexBackfill = (sessionId: string) => {
        if (!this.canWriteFoldIndex(sessionId)) return;
        const existingTimer = this.foldIndexBackfillTimers.get(sessionId);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
            this.foldIndexBackfillTimers.delete(sessionId);
            void this.runFoldIndexBackfill(sessionId);
        }, 1200);
        this.foldIndexBackfillTimers.set(sessionId, timer);
    }

    private runFoldIndexBackfill = async (sessionId: string): Promise<void> => {
        if (!this.canWriteFoldIndex(sessionId) || !this.credentials?.token) return;
        const encryption = this.encryption.getSessionEncryption(sessionId);
        const sessionMessages = storage.getState().sessionMessages[sessionId];
        if (!encryption || !sessionMessages || sessionMessages.messages.length === 0) return;

        const session = storage.getState().sessions[sessionId] ?? storage.getState().sharedSessions[sessionId];
        const turnInFlight = Boolean(session?.thinking);

        const cachedState = await this.getCachedMessageState(sessionId);
        const fullCoverageMinSeq = getKnownContiguousMinSeq(cachedState);
        const fullCoverageMaxSeq = getKnownContiguousMaxSeq(cachedState);
        if (fullCoverageMinSeq === null || fullCoverageMaxSeq === null) return;

        const existingFoldIds = new Set<string>(this.knownRemoteFoldIds.get(sessionId) ?? []);
        for (const id of Object.keys(sessionMessages.folds ?? {})) {
            existingFoldIds.add(id);
        }

        const candidates = buildSettledFoldIndexCandidates({
            allMessages: sessionMessages.messages,
            turnInFlight,
            fullCoverageMinSeq,
            fullCoverageMaxSeq,
            remoteOldestSeq: cachedState?.remoteOldestSeq ?? null,
            existingFoldIds,
        });
        if (candidates.length === 0) return;

        try {
            const encryptedEntries = await encryptFoldIndexCandidates(
                candidates,
                (summary) => encryption.encryptRaw(summary),
            );
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/fold-index`,
                {
                    method: 'PUT',
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ entries: encryptedEntries }),
                },
            );
            if (!response.ok) return;

            const data = await response.json() as { entries?: SessionFoldIndexEntry[] };
            const saved = data.entries ?? [];
            this.rememberKnownRemoteFolds(sessionId, candidates.map((c) => c.id));

            const accountKey = this.getMessageAccountKey();
            if (accountKey && saved.length > 0) {
                void messageRepository.upsertFoldIndexes(accountKey, sessionId, saved).catch(() => {});
            }
        } catch (error) {
            log.log(`💬 foldIndex backfill skipped for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Locates which fold index (if any) contains `target` so jump-to-message can expand only
     * the target turn without downloading intervening folded turns.
     */
    locateMessageFold = async (sessionId: string, target: MessageJumpTarget): Promise<FoldLocateResponse | null> => {
        if (!this.credentials?.token) return null;
        const params = new URLSearchParams();
        if (typeof target.seq === 'number' && Number.isInteger(target.seq) && target.seq >= 0) {
            params.set('seq', String(target.seq));
        } else if (target.id) {
            params.set('message_id', target.id);
        } else {
            return null;
        }
        params.set('fold_version', String(FOLD_INDEX_SCHEMA_VERSION));

        try {
            const API_ENDPOINT = getServerUrl();
            const response = await fetch(
                `${API_ENDPOINT}/v3/sessions/${sessionId}/folds/locate?${params.toString()}`,
                {
                    headers: {
                        'Authorization': `Bearer ${this.credentials.token}`,
                    },
                },
            );
            if (!response.ok) return null;
            return await response.json() as FoldLocateResponse;
        } catch {
            return null;
        }
    }

    /**
     * Hydrates a single folded turn on demand: reads from local cache if already hydrated,
     * otherwise fetches all messages in the fold span from the server, caches them, decrypts,
     * merges into the reducer, and marks the fold `loaded`.
     */
    expandFold = async (sessionId: string, foldId: string): Promise<boolean> => {
        const key = `${sessionId}:${foldId}`;
        const existingPromise = this.inFlightFoldExpands.get(key);
        if (existingPromise) {
            return existingPromise;
        }

        const run = (async (): Promise<boolean> => {
            const sessionState = storage.getState().sessionMessages[sessionId];
            const fold = sessionState?.folds?.[foldId];
            if (!fold) return false;
            if (fold.loadStatus === 'loaded') return true;

            const encryption = this.encryption.getSessionEncryption(sessionId);
            if (!encryption) return false;

            const cacheGeneration = this.getMessageCacheGeneration(sessionId);
            const isCurrent = () => this.isMessageCacheGenerationCurrent(sessionId, cacheGeneration);

            storage.getState().setSessionFoldLoadState(sessionId, foldId, 'loading', null);

            try {
                const accountKey = this.getMessageAccountKey();
                const cachedState = await this.getCachedMessageState(sessionId);
                if (!isCurrent()) return false;

                let rangeMessages: ApiMessage[] | null = null;
                if (accountKey && isRangeHydratedInCache(cachedState, fold.fromSeq, fold.toSeq)) {
                    const localRows = await messageRepository.getMessagesInRange(accountKey, sessionId, fold.fromSeq, fold.toSeq);
                    if (!isCurrent()) return false;
                    if (localRows.length > 0) {
                        rangeMessages = localRows;
                    }
                }

                if (!rangeMessages) {
                    const API_ENDPOINT = getServerUrl();
                    const collected: ApiMessage[] = [];
                    let afterSeq: number | undefined;
                    let hasMore = true;
                    const MAX_FOLD_PAGES = 20;

                    for (let page = 0; page < MAX_FOLD_PAGES && hasMore; page++) {
                        const params = new URLSearchParams({ limit: '200' });
                        if (afterSeq !== undefined) {
                            params.set('after_seq', String(afterSeq));
                        }
                        const response = await fetch(
                            `${API_ENDPOINT}/v3/sessions/${sessionId}/folds/${encodeURIComponent(foldId)}/messages?${params.toString()}`,
                            {
                                headers: {
                                    'Authorization': `Bearer ${this.credentials.token}`,
                                },
                            },
                        );
                        if (!response.ok) {
                            throw new Error(`Failed to expand fold ${foldId}: ${response.status}`);
                        }
                        const data = await response.json() as { messages?: ApiMessage[]; hasMore?: boolean };
                        const batch = data.messages ?? [];
                        collected.push(...batch);
                        hasMore = Boolean(data.hasMore) && batch.length > 0;
                        if (batch.length > 0) {
                            afterSeq = batch[batch.length - 1].seq;
                        }
                    }

                    if (!isCurrent()) return false;
                    rangeMessages = collected;

                    // Persist hydrated range into local cache without corrupting contiguousMinSeq.
                    await this.upsertMessagesInLocalCache(sessionId, rangeMessages, {
                        cacheGeneration,
                        isCurrent,
                        statePatch: {
                            hydratedFoldRanges: [{ fromSeq: fold.fromSeq, toSeq: fold.toSeq }],
                        },
                    });
                    if (!isCurrent()) return false;
                }

                const normalizedMessages = await this.decryptAndNormalizeMessages(sessionId, rangeMessages, encryption);
                if (!isCurrent()) return false;

                await this.enqueueSessionMessageDispatch(sessionId, `expandFold:${foldId}`, async () => {
                    if (!isCurrent()) return;
                    if (normalizedMessages.length > 0) {
                        this.applyMessages(sessionId, normalizedMessages, { isHistory: true });
                    }
                    storage.getState().setSessionFoldLoadState(sessionId, foldId, 'loaded', null);
                });
                return true;
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Failed to expand fold';
                storage.getState().setSessionFoldLoadState(sessionId, foldId, 'error', message);
                return false;
            }
        })().finally(() => {
            if (this.inFlightFoldExpands.get(key) === run) {
                this.inFlightFoldExpands.delete(key);
            }
        });

        this.inFlightFoldExpands.set(key, run);
        return run;
    }

    /**
     * Hydrates all currently unloaded fold placeholders for a session (used when the user
     * disables `foldTurnProcess` so hidden process rows appear seamlessly).
     */
    expandAllPendingFolds = async (sessionId: string): Promise<void> => {
        const folds = storage.getState().sessionMessages[sessionId]?.folds;
        if (!folds) return;
        const pendingIds = Object.values(folds)
            .filter((fold) => fold.loadStatus !== 'loaded')
            .sort((a, b) => b.toSeq - a.toSeq)
            .map((fold) => fold.id);
        for (const foldId of pendingIds) {
            await this.expandFold(sessionId, foldId);
        }
    }

    /**
     * Shared handler for persisting, decrypting, and dispatching a server `view=folded` page
     * (used by initial settled-session bootstrap, tail-jump replacement, and older pagination).
     * Stores sparse visible messages and fold indexes WITHOUT advancing `contiguousMinSeq`.
     */
    private applyFoldedMessagesPage = async (params: {
        sessionId: string;
        apiMessages: ApiMessage[];
        remoteFolds: SessionFoldIndexEntry[];
        remoteHasMore: boolean;
        dataOldestSeq: number | null | undefined;
        dataNextBeforeSeq: number | null | undefined;
        fallbackOldestSeq: number | null;
        encryption: SessionEncryption;
        cacheGeneration: number;
        isCurrent: () => boolean;
        mode: 'bootstrap' | 'older' | 'tail-jump';
    }): Promise<void> => {
        const {
            sessionId,
            apiMessages,
            remoteFolds,
            remoteHasMore,
            dataOldestSeq,
            dataNextBeforeSeq,
            fallbackOldestSeq,
            encryption,
            cacheGeneration,
            isCurrent,
            mode,
        } = params;

        const decryptedFolds = await this.decryptFoldEntries(remoteFolds, encryption);
        if (!isCurrent()) return;

        this.rememberKnownRemoteFolds(sessionId, remoteFolds.map((f) => f.id));

        const maxCandidates: number[] = [];
        const minCandidates: number[] = [];
        if (typeof dataNextBeforeSeq === 'number') minCandidates.push(dataNextBeforeSeq);
        for (const m of apiMessages) {
            maxCandidates.push(m.seq);
            minCandidates.push(m.seq);
        }
        for (const f of remoteFolds) {
            maxCandidates.push(f.toSeq);
            minCandidates.push(f.fromSeq);
        }
        const pageMaxSeq = maxCandidates.length > 0 ? Math.max(...maxCandidates) : null;
        const pageMinSeq = minCandidates.length > 0 ? Math.min(...minCandidates) : fallbackOldestSeq;

        const existingCacheState = mode === 'tail-jump' ? null : await this.getCachedMessageState(sessionId);
        if (!isCurrent()) return;
        const remoteOldestSeq = typeof dataOldestSeq === 'number'
            ? dataOldestSeq
            : (!remoteHasMore ? pageMinSeq : existingCacheState?.remoteOldestSeq ?? null);
        const nextCollapsedMinSeq = pageMinSeq !== null
            ? (mode === 'older' && existingCacheState?.collapsedMinSeq != null
                ? Math.min(existingCacheState.collapsedMinSeq, pageMinSeq)
                : pageMinSeq)
            : (existingCacheState?.collapsedMinSeq ?? null);

        const statePatch: SessionMessageCacheStatePatch = {
            collapsedMinSeq: nextCollapsedMinSeq,
            remoteOldestSeq,
            hasMoreOlder: remoteHasMore,
            ...(mode === 'bootstrap' || mode === 'tail-jump' ? { invalidatedAt: null } : {}),
        };

        if (apiMessages.length > 0) {
            await this.upsertMessagesInLocalCache(sessionId, apiMessages, {
                cacheGeneration,
                isCurrent,
                statePatch,
            });
        } else {
            await this.updateCachedMessageState(sessionId, statePatch);
        }

        const accountKey = this.getMessageAccountKey();
        if (accountKey) {
            void messageRepository.upsertFoldIndexes(accountKey, sessionId, remoteFolds).catch(() => {});
        }
        if (!isCurrent()) return;

        const collectedDecryptedIds = mode === 'tail-jump' ? new Set<string>() : undefined;
        const normalizedMessages = apiMessages.length > 0
            ? await this.decryptAndNormalizeMessages(
                sessionId,
                apiMessages,
                encryption,
                mode === 'tail-jump' ? { skipDedupe: true, collectedDecryptedIds } : undefined,
            )
            : [];
        if (!isCurrent()) return;

        const reason = mode === 'bootstrap'
            ? 'fetchMessagesV3:bootstrap-folded'
            : mode === 'tail-jump'
                ? 'fetchMessagesV3:tail-jump-folded'
                : 'fetchOlderMessages:folded';
        await this.enqueueSessionMessageDispatch(sessionId, reason, async () => {
            if (!isCurrent()) return;
            if (mode === 'tail-jump') {
                this.commitTailJumpWindow({
                    sessionId,
                    normalizedMessages,
                    collectedDecryptedIds: collectedDecryptedIds ?? new Set<string>(),
                    oldestSeq: pageMinSeq,
                    maxSeq: pageMaxSeq,
                    hasMore: remoteHasMore,
                    folds: decryptedFolds,
                });
                return;
            }
            if (normalizedMessages.length > 0) {
                this.applyMessages(sessionId, normalizedMessages, { isHistory: true });
            }
            if (decryptedFolds.length > 0) {
                storage.getState().upsertSessionFolds(sessionId, decryptedFolds);
            }
            if (mode === 'bootstrap') {
                if (pageMaxSeq !== null) {
                    this.sessionLastSeq.set(sessionId, Math.max(this.sessionLastSeq.get(sessionId) ?? 0, pageMaxSeq));
                } else if (!this.sessionLastSeq.has(sessionId)) {
                    this.sessionLastSeq.set(sessionId, 0);
                }
                storage.getState().applyMessagesLoaded(sessionId);
            }
            storage.getState().setSessionPagination(sessionId, pageMinSeq, remoteHasMore);
        });

        log.log(`💬 ${reason} completed for session ${sessionId}, visible=${normalizedMessages.length}, folds=${decryptedFolds.length}, hasMore=${remoteHasMore}`);
    }

    fetchOlderMessages = async (sessionId: string) => {
        const sessionState = storage.getState().sessionMessages[sessionId];
        if (!sessionState || !sessionState.hasMore || sessionState.oldestSeq === null) {
            return;
        }

        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            return;
        }

        try {
            const cacheGeneration = this.getMessageCacheGeneration(sessionId);
            const isCurrent = () => this.isMessageCacheGenerationCurrent(sessionId, cacheGeneration);
            const before = sessionState.oldestSeq;
            const useFoldedView = storage.getState().settings.foldTurnProcess !== false;
            const cachedState = await this.getCachedMessageState(sessionId);
            if (!isCurrent()) return;
            const cachedOlder = await this.readCachedMessagesBefore(sessionId, before, Sync.INITIAL_MESSAGES_LIMIT);
            if (!isCurrent()) return;
            const remoteMayHaveMore = cachedState?.hasMoreOlder ?? true;

            const serveCachedOlderMessages = async (reason: string, page: MessagePage): Promise<void> => {
                const normalizedMessages = await this.decryptAndNormalizeMessages(sessionId, page.messages, encryption);
                if (!isCurrent()) return;
                const hasMore = getCachedOlderPageUiHasMore(page, cachedState);
                const nextOldestLoadedSeq = mergeOldestLoadedSeq(cachedState, page.minSeq);
                const knownMaxSeq = getKnownContiguousMaxSeq(cachedState);
                await this.enqueueSessionMessageDispatch(sessionId, reason, async () => {
                    if (!isCurrent()) return;
                    if (normalizedMessages.length > 0) {
                        this.applyMessages(sessionId, normalizedMessages, { isHistory: true });
                    }
                    storage.getState().setSessionPagination(sessionId, page.minSeq, hasMore);
                    await this.updateCachedMessageState(sessionId, {
                        // This state tracks whether the *server* may have older messages.  It must
                        // not be flipped back to true merely because there are older rows already
                        // present locally; otherwise a fully cached conversation cannot display its
                        // final short page while offline after reopening.
                        oldestLoadedSeq: nextOldestLoadedSeq,
                        contiguousMinSeq: nextOldestLoadedSeq,
                        contiguousMaxSeq: knownMaxSeq,
                        remoteOldestSeq: cachedState?.remoteOldestSeq ?? null,
                        hasMoreOlder: remoteMayHaveMore,
                    });
                });
                this.scheduleFoldIndexBackfill(sessionId);
                log.log(`💬 fetchOlderMessages restored ${normalizedMessages.length} older local messages for session ${sessionId}, hasMore=${hasMore}`);
            };

            if (cachedOlder && canServeCachedOlderPage(cachedOlder, cachedState, Sync.INITIAL_MESSAGES_LIMIT)) {
                await serveCachedOlderMessages('fetchOlderMessages:local', cachedOlder);
                return;
            }

            const API_ENDPOINT = getServerUrl();
            const query = new URLSearchParams({
                before_seq: String(before),
                limit: String(Sync.INITIAL_MESSAGES_LIMIT),
            });
            if (useFoldedView) {
                query.set('view', 'folded');
                query.set('fold_version', String(FOLD_INDEX_SCHEMA_VERSION));
            }

            let data: SessionMessagesResponse;
            try {
                const response = await fetch(
                    `${API_ENDPOINT}/v3/sessions/${sessionId}/messages?${query.toString()}`,
                    {
                        headers: {
                            'Authorization': `Bearer ${this.credentials.token}`
                        }
                    }
                );

                if (!response.ok) {
                    throw new Error(`Failed to fetch older messages: ${response.status}`);
                }

                data = await response.json();
            } catch (error) {
                // If the network is unavailable, still show any local rows we do have.  Keep
                // hasMoreOlder unchanged so reconnecting can continue verifying/filling history.
                if (cachedOlder && canServeCachedOlderPage(cachedOlder, cachedState, Sync.INITIAL_MESSAGES_LIMIT)) {
                    console.warn(`Failed to fetch older messages for ${sessionId}; falling back to local cache:`, error);
                    await serveCachedOlderMessages('fetchOlderMessages:local-fallback', cachedOlder);
                    return;
                }
                throw error;
            }

            if (!isCurrent()) return;
            const apiMessages = (data.messages ?? []) as ApiMessage[];
            const remoteFolds = (data.view === 'folded' && Array.isArray(data.folds)) ? data.folds : [];
            const remoteHasMore: boolean = data.hasMore ?? false;
            const remoteOldestSeq = typeof data.oldestSeq === 'number'
                ? data.oldestSeq
                : (!remoteHasMore && apiMessages.length > 0
                    ? Math.min(...apiMessages.map((message) => message.seq))
                    : cachedState?.remoteOldestSeq ?? null);

            // Folded view path: server skipped hidden process rows using valid fold indexes.
            if (data.view === 'folded' && remoteFolds.length > 0) {
                await this.applyFoldedMessagesPage({
                    sessionId,
                    apiMessages,
                    remoteFolds,
                    remoteHasMore,
                    dataOldestSeq: data.oldestSeq,
                    dataNextBeforeSeq: data.nextBeforeSeq,
                    fallbackOldestSeq: sessionState.oldestSeq,
                    encryption,
                    cacheGeneration,
                    isCurrent,
                    mode: 'older',
                });
                return;
            }

            const coveragePatch = buildCoverageStatePatch(cachedState, {
                direction: 'older',
                messages: apiMessages,
                hasMoreOlder: remoteHasMore,
                remoteOldestSeq,
                // Proves the page is the next existing rows below `before`, so
                // seq holes (deleted messages) can't be mistaken for gaps.
                cursorSeq: before,
            });
            if (!coveragePatch && apiMessages.length > 0) {
                console.warn(`💬 fetchOlderMessages refused to cache non-contiguous older page for ${sessionId}`);
                return;
            }
            const cacheWriteOk = await this.upsertMessagesInLocalCache(
                sessionId,
                apiMessages,
                { cacheGeneration, isCurrent, ...(coveragePatch ? { statePatch: coveragePatch } : {}) },
            );
            if (!isCurrent()) return;

            // Read the page back from local cache after upsert. If persistence failed (or is
            // unavailable), fall back to the API page so online behavior remains intact.
            const cachedPage = cacheWriteOk
                ? await this.readCachedMessagesBefore(sessionId, before, Sync.INITIAL_MESSAGES_LIMIT)
                : null;
            if (!isCurrent()) return;
            const sourceMessages = cachedPage && cachedPage.messages.length > 0
                ? cachedPage.messages
                : apiMessages;

            // Decrypt and normalize
            const normalizedMessages = await this.decryptAndNormalizeMessages(sessionId, sourceMessages, encryption);
            if (!isCurrent()) return;

            // Update pagination together with the queued list update
            const minSeq = sourceMessages.length > 0
                ? Math.min(...sourceMessages.map(m => m.seq))
                : sessionState.oldestSeq;
            const hasMore = (cachedPage?.hasMoreLocal ?? false) || remoteHasMore;
            await this.enqueueSessionMessageDispatch(sessionId, 'fetchOlderMessages', async () => {
                if (!isCurrent()) return;
                if (normalizedMessages.length > 0) {
                    this.applyMessages(sessionId, normalizedMessages, { isHistory: true });
                }
                storage.getState().setSessionPagination(sessionId, minSeq, hasMore);
            });

            // Backfill settled turn fold indexes for legacy / newly loaded full history pages.
            this.scheduleFoldIndexBackfill(sessionId);

            log.log(`💬 fetchOlderMessages completed for session ${sessionId} - loaded ${normalizedMessages.length} older messages, hasMore=${hasMore}`);
        } catch (error) {
            console.error(`Failed to fetch older messages for session ${sessionId}:`, error);
        }
    }


    public stopPushTokenRegistration = async () => {
        this.pushTokenSync.stop();
        await this.pushTokenRegistrationGate.stop();
    }

    public resumePushTokenRegistration = () => {
        this.pushTokenRegistrationGate = new PushTokenRegistrationGate();
        this.pushTokenSync = new InvalidateSync(async () => {
            await this.pushTokenRegistrationGate.run(
                (signal, startMutation) => this.registerPushToken(signal, startMutation),
            );
        });
        this.pushTokenSync.invalidate();
    }

    private registerPushToken = async (
        signal: AbortSignal,
        startMutation: () => boolean,
    ) => {
        log.log('registerPushToken');
        // Only register on mobile platforms
        if (Platform.OS === 'web') {
            return;
        }

        // Request permission
        const { status: existingStatus } = await Notifications.getPermissionsAsync();
        if (signal.aborted) {
            return;
        }
        let finalStatus = existingStatus;
        log.log('existingStatus: ' + JSON.stringify(existingStatus));

        if (existingStatus !== 'granted') {
            const { status } = await Notifications.requestPermissionsAsync();
            if (signal.aborted) {
                return;
            }
            finalStatus = status;
        }
        log.log('finalStatus: ' + JSON.stringify(finalStatus));

        if (finalStatus !== 'granted') {
            console.log('Failed to get push token for push notification!');
            return;
        }

        const installationId = getPushInstallationId();

        // Mobile devices prefer DooPush: APNs on iOS and native OEM routing
        // with FCM fallback on Android.
        try {
            const dooPushRegistration = await registerDooPushIfSupported();
            if (signal.aborted) {
                return;
            }
            if (dooPushRegistration) {
                log.log(`DooPush device registration verified (${dooPushRegistration.vendor})`);
                if (!startMutation()) {
                    return;
                }
                await registerPushToken(
                    this.credentials,
                    dooPushRegistration.token,
                    'doopush',
                    installationId,
                    signal,
                );
                log.log('Happy push token binding succeeded');

                const migrationScope = `${getServerUrl()}|${this.serverID}`;
                const cleanupResults = await cleanupSupersededPushTokens({
                    scope: migrationScope,
                    currentToken: dooPushRegistration.token,
                    replacedTokens: dooPushRegistration.replacedTokens ?? [],
                    deleteToken: (token, cleanupSignal) => deletePushToken(this.credentials, token, cleanupSignal),
                });
                acknowledgeDooPushTokenCleanup(
                    dooPushRegistration.token,
                    dooPushRegistration.replacedTokens ?? [],
                );
                for (const result of cleanupResults) {
                    if (result.status === 'removed') {
                        log.log('Removed superseded push token');
                    } else {
                        log.log('Failed to remove superseded push token: ' + JSON.stringify(result.error));
                    }
                }

                // Keep an Expo token for older CLIs. The server correlates both
                // providers by installation and returns only one to capable CLIs.
                try {
                    if (!startMutation()) {
                        return;
                    }
                    const expoToken = await getExpoCompatibilityToken(() =>
                        Notifications.getExpoPushTokenAsync({
                            projectId: Constants?.expoConfig?.extra?.eas?.projectId
                                ?? Constants?.easConfig?.projectId,
                        })
                    );
                    if (expoToken === null || !startMutation()) {
                        return;
                    }
                    await registerPushToken(
                        this.credentials,
                        expoToken,
                        'expo',
                        installationId,
                        signal,
                    );
                    markExpoFallbackRegistered(expoToken);
                    log.log('Expo compatibility token registered successfully');
                } catch (error) {
                    log.log('Failed to register Expo compatibility token: ' + JSON.stringify(error));
                }
                return;
            }
        } catch (error) {
            if (signal.aborted) {
                return;
            }
            // Keep Expo as a best-effort fallback so a transient DooPush
            // registration failure does not disable notifications entirely.
            const errorDetail = error instanceof Error
                ? `${error.message} ${JSON.stringify(error)}`
                : JSON.stringify(error);
            log.log('DooPush registration failed, falling back to Expo: ' + errorDetail);
        }

        const projectId = Constants?.expoConfig?.extra?.eas?.projectId ?? Constants?.easConfig?.projectId;
        let tokenData: Notifications.ExpoPushToken;
        try {
            tokenData = await Notifications.getExpoPushTokenAsync({ projectId });
        } catch (error) {
            if (signal.aborted) {
                return;
            }
            // Devices without GMS/FCM (e.g. Huawei HarmonyOS without HMS configured) fail
            // deterministically here. Do not throw into InvalidateSync's retry loop — it would
            // spin native push registration & Main-thread Firebase exceptions ~2x/sec forever.
            // Foreground resume and reconnect already re-invalidate pushTokenSync when appropriate.
            const errorDetail = error instanceof Error ? error.message : String(error);
            log.log('Expo push token unavailable on this device; skipping push registration until next resume: ' + errorDetail);
            return;
        }
        if (signal.aborted) {
            return;
        }
        log.log('tokenData: ' + JSON.stringify(tokenData));

        if (!startMutation()) {
            return;
        }
        try {
            await registerPushToken(
                this.credentials,
                tokenData.data,
                'expo',
                installationId,
                signal,
            );
            markExpoFallbackRegistered(tokenData.data);
            log.log('Expo push token registered successfully');
        } catch (error) {
            log.log('Failed to register push token: ' + JSON.stringify(error));
            throw error;
        }
    }

    private subscribeToUpdates = () => {
        // Subscribe to message updates
        apiSocket.onMessage('update', this.handleUpdate.bind(this));
        apiSocket.onMessage('ephemeral', this.handleEphemeralUpdate.bind(this));

        // Subscribe to connection state changes
        apiSocket.onReconnected(() => {
            log.log('🔌 Socket reconnected');
            this.activityAccumulator.reset();
            cancelListScrollIdle('activity');
            this.pendingScrollDeferredActivity = null;
            this.backgroundMessageSessionUpdates.clear();
            if (this.backgroundMessageFlushTimer !== null) {
                clearTimeout(this.backgroundMessageFlushTimer);
                this.backgroundMessageFlushTimer = null;
            }
            this.backgroundDesktopNotifMessages.clear();
            if (this.backgroundDesktopNotifTimer !== null) {
                clearTimeout(this.backgroundDesktopNotifTimer);
                this.backgroundDesktopNotifTimer = null;
            }
            this.lastSessionsFetchedAt = 0;
            this.lastSessionModeConfigFetchedAt = 0;
            this.lastOrchestratorActivityBatchFetchedAt = 0;
            this.orchestratorActivityFetchedAt.clear();
            this.pendingMessagesFetchedAt.clear();
            this.sessionsSync.invalidate();
            this.sessionModeConfigSync.invalidate();
            this.machinesSync.invalidate();
            this.friendsSync.invalidate();
            this.friendRequestsSync.invalidate();
            this.feedFullRefresh = true;
            this.feedSync.invalidate();
            this.scheduledSessionsSync.invalidate();
            if (this.viewingSessionId) {
                this.fetchOrchestratorActivity(this.viewingSessionId);
                this.messagesSync.get(this.viewingSessionId)?.invalidate();
                this.invalidatePendingMessagesSync(this.viewingSessionId);
            }
        });

        // Always refresh git status on ANY socket connect (including recovered connections).
        // onReconnected skips recovered connections (socket.recovered=true), but git status
        // local sync state (InvalidateSync, retry counters) may be stuck and needs resetting.
        apiSocket.onStatusChange((status) => {
            if (status === 'connected') {
                gitStatusSync.invalidateForSessions([...Object.keys(storage.getState().sessions), ...Object.keys(storage.getState().sharedSessions)]);
            }
        });
    }

    private handleUpdate = async (update: unknown) => {
        // Fast path BEFORE running the large discriminated-union Zod schema:
        // Off-screen background sessions emitting `new-message` only need their session list
        // timestamp/seq coalesced every 1s (and optional pendingSendCallback echo handling).
        if (update && typeof update === 'object') {
            const raw = update as {
                createdAt?: unknown;
                seq?: unknown;
                body?: { t?: unknown; sid?: unknown; message?: ApiMessage & { localId?: unknown } };
            };
            if (
                raw.body?.t === 'new-message'
                && typeof raw.body.sid === 'string'
                && typeof raw.createdAt === 'number'
                && typeof raw.seq === 'number'
                && !this.isSessionActivelyWatched(raw.body.sid)
            ) {
                const incomingLocalId = typeof raw.body.message?.localId === 'string'
                    ? raw.body.message.localId
                    : null;
                if (incomingLocalId) {
                    const pending = this.pendingSendCallbacks.get(incomingLocalId);
                    if (pending) {
                        this.pendingSendCallbacks.delete(incomingLocalId);
                        pending();
                    }
                }
                this.queueBackgroundMessageSessionUpdate(raw.body.sid, raw.createdAt, raw.seq);
                if (
                    isTauriDesktop()
                    && raw.body.message
                    && typeof raw.body.message.id === 'string'
                    && raw.body.message.content
                ) {
                    this.queueBackgroundDesktopNotificationMessage(raw.body.sid, raw.body.message);
                }
                return;
            }
        }
        const validatedUpdate = ApiUpdateContainerSchema.safeParse(update);
        if (!validatedUpdate.success) {
            console.log('❌ Sync: Invalid update received:', validatedUpdate.error);
            console.error('❌ Sync: Invalid update data:', update);
            return;
        }
        const updateData = validatedUpdate.data;

        if (updateData.body.t === 'new-message') {
            const sid = updateData.body.sid;
            const incomingSeq = updateData.body.message?.seq;
            const incomingLocalId = updateData.body.message?.localId;

            // Fast path for background sessions the user is NOT currently viewing:
            // Avoid running SQLite write transactions, AES decryption, message reducer sorts, and
            // HTTP fetchMessagesV3 catch-ups for dozens of off-screen concurrent AI sessions.
            // Keep session list timestamps fresh via a 1s coalesced batch, and leave `sessionLastSeq`
            // untouched so opening the session later cleanly catches up via `onSessionVisible`.
            if (!this.isSessionActivelyWatched(sid)) {
                if (incomingLocalId) {
                    const pending = this.pendingSendCallbacks.get(incomingLocalId);
                    if (pending) {
                        this.pendingSendCallbacks.delete(incomingLocalId);
                        pending();
                    }
                }
                this.queueBackgroundMessageSessionUpdate(sid, updateData.createdAt, updateData.seq);
                if (isTauriDesktop() && updateData.body.message) {
                    this.queueBackgroundDesktopNotificationMessage(sid, updateData.body.message);
                }
                return;
            }

            const currentLastSeq = this.sessionLastSeq.get(sid);
            const cacheGeneration = this.getMessageCacheGeneration(sid);
            const liveAction = classifyLiveWebSocketMessage({ currentLastSeq, incomingSeq });

            if (liveAction === 'apply-dedup') {
                await this.upsertMessagesInLocalCache(sid, [updateData.body.message], { cacheGeneration });
                if (!this.isMessageCacheGenerationCurrent(sid, cacheGeneration)) {
                    return;
                }
                // Already seen this seq (e.g. echo of our own send), just apply for dedup
                this.enqueueSessionMessageUpdate(updateData);
            } else if (liveAction === 'apply-contiguous') {
                const cachedState = await this.getCachedMessageState(sid);
                const coveragePatch = buildCoverageStatePatch(cachedState, {
                    direction: 'newer',
                    messages: [updateData.body.message],
                });
                const wrote = coveragePatch
                    ? await this.upsertMessagesInLocalCache(sid, [updateData.body.message], { cacheGeneration, statePatch: coveragePatch })
                    : false;
                if (coveragePatch && !this.isMessageCacheGenerationCurrent(sid, cacheGeneration)) {
                    return;
                }
                if (wrote) {
                    // Fast path: seq is contiguous, apply directly and bump seq
                    this.sessionLastSeq.set(sid, incomingSeq!);
                } else {
                    // Coverage refused the page, or persistence failed. Bumping the cursor
                    // anyway would let it outrun the persisted coverage max — the stale
                    // state the incremental coverage check then refuses. Keep the cursor
                    // and let the paced fetch deliver and persist this message instead.
                    this.invalidateMessagesSync(sid);
                }
                this.enqueueSessionMessageUpdate(updateData);
            } else {
                // Pre-bootstrap (no cursor yet) or seq gap detected: do NOT render an orphan
                // out-of-order message before fetchMessagesV3 delivers the contiguous window.
                if (incomingLocalId) {
                    const pending = this.pendingSendCallbacks.get(incomingLocalId);
                    if (pending) {
                        this.pendingSendCallbacks.delete(incomingLocalId);
                        pending();
                    }
                }
                this.invalidateMessagesSync(sid);
            }

        } else if (updateData.body.t === 'new-session') {
            log.log('🆕 New session update received');
            this.sessionsSync.invalidate();
        } else if (updateData.body.t === 'delete-session') {
            log.log('🗑️ Delete session update received');
            const sessionId = updateData.body.sid;

            this.applyDeletedSessions([sessionId]);

            log.log(`🗑️ Session ${sessionId} deleted from local storage`);
        } else if (updateData.body.t === 'update-session') {
            const sessionId = updateData.body.id;
            // A state update without encrypted fields invalidates related data such as sharing.
            if (!updateData.body.metadata && !updateData.body.agentState && !updateData.body.capabilities) {
                this.sessionsSync.invalidate();
                return;
            }
            const isShared = !!storage.getState().sharedSessions[sessionId];
            const session = storage.getState().sessions[sessionId]
                ?? storage.getState().sharedSessions[sessionId];
            if (session) {
                // Get session encryption
                const sessionEncryption = this.encryption.getSessionEncryption(sessionId);
                if (!sessionEncryption) {
                    // Session may already exist in store (e.g. restored from disk cache) before
                    // encryption keys finish syncing. Trigger a refresh instead of erroring.
                    log.log(`🔄 update-session: Session encryption not ready for ${sessionId}, refreshing sessions`);
                    if (isShared) {
                        this.sharedSessionsSync.invalidate();
                    } else {
                        this.sessionsSync.invalidate();
                    }
                    return;
                }

                const agentState = updateData.body.agentState && sessionEncryption
                    ? await sessionEncryption.decryptAgentState(updateData.body.agentState.version, updateData.body.agentState.value)
                    : session.agentState;
                const metadata = updateData.body.metadata && sessionEncryption
                    ? await sessionEncryption.decryptMetadata(updateData.body.metadata.version, updateData.body.metadata.value)
                    : session.metadata;

                if (updateData.body.capabilities) {
                    try {
                        const decryptedCapabilities = await sessionEncryption.decryptRaw(updateData.body.capabilities.value);
                        const parsedCapabilities = SessionCapabilitiesSchema.safeParse(decryptedCapabilities);
                        if (parsedCapabilities.success) {
                            storage.getState().applySessionCapabilities(
                                sessionId,
                                parsedCapabilities.data,
                                updateData.body.capabilities.version,
                                updateData.createdAt
                            );
                        } else {
                            console.error('❌ Failed to parse session capabilities update:', parsedCapabilities.error);
                        }
                    } catch (error) {
                        console.error('❌ Failed to decrypt session capabilities update:', error);
                    }
                }

                const updatedSession = {
                    ...session,
                    // Sharing may have changed while decrypting this metadata update.
                    isShared: storage.getState().sessions[sessionId]?.isShared ?? session.isShared,
                    agentState,
                    agentStateVersion: updateData.body.agentState
                        ? updateData.body.agentState.version
                        : session.agentStateVersion,
                    metadata,
                    metadataVersion: updateData.body.metadata
                        ? updateData.body.metadata.version
                        : session.metadataVersion,
                    updatedAt: updateData.createdAt,
                    seq: updateData.seq
                };

                if (isShared) {
                    storage.getState().addSharedSession(updatedSession);
                    // Re-process messages when agentState changes so permission buttons appear
                    if (updateData.body.agentState && storage.getState().sessionMessages[sessionId]?.isLoaded) {
                        void this.enqueueSessionMessageDispatch(sessionId, 'update-session:shared-agent-state', async () => {
                            storage.getState().applyMessages(sessionId, []);
                        });
                    }
                } else {
                    this.applySessions([updatedSession]);
                }

                // If user is viewing this session, keep lastViewedAt fresh
                // so incoming taskCompleted doesn't show a blue dot
                if (this.readingSessionId === updateData.body.id && userAttention.isPresent()) {
                    markSessionViewed(updateData.body.id);
                }

                // Invalidate git status when agent state changes (files may have been modified)
                if (updateData.body.agentState) {
                    gitStatusSync.invalidate(updateData.body.id);

                    // Check for new permission requests and notify voice assistant
                    if (agentState?.requests && Object.keys(agentState.requests).length > 0) {
                        const requestIds = Object.keys(agentState.requests);
                        const firstRequest = agentState.requests[requestIds[0]];
                        const toolName = firstRequest?.tool;
                        voiceHooks.onPermissionRequested(updateData.body.id, requestIds[0], toolName, firstRequest?.arguments);
                    }

                    // Re-fetch messages when control returns to mobile (local -> remote mode switch)
                    // This catches up on any messages that were exchanged while desktop had control
                    const wasControlledByUser = session.agentState?.controlledByUser;
                    const isNowControlledByUser = agentState?.controlledByUser;
                    if (!wasControlledByUser && isNowControlledByUser) {
                        log.log(`🔄 Control returned to mobile for session ${updateData.body.id}, re-fetching messages`);
                        this.onSessionVisible(updateData.body.id);
                    }
                }
            }
        } else if (updateData.body.t === 'update-account') {
            const accountUpdate = updateData.body;
            const currentProfile = storage.getState().profile;
            if (accountUpdate.github !== undefined) {
                clearGithubSession();
            }

            // Build updated profile with new data
            const updatedProfile: Profile = {
                ...currentProfile,
                firstName: accountUpdate.firstName !== undefined ? accountUpdate.firstName : currentProfile.firstName,
                lastName: accountUpdate.lastName !== undefined ? accountUpdate.lastName : currentProfile.lastName,
                avatar: accountUpdate.avatar !== undefined ? accountUpdate.avatar : currentProfile.avatar,
                github: accountUpdate.github !== undefined ? accountUpdate.github : currentProfile.github,
                timestamp: updateData.createdAt // Update timestamp to latest
            };

            // Apply the updated profile to storage
            storage.getState().applyProfile(updatedProfile);

            // Handle settings updates (new for profile sync)
            if (accountUpdate.settings?.value) {
                try {
                    const decryptedSettings = await this.encryption.decryptRaw(accountUpdate.settings.value);
                    const parsedSettings = settingsParse(decryptedSettings);

                    // Version compatibility check
                    const settingsSchemaVersion = parsedSettings.schemaVersion ?? 1;
                    if (settingsSchemaVersion > SUPPORTED_SCHEMA_VERSION) {
                        console.warn(
                            `⚠️ Received settings schema v${settingsSchemaVersion}, ` +
                            `we support v${SUPPORTED_SCHEMA_VERSION}. Update app for full functionality.`
                        );
                    }

                    storage.getState().applySettings(parsedSettings, accountUpdate.settings.version);
                    log.log(`📋 Settings synced from server (schema v${settingsSchemaVersion}, version ${accountUpdate.settings.version})`);
                } catch (error) {
                    console.error('❌ Failed to process settings update:', error);
                    // Don't crash on settings sync errors, just log
                }
            }
        } else if (updateData.body.t === 'kv-batch-update') {
            const modeConfigChange = updateData.body.changes.find((item) => item.key === SESSION_MODE_CONFIG_KV_KEY);
            if (modeConfigChange) {
                const doc = modeConfigChange.value
                    ? decodeSessionModeConfigValue(modeConfigChange.value)
                    : createEmptySessionModeConfig();
                storage.getState().applySessionModeConfigFromCloud(doc, modeConfigChange.version);
            }

            const appearanceChange = updateData.body.changes.find((item) => item.key === SESSION_APPEARANCE_KV_KEY);
            if (appearanceChange) {
                const doc = appearanceChange.value
                    ? decodeSessionAppearanceValue(appearanceChange.value)
                    : createEmptySessionAppearance();
                storage.getState().applySessionAppearanceFromCloud(doc, appearanceChange.version);
            }
        } else if (updateData.body.t === 'new-machine') {
            // Re-fetch all machines to pick up the newly registered device
            this.machinesSync.invalidate();
        } else if (updateData.body.t === 'update-machine') {
            const machineUpdate = updateData.body;
            const machineId = machineUpdate.machineId;  // Changed from .id to .machineId

            // Get machine-specific encryption (might not exist if machine wasn't initialized)
            const machineEncryption = this.encryption.getMachineEncryption(machineId);
            if (!machineEncryption) {
                // Machine encryption not initialized yet (e.g. machine just registered,
                // fetchMachines still in progress). Re-fetch to pick up the full state.
                this.machinesSync.invalidate();
                return;
            }

            // Decrypt before reading the stored machine: decryption is async, and a daemon sends its
            // metadata and daemon state updates together (e.g. on restart after a CLI update), so a
            // machine read before it would be stale and undo the other update
            const metadataUpdate = machineUpdate.metadata;
            let metadata: Machine['metadata'] | undefined;
            if (metadataUpdate) {
                try {
                    metadata = await machineEncryption.decryptMetadata(metadataUpdate.version, metadataUpdate.value);
                } catch (error) {
                    console.error(`Failed to decrypt machine metadata for ${machineId}:`, error);
                }
            }
            const daemonStateUpdate = machineUpdate.daemonState;
            let daemonState: Machine['daemonState'] | undefined;
            if (daemonStateUpdate) {
                try {
                    daemonState = await machineEncryption.decryptDaemonState(daemonStateUpdate.version, daemonStateUpdate.value);
                } catch (error) {
                    console.error(`Failed to decrypt machine daemonState for ${machineId}:`, error);
                }
            }

            const machine = storage.getState().machines[machineId];

            // Create or update machine with all required fields
            const updatedMachine: Machine = {
                id: machineId,
                seq: updateData.seq,
                createdAt: machine?.createdAt ?? updateData.createdAt,
                updatedAt: updateData.createdAt,
                active: machineUpdate.active ?? true,
                activeAt: machineUpdate.activeAt ?? updateData.createdAt,
                metadata: machine?.metadata ?? null,
                metadataVersion: machine?.metadataVersion ?? 0,
                daemonState: machine?.daemonState ?? null,
                daemonStateVersion: machine?.daemonStateVersion ?? 0
            };
            // An update that arrives after a newer one is dropped
            if (metadataUpdate && metadata !== undefined && (!machine || metadataUpdate.version > machine.metadataVersion)) {
                updatedMachine.metadata = metadata;
                updatedMachine.metadataVersion = metadataUpdate.version;
            }
            if (daemonStateUpdate && daemonState !== undefined && (!machine || daemonStateUpdate.version > machine.daemonStateVersion)) {
                updatedMachine.daemonState = daemonState;
                updatedMachine.daemonStateVersion = daemonStateUpdate.version;
            }

            // Update storage using applyMachines which rebuilds sessionListViewData
            storage.getState().applyMachines([updatedMachine]);
        } else if (updateData.body.t === 'relationship-updated') {
            log.log('👥 Received relationship-updated update');
            this.friendsSync.invalidate();
            this.friendRequestsSync.invalidate();

            // When relationship is cleared (rejected/cancelled), remove stale feed items locally
            if (updateData.body.status === 'none') {
                const uid = updateData.body.uid;
                const feedItems = storage.getState().feedItems;
                const itemToRemove = feedItems.find(item =>
                    (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted')
                    && item.body.uid === uid
                );
                if (itemToRemove) {
                    storage.getState().removeFeedItem(itemToRemove.id);
                }
            }

            this.feedSync.invalidate();
        } else if (updateData.body.t === 'session-shared') {
            log.log('Received session-shared update');
            const { sessionId, sharedBy, accessLevel, encryptedDataKey, createdAt } = updateData.body;

            // Decrypt the shared session's data encryption key
            let decryptedDataKey: Uint8Array | null = null;
            if (encryptedDataKey) {
                try {
                    decryptedDataKey = await this.encryption.decryptEncryptionKey(encryptedDataKey);
                    if (!decryptedDataKey) {
                        console.error(`Failed to decrypt data key for shared session ${sessionId}`);
                    }
                } catch (error) {
                    console.error(`Error decrypting data key for shared session ${sessionId}:`, error);
                }
            }

            // Initialize session encryption if we have the key
            if (decryptedDataKey) {
                this.sessionDataKeys.set(sessionId, decryptedDataKey);
                await this.encryption.initializeSessions(new Map([[sessionId, decryptedDataKey]]));
            }

            // Add to shared sessions in storage
            storage.getState().addSharedSession({
                id: sessionId,
                seq: 0,
                createdAt,
                updatedAt: createdAt,
                active: false,
                activeAt: createdAt,
                metadata: null,
                metadataVersion: 0,
                agentState: null,
                agentStateVersion: 0,
                thinking: false,
                thinkingAt: 0,
                presence: createdAt,
                owner: sharedBy.id,
                ownerProfile: {
                    id: sharedBy.id,
                    username: sharedBy.username ?? null,
                    firstName: sharedBy.firstName ?? '',
                    lastName: sharedBy.lastName,
                    avatar: typeof sharedBy.avatar === 'string' ? sharedBy.avatar : null,
                },
                accessLevel,
            });

            // Refresh shared sessions to get metadata from server
            this.sharedSessionsSync.invalidate();

        } else if (updateData.body.t === 'session-share-updated') {
            log.log('Received session-share-updated');
            const { sessionId, accessLevel } = updateData.body;
            storage.getState().updateSharedSessionAccessLevel(sessionId, accessLevel);

        } else if (updateData.body.t === 'session-share-revoked') {
            log.log('Received session-share-revoked');
            const { sessionId } = updateData.body;
            storage.getState().removeSharedSession(sessionId);

        } else if (updateData.body.t === 'public-share-created') {
            log.log('Received public-share-created');
            const { sessionId } = updateData.body;
            // Optimistically mark session as shared
            const session = storage.getState().sessions[sessionId];
            if (session) {
                storage.getState().applySessions([{ ...session, isShared: true }]);
            }

        } else if (updateData.body.t === 'public-share-updated') {
            log.log('Received public-share-updated');

        } else if (updateData.body.t === 'public-share-deleted') {
            log.log('Received public-share-deleted');
            // Re-fetch sessions to determine accurate isShared state
            this.sessionsSync.invalidate();

        } else if (updateData.body.t === 'new-feed-post') {
            log.log('📰 Received new-feed-post update');
            const feedUpdate = updateData.body;
            
            // Convert to FeedItem with counter from cursor
            const feedItem: FeedItem = {
                id: feedUpdate.id,
                body: feedUpdate.body,
                cursor: feedUpdate.cursor,
                createdAt: feedUpdate.createdAt,
                repeatKey: feedUpdate.repeatKey ?? null,
                badge: feedUpdate.badge ?? false,
                meta: feedUpdate.meta ?? null,
                counter: parseInt(feedUpdate.cursor.substring(2), 10)
            };
            
            // Check if we need to fetch user for friend-related items
            if (feedItem.body && (feedItem.body.kind === 'friend_request' || feedItem.body.kind === 'friend_accepted')) {
                await this.assumeUsers([feedItem.body.uid]);
                
                // Check if user fetch failed (404) - don't store item if user not found
                const users = storage.getState().users;
                const userProfile = users[feedItem.body.uid];
                if (userProfile === null || userProfile === undefined) {
                    // User was not found or 404, don't store this item
                    log.log(`📰 Skipping feed item ${feedItem.id} - user ${feedItem.body.uid} not found`);
                    return;
                }
            }
            
            // Apply to storage (will handle repeatKey replacement)
            storage.getState().applyFeedItems([feedItem]);

            // Surface explicit CLI/urgent inbox notices as penetrating desktop notifications.
            if (
                feedItem.body?.kind === 'notice'
                && (feedItem.meta?.notifyDesktop === true || (feedItem.meta?.source === 'cli' && feedItem.meta?.notifyDesktop !== false))
            ) {
                emitDesktopFeedNotice({
                    id: feedItem.id,
                    title: feedItem.body.title,
                    body: feedItem.body.text,
                    sessionId: typeof feedItem.meta?.sessionId === 'string' ? feedItem.meta.sessionId : null,
                    urgency: feedItem.meta?.urgency === 'urgent' ? 'urgent' : 'normal',
                });
            }
        } else if (updateData.body.t === 'update-feed-post') {
            log.log(`📰 Received update-feed-post update: ${updateData.body.id} badge=${updateData.body.badge}`);
            if (updateData.body.badge) {
                storage.getState().markFeedItemUnread(updateData.body.id);
            } else {
                storage.getState().markFeedItemRead(updateData.body.id);
            }
            if (updateData.body.meta !== undefined) {
                storage.getState().updateFeedItemMeta(updateData.body.id, updateData.body.meta);
            }
        } else if (updateData.body.t === 'delete-feed-post') {
            log.log(`📰 Received delete-feed-post update: ${updateData.body.id}`);
            storage.getState().removeFeedItem(updateData.body.id);
        } else if (updateData.body.t === 'mark-all-feed-read') {
            log.log('📰 Received mark-all-feed-read update');
            storage.getState().markAllNoticesRead();
        } else if (updateData.body.t === 'delete-read-feed') {
            log.log('📰 Received delete-read-feed update');
            storage.getState().removeReadNotices();
        }
    }

    private enqueueSessionMessageUpdate = (updateData: ApiUpdateContainer) => {
        if (updateData.body.t !== 'new-message') {
            return;
        }
        const sid = updateData.body.sid;
        const queue = this.sessionMessageUpdateQueues.get(sid);
        if (queue) {
            queue.push(updateData);
        } else {
            this.sessionMessageUpdateQueues.set(sid, [updateData]);
        }
        if (!this.sessionMessageQueueRunning.has(sid)) {
            void this.processSessionMessageQueue(sid);
        }
    }

    private processSessionMessageQueue = async (sessionId: string) => {
        if (this.sessionMessageQueueRunning.has(sessionId)) {
            return;
        }
        this.sessionMessageQueueRunning.add(sessionId);
        try {
            while (true) {
                const queue = this.sessionMessageUpdateQueues.get(sessionId);
                if (!queue || queue.length === 0) {
                    this.sessionMessageUpdateQueues.delete(sessionId);
                    break;
                }

                const batch = queue.splice(0, queue.length);
                await this.applyNewMessageUpdates(sessionId, batch);
            }
        } finally {
            this.sessionMessageQueueRunning.delete(sessionId);
            if ((this.sessionMessageUpdateQueues.get(sessionId)?.length ?? 0) > 0) {
                void this.processSessionMessageQueue(sessionId);
            }
        }
    }

    private resetSessionMessageDispatch = (sessionId: string) => {
        const queue = this.sessionMessageDispatchQueues.get(sessionId);
        if (queue) {
            for (const task of queue) {
                task.resolve();
            }
            this.sessionMessageDispatchQueues.delete(sessionId);
        }

        // Don't clear an in-flight delay timer here: processSessionMessageDispatchQueue may
        // already be awaiting it. Let the timer resolve naturally, then generation-check skip
        // any stale work and continue with the fresh queue state.
        this.sessionMessageDispatchGeneration.set(sessionId, (this.sessionMessageDispatchGeneration.get(sessionId) ?? 0) + 1);

        // Clear last-run timestamp so the first message after reset executes immediately.
        this.sessionMessageDispatchLastRunAt.delete(sessionId);
    }

    private enqueueSessionMessageDispatch = (
        sessionId: string,
        reason: string,
        run: () => Promise<void> | void,
    ): Promise<void> => {
        const generation = this.sessionMessageDispatchGeneration.get(sessionId) ?? 0;

        return new Promise<void>((resolve) => {
            const queue = this.sessionMessageDispatchQueues.get(sessionId);
            const task: SessionMessageDispatchTask = {
                reason,
                generation,
                run,
                resolve,
            };

            if (queue) {
                queue.push(task);
            } else {
                this.sessionMessageDispatchQueues.set(sessionId, [task]);
            }

            if (!this.sessionMessageDispatchRunning.has(sessionId)) {
                void this.processSessionMessageDispatchQueue(sessionId);
            }
        });
    }

    private waitForSessionMessageDispatchInterval = (sessionId: string) => {
        return new Promise<void>((resolve) => {
            const existingTimer = this.sessionMessageDispatchTimers.get(sessionId);
            if (existingTimer) {
                clearTimeout(existingTimer);
            }

            const timer = setTimeout(() => {
                this.sessionMessageDispatchTimers.delete(sessionId);
                resolve();
            }, Sync.MESSAGE_LIST_DISPATCH_INTERVAL_MS);

            this.sessionMessageDispatchTimers.set(sessionId, timer);
        });
    }

    private processSessionMessageDispatchQueue = async (sessionId: string) => {
        if (this.sessionMessageDispatchRunning.has(sessionId)) {
            return;
        }

        this.sessionMessageDispatchRunning.add(sessionId);

        try {
            while (true) {
                const queue = this.sessionMessageDispatchQueues.get(sessionId);
                const next = queue?.shift();
                if (!next) {
                    this.sessionMessageDispatchQueues.delete(sessionId);
                    break;
                }

                // Enforce minimum interval since the last dispatch, even across
                // queue cycles.  Without this, each cycle's first task would
                // execute immediately, allowing back-to-back store updates that
                // break maintainVisibleContentPosition auto-scroll.
                const lastRunAt = this.sessionMessageDispatchLastRunAt.get(sessionId) ?? 0;
                const elapsed = performance.now() - lastRunAt;
                if (lastRunAt > 0 && elapsed < Sync.MESSAGE_LIST_DISPATCH_INTERVAL_MS) {
                    const remaining = Sync.MESSAGE_LIST_DISPATCH_INTERVAL_MS - elapsed;
                    await new Promise<void>(r => setTimeout(r, remaining));
                }

                const currentGeneration = this.sessionMessageDispatchGeneration.get(sessionId) ?? 0;
                if (next.generation !== currentGeneration) {
                    next.resolve();
                    continue;
                }

                try {
                    await next.run();
                } catch (error) {
                    console.error(`Failed to run session message dispatch (${next.reason}) for ${sessionId}:`, error);
                } finally {
                    this.sessionMessageDispatchLastRunAt.set(sessionId, performance.now());
                    next.resolve();
                }
            }
        } finally {
            this.sessionMessageDispatchRunning.delete(sessionId);
            const timer = this.sessionMessageDispatchTimers.get(sessionId);
            if (timer) {
                clearTimeout(timer);
                this.sessionMessageDispatchTimers.delete(sessionId);
            }
            if ((this.sessionMessageDispatchQueues.get(sessionId)?.length ?? 0) > 0) {
                void this.processSessionMessageDispatchQueue(sessionId);
            }
        }
    }

    private applyNewMessageUpdates = async (sessionId: string, updates: ApiUpdateContainer[]) => {
        if (updates.length === 0) {
            return;
        }

        // Get encryption
        const encryption = this.encryption.getSessionEncryption(sessionId);
        if (!encryption) {
            // Session encryption may not be initialized yet (e.g. newly created session before
            // fetchSessions finishes, restored cache during cold start, or an in-flight message
            // for a deleted session). Refresh sessions and let fetchMessagesV3 catch up if valid.
            log.log(`💬 applyNewMessageUpdates: Session encryption not ready for ${sessionId}, refreshing sessions`);
            this.sessionsSync.invalidate();
            return;
        }

        const preparedUpdates: PreparedNewMessageUpdate[] = [];
        const matchingUpdates = updates.filter(
            (updateData) => updateData.body.t === 'new-message' && updateData.body.sid === sessionId,
        );
        const rawMessages: ApiMessage[] = [];
        const messageIndexByUpdateIndex = new Map<number, number>();
        for (let i = 0; i < matchingUpdates.length; i++) {
            const body = matchingUpdates[i].body;
            if (body.t === 'new-message' && body.message) {
                messageIndexByUpdateIndex.set(i, rawMessages.length);
                rawMessages.push(body.message);
            }
        }
        // Batch-decrypt all messages in parallel outside the lock to amortize native AES bridge overhead.
        const decryptedMessages = rawMessages.length > 0
            ? await encryption.decryptMessages(rawMessages)
            : [];

        for (let i = 0; i < matchingUpdates.length; i++) {
            const updateData = matchingUpdates[i];
            if (updateData.body.t !== 'new-message' || updateData.body.sid !== sessionId) {
                continue;
            }

            let lastMessage: NormalizedMessage | null = null;
            let isTaskComplete = false;
            let isTaskStarted = false;
            const msgIdx = messageIndexByUpdateIndex.get(i);
            if (updateData.body.message && msgIdx !== undefined) {
                const decrypted = decryptedMessages[msgIdx] ?? null;
                if (decrypted) {
                    let existingMessages = this.sessionReceivedMessages.get(sessionId);
                    if (!existingMessages) {
                        existingMessages = new Set<string>();
                        this.sessionReceivedMessages.set(sessionId, existingMessages);
                    }
                    existingMessages.add(decrypted.id);

                    lastMessage = normalizeRawMessage(decrypted.id, decrypted.localId, decrypted.createdAt, decrypted.content);
                    if (lastMessage) {
                        lastMessage.seq = decrypted.seq;
                        lastMessage.sentBy = decrypted.sentBy;
                        lastMessage.sentByName = decrypted.sentByName;
                        if (updateData.body.message.deliveryIssue?.status === 'error') {
                            lastMessage.deliveryError = updateData.body.message.deliveryIssue.reason || 'unknown_error';
                        }
                    }

                    // Check for task lifecycle events to update thinking state
                    // This ensures UI updates even if volatile activity updates are lost
                    const rawContent = decrypted.content as { role?: string; content?: { type?: string; data?: { type?: string } }; meta?: { turnEnd?: boolean } } | null;
                    const contentType = rawContent?.content?.type;
                    const dataType = rawContent?.content?.data?.type;

                    // Debug logging to trace lifecycle events
                    if (dataType === 'task_complete' || dataType === 'turn_aborted' || dataType === 'task_started') {
                        console.log(`🔄 [Sync] Lifecycle event detected: contentType=${contentType}, dataType=${dataType}`);
                    }

                    // The CLI marks the text a turn ends on, so the turn settles in the
                    // same update that shows it rather than on a later heartbeat.
                    isTaskComplete =
                        rawContent?.meta?.turnEnd === true ||
                        ((contentType === 'acp' || contentType === 'codex') &&
                            (dataType === 'task_complete' || dataType === 'turn_aborted'));

                    isTaskStarted =
                        ((contentType === 'acp' || contentType === 'codex') && dataType === 'task_started');

                    if (isTaskComplete || isTaskStarted) {
                        console.log(`🔄 [Sync] Updating thinking state: isTaskComplete=${isTaskComplete}, isTaskStarted=${isTaskStarted}`);
                    }
                }
            }

            if (lastMessage !== null || isTaskComplete || isTaskStarted) {
                preparedUpdates.push({
                    updateData,
                    lastMessage,
                    isTaskComplete,
                    isTaskStarted,
                });
            }
        }

        // Enqueue message-list updates through the unified dispatcher (serialized with fetchMessagesV3)
        if (preparedUpdates.length > 0) {
            const lock = this.getSessionMessageLock(sessionId);
            await lock.inLock(async () => {
                await this.enqueueSessionMessageDispatch(sessionId, `websocket:new-message-batch:${preparedUpdates.length}`, async () => {
                    const latestUpdate = preparedUpdates[preparedUpdates.length - 1].updateData;
                    let thinkingUpdate: boolean | null = null;
                    for (const prepared of preparedUpdates) {
                        if (prepared.isTaskStarted) {
                            thinkingUpdate = true;
                        }
                        if (prepared.isTaskComplete) {
                            thinkingUpdate = false;
                        }
                    }

                    // Update session metadata (updatedAt, seq, thinking state)
                    if (thinkingUpdate !== null) {
                        this.lastThinkingSignalAt.set(sessionId, Date.now());
                    }
                    const session = storage.getState().sessions[sessionId];
                    if (session) {
                        this.applySessions([{
                            ...session,
                            updatedAt: latestUpdate.createdAt,
                            lastMessageAt: latestUpdate.createdAt,
                            seq: latestUpdate.seq,
                            ...(thinkingUpdate === false ? { thinking: false } : {}),
                            ...(thinkingUpdate === true ? { thinking: true } : {})
                        }]);
                    } else {
                        this.sessionsSync.invalidate();
                    }

                    const messagesToApply = preparedUpdates
                        .map((prepared) => prepared.lastMessage)
                        .filter((message): message is NormalizedMessage => message !== null);

                    for (const message of messagesToApply) {
                        // If this is an echo of our own send, invoke the pending callback
                        // (e.g. clear input) before the message appears in the list.
                        if (message.localId) {
                            const pending = this.pendingSendCallbacks.get(message.localId);
                            if (pending) {
                                this.pendingSendCallbacks.delete(message.localId);
                                pending();
                            }
                        }
                    }

                    if (messagesToApply.length > 0) {
                        console.log(`🔄 Sync: Applying websocket batch (${messagesToApply.length} messages) for session ${sessionId}`);
                        this.applyMessages(sessionId, messagesToApply);
                        emitDesktopMessages({ sessionId, messages: messagesToApply });

                        let hasMutableTool = false;
                        for (const message of messagesToApply) {
                            if (message.role === 'agent' && message.content[0] && message.content[0].type === 'tool-result') {
                                hasMutableTool = storage.getState().isMutableToolCall(sessionId, message.content[0].tool_use_id);
                                if (hasMutableTool) {
                                    break;
                                }
                            }
                        }
                        if (hasMutableTool) {
                            gitStatusSync.invalidate(sessionId);
                        }
                    }
                });
            });
        }

        // Note: Do NOT call `this.onSessionVisible(sessionId)` here. `handleUpdate` already
        // calls `invalidateMessagesSync(sid)` whenever there is a sequence gap, missing cursor,
        // or cache coverage refusal. Calling `onSessionVisible` unconditionally after every
        // contiguous WebSocket batch forced redundant HTTP fetchMessagesV3 + fetchPendingMessages
        // roundtrips and SQLite reads on every streaming chunk.
    }

    // Activity batches that arrived while a long list was being scrolled (web). Each batch carries
    // the latest full activity state per session, so merging by session keeps the newest one.
    private pendingScrollDeferredActivity: Map<string, ApiEphemeralActivityUpdate> | null = null;
    private flushActivityUpdatesWhenScrollIdle = (updates: Map<string, ApiEphemeralActivityUpdate>) => {
        if (!this.pendingScrollDeferredActivity) {
            this.pendingScrollDeferredActivity = new Map(updates);
        } else {
            for (const [sessionId, update] of updates) this.pendingScrollDeferredActivity.set(sessionId, update);
        }
        runWhenListScrollIdle('activity', () => {
            const batch = this.pendingScrollDeferredActivity;
            this.pendingScrollDeferredActivity = null;
            if (batch && batch.size > 0) this.flushActivityUpdates(batch);
        });
    };

    private flushActivityUpdates = (updates: Map<string, ApiEphemeralActivityUpdate>) => {
        // log.log(`🔄 Flushing activity updates for ${updates.size} sessions - acquiring lock`);

        const sessions: Session[] = [];
        const recoveredSessionIds: string[] = [];
        const state = storage.getState();

        for (const [sessionId, update] of updates) {
            const session = state.sessions[sessionId];
            if (session) {
                // A held idle heartbeat is dropped by the next busy one below, so that one still applies.
                if (isMinorActivityHeartbeat(session, update) && !this.heldIdleActivity.has(sessionId)) {
                    continue;
                }
                const wokeFromHibernation = Boolean(session.hibernated) && update.hibernated === false;
                if (shouldInvalidateGitStatusOnActivityTransition(session.active, update.active) || wokeFromHibernation) {
                    recoveredSessionIds.push(sessionId);
                }
                // Messages reach the list through decryption and a paced dispatch queue, while
                // this heartbeat lands at once: going idle now would end the turn on a row
                // before its last one. Hold idle until the messages ahead of it are in.
                const holdIdle = session.thinking && !update.thinking
                    && (this.sessionMessageDispatchRunning.has(sessionId) || this.hasQueuedSessionMessages(sessionId));
                if (holdIdle) {
                    const alreadyHeld = this.heldIdleActivity.has(sessionId);
                    this.heldIdleActivity.set(sessionId, update);
                    if (!alreadyHeld) this.releaseHeldIdleActivity(sessionId);
                    sessions.push({
                        ...session,
                        active: update.active,
                        activeAt: update.activeAt,
                        ...(update.hibernated !== undefined ? { hibernated: update.hibernated } : {}),
                        ...(update.hibernatedAt !== undefined ? { hibernatedAt: update.hibernatedAt } : {}),
                    });
                    continue;
                }
                this.heldIdleActivity.delete(sessionId);
                sessions.push({
                    ...session,
                    active: update.active,
                    activeAt: update.activeAt,
                    ...(update.hibernated !== undefined ? { hibernated: update.hibernated } : {}),
                    ...(update.hibernatedAt !== undefined ? { hibernatedAt: update.hibernatedAt } : {}),
                    thinking: update.thinking ?? false,
                    thinkingAt: update.activeAt // Always use activeAt for consistency
                });
            } else if (state.sharedSessions[sessionId]) {
                // Update shared session activity
                state.updateSharedSessionActivity(
                    sessionId,
                    update.active,
                    update.activeAt,
                    update.thinking ?? false,
                    update.hibernated,
                    update.hibernatedAt
                );
            }
        }

        if (sessions.length > 0) {
            // console.log('flushing activity updates ' + sessions.length);
            this.applySessions(sessions);
            for (const sessionId of recoveredSessionIds) {
                gitStatusSync.invalidate(sessionId);
            }
            // log.log(`🔄 Activity updates flushed - updated ${sessions.length} sessions`);
        }
    }

    /** Messages still being decrypted, or waiting in the dispatch queue. */
    private hasQueuedSessionMessages = (sessionId: string) => {
        return this.sessionMessageQueueRunning.has(sessionId)
            || (this.sessionMessageUpdateQueues.get(sessionId)?.length ?? 0) > 0
            || (this.sessionMessageDispatchQueues.get(sessionId)?.length ?? 0) > 0;
    }

    /**
     * Applies a held idle heartbeat from the back of the dispatch queue, once nothing is queued
     * behind it; until then it goes round again. A busy heartbeat in the meantime drops it.
     */
    private releaseHeldIdleActivity = (sessionId: string) => {
        void this.enqueueSessionMessageDispatch(sessionId, 'activity:held-idle', () => {
            const held = this.heldIdleActivity.get(sessionId);
            const session = storage.getState().sessions[sessionId];
            if (!held || this.hasQueuedSessionMessages(sessionId)) return;
            this.heldIdleActivity.delete(sessionId);
            if (session) {
                this.applySessions([{
                    ...session,
                    thinking: false,
                    thinkingAt: held.activeAt,
                    ...(held.hibernated !== undefined ? { hibernated: held.hibernated } : {}),
                    ...(held.hibernatedAt !== undefined ? { hibernatedAt: held.hibernatedAt } : {}),
                }]);
            }
        }).then(() => {
            if (this.heldIdleActivity.has(sessionId) && storage.getState().sessions[sessionId]) {
                this.releaseHeldIdleActivity(sessionId);
            } else {
                this.heldIdleActivity.delete(sessionId);
            }
        });
    }

    private handleEphemeralUpdate = (update: unknown) => {
        // Fast path for high-frequency `activity` heartbeats across dozens of concurrent sessions
        // without running the full multi-branch Zod union validator on every tick.
        if (update && typeof update === 'object') {
            const raw = update as Record<string, unknown>;
            if (
                raw.type === 'activity'
                && typeof raw.id === 'string'
                && typeof raw.active === 'boolean'
                && typeof raw.activeAt === 'number'
                && typeof raw.thinking === 'boolean'
                && (raw.hibernated === undefined || typeof raw.hibernated === 'boolean')
                && (raw.hibernatedAt === undefined || raw.hibernatedAt === null || typeof raw.hibernatedAt === 'number')
            ) {
                this.lastThinkingSignalAt.set(raw.id, Date.now());
                this.activityAccumulator.addUpdate(raw as unknown as ApiEphemeralActivityUpdate);
                return;
            }
        }
        const validatedUpdate = ApiEphemeralUpdateSchema.safeParse(update);
        if (!validatedUpdate.success) {
            console.log('Invalid ephemeral update received:', validatedUpdate.error);
            console.error('Invalid ephemeral update received:', update);
            return;
        } else {
            // console.log('Ephemeral update received:', update);
        }
        const updateData = validatedUpdate.data;

        // Process activity updates through smart debounce accumulator
        if (updateData.type === 'activity') {
            this.lastThinkingSignalAt.set(updateData.id, Date.now());
            // console.log('adding activity update ' + updateData.id);
            this.activityAccumulator.addUpdate(updateData);
        }

        if (updateData.type === 'message-syncing') {
            const sessionId = updateData.id;
            const syncGen = (this.messageSyncGeneration.get(sessionId) ?? 0) + 1;
            this.messageSyncGeneration.set(sessionId, syncGen);
            const existing = this.messageSyncTimeouts.get(sessionId);
            if (existing) {
                clearTimeout(existing);
            }
            storage.getState().setSessionMessageSyncing(sessionId, true);
            // Invalidate any in-flight message fetch (bump generation + abort + stop the sync, drop
            // the dedupe set). message-syncing on its own does NOT bump the fetch generation, so a
            // run started before this signal would still pass isCurrent() and could re-apply
            // pre-sync messages and re-commit sessionLastSeq — defeating the clear+full-reload intent
            // below and turning the delayed re-fetch into a stale-cursor incremental.
            this.resetMessagesSync(sessionId);
            this.resetSessionMessageDispatch(sessionId);
            this.sessionMessageUpdateQueues.delete(sessionId);
            storage.getState().clearSessionMessages(sessionId);
            this.sessionReceivedMessages.delete(sessionId);
            this.bumpMessageCacheGeneration(sessionId);
            const accountKey = this.getMessageAccountKey();
            let resetPromise: Promise<void> = Promise.resolve();
            if (accountKey) {
                resetPromise = messageRepository.clearSession(accountKey, sessionId).catch((error) => {
                    console.warn(`Failed to clear local message cache for ${sessionId}:`, error);
                });
            }
            this.messageCacheResetPromises.set(sessionId, resetPromise);
            void resetPromise.finally(() => {
                if (this.messageCacheResetPromises.get(sessionId) === resetPromise) {
                    this.messageCacheResetPromises.delete(sessionId);
                }
            });
            // Reset seq cursor so the subsequent re-fetch starts from seq 0
            // and retrieves all messages, not just those after the old cursor.
            this.sessionLastSeq.delete(sessionId);

            const timeout = setTimeout(() => {
                this.messageSyncTimeouts.delete(sessionId);
                this.finishMessageSync(sessionId, syncGen);
            }, 30000);
            this.messageSyncTimeouts.set(sessionId, timeout);
        }

        if (updateData.type === 'message-synced') {
            const sessionId = updateData.id;
            const existing = this.messageSyncTimeouts.get(sessionId);
            if (existing) {
                clearTimeout(existing);
                this.messageSyncTimeouts.delete(sessionId);
            }
            this.finishMessageSync(sessionId, this.messageSyncGeneration.get(sessionId) ?? 0);
        }

        if (updateData.type === 'message-errored') {
            const sessionId = updateData.id;
            const existing = this.messageSyncTimeouts.get(sessionId);
            if (existing) {
                clearTimeout(existing);
                this.messageSyncTimeouts.delete(sessionId);
            }
            this.finishMessageSync(sessionId, this.messageSyncGeneration.get(sessionId) ?? 0);
        }

        if (updateData.type === 'message-delivery-error') {
            const key = `${updateData.sid}:${updateData.messageId}`;
            const existing = this.deliveryErrorTimers.get(key);
            if (existing) {
                clearTimeout(existing);
                this.deliveryErrorTimers.delete(key);
            }
            if (updateData.error === 'no_cli_connection') {
                const accountKey = this.getMessageAccountKey();
                if (accountKey) {
                    void messageRepository.updateDeliveryIssue(
                        accountKey,
                        updateData.sid,
                        { messageId: updateData.messageId, localId: updateData.localId ?? null },
                        { status: 'error', reason: updateData.error },
                    ).catch(() => {});
                }
                const timer = setTimeout(() => {
                    this.deliveryErrorTimers.delete(key);
                    storage.getState().setMessageDeliveryError(
                        updateData.sid,
                        updateData.messageId,
                        updateData.localId ?? null,
                        updateData.error
                    );
                    // Error badge now visible — stop showing the optimistic "processing…".
                    storage.getState().setAwaitingResponse(updateData.sid, null);
                }, 10_000);
                this.deliveryErrorTimers.set(key, timer);
            } else {
                storage.getState().setMessageDeliveryError(
                    updateData.sid,
                    updateData.messageId,
                    updateData.localId ?? null,
                    updateData.error
                );
                const accountKey = this.getMessageAccountKey();
                if (accountKey) {
                    void messageRepository.updateDeliveryIssue(
                        accountKey,
                        updateData.sid,
                        { messageId: updateData.messageId, localId: updateData.localId ?? null },
                        { status: 'error', reason: updateData.error },
                    ).catch(() => {});
                }
                storage.getState().setAwaitingResponse(updateData.sid, null);
            }
        }

        if (updateData.type === 'message-delivery-cleared') {
            const key = `${updateData.sid}:${updateData.messageId}`;
            const pending = this.deliveryErrorTimers.get(key);
            if (pending) {
                clearTimeout(pending);
                this.deliveryErrorTimers.delete(key);
            }
            storage.getState().setMessageDeliveryError(
                updateData.sid,
                updateData.messageId,
                updateData.localId ?? null,
                null
            );
            const accountKey = this.getMessageAccountKey();
            if (accountKey) {
                void messageRepository.updateDeliveryIssue(
                    accountKey,
                    updateData.sid,
                    { messageId: updateData.messageId, localId: updateData.localId ?? null },
                    null,
                ).catch(() => {});
            }
        }

        if (updateData.type === 'pending-message-upsert') {
            const deleteSeqBefore = this.pendingDeletionTracker.currentSeq();
            void (async () => {
                const pending = await this.decryptPendingMessage(updateData.sid, updateData.pending);
                if (pending) {
                    this.upsertPendingMessageIfNotDeleted(updateData.sid, pending, deleteSeqBefore);
                } else {
                    this.invalidatePendingMessagesSync(updateData.sid);
                }
            })();
        }

        if (updateData.type === 'pending-message-delete') {
            this.removePendingMessageFromStore(updateData.sid, updateData.pendingId);
        }

        // Any queue change can add or clear a schedule; the summary is one cheap query.
        if (updateData.type === 'pending-message-upsert' || updateData.type === 'pending-message-delete') {
            this.scheduledSessionsSync.invalidate();
        }

        // Handle machine activity updates
        if (updateData.type === 'machine-activity') {
            // Update machine's active status and lastActiveAt
            const machine = storage.getState().machines[updateData.id];
            if (machine) {
                const becameOnline = !machine.active && updateData.active;
                const updatedMachine: Machine = {
                    ...machine,
                    active: updateData.active,
                    activeAt: updateData.activeAt
                };
                storage.getState().applyMachines([updatedMachine]);
                if (becameOnline) {
                    const sessionIds = Object.values(storage.getState().sessions)
                        .filter((s) => s.active && s.metadata?.machineId === updateData.id)
                        .map((s) => s.id);
                    if (sessionIds.length > 0) {
                        gitStatusSync.invalidateForSessions(sessionIds);
                    }
                }
            } else if (updateData.active) {
                // Machine not in store yet (e.g. just registered) — re-fetch all machines
                this.machinesSync.invalidate();
            }
        }

        if (updateData.type === 'orchestrator-activity') {
            storage.getState().setOrchestratorActivity(updateData.controllerSessionId, updateData.activity, updateData.totalRunCount);
        }

        if (updateData.type === 'scheduled-task-updated') {
            this.invalidateSessionScheduledTasksCache();
            if (updateData.action === 'deleted') {
                this.scheduledTaskViewedReportedRunAt.delete(updateData.taskId);
                storage.getState().removeScheduledTask(updateData.taskId);
                void this.refreshScheduledTasksSummary();
            } else if (updateData.action === 'updated' && updateData.lastViewedAt) {
                storage.getState().applyScheduledTaskViewed(updateData.taskId, updateData.lastViewedAt);
                void this.refreshScheduledTasksSummary();
            } else {
                void this.refreshScheduledTasks();
            }
        }

        if (updateData.type === 'scheduled-task-run-updated') {
            this.invalidateSessionScheduledTasksCache();
            void this.refreshScheduledTasks();
            if (storage.getState().scheduledTaskRunsByTaskId[updateData.taskId] !== undefined) {
                void this.refreshScheduledTaskDetail(updateData.taskId, { preserveOlderRuns: true }).catch(() => {});
            }
        }

        if (updateData.type === 'subsession-callback') {
            const subsession = storage.getState().sessions[updateData.subsessionId];
            if (subsession) {
                this.applySessions([{
                    ...subsession,
                    parentSessionId: subsession.parentSessionId ?? updateData.parentSessionId,
                    subsessionStatus: updateData.status,
                }]);
            }
        }

        // daemon-status ephemeral updates are deprecated, machine status is handled via machine-activity
    }

    //
    // Apply store
    //

    private applyMessages = (
        sessionId: string,
        messages: NormalizedMessage[],
        options?: { isHistory?: boolean },
    ) => {
        const result = storage.getState().applyMessages(sessionId, messages);
        let m: Message[] = [];
        for (let messageId of result.changed) {
            const message = storage.getState().sessionMessages[sessionId].messagesMap[messageId];
            if (message) {
                m.push(message);
            }
        }
        if (options?.isHistory) {
            // Historical bootstrap / backfill must never fire voice `ready` announcements;
            // instead let voice relay seed the baseline (or fulfill an already-pending live ready).
            voiceHooks.onHistoryLoaded(sessionId);
            this.scheduleFoldIndexBackfill(sessionId);
            return;
        }
        if (m.length > 0) {
            voiceHooks.onMessages(sessionId, m);
            // Any agent/non-user output means the turn has started — drop the
            // optimistic "awaiting response" marker if it's still set.
            if (m.some((msg) => msg.kind !== 'user-text')) {
                storage.getState().setAwaitingResponse(sessionId, null);
            }
        }
        if (result.hasReadyEvent) {
            voiceHooks.onReady(sessionId);
            this.scheduleFoldIndexBackfill(sessionId);
        }
    }

    private applySessions = (sessions: (Omit<Session, "presence"> & {
        presence?: "online" | number;
    })[]) => {
        const active = storage.getState().getActiveSessions();
        storage.getState().applySessions(sessions);
        const newActive = storage.getState().getActiveSessions();
        this.scheduleSessionsCacheSave();
        this.applySessionDiff(active, newActive);
    }

    private applyDeletedSessions = (sessionIds: string[]) => {
        if (sessionIds.length === 0) return;

        for (const sessionId of sessionIds) {
            this.bumpMessageCacheGeneration(sessionId);
        }
        storage.getState().deleteSessions(sessionIds);
        const accountKey = this.getMessageAccountKey();
        if (accountKey) {
            void messageRepository.deleteSessions(accountKey, sessionIds).catch((error) => {
                console.warn('Failed to delete local cached messages for sessions:', error);
            });
        }
        for (const sessionId of sessionIds) {
            this.encryption.removeSessionEncryption(sessionId);
            this.sessionDataKeys.delete(sessionId);
            this.encryptedSessionDataKeys.delete(sessionId);
            projectManager.removeSession(sessionId);
            gitStatusSync.clearForSession(sessionId);
            // Bump (don't delete) the generation so any in-flight run for this now-deleted session
            // sees a stale generation and bails instead of resurrecting it.
            this.messagesFetchGeneration.set(sessionId, (this.messagesFetchGeneration.get(sessionId) ?? 0) + 1);
            this.messageSyncGeneration.set(sessionId, (this.messageSyncGeneration.get(sessionId) ?? 0) + 1);
            const syncTimeout = this.messageSyncTimeouts.get(sessionId);
            if (syncTimeout) {
                clearTimeout(syncTimeout);
                this.messageSyncTimeouts.delete(sessionId);
            }
            this.lastThinkingSignalAt.delete(sessionId);
            this.heldIdleActivity.delete(sessionId);
            this.messagesFetchAbort.get(sessionId)?.abort();
            this.messagesFetchAbort.delete(sessionId);
            this.messagesFetchingToken.delete(sessionId);
            this.sessionReceivedMessages.delete(sessionId);
            this.messageCacheResetPromises.delete(sessionId);
            this.messagesSync.get(sessionId)?.stop();
            this.messagesSync.delete(sessionId);
            this.pendingMessagesSync.delete(sessionId);
            this.sessionLastSeq.delete(sessionId);
            this.sessionMessageLocks.delete(sessionId);
            this.sessionMessageUpdateQueues.delete(sessionId);
            this.sessionMessageQueueRunning.delete(sessionId);
            this.resetSessionMessageDispatch(sessionId);
        }
        this.scheduleSessionsCacheSave();
    }

    private isWebListActivelyScrolling(): boolean {
        if (Platform.OS !== 'web' || typeof document === 'undefined') return false;
        return Boolean(
            document.querySelector('[data-sessions-scrolling="true"], [data-chat-scrolling="true"]')
        );
    }

    private runSessionsCacheSave = () => {
        if (!this.serverID) return;
        if (this.isWebListActivelyScrolling()) {
            this.sessionsCacheSaveTimer = setTimeout(() => {
                this.sessionsCacheSaveTimer = null;
                this.runSessionsCacheSave();
            }, SESSIONS_CACHE_SCROLL_DEFER_MS);
            return;
        }
        const state = storage.getState();
        saveSessionsCache(this.serverID, {
            lastSessionsCursorMs: this.lastSessionsCursorMs,
            sessions: state.sessions,
            sharedSessions: state.sharedSessions,
            sessionDataKeys: Object.fromEntries(this.encryptedSessionDataKeys),
        });
        this.lastSessionsCacheSaveAt = Date.now();
    }

    private scheduleSessionsCacheSave = () => {
        if (!this.serverID) return;
        if (this.sessionsCacheSaveTimer) {
            return;
        }
        const now = Date.now();
        const delay = this.lastSessionsCacheSaveAt === 0
            ? SESSIONS_CACHE_SAVE_DEBOUNCE_MS
            : Math.max(
                SESSIONS_CACHE_SAVE_DEBOUNCE_MS,
                SESSIONS_CACHE_SAVE_MIN_INTERVAL_MS - (now - this.lastSessionsCacheSaveAt),
            );
        this.sessionsCacheSaveTimer = setTimeout(() => {
            this.sessionsCacheSaveTimer = null;
            if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof (window as any).requestIdleCallback === 'function') {
                (window as any).requestIdleCallback(() => {
                    this.runSessionsCacheSave();
                }, { timeout: 5_000 });
                return;
            }
            this.runSessionsCacheSave();
        }, delay);
    }

    private applySessionDiff = (active: Session[], newActive: Session[]) => {
        let wasActive = new Set(active.map(s => s.id));
        let isActive = new Set(newActive.map(s => s.id));
        for (let s of active) {
            if (!isActive.has(s.id)) {
                voiceHooks.onSessionOffline(s.id, s.metadata ?? undefined);
            }
        }
        for (let s of newActive) {
            if (!wasActive.has(s.id)) {
                voiceHooks.onSessionOnline(s.id, s.metadata ?? undefined);
            }
        }
    }

}

// Global singleton instance
export const sync = new Sync();

//
// Init sequence
//

let isInitialized = false;
export async function syncCreate(credentials: AuthCredentials) {
    if (isInitialized) {
        console.warn('Sync already initialized: ignoring');
        return;
    }
    isInitialized = true;
    await syncInit(credentials, false);
}

export async function syncRestore(credentials: AuthCredentials) {
    if (isInitialized) {
        console.warn('Sync already initialized: ignoring');
        return;
    }
    isInitialized = true;
    await syncInit(credentials, true);
}

export async function stopPushTokenRegistration() {
    await sync.stopPushTokenRegistration();
}

export function resumePushTokenRegistration() {
    sync.resumePushTokenRegistration();
}

async function syncInit(credentials: AuthCredentials, restore: boolean) {

    // Initialize sync engine
    const secretKey = decodeBase64(credentials.secret, 'base64url');
    if (secretKey.length !== 32) {
        throw new Error(`Invalid secret key length: ${secretKey.length}, expected 32`);
    }
    const encryption = await Encryption.create(secretKey);

    // Initialize tracking
    initializeTracking(encryption.anonID);

    // Initialize socket connection
    const API_ENDPOINT = getServerUrl();
    apiSocket.initialize({ endpoint: API_ENDPOINT, token: credentials.token }, encryption);
    setNativeCredentials(credentials.token, credentials.secret, API_ENDPOINT);
    onServerUrlChanged((serverUrl) => {
        clearGithubSession();
        apiSocket.updateEndpoint(serverUrl);
        setNativeCredentials(credentials.token, credentials.secret, serverUrl);
    });

    // Wire socket status to storage
    apiSocket.onStatusChange((status) => {
        log.log(`[SEND_DEBUG][SOCKET] status=${status}`);
        storage.getState().setSocketStatus(status);
    });

    // Initialize sessions engine
    if (restore) {
        await sync.restore(credentials, encryption);
    } else {
        await sync.create(credentials, encryption);
    }
}
