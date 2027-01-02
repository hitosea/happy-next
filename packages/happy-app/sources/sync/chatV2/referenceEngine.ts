/**
 * Happy Next v2 Reference Protocol Engine (Server Transaction State Machine + Client Convergence Store).
 *
 * Pure TypeScript reference implementation of Rev 2.1 for Phase 0A protocol freezing & INV-01 ~ INV-14 verification.
 */

import {
    BottomVisibleBoundary,
    CacheEpoch,
    CardState,
    ChangeSeq,
    ChatV2Command,
    ChatV2RemoteSource,
    ChatV2Subscription,
    CommandErrorCode,
    CommandReceipt,
    CommandReceiptPolicy,
    CoverageRange,
    EncryptedContent,
    EphemeralStreamDelta,
    ExpansionState,
    LandmarkItemV2,
    LandmarksQuery,
    LandmarksResponse,
    LatestTurnSummary,
    MainChangesQuery,
    MainChangesResponse,
    MainItemType,
    MainPageQuery,
    MainPageResponse,
    MainSeq,
    MainSeqWatermark,
    ProcessChangesQuery,
    ProcessChangesResponse,
    ProcessCoverageRange,
    ProcessPageQuery,
    ProcessPageResponse,
    ProcessPartInput,
    ProcessPlacement,
    PromotedPartLocation,
    ReadingPosition,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    TurnControl,
    WsMainEvent,
    WsProcessEvent,
    addDecimalSeq,
    canTransitionTurnStatus,
    chatV2CommandSchema,
    compareDecimalSeq,
    computeFinalizationManifestDigest,
    formatPersistedDecryptCacheKey,
    isActiveTurnStatus,
    isReadableForItemType,
    isTerminalCardState,
    isTerminalTurnStatus,
    maxDecimalSeq,
    sessionMainMessageV2Schema,
    sessionProcessMessageV2Schema,
} from './contracts';
import {
    EphemeralStreamSlotState,
    ProjectTimelineResult,
    ReadingViewState,
    TurnProcessWindowData,
    applyBackgroundSyncToReadingState,
    clearEphemeralStreamState,
    createInitialExpansionState,
    getEffectiveExpandedTurnIds,
    mergeCoverageRanges,
    projectTimeline,
    reconcileRestoringFrozen,
    reduceEphemeralStreamState,
    reduceExpansionState,
    resolveBottomVisibleBoundary,
    resolveBottomVisibleReadableThrough,
    resolveReadingPositionOnOpen,
    selectContiguousL2MainWindow,
    updateBottomVisibleBoundary,
} from './projection';

// ============================================================================
// Helpers: Deterministic Request Fingerprinting & Deep Clone
// ============================================================================

function canonicalizeForFingerprint(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(canonicalizeForFingerprint);
    }
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
        if (key === 'issuedAt') continue;
        const val = obj[key];
        if (val !== undefined) {
            sorted[key] = canonicalizeForFingerprint(val);
        }
    }
    return sorted;
}

export function computeCommandFingerprint(command: ChatV2Command): string {
    return JSON.stringify(canonicalizeForFingerprint(command));
}

function deepClone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function buildPlacements(
    turnId: string,
    rows: readonly SessionProcessMessageV2[],
    mainRowsBySeq: ReadonlyMap<MainSeq, SessionMainMessageV2>,
): ProcessPlacement[] {
    if (rows.length === 0) return [];
    const sorted = [...rows].sort((a, b) => a.processSeq - b.processSeq);
    const placements: ProcessPlacement[] = [];
    for (const row of sorted) {
        const prev = placements[placements.length - 1];
        if (
            prev &&
            prev.afterMainSeq === row.afterMainSeq &&
            row.processSeq === prev.toProcessSeq + 1
        ) {
            prev.toProcessSeq = row.processSeq;
            prev.count += 1;
        } else {
            const boundaryRow = mainRowsBySeq.get(row.afterMainSeq);
            placements.push({
                turnId,
                afterMainSeq: row.afterMainSeq,
                fromProcessSeq: row.processSeq,
                toProcessSeq: row.processSeq,
                count: 1,
                readableThroughAtBoundary: boundaryRow?.readableThrough ?? 0,
                anchorMainId: boundaryRow?.id ?? null,
            });
        }
    }
    return placements;
}

// ============================================================================
// 1. Reference Server Transaction State Machine (`ReferenceChatV2Server`)
// ============================================================================

export interface ReferenceServerOptions {
    sessionId: string;
    now?: () => number;
    /** Optional receipt retention & retry window policy (R11). */
    receiptPolicy?: CommandReceiptPolicy;
}

export interface DeliveryIssueRecord {
    mainMessageId: string;
    issueCode: string;
    detail?: string;
    recordedAt: number;
}

export interface PendingMessageRecord {
    localId: string;
    content: EncryptedContent;
    priority: number;
    createdAt: number;
}

export class ReferenceChatV2Server {
    readonly sessionId: string;
    readonly messageVersion = 2 as const;

    private readonly now: () => number;
    private readonly receiptPolicy: CommandReceiptPolicy | null;
    private idCounter = 0;

    // Session-level authoritative counters (locked first in Session -> TurnControl -> Card/Part -> CommandReceipt)
    private mainLatestSeq = 0;
    private mainChangeSeq = 0n;
    private totalReadable = 0;
    private activeTurnId: string | null = null;
    private minRetainedChangeSeq = 0n;

    // Main stream tables & PostgreSQL-equivalent unique indexes
    private readonly mainRowsById = new Map<string, SessionMainMessageV2>();
    private readonly mainRowsBySeq = new Map<number, SessionMainMessageV2>();
    private readonly mainLocalIdIndex = new Map<string, string>();
    private readonly cardIdIndex = new Map<string, string>();
    private readonly turnCapsuleIndex = new Map<string, string>();
    private readonly triggerIdIndex = new Map<string, string>();
    private readonly assistantPartIndex = new Map<string, string>(); // `${turnId}::${partId}` -> mainId
    private readonly latestMainSeqByTurn = new Map<string, number>();

    // Process stream tables per turnId
    private readonly processRowsByTurn = new Map<string, Map<string, SessionProcessMessageV2>>();
    private readonly processPartIndexByTurn = new Map<string, Map<string, string>>(); // partId -> processRow.id
    private readonly processMinRetainedByTurn = new Map<string, bigint>();

    // Non-message auxiliary tables
    private readonly receipts = new Map<string, CommandReceipt>();
    private readonly pendingQueue = new Map<string, PendingMessageRecord>();
    private readonly deliveryIssues: DeliveryIssueRecord[] = [];

    // WS subscribers & telemetry for INV-08 / INV-14 assertions
    private readonly mainSubscribers = new Set<(event: WsMainEvent) => void>();
    private readonly processSubscribers = new Map<string, Set<(event: WsProcessEvent) => void>>();
    private mainBroadcastCount = 0;
    private processBroadcastCount = 0;
    private readonly mainBroadcastHistory: WsMainEvent[] = [];
    private readonly processBroadcastHistory: WsProcessEvent[] = [];

    constructor(options: ReferenceServerOptions) {
        this.sessionId = options.sessionId;
        this.now = options.now ?? (() => Date.now());
        this.receiptPolicy = options.receiptPolicy ?? null;
    }

    private hasAnyProcessId(id: string): boolean {
        for (const map of this.processRowsByTurn.values()) {
            if (map.has(id)) return true;
        }
        return false;
    }

    /** S4: Allocates a unique entity ID skipping any existing or pre-reserved explicit IDs. */
    private nextId(prefix: string, reserved?: ReadonlySet<string>): string {
        while (true) {
            this.idCounter += 1;
            const candidate = `${prefix}_${this.sessionId}_${this.idCounter}`;
            if (
                !this.mainRowsById.has(candidate) &&
                !this.hasAnyProcessId(candidate) &&
                !reserved?.has(candidate)
            ) {
                return candidate;
            }
        }
    }

    // --- Inspection & Telemetry Helpers ---

    getSessionWatermark(): {
        mainLatestSeq: number;
        mainChangeSeq: ChangeSeq;
        totalReadable: number;
        activeTurnId: string | null;
        minRetainedChangeSeq: ChangeSeq;
    } {
        return {
            mainLatestSeq: this.mainLatestSeq,
            mainChangeSeq: this.mainChangeSeq.toString(10),
            totalReadable: this.totalReadable,
            activeTurnId: this.activeTurnId,
            minRetainedChangeSeq: this.minRetainedChangeSeq.toString(10),
        };
    }

    getAllMainRows(): SessionMainMessageV2[] {
        return [...this.mainRowsBySeq.values()]
            .sort((a, b) => a.mainSeq - b.mainSeq)
            .map((r) => deepClone(r));
    }

    getTurnProcessRows(turnId: string): SessionProcessMessageV2[] {
        const map = this.processRowsByTurn.get(turnId);
        if (!map) return [];
        return [...map.values()]
            .sort((a, b) => a.processSeq - b.processSeq)
            .map((r) => deepClone(r));
    }

    getMainBroadcastCount(): number {
        return this.mainBroadcastCount;
    }

    getProcessBroadcastCount(): number {
        return this.processBroadcastCount;
    }

    getMainBroadcastHistory(): readonly WsMainEvent[] {
        return this.mainBroadcastHistory.map((e) => deepClone(e));
    }

    getProcessBroadcastHistory(): readonly WsProcessEvent[] {
        return this.processBroadcastHistory.map((e) => deepClone(e));
    }

    getActiveProcessSubscriptionCount(turnId?: string): number {
        if (turnId !== undefined) {
            return this.processSubscribers.get(turnId)?.size ?? 0;
        }
        let total = 0;
        for (const set of this.processSubscribers.values()) {
            total += set.size;
        }
        return total;
    }

    getActiveSubscribedTurnIds(): string[] {
        const ids: string[] = [];
        for (const [turnId, set] of this.processSubscribers.entries()) {
            if (set.size > 0) ids.push(turnId);
        }
        return ids.sort();
    }

    getPendingMessages(): PendingMessageRecord[] {
        return [...this.pendingQueue.values()].map((p) => deepClone(p));
    }

    getDeliveryIssues(): DeliveryIssueRecord[] {
        return this.deliveryIssues.map((d) => deepClone(d));
    }

    /** Test helper to simulate server retention compaction triggering `requiresSnapshotReset`. */
    advanceMinRetainedChangeSeq(newMin: ChangeSeq): void {
        const next = BigInt(newMin);
        if (next > this.minRetainedChangeSeq) {
            this.minRetainedChangeSeq = next;
        }
    }

    /** Test helper to simulate per-turn process retention compaction triggering process `requiresSnapshotReset` (R3). */
    advanceProcessMinRetainedChangeSeq(turnId: string, newMin: ChangeSeq): void {
        const next = BigInt(newMin);
        const cur = this.processMinRetainedByTurn.get(turnId) ?? 0n;
        if (next > cur) {
            this.processMinRetainedByTurn.set(turnId, next);
        }
    }

    /**
     * In-place redaction/update of a readable main row (P0-B immutable readable ledger):
     * preserves `mainSeq`, `isReadable`, `readableThrough`; increments `rowRevision` & `mainChangeSeq`.
     */
    redactMainRowInPlace(mainId: string, redactedContent: EncryptedContent): SessionMainMessageV2 {
        const row = this.mainRowsById.get(mainId);
        if (!row) {
            throw new Error(`Main row not found: ${mainId}`);
        }
        const ts = this.now();
        this.mainChangeSeq += 1n;
        row.content = deepClone(redactedContent);
        row.rowRevision += 1;
        row.changeSeq = this.mainChangeSeq.toString(10);
        row.updatedAt = ts;
        sessionMainMessageV2Schema.parse(row);
        this.emitMainUpsert(row);
        return deepClone(row);
    }

    /** Test helper to emit an ephemeral streaming delta on `v4:process` without touching persisted `rowRevision`. */
    emitEphemeralStreamDelta(delta: EphemeralStreamDelta): void {
        const event: WsProcessEvent = {
            channel: 'v4:process',
            kind: 'stream_delta',
            sessionId: this.sessionId,
            turnId: delta.turnId,
            delta: deepClone(delta),
        };
        this.emitProcessEvent(delta.turnId, event);
    }

    // --- Internal Helpers ---

    private getLatestTurnSummary(): LatestTurnSummary | null {
        let latestCapsule: SessionMainMessageV2 | null = null;
        for (const capsuleId of this.turnCapsuleIndex.values()) {
            const row = this.mainRowsById.get(capsuleId);
            if (!row || !row.turnControl || !row.turnId) continue;
            if (!latestCapsule || row.mainSeq > latestCapsule.mainSeq) {
                latestCapsule = row;
            }
        }
        if (!latestCapsule || !latestCapsule.turnControl || !latestCapsule.turnId) {
            return null;
        }
        return {
            turnId: latestCapsule.turnId,
            capsuleMainId: latestCapsule.id,
            capsuleMainSeq: latestCapsule.mainSeq,
            status: latestCapsule.turnControl.turnStatus,
            visibleRowRevision: latestCapsule.rowRevision,
            visibleChangeSeq: latestCapsule.changeSeq,
            producerEpoch: latestCapsule.turnControl.producerEpoch,
            lastProcessSeq: latestCapsule.turnControl.lastProcessSeq,
            processChangeSeq: latestCapsule.turnControl.processChangeSeq,
        };
    }

    private currentServerWatermark(turnId?: string | null) {
        const capsule = turnId ? this.getTurnCapsule(turnId) : null;
        return {
            latestMainSeq: this.mainLatestSeq,
            mainChangeSeq: this.mainChangeSeq.toString(10),
            lastProcessSeq: capsule?.turnControl?.lastProcessSeq ?? 0,
            processChangeSeq: capsule?.turnControl?.processChangeSeq ?? '0',
            totalReadable: this.totalReadable,
        };
    }

    private getTurnCapsule(turnId: string): SessionMainMessageV2 | null {
        const id = this.turnCapsuleIndex.get(turnId);
        return id ? this.mainRowsById.get(id) ?? null : null;
    }

    private appendMainRow(params: {
        id?: string;
        localId?: string | null;
        turnId?: string | null;
        partId?: string | null;
        turnOrdinal?: number | null;
        itemType: MainItemType;
        landmark?: SessionMainMessageV2['landmark'];
        relatedMainId?: string | null;
        cardId?: string | null;
        cardState?: CardState | null;
        blocksTurnForInput?: boolean;
        decisionVersion?: number | null;
        content: EncryptedContent;
        previewCiphertext?: string | null;
        sentBy?: string | null;
        sentByName?: string | null;
        turnControl?: TurnControl | null;
        timestamp: number;
    }): SessionMainMessageV2 {
        const id = params.id ?? this.nextId('main');
        const isReadable = isReadableForItemType(params.itemType);
        this.mainLatestSeq += 1;
        this.mainChangeSeq += 1n;
        if (isReadable) {
            this.totalReadable += 1;
        }

        const row: SessionMainMessageV2 = sessionMainMessageV2Schema.parse({
            id,
            sessionId: this.sessionId,
            mainSeq: this.mainLatestSeq,
            localId: params.localId ?? null,
            turnId: params.turnId ?? null,
            partId: params.partId ?? null,
            turnOrdinal: params.turnOrdinal ?? null,
            itemType: params.itemType,
            isReadable,
            readableThrough: this.totalReadable,
            landmark: params.landmark ?? null,
            relatedMainId: params.relatedMainId ?? null,
            cardId: params.cardId ?? null,
            cardState: params.cardState ?? null,
            ...(params.itemType === 'card'
                ? { blocksTurnForInput: Boolean(params.blocksTurnForInput) }
                : {}),
            decisionVersion: params.decisionVersion ?? null,
            rowRevision: 1,
            changeSeq: this.mainChangeSeq.toString(10),
            content: deepClone(params.content),
            previewCiphertext: params.previewCiphertext ?? null,
            sentBy: params.sentBy ?? null,
            sentByName: params.sentByName ?? null,
            turnControl: params.turnControl ? deepClone(params.turnControl) : null,
            createdAt: params.timestamp,
            updatedAt: params.timestamp,
        });

        this.mainRowsById.set(row.id, row);
        this.mainRowsBySeq.set(row.mainSeq, row);
        if (row.localId) {
            this.mainLocalIdIndex.set(row.localId, row.id);
        }
        if (row.cardId) {
            this.cardIdIndex.set(row.cardId, row.id);
        }
        if (row.itemType === 'turn_process' && row.turnId) {
            this.turnCapsuleIndex.set(row.turnId, row.id);
            if (row.turnControl?.triggerId) {
                this.triggerIdIndex.set(row.turnControl.triggerId, row.id);
            }
            this.latestMainSeqByTurn.set(row.turnId, row.mainSeq);
        } else if (row.turnId) {
            this.latestMainSeqByTurn.set(row.turnId, row.mainSeq);
        }
        if (row.itemType === 'assistant' && row.turnId && row.partId) {
            this.assistantPartIndex.set(`${row.turnId}::${row.partId}`, row.id);
        }

        return row;
    }

    private emitMainUpsert(row: SessionMainMessageV2): void {
        const event: WsMainEvent = {
            channel: 'v4:main',
            kind: 'row_upsert',
            sessionId: this.sessionId,
            row: deepClone(row),
            totalReadable: this.totalReadable,
            latestMainSeq: this.mainLatestSeq,
            latestTurn: this.getLatestTurnSummary(),
        };
        this.mainBroadcastCount += 1;
        this.mainBroadcastHistory.push(event);
        for (const listener of this.mainSubscribers) {
            try {
                listener(deepClone(event));
            } catch {
                // P0-1: Listener exceptions must never roll back committed state or receipt.
            }
        }
    }

    private emitProcessEvent(turnId: string, event: WsProcessEvent): void {
        this.processBroadcastCount += 1;
        this.processBroadcastHistory.push(event);
        const listeners = this.processSubscribers.get(turnId);
        if (!listeners) return;
        for (const listener of listeners) {
            try {
                listener(deepClone(event));
            } catch {
                // P0-1: Listener exceptions must never roll back committed state or receipt.
            }
        }
    }

    /**
     * Private helper shared by AppendProcessBatch and UpsertProcessPart (P0-1):
     * Performs epoch/terminal checks & applies process rows WITHOUT creating a receipt,
     * so each public command hashes & commits its own original commandType receipt once.
     */
    private applyProcessParts(params: {
        turnId: string;
        producerEpoch: number;
        parts: readonly ProcessPartInput[];
        leaseExpiresAt?: number | null;
        ts: number;
    }):
        | {
              ok: false;
              httpStatus: number;
              errorCode: CommandErrorCode;
              detail: Record<string, unknown>;
          }
        | {
              ok: true;
              capsule: SessionMainMessageV2;
              transitionedToRunning: boolean;
              upsertedRows: SessionProcessMessageV2[];
              lastProcSeq: number;
              procChangeSeq: ChangeSeq;
          } {
        const { turnId, producerEpoch, parts, leaseExpiresAt, ts } = params;
        const capsule = this.getTurnCapsule(turnId);
        if (!capsule || !capsule.turnControl) {
            return {
                ok: false,
                httpStatus: 404,
                errorCode: 'turn_not_found',
                detail: { turnId },
            };
        }
        // INV-07: Terminal turn rejects late running updates.
        if (isTerminalTurnStatus(capsule.turnControl.turnStatus)) {
            return {
                ok: false,
                httpStatus: 409,
                errorCode: 'terminal_turn_conflict',
                detail: { turnId, terminalStatus: capsule.turnControl.turnStatus },
            };
        }
        // INV-06: Producer epoch fencing.
        if (producerEpoch !== capsule.turnControl.producerEpoch) {
            return {
                ok: false,
                httpStatus: 409,
                errorCode: 'stale_producer_epoch',
                detail: {
                    turnId,
                    expectedEpoch: capsule.turnControl.producerEpoch,
                    receivedEpoch: producerEpoch,
                },
            };
        }

        const turnProcMap = this.processRowsByTurn.get(turnId) ?? new Map();
        const turnPartIdx = this.processPartIndexByTurn.get(turnId) ?? new Map();

        // R6: Complete atomic pre-flight identity uniqueness check BEFORE any mutation!
        // Prevents two different partIds from reusing the same process row id or localId and overwriting Map entries.
        const existingLocalIdToPartId = new Map<string, string>();
        for (const row of turnProcMap.values()) {
            if (row.localId) {
                existingLocalIdToPartId.set(row.localId, row.partId);
            }
        }
        const batchIdToPartId = new Map<string, string>();
        const batchLocalIdToPartId = new Map<string, string>();
        for (const part of parts) {
            const existingIdForPart = turnPartIdx.get(part.partId);
            if (existingIdForPart && part.id && part.id !== existingIdForPart) {
                return {
                    ok: false,
                    httpStatus: 409,
                    errorCode: 'validation_error',
                    detail: {
                        reason: `partId "${part.partId}" already bound to process id "${existingIdForPart}", conflicting with "${part.id}"`,
                    },
                };
            }
            const targetId = existingIdForPart ?? part.id ?? null;
            if (targetId !== null) {
                const existingRowById = turnProcMap.get(targetId);
                if (existingRowById && existingRowById.partId !== part.partId) {
                    return {
                        ok: false,
                        httpStatus: 409,
                        errorCode: 'validation_error',
                        detail: {
                            reason: `process id "${targetId}" already belongs to partId "${existingRowById.partId}"`,
                        },
                    };
                }
                const prevBatchPart = batchIdToPartId.get(targetId);
                if (prevBatchPart && prevBatchPart !== part.partId) {
                    return {
                        ok: false,
                        httpStatus: 409,
                        errorCode: 'validation_error',
                        detail: {
                            reason: `Duplicate process id "${targetId}" across partIds "${prevBatchPart}" and "${part.partId}" in batch`,
                        },
                    };
                }
                batchIdToPartId.set(targetId, part.partId);
            }
            if (part.localId) {
                const owner = existingLocalIdToPartId.get(part.localId);
                if (owner && owner !== part.partId) {
                    return {
                        ok: false,
                        httpStatus: 409,
                        errorCode: 'validation_error',
                        detail: {
                            reason: `process localId "${part.localId}" already belongs to partId "${owner}"`,
                        },
                    };
                }
                const batchOwner = batchLocalIdToPartId.get(part.localId);
                if (batchOwner && batchOwner !== part.partId) {
                    return {
                        ok: false,
                        httpStatus: 409,
                        errorCode: 'validation_error',
                        detail: {
                            reason: `Duplicate process localId "${part.localId}" across partIds "${batchOwner}" and "${part.partId}" in batch`,
                        },
                    };
                }
                batchLocalIdToPartId.set(part.localId, part.partId);
            }
        }

        // S4: Pre-plan final IDs for ALL parts in this batch (skipping historical & batch explicit IDs)
        // using a tentative counter so auto-generated IDs NEVER collide with explicit IDs!
        const reservedIds = new Set<string>(turnProcMap.keys());
        for (const p of parts) {
            if (p.id) reservedIds.add(p.id);
        }
        let tentativeCounter = this.idCounter;
        const plannedIdByPartId = new Map<string, string>();
        for (const part of parts) {
            const existingIdForPart = turnPartIdx.get(part.partId);
            if (existingIdForPart) {
                plannedIdByPartId.set(part.partId, existingIdForPart);
                continue;
            }
            if (plannedIdByPartId.has(part.partId)) {
                continue;
            }
            if (part.id) {
                plannedIdByPartId.set(part.partId, part.id);
                reservedIds.add(part.id);
                continue;
            }
            let allocated: string;
            while (true) {
                tentativeCounter += 1;
                const candidate = `proc_${this.sessionId}_${tentativeCounter}`;
                if (
                    !this.mainRowsById.has(candidate) &&
                    !this.hasAnyProcessId(candidate) &&
                    !reservedIds.has(candidate)
                ) {
                    allocated = candidate;
                    break;
                }
            }
            reservedIds.add(allocated);
            plannedIdByPartId.set(part.partId, allocated);
        }

        // --- All pre-flight checks passed: commit counter & perform mutations ---
        this.idCounter = tentativeCounter;
        // Transition `created -> running` on first process step (visible status change).
        let transitionedToRunning = false;
        if (capsule.turnControl.turnStatus === 'created') {
            this.mainChangeSeq += 1n;
            capsule.turnControl.turnStatus = 'running';
            capsule.rowRevision += 1;
            capsule.changeSeq = this.mainChangeSeq.toString(10);
            capsule.updatedAt = ts;
            transitionedToRunning = true;
        }

        // Internal high-frequency updates ONLY (INV-14: do NOT bump main rowRevision/changeSeq!).
        if (leaseExpiresAt !== undefined) {
            capsule.turnControl.leaseExpiresAt = leaseExpiresAt;
        }

        this.processRowsByTurn.set(turnId, turnProcMap);
        this.processPartIndexByTurn.set(turnId, turnPartIdx);

        const currentAfterMainSeq = this.latestMainSeqByTurn.get(turnId) ?? capsule.mainSeq;
        let procChangeSeq = BigInt(capsule.turnControl.processChangeSeq);
        let lastProcSeq = capsule.turnControl.lastProcessSeq;

        const upsertedRows: SessionProcessMessageV2[] = [];

        for (const part of parts) {
            const existingId = turnPartIdx.get(part.partId);
            procChangeSeq += 1n;
            if (existingId) {
                const existing = turnProcMap.get(existingId)!;
                existing.content = deepClone(part.content);
                existing.partKind = part.partKind;
                if (part.turnOrdinal !== undefined) {
                    existing.turnOrdinal = part.turnOrdinal;
                }
                existing.rowRevision += 1;
                existing.changeSeq = procChangeSeq.toString(10);
                existing.updatedAt = ts;
                sessionProcessMessageV2Schema.parse(existing);
                upsertedRows.push(existing);
            } else {
                lastProcSeq += 1;
                const procRow: SessionProcessMessageV2 = sessionProcessMessageV2Schema.parse({
                    id: plannedIdByPartId.get(part.partId)!,
                    sessionId: this.sessionId,
                    turnId,
                    processSeq: lastProcSeq,
                    localId: part.localId ?? null,
                    partId: part.partId,
                    turnOrdinal: part.turnOrdinal ?? null,
                    afterMainSeq: currentAfterMainSeq,
                    promotedToMainId: null,
                    promotedToMainSeq: null,
                    promotedAtChangeSeq: null,
                    partKind: part.partKind,
                    rowRevision: 1,
                    changeSeq: procChangeSeq.toString(10),
                    content: deepClone(part.content),
                    createdAt: ts,
                    updatedAt: ts,
                });
                turnProcMap.set(procRow.id, procRow);
                turnPartIdx.set(procRow.partId, procRow.id);
                upsertedRows.push(procRow);
            }
        }

        capsule.turnControl.lastProcessSeq = lastProcSeq;
        capsule.turnControl.processChangeSeq = procChangeSeq.toString(10);

        return {
            ok: true,
            capsule,
            transitionedToRunning,
            upsertedRows,
            lastProcSeq,
            procChangeSeq: procChangeSeq.toString(10),
        };
    }

    private emitProcessRows(
        turnId: string,
        rows: readonly SessionProcessMessageV2[],
        latestProcessSeq: number,
    ): void {
        for (const row of rows) {
            const boundaryRow = this.mainRowsBySeq.get(row.afterMainSeq);
            const placement: ProcessPlacement = {
                turnId,
                afterMainSeq: row.afterMainSeq,
                fromProcessSeq: row.processSeq,
                toProcessSeq: row.processSeq,
                count: 1,
                readableThroughAtBoundary: boundaryRow?.readableThrough ?? 0,
                anchorMainId: boundaryRow?.id ?? null,
            };
            this.emitProcessEvent(turnId, {
                channel: 'v4:process',
                kind: 'row_upsert',
                sessionId: this.sessionId,
                turnId,
                row: deepClone(row),
                placement,
                latestProcessSeq,
            });
        }
    }

    private reconcileTurnCardsToTerminal(
        turnId: string,
        terminalCardState: 'cancelled' | 'expired' | 'failed',
        ts: number,
    ): SessionMainMessageV2[] {
        const mutated: SessionMainMessageV2[] = [];
        for (const row of this.mainRowsBySeq.values()) {
            if (
                row.itemType === 'card' &&
                row.turnId === turnId &&
                row.cardState !== null &&
                !isTerminalCardState(row.cardState)
            ) {
                this.mainChangeSeq += 1n;
                row.cardState = terminalCardState;
                row.decisionVersion = (row.decisionVersion ?? 0) + 1;
                row.rowRevision += 1;
                row.changeSeq = this.mainChangeSeq.toString(10);
                row.updatedAt = ts;
                sessionMainMessageV2Schema.parse(row);
                mutated.push(row);
            }
        }
        return mutated;
    }

    private buildErrorReceipt(
        command: ChatV2Command,
        fingerprint: string,
        httpStatus: number,
        errorCode: CommandErrorCode,
        detail: Record<string, unknown> = {},
        persistReceipt = false,
    ): CommandReceipt {
        const receipt: CommandReceipt = {
            sessionId: command.sessionId,
            operationId: command.operationId,
            commandDomain: command.domain,
            commandType: command.type,
            requestFingerprint: fingerprint,
            status: httpStatus === 409 ? 'conflict' : 'rejected',
            httpStatus,
            errorCode,
            result: detail,
            committedAt: this.now(),
        };
        if (persistReceipt) {
            this.receipts.set(command.operationId, deepClone(receipt));
        }
        return receipt;
    }

    private commitReceipt(
        command: ChatV2Command,
        fingerprint: string,
        result: Record<string, unknown>,
        turnId?: string | null,
    ): CommandReceipt {
        const receipt: CommandReceipt = {
            sessionId: command.sessionId,
            operationId: command.operationId,
            commandDomain: command.domain,
            commandType: command.type,
            requestFingerprint: fingerprint,
            status: 'applied',
            httpStatus: 200,
            result: deepClone(result),
            serverWatermark: this.currentServerWatermark(turnId),
            committedAt: this.now(),
        };
        this.receipts.set(command.operationId, deepClone(receipt));
        return deepClone(receipt);
    }

    // --- Synchronous Atomic Command Executor ---

    executeCommand(rawCommand: ChatV2Command): CommandReceipt {
        const parsed = chatV2CommandSchema.safeParse(rawCommand);
        if (!parsed.success) {
            return {
                sessionId: rawCommand?.sessionId ?? this.sessionId,
                operationId: rawCommand?.operationId ?? 'invalid',
                commandDomain: rawCommand?.domain ?? 'client',
                commandType: rawCommand?.type ?? 'unknown',
                requestFingerprint: 'invalid',
                status: 'rejected',
                httpStatus: 400,
                errorCode: 'validation_error',
                result: { issues: parsed.error.issues },
                committedAt: this.now(),
            };
        }
        const command = parsed.data;
        if (command.sessionId !== this.sessionId) {
            return this.buildErrorReceipt(command, computeCommandFingerprint(command), 400, 'validation_error', {
                reason: `Session mismatch: expected ${this.sessionId}, got ${command.sessionId}`,
            });
        }

        const fingerprint = computeCommandFingerprint(command);
        const ts = this.now();

        // INV-05 & R11: Protocol-level idempotency & receipt retention policy check BEFORE side effects.
        const existingReceipt = this.receipts.get(command.operationId);
        if (existingReceipt) {
            const isExpired =
                this.receiptPolicy !== null &&
                ts - existingReceipt.committedAt > this.receiptPolicy.receiptRetentionMs;
            if (!isExpired) {
                if (existingReceipt.requestFingerprint === fingerprint) {
                    return deepClone(existingReceipt);
                }
                return this.buildErrorReceipt(command, fingerprint, 409, 'idempotency_conflict', {
                    expectedFingerprint: existingReceipt.requestFingerprint,
                    actualFingerprint: fingerprint,
                });
            }
            // Receipt retention window elapsed: evict stale receipt.
            this.receipts.delete(command.operationId);
        }

        // R11: Reject out-of-window Outbox replays after receipt expiry (`ts - issuedAt > maxRetryWindowMs`).
        if (
            this.receiptPolicy !== null &&
            ts - command.issuedAt > this.receiptPolicy.maxRetryWindowMs
        ) {
            return this.buildErrorReceipt(command, fingerprint, 410, 'receipt_expired', {
                reason: 'Command exceeded maxRetryWindowMs after receipt expiry',
                issuedAt: command.issuedAt,
                serverNow: ts,
                maxRetryWindowMs: this.receiptPolicy.maxRetryWindowMs,
            });
        }

        switch (command.type) {
            // ==================== ClientCommand ====================
            case 'SendUserMessage': {
                const existingByLocal = this.mainLocalIdIndex.get(command.localId);
                if (existingByLocal) {
                    const row = this.mainRowsById.get(existingByLocal)!;
                    return this.commitReceipt(command, fingerprint, {
                        mainId: row.id,
                        mainSeq: row.mainSeq,
                        deduplicatedByLocalId: true,
                    });
                }
                if (command.mainId && this.mainRowsById.has(command.mainId)) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                        reason: `Duplicate mainId "${command.mainId}"`,
                    });
                }
                const row = this.appendMainRow({
                    id: command.mainId,
                    localId: command.localId,
                    itemType: 'user',
                    landmark: command.landmark ?? 'prompt',
                    content: command.content,
                    previewCiphertext: command.previewCiphertext ?? null,
                    sentBy: command.sentBy ?? null,
                    sentByName: command.sentByName ?? null,
                    timestamp: ts,
                });
                // P0-1: Commit Receipt BEFORE broadcast so subscriber exceptions never corrupt state.
                const receipt = this.commitReceipt(command, fingerprint, {
                    mainId: row.id,
                    mainSeq: row.mainSeq,
                    readableThrough: row.readableThrough,
                });
                this.emitMainUpsert(row);
                return receipt;
            }

            case 'EnqueuePendingMessage': {
                if (!this.pendingQueue.has(command.localId)) {
                    this.pendingQueue.set(command.localId, {
                        localId: command.localId,
                        content: deepClone(command.content),
                        priority: command.priority ?? 0,
                        createdAt: ts,
                    });
                }
                return this.commitReceipt(command, fingerprint, {
                    localId: command.localId,
                    pendingCount: this.pendingQueue.size,
                });
            }

            case 'SteerMessage': {
                const existingByLocal = this.mainLocalIdIndex.get(command.localId);
                if (existingByLocal) {
                    const row = this.mainRowsById.get(existingByLocal)!;
                    return this.commitReceipt(command, fingerprint, {
                        mainId: row.id,
                        mainSeq: row.mainSeq,
                    });
                }
                const row = this.appendMainRow({
                    localId: command.localId,
                    turnId: command.targetTurnId ?? this.activeTurnId,
                    itemType: 'user',
                    landmark: 'prompt',
                    content: command.content,
                    timestamp: ts,
                });
                const receipt = this.commitReceipt(command, fingerprint, {
                    mainId: row.id,
                    mainSeq: row.mainSeq,
                });
                this.emitMainUpsert(row);
                return receipt;
            }

            case 'CancelPending': {
                const existed = this.pendingQueue.delete(command.pendingLocalId);
                return this.commitReceipt(command, fingerprint, {
                    pendingLocalId: command.pendingLocalId,
                    cancelled: existed,
                });
            }

            case 'RespondCard': {
                const cardMainId = this.cardIdIndex.get(command.cardId);
                if (!cardMainId) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'card_not_found', {
                        cardId: command.cardId,
                    });
                }
                const cardRow = this.mainRowsById.get(cardMainId)!;
                if (cardRow.cardState && isTerminalCardState(cardRow.cardState)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_decision_version',
                        {
                            cardId: command.cardId,
                            currentCardState: cardRow.cardState,
                            currentDecisionVersion: cardRow.decisionVersion,
                        },
                    );
                }
                if (cardRow.decisionVersion !== command.expectedDecisionVersion) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_decision_version',
                        {
                            cardId: command.cardId,
                            expectedDecisionVersion: command.expectedDecisionVersion,
                            currentDecisionVersion: cardRow.decisionVersion,
                        },
                    );
                }

                // R7: Pre-check answerMainId & answerLocalId collisions before mutating card state.
                if (command.answerContent && command.answerMainId && this.mainRowsById.has(command.answerMainId)) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                        reason: `Duplicate answerMainId "${command.answerMainId}"`,
                    });
                }
                if (command.answerContent && command.answerLocalId && this.mainLocalIdIndex.has(command.answerLocalId)) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                        reason: `Duplicate answerLocalId "${command.answerLocalId}"`,
                    });
                }

                // Update card row in-place (preserves mainSeq & readableThrough).
                this.mainChangeSeq += 1n;
                cardRow.cardState = command.nextState;
                cardRow.decisionVersion = (cardRow.decisionVersion ?? 0) + 1;
                cardRow.rowRevision += 1;
                cardRow.changeSeq = this.mainChangeSeq.toString(10);
                if (command.responseContent) {
                    cardRow.content = deepClone(command.responseContent);
                }
                cardRow.updatedAt = ts;
                sessionMainMessageV2Schema.parse(cardRow);

                const broadcastRows: SessionMainMessageV2[] = [cardRow];
                let answerMainId: string | null = null;

                // Optional paired answer landmark row (`question-answer` / `preview-answer`, `relatedMainId = card.id`).
                if (command.answerContent) {
                    const answerRow = this.appendMainRow({
                        id: command.answerMainId,
                        localId: command.answerLocalId ?? null,
                        turnId: cardRow.turnId,
                        itemType: 'user',
                        landmark: command.answerLandmark ?? null,
                        relatedMainId: cardRow.id,
                        content: command.answerContent,
                        timestamp: ts,
                    });
                    answerMainId = answerRow.id;
                    broadcastRows.push(answerRow);
                }

                // S5: If card belonged to a `waiting_input` turn and no BLOCKING pending cards remain, resume `running`.
                if (cardRow.turnId) {
                    const capsule = this.getTurnCapsule(cardRow.turnId);
                    if (capsule && capsule.turnControl?.turnStatus === 'waiting_input') {
                        const hasOtherBlockingPending = [...this.mainRowsBySeq.values()].some(
                            (r) =>
                                r.itemType === 'card' &&
                                r.turnId === cardRow.turnId &&
                                r.cardState === 'pending' &&
                                r.blocksTurnForInput === true,
                        );
                        if (
                            !hasOtherBlockingPending &&
                            canTransitionTurnStatus('waiting_input', 'running')
                        ) {
                            this.mainChangeSeq += 1n;
                            capsule.turnControl.turnStatus = 'running';
                            capsule.rowRevision += 1;
                            capsule.changeSeq = this.mainChangeSeq.toString(10);
                            capsule.updatedAt = ts;
                            sessionMainMessageV2Schema.parse(capsule);
                            broadcastRows.push(capsule);
                        }
                    }
                }

                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        cardId: cardRow.cardId,
                        cardMainId: cardRow.id,
                        cardState: cardRow.cardState,
                        decisionVersion: cardRow.decisionVersion,
                        answerMainId,
                    },
                    cardRow.turnId,
                );
                for (const row of broadcastRows) {
                    this.emitMainUpsert(row);
                }
                return receipt;
            }

            // ==================== ProducerCommand ====================
            case 'BeginTurn': {
                if (this.turnCapsuleIndex.has(command.turnId)) {
                    const existing = this.getTurnCapsule(command.turnId)!;
                    return this.buildErrorReceipt(command, fingerprint, 409, 'active_turn_conflict', {
                        reason: 'Turn already exists',
                        turnId: command.turnId,
                        currentStatus: existing.turnControl?.turnStatus,
                    });
                }
                if (command.triggerId && this.triggerIdIndex.has(command.triggerId)) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'active_turn_conflict', {
                        reason: 'triggerId already bound to an existing turn',
                        triggerId: command.triggerId,
                    });
                }
                // Single active turn constraint (partial unique index on SessionMainMessage).
                if (this.activeTurnId !== null) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'active_turn_conflict', {
                        activeTurnId: this.activeTurnId,
                    });
                }

                if (command.capsuleMainId && this.mainRowsById.has(command.capsuleMainId)) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                        reason: `Duplicate capsuleMainId "${command.capsuleMainId}"`,
                    });
                }

                const turnControl: TurnControl = {
                    turnStatus: 'created',
                    triggerId: command.triggerId ?? null,
                    completedAt: null,
                    finalizationManifest: null,
                    producerEpoch: command.producerEpoch,
                    lastProcessSeq: 0,
                    processChangeSeq: '0',
                    leaseExpiresAt: command.leaseExpiresAt ?? null,
                };
                const capsule = this.appendMainRow({
                    id: command.capsuleMainId,
                    turnId: command.turnId,
                    itemType: 'turn_process',
                    content: command.summaryContent,
                    previewCiphertext: command.previewCiphertext ?? null,
                    turnControl,
                    timestamp: ts,
                });
                this.activeTurnId = command.turnId;
                this.processRowsByTurn.set(command.turnId, new Map());
                this.processPartIndexByTurn.set(command.turnId, new Map());
                this.processMinRetainedByTurn.set(command.turnId, 0n);

                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        capsuleMainId: capsule.id,
                        capsuleMainSeq: capsule.mainSeq,
                        producerEpoch: command.producerEpoch,
                    },
                    command.turnId,
                );
                this.emitMainUpsert(capsule);
                return receipt;
            }

            case 'AppendProcessBatch': {
                const outcome = this.applyProcessParts({
                    turnId: command.turnId,
                    producerEpoch: command.producerEpoch,
                    parts: command.parts,
                    leaseExpiresAt: command.leaseExpiresAt,
                    ts,
                });
                if (!outcome.ok) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        outcome.httpStatus,
                        outcome.errorCode,
                        outcome.detail,
                    );
                }
                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        count: outcome.upsertedRows.length,
                        lastProcessSeq: outcome.lastProcSeq,
                        processChangeSeq: outcome.procChangeSeq,
                    },
                    command.turnId,
                );
                if (outcome.transitionedToRunning) {
                    this.emitMainUpsert(outcome.capsule);
                }
                this.emitProcessRows(command.turnId, outcome.upsertedRows, outcome.lastProcSeq);
                return receipt;
            }

            case 'UpsertProcessPart': {
                // P0-1: Use private applyProcessParts() directly so receipt stores original UpsertProcessPart
                // commandType & fingerprint once, without recursing into executeCommand().
                const outcome = this.applyProcessParts({
                    turnId: command.turnId,
                    producerEpoch: command.producerEpoch,
                    parts: [command.part],
                    leaseExpiresAt: command.leaseExpiresAt,
                    ts,
                });
                if (!outcome.ok) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        outcome.httpStatus,
                        outcome.errorCode,
                        outcome.detail,
                    );
                }
                const upserted = outcome.upsertedRows[0];
                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        partId: upserted.partId,
                        processId: upserted.id,
                        processSeq: upserted.processSeq,
                        rowRevision: upserted.rowRevision,
                        lastProcessSeq: outcome.lastProcSeq,
                        processChangeSeq: outcome.procChangeSeq,
                    },
                    command.turnId,
                );
                if (outcome.transitionedToRunning) {
                    this.emitMainUpsert(outcome.capsule);
                }
                this.emitProcessRows(command.turnId, outcome.upsertedRows, outcome.lastProcSeq);
                return receipt;
            }

            case 'UpsertMainCard': {
                // P0-4: Existing card's bound turn is authoritative; verify turn match, terminal status,
                // producerEpoch, and forbid reviving terminal cards back into non-terminal states.
                const existingCardMainId = this.cardIdIndex.get(command.cardId);
                const existingCard = existingCardMainId
                    ? this.mainRowsById.get(existingCardMainId)!
                    : null;

                const authoritativeTurnId = existingCard?.turnId ?? command.turnId;
                if (existingCard && existingCard.turnId !== command.turnId) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'card_turn_mismatch', {
                        cardId: command.cardId,
                        boundTurnId: existingCard.turnId,
                        requestedTurnId: command.turnId,
                    });
                }

                const capsule = this.getTurnCapsule(authoritativeTurnId);
                if (!capsule || !capsule.turnControl) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'turn_not_found', {
                        turnId: authoritativeTurnId,
                    });
                }
                if (isTerminalTurnStatus(capsule.turnControl.turnStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'terminal_turn_conflict',
                        {
                            turnId: authoritativeTurnId,
                            terminalStatus: capsule.turnControl.turnStatus,
                        },
                    );
                }
                if (command.producerEpoch !== capsule.turnControl.producerEpoch) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_producer_epoch',
                        {
                            turnId: authoritativeTurnId,
                            expectedEpoch: capsule.turnControl.producerEpoch,
                            receivedEpoch: command.producerEpoch,
                        },
                    );
                }

                if (existingCard) {
                    const isStateChange = existingCard.cardState !== command.cardState;
                    // R8: `content_update` STRICTLY forbids changing `cardState` or bypassing decision CAS!
                    if (command.mutationKind === 'content_update' && isStateChange) {
                        return this.buildErrorReceipt(
                            command,
                            fingerprint,
                            409,
                            'card_state_mutation_forbidden',
                            {
                                reason: 'content_update cannot mutate cardState or bypass decision CAS',
                                cardId: command.cardId,
                                currentCardState: existingCard.cardState,
                                requestedCardState: command.cardState,
                            },
                        );
                    }
                    // T3: `blocksTurnForInput` is frozen at card creation; mutating it on an existing card
                    // (especially via `content_update`) is forbidden so approval waiting_input cannot be bypassed!
                    const existingBlocks = Boolean(existingCard.blocksTurnForInput);
                    if (
                        command.blocksTurnForInput !== undefined &&
                        command.blocksTurnForInput !== existingBlocks
                    ) {
                        return this.buildErrorReceipt(
                            command,
                            fingerprint,
                            409,
                            'card_state_mutation_forbidden',
                            {
                                reason: 'blocksTurnForInput is immutable after card creation and cannot be modified on an existing card',
                                cardId: command.cardId,
                                currentBlocksTurnForInput: existingBlocks,
                                requestedBlocksTurnForInput: command.blocksTurnForInput,
                            },
                        );
                    }
                    // R8: Pending approval cards MUST be decided via explicit ClientCommand `RespondCard` + CAS,
                    // never silently flipped to `resolved` / `rejected` via producer `UpsertMainCard`!
                    if (
                        existingCard.cardState === 'pending' &&
                        (command.cardState === 'resolved' || command.cardState === 'rejected')
                    ) {
                        return this.buildErrorReceipt(
                            command,
                            fingerprint,
                            409,
                            'card_state_mutation_forbidden',
                            {
                                reason: 'Pending approval card must be resolved/rejected via RespondCard with expectedDecisionVersion CAS',
                                cardId: command.cardId,
                                currentCardState: existingCard.cardState,
                                requestedCardState: command.cardState,
                            },
                        );
                    }
                    if (
                        command.expectedDecisionVersion !== undefined &&
                        existingCard.decisionVersion !== command.expectedDecisionVersion
                    ) {
                        return this.buildErrorReceipt(
                            command,
                            fingerprint,
                            409,
                            'stale_decision_version',
                            {
                                cardId: command.cardId,
                                expectedDecisionVersion: command.expectedDecisionVersion,
                                currentDecisionVersion: existingCard.decisionVersion,
                            },
                        );
                    }
                    if (
                        existingCard.cardState !== null &&
                        isTerminalCardState(existingCard.cardState) &&
                        isStateChange
                    ) {
                        return this.buildErrorReceipt(
                            command,
                            fingerprint,
                            409,
                            'terminal_card_conflict',
                            {
                                cardId: command.cardId,
                                currentCardState: existingCard.cardState,
                                requestedCardState: command.cardState,
                            },
                        );
                    }
                } else {
                    if (command.mainId && this.mainRowsById.has(command.mainId)) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                            reason: `Duplicate mainId "${command.mainId}"`,
                        });
                    }
                    if (command.localId && this.mainLocalIdIndex.has(command.localId)) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                            reason: `Duplicate localId "${command.localId}"`,
                        });
                    }
                }

                const broadcastRows: SessionMainMessageV2[] = [];
                let cardRow: SessionMainMessageV2;

                if (existingCard) {
                    cardRow = existingCard;
                    const isStateChange = cardRow.cardState !== command.cardState;
                    this.mainChangeSeq += 1n;
                    cardRow.cardState = command.cardState;
                    // R8: `content_update` never touches `cardState` or `decisionVersion`.
                    if (command.mutationKind !== 'content_update' && isStateChange) {
                        cardRow.decisionVersion = (cardRow.decisionVersion ?? 0) + 1;
                    }
                    if (command.landmark !== undefined) {
                        cardRow.landmark = command.landmark;
                    }
                    if (command.relatedMainId !== undefined) {
                        cardRow.relatedMainId = command.relatedMainId;
                    }
                    cardRow.content = deepClone(command.content);
                    if (command.previewCiphertext !== undefined) {
                        cardRow.previewCiphertext = command.previewCiphertext;
                    }
                    cardRow.rowRevision += 1;
                    cardRow.changeSeq = this.mainChangeSeq.toString(10);
                    cardRow.updatedAt = ts;
                    sessionMainMessageV2Schema.parse(cardRow);
                    broadcastRows.push(cardRow);
                } else {
                    cardRow = this.appendMainRow({
                        id: command.mainId,
                        localId: command.localId ?? null,
                        turnId: authoritativeTurnId,
                        itemType: 'card',
                        landmark: command.landmark ?? null,
                        relatedMainId: command.relatedMainId ?? null,
                        cardId: command.cardId,
                        cardState: command.cardState,
                        blocksTurnForInput: Boolean(command.blocksTurnForInput),
                        decisionVersion: 0,
                        content: command.content,
                        previewCiphertext: command.previewCiphertext ?? null,
                        timestamp: ts,
                    });
                    broadcastRows.push(cardRow);
                }

                let nextStatus = capsule.turnControl.turnStatus;
                if (nextStatus === 'created') {
                    nextStatus = 'running';
                }
                if (
                    cardRow.blocksTurnForInput &&
                    cardRow.cardState === 'pending' &&
                    canTransitionTurnStatus(nextStatus, 'waiting_input')
                ) {
                    nextStatus = 'waiting_input';
                } else if (nextStatus === 'waiting_input') {
                    // R8 & S5: Recalculate remaining BLOCKING pending cards if a producer state transition cleared one.
                    const hasOtherBlockingPending = [...this.mainRowsBySeq.values()].some(
                        (r) =>
                            r.itemType === 'card' &&
                            r.turnId === authoritativeTurnId &&
                            r.cardState === 'pending' &&
                            r.blocksTurnForInput === true,
                    );
                    if (
                        !hasOtherBlockingPending &&
                        canTransitionTurnStatus('waiting_input', 'running')
                    ) {
                        nextStatus = 'running';
                    }
                }
                if (nextStatus !== capsule.turnControl.turnStatus) {
                    this.mainChangeSeq += 1n;
                    capsule.turnControl.turnStatus = nextStatus;
                    capsule.rowRevision += 1;
                    capsule.changeSeq = this.mainChangeSeq.toString(10);
                    capsule.updatedAt = ts;
                    sessionMainMessageV2Schema.parse(capsule);
                    broadcastRows.push(capsule);
                }

                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        cardId: cardRow.cardId,
                        mainId: cardRow.id,
                        mainSeq: cardRow.mainSeq,
                        cardState: cardRow.cardState,
                        decisionVersion: cardRow.decisionVersion,
                        rowRevision: cardRow.rowRevision,
                    },
                    authoritativeTurnId,
                );
                for (const row of broadcastRows) {
                    this.emitMainUpsert(row);
                }
                return receipt;
            }

            case 'UpsertMainAssistantPart': {
                // P0-2: Early confirmed assistant write path during an active turn.
                const capsule = this.getTurnCapsule(command.turnId);
                if (!capsule || !capsule.turnControl) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'turn_not_found', {
                        turnId: command.turnId,
                    });
                }
                if (isTerminalTurnStatus(capsule.turnControl.turnStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'terminal_turn_conflict',
                        {
                            turnId: command.turnId,
                            terminalStatus: capsule.turnControl.turnStatus,
                        },
                    );
                }
                if (command.producerEpoch !== capsule.turnControl.producerEpoch) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_producer_epoch',
                        {
                            turnId: command.turnId,
                            expectedEpoch: capsule.turnControl.producerEpoch,
                            receivedEpoch: command.producerEpoch,
                        },
                    );
                }

                const partKey = `${command.turnId}::${command.partId}`;
                const existingPartMainId = this.assistantPartIndex.get(partKey);
                const existingByMainId = this.mainRowsById.get(command.mainId);

                if (existingPartMainId && existingPartMainId !== command.mainId) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                        reason: `partId "${command.partId}" already bound to mainId "${existingPartMainId}"`,
                    });
                }
                if (
                    existingByMainId &&
                    (existingByMainId.itemType !== 'assistant' ||
                        existingByMainId.turnId !== command.turnId ||
                        existingByMainId.partId !== command.partId)
                ) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                        reason: `mainId "${command.mainId}" already belongs to another main row`,
                    });
                }
                // R7: Pre-check localId uniqueness before mutating state.
                if (command.localId) {
                    const existingByLocal = this.mainLocalIdIndex.get(command.localId);
                    if (existingByLocal && existingByLocal !== command.mainId) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                            reason: `localId "${command.localId}" already belongs to mainId "${existingByLocal}"`,
                        });
                    }
                }

                const broadcastRows: SessionMainMessageV2[] = [];
                const procBroadcasts: SessionProcessMessageV2[] = [];

                if (capsule.turnControl.turnStatus === 'created') {
                    this.mainChangeSeq += 1n;
                    capsule.turnControl.turnStatus = 'running';
                    capsule.rowRevision += 1;
                    capsule.changeSeq = this.mainChangeSeq.toString(10);
                    capsule.updatedAt = ts;
                    sessionMainMessageV2Schema.parse(capsule);
                    broadcastRows.push(capsule);
                }

                let row: SessionMainMessageV2;
                if (existingPartMainId) {
                    row = this.mainRowsById.get(existingPartMainId)!;
                    this.mainChangeSeq += 1n;
                    row.content = deepClone(command.content);
                    if (command.landmark !== undefined) row.landmark = command.landmark;
                    if (command.relatedMainId !== undefined) row.relatedMainId = command.relatedMainId;
                    if (command.previewCiphertext !== undefined) {
                        row.previewCiphertext = command.previewCiphertext;
                    }
                    row.rowRevision += 1;
                    row.changeSeq = this.mainChangeSeq.toString(10);
                    row.updatedAt = ts;
                    sessionMainMessageV2Schema.parse(row);
                } else {
                    row = this.appendMainRow({
                        id: command.mainId,
                        localId: command.localId ?? null,
                        turnId: command.turnId,
                        partId: command.partId,
                        turnOrdinal: command.turnOrdinal ?? null,
                        itemType: 'assistant',
                        landmark: command.landmark ?? null,
                        relatedMainId: command.relatedMainId ?? null,
                        content: command.content,
                        previewCiphertext: command.previewCiphertext ?? null,
                        timestamp: ts,
                    });
                }
                broadcastRows.push(row);

                // Backfill promotedToMainId on matching process row if already present.
                const turnProcMap = this.processRowsByTurn.get(command.turnId);
                const turnPartIdx = this.processPartIndexByTurn.get(command.turnId);
                if (turnProcMap && turnPartIdx) {
                    const procId = turnPartIdx.get(command.partId);
                    if (procId) {
                        const procRow = turnProcMap.get(procId)!;
                        if (procRow.promotedToMainId !== row.id || procRow.promotedToMainSeq !== row.mainSeq) {
                            const nextProcCs = BigInt(capsule.turnControl.processChangeSeq) + 1n;
                            capsule.turnControl.processChangeSeq = nextProcCs.toString(10);
                            procRow.promotedToMainId = row.id;
                            procRow.promotedToMainSeq = row.mainSeq;
                            procRow.promotedAtChangeSeq = row.changeSeq;
                            procRow.rowRevision += 1;
                            procRow.changeSeq = nextProcCs.toString(10);
                            procRow.updatedAt = ts;
                            sessionProcessMessageV2Schema.parse(procRow);
                            procBroadcasts.push(procRow);
                        }
                    }
                }

                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        mainId: row.id,
                        partId: row.partId,
                        mainSeq: row.mainSeq,
                        rowRevision: row.rowRevision,
                    },
                    command.turnId,
                );
                for (const r of broadcastRows) {
                    this.emitMainUpsert(r);
                }
                if (procBroadcasts.length > 0) {
                    this.emitProcessRows(command.turnId, procBroadcasts, capsule.turnControl.lastProcessSeq);
                }
                return receipt;
            }

            case 'UpdateTurnSummary': {
                const capsule = this.getTurnCapsule(command.turnId);
                if (!capsule || !capsule.turnControl) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'turn_not_found', {
                        turnId: command.turnId,
                    });
                }
                if (isTerminalTurnStatus(capsule.turnControl.turnStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'terminal_turn_conflict',
                        {
                            turnId: command.turnId,
                            terminalStatus: capsule.turnControl.turnStatus,
                        },
                    );
                }
                if (command.producerEpoch !== capsule.turnControl.producerEpoch) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_producer_epoch',
                        {
                            turnId: command.turnId,
                            expectedEpoch: capsule.turnControl.producerEpoch,
                            receivedEpoch: command.producerEpoch,
                        },
                    );
                }
                if (
                    command.nextTurnStatus &&
                    command.nextTurnStatus !== capsule.turnControl.turnStatus &&
                    !canTransitionTurnStatus(capsule.turnControl.turnStatus, command.nextTurnStatus)
                ) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'invalid_turn_transition',
                        {
                            from: capsule.turnControl.turnStatus,
                            to: command.nextTurnStatus,
                        },
                    );
                }

                this.mainChangeSeq += 1n;
                if (command.nextTurnStatus) {
                    capsule.turnControl.turnStatus = command.nextTurnStatus;
                }
                capsule.content = deepClone(command.summaryContent);
                if (command.previewCiphertext !== undefined) {
                    capsule.previewCiphertext = command.previewCiphertext;
                }
                capsule.rowRevision += 1;
                capsule.changeSeq = this.mainChangeSeq.toString(10);
                capsule.updatedAt = ts;
                sessionMainMessageV2Schema.parse(capsule);

                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        turnStatus: capsule.turnControl.turnStatus,
                        rowRevision: capsule.rowRevision,
                    },
                    command.turnId,
                );
                this.emitMainUpsert(capsule);
                return receipt;
            }

            case 'FinalizeTurn': {
                const capsule = this.getTurnCapsule(command.turnId);
                if (!capsule || !capsule.turnControl) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'turn_not_found', {
                        turnId: command.turnId,
                    });
                }
                if (isTerminalTurnStatus(capsule.turnControl.turnStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'terminal_turn_conflict',
                        {
                            turnId: command.turnId,
                            terminalStatus: capsule.turnControl.turnStatus,
                        },
                    );
                }
                if (command.producerEpoch !== capsule.turnControl.producerEpoch) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_producer_epoch',
                        {
                            turnId: command.turnId,
                            expectedEpoch: capsule.turnControl.producerEpoch,
                            receivedEpoch: command.producerEpoch,
                        },
                    );
                }
                if (command.manifest.turnId !== command.turnId) {
                    return this.buildErrorReceipt(command, fingerprint, 400, 'validation_error', {
                        reason: 'manifest.turnId does not match command.turnId',
                    });
                }
                if (
                    !canTransitionTurnStatus(
                        capsule.turnControl.turnStatus,
                        command.manifest.terminalStatus,
                    )
                ) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'invalid_turn_transition',
                        {
                            from: capsule.turnControl.turnStatus,
                            to: command.manifest.terminalStatus,
                        },
                    );
                }

                // P0-2: COMPLETE atomic pre-flight validation BEFORE mutating any row or counter!
                if (command.manifest.manifestDigest !== undefined) {
                    const expectedDigest = computeFinalizationManifestDigest(command.manifest);
                    if (command.manifest.manifestDigest !== expectedDigest) {
                        return this.buildErrorReceipt(command, fingerprint, 400, 'manifest_conflict', {
                            reason: 'FinalizationManifest.manifestDigest does not match canonical identity fields',
                            expectedDigest,
                            receivedDigest: command.manifest.manifestDigest,
                        });
                    }
                }

                // 1) Bidirectional uniqueness and mapping check across manifest.promotedParts & finalParts
                const manifestMainByPart = new Map<string, string>();
                const manifestPartByMain = new Map<string, string>();
                for (const mp of command.manifest.promotedParts) {
                    if (manifestMainByPart.has(mp.partId) || manifestPartByMain.has(mp.mainId)) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                            reason: `Duplicate partId "${mp.partId}" or mainId "${mp.mainId}" in FinalizationManifest`,
                        });
                    }
                    manifestMainByPart.set(mp.partId, mp.mainId);
                    manifestPartByMain.set(mp.mainId, mp.partId);
                }

                const finalPartByPartId = new Map<string, (typeof command.finalParts)[number]>();
                const finalMainIdsSeen = new Set<string>();
                const finalLocalIdsSeen = new Set<string>();
                for (const fp of command.finalParts) {
                    if (finalPartByPartId.has(fp.partId)) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                            reason: `Duplicate partId "${fp.partId}" in finalParts`,
                        });
                    }
                    if (finalMainIdsSeen.has(fp.mainId)) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                            reason: `Duplicate mainId "${fp.mainId}" in finalParts`,
                        });
                    }
                    // R7: Pre-check non-null localId uniqueness both within finalParts AND against existing main rows!
                    if (fp.localId) {
                        if (finalLocalIdsSeen.has(fp.localId)) {
                            return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                                reason: `Duplicate localId "${fp.localId}" within FinalizeTurn.finalParts`,
                            });
                        }
                        const existingOwner = this.mainLocalIdIndex.get(fp.localId);
                        if (existingOwner && existingOwner !== fp.mainId) {
                            return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                                reason: `localId "${fp.localId}" already belongs to mainId "${existingOwner}"`,
                            });
                        }
                        finalLocalIdsSeen.add(fp.localId);
                    }
                    finalPartByPartId.set(fp.partId, fp);
                    finalMainIdsSeen.add(fp.mainId);

                    const manifestMainId = manifestMainByPart.get(fp.partId);
                    if (!manifestMainId) {
                        return this.buildErrorReceipt(command, fingerprint, 400, 'manifest_conflict', {
                            reason: `finalPart "${fp.partId}" is missing from FinalizationManifest`,
                        });
                    }
                    if (manifestMainId !== fp.mainId) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                            reason: `mainId mismatch for partId "${fp.partId}": manifest has "${manifestMainId}", finalParts has "${fp.mainId}"`,
                        });
                    }
                }

                // 2) Cross-check every manifest entry against existing main rows & finalParts
                for (const mp of command.manifest.promotedParts) {
                    const partKey = `${command.turnId}::${mp.partId}`;
                    const existingMainIdForPart = this.assistantPartIndex.get(partKey);
                    const existingRowByMainId = this.mainRowsById.get(mp.mainId);

                    if (existingMainIdForPart && existingMainIdForPart !== mp.mainId) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                            reason: `Existing assistant part "${mp.partId}" is bound to "${existingMainIdForPart}", conflicting with manifest mainId "${mp.mainId}"`,
                        });
                    }
                    if (
                        existingRowByMainId &&
                        (existingRowByMainId.itemType !== 'assistant' ||
                            existingRowByMainId.turnId !== command.turnId ||
                            existingRowByMainId.partId !== mp.partId)
                    ) {
                        return this.buildErrorReceipt(command, fingerprint, 409, 'manifest_conflict', {
                            reason: `mainId "${mp.mainId}" collides with existing non-matching main row`,
                        });
                    }
                    // If not supplied in finalParts, it MUST already exist on main (early assistant write path).
                    if (!finalPartByPartId.has(mp.partId) && !existingMainIdForPart) {
                        return this.buildErrorReceipt(command, fingerprint, 400, 'manifest_conflict', {
                            reason: `FinalizationManifest declares part "${mp.partId}" (${mp.mainId}) which is neither in finalParts nor persisted on main`,
                        });
                    }
                }

                // --- All pre-flight checks passed: perform atomic mutations ---
                const mainBroadcasts: SessionMainMessageV2[] = [];
                const procBroadcasts: SessionProcessMessageV2[] = [];

                const turnProcMap = this.processRowsByTurn.get(command.turnId);
                const turnPartIdx = this.processPartIndexByTurn.get(command.turnId);
                let procChangeSeq = BigInt(capsule.turnControl.processChangeSeq);

                // 1. Promote new/updated finalParts AND reference already-persisted early assistant parts.
                const promotedMainIds: string[] = [];
                const promotedPartLocations: PromotedPartLocation[] = [];
                for (const mp of command.manifest.promotedParts) {
                    const partKey = `${command.turnId}::${mp.partId}`;
                    const supplied = finalPartByPartId.get(mp.partId);
                    const existingMainId = this.assistantPartIndex.get(partKey);

                    let mainRow: SessionMainMessageV2;
                    if (supplied) {
                        if (existingMainId) {
                            mainRow = this.mainRowsById.get(existingMainId)!;
                            this.mainChangeSeq += 1n;
                            mainRow.content = deepClone(supplied.content);
                            mainRow.rowRevision += 1;
                            mainRow.changeSeq = this.mainChangeSeq.toString(10);
                            mainRow.updatedAt = ts;
                            sessionMainMessageV2Schema.parse(mainRow);
                            mainBroadcasts.push(mainRow);
                        } else {
                            mainRow = this.appendMainRow({
                                id: supplied.mainId,
                                localId: supplied.localId ?? null,
                                turnId: command.turnId,
                                partId: supplied.partId,
                                turnOrdinal: supplied.turnOrdinal ?? mp.turnOrdinal ?? null,
                                itemType: 'assistant',
                                landmark: supplied.landmark ?? null,
                                relatedMainId: supplied.relatedMainId ?? null,
                                content: supplied.content,
                                previewCiphertext: supplied.previewCiphertext ?? null,
                                timestamp: ts,
                            });
                            mainBroadcasts.push(mainRow);
                        }
                    } else {
                        // Already persisted via early `UpsertMainAssistantPart`: reference without duplicating!
                        mainRow = this.mainRowsById.get(existingMainId!)!;
                    }
                    promotedMainIds.push(mainRow.id);
                    promotedPartLocations.push({
                        partId: mp.partId,
                        mainId: mainRow.id,
                        mainSeq: mainRow.mainSeq,
                        committedAtChangeSeq: mainRow.changeSeq,
                    });

                    // Backfill `promotedToMainId` + R5 `promotedToMainSeq`/`promotedAtChangeSeq` on matching process row.
                    if (turnProcMap && turnPartIdx) {
                        const procId = turnPartIdx.get(mp.partId);
                        if (procId) {
                            const procRow = turnProcMap.get(procId)!;
                            if (
                                procRow.promotedToMainId !== mainRow.id ||
                                procRow.promotedToMainSeq !== mainRow.mainSeq
                            ) {
                                procChangeSeq += 1n;
                                procRow.promotedToMainId = mainRow.id;
                                procRow.promotedToMainSeq = mainRow.mainSeq;
                                procRow.promotedAtChangeSeq = mainRow.changeSeq;
                                procRow.rowRevision += 1;
                                procRow.changeSeq = procChangeSeq.toString(10);
                                procRow.updatedAt = ts;
                                sessionProcessMessageV2Schema.parse(procRow);
                                procBroadcasts.push(procRow);
                            }
                        }
                    }
                }

                // 2. Reconcile any lingering non-terminal cards on turn finalization.
                const reconciledCards = this.reconcileTurnCardsToTerminal(
                    command.turnId,
                    command.unresolvedCardTerminalState ?? 'cancelled',
                    ts,
                );
                mainBroadcasts.push(...reconciledCards);

                // 3. Commit turn_process visible control transition & release activeTurnId.
                this.mainChangeSeq += 1n;
                capsule.turnControl.turnStatus = command.manifest.terminalStatus;
                capsule.turnControl.completedAt = command.manifest.completedAt;
                capsule.turnControl.finalizationManifest = deepClone(command.manifest);
                capsule.turnControl.promotedPartLocations = promotedPartLocations;
                capsule.turnControl.processChangeSeq = procChangeSeq.toString(10);
                capsule.content = deepClone(command.summaryContent);
                if (command.previewCiphertext !== undefined) {
                    capsule.previewCiphertext = command.previewCiphertext;
                }
                capsule.rowRevision += 1;
                capsule.changeSeq = this.mainChangeSeq.toString(10);
                capsule.updatedAt = ts;
                sessionMainMessageV2Schema.parse(capsule);
                mainBroadcasts.push(capsule);

                if (this.activeTurnId === command.turnId) {
                    this.activeTurnId = null;
                }

                // P0-1: Commit Receipt BEFORE emitting broadcasts.
                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        terminalStatus: command.manifest.terminalStatus,
                        promotedMainIds,
                        reconciledCardIds: reconciledCards.map((c) => c.cardId),
                    },
                    command.turnId,
                );

                for (const row of mainBroadcasts) {
                    this.emitMainUpsert(row);
                }
                if (procBroadcasts.length > 0) {
                    this.emitProcessRows(command.turnId, procBroadcasts, capsule.turnControl.lastProcessSeq);
                }
                return receipt;
            }

            case 'AbortTurn': {
                const capsule = this.getTurnCapsule(command.turnId);
                if (!capsule || !capsule.turnControl) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'turn_not_found', {
                        turnId: command.turnId,
                    });
                }
                if (isTerminalTurnStatus(capsule.turnControl.turnStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'terminal_turn_conflict',
                        {
                            turnId: command.turnId,
                            terminalStatus: capsule.turnControl.turnStatus,
                        },
                    );
                }
                if (command.producerEpoch !== capsule.turnControl.producerEpoch) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_producer_epoch',
                        {
                            turnId: command.turnId,
                            expectedEpoch: capsule.turnControl.producerEpoch,
                            receivedEpoch: command.producerEpoch,
                        },
                    );
                }
                if (!canTransitionTurnStatus(capsule.turnControl.turnStatus, command.terminalStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'invalid_turn_transition',
                        {
                            from: capsule.turnControl.turnStatus,
                            to: command.terminalStatus,
                        },
                    );
                }

                const reconciledCards = this.reconcileTurnCardsToTerminal(
                    command.turnId,
                    'cancelled',
                    ts,
                );

                this.mainChangeSeq += 1n;
                capsule.turnControl.turnStatus = command.terminalStatus;
                capsule.turnControl.completedAt = ts;
                if (command.summaryContent) {
                    capsule.content = deepClone(command.summaryContent);
                }
                capsule.rowRevision += 1;
                capsule.changeSeq = this.mainChangeSeq.toString(10);
                capsule.updatedAt = ts;
                sessionMainMessageV2Schema.parse(capsule);

                if (this.activeTurnId === command.turnId) {
                    this.activeTurnId = null;
                }

                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        terminalStatus: command.terminalStatus,
                        reconciledCardIds: reconciledCards.map((c) => c.cardId),
                    },
                    command.turnId,
                );
                for (const card of reconciledCards) {
                    this.emitMainUpsert(card);
                }
                this.emitMainUpsert(capsule);
                return receipt;
            }

            // ==================== InternalCommand ====================
            case 'RenewOrExpireLease': {
                const capsule = this.getTurnCapsule(command.turnId);
                if (!capsule || !capsule.turnControl) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'turn_not_found', {
                        turnId: command.turnId,
                    });
                }
                if (isTerminalTurnStatus(capsule.turnControl.turnStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'terminal_turn_conflict',
                        {
                            turnId: command.turnId,
                            terminalStatus: capsule.turnControl.turnStatus,
                        },
                    );
                }
                if (
                    command.expectedProducerEpoch !== undefined &&
                    command.expectedProducerEpoch !== capsule.turnControl.producerEpoch
                ) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_producer_epoch',
                        {
                            expectedEpoch: capsule.turnControl.producerEpoch,
                            receivedEpoch: command.expectedProducerEpoch,
                        },
                    );
                }

                if (command.action === 'renew') {
                    // INV-14: Internal lease renewal NEVER bumps main rowRevision / mainChangeSeq or emits v4:main!
                    capsule.turnControl.leaseExpiresAt = command.newLeaseExpiresAt ?? null;
                    return this.commitReceipt(
                        command,
                        fingerprint,
                        {
                            turnId: command.turnId,
                            leaseExpiresAt: capsule.turnControl.leaseExpiresAt,
                        },
                        command.turnId,
                    );
                }

                // action === 'expire': P0-4 strictly verify authoritative server time has passed leaseExpiresAt!
                const currentLease = capsule.turnControl.leaseExpiresAt;
                if (currentLease === null) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'lease_not_expired', {
                        reason: 'Turn has no leaseExpiresAt configured',
                        turnId: command.turnId,
                    });
                }
                if (
                    command.expectedLeaseExpiresAt !== undefined &&
                    command.expectedLeaseExpiresAt !== currentLease
                ) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'lease_not_expired', {
                        reason: 'expectedLeaseExpiresAt does not match current lease',
                        expectedLeaseExpiresAt: command.expectedLeaseExpiresAt,
                        currentLeaseExpiresAt: currentLease,
                    });
                }
                if (ts < currentLease) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'lease_not_expired', {
                        reason: 'Lease has not expired according to authoritative server clock',
                        serverNow: ts,
                        leaseExpiresAt: currentLease,
                    });
                }

                if (!canTransitionTurnStatus(capsule.turnControl.turnStatus, 'interrupted')) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'invalid_turn_transition',
                        {
                            from: capsule.turnControl.turnStatus,
                            to: 'interrupted',
                        },
                    );
                }

                const reconciledCards = this.reconcileTurnCardsToTerminal(
                    command.turnId,
                    'expired',
                    ts,
                );

                this.mainChangeSeq += 1n;
                capsule.turnControl.turnStatus = 'interrupted';
                capsule.turnControl.completedAt = ts;
                capsule.rowRevision += 1;
                capsule.changeSeq = this.mainChangeSeq.toString(10);
                capsule.updatedAt = ts;
                sessionMainMessageV2Schema.parse(capsule);

                if (this.activeTurnId === command.turnId) {
                    this.activeTurnId = null;
                }

                const receipt = this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        terminalStatus: 'interrupted',
                        reconciledCardIds: reconciledCards.map((c) => c.cardId),
                    },
                    command.turnId,
                );
                for (const card of reconciledCards) {
                    this.emitMainUpsert(card);
                }
                this.emitMainUpsert(capsule);
                return receipt;
            }

            case 'TakeoverTurn': {
                const capsule = this.getTurnCapsule(command.turnId);
                if (!capsule || !capsule.turnControl) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'turn_not_found', {
                        turnId: command.turnId,
                    });
                }
                if (!isActiveTurnStatus(capsule.turnControl.turnStatus)) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'terminal_turn_conflict',
                        {
                            turnId: command.turnId,
                            terminalStatus: capsule.turnControl.turnStatus,
                        },
                    );
                }
                if (capsule.turnControl.producerEpoch !== command.expectedCurrentEpoch) {
                    return this.buildErrorReceipt(
                        command,
                        fingerprint,
                        409,
                        'stale_producer_epoch',
                        {
                            expectedEpoch: capsule.turnControl.producerEpoch,
                            receivedEpoch: command.expectedCurrentEpoch,
                        },
                    );
                }
                if (command.newProducerEpoch <= capsule.turnControl.producerEpoch) {
                    return this.buildErrorReceipt(command, fingerprint, 400, 'validation_error', {
                        reason: 'newProducerEpoch must be strictly greater than current producerEpoch',
                    });
                }

                // INV-14: Internal epoch takeover does NOT bump main rowRevision / changeSeq or emit v4:main.
                capsule.turnControl.producerEpoch = command.newProducerEpoch;
                if (command.newLeaseExpiresAt !== undefined) {
                    capsule.turnControl.leaseExpiresAt = command.newLeaseExpiresAt;
                }

                return this.commitReceipt(
                    command,
                    fingerprint,
                    {
                        turnId: command.turnId,
                        producerEpoch: capsule.turnControl.producerEpoch,
                    },
                    command.turnId,
                );
            }

            case 'RecordDeliveryIssue': {
                if (!this.mainRowsById.has(command.mainMessageId)) {
                    return this.buildErrorReceipt(command, fingerprint, 404, 'validation_error', {
                        reason: `Main message not found: ${command.mainMessageId}`,
                    });
                }
                this.deliveryIssues.push({
                    mainMessageId: command.mainMessageId,
                    issueCode: command.issueCode,
                    detail: command.detail,
                    recordedAt: ts,
                });
                return this.commitReceipt(command, fingerprint, {
                    mainMessageId: command.mainMessageId,
                    issueCode: command.issueCode,
                });
            }

            case 'DispatchBackgroundCallback': {
                if (command.mainId && this.mainRowsById.has(command.mainId)) {
                    return this.buildErrorReceipt(command, fingerprint, 409, 'validation_error', {
                        reason: `Duplicate mainId "${command.mainId}"`,
                    });
                }
                const row = this.appendMainRow({
                    id: command.mainId,
                    localId: `callback:${command.callbackId}`,
                    itemType: 'event',
                    landmark: command.landmark ?? null,
                    content: command.content,
                    timestamp: ts,
                });
                const receipt = this.commitReceipt(command, fingerprint, {
                    callbackId: command.callbackId,
                    mainId: row.id,
                    mainSeq: row.mainSeq,
                });
                this.emitMainUpsert(row);
                return receipt;
            }
        }
    }

    // --- Dual Read Endpoint Implementations (Same Read Snapshot Semantics) ---

    queryMainPage(query: MainPageQuery): MainPageResponse {
        const all = [...this.mainRowsBySeq.values()].sort((a, b) => a.mainSeq - b.mainSeq);
        const oldestMainSeq = all.length > 0 ? all[0].mainSeq : 0;
        const latestMainSeq = this.mainLatestSeq;
        const snapshotChangeSeq = this.mainChangeSeq.toString(10);
        const limit = Math.max(1, query.limit ?? 50);

        let items: SessionMainMessageV2[] = [];
        let anchorFound: boolean | undefined;

        if (all.length > 0) {
            switch (query.mode) {
                case 'latest': {
                    items = all.slice(Math.max(0, all.length - limit));
                    break;
                }
                case 'before_seq': {
                    const before = query.seq ?? latestMainSeq + 1;
                    const candidates = all.filter((r) => r.mainSeq < before);
                    items = candidates.slice(Math.max(0, candidates.length - limit));
                    break;
                }
                case 'after_seq': {
                    const after = query.seq ?? 0;
                    const candidates = all.filter((r) => r.mainSeq > after);
                    items = candidates.slice(0, limit);
                    break;
                }
                case 'around_seq': {
                    const target = query.seq ?? latestMainSeq;
                    const exactIdx = all.findIndex((r) => r.mainSeq === target);
                    anchorFound = exactIdx !== -1;
                    // P1-4: If target exceeds tail (findIndex === -1), anchor at all.length - 1 (NOT index 0!).
                    const geIdx = all.findIndex((r) => r.mainSeq >= target);
                    const resolvedCenter =
                        exactIdx !== -1 ? exactIdx : geIdx === -1 ? all.length - 1 : geIdx;
                    const halfBefore = Math.floor((limit - 1) / 2);
                    let start = Math.max(0, resolvedCenter - halfBefore);
                    let end = start + limit;
                    if (end > all.length) {
                        end = all.length;
                        start = Math.max(0, end - limit);
                    }
                    items = all.slice(start, end);
                    break;
                }
            }
        } else if (query.mode === 'around_seq') {
            anchorFound = false;
        }

        const coveredFromSeq = items.length > 0 ? items[0].mainSeq : 0;
        const coveredToSeq = items.length > 0 ? items[items.length - 1].mainSeq : 0;

        return {
            items: items.map((r) => deepClone(r)),
            coveredFromSeq,
            coveredToSeq,
            snapshotChangeSeq,
            latestMainSeq,
            oldestMainSeq,
            totalReadable: this.totalReadable,
            hasMoreOlder: items.length > 0 && coveredFromSeq > oldestMainSeq,
            hasMoreNewer: items.length > 0 && coveredToSeq < latestMainSeq,
            ...(anchorFound !== undefined ? { anchorFound } : {}),
            latestTurn: this.getLatestTurnSummary(),
        };
    }

    queryMainChanges(query: MainChangesQuery): MainChangesResponse {
        const afterBig = BigInt(query.afterChangeSeq);
        const limit = Math.max(1, query.limit ?? 100);
        const snapshotChangeSeq = this.mainChangeSeq.toString(10);
        const minRetained = this.minRetainedChangeSeq.toString(10);

        if (this.minRetainedChangeSeq > 0n && afterBig < this.minRetainedChangeSeq) {
            return {
                changes: [],
                nextChangeSeq: query.afterChangeSeq,
                snapshotChangeSeq,
                minRetainedChangeSeq: minRetained,
                totalReadable: this.totalReadable,
                latestMainSeq: this.mainLatestSeq,
                latestTurn: this.getLatestTurnSummary(),
                hasMore: false,
                requiresSnapshotReset: true,
            };
        }

        const changed = [...this.mainRowsById.values()]
            .filter((r) => BigInt(r.changeSeq) > afterBig)
            .sort((a, b) => compareDecimalSeq(a.changeSeq, b.changeSeq));

        const page = changed.slice(0, limit);
        const hasMore = changed.length > limit;
        const nextChangeSeq =
            page.length > 0
                ? page[page.length - 1].changeSeq
                : hasMore
                  ? query.afterChangeSeq
                  : snapshotChangeSeq;

        return {
            changes: page.map((r) => deepClone(r)),
            nextChangeSeq,
            snapshotChangeSeq,
            minRetainedChangeSeq: minRetained,
            totalReadable: this.totalReadable,
            latestMainSeq: this.mainLatestSeq,
            latestTurn: this.getLatestTurnSummary(),
            hasMore,
        };
    }

    queryLandmarks(query: LandmarksQuery): LandmarksResponse {
        const limit = Math.max(1, query.limit ?? 100);
        let rows = [...this.mainRowsBySeq.values()].filter((r) => r.landmark !== null);

        if (query.afterChangeSeq !== undefined) {
            const afterBig = BigInt(query.afterChangeSeq);
            rows = rows
                .filter((r) => BigInt(r.changeSeq) > afterBig)
                .sort((a, b) => compareDecimalSeq(a.changeSeq, b.changeSeq));
        } else {
            if (query.beforeSeq !== undefined) {
                rows = rows.filter((r) => r.mainSeq < query.beforeSeq!);
            }
            rows.sort((a, b) => a.mainSeq - b.mainSeq);
        }

        const slice =
            query.afterChangeSeq !== undefined
                ? rows.slice(0, limit)
                : rows.slice(Math.max(0, rows.length - limit));
        const hasMore = rows.length > slice.length;
        const items: LandmarkItemV2[] = slice.map((r) => ({
            mainId: r.id,
            mainSeq: r.mainSeq,
            turnId: r.turnId,
            landmark: r.landmark!,
            relatedMainId: r.relatedMainId,
            previewCiphertext: r.previewCiphertext,
            rowRevision: r.rowRevision,
            changeSeq: r.changeSeq,
        }));

        return {
            items,
            nextBeforeSeq: items.length > 0 && hasMore ? items[0].mainSeq : null,
            hasMore,
            snapshotChangeSeq: this.mainChangeSeq.toString(10),
        };
    }

    queryProcessPage(query: ProcessPageQuery): ProcessPageResponse {
        const capsule = this.getTurnCapsule(query.turnId);
        if (!capsule || !capsule.turnControl) {
            throw new Error(`Turn not found: ${query.turnId}`);
        }
        const all = this.getTurnProcessRows(query.turnId);
        const oldestProcessSeq = all.length > 0 ? all[0].processSeq : 0;
        const latestProcessSeq = capsule.turnControl.lastProcessSeq;
        const limit = Math.max(1, query.limit ?? 100);

        let items: SessionProcessMessageV2[] = [];
        let anchorFound: boolean | undefined;

        if (all.length > 0) {
            switch (query.mode) {
                case 'latest': {
                    items = all.slice(Math.max(0, all.length - limit));
                    break;
                }
                case 'before_seq': {
                    const before = query.seq ?? latestProcessSeq + 1;
                    const candidates = all.filter((r) => r.processSeq < before);
                    items = candidates.slice(Math.max(0, candidates.length - limit));
                    break;
                }
                case 'after_seq': {
                    const after = query.seq ?? 0;
                    const candidates = all.filter((r) => r.processSeq > after);
                    items = candidates.slice(0, limit);
                    break;
                }
                case 'around_seq': {
                    const target = query.seq ?? latestProcessSeq;
                    const exactIdx = all.findIndex((r) => r.processSeq === target);
                    anchorFound = exactIdx !== -1;
                    // P1-4: If target exceeds tail (findIndex === -1), anchor at all.length - 1 (NOT index 0!).
                    const geIdx = all.findIndex((r) => r.processSeq >= target);
                    const resolvedCenter =
                        exactIdx !== -1 ? exactIdx : geIdx === -1 ? all.length - 1 : geIdx;
                    const halfBefore = Math.floor((limit - 1) / 2);
                    let start = Math.max(0, resolvedCenter - halfBefore);
                    let end = start + limit;
                    if (end > all.length) {
                        end = all.length;
                        start = Math.max(0, end - limit);
                    }
                    items = all.slice(start, end);
                    break;
                }
            }
        } else if (query.mode === 'around_seq') {
            anchorFound = false;
        }

        const coveredFromProcessSeq = items.length > 0 ? items[0].processSeq : 0;
        const coveredToProcessSeq = items.length > 0 ? items[items.length - 1].processSeq : 0;

        return {
            items,
            placements: buildPlacements(query.turnId, items, this.mainRowsBySeq),
            coveredFromProcessSeq,
            coveredToProcessSeq,
            snapshotProcessChangeSeq: capsule.turnControl.processChangeSeq,
            latestProcessSeq,
            oldestProcessSeq,
            hasMoreOlder: items.length > 0 && coveredFromProcessSeq > oldestProcessSeq,
            hasMoreNewer: items.length > 0 && coveredToProcessSeq < latestProcessSeq,
            ...(anchorFound !== undefined ? { anchorFound } : {}),
            turnStatus: capsule.turnControl.turnStatus,
        };
    }

    queryProcessChanges(query: ProcessChangesQuery): ProcessChangesResponse {
        const capsule = this.getTurnCapsule(query.turnId);
        if (!capsule || !capsule.turnControl) {
            throw new Error(`Turn not found: ${query.turnId}`);
        }
        const afterBig = BigInt(query.afterChangeSeq);
        const minRetainedBig = this.processMinRetainedByTurn.get(query.turnId) ?? 0n;
        const limit = Math.max(1, query.limit ?? 200);
        const snapshot = capsule.turnControl.processChangeSeq;

        if (minRetainedBig > 0n && afterBig < minRetainedBig) {
            return {
                changes: [],
                placements: [],
                nextProcessChangeSeq: query.afterChangeSeq,
                snapshotProcessChangeSeq: snapshot,
                minRetainedProcessChangeSeq: minRetainedBig.toString(10),
                latestProcessSeq: capsule.turnControl.lastProcessSeq,
                hasMore: false,
                requiresSnapshotReset: true,
                turnStatus: capsule.turnControl.turnStatus,
            };
        }

        const all = this.getTurnProcessRows(query.turnId);
        const changed = all
            .filter((r) => BigInt(r.changeSeq) > afterBig)
            .sort((a, b) => compareDecimalSeq(a.changeSeq, b.changeSeq));
        const page = changed.slice(0, limit);
        const hasMore = changed.length > limit;
        const nextProcessChangeSeq =
            page.length > 0 ? page[page.length - 1].changeSeq : hasMore ? query.afterChangeSeq : snapshot;

        return {
            changes: page,
            placements: buildPlacements(query.turnId, page, this.mainRowsBySeq),
            nextProcessChangeSeq,
            snapshotProcessChangeSeq: snapshot,
            minRetainedProcessChangeSeq: minRetainedBig.toString(10),
            latestProcessSeq: capsule.turnControl.lastProcessSeq,
            hasMore,
            turnStatus: capsule.turnControl.turnStatus,
        };
    }

    /** Creates a `ChatV2RemoteSource` backed by this server, with optional hooks for fault injection. */
    createRemoteSource(hooks?: {
        onMainPageRequest?: (query: MainPageQuery) => Promise<void> | void;
        onMainChangesRequest?: (query: MainChangesQuery) => Promise<void> | void;
        onProcessPageRequest?: (query: ProcessPageQuery) => Promise<void> | void;
        onProcessChangesRequest?: (query: ProcessChangesQuery) => Promise<void> | void;
        interceptMainWs?: (
            event: WsMainEvent,
            deliver: (e: WsMainEvent) => void,
        ) => void;
        interceptProcessWs?: (
            event: WsProcessEvent,
            deliver: (e: WsProcessEvent) => void,
        ) => void;
    }): ChatV2RemoteSource {
        return {
            getMainPage: async (query) => {
                await hooks?.onMainPageRequest?.(query);
                return this.queryMainPage(query);
            },
            getMainChanges: async (query) => {
                await hooks?.onMainChangesRequest?.(query);
                return this.queryMainChanges(query);
            },
            getProcessPage: async (query) => {
                await hooks?.onProcessPageRequest?.(query);
                return this.queryProcessPage(query);
            },
            getProcessChanges: async (query) => {
                await hooks?.onProcessChangesRequest?.(query);
                return this.queryProcessChanges(query);
            },
            getLandmarks: async (query) => {
                return this.queryLandmarks(query);
            },
            subscribeMain: (_sessionId, listener) => {
                const wrapped = (event: WsMainEvent) => {
                    if (hooks?.interceptMainWs) {
                        hooks.interceptMainWs(event, listener);
                    } else {
                        listener(event);
                    }
                };
                this.mainSubscribers.add(wrapped);

                // Emit immediate subscribe_ack carrying current watermark.
                wrapped({
                    channel: 'v4:main',
                    kind: 'subscribe_ack',
                    sessionId: this.sessionId,
                    ackChangeSeq: this.mainChangeSeq.toString(10),
                    latestMainSeq: this.mainLatestSeq,
                    totalReadable: this.totalReadable,
                    latestTurn: this.getLatestTurnSummary(),
                });

                return {
                    unsubscribe: () => {
                        this.mainSubscribers.delete(wrapped);
                    },
                };
            },
            subscribeProcess: (_sessionId, turnId, listener) => {
                const wrapped = (event: WsProcessEvent) => {
                    if (hooks?.interceptProcessWs) {
                        hooks.interceptProcessWs(event, listener);
                    } else {
                        listener(event);
                    }
                };
                let set = this.processSubscribers.get(turnId);
                if (!set) {
                    set = new Set();
                    this.processSubscribers.set(turnId, set);
                }
                set.add(wrapped);

                const capsule = this.getTurnCapsule(turnId);
                wrapped({
                    channel: 'v4:process',
                    kind: 'subscribe_ack',
                    sessionId: this.sessionId,
                    turnId,
                    ackProcessChangeSeq: capsule?.turnControl?.processChangeSeq ?? '0',
                    latestProcessSeq: capsule?.turnControl?.lastProcessSeq ?? 0,
                    turnStatus: capsule?.turnControl?.turnStatus ?? 'created',
                });

                return {
                    unsubscribe: () => {
                        const existing = this.processSubscribers.get(turnId);
                        if (existing) {
                            existing.delete(wrapped);
                            if (existing.size === 0) {
                                this.processSubscribers.delete(turnId);
                            }
                        }
                    },
                };
            },
            sendCommand: async (command) => {
                return this.executeCommand(command);
            },
        };
    }
}

// ============================================================================
// 2. Persistent `cacheEpoch` Store (Cross-Tab / Cross-Queue Generation Barrier)
// ============================================================================

export class PersistentCacheEpochStore {
    private readonly epochs = new Map<string, CacheEpoch>();
    private readonly listeners = new Map<string, Set<(newEpoch: CacheEpoch) => void>>();

    get(accountKey: string): CacheEpoch {
        return this.epochs.get(accountKey) ?? 1;
    }

    increment(accountKey: string): CacheEpoch {
        const next = this.get(accountKey) + 1;
        this.epochs.set(accountKey, next);
        const set = this.listeners.get(accountKey);
        if (set) {
            for (const cb of set) {
                cb(next);
            }
        }
        return next;
    }

    subscribe(accountKey: string, listener: (newEpoch: CacheEpoch) => void): () => void {
        let set = this.listeners.get(accountKey);
        if (!set) {
            set = new Set();
            this.listeners.set(accountKey, set);
        }
        set.add(listener);
        return () => {
            set?.delete(listener);
        };
    }
}

// ============================================================================
// 3. Reference Client Convergence Store (`ReferenceChatV2Client`)
// ============================================================================

export interface ReferenceClientOptions {
    accountKey: string;
    sessionId: string;
    remote: ChatV2RemoteSource;
    epochStore?: PersistentCacheEpochStore;
    l2MaxRows?: number;
    decrypt?: (content: EncryptedContent) => string;
}

export type ProcessSubscriptionState =
    | 'idle'
    | 'subscribing'
    | 'snapshot_loading'
    | 'ready'
    | 'failed';

export type ResetRecoveryState = 'ready' | 'recovering' | 'recovery_failed';

export class ReferenceChatV2Client {
    readonly accountKey: string;
    readonly sessionId: string;
    private readonly remote: ChatV2RemoteSource;
    private readonly epochStore: PersistentCacheEpochStore;
    private readonly l2MaxRows: number;
    private readonly decrypt: (content: EncryptedContent) => string;

    // L1 cache state (wiped on clearCache)
    private readonly mainRowsById = new Map<string, SessionMainMessageV2>();
    private coverageRanges: CoverageRange[] = [];
    private readonly processByTurn = new Map<string, Map<string, SessionProcessMessageV2>>();
    private readonly processCoverageByTurn = new Map<string, ProcessCoverageRange[]>();
    private readonly processPlacementsByTurn = new Map<string, ProcessPlacement[]>();
    private readonly processAppliedCursorByTurn = new Map<string, ChangeSeq>();
    private readonly processObservedWatermarkByTurn = new Map<string, ChangeSeq>();
    private readonly processHasInitializedCursorByTurn = new Set<string>();
    private readonly needsProcessCatchUpByTurn = new Set<string>();
    private appliedChangeCursor: ChangeSeq = '0';
    private observedHighWatermark: ChangeSeq = '0';
    /** S1: Monotonic main sync epoch incremented on snapshot reset, independent of Clear Cache `cacheEpoch`. */
    private mainSyncEpoch = 1;
    /** S1: Per-turn process sync epoch incremented on process snapshot reset. */
    private readonly processSyncEpochByTurn = new Map<string, number>();
    /** T1: Explicit reset recovery state ('ready' | 'recovering' | 'recovery_failed'). */
    private mainResetState: ResetRecoveryState = 'ready';
    /** T1: Active main reset recovery barrier buffering WS events while `mainResetState === 'recovering'`. */
    private mainResetBarrier: {
        syncEpoch: number;
        bufferedEvents: Array<{ event: WsMainEvent; capturedEpoch: CacheEpoch }>;
    } | null = null;
    /** T1: Symmetric per-turn process reset recovery state ('ready' | 'recovering' | 'recovery_failed'). */
    private readonly processResetStateByTurn = new Map<string, ResetRecoveryState>();
    /** T1: Symmetric per-turn process reset recovery barrier buffering process WS events while recovering. */
    private readonly processResetBarrierByTurn = new Map<
        string,
        {
            syncEpoch: number;
            bufferedEvents: Array<{ event: WsProcessEvent; capturedEpoch: CacheEpoch }>;
        }
    >();
    /** Tracks whether initial cold-start cursor bootstrap has completed (P0-3 / R1). */
    private hasInitializedMainCursor = false;
    /** Monotonic snapshot watermark guarding session metadata from stale HTTP regression (P0-3). */
    private sessionWatermarkChangeSeq: ChangeSeq = '0';
    private totalReadable = 0;
    private latestMainSeq: MainSeqWatermark = 0;
    private latestTurn: LatestTurnSummary | null = null;
    private needsMainCatchUp = false;

    // Versioned decryption cache + separate ephemeral stream slots + terminal tombstones (P1-5 / R9)
    private readonly persistedDecryptCache = new Map<string, string>();
    private readonly ephemeralStreamSlots = new Map<string, EphemeralStreamSlotState>();
    private readonly terminatedTurnIds = new Set<string>();

    // Preserved user state across Clear Cache (INV-12)
    private readonly userDrafts = new Map<string, string>();
    private readonly pendingOutbox: ChatV2Command[] = [];

    // Subscriptions (INV-08 / R4 / S3 / T2: single generation-scoped owner object per turn)
    private mainSub: ChatV2Subscription | null = null;
    private readonly processOwnerByTurn = new Map<
        string,
        {
            readonly turnId: string;
            readonly generation: number;
            readonly capturedEpoch: CacheEpoch;
            readonly capturedVisitEpoch: number;
            state: Exclude<ProcessSubscriptionState, 'idle'>;
            sub: ChatV2Subscription | null;
            buffer: WsProcessEvent[] | null;
            resolveAck: (() => void) | null;
            inFlightPromise: Promise<void> | null;
        }
    >();
    private readonly expandGenerationByTurn = new Map<string, number>();

    // Pure state machines
    private expansionState: ExpansionState = createInitialExpansionState(1);
    private readingState: ReadingViewState;
    private windowEpoch = 1;
    private localCacheEpoch: CacheEpoch;
    private readonly unsubscribeEpochBroadcast: () => void;

    constructor(options: ReferenceClientOptions) {
        this.accountKey = options.accountKey;
        this.sessionId = options.sessionId;
        this.remote = options.remote;
        this.epochStore = options.epochStore ?? new PersistentCacheEpochStore();
        this.l2MaxRows = options.l2MaxRows ?? 250;
        this.decrypt = options.decrypt ?? ((c) => `decrypted:${c.c}`);
        this.localCacheEpoch = this.epochStore.get(this.accountKey);

        this.readingState = resolveReadingPositionOnOpen({
            savedPosition: null,
            wasClearedCache: false,
            localCoverage: [],
            localMainRows: [],
            isOnline: true,
            latestKnownMainSeq: 0,
            totalReadable: 0,
            windowEpoch: this.windowEpoch,
        });

        // Cross-tab BroadcastChannel / storage equivalent for INV-12.
        this.unsubscribeEpochBroadcast = this.epochStore.subscribe(
            this.accountKey,
            (newEpoch) => {
                if (newEpoch > this.localCacheEpoch) {
                    this.wipeLocalCacheForEpoch(newEpoch);
                }
            },
        );
    }

    // --- State Readers ---

    getCacheEpoch(): CacheEpoch {
        return this.epochStore.get(this.accountKey);
    }

    getMainSyncEpoch(): number {
        return this.mainSyncEpoch;
    }

    getMainResetState(): ResetRecoveryState {
        return this.mainResetState;
    }

    getProcessSyncEpoch(turnId: string): number {
        return this.processSyncEpochByTurn.get(turnId) ?? 1;
    }

    getProcessResetState(turnId: string): ResetRecoveryState {
        return this.processResetStateByTurn.get(turnId) ?? 'ready';
    }

    private bumpProcessSyncEpoch(turnId: string): number {
        const next = this.getProcessSyncEpoch(turnId) + 1;
        this.processSyncEpochByTurn.set(turnId, next);
        return next;
    }

    getProcessSubscriptionState(turnId: string): ProcessSubscriptionState {
        return this.processOwnerByTurn.get(turnId)?.state ?? 'idle';
    }

    getAppliedChangeCursor(): ChangeSeq {
        return this.appliedChangeCursor;
    }

    getObservedHighWatermark(): ChangeSeq {
        return this.observedHighWatermark;
    }

    getProcessAppliedCursor(turnId: string): ChangeSeq {
        return this.processAppliedCursorByTurn.get(turnId) ?? '0';
    }

    getProcessObservedWatermark(turnId: string): ChangeSeq {
        return this.processObservedWatermarkByTurn.get(turnId) ?? '0';
    }

    getNeedsProcessCatchUp(turnId: string): boolean {
        return this.needsProcessCatchUpByTurn.has(turnId);
    }

    getCoverageRanges(): CoverageRange[] {
        return this.coverageRanges.map((r) => ({ ...r }));
    }

    getProcessCoverageRanges(turnId: string): ProcessCoverageRange[] {
        return (this.processCoverageByTurn.get(turnId) ?? []).map((r) => ({ ...r }));
    }

    getAllCachedMainRows(): SessionMainMessageV2[] {
        return [...this.mainRowsById.values()]
            .sort((a, b) => a.mainSeq - b.mainSeq)
            .map((r) => deepClone(r));
    }

    getCachedProcessRows(turnId: string): SessionProcessMessageV2[] {
        const map = this.processByTurn.get(turnId);
        if (!map) return [];
        return [...map.values()]
            .sort((a, b) => a.processSeq - b.processSeq)
            .map((r) => deepClone(r));
    }

    getReadingState(): ReadingViewState {
        return deepClone(this.readingState);
    }

    getExpansionState(): ExpansionState {
        return deepClone(this.expansionState);
    }

    getActiveProcessSubscriptionTurnIds(): string[] {
        return [...this.processOwnerByTurn.entries()]
            .filter(([, owner]) => owner.sub !== null)
            .map(([turnId]) => turnId)
            .sort();
    }

    getTotalReadable(): number {
        return this.totalReadable;
    }

    getLatestMainSeq(): MainSeqWatermark {
        return this.latestMainSeq;
    }

    getLatestTurn(): LatestTurnSummary | null {
        return this.latestTurn ? deepClone(this.latestTurn) : null;
    }

    getNeedsMainCatchUp(): boolean {
        return this.needsMainCatchUp;
    }

    // --- User Drafts & Outbox (Preserved across Clear Cache) ---

    setUserDraft(draftKey: string, text: string): void {
        this.userDrafts.set(draftKey, text);
    }

    getUserDraft(draftKey: string): string | undefined {
        return this.userDrafts.get(draftKey);
    }

    enqueueOutboxCommand(command: ChatV2Command): void {
        this.pendingOutbox.push(deepClone(command));
    }

    getPendingOutbox(): readonly ChatV2Command[] {
        return this.pendingOutbox;
    }

    // --- Versioned Decryption Cache & Separate Ephemeral Streaming Slot (R9 / R11) ---

    /**
     * R11: `capturedEpoch` is MANDATORY so stale async/deferred decryption work can NEVER
     * write back into `persistedDecryptCache` after Clear Cache advances `cacheEpoch`.
     */
    decryptPersistedMainRow(row: SessionMainMessageV2, capturedEpoch: CacheEpoch): string {
        const decoded = this.decrypt(row.content);
        if (this.isEpochStale(capturedEpoch)) {
            return decoded;
        }
        const key = formatPersistedDecryptCacheKey({
            accountKey: this.accountKey,
            sessionId: row.sessionId,
            stream: 'main',
            id: row.id,
            rowRevision: row.rowRevision,
        });
        const cached = this.persistedDecryptCache.get(key);
        if (cached !== undefined) return cached;
        // Re-check epoch immediately before cache mutation (R11).
        if (!this.isEpochStale(capturedEpoch)) {
            this.persistedDecryptCache.set(key, decoded);
        }
        return decoded;
    }

    decryptPersistedProcessRow(row: SessionProcessMessageV2, capturedEpoch: CacheEpoch): string {
        const decoded = this.decrypt(row.content);
        if (this.isEpochStale(capturedEpoch)) {
            return decoded;
        }
        const key = formatPersistedDecryptCacheKey({
            accountKey: this.accountKey,
            sessionId: row.sessionId,
            stream: 'process',
            id: row.id,
            rowRevision: row.rowRevision,
        });
        const cached = this.persistedDecryptCache.get(key);
        if (cached !== undefined) return cached;
        if (!this.isEpochStale(capturedEpoch)) {
            this.persistedDecryptCache.set(key, decoded);
        }
        return decoded;
    }

    getPersistedDecryptCacheKeys(): string[] {
        return [...this.persistedDecryptCache.keys()].sort();
    }

    private ephemeralPartSlotKey(turnId: string, partId: string): string {
        return `ephemeral:${this.accountKey}:${this.sessionId}:${turnId}:${partId}`;
    }

    applyEphemeralStreamDelta(delta: EphemeralStreamDelta): EphemeralStreamSlotState {
        const slotKey = this.ephemeralPartSlotKey(delta.turnId, delta.partId);
        // R9: Terminal turn tombstone — late deltas for a terminated turn NEVER revive streaming!
        if (this.terminatedTurnIds.has(delta.turnId)) {
            const existing = this.ephemeralStreamSlots.get(slotKey);
            const tombstone: EphemeralStreamSlotState = existing
                ? clearEphemeralStreamState(existing, { turnTerminated: true })
                : {
                      streamEpoch: delta.triplet.streamEpoch,
                      closedThroughStreamEpoch: delta.triplet.streamEpoch,
                      turnTerminated: true,
                      lastAppliedDeltaSeq: 0,
                      snapshotThroughDeltaSeq: 0,
                      status: 'cleared',
                      assembledPayload: '',
                      bufferedDeltas: {},
                  };
            this.ephemeralStreamSlots.set(slotKey, tombstone);
            return deepClone(tombstone);
        }
        const next = reduceEphemeralStreamState(this.ephemeralStreamSlots.get(slotKey), delta);
        this.ephemeralStreamSlots.set(slotKey, next);
        return deepClone(next);
    }

    clearTurnEphemeralSlots(turnId: string): void {
        this.terminatedTurnIds.add(turnId);
        const prefix = `ephemeral:${this.accountKey}:${this.sessionId}:${turnId}:`;
        for (const [key, state] of this.ephemeralStreamSlots.entries()) {
            if (key.startsWith(prefix)) {
                this.ephemeralStreamSlots.set(
                    key,
                    clearEphemeralStreamState(state, { turnTerminated: true }),
                );
            }
        }
    }

    getEphemeralStreamSlot(
        turnId: string,
        partId: string,
    ): EphemeralStreamSlotState | undefined {
        const state = this.ephemeralStreamSlots.get(this.ephemeralPartSlotKey(turnId, partId));
        return state ? deepClone(state) : undefined;
    }

    // --- Clear Cache with Persistent `cacheEpoch` Generation Barrier (INV-12 / P1-1) ---

    clearCache(): CacheEpoch {
        const nextEpoch = this.epochStore.increment(this.accountKey);
        this.wipeLocalCacheForEpoch(nextEpoch);
        return nextEpoch;
    }

    private wipeLocalCacheForEpoch(nextEpoch: CacheEpoch): void {
        this.localCacheEpoch = nextEpoch;
        this.mainSyncEpoch += 1;
        this.processSyncEpochByTurn.clear();
        this.mainResetState = 'ready';
        this.mainResetBarrier = null;
        this.processResetStateByTurn.clear();
        this.processResetBarrierByTurn.clear();
        this.mainRowsById.clear();
        this.coverageRanges = [];
        this.processByTurn.clear();
        this.processCoverageByTurn.clear();
        this.processPlacementsByTurn.clear();
        this.processAppliedCursorByTurn.clear();
        this.processObservedWatermarkByTurn.clear();
        this.processHasInitializedCursorByTurn.clear();
        this.needsProcessCatchUpByTurn.clear();
        this.appliedChangeCursor = '0';
        this.observedHighWatermark = '0';
        this.hasInitializedMainCursor = false;
        this.sessionWatermarkChangeSeq = '0';
        this.totalReadable = 0;
        this.latestMainSeq = 0;
        this.latestTurn = null;
        this.needsMainCatchUp = false;
        this.persistedDecryptCache.clear();
        this.ephemeralStreamSlots.clear();
        this.terminatedTurnIds.clear();

        // P1-1: Unsubscribe AND clear `mainSub` so subsequent `connectMain()` establishes a fresh generation subscription!
        if (this.mainSub) {
            this.mainSub.unsubscribe();
            this.mainSub = null;
        }

        // Unsubscribe all active process streams & dispose all generation owners cleanly.
        for (const owner of this.processOwnerByTurn.values()) {
            this.disposeProcessExpandOwner(owner);
        }
        this.processOwnerByTurn.clear();
        this.expandGenerationByTurn.clear();

        // P1-1: Reset expansion state cleanly on Clear Cache.
        this.expansionState = createInitialExpansionState(this.expansionState.visitEpoch + 1);

        this.windowEpoch += 1;
        this.readingState = resolveReadingPositionOnOpen({
            savedPosition: null,
            wasClearedCache: true,
            localCoverage: [],
            localMainRows: [],
            isOnline: true,
            latestKnownMainSeq: 0,
            totalReadable: 0,
            windowEpoch: this.windowEpoch,
        });
        // Note: `userDrafts` and `pendingOutbox` are intentionally preserved!
    }

    private isEpochStale(capturedEpoch: CacheEpoch): boolean {
        return capturedEpoch !== this.epochStore.get(this.accountKey);
    }

    /**
     * Executes an async/debounced cache write guarded by `capturedEpoch` (INV-12).
     * Returns false and discards write if `cacheEpoch` advanced while in flight.
     */
    commitGuardedL1Write(capturedEpoch: CacheEpoch, rows: readonly SessionMainMessageV2[]): boolean {
        if (this.isEpochStale(capturedEpoch)) {
            return false;
        }
        for (const row of rows) {
            this.upsertMainRowIntoL1(row);
        }
        return true;
    }

    // --- Monotonic Session Watermark Merging (P0-3) ---

    private mergeSessionWatermarks(params: {
        snapshotChangeSeq: ChangeSeq;
        latestMainSeq: MainSeqWatermark;
        totalReadable: number;
        latestTurn: LatestTurnSummary | null;
    }): void {
        // P0-3: Never let a stale delayed HTTP response regress session watermarks!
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
                this.latestTurn = deepClone(params.latestTurn);
            }
            // S6: Any authoritative watermark update confirming a terminal turn closes ephemeral stream slots
            // even when the turn capsule itself is outside the currently fetched HTTP page window!
            if (isTerminalTurnStatus(params.latestTurn.status)) {
                this.clearTurnEphemeralSlots(params.latestTurn.turnId);
            }
        }
    }

    // --- Connection & Main WS Handling (INV-10 / P1-1) ---

    connectMain(): void {
        if (this.mainSub) return;
        const capturedEpoch = this.getCacheEpoch();
        this.mainSub = this.remote.subscribeMain(this.sessionId, (event) => {
            this.handleIncomingMainEvent(event, capturedEpoch);
        });
    }

    /** Temporary network disconnect: closes WS subscriptions while preserving cross-tab cacheEpoch listener (P1-1). */
    disconnect(): void {
        this.mainSub?.unsubscribe();
        this.mainSub = null;
        for (const owner of this.processOwnerByTurn.values()) {
            this.disposeProcessExpandOwner(owner);
        }
        this.processOwnerByTurn.clear();
    }

    /** Permanent client teardown (also unsubscribes cross-tab cacheEpoch broadcast). */
    dispose(): void {
        this.disconnect();
        this.unsubscribeEpochBroadcast();
    }

    /** Alias for permanent teardown for backward compatibility. */
    disconnectAll(): void {
        this.dispose();
    }

    handleIncomingMainEvent(event: WsMainEvent, capturedEpoch = this.getCacheEpoch()): void {
        if (this.isEpochStale(capturedEpoch)) {
            return;
        }
        // T1: While a main snapshot reset is recovering, buffer WS events behind the barrier.
        // While in `recovery_failed` (e.g. recovery snapshot returned 503), NEVER write stale WS to L1/coverage
        // and discard without unbounded buffering until a subsequent recovery snapshot succeeds!
        if (this.mainResetState === 'recovering' && this.mainResetBarrier !== null) {
            this.mainResetBarrier.bufferedEvents.push({
                event: deepClone(event),
                capturedEpoch,
            });
            return;
        }
        if (this.mainResetState !== 'ready') {
            this.needsMainCatchUp = true;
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
            }
            return;
        }

        const row = event.row;
        const expectedNext = addDecimalSeq(this.appliedChangeCursor, 1);
        const cmp = compareDecimalSeq(row.changeSeq, expectedNext);

        this.observedHighWatermark = maxDecimalSeq(this.observedHighWatermark, row.changeSeq);
        this.mergeSessionWatermarks({
            snapshotChangeSeq: row.changeSeq,
            latestMainSeq: event.latestMainSeq,
            totalReadable: event.totalReadable,
            latestTurn: event.latestTurn,
        });

        if (cmp === 0) {
            // Exact contiguous next changeSeq: apply and advance appliedChangeCursor.
            this.upsertMainRowIntoL1(row);
            this.extendLatestCoverageIfAdjacent(row.mainSeq, row.changeSeq);
            this.appliedChangeCursor = row.changeSeq;
            this.hasInitializedMainCursor = true;
        } else if (cmp < 0) {
            // S1: Duplicate or stale out-of-order delivery (changeSeq <= appliedChangeCursor).
            // Only update if row is already cached in L1 (never resurrect a pre-reset evicted row!).
            if (this.mainRowsById.has(row.id)) {
                this.upsertMainRowIntoL1(row);
            }
        } else {
            // Out-of-order jump (`row.changeSeq > appliedChangeCursor + 1`):
            // Do NOT advance `appliedChangeCursor`! Mark catch-up needed so gap is healed via `getMainChanges`.
            this.upsertMainRowIntoL1(row);
            this.needsMainCatchUp = true;
        }

        this.syncReadingStateAfterBackgroundUpdate();
    }

    private upsertMainRowIntoL1(row: SessionMainMessageV2): void {
        const existing = this.mainRowsById.get(row.id);
        if (
            existing &&
            existing.rowRevision > row.rowRevision &&
            compareDecimalSeq(existing.changeSeq, row.changeSeq) >= 0
        ) {
            return;
        }
        this.mainRowsById.set(row.id, deepClone(row));
        // S6: Unified terminal-turn ephemeral stream closure across ALL main ingestion paths
        // (WS, HTTP latest/around/before/after, incremental changes, snapshot reset).
        if (
            row.itemType === 'turn_process' &&
            row.turnId &&
            row.turnControl &&
            isTerminalTurnStatus(row.turnControl.turnStatus)
        ) {
            this.clearTurnEphemeralSlots(row.turnId);
        }
    }

    private extendLatestCoverageIfAdjacent(mainSeq: MainSeq, snapshotChangeSeq: ChangeSeq): void {
        if (this.coverageRanges.length === 0) {
            this.coverageRanges = [
                {
                    coveredFromSeq: mainSeq,
                    coveredToSeq: mainSeq,
                    snapshotChangeSeq,
                },
            ];
            return;
        }
        const last = this.coverageRanges[this.coverageRanges.length - 1];
        if (mainSeq <= last.coveredToSeq + 1 && mainSeq >= last.coveredFromSeq) {
            this.coverageRanges = mergeCoverageRanges(this.coverageRanges, {
                coveredFromSeq: Math.min(last.coveredFromSeq, mainSeq),
                coveredToSeq: Math.max(last.coveredToSeq, mainSeq),
                snapshotChangeSeq,
            });
        }
    }

    private syncReadingStateAfterBackgroundUpdate(): void {
        const latestRow = this.getLatestCachedMainRow();
        // P1-2: Compute `v` strictly from `bottomVisibleBoundary`, NOT from top `anchorMainId`!
        this.readingState = applyBackgroundSyncToReadingState(this.readingState, {
            remoteLatestMainSeq: this.latestMainSeq,
            remoteTotalReadable: this.totalReadable,
            bottomVisibleBoundary: this.readingState.bottomVisibleBoundary,
            latestMainRow: latestRow,
        });
    }

    private getLatestCachedMainRow(): SessionMainMessageV2 | null {
        let best: SessionMainMessageV2 | null = null;
        for (const r of this.mainRowsById.values()) {
            if (!best || r.mainSeq > best.mainSeq) {
                best = r;
            }
        }
        return best;
    }

    /** Updates effective viewport bottom boundary independently of the top restore anchor (P1-2). */
    setBottomVisibleBoundary(boundary: BottomVisibleBoundary): ReadingViewState {
        this.readingState = updateBottomVisibleBoundary(this.readingState, boundary);
        return this.getReadingState();
    }

    /** Resolves and sets `bottomVisibleBoundary` at a given L2 projection index (P1-2). */
    setBottomVisibleAtProjectionIndex(
        bottomVisibleIndex: number,
        anchorSeqOverride?: MainSeq,
    ): ReadingViewState {
        const proj = this.getL2Projection(anchorSeqOverride);
        const boundary = resolveBottomVisibleBoundary(proj.items, bottomVisibleIndex);
        return this.setBottomVisibleBoundary(boundary);
    }

    // --- Page Loading, Reading Restoration & Catch-Up (INV-09, INV-10, INV-11, INV-12, INV-13) ---

    async openSession(params: {
        savedPosition: ReadingPosition | null;
        wasClearedCache?: boolean;
        isOnline?: boolean;
        pageSize?: number;
    }): Promise<ReadingViewState> {
        const capturedEpoch = this.getCacheEpoch();
        const isOnline = params.isOnline ?? true;
        const pageSize = params.pageSize ?? 50;

        this.readingState = resolveReadingPositionOnOpen({
            savedPosition: params.savedPosition,
            wasClearedCache: params.wasClearedCache ?? false,
            localCoverage: this.coverageRanges,
            localMainRows: this.getAllCachedMainRows(),
            isOnline,
            latestKnownMainSeq: this.latestMainSeq,
            totalReadable: this.totalReadable,
            windowEpoch: this.windowEpoch,
        });

        if (!isOnline) {
            return this.getReadingState();
        }

        if (!params.savedPosition || params.wasClearedCache) {
            await this.loadMainPage({ mode: 'latest', limit: pageSize }, { allowAutoExpand: true });
            if (this.isEpochStale(capturedEpoch)) return this.getReadingState();
            const latestRow = this.getLatestCachedMainRow();
            this.readingState = {
                ...this.readingState,
                mode: 'Following',
                followLatest: true,
                anchorMainId: latestRow?.id ?? null,
                anchorMainSeq: latestRow?.mainSeq ?? this.latestMainSeq,
                bottomVisibleBoundary: {
                    mainId: latestRow?.id ?? null,
                    mainSeq: latestRow?.mainSeq ?? this.latestMainSeq,
                    readableThrough: latestRow?.readableThrough ?? this.totalReadable,
                },
                unreadBelowCount: 0,
                latestKnownMainSeq: this.latestMainSeq,
                totalReadable: this.totalReadable,
            };
            return this.getReadingState();
        }

        // Fetch around saved anchor (or confirm remote watermark).
        const savedPosition = params.savedPosition;
        const page = await this.loadMainPage(
            {
                mode: 'around_seq',
                seq: savedPosition.anchorMainSeq,
                limit: pageSize,
            },
            { allowAutoExpand: false },
        );
        if (this.isEpochStale(capturedEpoch)) return this.getReadingState();

        const anchorRow =
            this.mainRowsById.get(savedPosition.anchorMainId) ??
            page.items.find((r) => r.mainSeq === savedPosition.anchorMainSeq) ??
            null;
        const latestRow = this.getLatestCachedMainRow();

        this.readingState = reconcileRestoringFrozen(this.readingState, {
            remoteLatestMainSeq: this.latestMainSeq,
            remoteTotalReadable: this.totalReadable,
            anchorReadableThrough: anchorRow?.readableThrough ?? 0,
            anchorFoundOnServer: page.anchorFound,
            latestMainRow: latestRow,
        });

        return this.getReadingState();
    }

    async loadMainPage(
        query: Omit<MainPageQuery, 'sessionId'>,
        options?: { allowAutoExpand?: boolean; forResetRecovery?: boolean },
    ): Promise<MainPageResponse> {
        const capturedEpoch = this.getCacheEpoch();
        const capturedMainSyncEpoch = this.mainSyncEpoch;
        const capturedVisitEpoch = this.expansionState.visitEpoch;

        // T1: Non-recovery page refreshes (e.g. stale `latest` refresh) MUST NOT bypass an active
        // `recovering` or `recovery_failed` reset barrier!
        if (this.mainResetState !== 'ready' && !options?.forResetRecovery) {
            this.needsMainCatchUp = true;
            return this.remote.getMainPage({
                sessionId: this.sessionId,
                ...query,
            });
        }

        const response = await this.remote.getMainPage({
            sessionId: this.sessionId,
            ...query,
        });

        // INV-12, S1 & T1: Discard result if Clear Cache incremented `cacheEpoch`, a snapshot reset
        // incremented `mainSyncEpoch`, or the client is blocked in `recovering`/`recovery_failed`!
        if (
            this.isEpochStale(capturedEpoch) ||
            capturedMainSyncEpoch !== this.mainSyncEpoch ||
            (this.mainResetState !== 'ready' && !options?.forResetRecovery)
        ) {
            return response;
        }

        // R1: Re-evaluate cold bootstrap eligibility AT COMMIT TIME (after await, BEFORE upserting rows)
        // so concurrent cold requests racing out-of-order can NEVER regress `appliedChangeCursor`!
        const isColdBootstrapAtCommit =
            !this.hasInitializedMainCursor && this.mainRowsById.size === 0;

        for (const row of response.items) {
            this.upsertMainRowIntoL1(row);
        }

        if (response.coveredFromSeq > 0 && response.coveredToSeq >= response.coveredFromSeq) {
            this.coverageRanges = mergeCoverageRanges(this.coverageRanges, {
                coveredFromSeq: response.coveredFromSeq,
                coveredToSeq: response.coveredToSeq,
                snapshotChangeSeq: response.snapshotChangeSeq,
            });
        }

        // P0-3: Monotonic watermark merge (delayed older HTTP response never regresses watermarks).
        this.mergeSessionWatermarks({
            snapshotChangeSeq: response.snapshotChangeSeq,
            latestMainSeq: response.latestMainSeq,
            totalReadable: response.totalReadable,
            latestTurn: response.latestTurn,
        });
        this.observedHighWatermark = maxDecimalSeq(
            this.observedHighWatermark,
            response.snapshotChangeSeq,
        );

        // P0-3 & R1: Page fetches prove freshness ONLY for the fetched page range!
        // Initialize global `appliedChangeCursor` ONLY when cache is STILL uninitialized & empty at commit time;
        // NEVER regress cursor on a late older cold response, and NEVER advance cursor on a partial `latest` refresh!
        if (isColdBootstrapAtCommit) {
            this.appliedChangeCursor = response.snapshotChangeSeq;
            this.hasInitializedMainCursor = true;
        } else if (compareDecimalSeq(response.snapshotChangeSeq, this.appliedChangeCursor) > 0) {
            this.needsMainCatchUp = true;
        }

        if (query.mode === 'around_seq') {
            this.windowEpoch += 1;
        }

        // P1-3: Only confirmed `latest` page initialization may trigger auto-expand (never before/after/around!),
        // and strictly bound to `capturedVisitEpoch`.
        const shouldAutoExpand =
            query.mode === 'latest' &&
            options?.allowAutoExpand !== false &&
            this.expansionState.visitEpoch === capturedVisitEpoch;

        if (shouldAutoExpand && this.latestTurn) {
            this.expansionState = reduceExpansionState(this.expansionState, {
                type: 'latest_turn_observed',
                latestTurn: this.latestTurn,
            });
            await this.syncProcessSubscriptionsToExpansionState(capturedEpoch, capturedVisitEpoch);
        }

        return response;
    }

    async catchUpMainChanges(limit = 100): Promise<{
        appliedCount: number;
        requiresSnapshotReset: boolean;
    }> {
        const capturedEpoch = this.getCacheEpoch();
        let appliedCount = 0;
        let requiresSnapshotReset = false;

        while (true) {
            const capturedMainSyncEpoch = this.mainSyncEpoch;
            const requestAfterChangeSeq = this.appliedChangeCursor;
            const retryAfterRecoveryFailure = this.mainResetState === 'recovery_failed';

            let response: MainChangesResponse | null = null;
            if (!retryAfterRecoveryFailure) {
                response = await this.remote.getMainChanges({
                    sessionId: this.sessionId,
                    afterChangeSeq: requestAfterChangeSeq,
                    limit,
                });

                // INV-12 & S1: Discard stale catch-up if cacheEpoch or mainSyncEpoch changed in flight.
                if (
                    this.isEpochStale(capturedEpoch) ||
                    capturedMainSyncEpoch !== this.mainSyncEpoch
                ) {
                    return { appliedCount, requiresSnapshotReset: false };
                }
            }

            if (retryAfterRecoveryFailure || response?.requiresSnapshotReset) {
                // S2: If another concurrent catch-up / WS already moved cursor past requestAfterChangeSeq
                // while in normal state, re-check from the current cursor instead of a spurious reset.
                if (!retryAfterRecoveryFailure && this.appliedChangeCursor !== requestAfterChangeSeq) {
                    if (
                        compareDecimalSeq(this.appliedChangeCursor, this.observedHighWatermark) >= 0 &&
                        !this.needsMainCatchUp
                    ) {
                        break;
                    }
                    continue;
                }

                requiresSnapshotReset = true;
                // S1, R2 & T1: Bump `mainSyncEpoch` and set `mainResetState = 'recovering'` + barrier BEFORE
                // evicting stale L1 rows & coverage. If recovery snapshot fails (e.g. 503), transition to
                // `'recovery_failed'` (NEVER `'ready'`), drop buffer, and keep stale WS blocked until retry succeeds!
                this.mainSyncEpoch += 1;
                const resetSyncEpoch = this.mainSyncEpoch;
                const barrier = {
                    syncEpoch: resetSyncEpoch,
                    bufferedEvents: [] as Array<{ event: WsMainEvent; capturedEpoch: CacheEpoch }>,
                };
                this.mainResetState = 'recovering';
                this.mainResetBarrier = barrier;

                const anchorSeq = this.readingState.anchorMainSeq;
                this.mainRowsById.clear();
                this.coverageRanges = [];
                this.hasInitializedMainCursor = false;
                for (const key of [...this.persistedDecryptCache.keys()]) {
                    if (key.includes(`:${this.sessionId}:main:`)) {
                        this.persistedDecryptCache.delete(key);
                    }
                }

                let reloaded: MainPageResponse;
                try {
                    reloaded =
                        this.readingState.mode !== 'Following' && anchorSeq > 0
                            ? await this.loadMainPage(
                                  {
                                      mode: 'around_seq',
                                      seq: anchorSeq,
                                      limit: Math.min(this.l2MaxRows, 50),
                                  },
                                  { allowAutoExpand: false, forResetRecovery: true },
                              )
                            : await this.loadMainPage(
                                  {
                                      mode: 'latest',
                                      limit: Math.min(this.l2MaxRows, 50),
                                  },
                                  { allowAutoExpand: false, forResetRecovery: true },
                              );
                } catch (err) {
                    if (
                        !this.isEpochStale(capturedEpoch) &&
                        this.mainSyncEpoch === resetSyncEpoch
                    ) {
                        this.mainResetState = 'recovery_failed';
                        if (this.mainResetBarrier === barrier) {
                            this.mainResetBarrier = null;
                        }
                        this.needsMainCatchUp = true;
                    }
                    throw err;
                }

                if (
                    this.isEpochStale(capturedEpoch) ||
                    this.mainSyncEpoch !== resetSyncEpoch
                ) {
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }

                // Atomically commit recovery snapshot & lift barrier to 'ready' ONLY on success!
                this.appliedChangeCursor = reloaded.snapshotChangeSeq;
                this.hasInitializedMainCursor = true;
                this.observedHighWatermark = maxDecimalSeq(
                    this.observedHighWatermark,
                    reloaded.snapshotChangeSeq,
                );
                this.needsMainCatchUp =
                    compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) > 0;
                this.mainResetState = 'ready';
                if (this.mainResetBarrier === barrier) {
                    this.mainResetBarrier = null;
                }

                // T1: Drain mid-reset buffered WS events AFTER fresh snapshot is atomically installed.
                // Strictly DROP all events with changeSeq <= snapshotChangeSeq; replay only strictly newer ones!
                for (const buffered of barrier.bufferedEvents) {
                    if (
                        this.isEpochStale(buffered.capturedEpoch) ||
                        this.mainSyncEpoch !== resetSyncEpoch
                    ) {
                        break;
                    }
                    if (buffered.event.kind === 'subscribe_ack') {
                        if (
                            compareDecimalSeq(
                                buffered.event.ackChangeSeq,
                                reloaded.snapshotChangeSeq,
                            ) <= 0
                        ) {
                            continue;
                        }
                    } else if (
                        compareDecimalSeq(
                            buffered.event.row.changeSeq,
                            reloaded.snapshotChangeSeq,
                        ) <= 0
                    ) {
                        continue;
                    }
                    this.handleIncomingMainEvent(buffered.event, buffered.capturedEpoch);
                }
                break;
            }

            if (!response) break;

            // S2: Commit-time cursor guard! If concurrent catch-up or WS already advanced `appliedChangeCursor`
            // to or past `response.nextChangeSeq`, discard this stale out-of-order response completely —
            // NEVER regress `appliedChangeCursor` or re-apply outdated rows!
            if (
                this.appliedChangeCursor !== requestAfterChangeSeq &&
                compareDecimalSeq(response.nextChangeSeq, this.appliedChangeCursor) <= 0
            ) {
                break;
            }

            const commitCursorBefore = this.appliedChangeCursor;
            for (const row of response.changes) {
                if (compareDecimalSeq(row.changeSeq, commitCursorBefore) <= 0) {
                    continue;
                }
                this.upsertMainRowIntoL1(row);
                this.extendLatestCoverageIfAdjacent(row.mainSeq, response.snapshotChangeSeq);
                appliedCount += 1;
            }

            this.appliedChangeCursor = maxDecimalSeq(
                this.appliedChangeCursor,
                response.nextChangeSeq,
            );
            this.hasInitializedMainCursor = true;
            this.observedHighWatermark = maxDecimalSeq(
                this.observedHighWatermark,
                response.snapshotChangeSeq,
            );
            this.mergeSessionWatermarks({
                snapshotChangeSeq: response.snapshotChangeSeq,
                latestMainSeq: response.latestMainSeq,
                totalReadable: response.totalReadable,
                latestTurn: response.latestTurn,
            });

            if (!response.hasMore) {
                this.needsMainCatchUp =
                    compareDecimalSeq(this.observedHighWatermark, this.appliedChangeCursor) > 0;
                break;
            }
        }

        this.syncReadingStateAfterBackgroundUpdate();
        return { appliedCount, requiresSnapshotReset };
    }

    // --- Expansion & On-Demand `v4:process` Subscription (INV-08 / P0-3 / P1-3) ---

    async expandTurn(turnId: string, processPageLimit = 200): Promise<void> {
        const capturedEpoch = this.getCacheEpoch();
        const capturedVisitEpoch = this.expansionState.visitEpoch;
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'manual_toggle',
            turnId,
            expanded: true,
        });
        await this.ensureProcessSubscriptionAndSnapshot(
            turnId,
            capturedEpoch,
            capturedVisitEpoch,
            processPageLimit,
        );
    }

    collapseTurn(turnId: string): void {
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'manual_toggle',
            turnId,
            expanded: false,
        });
        this.unsubscribeTurnProcess(turnId);
    }

    onUserSentMessage(): void {
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'user_sent_message',
        });
        this.pruneUnexpandedProcessSubscriptions();
    }

    onSessionLifecycle(
        event: 'navigate_away' | 'file_preview' | 'approval_modal' | 'app_background',
    ): void {
        this.expansionState = reduceExpansionState(this.expansionState, {
            type: 'session_lifecycle',
            event,
        });
        this.pruneUnexpandedProcessSubscriptions();
    }

    private async syncProcessSubscriptionsToExpansionState(
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
    ): Promise<void> {
        this.pruneUnexpandedProcessSubscriptions();
        const expanded = getEffectiveExpandedTurnIds(this.expansionState);
        for (const turnId of expanded) {
            const owner = this.processOwnerByTurn.get(turnId);
            if (!owner || owner.state !== 'ready' || owner.sub === null) {
                await this.ensureProcessSubscriptionAndSnapshot(
                    turnId,
                    capturedEpoch,
                    capturedVisitEpoch,
                    200,
                );
            }
        }
    }

    private pruneUnexpandedProcessSubscriptions(): void {
        const expanded = getEffectiveExpandedTurnIds(this.expansionState);
        for (const turnId of [...this.processOwnerByTurn.keys()]) {
            if (!expanded.has(turnId)) {
                this.unsubscribeTurnProcess(turnId);
            }
        }
    }

    /** T2: Disposes ONLY resources owned by `owner` — NEVER mutates a newer generation's state or buffer! */
    private disposeProcessExpandOwner(owner: {
        sub: ChatV2Subscription | null;
        buffer: WsProcessEvent[] | null;
        resolveAck: (() => void) | null;
        inFlightPromise: Promise<void> | null;
    }): void {
        if (owner.sub) {
            owner.sub.unsubscribe();
            owner.sub = null;
        }
        owner.buffer = null;
        if (owner.resolveAck) {
            const fn = owner.resolveAck;
            owner.resolveAck = null;
            fn();
        }
        owner.inFlightPromise = null;
    }

    private unsubscribeTurnProcess(turnId: string): void {
        // Bump expandGeneration so any in-flight snapshot/ACK for this turn is invalidated.
        this.expandGenerationByTurn.set(turnId, (this.expandGenerationByTurn.get(turnId) ?? 0) + 1);
        const owner = this.processOwnerByTurn.get(turnId);
        this.processOwnerByTurn.delete(turnId);
        if (owner) {
            this.disposeProcessExpandOwner(owner);
        }
    }

    /**
     * Three-step expand protocol with:
     * - R4, S3 & T2: Every expand generation encapsulates its own `{ generation, sub, buffer, resolveAck, state, inFlightPromise }`
     *   owner object. ONLY `ready` allows idempotent fast-return; stale generation catch/finally ONLY cleans up
     *   its own resources and NEVER mutates a newer generation's `state`, `buffer`, or `sub`!
     * - P0-3: Explicit async `subscribe_ack` barrier before `getProcessPage`.
     * - R3 & S1: Symmetric coverage/freshness & `processSyncEpochByTurn` guard on collapse/re-expand/reset.
     */
    private async ensureProcessSubscriptionAndSnapshot(
        turnId: string,
        capturedEpoch: CacheEpoch,
        capturedVisitEpoch: number,
        limit: number,
    ): Promise<void> {
        if (this.isEpochStale(capturedEpoch)) return;
        if (this.expansionState.visitEpoch !== capturedVisitEpoch) return;
        if (!getEffectiveExpandedTurnIds(this.expansionState).has(turnId)) return;

        const existingOwner = this.processOwnerByTurn.get(turnId);
        // R4: Coalesce concurrent in-flight expand belonging to the active generation owner.
        if (existingOwner?.inFlightPromise) {
            return existingOwner.inFlightPromise;
        }

        // R4 & S3: Fast-return ONLY when the current owner is fully initialized (`ready`) with a live sub!
        if (existingOwner && existingOwner.state === 'ready' && existingOwner.sub !== null) {
            if (this.needsProcessCatchUpByTurn.has(turnId)) {
                await this.catchUpProcessChanges(turnId, limit);
            }
            return;
        }

        // Clean up any leftover non-ready owner (e.g. previous `failed` generation) before creating a new owner.
        if (existingOwner) {
            this.unsubscribeTurnProcess(turnId);
        }

        const generation = (this.expandGenerationByTurn.get(turnId) ?? 0) + 1;
        this.expandGenerationByTurn.set(turnId, generation);

        const owner: {
            readonly turnId: string;
            readonly generation: number;
            readonly capturedEpoch: CacheEpoch;
            readonly capturedVisitEpoch: number;
            state: Exclude<ProcessSubscriptionState, 'idle'>;
            sub: ChatV2Subscription | null;
            buffer: WsProcessEvent[] | null;
            resolveAck: (() => void) | null;
            inFlightPromise: Promise<void> | null;
        } = {
            turnId,
            generation,
            capturedEpoch,
            capturedVisitEpoch,
            state: 'subscribing',
            sub: null,
            buffer: [],
            resolveAck: null,
            inFlightPromise: null,
        };
        this.processOwnerByTurn.set(turnId, owner);

        const isCurrentOwner = (): boolean =>
            this.processOwnerByTurn.get(turnId) === owner &&
            !this.isEpochStale(capturedEpoch) &&
            this.expansionState.visitEpoch === capturedVisitEpoch &&
            getEffectiveExpandedTurnIds(this.expansionState).has(turnId);

        const work = (async () => {
            let ackResolved = false;
            try {
                // Step 1: Subscribe and explicitly wait for `subscribe_ack` barrier.
                const ackPromise = new Promise<void>((resolve) => {
                    owner.resolveAck = () => {
                        if (!ackResolved) {
                            ackResolved = true;
                            owner.resolveAck = null;
                            resolve();
                        }
                    };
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
                        owner.resolveAck?.();
                        return;
                    }

                    if (owner.buffer !== null) {
                        owner.buffer.push(event);
                    } else {
                        this.applyProcessWsEvent(event, capturedEpoch);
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

                // Step 2: Fetch process barrier snapshot after ACK.
                owner.state = 'snapshot_loading';
                const capturedProcessSyncEpoch = this.getProcessSyncEpoch(turnId);
                const page = await this.remote.getProcessPage({
                    sessionId: this.sessionId,
                    turnId,
                    mode: 'latest',
                    limit,
                });

                if (
                    !isCurrentOwner() ||
                    this.getProcessSyncEpoch(turnId) !== capturedProcessSyncEpoch
                ) {
                    this.disposeProcessExpandOwner(owner);
                    if (this.processOwnerByTurn.get(turnId) === owner) {
                        this.processOwnerByTurn.delete(turnId);
                    }
                    return;
                }

                // R3: Check whether older cached process rows exist outside this fetched tail slice!
                let map = this.processByTurn.get(turnId);
                const hadExistingCache = Boolean(
                    this.processHasInitializedCursorByTurn.has(turnId) && map && map.size > 0,
                );
                let minCachedSeq = Number.POSITIVE_INFINITY;
                if (map) {
                    for (const existing of map.values()) {
                        if (existing.processSeq < minCachedSeq) {
                            minCachedSeq = existing.processSeq;
                        }
                    }
                } else {
                    map = new Map();
                    this.processByTurn.set(turnId, map);
                }

                for (const row of page.items) {
                    this.upsertProcessRowIntoL1(turnId, row);
                }
                this.processPlacementsByTurn.set(turnId, page.placements);
                this.processObservedWatermarkByTurn.set(
                    turnId,
                    maxDecimalSeq(
                        this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                        page.snapshotProcessChangeSeq,
                    ),
                );

                const pageCoversAllPreviouslyCached =
                    !hadExistingCache ||
                    (page.coveredFromProcessSeq > 0 && page.coveredFromProcessSeq <= minCachedSeq);

                const prevApplied = this.processAppliedCursorByTurn.get(turnId) ?? '0';
                if (pageCoversAllPreviouslyCached) {
                    // T2: Monotonic cursor commit — snapshot NEVER regresses an already-advanced cursor!
                    const nextApplied = maxDecimalSeq(prevApplied, page.snapshotProcessChangeSeq);
                    this.processAppliedCursorByTurn.set(turnId, nextApplied);
                    this.processHasInitializedCursorByTurn.add(turnId);
                    if (
                        page.coveredFromProcessSeq > 0 &&
                        page.coveredToProcessSeq >= page.coveredFromProcessSeq
                    ) {
                        this.processCoverageByTurn.set(turnId, [
                            {
                                coveredFromProcessSeq: page.coveredFromProcessSeq,
                                coveredToProcessSeq: page.coveredToProcessSeq,
                                snapshotProcessChangeSeq: nextApplied,
                            },
                        ]);
                    }
                } else {
                    // R3: Tail-only re-expand did NOT re-verify older cached process rows (e.g. processSeq=1)!
                    // Do NOT advance `processAppliedCursor` to `page.snapshotProcessChangeSeq`; trigger real catch-up!
                    if (compareDecimalSeq(page.snapshotProcessChangeSeq, prevApplied) > 0) {
                        this.needsProcessCatchUpByTurn.add(turnId);
                    }
                }

                // Step 3: Drain ONLY this owner's buffered events after snapshot commit.
                const buffered = owner.buffer ?? [];
                owner.buffer = null;
                if (
                    isCurrentOwner() &&
                    this.getProcessSyncEpoch(turnId) === capturedProcessSyncEpoch
                ) {
                    for (const event of buffered) {
                        this.applyProcessWsEvent(event, capturedEpoch);
                    }
                }

                // If tail-only re-expand or buffered events revealed unverified/gapped changes, heal via `getProcessChanges()`.
                if (isCurrentOwner() && this.needsProcessCatchUpByTurn.has(turnId)) {
                    await this.catchUpProcessChanges(turnId, limit);
                }

                if (isCurrentOwner()) {
                    owner.state = 'ready';
                } else {
                    this.disposeProcessExpandOwner(owner);
                }
            } catch (err) {
                // T2: Strictly isolated cleanup! Always dispose ONLY this owner's own resources,
                // and NEVER mutate `state` / `buffer` / `sub` if a newer generation has taken ownership!
                this.disposeProcessExpandOwner(owner);
                if (
                    this.processOwnerByTurn.get(turnId) === owner &&
                    !this.isEpochStale(capturedEpoch)
                ) {
                    owner.state = 'failed';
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

    /** Public/internal process WS handler enforcing dual-cursor gap detection (P0-3). */
    handleIncomingProcessEvent(
        event: WsProcessEvent,
        capturedEpoch = this.getCacheEpoch(),
    ): void {
        this.applyProcessWsEvent(event, capturedEpoch);
    }

    private applyProcessWsEvent(
        event: WsProcessEvent,
        capturedEpoch = this.getCacheEpoch(),
    ): void {
        if (this.isEpochStale(capturedEpoch)) return;
        // T1: Symmetric process reset recovery barrier — buffer during `recovering`,
        // strictly drop without L1/coverage writes during `recovery_failed`!
        const resetState = this.processResetStateByTurn.get(event.turnId) ?? 'ready';
        if (resetState === 'recovering') {
            const resetBarrier = this.processResetBarrierByTurn.get(event.turnId);
            if (resetBarrier) {
                resetBarrier.bufferedEvents.push({
                    event: deepClone(event),
                    capturedEpoch,
                });
            }
            return;
        }
        if (resetState !== 'ready') {
            this.needsProcessCatchUpByTurn.add(event.turnId);
            return;
        }
        if (event.kind === 'subscribe_ack') {
            this.processObservedWatermarkByTurn.set(
                event.turnId,
                maxDecimalSeq(
                    this.processObservedWatermarkByTurn.get(event.turnId) ?? '0',
                    event.ackProcessChangeSeq,
                ),
            );
            const applied = this.processAppliedCursorByTurn.get(event.turnId) ?? '0';
            if (compareDecimalSeq(event.ackProcessChangeSeq, applied) > 0) {
                this.needsProcessCatchUpByTurn.add(event.turnId);
            }
            return;
        }
        if (event.kind === 'stream_delta') {
            this.applyEphemeralStreamDelta(event.delta);
            return;
        }

        const turnId = event.turnId;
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

        if (cmp === 0) {
            // Exact contiguous next process changeSeq: apply and advance applied cursor.
            this.upsertProcessRowIntoL1(turnId, event.row);
            this.processAppliedCursorByTurn.set(turnId, event.row.changeSeq);
        } else if (cmp < 0) {
            // S1: Duplicate / older delivery (changeSeq <= applied): only update if already cached in L1
            // so a delayed pre-reset process WS frame NEVER resurrects an evicted process row!
            if (this.processByTurn.get(turnId)?.has(event.row.id)) {
                this.upsertProcessRowIntoL1(turnId, event.row);
            }
        } else {
            // P0-3: Process changeSeq gap detected! NEVER jump applied cursor across the hole!
            this.upsertProcessRowIntoL1(turnId, event.row);
            this.needsProcessCatchUpByTurn.add(turnId);
        }
    }

    /** Real incremental process gap healing via `getProcessChanges()` (P0-3 / R3 / S1 / S2). */
    async catchUpProcessChanges(
        turnId: string,
        limit = 200,
    ): Promise<{ appliedCount: number; requiresSnapshotReset: boolean }> {
        const capturedEpoch = this.getCacheEpoch();
        let appliedCount = 0;
        let requiresSnapshotReset = false;

        while (true) {
            const capturedProcessSyncEpoch = this.getProcessSyncEpoch(turnId);
            const requestAfterChangeSeq = this.processAppliedCursorByTurn.get(turnId) ?? '0';
            const retryAfterRecoveryFailure =
                (this.processResetStateByTurn.get(turnId) ?? 'ready') === 'recovery_failed';

            let response: ProcessChangesResponse | null = null;
            if (!retryAfterRecoveryFailure) {
                response = await this.remote.getProcessChanges({
                    sessionId: this.sessionId,
                    turnId,
                    afterChangeSeq: requestAfterChangeSeq,
                    limit,
                });

                // INV-12 & S1: Discard stale catch-up if cacheEpoch or processSyncEpoch changed in flight.
                if (
                    this.isEpochStale(capturedEpoch) ||
                    this.getProcessSyncEpoch(turnId) !== capturedProcessSyncEpoch
                ) {
                    return { appliedCount, requiresSnapshotReset: false };
                }
            }

            if (retryAfterRecoveryFailure || response?.requiresSnapshotReset) {
                const currentApplied = this.processAppliedCursorByTurn.get(turnId) ?? '0';
                if (!retryAfterRecoveryFailure && currentApplied !== requestAfterChangeSeq) {
                    const currentObserved = this.processObservedWatermarkByTurn.get(turnId) ?? '0';
                    if (
                        compareDecimalSeq(currentApplied, currentObserved) >= 0 &&
                        !this.needsProcessCatchUpByTurn.has(turnId)
                    ) {
                        break;
                    }
                    continue;
                }

                requiresSnapshotReset = true;
                // S1, R3 & T1: Bump per-turn `processSyncEpoch` and set `recovering` + barrier BEFORE
                // evicting stale process rows & coverage. On failure (e.g. 503), transition to `'recovery_failed'`
                // (NEVER `'ready'`), drop buffer, keep needsProcessCatchUp set, and block stale WS until retry succeeds!
                const resetSyncEpoch = this.bumpProcessSyncEpoch(turnId);
                const barrier = {
                    syncEpoch: resetSyncEpoch,
                    bufferedEvents: [] as Array<{
                        event: WsProcessEvent;
                        capturedEpoch: CacheEpoch;
                    }>,
                };
                this.processResetStateByTurn.set(turnId, 'recovering');
                this.processResetBarrierByTurn.set(turnId, barrier);

                this.processByTurn.delete(turnId);
                this.processCoverageByTurn.delete(turnId);
                for (const key of [...this.persistedDecryptCache.keys()]) {
                    if (key.includes(`:${this.sessionId}:process:`)) {
                        this.persistedDecryptCache.delete(key);
                    }
                }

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
                        !this.isEpochStale(capturedEpoch) &&
                        this.getProcessSyncEpoch(turnId) === resetSyncEpoch
                    ) {
                        this.processResetStateByTurn.set(turnId, 'recovery_failed');
                        if (this.processResetBarrierByTurn.get(turnId) === barrier) {
                            this.processResetBarrierByTurn.delete(turnId);
                        }
                        this.needsProcessCatchUpByTurn.add(turnId);
                    }
                    throw err;
                }

                if (
                    this.isEpochStale(capturedEpoch) ||
                    this.getProcessSyncEpoch(turnId) !== resetSyncEpoch
                ) {
                    return { appliedCount: 0, requiresSnapshotReset: true };
                }

                for (const row of page.items) {
                    this.upsertProcessRowIntoL1(turnId, row);
                }
                this.processPlacementsByTurn.set(turnId, page.placements);
                if (
                    page.coveredFromProcessSeq > 0 &&
                    page.coveredToProcessSeq >= page.coveredFromProcessSeq
                ) {
                    this.processCoverageByTurn.set(turnId, [
                        {
                            coveredFromProcessSeq: page.coveredFromProcessSeq,
                            coveredToProcessSeq: page.coveredToProcessSeq,
                            snapshotProcessChangeSeq: page.snapshotProcessChangeSeq,
                        },
                    ]);
                }
                this.processAppliedCursorByTurn.set(turnId, page.snapshotProcessChangeSeq);
                this.processHasInitializedCursorByTurn.add(turnId);
                const nextObserved = maxDecimalSeq(
                    this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                    page.snapshotProcessChangeSeq,
                );
                this.processObservedWatermarkByTurn.set(turnId, nextObserved);
                if (compareDecimalSeq(nextObserved, page.snapshotProcessChangeSeq) <= 0) {
                    this.needsProcessCatchUpByTurn.delete(turnId);
                }
                this.processResetStateByTurn.set(turnId, 'ready');
                if (this.processResetBarrierByTurn.get(turnId) === barrier) {
                    this.processResetBarrierByTurn.delete(turnId);
                }

                // T1: Drain mid-reset buffered process WS events AFTER fresh snapshot installs;
                // DROP all events <= snapshotProcessChangeSeq, replay only strictly newer ones!
                for (const buffered of barrier.bufferedEvents) {
                    if (
                        this.isEpochStale(buffered.capturedEpoch) ||
                        this.getProcessSyncEpoch(turnId) !== resetSyncEpoch
                    ) {
                        break;
                    }
                    if (buffered.event.kind === 'subscribe_ack') {
                        if (
                            compareDecimalSeq(
                                buffered.event.ackProcessChangeSeq,
                                page.snapshotProcessChangeSeq,
                            ) <= 0
                        ) {
                            continue;
                        }
                    } else if (buffered.event.kind === 'row_upsert') {
                        if (
                            compareDecimalSeq(
                                buffered.event.row.changeSeq,
                                page.snapshotProcessChangeSeq,
                            ) <= 0
                        ) {
                            continue;
                        }
                    }
                    this.applyProcessWsEvent(buffered.event, buffered.capturedEpoch);
                }
                break;
            }

            if (!response) break;

            // S2: Commit-time cursor guard for process catch-up (prevents out-of-order regression).
            const commitCursorBefore = this.processAppliedCursorByTurn.get(turnId) ?? '0';
            if (
                commitCursorBefore !== requestAfterChangeSeq &&
                compareDecimalSeq(response.nextProcessChangeSeq, commitCursorBefore) <= 0
            ) {
                break;
            }

            for (const row of response.changes) {
                if (compareDecimalSeq(row.changeSeq, commitCursorBefore) <= 0) {
                    continue;
                }
                this.upsertProcessRowIntoL1(turnId, row);
                appliedCount += 1;
            }

            const nextApplied = maxDecimalSeq(commitCursorBefore, response.nextProcessChangeSeq);
            this.processAppliedCursorByTurn.set(turnId, nextApplied);
            const nextObserved = maxDecimalSeq(
                this.processObservedWatermarkByTurn.get(turnId) ?? '0',
                response.snapshotProcessChangeSeq,
            );
            this.processObservedWatermarkByTurn.set(turnId, nextObserved);
            if (response.placements.length > 0) {
                this.processPlacementsByTurn.set(turnId, response.placements);
            }

            if (!response.hasMore) {
                if (compareDecimalSeq(nextObserved, nextApplied) <= 0) {
                    this.needsProcessCatchUpByTurn.delete(turnId);
                }
                break;
            }
        }

        return { appliedCount, requiresSnapshotReset };
    }

    private upsertProcessRowIntoL1(turnId: string, row: SessionProcessMessageV2): void {
        let map = this.processByTurn.get(turnId);
        if (!map) {
            map = new Map();
            this.processByTurn.set(turnId, map);
        }
        const existing = map.get(row.id);
        if (
            existing &&
            existing.rowRevision > row.rowRevision &&
            compareDecimalSeq(existing.changeSeq, row.changeSeq) >= 0
        ) {
            return;
        }
        map.set(row.id, deepClone(row));
    }

    // --- L2 Contiguous Window Projection & Scroll Reading Helpers ---

    getL2Projection(anchorSeqOverride?: MainSeq): ProjectTimelineResult & {
        l2WindowBounds: { fromSeq: MainSeqWatermark; toSeq: MainSeqWatermark };
        hasMoreNewerMain: boolean;
    } {
        const allMain = this.getAllCachedMainRows();
        const anchorSeq =
            anchorSeqOverride ??
            (this.readingState.anchorMainSeq > 0
                ? this.readingState.anchorMainSeq
                : allMain[allMain.length - 1]?.mainSeq ?? 1);

        const window = selectContiguousL2MainWindow({
            allMainRows: allMain,
            coverageRanges: this.coverageRanges,
            anchorSeq,
            maxRows: this.l2MaxRows,
        });

        const hasMoreNewerMain = window.toSeq > 0 && window.toSeq < this.latestMainSeq;
        const hasMoreOlderMain = window.fromSeq > 1;

        const processByTurnData = new Map<string, TurnProcessWindowData>();
        for (const [turnId, rowMap] of this.processByTurn.entries()) {
            processByTurnData.set(turnId, {
                rows: [...rowMap.values()],
                placements: this.processPlacementsByTurn.get(turnId),
            });
        }

        const projected = projectTimeline({
            sessionId: this.sessionId,
            mainRows: window.rows,
            expandedTurnIds: getEffectiveExpandedTurnIds(this.expansionState),
            processByTurn: processByTurnData,
            hasMoreNewerMain,
            hasMoreOlderMain,
            knownMainIdsInL1: new Set(this.mainRowsById.keys()),
            l2CoverageRange: window.coverageRange,
        });

        return {
            ...projected,
            l2WindowBounds: {
                fromSeq: window.fromSeq,
                toSeq: window.toSeq,
            },
            hasMoreNewerMain,
        };
    }

    /** Computes `v` at a given bottom-visible index of the current L2 projection (P1-2). */
    computeUnreadBelowAtProjectionIndex(
        bottomVisibleIndex: number,
        anchorSeqOverride?: MainSeq,
    ): number {
        const proj = this.getL2Projection(anchorSeqOverride);
        const readableThrough = resolveBottomVisibleReadableThrough(
            proj.items,
            bottomVisibleIndex,
        );
        return Math.max(0, this.totalReadable - readableThrough);
    }
}
