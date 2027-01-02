/**
 * Shared `ChatListV2Store` / `ChatListV2StateMachine` (Phase 1, Rev 2.1 Hardened).
 *
 * Pure TypeScript reactive state machine with zero React/RN UI dependencies, designed for
 * direct consumption by BOTH Phase 2 (`ChatListV2.tsx` on iOS/Android) and Phase 3 (`ChatListV2.web.tsx`).
 *
 * Key Guarantees (Phase 1 Rev 2.1 Audit Hardening):
 * - P0-1 / P0-5: Unified Async Ownership Gate `{ cacheEpoch, visitEpoch, windowEpoch, syncEpoch, requestGeneration }`
 *   + Durable-First Commit Pipeline (Repository commits BEFORE memory/cursor publish & reset barrier release;
 *   L2 always reflects arbitrated winning rows; persisted reset states resume recovery on reopen).
 * - P0-2: Process reconnect ACK auto-catch-up, cancellable initial ACK timeout, `visitEpoch` propagation across
 *   `openSession` (so `navigate_away` blocks stale latest responses from auto-expanding or subscribing).
 * - P0-3: Persisted `lastBottomVisibleBoundary` for exact Telegram `v` restoration, honest offline `jumpToBottom()`,
 *   and local fallback rendering when saved anchor is missing offline.
 * - P0-4: Pinned visible range L2 eviction protection, true visible anchor `AnchorTransaction`, epoch-validated
 *   viewport callbacks, and serialized window commit arbitration.
 * - P0-8: Mandatory explicit `capturedEpoch` on deferred decrypt/height/reading APIs + automatic active recovery
 *   on passive cross-tab Clear Cache notifications.
 * - P1-1 / P1-2 / P1-3: Cold-start WS subscription barrier (no cursor-0 full scan), bounded per-turn & global
 *   process L2 window with collapse eviction, and separated historical vs incremental landmark cursors with persistence.
 */

import {
    AnchorTransaction,
    BottomVisibleBoundary,
    CacheEpoch,
    ChangeSeq,
    ChatV2Command,
    ChatV2RemoteSource,
    ChatV2Subscription,
    CommandReceipt,
    CoverageRange,
    EncryptedContent,
    ExpansionState,
    LandmarkItemV2,
    LatestTurnSummary,
    MainPageResponse,
    MainSeq,
    MainSeqWatermark,
    MessageLandmarkV2,
    ProcessCoverageRange,
    ProcessPageResponse,
    ProcessPlacement,
    ProcessSeq,
    RowHeightCacheKey,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    WindowEpoch,
    WsMainEvent,
    WsProcessEvent,
    addDecimalSeq,
    compareDecimalSeq,
    isTerminalTurnStatus,
    maxDecimalSeq,
} from './contracts';
import {
    EphemeralStreamSlotState,
    ProjectedTimelineItem,
    ReadingViewState,
    TurnProcessWindowData,
    applyBackgroundSyncToReadingState,
    computeUnreadBelowCount,
    createInitialExpansionState,
    findCoveringRange,
    getEffectiveExpandedTurnIds,
    mergeCoverageRanges,
    projectTimeline,
    reconcileRestoringFrozen,
    reduceExpansionState,
    resolveBottomVisibleBoundary,
    resolveReadingPositionOnOpen,
    transitionOnUserJumpOrBottomReach,
    updateBottomVisibleBoundary,
} from './projection';
import {
    ChatV2Repository,
    V2LandmarksCacheState,
    V2PersistedReadingPosition,
    V2ResetState,
    V2RowHeightLayoutFilter,
    V2SessionCacheState,
    V2TurnProcessCacheState,
    deepCloneV2,
    mergeProcessCoverageRanges,
} from './repository/v2Repository.types';
import { VersionedDecryptCache } from './versionedDecryptCache';

// ============================================================================
// 1. Public Types & Snapshot Interface (Consumed by Phase 2 App & Phase 3 Web)
// ============================================================================

export type V2ProcessSubscriptionState =
    | 'idle'
    | 'subscribing'
    | 'snapshot_loading'
    | 'ready'
    | 'failed';

export interface JumpToBottomHint {
    mode: 'smooth' | 'atomic_replace';
    targetSeq: MainSeqWatermark;
    windowEpoch: WindowEpoch;
    issuedAt: number;
    reachedServerLatest: boolean;
}

export interface ChatListV2Snapshot {
    readonly accountKey: string;
    readonly sessionId: string;
    readonly cacheEpoch: CacheEpoch;
    readonly windowEpoch: WindowEpoch;
    readonly visitEpoch: number;
    readonly isOpen: boolean;
    readonly isOnline: boolean;
    readonly resetState: V2ResetState;
    readonly needsMainCatchUp: boolean;
    readonly needsRebuildAfterClear: boolean;

    // Projected flat timeline & L2 window metadata
    readonly items: readonly ProjectedTimelineItem[];
    readonly l2WindowBounds: { fromSeq: MainSeqWatermark; toSeq: MainSeqWatermark };
    readonly l2MainRowCount: number;
    readonly hasMoreOlder: boolean;
    readonly hasMoreNewer: boolean;
    readonly isLoadingInitial: boolean;
    readonly isLoadingOlder: boolean;
    readonly isLoadingNewer: boolean;
    readonly isJumping: boolean;
    readonly pendingSyncTurnIds: readonly string[];
    readonly missingBoundaryPlaceholders: readonly Extract<
        ProjectedTimelineItem,
        { kind: 'process_boundary_placeholder' }
    >[];

    // Reading position, anchor transaction & unread `v` button
    readonly readingState: ReadingViewState;
    readonly unreadBelowCount: number;
    readonly unreadBadgeLabel: string | null;
    readonly showJumpToBottomButton: boolean;
    readonly lastJumpHint: JumpToBottomHint | null;

    // Watermarks & coverage
    readonly latestMainSeq: MainSeqWatermark;
    readonly oldestMainSeq: MainSeqWatermark;
    readonly totalReadable: number;
    readonly appliedChangeCursor: ChangeSeq;
    readonly observedHighWatermark: ChangeSeq;
    readonly latestTurn: LatestTurnSummary | null;
    readonly coverageRanges: readonly CoverageRange[];

    // Turn expansion & on-demand v4:process status
    readonly expansionState: ExpansionState;
    readonly expandedTurnIds: readonly string[];
    readonly processSubscriptionStates: Readonly<Record<string, V2ProcessSubscriptionState>>;
    readonly processErrorsByTurn: Readonly<Record<string, string | null>>;
    readonly processHasMoreOlderByTurn: Readonly<Record<string, boolean>>;
    readonly processHasMoreNewerByTurn: Readonly<Record<string, boolean>>;
    readonly processResetStatesByTurn: Readonly<Record<string, V2ResetState>>;

    // Ephemeral streaming slots (isolated from persisted decrypt cache)
    readonly ephemeralSlotsByTurn: Readonly<
        Record<string, Readonly<Record<string, EphemeralStreamSlotState>>>
    >;

    // Deferred minimap landmarks (separated historical vs incremental cursors — P1-3)
    readonly firstStableFrameNotified: boolean;
    readonly landmarks: readonly LandmarkItemV2[];
    readonly landmarksLoaded: boolean;
    readonly landmarksLoading: boolean;
    readonly landmarksHasMore: boolean;
    readonly landmarksHasMoreIncremental: boolean;
    readonly landmarksNextBeforeSeq: MainSeq | null;
    readonly landmarksSnapshotChangeSeq: ChangeSeq;
    readonly landmarksAppliedChangeCursor: ChangeSeq;

    // Errors & preserved user state across Clear Cache
    readonly lastError: string | null;
    readonly draftText: string;
    readonly pendingOutboxCount: number;
}

export interface ViewportVisibilityUpdate {
    /** Top visible main row anchor for Telegram ReadingPosition persistence. */
    topAnchor?: {
        mainId: string;
        mainSeq: MainSeq;
        offsetFromVisibleTop: number;
        turnId?: string | null;
    };
    /** Either pass `bottomVisibleIndex` into `snapshot.items` OR an explicit `bottomVisibleBoundary`. */
    bottomVisibleIndex?: number;
    bottomVisibleBoundary?: BottomVisibleBoundary;
    /** Whether the scroll container is physically at the bottom edge of the currently loaded list. */
    isAtBottom: boolean;
    layoutSignature?: string;
    /** Set true when triggered by active user scrolling (cancels pending offline restore intent). */
    userInitiated?: boolean;
    /**
     * Mandatory epoch guards from the UI frame that produced this callback (P0-4 / P0-8 / S5-A).
     * Missing or mismatched epochs are strictly rejected (`return false`) so stale callbacks
     * can NEVER resurrect ReadingPosition or mutate state across Clear Cache / jumps / visits.
     */
    cacheEpoch: CacheEpoch;
    windowEpoch: WindowEpoch;
    visitEpoch: number;
}

export interface ChatListV2StoreOptions<TDecrypted = string> {
    accountKey: string;
    sessionId: string;
    remote: ChatV2RemoteSource;
    repository: ChatV2Repository;
    decrypt?: (content: EncryptedContent) => TDecrypted;
    decryptCache?: VersionedDecryptCache<TDecrypted>;
    /** Default page size for main pagination (default 50). */
    pageSize?: number;
    /** Maximum main rows kept in contiguous L2 window (default 250). */
    l2MaxRows?: number;
    /** Default page size for per-turn process loading (default 200). */
    processPageSize?: number;
    /** Maximum in-memory process rows per expanded turn (P1-2, default 200). */
    processL2MaxRowsPerTurn?: number;
    /** Maximum total in-memory process rows across all expanded turns (P1-2, default 600). */
    processL2GlobalMaxRows?: number;
    /** Cancellable initial `v4:process` ACK timeout in ms (P0-2, default 10_000). */
    processInitialAckTimeoutMs?: number;
    /** Threshold (in main rows) under which `jumpToBottom()` uses smooth scroll instead of atomic replacement (default 40). */
    nearBottomJumpThreshold?: number;
    /** Poll interval in ms while waiting for a peer instance's `recovering` reset to finish (T2, default 25). */
    resetPeerPollIntervalMs?: number;
    /** Timeout in ms after which a stalled peer `recovering` reset is safely taken over via CAS (T2, default 5_000). */
    resetPeerTakeoverTimeoutMs?: number;
    /** Base delay in ms for bounded exponential backoff on transient catch-up 503/network errors (T3, default 50). */
    catchUpRetryBaseDelayMs?: number;
    /** Maximum delay in ms for catch-up exponential backoff (T3, default 2_000). */
    catchUpRetryMaxDelayMs?: number;
    /** Maximum automatic retry attempts before stopping and surfacing error for manual retry (T3, default 5). */
    catchUpMaxRetries?: number;
    /** Initial online status (default true). */
    initialOnline?: boolean;
    now?: () => number;
}

export interface OpenSessionOptions {
    pageSize?: number;
    /**
     * When true (default for backward compatibility in sync/test callers), awaits remote reconciliation.
     * Phase 2 / Phase 3 UI callers should pass `waitForRemote: false` for non-blocking first-frame open.
     */
    waitForRemote?: boolean;
}

export interface OpenSessionResult {
    localHydrated: boolean;
    remoteSynced: boolean;
    error: string | null;
}

type MainL2RefreshResult =
    | { status: 'aborted' }
    | { status: 'verified'; durableCursor: ChangeSeq }
    | {
          status: 'missing_coverage';
          mode: 'around_seq' | 'latest';
          anchorSeq: MainSeq;
          durableCursor: ChangeSeq;
      }
    | { status: 'tail_advanced'; durableCursor: ChangeSeq };

type ProcessL2RefreshResult =
    | { status: 'aborted' }
    | { status: 'verified'; durableCursor: ChangeSeq }
    | {
          status: 'missing_coverage';
          mode: 'latest';
          anchorProcessSeq: ProcessSeq;
          durableCursor: ChangeSeq;
      }
    | { status: 'tail_advanced'; durableCursor: ChangeSeq };

interface PendingMainWindowRecovery {
    readonly mode: 'around_seq' | 'latest';
    readonly anchorSeq: MainSeq;
    targetDurableCursor: ChangeSeq;
    readonly cacheEpoch: CacheEpoch;
    readonly visitEpoch: number;
    readonly windowEpoch: WindowEpoch;
}

interface PendingProcessWindowRecovery {
    readonly turnId: string;
    readonly mode: 'latest';
    readonly anchorProcessSeq: ProcessSeq;
    targetDurableCursor: ChangeSeq;
    readonly cacheEpoch: CacheEpoch;
    readonly visitEpoch: number;
    readonly expandGeneration: number;
}

interface MainBootstrapOwner {
    readonly id: number;
    buffer: Array<{ event: WsMainEvent; capturedEpoch: CacheEpoch }> | null;
}

interface RequestOwnershipGate {
    readonly cacheEpoch: CacheEpoch;
    readonly visitEpoch: number;
    readonly windowEpoch?: WindowEpoch;
    readonly mainSyncEpoch?: number;
    readonly processSyncEpoch?: number;
    readonly turnId?: string;
    readonly expandGeneration?: number;
    readonly bootstrapOwner?: MainBootstrapOwner | null;
    readonly jumpGeneration?: number;
    readonly olderPageGeneration?: number;
    readonly newerPageGeneration?: number;
    readonly requestGeneration: number;
    readonly requireOpen?: boolean;
    readonly requireMainReady?: boolean;
    readonly requireProcessReady?: boolean;
    readonly mainResetBarrier?: MainResetBarrier | null;
    readonly processResetBarrier?: ProcessResetBarrier | null;
}

interface MainResetBarrier {
    readonly syncEpoch: number;
    readonly bufferedEvents: Array<{ event: WsMainEvent; capturedEpoch: CacheEpoch }>;
}

interface ProcessResetBarrier {
    readonly turnId: string;
    readonly syncEpoch: number;
    readonly bufferedEvents: Array<{ event: WsProcessEvent; capturedEpoch: CacheEpoch }>;
}

interface ProcessExpandOwner {
    readonly turnId: string;
    readonly generation: number;
    readonly capturedEpoch: CacheEpoch;
    readonly capturedVisitEpoch: number;
    state: Exclude<V2ProcessSubscriptionState, 'idle'>;
    hasReceivedInitialAck: boolean;
    sub: ChatV2Subscription | null;
    buffer: WsProcessEvent[] | null;
    resolveAck: (() => void) | null;
    rejectAck: ((err: Error) => void) | null;
    ackTimer: ReturnType<typeof setTimeout> | null;
    inFlightPromise: Promise<void> | null;
}

export function formatUnreadBadgeLabel(count: number): string | null {
    if (count <= 0) return null;
    if (count > 99) return '99+';
    return String(count);
}

// ============================================================================
// 2. Shared `ChatListV2Store` / State Machine
// ============================================================================

export class ChatListV2Store<TDecrypted = string> {
    readonly accountKey: string;
    readonly sessionId: string;
    readonly decryptCache: VersionedDecryptCache<TDecrypted>;

    private readonly remote: ChatV2RemoteSource;
    private readonly repository: ChatV2Repository;
    private readonly pageSize: number;
    private readonly l2MaxRows: number;
    private readonly processPageSize: number;
    private readonly processL2MaxRowsPerTurn: number;
    private readonly processL2GlobalMaxRows: number;
    private readonly processInitialAckTimeoutMs: number;
    private readonly nearBottomJumpThreshold: number;
    private readonly resetPeerPollIntervalMs: number;
    private readonly resetPeerTakeoverTimeoutMs: number;
    private readonly catchUpRetryBaseDelayMs: number;
    private readonly catchUpRetryMaxDelayMs: number;
    private readonly catchUpMaxRetries: number;
    private readonly now: () => number;

    // Reactive listeners (compatible with React `useSyncExternalStore`)
    private readonly listeners = new Set<() => void>();
    private cachedSnapshot: ChatListV2Snapshot | null = null;

    // Epochs & lifecycle flags
    private cacheEpoch: CacheEpoch = 1;
    private windowEpoch: WindowEpoch = 1;
    private mainSyncEpoch = 1;
    private nextRequestGeneration = 1;
    private nextBootstrapOwnerId = 1;
    private activeJumpGeneration = 0;
    private activeOlderPageGeneration = 0;
    private activeNewerPageGeneration = 0;
    private readonly processSyncEpochByTurn = new Map<string, number>();
    private isOpen = false;
    private isOnline: boolean;
    private userMovedSinceOpen = false;
    private needsRebuildAfterClear = false;
    private disposed = false;

    // Cold-start subscription barrier owned per-open (P1-1 / R16 / S7)
    private activeBootstrapOwner: MainBootstrapOwner | null = null;

    // Self-clear ownership tracking & per-epoch rebuild deduplication (S5-B)
    private activeSelfClearCount = 0;
    private readonly selfClearedEpochs = new Set<CacheEpoch>();
    private readonly rebuildPromiseByEpoch = new Map<CacheEpoch, Promise<void>>();

    // Reset recovery state & barriers (P0-1 / T1 / T2)
    private mainResetState: V2ResetState = 'ready';
    private mainResetBarrier: MainResetBarrier | null = null;
    private mainResetPeerTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly processResetStateByTurn = new Map<string, V2ResetState>();
    private readonly processResetBarrierByTurn = new Map<string, ProcessResetBarrier>();
    private readonly processResetPeerTimerByTurn = new Map<string, ReturnType<typeof setTimeout>>();

    // Bounded exponential backoff timers for transient catch-up failures (T3)
    private mainCatchUpRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private mainCatchUpRetryAttempt = 0;
    private readonly processCatchUpRetryTimerByTurn = new Map<
        string,
        ReturnType<typeof setTimeout>
    >();
    private readonly processCatchUpRetryAttemptByTurn = new Map<string, number>();

    // Explicit cross-instance window recovery intents (U1)
    private pendingMainWindowRecovery: PendingMainWindowRecovery | null = null;
    private readonly pendingProcessWindowRecoveryByTurn = new Map<
        string,
        PendingProcessWindowRecovery
    >();

    // Error generation tracking so automatic recovery clears ONLY stale catch-up errors (P1-1)
    private mainErrorGeneration = 0;
    private lastMainCatchUpErrorGen: number | null = null;
    private readonly processErrorGenerationByTurn = new Map<string, number>();
    private readonly lastProcessCatchUpErrorGenByTurn = new Map<string, number>();

    // Serialized commit queues (P0-5 / P0-4)
    private mainCommitQueue: Promise<unknown> = Promise.resolve();
    private readonly processCommitQueueByTurn = new Map<string, Promise<unknown>>();

    // In-memory L2 main window & session watermarks (mirrors durable Repository state)
    private l2MainRows: SessionMainMessageV2[] = [];
    private pinnedVisibleRange: { topSeq: MainSeq; bottomSeq: MainSeq } | null = null;
    private knownMainIdsInL1 = new Set<string>();
    private coverageRanges: CoverageRange[] = [];
    /** Repository durable applied cursor (shared across tabs/instances). */
    private appliedChangeCursor: ChangeSeq = '0';
    /** Store-local projection cursor: highest changeSeq verified projected into `l2MainRows` (S1-B). */
    private mainProjectionAppliedCursor: ChangeSeq = '0';
    private observedHighWatermark: ChangeSeq = '0';
    private sessionWatermarkChangeSeq: ChangeSeq = '0';
    private latestMainSeq: MainSeqWatermark = 0;
    private oldestMainSeq: MainSeqWatermark = 0;
    private totalReadable = 0;
    private latestTurn: LatestTurnSummary | null = null;
    private hasInitializedMainCursor = false;
    private needsMainCatchUp = false;

    // Per-turn bounded process L2 cache mirrors (P1-2)
    private readonly processByTurn = new Map<string, Map<string, SessionProcessMessageV2>>();
    private readonly processCoverageByTurn = new Map<string, ProcessCoverageRange[]>();
    private readonly processPlacementsByTurn = new Map<string, ProcessPlacement[]>();
    private readonly processAppliedCursorByTurn = new Map<string, ChangeSeq>();
    /** Store-local process projection cursor per turn (S1-B). */
    private readonly processProjectionCursorByTurn = new Map<string, ChangeSeq>();
    private readonly processObservedWatermarkByTurn = new Map<string, ChangeSeq>();
    private readonly processLatestSeqByTurn = new Map<string, number>();
    private readonly processOldestSeqByTurn = new Map<string, number>();
    private readonly processHasInitializedCursorByTurn = new Set<string>();
    private readonly needsProcessCatchUpByTurn = new Set<string>();
    private readonly processErrorsByTurn = new Map<string, string | null>();
    private readonly processExpandedOrder: string[] = [];

    // Concurrency locks
    private inFlightOlderPromise: Promise<boolean> | null = null;
    private inFlightNewerPromise: Promise<boolean> | null = null;
    private inFlightMainCatchUp: Promise<{
        appliedCount: number;
        requiresSnapshotReset: boolean;
    }> | null = null;
    private mainCatchUpRequestedWhileInFlight = false;
    private readonly inFlightProcessCatchUpByTurn = new Map<
        string,
        Promise<{ appliedCount: number; requiresSnapshotReset: boolean }>
    >();
    private readonly processCatchUpRequestedWhileInFlight = new Set<string>();
    private inFlightLandmarks: Promise<void> | null = null;
    private inFlightRebuildAfterClear: Promise<void> | null = null;
    private isLoadingInitial = false;
    private isLoadingOlder = false;
    private isLoadingNewer = false;
    private isJumping = false;

    // Reading & expansion pure state
    private readingState: ReadingViewState;
    private persistedLayoutSignature = 'default';
    private expansionState: ExpansionState = createInitialExpansionState(1);
    private lastJumpHint: JumpToBottomHint | null = null;
    private lastError: string | null = null;

    // Deferred minimap landmarks (P1-3 / R15: separated historical vs incremental cursors)
    private firstStableFrameNotified = false;
    private landmarks: LandmarkItemV2[] = [];
    private landmarksLoaded = false;
    private landmarksLoading = false;
    private landmarksHasMoreOlder = false;
    private landmarksHasMoreIncremental = false;
    private landmarksHistoryNextBeforeSeq: MainSeq | null = null;
    private landmarksAppliedChangeCursor: ChangeSeq = '0';
    private landmarksObservedWatermark: ChangeSeq = '0';

    // Preserved user state across Clear Cache (INV-12)
    private draftText = '';
    private readonly pendingOutbox: ChatV2Command[] = [];

    // Subscriptions
    private mainSub: ChatV2Subscription | null = null;
    private readonly processOwnerByTurn = new Map<string, ProcessExpandOwner>();
    private readonly expandGenerationByTurn = new Map<string, number>();
    private readonly unsubscribeRepoEpoch: () => void;

    constructor(options: ChatListV2StoreOptions<TDecrypted>) {
        this.accountKey = options.accountKey;
        this.sessionId = options.sessionId;
        this.remote = options.remote;
        this.repository = options.repository;
        this.pageSize = Math.max(1, options.pageSize ?? 50);
        this.l2MaxRows = Math.max(1, options.l2MaxRows ?? 250);
        this.processPageSize = Math.max(1, options.processPageSize ?? 200);
        this.processL2MaxRowsPerTurn = Math.max(1, options.processL2MaxRowsPerTurn ?? 200);
        this.processL2GlobalMaxRows = Math.max(
            this.processL2MaxRowsPerTurn,
            options.processL2GlobalMaxRows ?? 600,
        );
        this.processInitialAckTimeoutMs = Math.max(50, options.processInitialAckTimeoutMs ?? 10_000);
        this.nearBottomJumpThreshold = Math.max(1, options.nearBottomJumpThreshold ?? 40);
        this.resetPeerPollIntervalMs = Math.max(5, options.resetPeerPollIntervalMs ?? 25);
        this.resetPeerTakeoverTimeoutMs = Math.max(20, options.resetPeerTakeoverTimeoutMs ?? 5_000);
        this.catchUpRetryBaseDelayMs = Math.max(10, options.catchUpRetryBaseDelayMs ?? 50);
        this.catchUpRetryMaxDelayMs = Math.max(
            this.catchUpRetryBaseDelayMs,
            options.catchUpRetryMaxDelayMs ?? 2_000,
        );
        this.catchUpMaxRetries = Math.max(1, options.catchUpMaxRetries ?? 5);
        this.isOnline = options.initialOnline ?? true;
        this.now = options.now ?? (() => Date.now());

        this.decryptCache =
            options.decryptCache ??
            new VersionedDecryptCache<TDecrypted>({
                accountKey: this.accountKey,
                getCurrentEpoch: () => this.cacheEpoch,
                decrypt:
                    options.decrypt ??
                    ((c) => `decrypted:${c.c}` as unknown as TDecrypted),
            });

        this.readingState = resolveReadingPositionOnOpen({
            savedPosition: null,
            wasClearedCache: false,
            localCoverage: [],
            localMainRows: [],
            isOnline: this.isOnline,
            latestKnownMainSeq: 0,
            totalReadable: 0,
            windowEpoch: this.windowEpoch,
        });

        // Subscribe to cross-tab / cross-queue `cacheEpoch` barrier notifications (INV-12 / P0-8 / R14 / S5-B).
        this.unsubscribeRepoEpoch = this.repository.subscribeCacheEpoch(
            this.accountKey,
            (newEpoch) => {
                if (newEpoch > this.cacheEpoch) {
                    const isSelf =
                        this.activeSelfClearCount > 0 || this.selfClearedEpochs.has(newEpoch);
                    this.handleCacheEpochAdvanced(newEpoch, { fromSelfClear: isSelf });
                }
            },
        );
    }

    // ========================================================================
    // Unified Ownership Gate & Serialized Commit Queues (P0-1 / P0-5)
    // ========================================================================

    private createGate(
        partial: Omit<RequestOwnershipGate, 'requestGeneration'>,
    ): RequestOwnershipGate {
        return {
            ...partial,
            requestGeneration: this.nextRequestGeneration++,
        };
    }

    private isOwnershipValid(gate: RequestOwnershipGate): boolean {
        if (this.disposed) return false;
        if (gate.cacheEpoch !== this.cacheEpoch) return false;
        if (gate.visitEpoch !== this.expansionState.visitEpoch) return false;
        if (gate.requireOpen !== false && !this.isOpen) return false;
        if (gate.windowEpoch !== undefined && gate.windowEpoch !== this.windowEpoch) return false;
        if (gate.mainSyncEpoch !== undefined && gate.mainSyncEpoch !== this.mainSyncEpoch) {
            return false;
        }
        if (gate.requireMainReady && this.mainResetState !== 'ready') return false;
        if (
            gate.mainResetBarrier !== undefined &&
            this.mainResetBarrier !== gate.mainResetBarrier
        ) {
            return false;
        }
        if (
            gate.bootstrapOwner !== undefined &&
            this.activeBootstrapOwner !== gate.bootstrapOwner
        ) {
            return false;
        }
        if (
            gate.jumpGeneration !== undefined &&
            this.activeJumpGeneration !== gate.jumpGeneration
        ) {
            return false;
        }
        if (
            gate.olderPageGeneration !== undefined &&
            this.activeOlderPageGeneration !== gate.olderPageGeneration
        ) {
            return false;
        }
        if (
            gate.newerPageGeneration !== undefined &&
            this.activeNewerPageGeneration !== gate.newerPageGeneration
        ) {
            return false;
        }
        if (gate.turnId !== undefined) {
            if (
                gate.processSyncEpoch !== undefined &&
                this.getProcessSyncEpoch(gate.turnId) !== gate.processSyncEpoch
            ) {
                return false;
            }
            if (
                gate.requireProcessReady &&
                (this.processResetStateByTurn.get(gate.turnId) ?? 'ready') !== 'ready'
            ) {
                return false;
            }
            if (
                gate.processResetBarrier !== undefined &&
                this.processResetBarrierByTurn.get(gate.turnId) !== gate.processResetBarrier
            ) {
                return false;
            }
            if (
                gate.expandGeneration !== undefined &&
                (this.expandGenerationByTurn.get(gate.turnId) ?? 0) !== gate.expandGeneration
            ) {
                return false;
            }
        }
        return true;
    }

    private enqueueMainCommit<T>(task: () => Promise<T>): Promise<T> {
        const run = this.mainCommitQueue.then(task, task);
        this.mainCommitQueue = run.catch(() => undefined);
        return run;
    }

    private enqueueProcessCommit<T>(turnId: string, task: () => Promise<T>): Promise<T> {
        const prev = this.processCommitQueueByTurn.get(turnId) ?? Promise.resolve();
        const run = prev.then(task, task);
        this.processCommitQueueByTurn.set(
            turnId,
            run.catch(() => undefined),
        );
        return run;
    }

    private alignSessionStateFromDurable(state: V2SessionCacheState): void {
        this.coverageRanges = state.mainCoverageRanges.map((r) => ({ ...r }));
        this.appliedChangeCursor = state.appliedChangeCursor;
        this.observedHighWatermark = maxDecimalSeq(
            this.observedHighWatermark,
            state.observedHighWatermark,
        );
        this.sessionWatermarkChangeSeq = maxDecimalSeq(
            this.sessionWatermarkChangeSeq,
            state.sessionWatermarkChangeSeq,
        );
        this.latestMainSeq = Math.max(this.latestMainSeq, state.latestMainSeq);
        if (state.oldestMainSeq > 0) {
            this.oldestMainSeq =
                this.oldestMainSeq === 0
                    ? state.oldestMainSeq
                    : Math.min(this.oldestMainSeq, state.oldestMainSeq);
        }
        this.totalReadable = Math.max(this.totalReadable, state.totalReadable);
        if (state.latestTurn) {
            this.latestTurn = deepCloneV2(state.latestTurn);
            if (isTerminalTurnStatus(state.latestTurn.status)) {
                this.decryptCache.markTurnTerminated(this.sessionId, state.latestTurn.turnId);
            }
        }
        this.hasInitializedMainCursor = state.hasInitializedMainCursor;
        this.needsMainCatchUp =
            state.needsMainCatchUp ||
            compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) > 0;
        this.mainResetState = state.resetState;
    }

    private alignTurnProcessStateFromDurable(state: V2TurnProcessCacheState): void {
        const turnId = state.turnId;
        this.processCoverageByTurn.set(
            turnId,
            state.coverageRanges.map((r) => ({ ...r })),
        );
        this.processPlacementsByTurn.set(turnId, deepCloneV2(state.placements));
        this.processAppliedCursorByTurn.set(turnId, state.appliedChangeCursor);
        this.processObservedWatermarkByTurn.set(
            turnId,
            maxDecimalSeq(
                this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                state.observedHighWatermark,
            ),
        );
        this.processLatestSeqByTurn.set(
            turnId,
            Math.max(this.processLatestSeqByTurn.get(turnId) ?? 0, state.latestProcessSeq),
        );
        if (state.oldestProcessSeq > 0) {
            this.processOldestSeqByTurn.set(turnId, state.oldestProcessSeq);
        }
        if (state.hasInitializedCursor) {
            this.processHasInitializedCursorByTurn.add(turnId);
        }
        const behind =
            state.needsCatchUp ||
            compareDecimalSeq(
                this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                state.appliedChangeCursor,
            ) > 0;
        if (behind) {
            this.needsProcessCatchUpByTurn.add(turnId);
        } else {
            this.needsProcessCatchUpByTurn.delete(turnId);
        }
        this.processResetStateByTurn.set(turnId, state.resetState);
    }

    /**
     * Diagnostic accessors for verifying active bootstrap & reset barrier buffers (T4 / T5).
     */
    getPendingBootstrapBufferLength(): number {
        return this.activeBootstrapOwner?.buffer?.length ?? 0;
    }

    getPendingResetBufferLength(stream: 'main' | 'process', turnId?: string): number {
        if (stream === 'main') {
            return this.mainResetBarrier?.bufferedEvents.length ?? 0;
        }
        if (!turnId) return 0;
        return this.processResetBarrierByTurn.get(turnId)?.bufferedEvents.length ?? 0;
    }

    // --- T2/T3 Cancellable Timer & Error Classification Helpers ---

    private clearMainResetPeerTimer(): void {
        if (this.mainResetPeerTimer !== null) {
            clearTimeout(this.mainResetPeerTimer);
            this.mainResetPeerTimer = null;
        }
    }

    private clearProcessResetPeerTimer(turnId?: string): void {
        if (turnId !== undefined) {
            const t = this.processResetPeerTimerByTurn.get(turnId);
            if (t !== undefined) {
                clearTimeout(t);
                this.processResetPeerTimerByTurn.delete(turnId);
            }
            return;
        }
        for (const t of this.processResetPeerTimerByTurn.values()) {
            clearTimeout(t);
        }
        this.processResetPeerTimerByTurn.clear();
    }

    private clearMainCatchUpRetryTimer(): void {
        if (this.mainCatchUpRetryTimer !== null) {
            clearTimeout(this.mainCatchUpRetryTimer);
            this.mainCatchUpRetryTimer = null;
        }
    }

    private clearProcessCatchUpRetryTimer(turnId?: string): void {
        if (turnId !== undefined) {
            const t = this.processCatchUpRetryTimerByTurn.get(turnId);
            if (t !== undefined) {
                clearTimeout(t);
                this.processCatchUpRetryTimerByTurn.delete(turnId);
            }
            return;
        }
        for (const t of this.processCatchUpRetryTimerByTurn.values()) {
            clearTimeout(t);
        }
        this.processCatchUpRetryTimerByTurn.clear();
    }

    private clearAllRecoveryTimers(): void {
        this.clearMainResetPeerTimer();
        this.clearProcessResetPeerTimer();
        this.clearMainCatchUpRetryTimer();
        this.clearProcessCatchUpRetryTimer();
    }

    private isRetryableCatchUpError(err: unknown): boolean {
        if (!err || typeof err !== 'object') return false;
        const record = err as {
            code?: unknown;
            httpStatus?: unknown;
            status?: unknown;
            name?: unknown;
            message?: unknown;
        };
        const code = typeof record.code === 'string' ? record.code.toLowerCase() : '';
        const httpStatus =
            typeof record.httpStatus === 'number'
                ? record.httpStatus
                : typeof record.status === 'number'
                  ? record.status
                  : null;
        const msg = typeof record.message === 'string' ? record.message.toLowerCase() : '';

        // Explicit non-retryable client/protocol errors stop immediately!
        if (
            httpStatus !== null &&
            httpStatus >= 400 &&
            httpStatus < 500 &&
            httpStatus !== 408 &&
            httpStatus !== 429
        ) {
            return false;
        }
        if (
            code === 'validation_error' ||
            code === 'idempotency_conflict' ||
            code === 'receipt_expired' ||
            code === 'terminal_turn_conflict' ||
            code === 'offline' ||
            record.name === 'WriteAttemptAbortedError'
        ) {
            return false;
        }
        // Transient 5xx / 429 / 408 / timeout / network errors are retryable with bounded backoff!
        if (
            httpStatus === 408 ||
            httpStatus === 429 ||
            (httpStatus !== null && httpStatus >= 500) ||
            code === 'http_503' ||
            code === 'timeout' ||
            code === 'network_error' ||
            record.name === 'SQLiteWriteTimeoutError' ||
            msg.includes('503') ||
            msg.includes('timeout') ||
            msg.includes('timed out') ||
            msg.includes('service unavailable') ||
            msg.includes('temporary')
        ) {
            return true;
        }
        return false;
    }

    private scheduleMainCatchUpRetry(
        limit: number,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): void {
        this.clearMainCatchUpRetryTimer();
        if (
            this.disposed ||
            !this.isOpen ||
            !this.isOnline ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch
        ) {
            return;
        }
        if (this.mainCatchUpRetryAttempt >= this.catchUpMaxRetries) {
            return;
        }
        const delayMs = Math.min(
            this.catchUpRetryMaxDelayMs,
            this.catchUpRetryBaseDelayMs * Math.pow(2, this.mainCatchUpRetryAttempt),
        );
        this.mainCatchUpRetryAttempt += 1;
        this.mainCatchUpRetryTimer = setTimeout(() => {
            this.mainCatchUpRetryTimer = null;
            if (
                this.disposed ||
                !this.isOpen ||
                !this.isOnline ||
                this.isEpochStale(capturedEpoch) ||
                this.expansionState.visitEpoch !== capturedVisitEpoch
            ) {
                return;
            }
            void this.catchUpMainChanges(limit).catch(() => {});
        }, delayMs);
    }

    private scheduleProcessCatchUpRetry(
        turnId: string,
        limit: number,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): void {
        this.clearProcessCatchUpRetryTimer(turnId);
        if (
            this.disposed ||
            !this.isOpen ||
            !this.isOnline ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch ||
            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
        ) {
            return;
        }
        const attempt = this.processCatchUpRetryAttemptByTurn.get(turnId) ?? 0;
        if (attempt >= this.catchUpMaxRetries) {
            return;
        }
        const delayMs = Math.min(
            this.catchUpRetryMaxDelayMs,
            this.catchUpRetryBaseDelayMs * Math.pow(2, attempt),
        );
        this.processCatchUpRetryAttemptByTurn.set(turnId, attempt + 1);
        const timer = setTimeout(() => {
            if (this.processCatchUpRetryTimerByTurn.get(turnId) === timer) {
                this.processCatchUpRetryTimerByTurn.delete(turnId);
            }
            if (
                this.disposed ||
                !this.isOpen ||
                !this.isOnline ||
                this.isEpochStale(capturedEpoch) ||
                this.expansionState.visitEpoch !== capturedVisitEpoch ||
                !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
            ) {
                return;
            }
            void this.catchUpProcessChanges(turnId, limit).catch(() => {});
        }, delayMs);
        this.processCatchUpRetryTimerByTurn.set(turnId, timer);
    }

    /**
     * T2-A / T2-B: Bounded peer-recovery watcher when THIS Store lost a reset CAS and observes
     * the winning peer still in `recovering`. Never leaves `recovering && barrier === null && idle`:
     * - When peer commits `ready` -> immediately reloads winning snapshot & resumes normal catch-up.
     * - When peer commits `recovery_failed` OR stalls past `resetPeerTakeoverTimeoutMs` -> safely
     *   takes over with a new CAS reset!
     */
    private scheduleMainPeerResetWatcher(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
        observedStateVersion: number,
        startedAtMs: number,
    ): void {
        this.clearMainResetPeerTimer();
        if (
            this.disposed ||
            !this.isOpen ||
            !this.isOnline ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch ||
            this.mainResetState === 'ready'
        ) {
            return;
        }
        this.mainResetPeerTimer = setTimeout(() => {
            this.mainResetPeerTimer = null;
            void (async () => {
                if (
                    this.disposed ||
                    !this.isOpen ||
                    !this.isOnline ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    this.mainResetState === 'ready'
                ) {
                    return;
                }
                const cur = await this.repository.getSessionState(this.accountKey, this.sessionId);
                if (
                    this.disposed ||
                    !this.isOpen ||
                    !this.isOnline ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch
                ) {
                    return;
                }
                if (!cur || cur.resetState === 'ready') {
                    const reloaded = await this.reloadMainFromWinningDurableState(
                        capturedEpoch,
                        capturedVisitEpoch,
                    );
                    if (
                        reloaded?.resetState === 'ready' &&
                        (this.getActivePendingMainWindowRecovery() !== null ||
                            compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) >
                                0)
                    ) {
                        void this.catchUpMainChanges().catch(() => {});
                    }
                    return;
                }
                if (cur.resetState === 'recovery_failed') {
                    this.alignSessionStateFromDurable(cur);
                    this.emit();
                    void this.catchUpMainChanges().catch(() => {});
                    return;
                }
                // Still `recovering`: if stateVersion advanced, peer made progress; else check takeover timeout!
                if (cur.stateVersion !== observedStateVersion) {
                    this.scheduleMainPeerResetWatcher(
                        capturedEpoch,
                        capturedVisitEpoch,
                        cur.stateVersion,
                        this.now(),
                    );
                    return;
                }
                if (this.now() - startedAtMs >= this.resetPeerTakeoverTimeoutMs) {
                    void this.catchUpMainChanges().catch(() => {});
                    return;
                }
                this.scheduleMainPeerResetWatcher(
                    capturedEpoch,
                    capturedVisitEpoch,
                    observedStateVersion,
                    startedAtMs,
                );
            })();
        }, this.resetPeerPollIntervalMs);
    }

    private scheduleProcessPeerResetWatcher(
        turnId: string,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
        observedStateVersion: number,
        startedAtMs: number,
    ): void {
        this.clearProcessResetPeerTimer(turnId);
        if (
            this.disposed ||
            !this.isOpen ||
            !this.isOnline ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch ||
            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId) ||
            (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready'
        ) {
            return;
        }
        const timer = setTimeout(() => {
            if (this.processResetPeerTimerByTurn.get(turnId) === timer) {
                this.processResetPeerTimerByTurn.delete(turnId);
            }
            void (async () => {
                if (
                    this.disposed ||
                    !this.isOpen ||
                    !this.isOnline ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    !getEffectiveExpandedTurnIds(this.expansionState).has(turnId) ||
                    (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready'
                ) {
                    return;
                }
                const cur = await this.repository.getTurnProcessState(
                    this.accountKey,
                    this.sessionId,
                    turnId,
                );
                if (
                    this.disposed ||
                    !this.isOpen ||
                    !this.isOnline ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch
                ) {
                    return;
                }
                if (!cur || cur.resetState === 'ready') {
                    await this.reloadTurnProcessFromWinningDurableState(
                        turnId,
                        capturedEpoch,
                        capturedVisitEpoch,
                    );
                    const obs = this.processObservedWatermarkByTurn.get(turnId) ?? '0';
                    const app = this.processAppliedCursorByTurn.get(turnId) ?? '0';
                    if (
                        (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready' &&
                        compareDecimalSeq(obs, app) > 0
                    ) {
                        void this.catchUpProcessChanges(turnId).catch(() => {});
                    }
                    return;
                }
                if (cur.resetState === 'recovery_failed') {
                    this.alignTurnProcessStateFromDurable(cur);
                    this.emit();
                    void this.catchUpProcessChanges(turnId).catch(() => {});
                    return;
                }
                if (cur.stateVersion !== observedStateVersion) {
                    this.scheduleProcessPeerResetWatcher(
                        turnId,
                        capturedEpoch,
                        capturedVisitEpoch,
                        cur.stateVersion,
                        this.now(),
                    );
                    return;
                }
                if (this.now() - startedAtMs >= this.resetPeerTakeoverTimeoutMs) {
                    void this.catchUpProcessChanges(turnId).catch(() => {});
                    return;
                }
                this.scheduleProcessPeerResetWatcher(
                    turnId,
                    capturedEpoch,
                    capturedVisitEpoch,
                    observedStateVersion,
                    startedAtMs,
                );
            })();
        }, this.resetPeerPollIntervalMs);
        this.processResetPeerTimerByTurn.set(turnId, timer);
    }

    /**
     * P1-1: Error recording & generation-guarded stale-error clearing helpers.
     */
    private recordMainError(message: string, fromCatchUp = false): void {
        this.mainErrorGeneration += 1;
        this.lastError = message;
        if (fromCatchUp) {
            this.lastMainCatchUpErrorGen = this.mainErrorGeneration;
        }
    }

    private clearStaleMainCatchUpErrorIfConverged(): boolean {
        if (
            this.lastMainCatchUpErrorGen !== null &&
            this.lastMainCatchUpErrorGen === this.mainErrorGeneration &&
            this.mainResetState === 'ready' &&
            !this.needsMainCatchUp &&
            this.pendingMainWindowRecovery === null
        ) {
            this.lastError = null;
            this.lastMainCatchUpErrorGen = null;
            return true;
        }
        return false;
    }

    private recordProcessError(turnId: string, message: string, fromCatchUp = false): void {
        const nextGen = (this.processErrorGenerationByTurn.get(turnId) ?? 0) + 1;
        this.processErrorGenerationByTurn.set(turnId, nextGen);
        this.processErrorsByTurn.set(turnId, message);
        if (fromCatchUp) {
            this.lastProcessCatchUpErrorGenByTurn.set(turnId, nextGen);
        }
    }

    private clearStaleProcessCatchUpErrorIfConverged(turnId: string): boolean {
        const errGen = this.lastProcessCatchUpErrorGenByTurn.get(turnId);
        if (
            errGen !== undefined &&
            errGen === this.processErrorGenerationByTurn.get(turnId) &&
            (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready' &&
            !this.needsProcessCatchUpByTurn.has(turnId) &&
            !this.pendingProcessWindowRecoveryByTurn.has(turnId)
        ) {
            this.processErrorsByTurn.set(turnId, null);
            this.lastProcessCatchUpErrorGenByTurn.delete(turnId);
            return true;
        }
        return false;
    }

    private getActivePendingMainWindowRecovery(): PendingMainWindowRecovery | null {
        const pending = this.pendingMainWindowRecovery;
        if (!pending) return null;
        if (
            pending.cacheEpoch !== this.cacheEpoch ||
            pending.visitEpoch !== this.expansionState.visitEpoch ||
            pending.windowEpoch !== this.windowEpoch
        ) {
            this.pendingMainWindowRecovery = null;
            return null;
        }
        return pending;
    }

    private getActivePendingProcessWindowRecovery(
        turnId: string,
    ): PendingProcessWindowRecovery | null {
        const pending = this.pendingProcessWindowRecoveryByTurn.get(turnId);
        if (!pending) return null;
        if (
            pending.cacheEpoch !== this.cacheEpoch ||
            pending.visitEpoch !== this.expansionState.visitEpoch ||
            pending.expandGeneration !== (this.expandGenerationByTurn.get(turnId) ?? 0) ||
            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
        ) {
            this.pendingProcessWindowRecoveryByTurn.delete(turnId);
            return null;
        }
        return pending;
    }

    /**
     * T1-A / T1-B / U1 / U2: Pure-candidate cross-instance refresh for L2 main window.
     * - Performs ZERO mutations to Store state before ALL async Repository reads settle!
     * - Strictly re-checks `gate` (`cacheEpoch/visitEpoch/windowEpoch/mainSyncEpoch/isOpen/resetState`)
     *   AFTER every `await`; stale reads return `{ status: 'aborted' }` without touching any state!
     * - Preserves `pendingMainWindowRecovery` across transient 503 retries so an empty L2 awaiting
     *   window recovery can NEVER be mistaken for `verified` (U1)!
     */
    private async refreshMainL2WindowFromRepository(
        durableState: V2SessionCacheState,
        gate: RequestOwnershipGate,
    ): Promise<MainL2RefreshResult> {
        if (!this.isOwnershipValid(gate)) {
            return { status: 'aborted' };
        }
        const durableCursor = durableState.appliedChangeCursor;

        // U1: If an active pending window recovery exists for this generation, NEVER treat an empty L2 as verified!
        const activePending = this.getActivePendingMainWindowRecovery();
        if (activePending !== null) {
            activePending.targetDurableCursor = maxDecimalSeq(
                activePending.targetDurableCursor,
                durableCursor,
            );
            this.needsMainCatchUp = true;
            return {
                status: 'missing_coverage',
                mode: activePending.mode,
                anchorSeq: activePending.anchorSeq,
                durableCursor,
            };
        }

        const isFollowing =
            this.readingState.mode === 'Following' && this.readingState.followLatest;
        const snapshotRows = this.l2MainRows;
        const currentLastSeq =
            snapshotRows.length > 0 ? snapshotRows[snapshotRows.length - 1].mainSeq : 0;
        const latestDurableRange =
            durableState.mainCoverageRanges.length > 0
                ? durableState.mainCoverageRanges[durableState.mainCoverageRanges.length - 1]
                : null;
        const durableCoveredTailSeq = latestDurableRange?.coveredToSeq ?? 0;
        const authoritativeLatestSeq = Math.max(this.latestMainSeq, durableState.latestMainSeq);

        // T1-B / W1: `Following` & authoritative latest moved ahead of current L2 tail.
        // ONLY accept local DB as `tail_advanced` if durable Coverage ACTUALLY covers `authoritativeLatestSeq`
        // (NEVER mistake a peer's historical island `[1..10]` for the server's real tail `51`!).
        if (isFollowing && authoritativeLatestSeq > currentLastSeq) {
            if (durableCoveredTailSeq >= authoritativeLatestSeq) {
                const desiredCount = Math.min(
                    this.l2MaxRows,
                    Math.max(
                        this.pageSize,
                        snapshotRows.length + (authoritativeLatestSeq - currentLastSeq),
                    ),
                );
                const localLatest = await this.repository.getLatestMainRows(
                    this.accountKey,
                    this.sessionId,
                    desiredCount,
                );
                // U2: Strictly re-verify full ownership gate AFTER await BEFORE mutating ANY Store state!
                if (!this.isOwnershipValid(gate)) {
                    return { status: 'aborted' };
                }
                if (
                    localLatest.rows.length > 0 &&
                    localLatest.rows[localLatest.rows.length - 1].mainSeq >= authoritativeLatestSeq
                ) {
                    const candidateRows = localLatest.rows.map(deepCloneV2);
                    this.l2MainRows = candidateRows;
                    for (const row of candidateRows) {
                        this.knownMainIdsInL1.add(row.id);
                        this.handleTerminalTurnEphemeralClosure(row);
                    }
                    const tail = candidateRows[candidateRows.length - 1];
                    this.pinnedVisibleRange = { topSeq: tail.mainSeq, bottomSeq: tail.mainSeq };
                    this.pendingMainWindowRecovery = null;
                    this.mainProjectionAppliedCursor = maxDecimalSeq(
                        this.mainProjectionAppliedCursor,
                        durableCursor,
                    );
                    return { status: 'tail_advanced', durableCursor };
                }
            }
            this.l2MainRows = [];
            this.needsMainCatchUp = true;
            this.pendingMainWindowRecovery = {
                mode: 'latest',
                anchorSeq: authoritativeLatestSeq,
                targetDurableCursor: durableCursor,
                cacheEpoch: gate.cacheEpoch,
                visitEpoch: gate.visitEpoch,
                windowEpoch: gate.windowEpoch ?? this.windowEpoch,
            };
            return {
                status: 'missing_coverage',
                mode: 'latest',
                anchorSeq: authoritativeLatestSeq,
                durableCursor,
            };
        }

        if (snapshotRows.length === 0) {
            this.mainProjectionAppliedCursor = maxDecimalSeq(
                this.mainProjectionAppliedCursor,
                durableCursor,
            );
            return { status: 'verified', durableCursor };
        }

        // T1-A: Verify ENTIRE current L2 span `[fromSeq..toSeq]` is covered in durable Coverage AND DB rows!
        const fromSeq = snapshotRows[0].mainSeq;
        const toSeq = snapshotRows[snapshotRows.length - 1].mainSeq;
        const anchorSeq =
            this.readingState.anchorMainSeq > 0 ? this.readingState.anchorMainSeq : fromSeq;
        const recoverMode: 'around_seq' | 'latest' = isFollowing ? 'latest' : 'around_seq';
        const covering = findCoveringRange(durableState.mainCoverageRanges, fromSeq);
        const spanCovered =
            covering !== null && covering.coveredFromSeq <= fromSeq && covering.coveredToSeq >= toSeq;

        if (!spanCovered) {
            this.l2MainRows = [];
            this.needsMainCatchUp = true;
            this.pendingMainWindowRecovery = {
                mode: recoverMode,
                anchorSeq,
                targetDurableCursor: durableCursor,
                cacheEpoch: gate.cacheEpoch,
                visitEpoch: gate.visitEpoch,
                windowEpoch: gate.windowEpoch ?? this.windowEpoch,
            };
            return { status: 'missing_coverage', mode: recoverMode, anchorSeq, durableCursor };
        }

        const freshRows = await this.repository.getMainRowsInRange(
            this.accountKey,
            this.sessionId,
            fromSeq,
            toSeq,
        );
        // U2: Strictly re-verify full ownership gate AFTER await BEFORE mutating ANY Store state!
        if (!this.isOwnershipValid(gate)) {
            return { status: 'aborted' };
        }

        const freshById = new Map<string, SessionMainMessageV2>();
        for (const r of freshRows) {
            freshById.set(r.id, r);
        }

        // Construct pure candidate list first; if ANY row is missing from durable DB, evict & record intent!
        const candidateRows: SessionMainMessageV2[] = [];
        const updatedRows: SessionMainMessageV2[] = [];
        for (const existing of this.l2MainRows) {
            const fresh = freshById.get(existing.id);
            if (!fresh) {
                this.l2MainRows = [];
                this.needsMainCatchUp = true;
                this.pendingMainWindowRecovery = {
                    mode: recoverMode,
                    anchorSeq,
                    targetDurableCursor: durableCursor,
                    cacheEpoch: gate.cacheEpoch,
                    visitEpoch: gate.visitEpoch,
                    windowEpoch: gate.windowEpoch ?? this.windowEpoch,
                };
                return { status: 'missing_coverage', mode: recoverMode, anchorSeq, durableCursor };
            }
            if (
                fresh.rowRevision > existing.rowRevision ||
                (fresh.rowRevision === existing.rowRevision &&
                    compareDecimalSeq(fresh.changeSeq, existing.changeSeq) > 0)
            ) {
                const cloned = deepCloneV2(fresh);
                updatedRows.push(cloned);
                candidateRows.push(cloned);
            } else {
                candidateRows.push(existing);
            }
        }

        // Atomic publish after passing post-await gate check!
        this.l2MainRows = candidateRows;
        for (const r of updatedRows) {
            this.knownMainIdsInL1.add(r.id);
            this.handleTerminalTurnEphemeralClosure(r);
        }
        this.pendingMainWindowRecovery = null;
        this.mainProjectionAppliedCursor = maxDecimalSeq(
            this.mainProjectionAppliedCursor,
            durableCursor,
        );
        return { status: 'verified', durableCursor };
    }

    /**
     * T1-C / U1 / U2: Pure-candidate cross-instance refresh for a turn's process L2 window.
     * - Performs ZERO mutations before ALL async Repository reads finish!
     * - Strictly re-checks `gate` AND `expandedTurnIds.has(turnId)` AFTER every `await`!
     * - Preserves `pendingProcessWindowRecoveryByTurn` across 503 retries so an empty window
     *   awaiting recovery is NEVER misclassified as `verified` (U1)!
     */
    private async refreshTurnProcessL2FromRepository(
        turnId: string,
        durableState: V2TurnProcessCacheState,
        gate: RequestOwnershipGate,
    ): Promise<ProcessL2RefreshResult> {
        if (
            !this.isOwnershipValid(gate) ||
            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
        ) {
            return { status: 'aborted' };
        }
        const durableCursor = durableState.appliedChangeCursor;

        // U1: Active pending process window recovery MUST NOT return `verified` even if map is empty!
        const activePending = this.getActivePendingProcessWindowRecovery(turnId);
        if (activePending !== null) {
            activePending.targetDurableCursor = maxDecimalSeq(
                activePending.targetDurableCursor,
                durableCursor,
            );
            this.needsProcessCatchUpByTurn.add(turnId);
            return {
                status: 'missing_coverage',
                mode: 'latest',
                anchorProcessSeq: activePending.anchorProcessSeq,
                durableCursor,
            };
        }

        const turnMap = this.processByTurn.get(turnId);
        if (!turnMap || turnMap.size === 0) {
            this.processProjectionCursorByTurn.set(
                turnId,
                maxDecimalSeq(this.processProjectionCursorByTurn.get(turnId) ?? '0', durableCursor),
            );
            return { status: 'verified', durableCursor };
        }

        const sorted = [...turnMap.values()].sort((a, b) => a.processSeq - b.processSeq);
        const fromSeq = sorted[0].processSeq;
        const toSeq = sorted[sorted.length - 1].processSeq;

        const covering = durableState.coverageRanges.find(
            (r) => r.coveredFromProcessSeq <= fromSeq && r.coveredToProcessSeq >= toSeq,
        );
        if (!covering) {
            this.processByTurn.delete(turnId);
            this.needsProcessCatchUpByTurn.add(turnId);
            this.pendingProcessWindowRecoveryByTurn.set(turnId, {
                turnId,
                mode: 'latest',
                anchorProcessSeq: fromSeq,
                targetDurableCursor: durableCursor,
                cacheEpoch: gate.cacheEpoch,
                visitEpoch: gate.visitEpoch,
                expandGeneration: gate.expandGeneration ?? (this.expandGenerationByTurn.get(turnId) ?? 0),
            });
            return {
                status: 'missing_coverage',
                mode: 'latest',
                anchorProcessSeq: fromSeq,
                durableCursor,
            };
        }

        const freshRows = await this.repository.getProcessRows(
            this.accountKey,
            this.sessionId,
            turnId,
            { fromProcessSeq: fromSeq, toProcessSeq: toSeq },
        );
        // U2: Strictly re-verify gate & expansion state AFTER await!
        if (
            !this.isOwnershipValid(gate) ||
            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
        ) {
            return { status: 'aborted' };
        }

        const freshById = new Map<string, SessionProcessMessageV2>();
        for (const r of freshRows) {
            freshById.set(r.id, r);
        }

        // Build candidate map purely without mutating `this.processByTurn` yet!
        const candidateMap = new Map<string, SessionProcessMessageV2>();
        for (const existing of sorted) {
            const fresh = freshById.get(existing.id);
            if (!fresh) {
                this.processByTurn.delete(turnId);
                this.needsProcessCatchUpByTurn.add(turnId);
                this.pendingProcessWindowRecoveryByTurn.set(turnId, {
                    turnId,
                    mode: 'latest',
                    anchorProcessSeq: fromSeq,
                    targetDurableCursor: durableCursor,
                    cacheEpoch: gate.cacheEpoch,
                    visitEpoch: gate.visitEpoch,
                    expandGeneration:
                        gate.expandGeneration ?? (this.expandGenerationByTurn.get(turnId) ?? 0),
                });
                return {
                    status: 'missing_coverage',
                    mode: 'latest',
                    anchorProcessSeq: fromSeq,
                    durableCursor,
                };
            }
            if (
                fresh.rowRevision > existing.rowRevision ||
                (fresh.rowRevision === existing.rowRevision &&
                    compareDecimalSeq(fresh.changeSeq, existing.changeSeq) > 0)
            ) {
                candidateMap.set(fresh.id, deepCloneV2(fresh));
            } else {
                candidateMap.set(existing.id, existing);
            }
        }

        // Check if peer appended newer contiguous tail rows in DB while we were at previous tail
        const prevLatest = this.processLatestSeqByTurn.get(turnId) ?? toSeq;
        if (toSeq >= prevLatest && durableState.latestProcessSeq > toSeq) {
            const tailCovering = durableState.coverageRanges.find(
                (r) =>
                    r.coveredFromProcessSeq <= durableState.latestProcessSeq &&
                    r.coveredToProcessSeq >= durableState.latestProcessSeq,
            );
            if (tailCovering && this.repository.getProcessRowsWindow) {
                const win = await this.repository.getProcessRowsWindow(
                    this.accountKey,
                    this.sessionId,
                    turnId,
                    { mode: 'latest', limit: this.processL2MaxRowsPerTurn },
                );
                // U2: Re-verify gate AFTER second await BEFORE publishing!
                if (
                    !this.isOwnershipValid(gate) ||
                    !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
                ) {
                    return { status: 'aborted' };
                }
                if (win.rows.length > 0) {
                    const tailMap = new Map<string, SessionProcessMessageV2>();
                    for (const r of win.rows) tailMap.set(r.id, deepCloneV2(r));
                    this.processByTurn.set(turnId, tailMap);
                    this.enforceProcessL2Budgets(turnId, 'newer');
                    this.pendingProcessWindowRecoveryByTurn.delete(turnId);
                    this.processProjectionCursorByTurn.set(
                        turnId,
                        maxDecimalSeq(
                            this.processProjectionCursorByTurn.get(turnId) ?? '0',
                            durableCursor,
                        ),
                    );
                    return { status: 'tail_advanced', durableCursor };
                }
            }
        }

        // Atomic publish after all post-await gate checks succeeded!
        this.processByTurn.set(turnId, candidateMap);
        this.pendingProcessWindowRecoveryByTurn.delete(turnId);
        this.processProjectionCursorByTurn.set(
            turnId,
            maxDecimalSeq(this.processProjectionCursorByTurn.get(turnId) ?? '0', durableCursor),
        );
        return { status: 'verified', durableCursor };
    }

    /**
     * S1-A / T2-A / T2-B / U2 / U3 / V3: Unified 3-state CAS-conflict handler for main stream:
     * - Strictly re-checks full ownership gate (`cacheEpoch/visitEpoch/mainSyncEpoch/barrier`) after every async DB read!
     * - `ready` + `Following`: loads winning latest snapshot, clears peer timer & pending recovery.
     * - `ready` + `ReadingHistory | RestoringFrozen` (V3): preserves original `anchorMainSeq`! Loads `around_seq`
     *   from winning DB if covered; otherwise evicts unverified rows and arms `pendingMainWindowRecovery`
     *   (`around_seq`) WITHOUT advancing `mainProjectionAppliedCursor` until the recovery page commits!
     * - `recovering`: arms bounded peer watcher & timeout takeover (T2).
     * - `recovery_failed`: immediately schedules bounded cancellable CAS takeover retry (U3)!
     */
    private async reloadMainFromWinningDurableState(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
        losingBarrier?: MainResetBarrier,
    ): Promise<V2SessionCacheState | null> {
        const capturedMainSyncEpoch = losingBarrier ? losingBarrier.syncEpoch : this.mainSyncEpoch;
        const gate = this.createGate({
            cacheEpoch: capturedEpoch,
            visitEpoch: capturedVisitEpoch,
            mainSyncEpoch: capturedMainSyncEpoch,
            ...(losingBarrier ? { mainResetBarrier: losingBarrier } : {}),
            requireOpen: true,
        });

        const winningState = await this.repository.getSessionState(
            this.accountKey,
            this.sessionId,
        );
        // U2 / V3: Strictly verify ownership AFTER await BEFORE modifying ANY state!
        if (!this.isOwnershipValid(gate)) {
            return null;
        }

        if (!winningState) {
            if (losingBarrier && this.mainResetBarrier === losingBarrier) {
                this.mainResetBarrier = null;
            }
            this.emit();
            return null;
        }

        if (winningState.resetState === 'ready') {
            const isHistoryMode =
                (this.readingState.mode === 'ReadingHistory' ||
                    this.readingState.mode === 'RestoringFrozen') &&
                this.readingState.anchorMainSeq > 0;

            if (!isHistoryMode) {
                // W1: `Following` MUST verify winning durable window actually covers authoritative
                // server tail `targetLatestSeq` (NEVER jump to a peer's historical island `[1..10]`!).
                const targetLatestSeq = Math.max(this.latestMainSeq, winningState.latestMainSeq);
                const latestCoveredInDb =
                    targetLatestSeq === 0 ||
                    findCoveringRange(winningState.mainCoverageRanges, targetLatestSeq) !== null;
                let latestRows: SessionMainMessageV2[] | null = null;
                if (latestCoveredInDb) {
                    const localLatest = await this.repository.getLatestMainRows(
                        this.accountKey,
                        this.sessionId,
                        this.pageSize,
                    );
                    if (!this.isOwnershipValid(gate)) {
                        return null;
                    }
                    if (
                        targetLatestSeq === 0 ||
                        (localLatest.rows.length > 0 &&
                            localLatest.rows[localLatest.rows.length - 1].mainSeq >=
                                targetLatestSeq)
                    ) {
                        latestRows = localLatest.rows.map(deepCloneV2);
                    }
                }

                if (losingBarrier && this.mainResetBarrier === losingBarrier) {
                    this.mainResetBarrier = null;
                }
                this.alignSessionStateFromDurable(winningState);
                this.clearMainResetPeerTimer();

                if (latestRows !== null) {
                    this.pendingMainWindowRecovery = null;
                    this.l2MainRows = latestRows;
                    this.knownMainIdsInL1 = new Set(this.l2MainRows.map((r) => r.id));
                    for (const row of this.l2MainRows) {
                        this.handleTerminalTurnEphemeralClosure(row);
                    }
                    if (this.l2MainRows.length > 0) {
                        const tail = this.l2MainRows[this.l2MainRows.length - 1];
                        this.pinnedVisibleRange = { topSeq: tail.mainSeq, bottomSeq: tail.mainSeq };
                    }
                    this.mainProjectionAppliedCursor = winningState.appliedChangeCursor;
                    this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);
                    this.syncReadingStateAfterBackgroundUpdate();
                    this.clearStaleMainCatchUpErrorIfConverged();
                } else {
                    // Winning cache only holds a historical island (does NOT cover `targetLatestSeq`) ->
                    // evict unverified rows, DO NOT advance `mainProjectionAppliedCursor`, and arm
                    // `pendingMainWindowRecovery({ mode: 'latest' })` to auto-fetch real server tail!
                    this.l2MainRows = [];
                    this.knownMainIdsInL1.clear();
                    this.pendingMainWindowRecovery = {
                        mode: 'latest',
                        anchorSeq: targetLatestSeq,
                        targetDurableCursor: winningState.appliedChangeCursor,
                        cacheEpoch: capturedEpoch,
                        visitEpoch: capturedVisitEpoch,
                        windowEpoch: this.windowEpoch,
                    };
                    this.needsMainCatchUp = true;
                    this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);
                    this.syncReadingStateAfterBackgroundUpdate();
                }
            } else {
                // V3: Preserve `ReadingHistory / RestoringFrozen` anchorMainSeq!
                const targetAnchorSeq = this.readingState.anchorMainSeq;
                const covering = findCoveringRange(
                    winningState.mainCoverageRanges,
                    targetAnchorSeq,
                );
                let coveredRows: SessionMainMessageV2[] | null = null;
                if (covering !== null) {
                    const localAround = await this.repository.getMainRowsAroundSeq(
                        this.accountKey,
                        this.sessionId,
                        targetAnchorSeq,
                        this.pageSize,
                    );
                    if (!this.isOwnershipValid(gate)) {
                        return null;
                    }
                    if (
                        localAround.coverageRange !== null &&
                        localAround.rows.length > 0 &&
                        localAround.rows[0].mainSeq <= targetAnchorSeq &&
                        localAround.rows[localAround.rows.length - 1].mainSeq >= targetAnchorSeq
                    ) {
                        coveredRows = localAround.rows.map(deepCloneV2);
                    }
                }

                if (losingBarrier && this.mainResetBarrier === losingBarrier) {
                    this.mainResetBarrier = null;
                }
                this.alignSessionStateFromDurable(winningState);
                this.clearMainResetPeerTimer();

                if (coveredRows !== null) {
                    this.pendingMainWindowRecovery = null;
                    this.l2MainRows = coveredRows;
                    this.knownMainIdsInL1 = new Set(this.l2MainRows.map((r) => r.id));
                    for (const row of this.l2MainRows) {
                        this.handleTerminalTurnEphemeralClosure(row);
                    }
                    this.mainProjectionAppliedCursor = winningState.appliedChangeCursor;
                    this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);
                    this.syncReadingStateAfterBackgroundUpdate();
                    this.clearStaleMainCatchUpErrorIfConverged();
                } else {
                    // Winning cache does NOT cover our reading anchor -> evict unverified old rows,
                    // keep `ReadingHistory / RestoringFrozen` + `anchorMainSeq`, DO NOT advance
                    // `mainProjectionAppliedCursor`, and arm `pendingMainWindowRecovery` (`around_seq`)!
                    this.l2MainRows = [];
                    this.knownMainIdsInL1.clear();
                    this.pendingMainWindowRecovery = {
                        mode: 'around_seq',
                        anchorSeq: targetAnchorSeq,
                        targetDurableCursor: winningState.appliedChangeCursor,
                        cacheEpoch: capturedEpoch,
                        visitEpoch: capturedVisitEpoch,
                        windowEpoch: this.windowEpoch,
                    };
                    this.needsMainCatchUp = true;
                    this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);
                    this.syncReadingStateAfterBackgroundUpdate();
                }
            }
        } else {
            if (losingBarrier && this.mainResetBarrier === losingBarrier) {
                this.mainResetBarrier = null;
            }
            this.alignSessionStateFromDurable(winningState);
            this.l2MainRows = [];
            this.knownMainIdsInL1.clear();
            if (winningState.resetState === 'recovering') {
                // T2-A / T2-B: NEVER stay stuck in `recovering` with no recovery owner!
                this.scheduleMainPeerResetWatcher(
                    capturedEpoch,
                    capturedVisitEpoch,
                    winningState.stateVersion,
                    this.now(),
                );
            } else if (winningState.resetState === 'recovery_failed') {
                // U3-A: Winning peer wrote `recovery_failed` (and may have exited) ->
                // immediately schedule bounded cancellable CAS takeover retry!
                this.clearMainResetPeerTimer();
                this.needsMainCatchUp = true;
                if (this.isOnline) {
                    this.scheduleMainCatchUpRetry(
                        this.pageSize,
                        capturedEpoch,
                        capturedVisitEpoch,
                    );
                }
            }
        }
        this.emit();
        return winningState;
    }

    private async reloadTurnProcessFromWinningDurableState(
        turnId: string,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
        losingBarrier?: ProcessResetBarrier,
    ): Promise<V2TurnProcessCacheState | null> {
        // V2: Capture full process gate including `processSyncEpoch`, `expandGeneration`, and barrier ownership!
        const capturedProcessSyncEpoch = losingBarrier
            ? losingBarrier.syncEpoch
            : this.getProcessSyncEpoch(turnId);
        const capturedExpandGen = this.expandGenerationByTurn.get(turnId) ?? 0;
        const gate = this.createGate({
            cacheEpoch: capturedEpoch,
            visitEpoch: capturedVisitEpoch,
            turnId,
            processSyncEpoch: capturedProcessSyncEpoch,
            expandGeneration: capturedExpandGen,
            ...(losingBarrier ? { processResetBarrier: losingBarrier } : {}),
            requireOpen: true,
        });

        const [winningState, localWindow] = await Promise.all([
            this.repository.getTurnProcessState(this.accountKey, this.sessionId, turnId),
            this.repository.getProcessRowsWindow
                ? this.repository.getProcessRowsWindow(this.accountKey, this.sessionId, turnId, {
                      mode: 'latest',
                      limit: this.processL2MaxRowsPerTurn,
                  })
                : this.repository
                      .getProcessRows(this.accountKey, this.sessionId, turnId)
                      .then((rows) => ({
                          rows: rows.slice(
                              Math.max(0, rows.length - this.processL2MaxRowsPerTurn),
                          ),
                          hasMoreOlderInCache: rows.length > this.processL2MaxRowsPerTurn,
                          hasMoreNewerInCache: false,
                      })),
        ]);
        // U2 / V2: Strictly verify full process gate & expansion AFTER await BEFORE modifying ANY state!
        if (!this.isOwnershipValid(gate) || !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)) {
            return null;
        }
        if (losingBarrier && this.processResetBarrierByTurn.get(turnId) === losingBarrier) {
            this.processResetBarrierByTurn.delete(turnId);
        }
        if (winningState) {
            this.alignTurnProcessStateFromDurable(winningState);
            if (winningState.resetState === 'ready') {
                this.clearProcessResetPeerTimer(turnId);
                this.pendingProcessWindowRecoveryByTurn.delete(turnId);
                const map = new Map<string, SessionProcessMessageV2>();
                for (const row of localWindow.rows) {
                    map.set(row.id, deepCloneV2(row));
                }
                this.processByTurn.set(turnId, map);
                this.processProjectionCursorByTurn.set(turnId, winningState.appliedChangeCursor);
                this.enforceProcessL2Budgets(turnId);
                this.clearStaleProcessCatchUpErrorIfConverged(turnId);
            } else {
                this.processByTurn.delete(turnId);
                if (winningState.resetState === 'recovering') {
                    this.scheduleProcessPeerResetWatcher(
                        turnId,
                        capturedEpoch,
                        capturedVisitEpoch,
                        winningState.stateVersion,
                        this.now(),
                    );
                } else if (winningState.resetState === 'recovery_failed') {
                    // U3-B: Winning peer wrote `recovery_failed` -> schedule bounded cancellable takeover!
                    this.clearProcessResetPeerTimer(turnId);
                    this.needsProcessCatchUpByTurn.add(turnId);
                    if (this.isOnline) {
                        this.scheduleProcessCatchUpRetry(
                            turnId,
                            this.processPageSize,
                            capturedEpoch,
                            capturedVisitEpoch,
                        );
                    }
                }
            }
        }
        this.emit();
        return winningState;
    }

    // ========================================================================
    // Reactive Subscription API (`useSyncExternalStore` compatible)
    // ========================================================================

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    getSnapshot = (): ChatListV2Snapshot => {
        if (!this.cachedSnapshot) {
            this.cachedSnapshot = this.buildSnapshot();
        }
        return this.cachedSnapshot;
    };

    private emit(): void {
        this.cachedSnapshot = null;
        for (const listener of [...this.listeners]) {
            try {
                listener();
            } catch {
                // UI listener exceptions must not corrupt store invariants.
            }
        }
    }

    private buildSnapshot(): ChatListV2Snapshot {
        const expandedSet = getEffectiveExpandedTurnIds(this.expansionState);
        const l2FromSeq = this.l2MainRows.length > 0 ? this.l2MainRows[0].mainSeq : 0;
        const l2ToSeq =
            this.l2MainRows.length > 0
                ? this.l2MainRows[this.l2MainRows.length - 1].mainSeq
                : 0;

        const hasMoreOlder =
            l2FromSeq > 0 &&
            (this.oldestMainSeq > 0 ? l2FromSeq > this.oldestMainSeq : l2FromSeq > 1);
        const hasMoreNewer = l2ToSeq > 0 && l2ToSeq < this.latestMainSeq;
        const coversLatest = this.latestMainSeq === 0 || (l2ToSeq > 0 && l2ToSeq >= this.latestMainSeq);

        const coveringRange =
            l2FromSeq > 0 ? findCoveringRange(this.coverageRanges, l2FromSeq) : null;

        const processByTurnData = new Map<string, TurnProcessWindowData>();
        for (const turnId of expandedSet) {
            const rowMap = this.processByTurn.get(turnId);
            if (!rowMap || rowMap.size === 0) continue;
            processByTurnData.set(turnId, {
                rows: [...rowMap.values()],
                placements: this.processPlacementsByTurn.get(turnId),
            });
        }

        const projected = projectTimeline({
            sessionId: this.sessionId,
            mainRows: this.l2MainRows,
            expandedTurnIds: expandedSet,
            processByTurn: processByTurnData,
            hasMoreNewerMain: hasMoreNewer,
            hasMoreOlderMain: hasMoreOlder,
            knownMainIdsInL1: this.knownMainIdsInL1,
            l2CoverageRange: coveringRange,
        });

        // P0-3: NEVER mask unreadBelowCount to 0 unless truly Following at the authoritative tail!
        const trulyFollowingAtTail =
            this.readingState.mode === 'Following' &&
            this.readingState.followLatest &&
            !hasMoreNewer &&
            coversLatest;

        const unreadBelowCount = trulyFollowingAtTail
            ? 0
            : computeUnreadBelowCount(
                  this.totalReadable,
                  this.readingState.bottomVisibleBoundary.readableThrough,
              );

        const processSubscriptionStates: Record<string, V2ProcessSubscriptionState> = {};
        const processErrorsByTurn: Record<string, string | null> = {};
        const processHasMoreOlderByTurn: Record<string, boolean> = {};
        const processHasMoreNewerByTurn: Record<string, boolean> = {};
        const processResetStatesByTurn: Record<string, V2ResetState> = {};

        const allTurnIds = new Set<string>([
            ...this.processOwnerByTurn.keys(),
            ...this.processByTurn.keys(),
            ...this.processErrorsByTurn.keys(),
            ...this.processResetStateByTurn.keys(),
        ]);
        for (const turnId of allTurnIds) {
            processSubscriptionStates[turnId] =
                this.processOwnerByTurn.get(turnId)?.state ?? 'idle';
            processErrorsByTurn[turnId] = this.processErrorsByTurn.get(turnId) ?? null;
            processResetStatesByTurn[turnId] = this.processResetStateByTurn.get(turnId) ?? 'ready';
            const rows = this.getSortedProcessRowsForTurn(turnId);
            const firstSeq = rows.length > 0 ? rows[0].processSeq : 0;
            const lastSeq = rows.length > 0 ? rows[rows.length - 1].processSeq : 0;
            const oldestSeq = this.processOldestSeqByTurn.get(turnId) ?? (firstSeq > 0 ? 1 : 0);
            const latestSeq = this.processLatestSeqByTurn.get(turnId) ?? lastSeq;
            processHasMoreOlderByTurn[turnId] = firstSeq > 0 && firstSeq > oldestSeq;
            processHasMoreNewerByTurn[turnId] = lastSeq > 0 && lastSeq < latestSeq;
        }

        return {
            accountKey: this.accountKey,
            sessionId: this.sessionId,
            cacheEpoch: this.cacheEpoch,
            windowEpoch: this.windowEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            isOpen: this.isOpen,
            isOnline: this.isOnline,
            resetState: this.mainResetState,
            needsMainCatchUp: this.needsMainCatchUp,
            needsRebuildAfterClear: this.needsRebuildAfterClear,

            items: projected.items,
            l2WindowBounds: { fromSeq: l2FromSeq, toSeq: l2ToSeq },
            l2MainRowCount: this.l2MainRows.length,
            hasMoreOlder,
            hasMoreNewer,
            isLoadingInitial: this.isLoadingInitial,
            isLoadingOlder: this.isLoadingOlder,
            isLoadingNewer: this.isLoadingNewer,
            isJumping: this.isJumping,
            pendingSyncTurnIds: projected.pendingSyncTurnIds,
            missingBoundaryPlaceholders: projected.missingBoundaryPlaceholders,

            readingState: deepCloneV2({
                ...this.readingState,
                unreadBelowCount,
                latestKnownMainSeq: this.latestMainSeq,
                totalReadable: this.totalReadable,
            }),
            unreadBelowCount,
            unreadBadgeLabel: formatUnreadBadgeLabel(unreadBelowCount),
            showJumpToBottomButton: !trulyFollowingAtTail || unreadBelowCount > 0 || hasMoreNewer,
            lastJumpHint: this.lastJumpHint ? { ...this.lastJumpHint } : null,

            latestMainSeq: this.latestMainSeq,
            oldestMainSeq: this.oldestMainSeq,
            totalReadable: this.totalReadable,
            appliedChangeCursor: this.appliedChangeCursor,
            observedHighWatermark: this.observedHighWatermark,
            latestTurn: this.latestTurn ? deepCloneV2(this.latestTurn) : null,
            coverageRanges: this.coverageRanges.map((r) => ({ ...r })),

            expansionState: deepCloneV2(this.expansionState),
            expandedTurnIds: [...expandedSet].sort(),
            processSubscriptionStates,
            processErrorsByTurn,
            processHasMoreOlderByTurn,
            processHasMoreNewerByTurn,
            processResetStatesByTurn,

            ephemeralSlotsByTurn: this.decryptCache.getAllEphemeralSlotsForSession(
                this.sessionId,
            ),

            firstStableFrameNotified: this.firstStableFrameNotified,
            landmarks: this.landmarks.map((l) => ({ ...l })),
            landmarksLoaded: this.landmarksLoaded,
            landmarksLoading: this.landmarksLoading,
            landmarksHasMore: this.landmarksHasMoreOlder,
            landmarksHasMoreIncremental: this.landmarksHasMoreIncremental,
            landmarksNextBeforeSeq: this.landmarksHistoryNextBeforeSeq,
            landmarksSnapshotChangeSeq: this.landmarksObservedWatermark,
            landmarksAppliedChangeCursor: this.landmarksAppliedChangeCursor,

            lastError: this.lastError,
            draftText: this.draftText,
            pendingOutboxCount: this.pendingOutbox.length,
        };
    }

    // ========================================================================
    // Decryption & Row Height Helpers (Mandatory `capturedEpoch` — P0-8 / R13)
    // ========================================================================

    /**
     * P0-8 / R13: `capturedEpoch` is MANDATORY so deferred/stale UI decrypt calls
     * can NEVER borrow the new `this.cacheEpoch` after Clear Cache!
     */
    decryptMainRow(row: SessionMainMessageV2, capturedEpoch: CacheEpoch): TDecrypted {
        return this.decryptCache.getOrDecryptMain(row, capturedEpoch);
    }

    decryptProcessRow(row: SessionProcessMessageV2, capturedEpoch: CacheEpoch): TDecrypted {
        return this.decryptCache.getOrDecryptProcess(row, capturedEpoch);
    }

    async getRowHeights(keys: readonly RowHeightCacheKey[]): Promise<Map<string, number>> {
        return this.repository.getRowHeights(keys);
    }

    async getSessionRowHeights(
        layoutFilter: V2RowHeightLayoutFilter,
    ): Promise<Map<string, number>> {
        return this.repository.getSessionRowHeights(
            this.accountKey,
            this.sessionId,
            layoutFilter,
        );
    }

    /**
     * P0-8 / R13: `capturedEpoch` is MANDATORY so delayed measurement callbacks from an old epoch
     * can NEVER write row heights under the new epoch!
     */
    async saveRowHeight(
        key: RowHeightCacheKey,
        height: number,
        capturedEpoch: CacheEpoch,
    ): Promise<boolean> {
        if (this.isEpochStale(capturedEpoch)) return false;
        const res = await this.repository.upsertRowHeights(
            [{ key, height, measuredAt: this.now() }],
            capturedEpoch,
        );
        if (!res.committed && res.reason === 'stale_cache_epoch') {
            this.handleCacheEpochAdvanced(res.currentEpoch, { fromSelfClear: false });
        }
        return res.committed;
    }

    // --- Preserved User Draft & Outbox across Clear Cache (INV-12) ---

    setDraftText(text: string): void {
        this.draftText = text;
        this.emit();
    }

    enqueuePendingOutbox(command: ChatV2Command): void {
        this.pendingOutbox.push(deepCloneV2(command));
        this.emit();
    }

    getPendingOutbox(): readonly ChatV2Command[] {
        return this.pendingOutbox;
    }

    // ========================================================================
    // Open Session (Zero-Network-Wait Local Hydration + Cold-Start Barrier)
    // ========================================================================

    async openSession(options: OpenSessionOptions = {}): Promise<OpenSessionResult> {
        const limit = options.pageSize ?? this.pageSize;
        const waitForRemote = options.waitForRemote ?? true;

        this.isOpen = true;
        this.userMovedSinceOpen = false;
        this.needsRebuildAfterClear = false;
        this.pendingMainWindowRecovery = null;
        this.isLoadingInitial = true;
        this.lastError = null;
        this.lastMainCatchUpErrorGen = null;

        // P0-2 / R5: Capture visitEpoch at open entry and carry it across EVERY async stage!
        const capturedVisitEpoch = this.expansionState.visitEpoch;

        // Step 1: Zero-network-wait local hydration (bounded reads ONLY — P1-1!)
        const persistedEpoch = await this.repository.getCacheEpoch(this.accountKey);
        if (this.disposed || this.expansionState.visitEpoch !== capturedVisitEpoch || !this.isOpen) {
            this.isLoadingInitial = false;
            this.emit();
            return { localHydrated: false, remoteSynced: false, error: null };
        }
        this.cacheEpoch = persistedEpoch;
        const capturedEpoch = this.cacheEpoch;

        const [savedPosition, sessionState] = await Promise.all([
            this.repository.getReadingPosition(this.accountKey, this.sessionId),
            this.repository.getSessionState(this.accountKey, this.sessionId),
        ]);

        if (
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch ||
            !this.isOpen
        ) {
            this.isLoadingInitial = false;
            this.emit();
            return { localHydrated: false, remoteSynced: false, error: null };
        }

        if (sessionState) {
            this.alignSessionStateFromDurable(sessionState);
            this.mainProjectionAppliedCursor = sessionState.appliedChangeCursor;
            if (sessionState.landmarksState) {
                this.landmarks = deepCloneV2(sessionState.landmarksState.items);
                this.landmarksAppliedChangeCursor = sessionState.landmarksState.appliedChangeCursor;
                this.landmarksObservedWatermark = sessionState.landmarksState.observedWatermark;
                this.landmarksHistoryNextBeforeSeq =
                    sessionState.landmarksState.historyNextBeforeSeq;
                this.landmarksHasMoreOlder = sessionState.landmarksState.hasMoreOlder;
                this.landmarksLoaded = true;
            }
        }

        // P0-1 / R3: If persisted main resetState is recovering / recovery_failed,
        // do NOT treat local cache as clean ready rows!
        let localWindowRows: SessionMainMessageV2[] = [];
        if (this.mainResetState === 'ready') {
            if (savedPosition) {
                const around = await this.repository.getMainRowsAroundSeq(
                    this.accountKey,
                    this.sessionId,
                    savedPosition.anchorMainSeq,
                    limit,
                );
                if (around.rows.length > 0) {
                    localWindowRows = around.rows;
                } else {
                    // P0-3: Saved anchor missing locally -> fall back to available cached latest window
                    // while preserving `pendingRestorePosition`!
                    const fallbackLatest = await this.repository.getLatestMainRows(
                        this.accountKey,
                        this.sessionId,
                        limit,
                    );
                    localWindowRows = fallbackLatest.rows;
                }
            } else {
                const latest = await this.repository.getLatestMainRows(
                    this.accountKey,
                    this.sessionId,
                    limit,
                );
                localWindowRows = latest.rows;
            }
        }

        if (
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch ||
            !this.isOpen
        ) {
            this.isLoadingInitial = false;
            this.emit();
            return { localHydrated: false, remoteSynced: false, error: null };
        }

        this.l2MainRows = localWindowRows;
        for (const r of this.l2MainRows) {
            this.knownMainIdsInL1.add(r.id);
        }

        const capsuleByTurn = new Map<string, SessionMainMessageV2>();
        for (const row of this.l2MainRows) {
            if (row.itemType === 'turn_process' && row.turnId) {
                capsuleByTurn.set(row.turnId, row);
            }
        }

        this.readingState = resolveReadingPositionOnOpen({
            savedPosition,
            wasClearedCache: false,
            localCoverage: this.mainResetState === 'ready' ? this.coverageRanges : [],
            localMainRows: this.l2MainRows,
            isOnline: this.isOnline,
            latestKnownMainSeq: this.latestMainSeq,
            totalReadable: this.totalReadable,
            collapsedTurnCapsuleByTurnId: capsuleByTurn,
            windowEpoch: this.windowEpoch,
        });

        // P0-3 / R6: Restore persisted `lastBottomVisibleBoundary` instead of misusing top anchor!
        if (savedPosition?.lastBottomVisibleBoundary && this.mainResetState === 'ready') {
            this.persistedLayoutSignature = savedPosition.layoutSignature;
            this.readingState = updateBottomVisibleBoundary(
                this.readingState,
                savedPosition.lastBottomVisibleBoundary,
            );
            this.pinnedVisibleRange = {
                topSeq: savedPosition.anchorMainSeq,
                bottomSeq: Math.max(
                    savedPosition.anchorMainSeq,
                    savedPosition.lastBottomVisibleBoundary.mainSeq,
                ),
            };
        } else if (this.readingState.anchorMainSeq > 0) {
            this.pinnedVisibleRange = {
                topSeq: this.readingState.anchorMainSeq,
                bottomSeq: Math.max(
                    this.readingState.anchorMainSeq,
                    this.readingState.bottomVisibleBoundary.mainSeq,
                ),
            };
        }

        const localHydrated = this.l2MainRows.length > 0 || sessionState !== null;
        this.emit();

        // P1-1: Offline branch explicitly returns `remoteSynced: false` (never falsely `true`)!
        if (!this.isOnline) {
            this.isLoadingInitial = false;
            this.emit();
            return { localHydrated, remoteSynced: false, error: null };
        }

        const remoteTask = this.syncRemoteAfterOpen(
            capturedEpoch,
            capturedVisitEpoch,
            savedPosition,
            limit,
        );
        if (!waitForRemote) {
            void remoteTask.catch(() => {});
            return { localHydrated, remoteSynced: false, error: null };
        }

        try {
            const synced = await remoteTask;
            return { localHydrated, remoteSynced: synced, error: null };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (
                !this.disposed &&
                !this.isEpochStale(capturedEpoch) &&
                this.expansionState.visitEpoch === capturedVisitEpoch
            ) {
                this.recordMainError(message, false);
                this.isLoadingInitial = false;
                this.emit();
            }
            return { localHydrated, remoteSynced: false, error: message };
        }
    }

    private async syncRemoteAfterOpen(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
        savedPosition: V2PersistedReadingPosition | null,
        limit: number,
    ): Promise<boolean> {
        if (!this.isOnline) {
            this.isLoadingInitial = false;
            this.emit();
            return false;
        }

        // S7: Allocate an exclusive bootstrap owner token for this `openSession` remote phase
        // so concurrent opens in the same epoch/visit can NEVER clobber each other's buffer!
        const bootstrapOwner: MainBootstrapOwner = {
            id: this.nextBootstrapOwnerId++,
            buffer: null,
        };
        this.activeBootstrapOwner = bootstrapOwner;

        const gate = this.createGate({
            cacheEpoch: capturedEpoch,
            visitEpoch: capturedVisitEpoch,
            windowEpoch: this.windowEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            bootstrapOwner,
            requireOpen: true,
        });

        try {
            // P0-1 / R3: Persisted `recovering` / `recovery_failed` MUST enter recovery directly!
            if (this.mainResetState !== 'ready') {
                this.connectMain(capturedEpoch, capturedVisitEpoch);
                await this.catchUpMainChanges();
                if (!this.isOwnershipValid(gate)) return false;
                await this.applyLatestTurnAutoExpand(capturedEpoch, capturedVisitEpoch);
                return true;
            }

            const needsAroundFetch =
                savedPosition !== null &&
                (this.l2MainRows.length === 0 ||
                    findCoveringRange(this.coverageRanges, savedPosition.anchorMainSeq) === null);

            const isColdStart = this.l2MainRows.length === 0 || !this.hasInitializedMainCursor;

            if (isColdStart && !needsAroundFetch) {
                // P1-1 / R16 / S7: Cold-start subscription barrier owned exclusively by `bootstrapOwner`!
                bootstrapOwner.buffer = [];
                this.connectMain(capturedEpoch, capturedVisitEpoch);

                // 2. Fetch ONLY 1 authorized latest page!
                const page = await this.remote.getMainPage({
                    sessionId: this.sessionId,
                    mode: 'latest',
                    limit,
                });

                if (!this.isOwnershipValid(gate)) {
                    bootstrapOwner.buffer = null;
                    return false;
                }

                // 3. Persist latest page + initialize cursor at `page.snapshotChangeSeq` atomically!
                const committed = await this.commitMainPageFromRemote(page, gate, {
                    replaceL2Window: true,
                    isLatestMode: true,
                    initializeCursorOnColdStart: true,
                });
                if (!committed || !this.isOwnershipValid(gate)) {
                    bootstrapOwner.buffer = null;
                    return false;
                }

                const latestRow =
                    this.l2MainRows.length > 0
                        ? this.l2MainRows[this.l2MainRows.length - 1]
                        : null;
                if (this.readingState.mode === 'RestoringFrozen') {
                    this.readingState = reconcileRestoringFrozen(this.readingState, {
                        remoteLatestMainSeq: page.latestMainSeq,
                        remoteTotalReadable: page.totalReadable,
                        anchorReadableThrough:
                            this.readingState.bottomVisibleBoundary.readableThrough ||
                            (latestRow?.readableThrough ?? page.totalReadable),
                        bottomVisibleBoundary:
                            this.readingState.bottomVisibleBoundary.mainSeq > 0
                                ? this.readingState.bottomVisibleBoundary
                                : undefined,
                        latestMainRow: latestRow,
                    });
                } else {
                    this.readingState = applyBackgroundSyncToReadingState(this.readingState, {
                        remoteLatestMainSeq: page.latestMainSeq,
                        remoteTotalReadable: page.totalReadable,
                        latestMainRow: latestRow,
                    });
                }
                this.emit();

                // 4. Drain ONLY buffered WS events strictly newer than `page.snapshotChangeSeq`!
                const buffered = bootstrapOwner.buffer ?? [];
                bootstrapOwner.buffer = null;
                for (const item of buffered) {
                    if (!this.isOwnershipValid(gate)) break;
                    if (
                        item.event.kind === 'subscribe_ack' &&
                        compareDecimalSeq(item.event.ackChangeSeq, page.snapshotChangeSeq) <= 0
                    ) {
                        continue;
                    }
                    if (
                        item.event.kind === 'row_upsert' &&
                        compareDecimalSeq(item.event.row.changeSeq, page.snapshotChangeSeq) <= 0
                    ) {
                        continue;
                    }
                    await this.handleIncomingMainEvent(
                        item.event,
                        item.capturedEpoch,
                        capturedVisitEpoch,
                    );
                }

                if (!this.isOwnershipValid(gate)) return false;
                // Only latest-page cold start is authorized to auto-expand active latestTurn!
                await this.applyLatestTurnAutoExpand(capturedEpoch, capturedVisitEpoch);
                return true;
            }

            if (needsAroundFetch && savedPosition) {
                bootstrapOwner.buffer = [];
                this.connectMain(capturedEpoch, capturedVisitEpoch);

                const page = await this.remote.getMainPage({
                    sessionId: this.sessionId,
                    mode: 'around_seq',
                    seq: savedPosition.anchorMainSeq,
                    limit,
                });
                if (!this.isOwnershipValid(gate)) {
                    bootstrapOwner.buffer = null;
                    return false;
                }
                const committed = await this.commitMainPageFromRemote(page, gate, {
                    replaceL2Window: true,
                    isLatestMode: false,
                    initializeCursorOnColdStart: !this.hasInitializedMainCursor,
                });
                if (!committed || !this.isOwnershipValid(gate)) {
                    bootstrapOwner.buffer = null;
                    return false;
                }

                const anchorRow = this.l2MainRows.find(
                    (r) =>
                        r.id === savedPosition.anchorMainId ||
                        r.mainSeq === savedPosition.anchorMainSeq,
                );
                const latestRow =
                    this.l2MainRows.length > 0
                        ? this.l2MainRows[this.l2MainRows.length - 1]
                        : null;
                const bottomBoundary =
                    savedPosition.lastBottomVisibleBoundary ??
                    (anchorRow
                        ? {
                              mainId: anchorRow.id,
                              mainSeq: anchorRow.mainSeq,
                              readableThrough: anchorRow.readableThrough,
                          }
                        : undefined);

                this.readingState = reconcileRestoringFrozen(this.readingState, {
                    remoteLatestMainSeq: page.latestMainSeq,
                    remoteTotalReadable: page.totalReadable,
                    anchorReadableThrough:
                        bottomBoundary?.readableThrough ??
                        anchorRow?.readableThrough ??
                        latestRow?.readableThrough ??
                        0,
                    bottomVisibleBoundary: bottomBoundary,
                    anchorFoundOnServer: page.anchorFound,
                    latestMainRow: latestRow,
                });
                this.emit();

                const buffered = bootstrapOwner.buffer ?? [];
                bootstrapOwner.buffer = null;
                for (const item of buffered) {
                    if (!this.isOwnershipValid(gate)) break;
                    if (
                        item.event.kind === 'subscribe_ack' &&
                        compareDecimalSeq(item.event.ackChangeSeq, page.snapshotChangeSeq) <= 0
                    ) {
                        continue;
                    }
                    await this.handleIncomingMainEvent(
                        item.event,
                        item.capturedEpoch,
                        capturedVisitEpoch,
                    );
                }
                return true;
            }

            // Warm local open: connect WS & catch up incremental changes to confirm remote watermark!
            this.connectMain(capturedEpoch, capturedVisitEpoch);
            await this.catchUpMainChanges();
            if (!this.isOwnershipValid(gate)) return false;

            if (this.readingState.mode === 'RestoringFrozen') {
                const anchorRow =
                    this.l2MainRows.find(
                        (r) =>
                            r.id === this.readingState.anchorMainId ||
                            r.mainSeq === this.readingState.anchorMainSeq,
                    ) ?? null;
                const latestRow =
                    this.l2MainRows.length > 0
                        ? this.l2MainRows[this.l2MainRows.length - 1]
                        : null;
                // P0-3 / R6: Preserve saved `lastBottomVisibleBoundary`!
                const bottomBoundary =
                    savedPosition?.lastBottomVisibleBoundary ??
                    (this.readingState.bottomVisibleBoundary.mainSeq > 0
                        ? this.readingState.bottomVisibleBoundary
                        : anchorRow
                          ? {
                                mainId: anchorRow.id,
                                mainSeq: anchorRow.mainSeq,
                                readableThrough: anchorRow.readableThrough,
                            }
                          : undefined);

                this.readingState = reconcileRestoringFrozen(this.readingState, {
                    remoteLatestMainSeq: this.latestMainSeq,
                    remoteTotalReadable: this.totalReadable,
                    anchorReadableThrough:
                        bottomBoundary?.readableThrough ??
                        anchorRow?.readableThrough ??
                        this.readingState.bottomVisibleBoundary.readableThrough,
                    bottomVisibleBoundary: bottomBoundary,
                    latestMainRow: latestRow,
                });
            }

            // Warm open observing an active latestTurn may auto-expand if still in same visit & open!
            await this.applyLatestTurnAutoExpand(capturedEpoch, capturedVisitEpoch);
            return true;
        } finally {
            // S7: NEVER clear a newer bootstrap owner's buffer or loading flag!
            bootstrapOwner.buffer = null;
            if (this.activeBootstrapOwner === bootstrapOwner) {
                this.activeBootstrapOwner = null;
                if (
                    !this.isEpochStale(capturedEpoch) &&
                    this.expansionState.visitEpoch === capturedVisitEpoch
                ) {
                    this.isLoadingInitial = false;
                    this.emit();
                }
            }
        }
    }

    // ========================================================================
    // Online / Offline Connectivity & Pending Restore Intent
    // ========================================================================

    async setOnline(online: boolean): Promise<void> {
        const prev = this.isOnline;
        this.isOnline = online;
        if (!online) {
            this.clearAllRecoveryTimers();
            this.disconnectWs();
            this.emit();
            return;
        }
        this.emit();
        if (!prev && this.isOpen) {
            await this.reconnectAndReconcile();
        }
    }

    async reconnectAndReconcile(): Promise<void> {
        if (!this.isOnline || !this.isOpen) return;

        // If cleared while offline, rebuild cleanly now!
        if (this.needsRebuildAfterClear) {
            await this.openSession({ pageSize: this.pageSize, waitForRemote: true });
            return;
        }

        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        const gate = this.createGate({
            cacheEpoch: capturedEpoch,
            visitEpoch: capturedVisitEpoch,
            windowEpoch: this.windowEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            requireOpen: true,
        });

        this.connectMain(capturedEpoch, capturedVisitEpoch);

        const pendingRestore = this.readingState.pendingRestorePosition as
            | V2PersistedReadingPosition
            | null;
        if (pendingRestore && !this.userMovedSinceOpen && this.mainResetState === 'ready') {
            const page = await this.remote.getMainPage({
                sessionId: this.sessionId,
                mode: 'around_seq',
                seq: pendingRestore.anchorMainSeq,
                limit: this.pageSize,
            });
            if (!this.isOwnershipValid(gate)) return;
            const committed = await this.commitMainPageFromRemote(page, gate, {
                replaceL2Window: true,
                isLatestMode: false,
                initializeCursorOnColdStart: !this.hasInitializedMainCursor,
            });
            if (!committed || !this.isOwnershipValid(gate)) return;

            const anchorRow = this.l2MainRows.find(
                (r) =>
                    r.id === pendingRestore.anchorMainId ||
                    r.mainSeq === pendingRestore.anchorMainSeq,
            );
            const latestRow =
                this.l2MainRows.length > 0 ? this.l2MainRows[this.l2MainRows.length - 1] : null;
            const bottomBoundary =
                pendingRestore.lastBottomVisibleBoundary ??
                (anchorRow
                    ? {
                          mainId: anchorRow.id,
                          mainSeq: anchorRow.mainSeq,
                          readableThrough: anchorRow.readableThrough,
                      }
                    : undefined);

            this.readingState = reconcileRestoringFrozen(
                {
                    ...this.readingState,
                    mode: 'RestoringFrozen',
                    anchorMainId: anchorRow?.id ?? pendingRestore.anchorMainId,
                    anchorMainSeq: anchorRow?.mainSeq ?? pendingRestore.anchorMainSeq,
                    offsetFromVisibleTop: pendingRestore.offsetFromVisibleTop,
                    pendingRestorePosition: pendingRestore,
                },
                {
                    remoteLatestMainSeq: page.latestMainSeq,
                    remoteTotalReadable: page.totalReadable,
                    anchorReadableThrough: bottomBoundary?.readableThrough ?? 0,
                    bottomVisibleBoundary: bottomBoundary,
                    anchorFoundOnServer: page.anchorFound,
                    latestMainRow: latestRow,
                },
            );
            this.emit();
        } else {
            await this.catchUpMainChanges();
        }

        if (!this.isOwnershipValid({ ...gate, mainSyncEpoch: undefined })) return;
        await this.syncProcessSubscriptionsToExpansionState(capturedEpoch, capturedVisitEpoch);
    }

    // ========================================================================
    // Bidirectional Pagination (Unified Window Arbitration + Pinned Visible Range)
    // ========================================================================

    async loadOlderPage(limit = this.pageSize): Promise<boolean> {
        if (this.inFlightOlderPromise) {
            return this.inFlightOlderPromise;
        }
        const task = this.executeLoadOlderPage(limit);
        this.inFlightOlderPromise = task;
        try {
            return await task;
        } finally {
            if (this.inFlightOlderPromise === task) {
                this.inFlightOlderPromise = null;
            }
        }
    }

    private async executeLoadOlderPage(limit: number): Promise<boolean> {
        if (this.l2MainRows.length === 0 || this.mainResetState !== 'ready') return false;
        const olderPageGeneration = ++this.activeOlderPageGeneration;
        const gate = this.createGate({
            cacheEpoch: this.cacheEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            windowEpoch: this.windowEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            olderPageGeneration,
            requireOpen: true,
            requireMainReady: true,
        });
        const currentFirst = this.l2MainRows[0];
        if (
            currentFirst.mainSeq <= 1 ||
            (this.oldestMainSeq > 0 && currentFirst.mainSeq <= this.oldestMainSeq)
        ) {
            return false;
        }

        this.isLoadingOlder = true;
        this.emit();

        try {
            // 1. Try local contiguous CoverageRange FIRST — NEVER bridge across an L1 gap (INV-09)!
            const covering = findCoveringRange(this.coverageRanges, currentFirst.mainSeq);
            if (covering && covering.coveredFromSeq < currentFirst.mainSeq) {
                const localFrom = Math.max(
                    covering.coveredFromSeq,
                    currentFirst.mainSeq - limit,
                );
                const localTo = currentFirst.mainSeq - 1;
                if (localTo >= localFrom) {
                    const localOlder = await this.repository.getMainRowsInRange(
                        this.accountKey,
                        this.sessionId,
                        localFrom,
                        localTo,
                    );
                    if (!this.isOwnershipValid(gate)) return false;
                    if (localOlder.length > 0) {
                        await this.enqueueMainCommit(async () => {
                            if (!this.isOwnershipValid(gate)) return;
                            this.prependToL2PreservingPinned(localOlder, currentFirst);
                            this.emit();
                        });
                        return true;
                    }
                }
            }

            // 2. Otherwise fetch from remote `before_seq`
            if (!this.isOnline) return false;
            const page = await this.remote.getMainPage({
                sessionId: this.sessionId,
                mode: 'before_seq',
                seq: currentFirst.mainSeq,
                limit,
            });
            if (!this.isOwnershipValid(gate) || page.items.length === 0) {
                return false;
            }

            const committed = await this.commitMainPageFromRemote(page, gate, {
                replaceL2Window: false,
                isLatestMode: false,
                prependAnchorFallback: currentFirst,
            });
            return committed;
        } catch (err) {
            if (
                !this.disposed &&
                !this.isEpochStale(gate.cacheEpoch) &&
                this.expansionState.visitEpoch === gate.visitEpoch
            ) {
                this.recordMainError(err instanceof Error ? err.message : String(err), false);
                this.emit();
            }
            throw err;
        } finally {
            if (!this.isEpochStale(gate.cacheEpoch)) {
                this.isLoadingOlder = false;
                this.emit();
            }
        }
    }

    async loadNewerPage(limit = this.pageSize): Promise<boolean> {
        if (this.inFlightNewerPromise) {
            return this.inFlightNewerPromise;
        }
        const task = this.executeLoadNewerPage(limit);
        this.inFlightNewerPromise = task;
        try {
            return await task;
        } finally {
            if (this.inFlightNewerPromise === task) {
                this.inFlightNewerPromise = null;
            }
        }
    }

    private async executeLoadNewerPage(limit: number): Promise<boolean> {
        if (this.l2MainRows.length === 0 || this.mainResetState !== 'ready') return false;
        const newerPageGeneration = ++this.activeNewerPageGeneration;
        const gate = this.createGate({
            cacheEpoch: this.cacheEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            windowEpoch: this.windowEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            newerPageGeneration,
            requireOpen: true,
            requireMainReady: true,
        });
        const currentLast = this.l2MainRows[this.l2MainRows.length - 1];
        if (this.latestMainSeq > 0 && currentLast.mainSeq >= this.latestMainSeq) {
            return false;
        }

        this.isLoadingNewer = true;
        this.emit();

        try {
            // 1. Try local contiguous CoverageRange FIRST — NEVER bridge across an L1 gap (INV-09)!
            const covering = findCoveringRange(this.coverageRanges, currentLast.mainSeq);
            if (covering && covering.coveredToSeq > currentLast.mainSeq) {
                const localFrom = currentLast.mainSeq + 1;
                const localTo = Math.min(covering.coveredToSeq, currentLast.mainSeq + limit);
                if (localTo >= localFrom) {
                    const localNewer = await this.repository.getMainRowsInRange(
                        this.accountKey,
                        this.sessionId,
                        localFrom,
                        localTo,
                    );
                    if (!this.isOwnershipValid(gate)) return false;
                    if (localNewer.length > 0) {
                        await this.enqueueMainCommit(async () => {
                            if (!this.isOwnershipValid(gate)) return;
                            this.appendToL2PreservingPinned(localNewer);
                            this.emit();
                        });
                        return true;
                    }
                }
            }

            // 2. Otherwise fetch from remote `after_seq`
            if (!this.isOnline) return false;
            const page = await this.remote.getMainPage({
                sessionId: this.sessionId,
                mode: 'after_seq',
                seq: currentLast.mainSeq,
                limit,
            });
            if (!this.isOwnershipValid(gate) || page.items.length === 0) {
                return false;
            }

            const committed = await this.commitMainPageFromRemote(page, gate, {
                replaceL2Window: false,
                isLatestMode: false,
                appendNewer: true,
            });
            return committed;
        } catch (err) {
            if (
                !this.disposed &&
                !this.isEpochStale(gate.cacheEpoch) &&
                this.expansionState.visitEpoch === gate.visitEpoch
            ) {
                this.recordMainError(err instanceof Error ? err.message : String(err), false);
                this.emit();
            }
            throw err;
        } finally {
            if (!this.isEpochStale(gate.cacheEpoch)) {
                this.isLoadingNewer = false;
                this.emit();
            }
        }
    }

    /**
     * P0-4 / R8: Computes the pinned sequence span (real visible viewport + current top anchor +
     * bottom boundary) that L2 budget eviction is FORBIDDEN to evict!
     */
    private resolvePinnedSeqSpan(): { minSeq: MainSeq; maxSeq: MainSeq } | null {
        const candidates: number[] = [];
        if (this.pinnedVisibleRange) {
            candidates.push(this.pinnedVisibleRange.topSeq, this.pinnedVisibleRange.bottomSeq);
        }
        if (this.readingState.anchorMainSeq > 0) {
            candidates.push(this.readingState.anchorMainSeq);
        }
        if (this.readingState.bottomVisibleBoundary.mainSeq > 0) {
            candidates.push(this.readingState.bottomVisibleBoundary.mainSeq);
        }
        if (candidates.length === 0) return null;
        return {
            minSeq: Math.min(...candidates),
            maxSeq: Math.max(...candidates),
        };
    }

    private trimL2PreservingPinned(
        sorted: SessionMainMessageV2[],
        preferKeepSide: 'older' | 'newer',
    ): SessionMainMessageV2[] {
        if (sorted.length <= this.l2MaxRows) {
            return sorted;
        }

        // S3-A: In `Following` mode, the user's intent is to stay pinned to the authoritative tail!
        // Never allow an old historical `pinnedVisibleRange` (e.g. 46..50) to block sliding forward to latest!
        if (
            preferKeepSide === 'newer' &&
            this.readingState.mode === 'Following' &&
            this.readingState.followLatest
        ) {
            return sorted.slice(sorted.length - this.l2MaxRows);
        }

        const pinned = this.resolvePinnedSeqSpan();
        if (!pinned) {
            return preferKeepSide === 'older'
                ? sorted.slice(0, this.l2MaxRows)
                : sorted.slice(sorted.length - this.l2MaxRows);
        }

        let pinStartIdx = -1;
        let pinEndIdx = -1;
        for (let i = 0; i < sorted.length; i++) {
            const seq = sorted[i].mainSeq;
            if (seq >= pinned.minSeq && seq <= pinned.maxSeq) {
                if (pinStartIdx === -1) pinStartIdx = i;
                pinEndIdx = i;
            }
        }

        if (pinStartIdx === -1) {
            return preferKeepSide === 'older'
                ? sorted.slice(0, this.l2MaxRows)
                : sorted.slice(sorted.length - this.l2MaxRows);
        }

        const pinnedLen = pinEndIdx - pinStartIdx + 1;
        // If pinned visible viewport itself exceeds l2MaxRows, NEVER evict the visible viewport!
        if (pinnedLen >= this.l2MaxRows) {
            return sorted.slice(pinStartIdx, pinEndIdx + 1);
        }

        if (preferKeepSide === 'older') {
            // Keep as many newly prepended older rows as fit while GUARANTEEING `pinEndIdx` stays inside!
            const end = Math.max(pinEndIdx + 1, Math.min(sorted.length, this.l2MaxRows));
            const start = Math.max(0, end - this.l2MaxRows);
            return sorted.slice(start, end);
        }

        // preferKeepSide === 'newer': keep as many newer rows as fit while GUARANTEEING `pinStartIdx` stays inside!
        const start = Math.min(pinStartIdx, Math.max(0, sorted.length - this.l2MaxRows));
        const end = Math.min(sorted.length, Math.max(pinEndIdx + 1, start + this.l2MaxRows));
        return sorted.slice(start, end);
    }

    private resolveTrueVisibleTopAnchorRow(
        fallbackRow: SessionMainMessageV2 | null,
    ): SessionMainMessageV2 | null {
        if (this.readingState.anchorMainId) {
            const matchById = this.l2MainRows.find((r) => r.id === this.readingState.anchorMainId);
            if (matchById) return matchById;
        }
        if (this.readingState.anchorMainSeq > 0) {
            const matchBySeq = this.l2MainRows.find(
                (r) => r.mainSeq === this.readingState.anchorMainSeq,
            );
            if (matchBySeq) return matchBySeq;
        }
        return fallbackRow ?? this.l2MainRows[0] ?? null;
    }

    private prependToL2PreservingPinned(
        olderRows: readonly SessionMainMessageV2[],
        fallbackAnchorBeforePrepend: SessionMainMessageV2,
    ): void {
        // P0-4 / R8: Capture the TRUE visible top anchor BEFORE modifying L2!
        const trueAnchorRow = this.resolveTrueVisibleTopAnchorRow(fallbackAnchorBeforePrepend);

        const mergedMap = new Map<string, SessionMainMessageV2>();
        for (const r of olderRows) mergedMap.set(r.id, deepCloneV2(r));
        for (const r of this.l2MainRows) mergedMap.set(r.id, r);

        const sorted = [...mergedMap.values()].sort((a, b) => a.mainSeq - b.mainSeq);
        this.l2MainRows = this.trimL2PreservingPinned(sorted, 'older');

        const targetAnchor =
            (trueAnchorRow && this.l2MainRows.find((r) => r.id === trueAnchorRow.id)) ??
            this.l2MainRows[0] ??
            fallbackAnchorBeforePrepend;

        const tx: AnchorTransaction = {
            token: `prepend:${this.windowEpoch}:${targetAnchor.mainSeq}:${this.now()}`,
            reason: 'prepend',
            itemId: targetAnchor.id,
            targetViewportY: this.readingState.offsetFromVisibleTop,
            windowEpoch: this.windowEpoch,
        };
        this.readingState = {
            ...this.readingState,
            activeAnchorTransaction: tx,
        };
    }

    private appendToL2PreservingPinned(newerRows: readonly SessionMainMessageV2[]): void {
        const prevFirstSeq = this.l2MainRows[0]?.mainSeq ?? 0;
        const trueAnchorRow = this.resolveTrueVisibleTopAnchorRow(this.l2MainRows[0] ?? null);

        const mergedMap = new Map<string, SessionMainMessageV2>();
        for (const r of this.l2MainRows) mergedMap.set(r.id, r);
        for (const r of newerRows) mergedMap.set(r.id, deepCloneV2(r));

        const sorted = [...mergedMap.values()].sort((a, b) => a.mainSeq - b.mainSeq);
        this.l2MainRows = this.trimL2PreservingPinned(sorted, 'newer');

        // If top rows were evicted while appending in ReadingHistory, emit anchor transaction for compensation!
        const nextFirstSeq = this.l2MainRows[0]?.mainSeq ?? 0;
        if (
            prevFirstSeq > 0 &&
            nextFirstSeq > prevFirstSeq &&
            this.readingState.mode !== 'Following' &&
            trueAnchorRow &&
            this.l2MainRows.some((r) => r.id === trueAnchorRow.id)
        ) {
            this.readingState = {
                ...this.readingState,
                activeAnchorTransaction: {
                    token: `prepend:${this.windowEpoch}:${trueAnchorRow.mainSeq}:${this.now()}`,
                    reason: 'prepend',
                    itemId: trueAnchorRow.id,
                    targetViewportY: this.readingState.offsetFromVisibleTop,
                    windowEpoch: this.windowEpoch,
                },
            };
        }
    }

    // ========================================================================
    // Viewport Visibility, `v` Unread Counter & `jumpToBottom()` (P0-3 / P0-4)
    // ========================================================================

    async updateViewportVisibility(update: ViewportVisibilityUpdate): Promise<boolean> {
        // P0-4 / P0-8 / R13 / S5-A: Mandatory epoch guards — missing or stale epoch is STRICTLY rejected!
        if (
            typeof update.cacheEpoch !== 'number' ||
            typeof update.windowEpoch !== 'number' ||
            typeof update.visitEpoch !== 'number'
        ) {
            return false;
        }
        if (this.isEpochStale(update.cacheEpoch)) {
            return false;
        }
        if (update.windowEpoch !== this.windowEpoch) {
            return false;
        }
        if (update.visitEpoch !== this.expansionState.visitEpoch) {
            return false;
        }

        const capturedEpoch = update.cacheEpoch;

        if (update.userInitiated) {
            this.userMovedSinceOpen = true;
            if (this.readingState.pendingRestorePosition) {
                this.readingState = {
                    ...this.readingState,
                    pendingRestorePosition: null,
                };
            }
        }

        const snapshot = this.getSnapshot();
        const boundary =
            update.bottomVisibleBoundary ??
            (update.bottomVisibleIndex !== undefined
                ? resolveBottomVisibleBoundary(snapshot.items, update.bottomVisibleIndex)
                : this.readingState.bottomVisibleBoundary);

        this.readingState = updateBottomVisibleBoundary(this.readingState, boundary);

        if (update.topAnchor) {
            this.readingState = {
                ...this.readingState,
                anchorMainId: update.topAnchor.mainId,
                anchorMainSeq: update.topAnchor.mainSeq,
                offsetFromVisibleTop: update.topAnchor.offsetFromVisibleTop,
            };
        }

        // Update pinned visible range so L2 budget eviction NEVER evicts visible rows (P0-4 / R8)!
        const topSeq = update.topAnchor?.mainSeq ?? this.readingState.anchorMainSeq;
        const bottomSeq = boundary.mainSeq > 0 ? boundary.mainSeq : topSeq;
        if (topSeq > 0 && bottomSeq > 0) {
            this.pinnedVisibleRange = {
                topSeq: Math.min(topSeq, bottomSeq),
                bottomSeq: Math.max(topSeq, bottomSeq),
            };
        }

        if (update.layoutSignature) {
            this.persistedLayoutSignature = update.layoutSignature;
        }

        const l2LastSeq =
            this.l2MainRows.length > 0
                ? this.l2MainRows[this.l2MainRows.length - 1].mainSeq
                : 0;
        const hasMoreNewer = l2LastSeq > 0 && l2LastSeq < this.latestMainSeq;
        const coversLatest =
            this.latestMainSeq === 0 || (l2LastSeq > 0 && l2LastSeq >= this.latestMainSeq);
        const latestRow =
            this.l2MainRows.length > 0 ? this.l2MainRows[this.l2MainRows.length - 1] : null;

        if (!update.isAtBottom && this.readingState.mode === 'Following') {
            this.readingState = {
                ...this.readingState,
                mode: 'ReadingHistory',
                followLatest: false,
                unreadBelowCount: computeUnreadBelowCount(
                    this.totalReadable,
                    boundary.readableThrough,
                ),
            };
        } else if (update.isAtBottom) {
            this.readingState = transitionOnUserJumpOrBottomReach(this.readingState, {
                hasMoreNewer,
                coversLatestMainSeq: coversLatest,
                isAtBottom: true,
                latestMainRow: latestRow,
            });
        }

        this.emit();

        // Persist ReadingPosition WITH `lastBottomVisibleBoundary` (P0-3 / R6)!
        const anchorId = update.topAnchor?.mainId ?? this.readingState.anchorMainId;
        const anchorSeq = update.topAnchor?.mainSeq ?? this.readingState.anchorMainSeq;
        if (anchorId && anchorSeq >= 1) {
            const position: V2PersistedReadingPosition = {
                anchorMainId: anchorId,
                anchorMainSeq: anchorSeq,
                offsetFromVisibleTop:
                    update.topAnchor?.offsetFromVisibleTop ??
                    this.readingState.offsetFromVisibleTop,
                latestSeqAtSave: this.latestMainSeq,
                wasAtBottom:
                    this.readingState.mode === 'Following' && this.readingState.followLatest,
                layoutSignature: update.layoutSignature ?? this.persistedLayoutSignature,
                savedAt: this.now(),
                lastBottomVisibleBoundary:
                    boundary.mainSeq > 0 ? deepCloneV2(boundary) : null,
            };
            const res = await this.repository.saveReadingPosition(
                this.accountKey,
                this.sessionId,
                position,
                capturedEpoch,
            );
            if (!res.committed && res.reason === 'stale_cache_epoch') {
                this.handleCacheEpochAdvanced(res.currentEpoch, { fromSelfClear: false });
                return false;
            }
            return res.committed;
        }
        return true;
    }

    async jumpToBottom(): Promise<JumpToBottomHint> {
        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        this.userMovedSinceOpen = true;

        const l2LastSeq =
            this.l2MainRows.length > 0
                ? this.l2MainRows[this.l2MainRows.length - 1].mainSeq
                : 0;
        const coversLatestInL2 =
            this.latestMainSeq === 0 || (l2LastSeq > 0 && l2LastSeq >= this.latestMainSeq);
        const distanceToBottom = Math.max(
            0,
            this.latestMainSeq - this.readingState.bottomVisibleBoundary.mainSeq,
        );

        // Near bottom AND latest already covered in L2 -> smooth scroll without replacing L2 window!
        if (coversLatestInL2 && distanceToBottom <= this.nearBottomJumpThreshold) {
            const latestRow =
                this.l2MainRows.length > 0
                    ? this.l2MainRows[this.l2MainRows.length - 1]
                    : null;
            this.readingState = {
                ...this.readingState,
                mode: 'Following',
                followLatest: true,
                anchorMainId: latestRow?.id ?? this.readingState.anchorMainId,
                anchorMainSeq: latestRow?.mainSeq ?? this.latestMainSeq,
                offsetFromVisibleTop: 0,
                bottomVisibleBoundary: {
                    mainId: latestRow?.id ?? null,
                    mainSeq: latestRow?.mainSeq ?? this.latestMainSeq,
                    readableThrough: this.totalReadable,
                },
                pendingRestorePosition: null,
                unreadBelowCount: 0,
            };
            if (latestRow) {
                this.pinnedVisibleRange = {
                    topSeq: latestRow.mainSeq,
                    bottomSeq: latestRow.mainSeq,
                };
            }
            const hint: JumpToBottomHint = {
                mode: 'smooth',
                targetSeq: latestRow?.mainSeq ?? this.latestMainSeq,
                windowEpoch: this.windowEpoch,
                issuedAt: this.now(),
                reachedServerLatest: true,
            };
            this.lastJumpHint = hint;
            this.emit();
            return hint;
        }

        // Far away (or latest not covered in L2) -> bump windowEpoch & atomically switch to latest!
        this.windowEpoch += 1;
        const capturedWindowEpoch = this.windowEpoch;
        const gate = this.createGate({
            cacheEpoch: capturedEpoch,
            visitEpoch: capturedVisitEpoch,
            windowEpoch: capturedWindowEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            requireOpen: true,
        });
        this.isJumping = true;
        this.emit();

        try {
            let latestRows: SessionMainMessageV2[] = [];
            const localLatest = await this.repository.getLatestMainRows(
                this.accountKey,
                this.sessionId,
                this.pageSize,
            );
            if (!this.isOwnershipValid(gate)) {
                return {
                    mode: 'atomic_replace',
                    targetSeq: this.latestMainSeq,
                    windowEpoch: this.windowEpoch,
                    issuedAt: this.now(),
                    reachedServerLatest: false,
                };
            }
            const localCoversLatest =
                localLatest.coverageRange !== null &&
                this.latestMainSeq > 0 &&
                localLatest.coverageRange.coveredToSeq >= this.latestMainSeq;

            if (localCoversLatest && localLatest.rows.length > 0) {
                latestRows = localLatest.rows;
            } else if (this.isOnline && this.mainResetState === 'ready') {
                try {
                    const page = await this.remote.getMainPage({
                        sessionId: this.sessionId,
                        mode: 'latest',
                        limit: this.pageSize,
                    });
                    if (!this.isOwnershipValid(gate)) {
                        return {
                            mode: 'atomic_replace',
                            targetSeq: this.latestMainSeq,
                            windowEpoch: this.windowEpoch,
                            issuedAt: this.now(),
                            reachedServerLatest: false,
                        };
                    }
                    await this.commitMainPageFromRemote(page, gate, {
                        replaceL2Window: true,
                        isLatestMode: true,
                    });
                    latestRows = this.l2MainRows;
                } catch (err) {
                    // P0-3 / R7 / V4: Offline / network failure during jumpToBottom falls back to local window
                    // without fabricating `Following` or `v = 0`!
                    if (
                        !this.disposed &&
                        !this.isEpochStale(capturedEpoch) &&
                        this.expansionState.visitEpoch === capturedVisitEpoch
                    ) {
                        this.recordMainError(
                            err instanceof Error ? err.message : String(err),
                            false,
                        );
                    }
                    latestRows = localLatest.rows.length > 0 ? localLatest.rows : this.l2MainRows;
                }
            } else {
                latestRows = localLatest.rows.length > 0 ? localLatest.rows : this.l2MainRows;
            }

            if (!this.isOwnershipValid(gate)) {
                return {
                    mode: 'atomic_replace',
                    targetSeq: this.latestMainSeq,
                    windowEpoch: this.windowEpoch,
                    issuedAt: this.now(),
                    reachedServerLatest: false,
                };
            }

            this.l2MainRows = latestRows;
            const latestRow =
                latestRows.length > 0 ? latestRows[latestRows.length - 1] : null;
            const actualCoversLatest =
                this.latestMainSeq === 0 ||
                (latestRow !== null && latestRow.mainSeq >= this.latestMainSeq);
            const actualHasMoreNewer =
                latestRow !== null &&
                this.latestMainSeq > 0 &&
                latestRow.mainSeq < this.latestMainSeq;

            if (latestRow) {
                this.pinnedVisibleRange = {
                    topSeq: latestRow.mainSeq,
                    bottomSeq: latestRow.mainSeq,
                };
            }

            // P0-3 / R7: NEVER fabricate `Following` or `v = 0` when offline/missing server latest!
            if (actualCoversLatest && !actualHasMoreNewer) {
                this.readingState = transitionOnUserJumpOrBottomReach(
                    {
                        ...this.readingState,
                        windowEpoch: this.windowEpoch - 1,
                        bottomVisibleBoundary: {
                            mainId: latestRow?.id ?? null,
                            mainSeq: latestRow?.mainSeq ?? this.latestMainSeq,
                            readableThrough: this.totalReadable,
                        },
                    },
                    {
                        hasMoreNewer: false,
                        coversLatestMainSeq: true,
                        isAtBottom: true,
                        latestMainRow: latestRow,
                        isJumpToLatestAction: true,
                    },
                );
                this.readingState.windowEpoch = this.windowEpoch;
            } else {
                const boundary: BottomVisibleBoundary = {
                    mainId: latestRow?.id ?? null,
                    mainSeq: latestRow?.mainSeq ?? 0,
                    readableThrough: latestRow?.readableThrough ?? 0,
                };
                this.readingState = {
                    ...this.readingState,
                    mode: 'ReadingHistory',
                    followLatest: false,
                    anchorMainId: latestRow?.id ?? this.readingState.anchorMainId,
                    anchorMainSeq: latestRow?.mainSeq ?? this.readingState.anchorMainSeq,
                    offsetFromVisibleTop: 0,
                    bottomVisibleBoundary: boundary,
                    pendingRestorePosition: null,
                    windowEpoch: this.windowEpoch,
                    activeAnchorTransaction: latestRow
                        ? {
                              token: `jump:${this.windowEpoch}:${latestRow.mainSeq}`,
                              reason: 'jump',
                              itemId: latestRow.id,
                              targetViewportY: 0,
                              windowEpoch: this.windowEpoch,
                          }
                        : null,
                    unreadBelowCount: computeUnreadBelowCount(
                        this.totalReadable,
                        boundary.readableThrough,
                    ),
                };
            }

            const hint: JumpToBottomHint = {
                mode: 'atomic_replace',
                targetSeq: latestRow?.mainSeq ?? this.latestMainSeq,
                windowEpoch: this.windowEpoch,
                issuedAt: this.now(),
                reachedServerLatest: actualCoversLatest && !actualHasMoreNewer,
            };
            this.lastJumpHint = hint;
            this.emit();
            return hint;
        } finally {
            if (!this.isEpochStale(capturedEpoch)) {
                this.isJumping = false;
                this.emit();
            }
        }
    }

    // ========================================================================
    // Deferred Minimap Landmarks (P1-3 / R15) & Far Jump (`jumpToMainSeq`)
    // ========================================================================

    notifyFirstStableFrame(): Promise<void> {
        if (!this.firstStableFrameNotified) {
            this.firstStableFrameNotified = true;
            this.emit();
        }
        return this.loadLandmarksAfterFirstStableFrame();
    }

    /**
     * P1-3 / R15: Separated historical vs incremental landmark cursors.
     * - First call loads latest `limit` landmarks and sets both historical cursor & incremental cursor.
     * - Subsequent calls perform incremental refresh (`afterChangeSeq: landmarksAppliedChangeCursor`),
     *   advancing `landmarksAppliedChangeCursor` ONLY to `items[items.length - 1].changeSeq` when
     *   `hasMore === true`, and ONLY to `snapshotChangeSeq` when `hasMore === false` — NEVER skipping items!
     */
    async loadLandmarksAfterFirstStableFrame(limit = 100): Promise<void> {
        if (!this.firstStableFrameNotified) {
            return;
        }
        if (this.inFlightLandmarks) {
            return this.inFlightLandmarks;
        }
        if (!this.isOnline || this.mainResetState !== 'ready') return;

        const gate = this.createGate({
            cacheEpoch: this.cacheEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            requireOpen: true,
            requireMainReady: true,
        });

        const work = (async () => {
            this.landmarksLoading = true;
            this.emit();
            try {
                const isIncremental =
                    this.landmarksLoaded && this.landmarksAppliedChangeCursor !== '0';
                const res = await this.remote.getLandmarks({
                    sessionId: this.sessionId,
                    ...(isIncremental
                        ? { afterChangeSeq: this.landmarksAppliedChangeCursor }
                        : {}),
                    limit,
                });
                if (!this.isOwnershipValid(gate)) return;

                if (!isIncremental) {
                    this.landmarks = res.items.map((l) => ({ ...l }));
                    this.landmarksHasMoreOlder = res.hasMore;
                    this.landmarksHistoryNextBeforeSeq = res.nextBeforeSeq;
                    this.landmarksAppliedChangeCursor = res.snapshotChangeSeq;
                    this.landmarksObservedWatermark = res.snapshotChangeSeq;
                    this.landmarksHasMoreIncremental = false;
                } else {
                    const byId = new Map<string, LandmarkItemV2>(
                        this.landmarks.map((l) => [l.mainId, l]),
                    );
                    for (const item of res.items) {
                        byId.set(item.mainId, { ...item });
                    }
                    this.landmarks = [...byId.values()].sort((a, b) => a.mainSeq - b.mainSeq);
                    this.landmarksObservedWatermark = maxDecimalSeq(
                        this.landmarksObservedWatermark,
                        res.snapshotChangeSeq,
                    );
                    if (res.hasMore && res.items.length > 0) {
                        // Advance incremental cursor STRICTLY to the last returned item's changeSeq!
                        this.landmarksAppliedChangeCursor = maxDecimalSeq(
                            this.landmarksAppliedChangeCursor,
                            res.items[res.items.length - 1].changeSeq,
                        );
                        this.landmarksHasMoreIncremental = true;
                    } else if (!res.hasMore) {
                        this.landmarksAppliedChangeCursor = maxDecimalSeq(
                            this.landmarksAppliedChangeCursor,
                            res.snapshotChangeSeq,
                        );
                        this.landmarksHasMoreIncremental = false;
                    }
                }
                this.landmarksLoaded = true;
                await this.persistLandmarksState(gate);
            } finally {
                if (!this.isEpochStale(gate.cacheEpoch)) {
                    this.landmarksLoading = false;
                    this.emit();
                }
            }
        })();

        this.inFlightLandmarks = work;
        try {
            await work;
        } finally {
            if (this.inFlightLandmarks === work) {
                this.inFlightLandmarks = null;
            }
        }
    }

    /**
     * P1-3: Historical backward landmark paging. NEVER advances `landmarksAppliedChangeCursor`!
     */
    async loadOlderLandmarks(limit = 100): Promise<boolean> {
        if (
            !this.landmarksHasMoreOlder ||
            !this.landmarksHistoryNextBeforeSeq ||
            !this.isOnline ||
            this.mainResetState !== 'ready'
        ) {
            return false;
        }
        const gate = this.createGate({
            cacheEpoch: this.cacheEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            requireOpen: true,
            requireMainReady: true,
        });
        this.landmarksLoading = true;
        this.emit();
        try {
            const res = await this.remote.getLandmarks({
                sessionId: this.sessionId,
                beforeSeq: this.landmarksHistoryNextBeforeSeq,
                limit,
            });
            if (!this.isOwnershipValid(gate)) return false;

            const byId = new Map<string, LandmarkItemV2>(
                this.landmarks.map((l) => [l.mainId, l]),
            );
            for (const item of res.items) {
                const existing = byId.get(item.mainId);
                if (!existing || item.rowRevision >= existing.rowRevision) {
                    byId.set(item.mainId, { ...item });
                }
            }
            this.landmarks = [...byId.values()].sort((a, b) => a.mainSeq - b.mainSeq);
            this.landmarksHasMoreOlder = res.hasMore;
            this.landmarksHistoryNextBeforeSeq = res.nextBeforeSeq;
            // Historical pagination only updates observed watermark, NEVER falsely advances incremental applied cursor!
            this.landmarksObservedWatermark = maxDecimalSeq(
                this.landmarksObservedWatermark,
                res.snapshotChangeSeq,
            );
            await this.persistLandmarksState(gate);
            this.emit();
            return res.items.length > 0;
        } finally {
            if (!this.isEpochStale(gate.cacheEpoch)) {
                this.landmarksLoading = false;
                this.emit();
            }
        }
    }

    private async persistLandmarksState(gate: RequestOwnershipGate): Promise<void> {
        const landmarksState: V2LandmarksCacheState = {
            items: this.landmarks.map((l) => ({ ...l })),
            appliedChangeCursor: this.landmarksAppliedChangeCursor,
            observedWatermark: this.landmarksObservedWatermark,
            historyNextBeforeSeq: this.landmarksHistoryNextBeforeSeq,
            hasMoreOlder: this.landmarksHasMoreOlder,
            updatedAt: this.now(),
        };
        const res = await this.repository.updateSessionStateAtomic({
            accountKey: this.accountKey,
            sessionId: this.sessionId,
            expectedCacheEpoch: gate.cacheEpoch,
            expectedResetState: 'ready',
            patch: { landmarksState },
        });
        if (!res.committed && res.reason === 'stale_cache_epoch') {
            this.handleCacheEpochAdvanced(res.currentEpoch, { fromSelfClear: false });
        }
    }

    async jumpToMainSeq(
        targetSeq: MainSeq,
        limit = this.pageSize,
    ): Promise<{ landedSeq: MainSeqWatermark; anchorFound: boolean; windowEpoch: WindowEpoch }> {
        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        if (this.mainResetState !== 'ready') {
            return { landedSeq: 0, anchorFound: false, windowEpoch: this.windowEpoch };
        }
        this.userMovedSinceOpen = true;
        this.pendingMainWindowRecovery = null;
        this.windowEpoch += 1;
        const capturedWindowEpoch = this.windowEpoch;
        const jumpGeneration = ++this.activeJumpGeneration;
        const gate = this.createGate({
            cacheEpoch: capturedEpoch,
            visitEpoch: capturedVisitEpoch,
            windowEpoch: capturedWindowEpoch,
            mainSyncEpoch: this.mainSyncEpoch,
            jumpGeneration,
            requireOpen: true,
            requireMainReady: true,
        });
        this.isJumping = true;
        this.emit();

        try {
            // 1. Already inside current L2 window -> pin without refetch!
            const inL2 = this.l2MainRows.find((r) => r.mainSeq === targetSeq);
            if (inL2) {
                this.applyJumpLanding(inL2, capturedWindowEpoch);
                this.emit();
                return {
                    landedSeq: inL2.mainSeq,
                    anchorFound: true,
                    windowEpoch: capturedWindowEpoch,
                };
            }

            // 2. Covered in local L1 contiguous coverage -> switch L2 atomically from local repo!
            const localAround = await this.repository.getMainRowsAroundSeq(
                this.accountKey,
                this.sessionId,
                targetSeq,
                limit,
            );
            if (!this.isOwnershipValid(gate)) {
                return { landedSeq: 0, anchorFound: false, windowEpoch: this.windowEpoch };
            }
            if (localAround.coverageRange && localAround.rows.length > 0) {
                this.l2MainRows = localAround.rows;
                const landed =
                    localAround.rows.find((r) => r.mainSeq === targetSeq) ??
                    this.findNearestRow(localAround.rows, targetSeq);
                if (landed) {
                    this.applyJumpLanding(landed, capturedWindowEpoch);
                    this.emit();
                    return {
                        landedSeq: landed.mainSeq,
                        anchorFound: landed.mainSeq === targetSeq,
                        windowEpoch: capturedWindowEpoch,
                    };
                }
            }

            // 3. Remote `around_seq` jump!
            if (!this.isOnline) {
                return { landedSeq: 0, anchorFound: false, windowEpoch: capturedWindowEpoch };
            }
            const page = await this.remote.getMainPage({
                sessionId: this.sessionId,
                mode: 'around_seq',
                seq: targetSeq,
                limit,
            });
            if (!this.isOwnershipValid(gate)) {
                return { landedSeq: 0, anchorFound: false, windowEpoch: this.windowEpoch };
            }

            const committed = await this.commitMainPageFromRemote(page, gate, {
                replaceL2Window: true,
                isLatestMode: false,
            });
            if (!committed || !this.isOwnershipValid(gate)) {
                return { landedSeq: 0, anchorFound: false, windowEpoch: this.windowEpoch };
            }

            const landed =
                this.l2MainRows.find((r) => r.mainSeq === targetSeq) ??
                this.findNearestRow(this.l2MainRows, targetSeq);
            if (landed) {
                this.applyJumpLanding(landed, capturedWindowEpoch);
            }
            this.emit();
            return {
                landedSeq: landed?.mainSeq ?? 0,
                anchorFound: Boolean(page.anchorFound),
                windowEpoch: capturedWindowEpoch,
            };
        } finally {
            if (!this.isEpochStale(capturedEpoch)) {
                this.isJumping = false;
                this.emit();
            }
        }
    }

    private findNearestRow(
        rows: readonly SessionMainMessageV2[],
        targetSeq: MainSeq,
    ): SessionMainMessageV2 | null {
        if (rows.length === 0) return null;
        let best = rows[0];
        let bestDist = Math.abs(best.mainSeq - targetSeq);
        for (let i = 1; i < rows.length; i++) {
            const dist = Math.abs(rows[i].mainSeq - targetSeq);
            if (dist < bestDist) {
                best = rows[i];
                bestDist = dist;
            }
        }
        return best;
    }

    private applyJumpLanding(landed: SessionMainMessageV2, windowEpoch: WindowEpoch): void {
        const atLatest = landed.mainSeq >= this.latestMainSeq && this.latestMainSeq > 0;
        const tx: AnchorTransaction = {
            token: `jump:${windowEpoch}:${landed.mainSeq}`,
            reason: 'jump',
            itemId: landed.id,
            targetViewportY: 0,
            windowEpoch,
        };
        this.pinnedVisibleRange = { topSeq: landed.mainSeq, bottomSeq: landed.mainSeq };
        this.readingState = {
            ...this.readingState,
            mode: atLatest ? 'Following' : 'ReadingHistory',
            followLatest: atLatest,
            anchorMainId: landed.id,
            anchorMainSeq: landed.mainSeq,
            offsetFromVisibleTop: 0,
            bottomVisibleBoundary: {
                mainId: landed.id,
                mainSeq: landed.mainSeq,
                readableThrough: landed.readableThrough,
            },
            pendingRestorePosition: null,
            windowEpoch,
            activeAnchorTransaction: tx,
            unreadBelowCount: atLatest
                ? 0
                : computeUnreadBelowCount(this.totalReadable, landed.readableThrough),
        };
    }

    // ========================================================================
    // Turn Expansion, Bounded Process L2 & On-Demand `v4:process` (P0-2 / P1-2)
    // ========================================================================

    async toggleTurnExpand(turnId: string, expanded?: boolean): Promise<void> {
        const isCurrentlyExpanded = getEffectiveExpandedTurnIds(this.expansionState).has(turnId);
        const target = expanded ?? !isCurrentlyExpanded;
        if (target) {
            await this.expandTurn(turnId);
        } else {
            this.collapseTurn(turnId);
        }
    }

    async expandTurn(turnId: string, limit = this.processPageSize): Promise<void> {
        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'manual_toggle',
            turnId,
            expanded: true,
        });
        this.processErrorsByTurn.delete(turnId);
        this.markTurnUsed(turnId);
        this.emit();

        // Unified expand hydration (identical for manual & auto expand — P1-2)
        await this.hydrateTurnProcessWindowFromLocal(turnId, capturedEpoch, capturedVisitEpoch);
        this.emit();

        await this.ensureProcessSubscriptionAndSnapshot(
            turnId,
            capturedEpoch,
            capturedVisitEpoch,
            limit,
        );
    }

    collapseTurn(turnId: string): void {
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'manual_toggle',
            turnId,
            expanded: false,
        });
        this.clearProcessCatchUpRetryTimer(turnId);
        this.clearProcessResetPeerTimer(turnId);
        this.processCatchUpRetryAttemptByTurn.delete(turnId);
        this.pendingProcessWindowRecoveryByTurn.delete(turnId);
        this.lastProcessCatchUpErrorGenByTurn.delete(turnId);
        this.unsubscribeTurnProcess(turnId);
        // P1-2: Reclaim in-memory process rows upon collapse (L1 repository retains persisted rows!)
        this.evictTurnProcessFromMemory(turnId);
        this.emit();
    }

    onUserSentMessage(): void {
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'user_sent_message',
        });
        this.pruneUnexpandedProcessSubscriptions();
        this.emit();
    }

    onSessionLifecycle(
        event: 'navigate_away' | 'file_preview' | 'approval_modal' | 'app_background',
    ): void {
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'session_lifecycle',
            event,
        });
        this.pruneUnexpandedProcessSubscriptions();
        if (event === 'navigate_away') {
            this.isOpen = false;
            this.activeBootstrapOwner = null;
            this.firstStableFrameNotified = false;
            this.clearAllRecoveryTimers();
            this.disconnectWs();
        }
        this.emit();
    }

    private markTurnUsed(turnId: string): void {
        const idx = this.processExpandedOrder.indexOf(turnId);
        if (idx !== -1) this.processExpandedOrder.splice(idx, 1);
        this.processExpandedOrder.push(turnId);
    }

    private evictTurnProcessFromMemory(turnId: string): void {
        this.processByTurn.delete(turnId);
        const idx = this.processExpandedOrder.indexOf(turnId);
        if (idx !== -1) this.processExpandedOrder.splice(idx, 1);
    }

    private enforceProcessL2Budgets(
        activeTurnId: string,
        preferKeepSide: 'older' | 'newer' = 'newer',
    ): void {
        // 1. Per-turn bounded window (`processL2MaxRowsPerTurn`)
        const turnMap = this.processByTurn.get(activeTurnId);
        if (turnMap && turnMap.size > this.processL2MaxRowsPerTurn) {
            const sorted = [...turnMap.values()].sort((a, b) => a.processSeq - b.processSeq);
            const kept =
                preferKeepSide === 'older'
                    ? sorted.slice(0, this.processL2MaxRowsPerTurn)
                    : sorted.slice(sorted.length - this.processL2MaxRowsPerTurn);
            const nextMap = new Map<string, SessionProcessMessageV2>();
            for (const r of kept) nextMap.set(r.id, r);
            this.processByTurn.set(activeTurnId, nextMap);
        }

        // 2. Global budget across all expanded turns (`processL2GlobalMaxRows`) — S3-B:
        // Continue scanning across all other evictable turns instead of stopping when the oldest has 1 row!
        let total = 0;
        for (const map of this.processByTurn.values()) total += map.size;
        while (total > this.processL2GlobalMaxRows) {
            const evictableTurn = this.processExpandedOrder.find((id) => {
                if (id === activeTurnId) return false;
                const map = this.processByTurn.get(id);
                return map !== undefined && map.size > 1;
            });
            if (!evictableTurn) break;
            const oldestMap = this.processByTurn.get(evictableTurn);
            if (!oldestMap || oldestMap.size <= 1) break;
            const sorted = [...oldestMap.values()].sort((a, b) => a.processSeq - b.processSeq);
            const dropCount = Math.min(
                sorted.length - 1,
                total - this.processL2GlobalMaxRows,
            );
            for (let i = 0; i < dropCount; i++) {
                oldestMap.delete(sorted[i].id);
            }
            total -= dropCount;
        }
    }

    /**
     * P0-2 / R5: Authorized latestTurn auto-expand strictly verifies `isOpen`, `capturedEpoch`,
     * and `capturedVisitEpoch` before updating expansion state or opening `v4:process`!
     */
    private reconcileLatestTurnExpansionState(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): boolean {
        if (
            !this.latestTurn ||
            !this.isOpen ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch
        ) {
            return false;
        }
        const prevState = this.expansionState;
        const prevExpanded = getEffectiveExpandedTurnIds(prevState);
        const nextState = reduceExpansionState(prevState, {
            type: 'latest_turn_observed',
            latestTurn: this.latestTurn,
        });
        this.expansionState = nextState;
        const nextExpanded = getEffectiveExpandedTurnIds(nextState);
        const newlyExpanded = [...nextExpanded].filter((id) => !prevExpanded.has(id));
        if (nextState !== prevState) {
            for (const tid of newlyExpanded) this.markTurnUsed(tid);
            return true;
        }
        return false;
    }

    private async applyLatestTurnAutoExpand(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): Promise<void> {
        if (
            !this.latestTurn ||
            !this.isOpen ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch
        ) {
            return;
        }
        if (this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch)) {
            this.emit();
        }
        await this.syncProcessSubscriptionsToExpansionState(capturedEpoch, capturedVisitEpoch);
    }

    private async hydrateTurnProcessWindowFromLocal(
        turnId: string,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): Promise<void> {
        // V2: Capture full process gate INCLUDING `processSyncEpoch` & `expandGeneration`!
        const capturedExpandGen = this.expandGenerationByTurn.get(turnId) ?? 0;
        const capturedProcessSyncEpoch = this.getProcessSyncEpoch(turnId);
        const gate = this.createGate({
            cacheEpoch: capturedEpoch,
            visitEpoch: capturedVisitEpoch,
            turnId,
            processSyncEpoch: capturedProcessSyncEpoch,
            expandGeneration: capturedExpandGen,
            requireOpen: true,
        });

        const [windowRes, state] = await Promise.all([
            this.repository.getProcessRowsWindow
                ? this.repository.getProcessRowsWindow(this.accountKey, this.sessionId, turnId, {
                      mode: 'latest',
                      limit: this.processL2MaxRowsPerTurn,
                  })
                : this.repository
                      .getProcessRows(this.accountKey, this.sessionId, turnId)
                      .then((rows) => ({
                          rows: rows.slice(Math.max(0, rows.length - this.processL2MaxRowsPerTurn)),
                          hasMoreOlderInCache: rows.length > this.processL2MaxRowsPerTurn,
                          hasMoreNewerInCache: false,
                      })),
            this.repository.getTurnProcessState(this.accountKey, this.sessionId, turnId),
        ]);

        // V2 / U2-B: Verify full gate (including `processSyncEpoch`) before queuing publish!
        if (
            !this.isOwnershipValid(gate) ||
            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
        ) {
            return;
        }

        // V2: Publish through `enqueueProcessCommit` and strictly prevent regressing newer state/cursors!
        await this.enqueueProcessCommit(turnId, async () => {
            if (
                !this.isOwnershipValid(gate) ||
                !getEffectiveExpandedTurnIds(this.expansionState).has(turnId) ||
                this.processResetBarrierByTurn.has(turnId)
            ) {
                return;
            }
            const currentDurableCursor = this.processAppliedCursorByTurn.get(turnId) ?? '0';
            const currentProjectionCursor = this.processProjectionCursorByTurn.get(turnId) ?? '0';
            const existingMap = this.processByTurn.get(turnId);

            if (!state) {
                if ((existingMap?.size ?? 0) > 0) {
                    return;
                }
                if (
                    (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready' &&
                    windowRes.rows.length > 0
                ) {
                    const map = new Map<string, SessionProcessMessageV2>();
                    for (const r of windowRes.rows) {
                        map.set(r.id, deepCloneV2(r));
                    }
                    this.processByTurn.set(turnId, map);
                    this.enforceProcessL2Budgets(turnId);
                }
                return;
            }

            // Never regress durable/projection cursors if a newer WS/snapshot/reset already committed!
            if (
                compareDecimalSeq(currentDurableCursor, state.appliedChangeCursor) > 0 ||
                compareDecimalSeq(currentProjectionCursor, state.appliedChangeCursor) > 0
            ) {
                return;
            }

            const projectionAdvanced =
                compareDecimalSeq(state.appliedChangeCursor, currentProjectionCursor) > 0;
            this.alignTurnProcessStateFromDurable(state);
            this.processProjectionCursorByTurn.set(
                turnId,
                maxDecimalSeq(currentProjectionCursor, state.appliedChangeCursor),
            );

            // P0-1 / R3 / V2: Only populate when ready AND (empty OR strictly fresher than current projection)!
            if (
                (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready' &&
                windowRes.rows.length > 0 &&
                ((existingMap?.size ?? 0) === 0 || projectionAdvanced)
            ) {
                const map = new Map<string, SessionProcessMessageV2>();
                for (const r of windowRes.rows) {
                    map.set(r.id, deepCloneV2(r));
                }
                this.processByTurn.set(turnId, map);
                this.enforceProcessL2Budgets(turnId);
            }
        });
    }

    private async syncProcessSubscriptionsToExpansionState(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): Promise<void> {
        this.pruneUnexpandedProcessSubscriptions();
        if (
            !this.isOnline ||
            !this.isOpen ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch
        ) {
            return;
        }
        const expanded = getEffectiveExpandedTurnIds(this.expansionState);
        for (const turnId of expanded) {
            if (
                !this.isOpen ||
                this.isEpochStale(capturedEpoch) ||
                this.expansionState.visitEpoch !== capturedVisitEpoch
            ) {
                return;
            }
            const owner = this.processOwnerByTurn.get(turnId);
            if (!owner || owner.state !== 'ready' || owner.sub === null) {
                try {
                    // P1-2: Run IDENTICAL hydration + subscription protocol for auto & manual expand!
                    await this.hydrateTurnProcessWindowFromLocal(
                        turnId,
                        capturedEpoch,
                        capturedVisitEpoch,
                    );
                    await this.ensureProcessSubscriptionAndSnapshot(
                        turnId,
                        capturedEpoch,
                        capturedVisitEpoch,
                        this.processPageSize,
                    );
                } catch {
                    // Recorded in `processErrorsByTurn`
                }
            }
        }
    }

    private pruneUnexpandedProcessSubscriptions(): void {
        const expanded = getEffectiveExpandedTurnIds(this.expansionState);
        for (const turnId of [...this.processOwnerByTurn.keys()]) {
            if (!expanded.has(turnId)) {
                this.unsubscribeTurnProcess(turnId);
                this.evictTurnProcessFromMemory(turnId);
            }
        }
    }

    private disposeProcessExpandOwner(owner: ProcessExpandOwner): void {
        if (owner.ackTimer !== null) {
            clearTimeout(owner.ackTimer);
            owner.ackTimer = null;
        }
        if (owner.sub) {
            owner.sub.unsubscribe();
            owner.sub = null;
        }
        owner.buffer = null;
        if (owner.resolveAck) {
            const fn = owner.resolveAck;
            owner.resolveAck = null;
            owner.rejectAck = null;
            fn();
        }
        owner.inFlightPromise = null;
    }

    private unsubscribeTurnProcess(turnId: string): void {
        this.clearProcessCatchUpRetryTimer(turnId);
        this.clearProcessResetPeerTimer(turnId);
        this.pendingProcessWindowRecoveryByTurn.delete(turnId);
        this.expandGenerationByTurn.set(turnId, (this.expandGenerationByTurn.get(turnId) ?? 0) + 1);
        const owner = this.processOwnerByTurn.get(turnId);
        this.processOwnerByTurn.delete(turnId);
        if (owner) {
            this.disposeProcessExpandOwner(owner);
        }
    }

    private getProcessSyncEpoch(turnId: string): number {
        return this.processSyncEpochByTurn.get(turnId) ?? 1;
    }

    private bumpProcessSyncEpoch(turnId: string): number {
        const next = this.getProcessSyncEpoch(turnId) + 1;
        this.processSyncEpochByTurn.set(turnId, next);
        return next;
    }

    private async ensureProcessSubscriptionAndSnapshot(
        turnId: string,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
        limit: number,
    ): Promise<void> {
        if (
            this.disposed ||
            !this.isOpen ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch ||
            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId) ||
            !this.isOnline
        ) {
            return;
        }

        const existingOwner = this.processOwnerByTurn.get(turnId);
        if (existingOwner?.inFlightPromise) {
            return existingOwner.inFlightPromise;
        }
        if (existingOwner && existingOwner.state === 'ready' && existingOwner.sub !== null) {
            if (
                this.needsProcessCatchUpByTurn.has(turnId) ||
                (this.processResetStateByTurn.get(turnId) ?? 'ready') !== 'ready'
            ) {
                await this.catchUpProcessChanges(turnId, limit);
            }
            return;
        }

        if (existingOwner) {
            this.unsubscribeTurnProcess(turnId);
        }

        const generation = (this.expandGenerationByTurn.get(turnId) ?? 0) + 1;
        this.expandGenerationByTurn.set(turnId, generation);

        const owner: ProcessExpandOwner = {
            turnId,
            generation,
            capturedEpoch,
            capturedVisitEpoch,
            state: 'subscribing',
            hasReceivedInitialAck: false,
            sub: null,
            buffer: [],
            resolveAck: null,
            rejectAck: null,
            ackTimer: null,
            inFlightPromise: null,
        };
        this.processOwnerByTurn.set(turnId, owner);
        this.emit();

        const isCurrentOwner = (): boolean =>
            !this.disposed &&
            this.isOpen &&
            this.processOwnerByTurn.get(turnId) === owner &&
            !this.isEpochStale(capturedEpoch) &&
            this.expansionState.visitEpoch === capturedVisitEpoch &&
            getEffectiveExpandedTurnIds(this.expansionState).has(turnId);

        const work = (async () => {
            let ackSettled = false;
            try {
                // Step 1: Subscribe to `v4:process` and await FIRST `subscribe_ack` with cancellable timeout (P0-2)!
                const ackPromise = new Promise<void>((resolve, reject) => {
                    owner.resolveAck = () => {
                        if (!ackSettled) {
                            ackSettled = true;
                            if (owner.ackTimer !== null) {
                                clearTimeout(owner.ackTimer);
                                owner.ackTimer = null;
                            }
                            owner.resolveAck = null;
                            owner.rejectAck = null;
                            resolve();
                        }
                    };
                    owner.rejectAck = (err: Error) => {
                        if (!ackSettled) {
                            ackSettled = true;
                            if (owner.ackTimer !== null) {
                                clearTimeout(owner.ackTimer);
                                owner.ackTimer = null;
                            }
                            owner.resolveAck = null;
                            owner.rejectAck = null;
                            reject(err);
                        }
                    };
                    owner.ackTimer = setTimeout(() => {
                        owner.rejectAck?.(
                            new Error(
                                `v4:process initial subscribe_ack timed out after ${this.processInitialAckTimeoutMs}ms for turn ${turnId}`,
                            ),
                        );
                    }, this.processInitialAckTimeoutMs);
                });

                owner.sub = this.remote.subscribeProcess(this.sessionId, turnId, (event) => {
                    if (this.isEpochStale(capturedEpoch)) return;
                    if (this.processOwnerByTurn.get(turnId) !== owner) return;

                    if (event.kind === 'subscribe_ack') {
                        this.processObservedWatermarkByTurn.set(
                            turnId,
                            maxDecimalSeq(
                                this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                                event.ackProcessChangeSeq,
                            ),
                        );
                        if (!owner.hasReceivedInitialAck) {
                            // First ACK unlocks snapshot barrier!
                            owner.hasReceivedInitialAck = true;
                            owner.resolveAck?.();
                            return;
                        }
                        // P0-2 / R4: Subsequent RECONNECT ACK MUST enter real catch-up path!
                        if (owner.buffer !== null) {
                            owner.buffer.push(event);
                        } else {
                            void this.enqueueProcessCommit(turnId, () =>
                                this.applyProcessWsEvent(event, capturedEpoch, capturedVisitEpoch),
                            );
                        }
                        return;
                    }

                    if (owner.buffer !== null) {
                        owner.buffer.push(event);
                    } else {
                        void this.enqueueProcessCommit(turnId, () =>
                            this.applyProcessWsEvent(event, capturedEpoch, capturedVisitEpoch),
                        );
                    }
                });

                await ackPromise;
                if (!isCurrentOwner()) {
                    this.disposeProcessExpandOwner(owner);
                    if (this.processOwnerByTurn.get(turnId) === owner) {
                        this.processOwnerByTurn.delete(turnId);
                    }
                    return;
                }

                // P0-1 / R3: If persisted turn process resetState is NOT ready, run recovery path directly!
                if ((this.processResetStateByTurn.get(turnId) ?? 'ready') !== 'ready') {
                    owner.state = 'snapshot_loading';
                    this.emit();
                    owner.buffer = null;
                    await this.catchUpProcessChanges(turnId, limit);
                    if (isCurrentOwner() && (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready') {
                        owner.state = 'ready';
                        this.processErrorsByTurn.set(turnId, null);
                        this.emit();
                    }
                    return;
                }

                // Step 2: Fetch process barrier snapshot after initial ACK.
                owner.state = 'snapshot_loading';
                this.emit();
                const capturedProcessSyncEpoch = this.getProcessSyncEpoch(turnId);
                const pageGate = this.createGate({
                    cacheEpoch: capturedEpoch,
                    visitEpoch: capturedVisitEpoch,
                    turnId,
                    processSyncEpoch: capturedProcessSyncEpoch,
                    expandGeneration: generation,
                    requireOpen: true,
                    requireProcessReady: true,
                });
                const page = await this.remote.getProcessPage({
                    sessionId: this.sessionId,
                    turnId,
                    mode: 'latest',
                    limit,
                });

                if (!isCurrentOwner() || !this.isOwnershipValid(pageGate)) {
                    this.disposeProcessExpandOwner(owner);
                    if (this.processOwnerByTurn.get(turnId) === owner) {
                        this.processOwnerByTurn.delete(turnId);
                    }
                    return;
                }

                const committed = await this.commitProcessPageFromRemote(turnId, page, pageGate);
                if (!committed || !isCurrentOwner() || !this.isOwnershipValid(pageGate)) {
                    this.disposeProcessExpandOwner(owner);
                    if (this.processOwnerByTurn.get(turnId) === owner) {
                        this.processOwnerByTurn.delete(turnId);
                    }
                    return;
                }

                // Step 3: Drain ONLY this owner's buffered events after durable snapshot commit.
                const buffered = owner.buffer ?? [];
                owner.buffer = null;
                for (const ev of buffered) {
                    if (!isCurrentOwner() || !this.isOwnershipValid(pageGate)) break;
                    await this.enqueueProcessCommit(turnId, () =>
                        this.applyProcessWsEvent(ev, capturedEpoch, capturedVisitEpoch),
                    );
                }

                // P0-2: Re-check observed vs applied right before marking ready!
                const obs = this.processObservedWatermarkByTurn.get(turnId) ?? '0';
                const app = this.processAppliedCursorByTurn.get(turnId) ?? '0';
                if (compareDecimalSeq(obs, app) > 0) {
                    this.needsProcessCatchUpByTurn.add(turnId);
                }
                if (isCurrentOwner() && this.needsProcessCatchUpByTurn.has(turnId)) {
                    await this.catchUpProcessChanges(turnId, limit);
                }

                if (isCurrentOwner()) {
                    owner.state = 'ready';
                    this.processErrorsByTurn.set(turnId, null);
                    this.emit();
                } else {
                    this.disposeProcessExpandOwner(owner);
                }
            } catch (err) {
                this.disposeProcessExpandOwner(owner);
                if (
                    this.processOwnerByTurn.get(turnId) === owner &&
                    !this.disposed &&
                    !this.isEpochStale(capturedEpoch) &&
                    this.expansionState.visitEpoch === capturedVisitEpoch
                ) {
                    owner.state = 'failed';
                    this.recordProcessError(
                        turnId,
                        err instanceof Error ? err.message : String(err),
                        false,
                    );
                    this.emit();
                }
                throw err;
            }
        })();

        owner.inFlightPromise = work;
        try {
            await work;
        } finally {
            if (owner.inFlightPromise === work) {
                owner.inFlightPromise = null;
            }
        }
    }

    async loadOlderProcessPage(turnId: string, limit = this.processPageSize): Promise<boolean> {
        if (!this.isOnline || (this.processResetStateByTurn.get(turnId) ?? 'ready') !== 'ready') {
            return false;
        }
        const rows = this.getSortedProcessRowsForTurn(turnId);
        if (rows.length === 0) return false;
        const firstSeq = rows[0].processSeq;
        if (firstSeq <= 1) return false;

        const gate = this.createGate({
            cacheEpoch: this.cacheEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            turnId,
            processSyncEpoch: this.getProcessSyncEpoch(turnId),
            expandGeneration: this.expandGenerationByTurn.get(turnId) ?? 0,
            requireOpen: true,
            requireProcessReady: true,
        });

        const page = await this.remote.getProcessPage({
            sessionId: this.sessionId,
            turnId,
            mode: 'before_seq',
            seq: firstSeq,
            limit,
        });
        if (!this.isOwnershipValid(gate) || page.items.length === 0) {
            return false;
        }
        const committed = await this.commitProcessPageFromRemote(turnId, page, gate, {
            isOlderPage: true,
        });
        if (committed) {
            this.emit();
        }
        return committed;
    }

    /**
     * S3-B: Downward process pagination symmetric to `loadOlderProcessPage()`.
     * Serves contiguous newer rows from local L1 if covered, otherwise fetches `after_seq`.
     */
    async loadNewerProcessPage(turnId: string, limit = this.processPageSize): Promise<boolean> {
        if ((this.processResetStateByTurn.get(turnId) ?? 'ready') !== 'ready') {
            return false;
        }
        const rows = this.getSortedProcessRowsForTurn(turnId);
        if (rows.length === 0) return false;
        const lastSeq = rows[rows.length - 1].processSeq;
        const latestSeq = this.processLatestSeqByTurn.get(turnId) ?? lastSeq;
        if (latestSeq > 0 && lastSeq >= latestSeq) return false;

        const gate = this.createGate({
            cacheEpoch: this.cacheEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            turnId,
            processSyncEpoch: this.getProcessSyncEpoch(turnId),
            expandGeneration: this.expandGenerationByTurn.get(turnId) ?? 0,
            requireOpen: true,
            requireProcessReady: true,
        });

        // 1. Try local contiguous L1 coverage first (never bridge across a gap!)
        const localCoverage = this.processCoverageByTurn.get(turnId) ?? [];
        const covering = localCoverage.find(
            (r) => lastSeq >= r.coveredFromProcessSeq && lastSeq <= r.coveredToProcessSeq,
        );
        if (covering && covering.coveredToProcessSeq > lastSeq) {
            const localFrom = lastSeq + 1;
            const localTo = Math.min(covering.coveredToProcessSeq, lastSeq + limit);
            if (localTo >= localFrom) {
                const localRows = await this.repository.getProcessRows(
                    this.accountKey,
                    this.sessionId,
                    turnId,
                    { fromProcessSeq: localFrom, toProcessSeq: localTo },
                );
                if (!this.isOwnershipValid(gate)) return false;
                if (localRows.length > 0) {
                    await this.enqueueProcessCommit(turnId, async () => {
                        if (!this.isOwnershipValid(gate)) return;
                        for (const row of localRows) {
                            this.upsertProcessRowInMemory(turnId, row);
                        }
                        this.enforceProcessL2Budgets(turnId, 'newer');
                        this.emit();
                    });
                    return true;
                }
            }
        }

        // 2. Otherwise fetch from remote `after_seq`
        if (!this.isOnline) return false;
        const page = await this.remote.getProcessPage({
            sessionId: this.sessionId,
            turnId,
            mode: 'after_seq',
            seq: lastSeq,
            limit,
        });
        if (!this.isOwnershipValid(gate) || page.items.length === 0) {
            return false;
        }
        const committed = await this.commitProcessPageFromRemote(turnId, page, gate, {
            isNewerPage: true,
        });
        if (committed) {
            this.emit();
        }
        return committed;
    }

    /**
     * S3-B: Atomically switches a turn's process L2 window back to its latest contiguous tail.
     */
    async jumpToLatestProcessWindow(turnId: string, limit = this.processPageSize): Promise<boolean> {
        if ((this.processResetStateByTurn.get(turnId) ?? 'ready') !== 'ready') {
            return false;
        }
        const gate = this.createGate({
            cacheEpoch: this.cacheEpoch,
            visitEpoch: this.expansionState.visitEpoch,
            turnId,
            processSyncEpoch: this.getProcessSyncEpoch(turnId),
            expandGeneration: this.expandGenerationByTurn.get(turnId) ?? 0,
            requireOpen: true,
            requireProcessReady: true,
        });

        const latestSeq = this.processLatestSeqByTurn.get(turnId) ?? 0;
        const localCoverage = this.processCoverageByTurn.get(turnId) ?? [];
        const coversLatestLocally =
            latestSeq > 0 &&
            localCoverage.some(
                (r) => latestSeq >= r.coveredFromProcessSeq && latestSeq <= r.coveredToProcessSeq,
            );

        if (coversLatestLocally) {
            const windowRes = this.repository.getProcessRowsWindow
                ? await this.repository.getProcessRowsWindow(this.accountKey, this.sessionId, turnId, {
                      mode: 'latest',
                      limit: Math.min(limit, this.processL2MaxRowsPerTurn),
                  })
                : {
                      rows: (
                          await this.repository.getProcessRows(
                              this.accountKey,
                              this.sessionId,
                              turnId,
                          )
                      ).slice(-Math.min(limit, this.processL2MaxRowsPerTurn)),
                      hasMoreOlderInCache: false,
                      hasMoreNewerInCache: false,
                  };
            if (!this.isOwnershipValid(gate)) return false;
            await this.enqueueProcessCommit(turnId, async () => {
                if (!this.isOwnershipValid(gate)) return;
                const map = new Map<string, SessionProcessMessageV2>();
                for (const row of windowRes.rows) {
                    map.set(row.id, deepCloneV2(row));
                }
                this.processByTurn.set(turnId, map);
                this.enforceProcessL2Budgets(turnId, 'newer');
                this.emit();
            });
            return true;
        }

        if (!this.isOnline) return false;
        const page = await this.remote.getProcessPage({
            sessionId: this.sessionId,
            turnId,
            mode: 'latest',
            limit,
        });
        if (!this.isOwnershipValid(gate)) return false;
        const committed = await this.commitProcessPageFromRemote(turnId, page, gate, {
            replaceWindow: true,
        });
        if (committed) {
            this.emit();
        }
        return committed;
    }

    private async commitProcessPageFromRemote(
        turnId: string,
        page: ProcessPageResponse,
        gate: RequestOwnershipGate,
        options?: { isOlderPage?: boolean; isNewerPage?: boolean; replaceWindow?: boolean },
    ): Promise<boolean> {
        return this.enqueueProcessCommit(turnId, async () => {
            if (!this.isOwnershipValid(gate)) return false;

            // P1-2: Determine whether previous cached process islands are covered using PERSISTED coverage + cursor!
            const persistedState = await this.repository.getTurnProcessState(
                this.accountKey,
                this.sessionId,
                turnId,
            );
            if (!this.isOwnershipValid(gate)) return false;

            const hadPersistedCache = Boolean(
                persistedState?.hasInitializedCursor &&
                    persistedState.coverageRanges.length > 0,
            );
            const minPersistedSeq = hadPersistedCache
                ? Math.min(...persistedState!.coverageRanges.map((r) => r.coveredFromProcessSeq))
                : Number.POSITIVE_INFINITY;

            const prevApplied = persistedState?.appliedChangeCursor ?? this.processAppliedCursorByTurn.get(turnId) ?? '0';
            const pageCoversAllPreviouslyCached =
                !options?.isOlderPage &&
                (!hadPersistedCache ||
                    (page.coveredFromProcessSeq > 0 &&
                        page.coveredFromProcessSeq <= minPersistedSeq));

            const nextApplied = pageCoversAllPreviouslyCached
                ? maxDecimalSeq(prevApplied, page.snapshotProcessChangeSeq)
                : prevApplied;
            const nextNeedsCatchUp =
                !pageCoversAllPreviouslyCached &&
                !options?.isOlderPage &&
                compareDecimalSeq(page.snapshotProcessChangeSeq, prevApplied) > 0;

            const incomingCoverage: ProcessCoverageRange | null =
                page.coveredFromProcessSeq > 0 &&
                page.coveredToProcessSeq >= page.coveredFromProcessSeq
                    ? {
                          coveredFromProcessSeq: page.coveredFromProcessSeq,
                          coveredToProcessSeq: page.coveredToProcessSeq,
                          snapshotProcessChangeSeq: pageCoversAllPreviouslyCached
                              ? nextApplied
                              : page.snapshotProcessChangeSeq,
                      }
                    : null;

            const existingPlacements = this.processPlacementsByTurn.get(turnId) ?? [];
            const mergedPlacements = options?.isOlderPage
                ? [...page.placements, ...existingPlacements]
                : page.placements;

            // P0-5: Persist to Repository FIRST, then publish winning rows + state into memory!
            const res = await this.repository.upsertProcessRowsAtomic({
                accountKey: this.accountKey,
                sessionId: this.sessionId,
                turnId,
                expectedCacheEpoch: gate.cacheEpoch,
                expectedResetState: 'ready',
                sourceSnapshotChangeSeq: page.snapshotProcessChangeSeq,
                rows: page.items,
                statePatch: {
                    incomingCoverage,
                    placements: mergedPlacements,
                    appliedChangeCursor: nextApplied,
                    observedHighWatermark: page.snapshotProcessChangeSeq,
                    latestProcessSeq: page.latestProcessSeq,
                    oldestProcessSeq: page.oldestProcessSeq,
                    hasInitializedCursor: pageCoversAllPreviouslyCached || hadPersistedCache,
                    needsCatchUp: nextNeedsCatchUp,
                },
            });

            if (!res.committed) {
                if (res.reason === 'stale_cache_epoch') {
                    this.handleCacheEpochAdvanced(res.currentEpoch, { fromSelfClear: false });
                }
                return false;
            }
            if (!this.isOwnershipValid(gate)) return false;

            const prevProjectionCursor = this.processProjectionCursorByTurn.get(turnId) ?? '0';
            // Publish ONLY arbitrated winning rows & durable state!
            const winning = (res.winningRows ?? page.items)
                .map(deepCloneV2)
                .sort((a, b) => a.processSeq - b.processSeq);

            if (options?.replaceWindow || (!options?.isOlderPage && !options?.isNewerPage)) {
                const map = new Map<string, SessionProcessMessageV2>();
                for (const row of winning) {
                    map.set(row.id, row);
                }
                this.processByTurn.set(turnId, map);
            } else if (options?.isOlderPage) {
                // S3-B: Prepend in DESCENDING order so each row is strictly adjacent (`minSeq - 1`)!
                for (let i = winning.length - 1; i >= 0; i--) {
                    this.upsertProcessRowInMemory(turnId, winning[i]);
                }
            } else {
                for (const row of winning) {
                    this.upsertProcessRowInMemory(turnId, row);
                }
            }
            this.enforceProcessL2Budgets(turnId, options?.isOlderPage ? 'older' : 'newer');
            this.alignTurnProcessStateFromDurable(res.value);

            // S1-B / T1-C / U1 / U2: If another instance advanced shared DB's durable process cursor beyond our projection cursor,
            // verify coverage & refresh our in-memory process L2 window with full ownership gate!
            if (
                compareDecimalSeq(res.value.appliedChangeCursor, prevProjectionCursor) > 0 &&
                (options?.isOlderPage || options?.isNewerPage)
            ) {
                const verdict = await this.refreshTurnProcessL2FromRepository(
                    turnId,
                    res.value,
                    gate,
                );
                if (verdict.status === 'aborted' || !this.isOwnershipValid(gate)) {
                    return false;
                }
                if (verdict.status === 'missing_coverage') {
                    this.needsProcessCatchUpByTurn.add(turnId);
                    void this.catchUpProcessChanges(turnId).catch(() => {});
                }
            } else {
                if (options?.replaceWindow || (!options?.isOlderPage && !options?.isNewerPage)) {
                    this.pendingProcessWindowRecoveryByTurn.delete(turnId);
                }
                this.processProjectionCursorByTurn.set(
                    turnId,
                    maxDecimalSeq(prevProjectionCursor, res.value.appliedChangeCursor),
                );
            }
            return true;
        });
    }

    private async applyProcessWsEvent(
        event: WsProcessEvent,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): Promise<void> {
        if (
            this.disposed ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch
        ) {
            return;
        }
        const turnId = event.turnId;
        const resetState = this.processResetStateByTurn.get(turnId) ?? 'ready';
        if (resetState === 'recovering') {
            const barrier = this.processResetBarrierByTurn.get(turnId);
            if (barrier) {
                barrier.bufferedEvents.push({ event: deepCloneV2(event), capturedEpoch });
            }
            return;
        }
        if (resetState !== 'ready') {
            if (event.kind === 'subscribe_ack') {
                this.processObservedWatermarkByTurn.set(
                    turnId,
                    maxDecimalSeq(
                        this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                        event.ackProcessChangeSeq,
                    ),
                );
            } else if (event.kind === 'row_upsert') {
                this.processObservedWatermarkByTurn.set(
                    turnId,
                    maxDecimalSeq(
                        this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                        event.row.changeSeq,
                    ),
                );
            }
            this.needsProcessCatchUpByTurn.add(turnId);
            return;
        }

        if (event.kind === 'subscribe_ack') {
            this.processObservedWatermarkByTurn.set(
                turnId,
                maxDecimalSeq(
                    this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                    event.ackProcessChangeSeq,
                ),
            );
            const applied = this.processAppliedCursorByTurn.get(turnId) ?? '0';
            if (compareDecimalSeq(event.ackProcessChangeSeq, applied) > 0) {
                this.needsProcessCatchUpByTurn.add(turnId);
                this.emit();
                void this.catchUpProcessChanges(turnId).catch(() => {});
            }
            return;
        }

        if (event.kind === 'stream_delta') {
            this.decryptCache.applyEphemeralStreamDelta(event.delta, capturedEpoch);
            this.emit();
            return;
        }

        const applied = this.processAppliedCursorByTurn.get(turnId) ?? '0';
        const expectedNext = addDecimalSeq(applied, 1);
        const cmp = compareDecimalSeq(event.row.changeSeq, expectedNext);

        this.processObservedWatermarkByTurn.set(
            turnId,
            maxDecimalSeq(
                this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                event.row.changeSeq,
            ),
        );

        let shouldWrite = false;
        let candidateApplied = applied;
        let candidateNeedsCatchUp = this.needsProcessCatchUpByTurn.has(turnId);
        let incomingCoverage: ProcessCoverageRange | null = null;

        if (cmp === 0) {
            candidateApplied = event.row.changeSeq;
            incomingCoverage = {
                coveredFromProcessSeq: event.row.processSeq,
                coveredToProcessSeq: event.row.processSeq,
                snapshotProcessChangeSeq: candidateApplied,
            };
            shouldWrite = true;
        } else if (cmp < 0) {
            if (this.processByTurn.get(turnId)?.has(event.row.id)) {
                shouldWrite = true;
            }
        } else {
            candidateNeedsCatchUp = true;
            shouldWrite = true;
        }

        if (shouldWrite) {
            try {
                // P0-5: Persist to Repository BEFORE advancing durable cursor or memory!
                const res = await this.repository.upsertProcessRowsAtomic({
                    accountKey: this.accountKey,
                    sessionId: this.sessionId,
                    turnId,
                    expectedCacheEpoch: capturedEpoch,
                    expectedResetState: 'ready',
                    rows: [event.row],
                    statePatch: {
                        incomingCoverage,
                        appliedChangeCursor: candidateApplied,
                        observedHighWatermark:
                            this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                        latestProcessSeq: event.latestProcessSeq,
                        hasInitializedCursor: cmp === 0 ? true : undefined,
                        needsCatchUp: candidateNeedsCatchUp,
                    },
                });
                if (!res.committed) {
                    if (res.reason === 'stale_cache_epoch') {
                        this.handleCacheEpochAdvanced(res.currentEpoch, { fromSelfClear: false });
                    }
                    return;
                }
                if (
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    (this.processResetStateByTurn.get(turnId) ?? 'ready') !== 'ready'
                ) {
                    return;
                }
                const prevProjectionCursor = this.processProjectionCursorByTurn.get(turnId) ?? '0';
                const winning = res.winningRows ?? [event.row];
                if (cmp <= 0) {
                    for (const row of winning) {
                        this.upsertProcessRowInMemory(turnId, row);
                    }
                    this.enforceProcessL2Budgets(turnId);
                }
                this.alignTurnProcessStateFromDurable(res.value);
                if (
                    compareDecimalSeq(res.value.appliedChangeCursor, prevProjectionCursor) > 0 &&
                    compareDecimalSeq(res.value.appliedChangeCursor, event.row.changeSeq) > 0
                ) {
                    const wsRefreshGate = this.createGate({
                        cacheEpoch: capturedEpoch,
                        visitEpoch: capturedVisitEpoch,
                        turnId,
                        processSyncEpoch: this.getProcessSyncEpoch(turnId),
                        expandGeneration: this.expandGenerationByTurn.get(turnId) ?? 0,
                        requireOpen: true,
                        requireProcessReady: true,
                    });
                    const verdict = await this.refreshTurnProcessL2FromRepository(
                        turnId,
                        res.value,
                        wsRefreshGate,
                    );
                    if (verdict.status === 'aborted' || !this.isOwnershipValid(wsRefreshGate)) {
                        return;
                    }
                    if (verdict.status === 'missing_coverage') {
                        this.needsProcessCatchUpByTurn.add(turnId);
                        void this.catchUpProcessChanges(turnId).catch(() => {});
                    }
                } else {
                    this.processProjectionCursorByTurn.set(
                        turnId,
                        maxDecimalSeq(prevProjectionCursor, res.value.appliedChangeCursor),
                    );
                }
                this.emit();
            } catch (err) {
                if (
                    !this.disposed &&
                    !this.isEpochStale(capturedEpoch) &&
                    this.expansionState.visitEpoch === capturedVisitEpoch
                ) {
                    this.needsProcessCatchUpByTurn.add(turnId);
                    this.recordProcessError(
                        turnId,
                        err instanceof Error ? err.message : String(err),
                        false,
                    );
                    this.emit();
                }
                return;
            }
        }

        if (cmp > 0) {
            void this.catchUpProcessChanges(turnId).catch(() => {});
        }
    }

    async catchUpProcessChanges(
        turnId: string,
        limit = this.processPageSize,
    ): Promise<{ appliedCount: number; requiresSnapshotReset: boolean }> {
        const existing = this.inFlightProcessCatchUpByTurn.get(turnId);
        if (existing) {
            this.processCatchUpRequestedWhileInFlight.add(turnId);
            return existing;
        }
        this.clearProcessCatchUpRetryTimer(turnId);
        this.processCatchUpRequestedWhileInFlight.delete(turnId);
        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        const task = this.executeCatchUpProcessChanges(turnId, limit);
        this.inFlightProcessCatchUpByTurn.set(turnId, task);
        let succeeded = false;
        let caughtError: unknown = null;
        try {
            const res = await task;
            succeeded = true;
            if (
                !this.disposed &&
                !this.isEpochStale(capturedEpoch) &&
                this.expansionState.visitEpoch === capturedVisitEpoch
            ) {
                this.processCatchUpRetryAttemptByTurn.set(turnId, 0);
                if (this.clearStaleProcessCatchUpErrorIfConverged(turnId)) {
                    this.emit();
                }
            }
            return res;
        } catch (err) {
            caughtError = err;
            if (
                !this.disposed &&
                !this.isEpochStale(capturedEpoch) &&
                this.expansionState.visitEpoch === capturedVisitEpoch
            ) {
                this.needsProcessCatchUpByTurn.add(turnId);
                this.recordProcessError(
                    turnId,
                    err instanceof Error ? err.message : String(err),
                    true,
                );
                this.emit();
            }
            throw err;
        } finally {
            if (this.inFlightProcessCatchUpByTurn.get(turnId) === task) {
                this.inFlightProcessCatchUpByTurn.delete(turnId);
            }
            if (
                !this.disposed &&
                !this.isEpochStale(capturedEpoch) &&
                this.expansionState.visitEpoch === capturedVisitEpoch
            ) {
                if (succeeded) {
                    // S2-B preserved: ONLY on success, immediately continue if observed > applied or requestedWhileInFlight!
                    const obs = this.processObservedWatermarkByTurn.get(turnId) ?? '0';
                    const app = this.processAppliedCursorByTurn.get(turnId) ?? '0';
                    if (
                        this.isOnline &&
                        this.isOpen &&
                        getEffectiveExpandedTurnIds(this.expansionState).has(turnId) &&
                        (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready' &&
                        (this.processCatchUpRequestedWhileInFlight.has(turnId) ||
                            this.getActivePendingProcessWindowRecovery(turnId) !== null ||
                            compareDecimalSeq(obs, app) > 0)
                    ) {
                        this.processCatchUpRequestedWhileInFlight.delete(turnId);
                        void this.catchUpProcessChanges(turnId, limit).catch(() => {});
                    }
                } else if (caughtError !== null) {
                    // T3-B: NEVER recurse synchronously on failure! Schedule bounded exponential backoff for transient errors ONLY!
                    this.processCatchUpRequestedWhileInFlight.delete(turnId);
                    if (
                        this.isOnline &&
                        this.isOpen &&
                        getEffectiveExpandedTurnIds(this.expansionState).has(turnId) &&
                        this.isRetryableCatchUpError(caughtError)
                    ) {
                        this.scheduleProcessCatchUpRetry(
                            turnId,
                            limit,
                            capturedEpoch,
                            capturedVisitEpoch,
                        );
                    }
                }
            }
        }
    }

    private async executeCatchUpProcessChanges(
        turnId: string,
        limit: number,
    ): Promise<{ appliedCount: number; requiresSnapshotReset: boolean }> {
        if (!this.isOnline) {
            return { appliedCount: 0, requiresSnapshotReset: false };
        }
        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        let appliedCount = 0;
        let requiresSnapshotReset = false;

        while (true) {
            // T1-C / U1 / U2: Explicit coverage-verified refresh when shared DB cursor moved ahead
            // of THIS Store's projection cursor OR a pending window recovery intent is active!
            const durableProcState = await this.repository.getTurnProcessState(
                this.accountKey,
                this.sessionId,
                turnId,
            );
            if (
                this.disposed ||
                !this.isOpen ||
                this.isEpochStale(capturedEpoch) ||
                this.expansionState.visitEpoch !== capturedVisitEpoch ||
                !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
            ) {
                return { appliedCount, requiresSnapshotReset };
            }
            if (durableProcState) {
                const prevProj = this.processProjectionCursorByTurn.get(turnId) ?? '0';
                const hasPendingRecovery =
                    this.getActivePendingProcessWindowRecovery(turnId) !== null;
                if (
                    durableProcState.resetState === 'ready' &&
                    (compareDecimalSeq(durableProcState.appliedChangeCursor, prevProj) > 0 ||
                        hasPendingRecovery)
                ) {
                    const refreshGate = this.createGate({
                        cacheEpoch: capturedEpoch,
                        visitEpoch: capturedVisitEpoch,
                        turnId,
                        processSyncEpoch: this.getProcessSyncEpoch(turnId),
                        expandGeneration: this.expandGenerationByTurn.get(turnId) ?? 0,
                        requireOpen: true,
                        requireProcessReady: true,
                    });
                    const verdict = await this.refreshTurnProcessL2FromRepository(
                        turnId,
                        durableProcState,
                        refreshGate,
                    );
                    // U2-B: Re-check gate AFTER refresh BEFORE aligning durable state or emitting!
                    if (verdict.status === 'aborted' || !this.isOwnershipValid(refreshGate)) {
                        return { appliedCount, requiresSnapshotReset };
                    }
                    this.alignTurnProcessStateFromDurable(durableProcState);
                    if (verdict.status === 'missing_coverage') {
                        // U1-B: Historical process island was evicted/reset by peer!
                        // Keep `pendingProcessWindowRecoveryByTurn` & `needsProcessCatchUpByTurn`
                        // active until fresh recovery page commits successfully!
                        this.needsProcessCatchUpByTurn.add(turnId);
                        this.emit();
                        if (this.isOnline) {
                            const page = await this.remote.getProcessPage({
                                sessionId: this.sessionId,
                                turnId,
                                mode: 'latest',
                                limit,
                            });
                            if (!this.isOwnershipValid(refreshGate)) {
                                return { appliedCount, requiresSnapshotReset };
                            }
                            const committed = await this.commitProcessPageFromRemote(
                                turnId,
                                page,
                                refreshGate,
                                { replaceWindow: true },
                            );
                            if (committed && this.isOwnershipValid(refreshGate)) {
                                this.pendingProcessWindowRecoveryByTurn.delete(turnId);
                                this.processProjectionCursorByTurn.set(
                                    turnId,
                                    maxDecimalSeq(
                                        durableProcState.appliedChangeCursor,
                                        page.snapshotProcessChangeSeq,
                                    ),
                                );
                                this.needsProcessCatchUpByTurn.delete(turnId);
                                this.clearStaleProcessCatchUpErrorIfConverged(turnId);
                            }
                        }
                    }
                    this.emit();
                } else if (
                    durableProcState.resetState !== 'ready' &&
                    (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'ready'
                ) {
                    this.alignTurnProcessStateFromDurable(durableProcState);
                }
            }

            const capturedSyncEpoch = this.getProcessSyncEpoch(turnId);
            const requestAfter = this.processAppliedCursorByTurn.get(turnId) ?? '0';
            const currentResetState = this.processResetStateByTurn.get(turnId) ?? 'ready';
            const retryAfterFailure = currentResetState !== 'ready';

            let response = null;
            if (!retryAfterFailure) {
                response = await this.remote.getProcessChanges({
                    sessionId: this.sessionId,
                    turnId,
                    afterChangeSeq: requestAfter,
                    limit,
                });
                if (
                    this.disposed ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    this.getProcessSyncEpoch(turnId) !== capturedSyncEpoch
                ) {
                    return { appliedCount, requiresSnapshotReset: false };
                }
            }

            if (retryAfterFailure || response?.requiresSnapshotReset) {
                requiresSnapshotReset = true;
                // T2 / V1-B: 3-phase uniform CAS — read pre-reset stateVersion BEFORE entering `recovering`,
                // and STRICTLY re-check ownership gate AFTER await BEFORE creating barrier or mutating state!
                const preResetState = await this.repository.getTurnProcessState(
                    this.accountKey,
                    this.sessionId,
                    turnId,
                );
                if (
                    this.disposed ||
                    !this.isOpen ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    this.getProcessSyncEpoch(turnId) !== capturedSyncEpoch ||
                    !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
                ) {
                    return { appliedCount, requiresSnapshotReset: false };
                }
                const preResetVersion = preResetState?.stateVersion ?? 0;

                const resetSyncEpoch = this.bumpProcessSyncEpoch(turnId);
                const barrier: ProcessResetBarrier = {
                    turnId,
                    syncEpoch: resetSyncEpoch,
                    bufferedEvents: [],
                };

                // Enter recovering barrier and persist recovering state FIRST with expectedStateVersion CAS!
                this.clearProcessResetPeerTimer(turnId);
                this.processResetStateByTurn.set(turnId, 'recovering');
                this.processResetBarrierByTurn.set(turnId, barrier);
                this.processByTurn.delete(turnId);
                this.processCoverageByTurn.delete(turnId);
                this.decryptCache.invalidateSessionStream(this.sessionId, 'process');

                const markRec = await this.repository.resetTurnProcessCacheAtomic({
                    accountKey: this.accountKey,
                    sessionId: this.sessionId,
                    turnId,
                    expectedCacheEpoch: capturedEpoch,
                    expectedStateVersion: preResetVersion,
                    resetState: 'recovering',
                    statePatch: { needsCatchUp: true },
                });
                if (!markRec.committed) {
                    if (markRec.reason === 'stale_cache_epoch') {
                        this.handleCacheEpochAdvanced(markRec.currentEpoch, {
                            fromSelfClear: false,
                        });
                    } else if (markRec.reason === 'state_version_conflict') {
                        await this.reloadTurnProcessFromWinningDurableState(
                            turnId,
                            capturedEpoch,
                            capturedVisitEpoch,
                            barrier,
                        );
                    }
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }
                const recoveringStateVersion = markRec.value.stateVersion;
                this.emit();

                const recoveryGate = this.createGate({
                    cacheEpoch: capturedEpoch,
                    visitEpoch: capturedVisitEpoch,
                    turnId,
                    processSyncEpoch: resetSyncEpoch,
                    processResetBarrier: barrier,
                    expandGeneration: this.expandGenerationByTurn.get(turnId) ?? 0,
                    requireOpen: true,
                });

                let page: ProcessPageResponse;
                try {
                    page = await this.remote.getProcessPage({
                        sessionId: this.sessionId,
                        turnId,
                        mode: 'latest',
                        limit,
                    });
                } catch (err) {
                    if (
                        this.isOwnershipValid(recoveryGate) &&
                        getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
                    ) {
                        const failCommit = await this.repository.resetTurnProcessCacheAtomic({
                            accountKey: this.accountKey,
                            sessionId: this.sessionId,
                            turnId,
                            expectedCacheEpoch: capturedEpoch,
                            expectedStateVersion: recoveringStateVersion,
                            resetState: 'recovery_failed',
                            statePatch: { needsCatchUp: true },
                        });
                        // W2-B: Strictly re-verify full recoveryGate & expansion AFTER await BEFORE publishing ANY failure state!
                        if (
                            !this.isOwnershipValid(recoveryGate) ||
                            !getEffectiveExpandedTurnIds(this.expansionState).has(turnId)
                        ) {
                            if (!failCommit.committed && failCommit.reason === 'stale_cache_epoch') {
                                this.handleCacheEpochAdvanced(failCommit.currentEpoch, {
                                    fromSelfClear: false,
                                });
                            }
                            throw err;
                        }
                        if (!failCommit.committed) {
                            if (failCommit.reason === 'stale_cache_epoch') {
                                this.handleCacheEpochAdvanced(failCommit.currentEpoch, {
                                    fromSelfClear: false,
                                });
                            } else if (failCommit.reason === 'state_version_conflict') {
                                // Another instance won the reset race while our fetch failed -> adopt winning state!
                                await this.reloadTurnProcessFromWinningDurableState(
                                    turnId,
                                    capturedEpoch,
                                    capturedVisitEpoch,
                                    barrier,
                                );
                            }
                            throw err;
                        }
                        this.processResetStateByTurn.set(turnId, 'recovery_failed');
                        if (this.processResetBarrierByTurn.get(turnId) === barrier) {
                            this.processResetBarrierByTurn.delete(turnId);
                        }
                        this.needsProcessCatchUpByTurn.add(turnId);
                        this.emit();
                    }
                    throw err;
                }

                if (!this.isOwnershipValid(recoveryGate)) {
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }

                const freshCoverage: ProcessCoverageRange[] =
                    page.coveredFromProcessSeq > 0 &&
                    page.coveredToProcessSeq >= page.coveredFromProcessSeq
                        ? [
                              {
                                  coveredFromProcessSeq: page.coveredFromProcessSeq,
                                  coveredToProcessSeq: page.coveredToProcessSeq,
                                  snapshotProcessChangeSeq: page.snapshotProcessChangeSeq,
                              },
                          ]
                        : [];

                const nextObs = maxDecimalSeq(
                    this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                    page.snapshotProcessChangeSeq,
                );
                const stillNeedsCatchUp =
                    compareDecimalSeq(nextObs, page.snapshotProcessChangeSeq) > 0;

                // S1-A / P0-1 / P0-5: Persist fresh snapshot & `ready` state WITH `expectedStateVersion` CAS!
                const commitReset = await this.repository.resetTurnProcessCacheAtomic({
                    accountKey: this.accountKey,
                    sessionId: this.sessionId,
                    turnId,
                    expectedCacheEpoch: capturedEpoch,
                    expectedStateVersion: recoveringStateVersion,
                    resetState: 'ready',
                    snapshotRows: page.items,
                    statePatch: {
                        coverageRanges: freshCoverage,
                        placements: page.placements,
                        appliedChangeCursor: page.snapshotProcessChangeSeq,
                        observedHighWatermark: nextObs,
                        latestProcessSeq: page.latestProcessSeq,
                        oldestProcessSeq: page.oldestProcessSeq,
                        hasInitializedCursor: true,
                        needsCatchUp: stillNeedsCatchUp,
                    },
                });
                if (!commitReset.committed) {
                    if (commitReset.reason === 'stale_cache_epoch') {
                        this.handleCacheEpochAdvanced(commitReset.currentEpoch, {
                            fromSelfClear: false,
                        });
                        return { appliedCount: 0, requiresSnapshotReset: true };
                    }
                    if (commitReset.reason === 'state_version_conflict') {
                        // S1-A / T2 / U3: Another instance won the reset CAS race! Reload winning DB state!
                        const winning = await this.reloadTurnProcessFromWinningDurableState(
                            turnId,
                            capturedEpoch,
                            capturedVisitEpoch,
                            barrier,
                        );
                        if (
                            winning?.resetState === 'recovering' ||
                            winning?.resetState === 'recovery_failed'
                        ) {
                            // Peer is either actively recovering (watcher armed) or wrote recovery_failed
                            // (bounded cancellable takeover retry already scheduled in reload)!
                            break;
                        }
                        if (
                            this.processCatchUpRequestedWhileInFlight.has(turnId) ||
                            compareDecimalSeq(
                                this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                                this.processAppliedCursorByTurn.get(turnId) ?? '0',
                            ) > 0
                        ) {
                            this.processCatchUpRequestedWhileInFlight.delete(turnId);
                            continue;
                        }
                        break;
                    }
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }
                if (!this.isOwnershipValid(recoveryGate)) {
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }

                // Publish winning rows + durable state and ONLY NOW release barrier!
                const winning = (commitReset.winningRows ?? page.items)
                    .map(deepCloneV2)
                    .sort((a, b) => a.processSeq - b.processSeq);
                const freshMap = new Map<string, SessionProcessMessageV2>();
                for (const row of winning) {
                    freshMap.set(row.id, row);
                }
                this.processByTurn.set(turnId, freshMap);
                this.enforceProcessL2Budgets(turnId);
                this.alignTurnProcessStateFromDurable(commitReset.value);
                this.processProjectionCursorByTurn.set(
                    turnId,
                    commitReset.value.appliedChangeCursor,
                );
                if (this.processResetBarrierByTurn.get(turnId) === barrier) {
                    this.processResetBarrierByTurn.delete(turnId);
                }
                this.emit();

                // Drain mid-reset buffered process WS events strictly newer than snapshotProcessChangeSeq!
                for (const buffered of barrier.bufferedEvents) {
                    if (
                        this.isEpochStale(buffered.capturedEpoch) ||
                        this.getProcessSyncEpoch(turnId) !== resetSyncEpoch
                    ) {
                        break;
                    }
                    if (
                        buffered.event.kind === 'row_upsert' &&
                        compareDecimalSeq(
                            buffered.event.row.changeSeq,
                            page.snapshotProcessChangeSeq,
                        ) <= 0
                    ) {
                        continue;
                    }
                    if (
                        buffered.event.kind === 'subscribe_ack' &&
                        compareDecimalSeq(
                            buffered.event.ackProcessChangeSeq,
                            page.snapshotProcessChangeSeq,
                        ) <= 0
                    ) {
                        continue;
                    }
                    await this.enqueueProcessCommit(turnId, () =>
                        this.applyProcessWsEvent(
                            buffered.event,
                            buffered.capturedEpoch,
                            capturedVisitEpoch,
                        ),
                    );
                }

                // S2-B: Unified post-reset loop continuation! If buffered reconnect ACK or live WS pushed
                // observed > applied or requested catch-up while reset was in flight, continue immediately!
                if (
                    this.processCatchUpRequestedWhileInFlight.has(turnId) ||
                    compareDecimalSeq(
                        this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                        this.processAppliedCursorByTurn.get(turnId) ?? '0',
                    ) > 0
                ) {
                    this.processCatchUpRequestedWhileInFlight.delete(turnId);
                    continue;
                }
                break;
            }

            if (!response) break;

            const commitGate = this.createGate({
                cacheEpoch: capturedEpoch,
                visitEpoch: capturedVisitEpoch,
                turnId,
                processSyncEpoch: capturedSyncEpoch,
                requireOpen: true,
                requireProcessReady: true,
            });

            const pageResult = await this.enqueueProcessCommit(turnId, async () => {
                if (!this.isOwnershipValid(commitGate)) {
                    return { done: true, added: 0 };
                }
                const cursorBefore = this.processAppliedCursorByTurn.get(turnId) ?? '0';
                if (
                    cursorBefore !== requestAfter &&
                    compareDecimalSeq(response!.nextProcessChangeSeq, cursorBefore) <= 0
                ) {
                    return { done: true, added: 0 };
                }

                const newRows = response!.changes.filter(
                    (row) => compareDecimalSeq(row.changeSeq, cursorBefore) > 0,
                );
                const nextApplied = maxDecimalSeq(cursorBefore, response!.nextProcessChangeSeq);
                const nextObs = maxDecimalSeq(
                    this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                    response!.snapshotProcessChangeSeq,
                );
                const nextNeeds =
                    response!.hasMore || compareDecimalSeq(nextObs, nextApplied) > 0;

                // Extend process coverage for contiguous appended rows
                const sortedNew = [...newRows].sort((a, b) => a.processSeq - b.processSeq);
                let nextCoverage = this.processCoverageByTurn.get(turnId) ?? [];
                if (sortedNew.length > 0) {
                    const runs: Array<{ from: number; to: number }> = [];
                    for (const r of sortedNew) {
                        const prev = runs[runs.length - 1];
                        if (!prev) runs.push({ from: r.processSeq, to: r.processSeq });
                        else if (r.processSeq <= prev.to + 1)
                            prev.to = Math.max(prev.to, r.processSeq);
                        else runs.push({ from: r.processSeq, to: r.processSeq });
                    }
                    for (const run of runs) {
                        const touches =
                            (nextCoverage.length === 0 && (cursorBefore === '0' || run.from === 1)) ||
                            nextCoverage.some(
                                (c) =>
                                    run.from <= c.coveredToProcessSeq + 1 &&
                                    run.to >= c.coveredFromProcessSeq - 1,
                            );
                        if (touches) {
                            nextCoverage = mergeProcessCoverageRanges(nextCoverage, {
                                coveredFromProcessSeq: run.from,
                                coveredToProcessSeq: run.to,
                                snapshotProcessChangeSeq: nextApplied,
                            });
                        }
                    }
                }

                // P0-5: Persist BEFORE publishing to memory!
                try {
                    const res = await this.repository.upsertProcessRowsAtomic({
                        accountKey: this.accountKey,
                        sessionId: this.sessionId,
                        turnId,
                        expectedCacheEpoch: capturedEpoch,
                        expectedResetState: 'ready',
                        rows: newRows,
                        statePatch: {
                            coverageRanges: nextCoverage,
                            placements:
                                response!.placements.length > 0 ? response!.placements : undefined,
                            appliedChangeCursor: nextApplied,
                            observedHighWatermark: nextObs,
                            latestProcessSeq: response!.latestProcessSeq,
                            hasInitializedCursor: true,
                            needsCatchUp: nextNeeds,
                        },
                    });
                    if (!res.committed) {
                        if (res.reason === 'stale_cache_epoch') {
                            this.handleCacheEpochAdvanced(res.currentEpoch, {
                                fromSelfClear: false,
                            });
                        }
                        return { done: true, added: 0 };
                    }
                    if (!this.isOwnershipValid(commitGate)) {
                        return { done: true, added: 0 };
                    }
                    const prevProj = this.processProjectionCursorByTurn.get(turnId) ?? '0';
                    const winning = [...(res.winningRows ?? newRows)].sort(
                        (a, b) => a.processSeq - b.processSeq,
                    );
                    for (const row of winning) {
                        this.upsertProcessRowInMemory(turnId, row);
                    }
                    this.enforceProcessL2Budgets(turnId);
                    this.alignTurnProcessStateFromDurable(res.value);
                    if (compareDecimalSeq(res.value.appliedChangeCursor, nextApplied) > 0) {
                        const verdict = await this.refreshTurnProcessL2FromRepository(
                            turnId,
                            res.value,
                            commitGate,
                        );
                        if (verdict.status === 'aborted' || !this.isOwnershipValid(commitGate)) {
                            return { done: true, added: 0 };
                        }
                        if (verdict.status === 'missing_coverage') {
                            this.needsProcessCatchUpByTurn.add(turnId);
                        }
                    } else {
                        this.processProjectionCursorByTurn.set(
                            turnId,
                            maxDecimalSeq(prevProj, res.value.appliedChangeCursor),
                        );
                    }
                    this.emit();
                    return { done: false, added: newRows.length };
                } catch (err) {
                    this.needsProcessCatchUpByTurn.add(turnId);
                    this.emit();
                    throw err;
                }
            });

            appliedCount += pageResult.added;
            if (pageResult.done) break;

            if (response.hasMore) continue;
            if (
                this.processCatchUpRequestedWhileInFlight.has(turnId) ||
                (pageResult.added > 0 &&
                    compareDecimalSeq(
                        this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                        this.processAppliedCursorByTurn.get(turnId) ?? '0',
                    ) > 0)
            ) {
                this.processCatchUpRequestedWhileInFlight.delete(turnId);
                continue;
            }
            break;
        }

        return { appliedCount, requiresSnapshotReset };
    }

    /**
     * S3-B: Strictly preserves a SINGLE contiguous sequence range inside `processByTurn`.
     * - Updates an existing row in-place if higher `(rowRevision, changeSeq)`.
     * - Inserts if inside `[minSeq..maxSeq]` OR strictly adjacent (`minSeq - 1` or `maxSeq + 1`).
     * - NEVER stitches a non-adjacent row (e.g. seq 31 onto historical `[16..25]`) across a gap!
     *   The row is already persisted in L1 Repository, and `processHasMoreNewerByTurn[turnId]`
     *   will reflect `maxSeq < latestProcessSeq`.
     */
    private upsertProcessRowInMemory(turnId: string, row: SessionProcessMessageV2): void {
        let map = this.processByTurn.get(turnId);
        if (!map) {
            map = new Map();
            this.processByTurn.set(turnId, map);
        }
        const existing = map.get(row.id);
        if (existing) {
            if (
                row.rowRevision > existing.rowRevision ||
                (row.rowRevision === existing.rowRevision &&
                    compareDecimalSeq(row.changeSeq, existing.changeSeq) >= 0)
            ) {
                map.set(row.id, deepCloneV2(row));
            }
            return;
        }
        if (map.size === 0) {
            map.set(row.id, deepCloneV2(row));
            return;
        }

        let minSeq = Number.POSITIVE_INFINITY;
        let maxSeq = 0;
        for (const r of map.values()) {
            if (r.processSeq < minSeq) minSeq = r.processSeq;
            if (r.processSeq > maxSeq) maxSeq = r.processSeq;
        }

        // Strict contiguity check: ONLY allow inside window or immediately adjacent!
        if (row.processSeq >= minSeq - 1 && row.processSeq <= maxSeq + 1) {
            map.set(row.id, deepCloneV2(row));
        }
    }

    private getSortedProcessRowsForTurn(turnId: string): SessionProcessMessageV2[] {
        const map = this.processByTurn.get(turnId);
        if (!map) return [];
        return [...map.values()].sort((a, b) => a.processSeq - b.processSeq);
    }

    // ========================================================================
    // Main WS, Incremental Catch-Up & `requiresSnapshotReset` Recovery
    // ========================================================================

    private connectMain(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): void {
        if (this.mainSub || !this.isOnline) return;
        this.mainSub = this.remote.subscribeMain(this.sessionId, (event) => {
            if (
                this.isEpochStale(capturedEpoch) ||
                this.expansionState.visitEpoch !== capturedVisitEpoch
            ) {
                return;
            }
            // T4: Dynamically route incoming WS events to whichever `activeBootstrapOwner`
            // currently owns cold-start buffering (never stale-captured from Open #1)!
            const currentBootstrap = this.activeBootstrapOwner;
            if (currentBootstrap !== null && currentBootstrap.buffer !== null) {
                currentBootstrap.buffer.push({
                    event: deepCloneV2(event),
                    capturedEpoch,
                });
                return;
            }
            void this.handleIncomingMainEvent(event, capturedEpoch, capturedVisitEpoch);
        });
    }

    private disconnectWs(): void {
        this.mainSub?.unsubscribe();
        this.mainSub = null;
        for (const owner of this.processOwnerByTurn.values()) {
            this.disposeProcessExpandOwner(owner);
        }
        this.processOwnerByTurn.clear();
    }

    private async handleIncomingMainEvent(
        event: WsMainEvent,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): Promise<void> {
        if (
            this.disposed ||
            !this.isOpen ||
            this.isEpochStale(capturedEpoch) ||
            this.expansionState.visitEpoch !== capturedVisitEpoch
        ) {
            return;
        }

        if (this.mainResetState === 'recovering' && this.mainResetBarrier !== null) {
            this.mainResetBarrier.bufferedEvents.push({
                event: deepCloneV2(event),
                capturedEpoch,
            });
            return;
        }
        if (this.mainResetState !== 'ready') {
            if (event.kind === 'subscribe_ack') {
                this.observedHighWatermark = maxDecimalSeq(
                    this.observedHighWatermark,
                    event.ackChangeSeq,
                );
            } else if (event.kind === 'row_upsert') {
                this.observedHighWatermark = maxDecimalSeq(
                    this.observedHighWatermark,
                    event.row.changeSeq,
                );
            }
            this.needsMainCatchUp = true;
            this.emit();
            return;
        }

        if (event.kind === 'subscribe_ack') {
            this.observedHighWatermark = maxDecimalSeq(
                this.observedHighWatermark,
                event.ackChangeSeq,
            );
            this.mergeSessionWatermarks({
                snapshotChangeSeq: event.ackChangeSeq,
                latestMainSeq: event.latestMainSeq,
                totalReadable: event.totalReadable,
                latestTurn: event.latestTurn,
            });
            if (compareDecimalSeq(event.ackChangeSeq, this.appliedChangeCursor) > 0) {
                this.needsMainCatchUp = true;
                this.emit();
                void this.catchUpMainChanges().catch(() => {});
            } else {
                this.emit();
            }
            return;
        }

        const row = event.row;
        let shouldTriggerCatchUp = false;

        await this.enqueueMainCommit(async () => {
            if (
                this.disposed ||
                !this.isOpen ||
                this.isEpochStale(capturedEpoch) ||
                this.expansionState.visitEpoch !== capturedVisitEpoch
            ) {
                return;
            }
            if (this.mainResetState === 'recovering' && this.mainResetBarrier !== null) {
                this.mainResetBarrier.bufferedEvents.push({
                    event: deepCloneV2(event),
                    capturedEpoch,
                });
                return;
            }
            if (this.mainResetState !== 'ready') {
                this.needsMainCatchUp = true;
                this.emit();
                return;
            }

            const expectedNext = addDecimalSeq(this.appliedChangeCursor, 1);
            const cmp = compareDecimalSeq(row.changeSeq, expectedNext);

            this.observedHighWatermark = maxDecimalSeq(this.observedHighWatermark, row.changeSeq);
            const candidateApplied =
                cmp === 0 ? row.changeSeq : this.appliedChangeCursor;
            const candidateNeedsCatchUp = cmp > 0 ? true : this.needsMainCatchUp;
            const incomingCoverage =
                cmp === 0 ? this.computeAdjacentLatestCoverage(row.mainSeq, row.changeSeq) : null;

            const shouldWrite = cmp >= 0 || this.knownMainIdsInL1.has(row.id);
            if (!shouldWrite) {
                this.mergeSessionWatermarks({
                    snapshotChangeSeq: row.changeSeq,
                    latestMainSeq: event.latestMainSeq,
                    totalReadable: event.totalReadable,
                    latestTurn: event.latestTurn,
                });
                this.syncReadingStateAfterBackgroundUpdate();
                this.emit();
                return;
            }

            // P0-5: Persist to Repository BEFORE advancing cursor / coverage / L2 in memory!
            try {
                const res = await this.repository.upsertMainRowsAtomic({
                    accountKey: this.accountKey,
                    sessionId: this.sessionId,
                    expectedCacheEpoch: capturedEpoch,
                    expectedResetState: 'ready',
                    rows: [row],
                    statePatch: {
                        incomingCoverage,
                        appliedChangeCursor: candidateApplied,
                        observedHighWatermark: this.observedHighWatermark,
                        sessionWatermarkChangeSeq: maxDecimalSeq(
                            this.sessionWatermarkChangeSeq,
                            row.changeSeq,
                        ),
                        latestMainSeq: Math.max(this.latestMainSeq, event.latestMainSeq),
                        totalReadable: Math.max(this.totalReadable, event.totalReadable),
                        latestTurn: event.latestTurn,
                        hasInitializedMainCursor: cmp === 0 ? true : undefined,
                        needsMainCatchUp: candidateNeedsCatchUp,
                    },
                });
                if (!res.committed) {
                    if (res.reason === 'stale_cache_epoch') {
                        this.handleCacheEpochAdvanced(res.currentEpoch, { fromSelfClear: false });
                    }
                    return;
                }
                if (
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    this.mainResetState !== 'ready'
                ) {
                    return;
                }

                const prevProjectionCursor = this.mainProjectionAppliedCursor;
                const winningRow = res.winningRows?.[0] ?? row;
                this.knownMainIdsInL1.add(winningRow.id);
                this.handleTerminalTurnEphemeralClosure(winningRow);
                this.alignSessionStateFromDurable(res.value);
                this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);

                if (cmp <= 0 || this.l2MainRows.some((r) => r.id === winningRow.id)) {
                    this.maybeMergeMainRowIntoL2(winningRow);
                }

                // S1-B / T1-A / T1-B / U2: If ANOTHER instance advanced shared DB durable cursor beyond this WS event,
                // verify coverage & refresh L2 with full ownership gate before claiming durable cursor!
                if (
                    compareDecimalSeq(res.value.appliedChangeCursor, prevProjectionCursor) > 0 &&
                    compareDecimalSeq(res.value.appliedChangeCursor, row.changeSeq) > 0
                ) {
                    const wsRefreshGate = this.createGate({
                        cacheEpoch: capturedEpoch,
                        visitEpoch: capturedVisitEpoch,
                        windowEpoch: this.windowEpoch,
                        mainSyncEpoch: this.mainSyncEpoch,
                        requireOpen: true,
                        requireMainReady: true,
                    });
                    const verdict = await this.refreshMainL2WindowFromRepository(
                        res.value,
                        wsRefreshGate,
                    );
                    if (verdict.status === 'aborted' || !this.isOwnershipValid(wsRefreshGate)) {
                        return;
                    }
                    if (verdict.status === 'missing_coverage') {
                        shouldTriggerCatchUp = true;
                    }
                } else {
                    this.mainProjectionAppliedCursor = maxDecimalSeq(
                        prevProjectionCursor,
                        res.value.appliedChangeCursor,
                    );
                }

                this.syncReadingStateAfterBackgroundUpdate();
                this.emit();
                if (cmp > 0) shouldTriggerCatchUp = true;
            } catch (err) {
                // P0-5 / R9 / V4: Persistence failed -> DO NOT advance appliedChangeCursor; mark catch-up needed!
                if (
                    !this.disposed &&
                    !this.isEpochStale(capturedEpoch) &&
                    this.expansionState.visitEpoch === capturedVisitEpoch
                ) {
                    this.needsMainCatchUp = true;
                    this.recordMainError(err instanceof Error ? err.message : String(err), false);
                    this.emit();
                }
                return;
            }
        });

        await this.applyLatestTurnAutoExpand(capturedEpoch, capturedVisitEpoch);

        if (shouldTriggerCatchUp) {
            void this.catchUpMainChanges().catch(() => {});
        }
    }

    async catchUpMainChanges(
        limit = 200,
    ): Promise<{ appliedCount: number; requiresSnapshotReset: boolean }> {
        if (this.inFlightMainCatchUp) {
            this.mainCatchUpRequestedWhileInFlight = true;
            return this.inFlightMainCatchUp;
        }
        this.clearMainCatchUpRetryTimer();
        this.mainCatchUpRequestedWhileInFlight = false;
        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        const task = this.executeCatchUpMainChanges(limit);
        this.inFlightMainCatchUp = task;
        let succeeded = false;
        let caughtError: unknown = null;
        try {
            const res = await task;
            succeeded = true;
            if (
                !this.disposed &&
                !this.isEpochStale(capturedEpoch) &&
                this.expansionState.visitEpoch === capturedVisitEpoch
            ) {
                this.mainCatchUpRetryAttempt = 0;
                if (this.clearStaleMainCatchUpErrorIfConverged()) {
                    this.emit();
                }
            }
            return res;
        } catch (err) {
            caughtError = err;
            if (
                !this.disposed &&
                !this.isEpochStale(capturedEpoch) &&
                this.expansionState.visitEpoch === capturedVisitEpoch
            ) {
                this.needsMainCatchUp = true;
                this.recordMainError(err instanceof Error ? err.message : String(err), true);
                this.emit();
            }
            throw err;
        } finally {
            if (this.inFlightMainCatchUp === task) {
                this.inFlightMainCatchUp = null;
            }
            if (
                !this.disposed &&
                !this.isEpochStale(capturedEpoch) &&
                this.expansionState.visitEpoch === capturedVisitEpoch
            ) {
                if (succeeded) {
                    // S2-A preserved: ONLY on success, immediately continue if observed > applied,
                    // pending window recovery remains, or requestedWhileInFlight!
                    if (
                        this.isOnline &&
                        this.isOpen &&
                        this.mainResetState === 'ready' &&
                        (this.mainCatchUpRequestedWhileInFlight ||
                            this.getActivePendingMainWindowRecovery() !== null ||
                            compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) >
                                0)
                    ) {
                        this.mainCatchUpRequestedWhileInFlight = false;
                        void this.catchUpMainChanges(limit).catch(() => {});
                    }
                } else if (caughtError !== null) {
                    // T3-A: NEVER recurse synchronously on failure! Schedule bounded exponential backoff for transient errors ONLY!
                    this.mainCatchUpRequestedWhileInFlight = false;
                    if (
                        this.isOnline &&
                        this.isOpen &&
                        this.isRetryableCatchUpError(caughtError)
                    ) {
                        this.scheduleMainCatchUpRetry(limit, capturedEpoch, capturedVisitEpoch);
                    }
                }
            }
        }
    }

    private async executeCatchUpMainChanges(
        limit: number,
    ): Promise<{ appliedCount: number; requiresSnapshotReset: boolean }> {
        if (!this.isOnline) {
            return { appliedCount: 0, requiresSnapshotReset: false };
        }
        const capturedEpoch = this.cacheEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        let appliedCount = 0;
        let requiresSnapshotReset = false;

        while (true) {
            // T1-A / T1-B / U1 / U2: Explicit coverage-verified refresh when shared DB cursor moved ahead
            // of THIS Store's projection cursor OR an active `pendingMainWindowRecovery` intent exists!
            const durableState = await this.repository.getSessionState(
                this.accountKey,
                this.sessionId,
            );
            if (
                this.disposed ||
                !this.isOpen ||
                this.isEpochStale(capturedEpoch) ||
                this.expansionState.visitEpoch !== capturedVisitEpoch
            ) {
                return { appliedCount, requiresSnapshotReset };
            }
            if (durableState) {
                const hasPendingRecovery = this.getActivePendingMainWindowRecovery() !== null;
                const needsCrossInstanceProjectionCheck =
                    durableState.resetState === 'ready' &&
                    (compareDecimalSeq(
                        durableState.appliedChangeCursor,
                        this.mainProjectionAppliedCursor,
                    ) > 0 ||
                        hasPendingRecovery);

                if (needsCrossInstanceProjectionCheck) {
                    const refreshGate = this.createGate({
                        cacheEpoch: capturedEpoch,
                        visitEpoch: capturedVisitEpoch,
                        windowEpoch: this.windowEpoch,
                        mainSyncEpoch: this.mainSyncEpoch,
                        requireOpen: true,
                        requireMainReady: true,
                    });
                    const verdict = await this.refreshMainL2WindowFromRepository(
                        durableState,
                        refreshGate,
                    );
                    // U2-A: Strictly re-verify gate AFTER refresh BEFORE aligning durable state or emitting!
                    if (verdict.status === 'aborted' || !this.isOwnershipValid(refreshGate)) {
                        return { appliedCount, requiresSnapshotReset };
                    }
                    this.alignSessionStateFromDurable(durableState);
                    if (verdict.status === 'missing_coverage') {
                        // U1-A: Historical window was evicted/reset by peer!
                        // `pendingMainWindowRecovery` stays set until fresh recovery page commits!
                        this.needsMainCatchUp = true;
                        this.emit();
                        if (this.isOnline) {
                            const page = await this.remote.getMainPage({
                                sessionId: this.sessionId,
                                mode: verdict.mode,
                                ...(verdict.mode === 'around_seq'
                                    ? { seq: verdict.anchorSeq }
                                    : {}),
                                limit: this.pageSize,
                            });
                            if (!this.isOwnershipValid(refreshGate)) {
                                return { appliedCount, requiresSnapshotReset };
                            }
                            const committed = await this.commitMainPageFromRemote(
                                page,
                                refreshGate,
                                {
                                    replaceL2Window: true,
                                    isLatestMode: verdict.mode === 'latest',
                                },
                            );
                            if (committed && this.isOwnershipValid(refreshGate)) {
                                this.pendingMainWindowRecovery = null;
                                this.mainProjectionAppliedCursor = maxDecimalSeq(
                                    durableState.appliedChangeCursor,
                                    page.snapshotChangeSeq,
                                );
                                this.needsMainCatchUp =
                                    compareDecimalSeq(
                                        this.observedHighWatermark,
                                        this.appliedChangeCursor,
                                    ) > 0;
                                this.clearStaleMainCatchUpErrorIfConverged();
                            }
                        }
                    }
                    this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);
                    this.syncReadingStateAfterBackgroundUpdate();
                    this.emit();
                } else if (durableState.resetState !== 'ready' && this.mainResetState === 'ready') {
                    this.alignSessionStateFromDurable(durableState);
                }
            }

            const capturedSyncEpoch = this.mainSyncEpoch;
            const requestAfter = this.appliedChangeCursor;
            const retryAfterFailure = this.mainResetState !== 'ready';

            let response = null;
            if (!retryAfterFailure) {
                response = await this.remote.getMainChanges({
                    sessionId: this.sessionId,
                    afterChangeSeq: requestAfter,
                    limit,
                });
                if (
                    this.disposed ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    this.mainSyncEpoch !== capturedSyncEpoch
                ) {
                    return { appliedCount, requiresSnapshotReset: false };
                }
            }

            if (retryAfterFailure || response?.requiresSnapshotReset) {
                requiresSnapshotReset = true;
                // T2 / V1-A: 3-phase uniform CAS — read pre-reset stateVersion BEFORE entering `recovering`,
                // and STRICTLY re-check ownership gate AFTER await BEFORE creating barrier or mutating state!
                const preResetState = await this.repository.getSessionState(
                    this.accountKey,
                    this.sessionId,
                );
                if (
                    this.disposed ||
                    !this.isOpen ||
                    this.isEpochStale(capturedEpoch) ||
                    this.expansionState.visitEpoch !== capturedVisitEpoch ||
                    this.mainSyncEpoch !== capturedSyncEpoch
                ) {
                    return { appliedCount, requiresSnapshotReset: false };
                }
                const preResetVersion = preResetState?.stateVersion ?? 0;

                const resetSyncEpoch = ++this.mainSyncEpoch;
                const barrier: MainResetBarrier = {
                    syncEpoch: resetSyncEpoch,
                    bufferedEvents: [],
                };

                // Enter recovering barrier, invalidate old pages/jump windows via mainSyncEpoch + windowEpoch!
                this.clearMainResetPeerTimer();
                this.mainResetState = 'recovering';
                this.mainResetBarrier = barrier;
                this.windowEpoch += 1;
                this.l2MainRows = [];
                this.knownMainIdsInL1.clear();
                this.coverageRanges = [];
                this.landmarks = [];
                this.landmarksLoaded = false;
                this.landmarksHasMoreOlder = false;
                this.landmarksHasMoreIncremental = false;
                this.landmarksHistoryNextBeforeSeq = null;
                this.landmarksAppliedChangeCursor = '0';
                this.landmarksObservedWatermark = '0';
                this.decryptCache.invalidateSessionStream(this.sessionId, 'main');

                const markRec = await this.repository.resetSessionMainCacheAtomic({
                    accountKey: this.accountKey,
                    sessionId: this.sessionId,
                    expectedCacheEpoch: capturedEpoch,
                    expectedStateVersion: preResetVersion,
                    resetState: 'recovering',
                    statePatch: { needsMainCatchUp: true },
                });
                if (!markRec.committed) {
                    if (markRec.reason === 'stale_cache_epoch') {
                        this.handleCacheEpochAdvanced(markRec.currentEpoch, {
                            fromSelfClear: false,
                        });
                    } else if (markRec.reason === 'state_version_conflict') {
                        const winning = await this.reloadMainFromWinningDurableState(
                            capturedEpoch,
                            capturedVisitEpoch,
                            barrier,
                        );
                        if (
                            winning?.resetState === 'ready' &&
                            (this.getActivePendingMainWindowRecovery() !== null ||
                                compareDecimalSeq(
                                    this.observedHighWatermark,
                                    this.appliedChangeCursor,
                                ) > 0)
                        ) {
                            continue;
                        }
                    }
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }
                const recoveringStateVersion = markRec.value.stateVersion;
                this.emit();

                const recoveryGate = this.createGate({
                    cacheEpoch: capturedEpoch,
                    visitEpoch: capturedVisitEpoch,
                    mainSyncEpoch: resetSyncEpoch,
                    mainResetBarrier: barrier,
                    requireOpen: true,
                });

                const anchorSeq =
                    this.readingState.mode !== 'Following' && this.readingState.anchorMainSeq > 0
                        ? this.readingState.anchorMainSeq
                        : undefined;
                let page: MainPageResponse;
                try {
                    page = await this.remote.getMainPage({
                        sessionId: this.sessionId,
                        mode: anchorSeq ? 'around_seq' : 'latest',
                        ...(anchorSeq ? { seq: anchorSeq } : {}),
                        limit: this.pageSize,
                    });
                } catch (err) {
                    if (this.isOwnershipValid(recoveryGate)) {
                        const failCommit = await this.repository.resetSessionMainCacheAtomic({
                            accountKey: this.accountKey,
                            sessionId: this.sessionId,
                            expectedCacheEpoch: capturedEpoch,
                            expectedStateVersion: recoveringStateVersion,
                            resetState: 'recovery_failed',
                            statePatch: { needsMainCatchUp: true },
                        });
                        // W2-A: Strictly re-verify full recoveryGate AFTER await BEFORE publishing ANY failure state!
                        if (!this.isOwnershipValid(recoveryGate)) {
                            if (!failCommit.committed && failCommit.reason === 'stale_cache_epoch') {
                                this.handleCacheEpochAdvanced(failCommit.currentEpoch, {
                                    fromSelfClear: false,
                                });
                            }
                            throw err;
                        }
                        if (!failCommit.committed) {
                            if (failCommit.reason === 'stale_cache_epoch') {
                                this.handleCacheEpochAdvanced(failCommit.currentEpoch, {
                                    fromSelfClear: false,
                                });
                            } else if (failCommit.reason === 'state_version_conflict') {
                                // Another instance won the reset race while our fetch failed -> adopt winning state!
                                await this.reloadMainFromWinningDurableState(
                                    capturedEpoch,
                                    capturedVisitEpoch,
                                    barrier,
                                );
                            }
                            throw err;
                        }
                        this.mainResetState = 'recovery_failed';
                        if (this.mainResetBarrier === barrier) {
                            this.mainResetBarrier = null;
                        }
                        this.needsMainCatchUp = true;
                        this.emit();
                    }
                    throw err;
                }

                if (!this.isOwnershipValid(recoveryGate)) {
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }

                const freshCoverage: CoverageRange[] =
                    page.coveredFromSeq > 0 && page.coveredToSeq >= page.coveredFromSeq
                        ? [
                              {
                                  coveredFromSeq: page.coveredFromSeq,
                                  coveredToSeq: page.coveredToSeq,
                                  snapshotChangeSeq: page.snapshotChangeSeq,
                              },
                          ]
                        : [];

                const nextObs = maxDecimalSeq(this.observedHighWatermark, page.snapshotChangeSeq);
                const stillNeedsCatchUp = compareDecimalSeq(nextObs, page.snapshotChangeSeq) > 0;

                // S1-A / P0-1 / P0-5: Persist recovery snapshot & `ready` state WITH `expectedStateVersion` CAS!
                const commitReset = await this.repository.resetSessionMainCacheAtomic({
                    accountKey: this.accountKey,
                    sessionId: this.sessionId,
                    expectedCacheEpoch: capturedEpoch,
                    expectedStateVersion: recoveringStateVersion,
                    resetState: 'ready',
                    snapshotRows: page.items,
                    statePatch: {
                        mainCoverageRanges: freshCoverage,
                        appliedChangeCursor: page.snapshotChangeSeq,
                        observedHighWatermark: nextObs,
                        sessionWatermarkChangeSeq: maxDecimalSeq(
                            this.sessionWatermarkChangeSeq,
                            page.snapshotChangeSeq,
                        ),
                        latestMainSeq: Math.max(this.latestMainSeq, page.latestMainSeq),
                        oldestMainSeq: page.oldestMainSeq,
                        totalReadable: Math.max(this.totalReadable, page.totalReadable),
                        latestTurn: page.latestTurn,
                        hasInitializedMainCursor: true,
                        needsMainCatchUp: stillNeedsCatchUp,
                    },
                });
                if (!commitReset.committed) {
                    if (commitReset.reason === 'stale_cache_epoch') {
                        this.handleCacheEpochAdvanced(commitReset.currentEpoch, {
                            fromSelfClear: false,
                        });
                        return { appliedCount: 0, requiresSnapshotReset: true };
                    }
                    if (commitReset.reason === 'state_version_conflict') {
                        // S1-A / T2 / U3: Another instance won the reset CAS race! Reload winning DB state!
                        const winning = await this.reloadMainFromWinningDurableState(
                            capturedEpoch,
                            capturedVisitEpoch,
                            barrier,
                        );
                        if (
                            winning?.resetState === 'recovering' ||
                            winning?.resetState === 'recovery_failed'
                        ) {
                            // Peer is either actively recovering (watcher armed) or wrote recovery_failed
                            // (bounded cancellable takeover retry already scheduled in reload)!
                            break;
                        }
                        if (
                            this.mainCatchUpRequestedWhileInFlight ||
                            this.getActivePendingMainWindowRecovery() !== null ||
                            compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) >
                                0
                        ) {
                            this.mainCatchUpRequestedWhileInFlight = false;
                            continue;
                        }
                        break;
                    }
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }
                if (!this.isOwnershipValid(recoveryGate)) {
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }

                const winningRows = commitReset.winningRows ?? page.items;
                this.l2MainRows = winningRows.map(deepCloneV2);
                this.knownMainIdsInL1 = new Set(this.l2MainRows.map((r) => r.id));
                for (const row of this.l2MainRows) {
                    this.handleTerminalTurnEphemeralClosure(row);
                }
                this.alignSessionStateFromDurable(commitReset.value);
                this.mainProjectionAppliedCursor = commitReset.value.appliedChangeCursor;
                if (this.mainResetBarrier === barrier) {
                    this.mainResetBarrier = null;
                }
                this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);
                this.syncReadingStateAfterBackgroundUpdate();
                this.emit();

                // Drain buffered WS events strictly newer than `page.snapshotChangeSeq`!
                for (const buffered of barrier.bufferedEvents) {
                    if (
                        this.isEpochStale(buffered.capturedEpoch) ||
                        this.mainSyncEpoch !== resetSyncEpoch
                    ) {
                        break;
                    }
                    if (
                        buffered.event.kind === 'row_upsert' &&
                        compareDecimalSeq(buffered.event.row.changeSeq, page.snapshotChangeSeq) <= 0
                    ) {
                        continue;
                    }
                    if (
                        buffered.event.kind === 'subscribe_ack' &&
                        compareDecimalSeq(buffered.event.ackChangeSeq, page.snapshotChangeSeq) <= 0
                    ) {
                        continue;
                    }
                    await this.handleIncomingMainEvent(
                        buffered.event,
                        buffered.capturedEpoch,
                        capturedVisitEpoch,
                    );
                }

                // S2-A: Unified post-reset loop continuation! If buffered reconnect ACK or live WS pushed
                // observed > applied or requested catch-up while reset was in flight, continue immediately!
                if (
                    this.mainCatchUpRequestedWhileInFlight ||
                    compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) > 0
                ) {
                    this.mainCatchUpRequestedWhileInFlight = false;
                    continue;
                }
                break;
            }

            if (!response) break;

            const commitGate = this.createGate({
                cacheEpoch: capturedEpoch,
                visitEpoch: capturedVisitEpoch,
                mainSyncEpoch: capturedSyncEpoch,
                requireOpen: true,
                requireMainReady: true,
            });

            const pageResult = await this.enqueueMainCommit(async () => {
                if (!this.isOwnershipValid(commitGate)) {
                    return { done: true, added: 0 };
                }

                const cursorBefore = this.appliedChangeCursor;
                if (
                    cursorBefore !== requestAfter &&
                    compareDecimalSeq(response!.nextChangeSeq, cursorBefore) <= 0
                ) {
                    return { done: true, added: 0 };
                }

                const newRows = response!.changes.filter(
                    (row) => compareDecimalSeq(row.changeSeq, cursorBefore) > 0,
                );
                const sortedNewRows = [...newRows].sort((a, b) => a.mainSeq - b.mainSeq);
                const nextApplied = maxDecimalSeq(cursorBefore, response!.nextChangeSeq);
                const nextObs = maxDecimalSeq(
                    this.observedHighWatermark,
                    response!.snapshotChangeSeq,
                );
                const nextNeeds =
                    response!.hasMore || compareDecimalSeq(nextObs, nextApplied) > 0;

                // Compute contiguous coverage runs without bridging gaps (INV-09)
                let candidateCoverage = this.coverageRanges;
                if (sortedNewRows.length > 0) {
                    const runs: Array<{ from: number; to: number }> = [];
                    for (const r of sortedNewRows) {
                        const prev = runs[runs.length - 1];
                        if (!prev) runs.push({ from: r.mainSeq, to: r.mainSeq });
                        else if (r.mainSeq <= prev.to + 1)
                            prev.to = Math.max(prev.to, r.mainSeq);
                        else runs.push({ from: r.mainSeq, to: r.mainSeq });
                    }
                    for (const run of runs) {
                        const isColdStartPrefix =
                            candidateCoverage.length === 0 &&
                            (cursorBefore === '0' || run.from === 1);
                        const touchesExisting = candidateCoverage.some(
                            (c) =>
                                run.from <= c.coveredToSeq + 1 && run.to >= c.coveredFromSeq - 1,
                        );
                        if (isColdStartPrefix || touchesExisting) {
                            candidateCoverage = mergeCoverageRanges(candidateCoverage, {
                                coveredFromSeq: run.from,
                                coveredToSeq: run.to,
                                snapshotChangeSeq: nextApplied,
                            });
                        }
                    }
                }

                // P0-5 / R9: Persist to Repository FIRST, then publish memory & cursor!
                try {
                    const res = await this.repository.upsertMainRowsAtomic({
                        accountKey: this.accountKey,
                        sessionId: this.sessionId,
                        expectedCacheEpoch: capturedEpoch,
                        expectedResetState: 'ready',
                        rows: newRows,
                        statePatch: {
                            mainCoverageRanges: candidateCoverage,
                            appliedChangeCursor: nextApplied,
                            observedHighWatermark: nextObs,
                            sessionWatermarkChangeSeq: maxDecimalSeq(
                                this.sessionWatermarkChangeSeq,
                                response!.snapshotChangeSeq,
                            ),
                            latestMainSeq: Math.max(this.latestMainSeq, response!.latestMainSeq),
                            totalReadable: Math.max(this.totalReadable, response!.totalReadable),
                            latestTurn: response!.latestTurn,
                            hasInitializedMainCursor: true,
                            needsMainCatchUp: nextNeeds,
                        },
                    });
                    if (!res.committed) {
                        if (res.reason === 'stale_cache_epoch') {
                            this.handleCacheEpochAdvanced(res.currentEpoch, {
                                fromSelfClear: false,
                            });
                        }
                        return { done: true, added: 0 };
                    }
                    if (!this.isOwnershipValid(commitGate)) {
                        return { done: true, added: 0 };
                    }

                    const prevProjectionCursor = this.mainProjectionAppliedCursor;
                    const prevFirstSeq = this.l2MainRows[0]?.mainSeq ?? 0;
                    const winningSorted = [...(res.winningRows ?? newRows)].sort(
                        (a, b) => a.mainSeq - b.mainSeq,
                    );
                    for (const row of winningSorted) {
                        this.knownMainIdsInL1.add(row.id);
                        this.handleTerminalTurnEphemeralClosure(row);
                        this.maybeMergeMainRowIntoL2(row);
                    }
                    this.alignSessionStateFromDurable(res.value);

                    // S3-A: When `Following`, ensure large batch catch-up slides smoothly to the
                    // authoritative tail (even when batch > l2MaxRows) and emits a real tail transaction!
                    if (
                        this.readingState.mode === 'Following' &&
                        this.readingState.followLatest &&
                        this.l2MainRows.length > 0
                    ) {
                        const tailRow = this.l2MainRows[this.l2MainRows.length - 1];
                        const nextFirstSeq = this.l2MainRows[0].mainSeq;
                        this.pinnedVisibleRange = {
                            topSeq: tailRow.mainSeq,
                            bottomSeq: tailRow.mainSeq,
                        };
                        if (prevFirstSeq > 0 && nextFirstSeq > prevFirstSeq) {
                            this.readingState = {
                                ...this.readingState,
                                anchorMainId: tailRow.id,
                                anchorMainSeq: tailRow.mainSeq,
                                offsetFromVisibleTop: 0,
                                activeAnchorTransaction: {
                                    token: `jump:${this.windowEpoch}:${tailRow.mainSeq}:${this.now()}`,
                                    reason: 'jump',
                                    itemId: tailRow.id,
                                    targetViewportY: 0,
                                    windowEpoch: this.windowEpoch,
                                },
                            };
                        }
                    }

                    // S1-B / T1 / U1 / U2: If another instance advanced shared DB durable cursor beyond `nextApplied`,
                    // verify coverage & refresh existing L2 rows with full gate before claiming durable cursor!
                    if (compareDecimalSeq(res.value.appliedChangeCursor, nextApplied) > 0) {
                        const verdict = await this.refreshMainL2WindowFromRepository(
                            res.value,
                            commitGate,
                        );
                        if (verdict.status === 'aborted' || !this.isOwnershipValid(commitGate)) {
                            return { done: true, added: 0 };
                        }
                        if (verdict.status === 'missing_coverage') {
                            this.needsMainCatchUp = true;
                        }
                    } else {
                        this.mainProjectionAppliedCursor = maxDecimalSeq(
                            prevProjectionCursor,
                            res.value.appliedChangeCursor,
                        );
                    }

                    this.reconcileLatestTurnExpansionState(capturedEpoch, capturedVisitEpoch);
                    this.syncReadingStateAfterBackgroundUpdate();
                    this.emit();
                    return { done: false, added: newRows.length };
                } catch (err) {
                    // P0-5 / R9 / V4: Persistence threw -> DO NOT advance appliedChangeCursor; set needsMainCatchUp!
                    if (
                        !this.disposed &&
                        !this.isEpochStale(capturedEpoch) &&
                        this.expansionState.visitEpoch === capturedVisitEpoch
                    ) {
                        this.needsMainCatchUp = true;
                        this.recordMainError(
                            err instanceof Error ? err.message : String(err),
                            true,
                        );
                        this.emit();
                    }
                    throw err;
                }
            });

            appliedCount += pageResult.added;
            if (pageResult.done) break;

            if (response.hasMore) {
                continue;
            }
            if (
                this.mainCatchUpRequestedWhileInFlight ||
                (pageResult.added > 0 &&
                    compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) > 0)
            ) {
                this.mainCatchUpRequestedWhileInFlight = false;
                continue;
            }
            break;
        }

        // S6 (P1-1): Authoritative catch-up / reset finished -> coordinate auto-expand for any
        // active `latestTurn` created while disconnected (respecting visitEpoch & suppression rules).
        // Decoupled from `inFlightMainCatchUp` so slow/failing `v4:process` expand NEVER head-of-line blocks main catch-up!
        if (
            !this.disposed &&
            this.isOpen &&
            this.mainResetState === 'ready' &&
            !this.isEpochStale(capturedEpoch) &&
            this.expansionState.visitEpoch === capturedVisitEpoch
        ) {
            void this.applyLatestTurnAutoExpand(capturedEpoch, capturedVisitEpoch).catch(() => {});
        }

        return { appliedCount, requiresSnapshotReset };
    }

    /**
     * P0-1 / P0-5: Durable-first HTTP page commit with unified ownership gate, stale snapshot
     * rejection (`sourceSnapshotChangeSeq`), and L2 construction strictly from arbitrated winning rows!
     */
    private async commitMainPageFromRemote(
        page: MainPageResponse,
        gate: RequestOwnershipGate,
        options: {
            replaceL2Window: boolean;
            isLatestMode: boolean;
            initializeCursorOnColdStart?: boolean;
            prependAnchorFallback?: SessionMainMessageV2;
            appendNewer?: boolean;
        },
    ): Promise<boolean> {
        return this.enqueueMainCommit(async () => {
            if (!this.isOwnershipValid(gate)) return false;

            // P0-1 (R1 / R2): Reject stale HTTP page whose snapshot was captured BEFORE our durable applied cursor!
            if (
                this.hasInitializedMainCursor &&
                compareDecimalSeq(page.snapshotChangeSeq, this.appliedChangeCursor) < 0
            ) {
                return false;
            }

            const incomingCoverage: CoverageRange | null =
                page.coveredFromSeq > 0 && page.coveredToSeq >= page.coveredFromSeq
                    ? {
                          coveredFromSeq: page.coveredFromSeq,
                          coveredToSeq: page.coveredToSeq,
                          snapshotChangeSeq: page.snapshotChangeSeq,
                      }
                    : null;

            const shouldInitCursor =
                Boolean(options.initializeCursorOnColdStart) && !this.hasInitializedMainCursor;

            const res = await this.repository.upsertMainRowsAtomic({
                accountKey: this.accountKey,
                sessionId: this.sessionId,
                expectedCacheEpoch: gate.cacheEpoch,
                expectedResetState: 'ready',
                sourceSnapshotChangeSeq: page.snapshotChangeSeq,
                rows: page.items,
                statePatch: {
                    incomingCoverage,
                    appliedChangeCursor: shouldInitCursor ? page.snapshotChangeSeq : undefined,
                    observedHighWatermark: page.snapshotChangeSeq,
                    sessionWatermarkChangeSeq: page.snapshotChangeSeq,
                    latestMainSeq: page.latestMainSeq,
                    oldestMainSeq: page.oldestMainSeq,
                    totalReadable: page.totalReadable,
                    latestTurn: page.latestTurn,
                    hasInitializedMainCursor: shouldInitCursor ? true : undefined,
                },
            });

            if (!res.committed) {
                if (res.reason === 'stale_cache_epoch') {
                    this.handleCacheEpochAdvanced(res.currentEpoch, { fromSelfClear: false });
                }
                return false;
            }

            if (!this.isOwnershipValid(gate)) return false;

            const prevProjectionCursor = this.mainProjectionAppliedCursor;

            // P0-1 C: Build L2 strictly from the Repository's arbitrated winning rows!
            const winningRows = (res.winningRows ?? page.items)
                .map(deepCloneV2)
                .sort((a, b) => a.mainSeq - b.mainSeq);

            for (const row of winningRows) {
                this.knownMainIdsInL1.add(row.id);
                this.handleTerminalTurnEphemeralClosure(row);
            }

            this.alignSessionStateFromDurable(res.value);

            if (options.replaceL2Window) {
                this.l2MainRows = winningRows;
            } else if (options.prependAnchorFallback) {
                this.prependToL2PreservingPinned(winningRows, options.prependAnchorFallback);
            } else if (options.appendNewer) {
                this.appendToL2PreservingPinned(winningRows);
            }

            // S1-B / T1 / U1 / U2: If another instance sharing the same Repository advanced durable `appliedChangeCursor`
            // beyond THIS Store's `mainProjectionAppliedCursor`, verify coverage & refresh with full gate!
            if (
                !options.replaceL2Window &&
                compareDecimalSeq(res.value.appliedChangeCursor, prevProjectionCursor) > 0
            ) {
                const verdict = await this.refreshMainL2WindowFromRepository(res.value, gate);
                if (verdict.status === 'aborted' || !this.isOwnershipValid(gate)) {
                    return false;
                }
                if (verdict.status === 'missing_coverage') {
                    this.needsMainCatchUp = true;
                    void this.catchUpMainChanges().catch(() => {});
                }
            } else {
                if (options.replaceL2Window) {
                    this.pendingMainWindowRecovery = null;
                }
                this.mainProjectionAppliedCursor = maxDecimalSeq(
                    prevProjectionCursor,
                    res.value.appliedChangeCursor,
                );
            }

            this.emit();
            return true;
        });
    }

    private computeAdjacentLatestCoverage(
        mainSeq: MainSeq,
        snapshotChangeSeq: ChangeSeq,
    ): CoverageRange | null {
        if (this.coverageRanges.length === 0) {
            return {
                coveredFromSeq: mainSeq,
                coveredToSeq: mainSeq,
                snapshotChangeSeq,
            };
        }
        const last = this.coverageRanges[this.coverageRanges.length - 1];
        if (mainSeq <= last.coveredToSeq + 1 && mainSeq >= last.coveredFromSeq) {
            return {
                coveredFromSeq: Math.min(last.coveredFromSeq, mainSeq),
                coveredToSeq: Math.max(last.coveredToSeq, mainSeq),
                snapshotChangeSeq,
            };
        }
        return null;
    }

    private maybeMergeMainRowIntoL2(row: SessionMainMessageV2): void {
        if (this.l2MainRows.length === 0) {
            if (this.readingState.mode === 'Following') {
                this.l2MainRows = [deepCloneV2(row)];
            }
            return;
        }

        const firstSeq = this.l2MainRows[0].mainSeq;
        const lastSeq = this.l2MainRows[this.l2MainRows.length - 1].mainSeq;
        const existingIdx = this.l2MainRows.findIndex((r) => r.id === row.id);

        if (existingIdx !== -1) {
            const existing = this.l2MainRows[existingIdx];
            if (
                row.rowRevision > existing.rowRevision ||
                (row.rowRevision === existing.rowRevision &&
                    compareDecimalSeq(row.changeSeq, existing.changeSeq) >= 0)
            ) {
                this.l2MainRows = [
                    ...this.l2MainRows.slice(0, existingIdx),
                    deepCloneV2(row),
                    ...this.l2MainRows.slice(existingIdx + 1),
                ];
            }
            return;
        }

        if (row.mainSeq >= firstSeq && row.mainSeq <= lastSeq) {
            this.l2MainRows = [...this.l2MainRows, deepCloneV2(row)].sort(
                (a, b) => a.mainSeq - b.mainSeq,
            );
            return;
        }

        if (
            row.mainSeq === lastSeq + 1 &&
            (this.readingState.mode === 'Following' || this.l2MainRows.length < this.l2MaxRows)
        ) {
            this.appendToL2PreservingPinned([row]);
        }
    }

    private mergeSessionWatermarks(params: {
        snapshotChangeSeq: ChangeSeq;
        latestMainSeq: MainSeqWatermark;
        totalReadable: number;
        latestTurn: LatestTurnSummary | null;
    }): void {
        if (compareDecimalSeq(params.snapshotChangeSeq, this.sessionWatermarkChangeSeq) < 0) {
            return;
        }
        this.sessionWatermarkChangeSeq = params.snapshotChangeSeq;
        this.latestMainSeq = Math.max(this.latestMainSeq, params.latestMainSeq);
        this.totalReadable = Math.max(this.totalReadable, params.totalReadable);

        if (params.latestTurn) {
            if (
                !this.latestTurn ||
                params.latestTurn.capsuleMainSeq > this.latestTurn.capsuleMainSeq ||
                (params.latestTurn.turnId === this.latestTurn.turnId &&
                    compareDecimalSeq(
                        params.latestTurn.visibleChangeSeq,
                        this.latestTurn.visibleChangeSeq,
                    ) >= 0)
            ) {
                this.latestTurn = deepCloneV2(params.latestTurn);
            }
            if (isTerminalTurnStatus(params.latestTurn.status)) {
                this.decryptCache.markTurnTerminated(this.sessionId, params.latestTurn.turnId);
            }
        }
    }

    private handleTerminalTurnEphemeralClosure(row: SessionMainMessageV2): void {
        if (row.itemType === 'turn_process' && row.turnId && row.turnControl) {
            // Reconcile process observed watermark from authoritative main capsule control column
            // so a dropped tail process WS frame before FinalizeTurn ALWAYS triggers process catch-up!
            const capsuleProcSeq = row.turnControl.processChangeSeq;
            const prevObs = this.processObservedWatermarkByTurn.get(row.turnId) ?? '0';
            const nextObs = maxDecimalSeq(prevObs, capsuleProcSeq);
            this.processObservedWatermarkByTurn.set(row.turnId, nextObs);
            const applied = this.processAppliedCursorByTurn.get(row.turnId) ?? '0';
            if (
                compareDecimalSeq(nextObs, applied) > 0 &&
                getEffectiveExpandedTurnIds(this.expansionState).has(row.turnId)
            ) {
                this.needsProcessCatchUpByTurn.add(row.turnId);
                if (this.isOnline && this.processOwnerByTurn.get(row.turnId)?.state === 'ready') {
                    void this.catchUpProcessChanges(row.turnId).catch(() => {});
                }
            }
            if (isTerminalTurnStatus(row.turnControl.turnStatus)) {
                this.decryptCache.markTurnTerminated(this.sessionId, row.turnId);
            }
        }
        this.syncLandmarkFromMainRow(row);
    }

    /**
     * P1-3: Keep loaded minimap landmarks consistent when a main row is redacted or revised.
     */
    private syncLandmarkFromMainRow(row: SessionMainMessageV2): void {
        if (!this.landmarksLoaded || this.landmarks.length === 0) return;
        const idx = this.landmarks.findIndex((l) => l.mainId === row.id);
        if (idx === -1) return;
        const existing = this.landmarks[idx];
        if (row.rowRevision < existing.rowRevision) return;
        if (row.landmark === null) {
            this.landmarks = [
                ...this.landmarks.slice(0, idx),
                ...this.landmarks.slice(idx + 1),
            ];
            return;
        }
        if (
            row.rowRevision > existing.rowRevision ||
            compareDecimalSeq(row.changeSeq, existing.changeSeq) > 0
        ) {
            const updated: LandmarkItemV2 = {
                mainId: row.id,
                mainSeq: row.mainSeq,
                turnId: row.turnId,
                landmark: row.landmark,
                relatedMainId: row.relatedMainId,
                previewCiphertext: row.previewCiphertext,
                rowRevision: row.rowRevision,
                changeSeq: row.changeSeq,
            };
            this.landmarks = [
                ...this.landmarks.slice(0, idx),
                updated,
                ...this.landmarks.slice(idx + 1),
            ];
        }
    }

    private syncReadingStateAfterBackgroundUpdate(): void {
        const latestRow =
            this.l2MainRows.length > 0 ? this.l2MainRows[this.l2MainRows.length - 1] : null;
        const l2CoversLatest =
            this.latestMainSeq === 0 ||
            (latestRow !== null && latestRow.mainSeq >= this.latestMainSeq);

        if (
            this.readingState.mode === 'Following' &&
            this.readingState.followLatest &&
            !l2CoversLatest
        ) {
            // S3-A: NEVER assign `totalReadable` to `bottomVisibleBoundary` when L2 has NOT
            // actually reached `latestMainSeq`! Preserve actual visible boundary & honest unread count.
            const actualBoundary: BottomVisibleBoundary = latestRow
                ? {
                      mainId: latestRow.id,
                      mainSeq: latestRow.mainSeq,
                      readableThrough: Math.min(
                          this.readingState.bottomVisibleBoundary.readableThrough ||
                              latestRow.readableThrough,
                          latestRow.readableThrough,
                      ),
                  }
                : this.readingState.bottomVisibleBoundary;
            this.readingState = {
                ...this.readingState,
                latestKnownMainSeq: this.latestMainSeq,
                totalReadable: this.totalReadable,
                bottomVisibleBoundary: actualBoundary,
                unreadBelowCount: computeUnreadBelowCount(
                    this.totalReadable,
                    actualBoundary.readableThrough,
                ),
            };
            return;
        }

        this.readingState = applyBackgroundSyncToReadingState(this.readingState, {
            remoteLatestMainSeq: this.latestMainSeq,
            remoteTotalReadable: this.totalReadable,
            latestMainRow: latestRow,
        });

        if (
            this.readingState.mode === 'Following' &&
            this.readingState.followLatest &&
            latestRow &&
            l2CoversLatest
        ) {
            this.pinnedVisibleRange = {
                topSeq: latestRow.mainSeq,
                bottomSeq: latestRow.mainSeq,
            };
        }
    }

    // ========================================================================
    // User Commands (`sendUserMessage`, `respondCard`, `sendCommand`)
    // ========================================================================

    async sendUserMessage(params: {
        operationId: string;
        localId: string;
        content: EncryptedContent;
        mainId?: string;
        landmark?: MessageLandmarkV2 | null;
        previewCiphertext?: string | null;
    }): Promise<CommandReceipt> {
        this.onUserSentMessage();
        return this.remote.sendCommand({
            sessionId: this.sessionId,
            operationId: params.operationId,
            issuedAt: this.now(),
            domain: 'client',
            type: 'SendUserMessage',
            localId: params.localId,
            ...(params.mainId ? { mainId: params.mainId } : {}),
            content: params.content,
            landmark: params.landmark ?? 'prompt',
            previewCiphertext: params.previewCiphertext ?? null,
        });
    }

    async respondCard(params: {
        operationId: string;
        cardId: string;
        expectedDecisionVersion: number;
        nextState: 'resolved' | 'rejected';
        responseContent?: EncryptedContent;
        answerLandmark?: 'question-answer' | 'preview-answer' | null;
        answerMainId?: string;
        answerLocalId?: string;
        answerContent?: EncryptedContent;
    }): Promise<CommandReceipt> {
        return this.remote.sendCommand({
            ...params,
            sessionId: this.sessionId,
            issuedAt: this.now(),
            domain: 'client',
            type: 'RespondCard',
        });
    }

    async sendCommand(command: ChatV2Command): Promise<CommandReceipt> {
        return this.remote.sendCommand(command);
    }

    // ========================================================================
    // Clear All V2 Caches (`clearAllV2Caches()` + Passive Cross-Tab Recovery)
    // ========================================================================

    async clearAllV2Caches(options?: { reloadIfOpen?: boolean }): Promise<CacheEpoch> {
        const reloadIfOpen = options?.reloadIfOpen ?? true;
        const wasOpen = this.isOpen;

        // S5-B: Mark self-clear ownership BEFORE invoking repository barrier so the repository's
        // synchronous/async epoch listener recognizes this clear as self-initiated and NEVER
        // schedules a duplicate passive rebuild (and strictly 0 rebuilds when `reloadIfOpen: false`)!
        this.activeSelfClearCount += 1;
        let nextEpoch: CacheEpoch;
        try {
            nextEpoch = await this.repository.clearAllWithEpochBarrier(this.accountKey);
            this.selfClearedEpochs.add(nextEpoch);
            if (nextEpoch > this.cacheEpoch) {
                this.handleCacheEpochAdvanced(nextEpoch, { fromSelfClear: true });
            }
        } finally {
            this.activeSelfClearCount = Math.max(0, this.activeSelfClearCount - 1);
        }

        if (reloadIfOpen && wasOpen && this.isOnline) {
            await this.scheduleRebuildAfterClear(nextEpoch);
        } else if (wasOpen && !reloadIfOpen) {
            this.needsRebuildAfterClear = true;
            this.emit();
        }
        return nextEpoch;
    }

    /**
     * P0-8 / R14 / S5-B: Atomically wipes all in-memory state, invalidates all in-flight promises,
     * resets first-stable-frame gate, disconnects old WS subscriptions, and for passive cross-tab
     * notifications schedules AT MOST ONE rebuild per `newEpoch`!
     */
    private handleCacheEpochAdvanced(
        newEpoch: CacheEpoch,
        options: { fromSelfClear: boolean },
    ): void {
        // V1: Strictly monotonic guard — NEVER wipe or trigger passive rebuild for equal/older epochs!
        if (newEpoch <= this.cacheEpoch) {
            return;
        }
        const wasOpen = this.isOpen;

        this.cacheEpoch = newEpoch;
        this.windowEpoch += 1;
        this.mainSyncEpoch += 1;
        this.activeJumpGeneration += 1;
        this.activeOlderPageGeneration += 1;
        this.activeNewerPageGeneration += 1;
        this.processSyncEpochByTurn.clear();
        if (this.activeBootstrapOwner) {
            this.activeBootstrapOwner.buffer = null;
            this.activeBootstrapOwner = null;
        }
        this.clearAllRecoveryTimers();
        this.mainCatchUpRetryAttempt = 0;
        this.processCatchUpRetryAttemptByTurn.clear();
        this.pendingMainWindowRecovery = null;
        this.pendingProcessWindowRecoveryByTurn.clear();
        this.lastMainCatchUpErrorGen = null;
        this.lastProcessCatchUpErrorGenByTurn.clear();
        this.mainResetState = 'ready';
        this.mainResetBarrier = null;
        this.processResetStateByTurn.clear();
        this.processResetBarrierByTurn.clear();

        // Invalidate ALL in-flight promises from previous epoch!
        this.inFlightOlderPromise = null;
        this.inFlightNewerPromise = null;
        this.inFlightMainCatchUp = null;
        this.mainCatchUpRequestedWhileInFlight = false;
        this.inFlightProcessCatchUpByTurn.clear();
        this.processCatchUpRequestedWhileInFlight.clear();
        this.inFlightLandmarks = null;

        this.l2MainRows = [];
        this.pinnedVisibleRange = null;
        this.knownMainIdsInL1.clear();
        this.coverageRanges = [];
        this.appliedChangeCursor = '0';
        this.mainProjectionAppliedCursor = '0';
        this.observedHighWatermark = '0';
        this.sessionWatermarkChangeSeq = '0';
        this.latestMainSeq = 0;
        this.oldestMainSeq = 0;
        this.totalReadable = 0;
        this.latestTurn = null;
        this.hasInitializedMainCursor = false;
        this.needsMainCatchUp = false;

        this.processByTurn.clear();
        this.processExpandedOrder.length = 0;
        this.processCoverageByTurn.clear();
        this.processPlacementsByTurn.clear();
        this.processAppliedCursorByTurn.clear();
        this.processProjectionCursorByTurn.clear();
        this.processObservedWatermarkByTurn.clear();
        this.processLatestSeqByTurn.clear();
        this.processOldestSeqByTurn.clear();
        this.processHasInitializedCursorByTurn.clear();
        this.needsProcessCatchUpByTurn.clear();
        this.processErrorsByTurn.clear();

        this.decryptCache.clearAll();

        // Reset first-stable-frame gate & landmarks cleanly for new generation!
        this.firstStableFrameNotified = false;
        this.landmarks = [];
        this.landmarksLoaded = false;
        this.landmarksLoading = false;
        this.landmarksHasMoreOlder = false;
        this.landmarksHasMoreIncremental = false;
        this.landmarksHistoryNextBeforeSeq = null;
        this.landmarksAppliedChangeCursor = '0';
        this.landmarksObservedWatermark = '0';

        this.lastJumpHint = null;
        this.lastError = null;
        this.isLoadingInitial = false;
        this.isLoadingOlder = false;
        this.isLoadingNewer = false;
        this.isJumping = false;

        this.disconnectWs();
        this.expandGenerationByTurn.clear();

        // Reset expansion & reading state cleanly (preserving `draftText` and `pendingOutbox`!)
        this.expansionState = createInitialExpansionState(this.expansionState.visitEpoch + 1);
        this.readingState = resolveReadingPositionOnOpen({
            savedPosition: null,
            wasClearedCache: true,
            localCoverage: [],
            localMainRows: [],
            isOnline: this.isOnline,
            latestKnownMainSeq: 0,
            totalReadable: 0,
            windowEpoch: this.windowEpoch,
        });

        this.needsRebuildAfterClear = wasOpen;
        this.emit();

        // P0-8 / R14 / S5-B: ONLY passive cross-tab notifications schedule automatic rebuild!
        if (!options.fromSelfClear && wasOpen && this.isOnline && !this.disposed) {
            void this.scheduleRebuildAfterClear(newEpoch);
        }
    }

    private scheduleRebuildAfterClear(targetEpoch: CacheEpoch): Promise<void> {
        const existing = this.rebuildPromiseByEpoch.get(targetEpoch);
        if (existing) {
            return existing;
        }
        const work = (async () => {
            if (this.disposed || !this.isOpen || !this.isOnline || this.cacheEpoch !== targetEpoch) {
                return;
            }
            await this.openSession({ pageSize: this.pageSize, waitForRemote: true });
        })();
        this.rebuildPromiseByEpoch.set(targetEpoch, work);
        this.inFlightRebuildAfterClear = work;
        void work
            .catch(() => {})
            .finally(() => {
                if (this.rebuildPromiseByEpoch.get(targetEpoch) === work) {
                    this.rebuildPromiseByEpoch.delete(targetEpoch);
                }
                if (this.inFlightRebuildAfterClear === work) {
                    this.inFlightRebuildAfterClear = null;
                }
            });
        return work;
    }

    /** Optional helper for tests/UI to await passive cross-tab rebuild completion after Clear Cache. */
    async waitForPendingRebuild(): Promise<void> {
        if (this.inFlightRebuildAfterClear) {
            await this.inFlightRebuildAfterClear;
        }
    }

    private isEpochStale(capturedEpoch: CacheEpoch): boolean {
        return this.disposed || capturedEpoch !== this.cacheEpoch;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.isOpen = false;
        if (this.activeBootstrapOwner) {
            this.activeBootstrapOwner.buffer = null;
            this.activeBootstrapOwner = null;
        }
        this.clearAllRecoveryTimers();
        this.pendingMainWindowRecovery = null;
        this.pendingProcessWindowRecoveryByTurn.clear();
        this.disconnectWs();
        this.unsubscribeRepoEpoch();
        this.listeners.clear();
    }
}
