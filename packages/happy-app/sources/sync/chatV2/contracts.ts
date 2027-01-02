/**
 * Happy Next v2 Message List & Dual-Stream Protocol Contracts (Rev 2.1, Phase 0A Freeze)
 *
 * Pure TypeScript + Zod schemas with zero React Native / Expo / app-runtime dependencies,
 * designed to migrate cleanly into `packages/happy-wire` in Phase 4.
 *
 * Note: Intentionally excludes unverified native view props (deferred to Phase 0B Spike).
 */

import { z } from 'zod';

// ============================================================================
// 1. Sequence, Version, and Epoch Dimensions (Four-Dimensional Separation)
// ============================================================================

/** Non-negative BigInt encoded strictly as canonical base-10 decimal string (no leading zeros except "0"). */
export const decimalBigIntStringSchema = z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/, 'Must be a canonical non-negative base-10 integer string');
export type DecimalBigIntString = z.infer<typeof decimalBigIntStringSchema>;

/** Authoritative main-stream display ordering sequence (assigned on creation, immutable, >= 1). */
export const mainSeqSchema = z.number().int().positive();
export type MainSeq = z.infer<typeof mainSeqSchema>;

/** Watermark / boundary mainSeq value (0 means empty / before first main item). */
export const mainSeqWatermarkSchema = z.number().int().nonnegative();
export type MainSeqWatermark = z.infer<typeof mainSeqWatermarkSchema>;

/** Authoritative per-turn process ordering sequence (assigned on creation in (sessionId, turnId), immutable, >= 1). */
export const processSeqSchema = z.number().int().positive();
export type ProcessSeq = z.infer<typeof processSeqSchema>;

/** Watermark / boundary processSeq value (0 means no process rows yet). */
export const processSeqWatermarkSchema = z.number().int().nonnegative();
export type ProcessSeqWatermark = z.infer<typeof processSeqWatermarkSchema>;

/** Per-row persisted content revision (strictly +1 on each visible content mutation, >= 1). */
export const rowRevisionSchema = z.number().int().positive();
export type RowRevision = z.infer<typeof rowRevisionSchema>;

/** Commit-ordered change cursor (session-level for main, turn-level for process), BigInt decimal string. */
export const changeSeqSchema = decimalBigIntStringSchema;
export type ChangeSeq = DecimalBigIntString;

/** Monotonic producer fencing epoch (>= 1). */
export const producerEpochSchema = z.number().int().positive();
export type ProducerEpoch = z.infer<typeof producerEpochSchema>;

/** Monotonic card/permission decision version (>= 0). */
export const decisionVersionSchema = z.number().int().nonnegative();
export type DecisionVersion = z.infer<typeof decisionVersionSchema>;

/** Persistent account-scoped cache generation epoch (>= 0). */
export const cacheEpochSchema = z.number().int().nonnegative();
export type CacheEpoch = z.infer<typeof cacheEpochSchema>;

/** L2 window jump epoch (>= 0). */
export const windowEpochSchema = z.number().int().nonnegative();
export type WindowEpoch = z.infer<typeof windowEpochSchema>;

/** Session visit epoch for expansion lifecycle (>= 0). */
export const visitEpochSchema = z.number().int().nonnegative();
export type VisitEpoch = z.infer<typeof visitEpochSchema>;

/** Compare two canonical DecimalBigIntString values: -1 if a < b, 0 if a === b, 1 if a > b. */
export function compareDecimalSeq(a: DecimalBigIntString, b: DecimalBigIntString): -1 | 0 | 1 {
    if (a === b) return 0;
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : 1;
}

export function maxDecimalSeq(a: DecimalBigIntString, b: DecimalBigIntString): DecimalBigIntString {
    return compareDecimalSeq(a, b) >= 0 ? a : b;
}

export function addDecimalSeq(a: DecimalBigIntString, delta: number | bigint): DecimalBigIntString {
    const next = BigInt(a) + BigInt(delta);
    if (next < 0n) {
        throw new RangeError(`DecimalBigIntString cannot be negative: ${a} + ${delta}`);
    }
    return next.toString(10);
}

// ============================================================================
// 2. Ephemeral Streaming Triplet (Decoupled from Persisted rowRevision)
// ============================================================================

export const streamTripletSchema = z
    .object({
        streamEpoch: z.number().int().positive(),
        deltaSeq: z.number().int().nonnegative(),
        snapshotThroughDeltaSeq: z.number().int().nonnegative(),
    })
    .superRefine((val, ctx) => {
        if (val.snapshotThroughDeltaSeq > val.deltaSeq) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'snapshotThroughDeltaSeq cannot exceed deltaSeq',
                path: ['snapshotThroughDeltaSeq'],
            });
        }
    });
export type StreamTriplet = z.infer<typeof streamTripletSchema>;

export const ephemeralStreamDeltaSchema = z
    .object({
        sessionId: z.string().min(1),
        turnId: z.string().min(1),
        partId: z.string().min(1),
        triplet: streamTripletSchema,
        deltaCiphertext: z.string().min(1).optional(),
        checkpointCiphertext: z.string().min(1).optional(),
        emittedAt: z.number().int().nonnegative(),
    })
    .superRefine((val, ctx) => {
        if (val.deltaCiphertext === undefined && val.checkpointCiphertext === undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'EphemeralStreamDelta must carry deltaCiphertext or checkpointCiphertext',
                path: ['deltaCiphertext'],
            });
        }
    });
export type EphemeralStreamDelta = z.infer<typeof ephemeralStreamDeltaSchema>;

// ============================================================================
// 3. Versioned Cache Keys (Decryption & Row Height)
// ============================================================================

export const streamKindSchema = z.enum(['main', 'process']);
export type StreamKind = z.infer<typeof streamKindSchema>;

export const persistedDecryptCacheKeySchema = z.object({
    accountKey: z.string().min(1),
    sessionId: z.string().min(1),
    stream: streamKindSchema,
    id: z.string().min(1),
    rowRevision: rowRevisionSchema,
});
export type PersistedDecryptCacheKey = z.infer<typeof persistedDecryptCacheKeySchema>;

export function formatPersistedDecryptCacheKey(key: PersistedDecryptCacheKey): string {
    return `${key.accountKey}:${key.sessionId}:${key.stream}:${key.id}:r${key.rowRevision}`;
}

export const ephemeralStreamSlotKeySchema = z.object({
    accountKey: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    partId: z.string().min(1),
    streamEpoch: z.number().int().positive(),
});
export type EphemeralStreamSlotKey = z.infer<typeof ephemeralStreamSlotKeySchema>;

export function formatEphemeralStreamSlotKey(key: EphemeralStreamSlotKey): string {
    return `ephemeral:${key.accountKey}:${key.sessionId}:${key.turnId}:${key.partId}:e${key.streamEpoch}`;
}

export const cachePlatformSchema = z.enum(['ios', 'android', 'web']);
export type CachePlatform = z.infer<typeof cachePlatformSchema>;

export const rowHeightCacheKeySchema = persistedDecryptCacheKeySchema.extend({
    effectiveWidth: z.number().positive(),
    fontScale: z.number().positive(),
    rendererVersion: z.string().min(1),
    layoutMode: z.string().min(1),
    platform: cachePlatformSchema,
});
export type RowHeightCacheKey = z.infer<typeof rowHeightCacheKeySchema>;

export function formatRowHeightCacheKey(key: RowHeightCacheKey): string {
    return [
        formatPersistedDecryptCacheKey(key),
        `w${key.effectiveWidth}`,
        `fs${key.fontScale}`,
        `rv${key.rendererVersion}`,
        `lm${key.layoutMode}`,
        `p${key.platform}`,
    ].join(':');
}

// ============================================================================
// 4. Encrypted Content Envelope & Common Enums
// ============================================================================

export const encryptedContentSchema = z.object({
    t: z.literal('encrypted'),
    c: z.string().min(1),
});
export type EncryptedContent = z.infer<typeof encryptedContentSchema>;

/** All 6 landmarks aligned with Rev 2.1 & happy-wire `messageLandmarks`. */
export const MESSAGE_LANDMARKS_V2 = [
    'prompt',
    'question',
    'question-answer',
    'preview',
    'preview-answer',
    'resource',
] as const;
export const messageLandmarkV2Schema = z.enum(MESSAGE_LANDMARKS_V2);
export type MessageLandmarkV2 = z.infer<typeof messageLandmarkV2Schema>;

export const MAIN_ITEM_TYPES = ['user', 'turn_process', 'assistant', 'card', 'event'] as const;
export const mainItemTypeSchema = z.enum(MAIN_ITEM_TYPES);
export type MainItemType = z.infer<typeof mainItemTypeSchema>;

/** Authoritative server-side derivation of immutable `isReadable` from `itemType`. */
export function isReadableForItemType(itemType: MainItemType): boolean {
    return itemType === 'user' || itemType === 'assistant' || itemType === 'card';
}

export const CARD_STATES = [
    'preparing',
    'pending',
    'resolved',
    'rejected',
    'cancelled',
    'expired',
    'failed',
] as const;
export const cardStateSchema = z.enum(CARD_STATES);
export type CardState = z.infer<typeof cardStateSchema>;

export const TERMINAL_CARD_STATES: readonly CardState[] = [
    'resolved',
    'rejected',
    'cancelled',
    'expired',
    'failed',
] as const;

export function isTerminalCardState(state: CardState): boolean {
    return TERMINAL_CARD_STATES.includes(state);
}

export const ACTIVE_TURN_STATUSES = [
    'created',
    'running',
    'waiting_input',
    'finalizing',
] as const;
export const TERMINAL_TURN_STATUSES = [
    'completed',
    'aborted',
    'failed',
    'interrupted',
] as const;
export const TURN_STATUSES = [...ACTIVE_TURN_STATUSES, ...TERMINAL_TURN_STATUSES] as const;

export const activeTurnStatusSchema = z.enum(ACTIVE_TURN_STATUSES);
export type ActiveTurnStatus = z.infer<typeof activeTurnStatusSchema>;

export const terminalTurnStatusSchema = z.enum(TERMINAL_TURN_STATUSES);
export type TerminalTurnStatus = z.infer<typeof terminalTurnStatusSchema>;

export const turnStatusSchema = z.enum(TURN_STATUSES);
export type TurnStatus = z.infer<typeof turnStatusSchema>;

export function isTerminalTurnStatus(status: TurnStatus): status is TerminalTurnStatus {
    return (TERMINAL_TURN_STATUSES as readonly string[]).includes(status);
}

export function isActiveTurnStatus(status: TurnStatus): status is ActiveTurnStatus {
    return (ACTIVE_TURN_STATUSES as readonly string[]).includes(status);
}

/**
 * Authoritative Turn Status Transition Table (Rev 2.1 Section 2.3).
 * Notably allows `created -> interrupted` for pre-first-step crash lease expiration,
 * and forbids any transition out of terminal states (INV-07).
 */
export const TURN_STATUS_TRANSITIONS: Readonly<Record<TurnStatus, readonly TurnStatus[]>> = {
    created: ['running', 'aborted', 'failed', 'interrupted'],
    running: ['waiting_input', 'finalizing', 'completed', 'aborted', 'failed', 'interrupted'],
    waiting_input: ['running', 'finalizing', 'aborted', 'failed', 'interrupted'],
    finalizing: ['completed', 'aborted', 'failed', 'interrupted'],
    completed: [],
    aborted: [],
    failed: [],
    interrupted: [],
};

export function canTransitionTurnStatus(from: TurnStatus, to: TurnStatus): boolean {
    return TURN_STATUS_TRANSITIONS[from].includes(to);
}

// ============================================================================
// 5. FinalizationManifest (CLI Pre-Generated IDs Separated from Server Watermarks)
// ============================================================================

export const finalizationPromotedPartSchema = z.object({
    /** Stable main message ID pre-generated by CLI before encryption and written to Outbox. */
    mainId: z.string().min(1),
    /** Logical part identity scoped to (sessionId, turnId, partId). */
    partId: z.string().min(1),
    /** Optional deterministic ordering within the turn's final answer parts. */
    turnOrdinal: z.number().int().nonnegative().optional(),
});
export type FinalizationPromotedPart = z.infer<typeof finalizationPromotedPartSchema>;

/**
 * Server-verifiable public promotion index coupled with an optional cryptographic digest
 * (`manifestDigest`) binding the encrypted business manifest inside `summaryContent` without
 * requiring the server to decrypt `summaryContent` (P0-01 boundary).
 * Deliberately contains ONLY CLI-known stable identities, never server-assigned watermarks.
 */
export const finalizationManifestSchema = z
    .object({
        finalizationId: z.string().min(1),
        turnId: z.string().min(1),
        promotedParts: z.array(finalizationPromotedPartSchema),
        terminalStatus: terminalTurnStatusSchema,
        completedAt: z.number().int().nonnegative(),
        /** Optional canonical digest binding encrypted business manifest inside `summaryContent`. */
        manifestDigest: z.string().min(1).optional(),
    })
    .superRefine((manifest, ctx) => {
        const seenMainIds = new Set<string>();
        const seenPartIds = new Set<string>();
        for (let i = 0; i < manifest.promotedParts.length; i++) {
            const p = manifest.promotedParts[i];
            if (seenMainIds.has(p.mainId)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Duplicate mainId "${p.mainId}" in FinalizationManifest.promotedParts`,
                    path: ['promotedParts', i, 'mainId'],
                });
            }
            seenMainIds.add(p.mainId);
            if (seenPartIds.has(p.partId)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Duplicate partId "${p.partId}" in FinalizationManifest.promotedParts`,
                    path: ['promotedParts', i, 'partId'],
                });
            }
            seenPartIds.add(p.partId);
        }
    });
export type FinalizationManifest = z.infer<typeof finalizationManifestSchema>;

/**
 * Canonical deterministic checksum of FinalizationManifest public identity fields.
 *
 * SECURITY BOUNDARY (R11):
 * This 64-bit FNV-1a checksum is strictly a NON-CRYPTOGRAPHIC consistency check for
 * wiring/serialization sanity. It provides NO tamper-resistance or authentication.
 * The decrypting client MUST verify that the AEAD-authenticated business Manifest
 * decrypted from `summaryContent` matches the server's public `promotedParts` /
 * `promotedPartLocations` index.
 */
export function computeFinalizationManifestDigest(
    manifest: Omit<FinalizationManifest, 'manifestDigest'>,
): string {
    const canonical = JSON.stringify({
        finalizationId: manifest.finalizationId,
        turnId: manifest.turnId,
        terminalStatus: manifest.terminalStatus,
        completedAt: manifest.completedAt,
        promotedParts: manifest.promotedParts.map((p) => ({
            mainId: p.mainId,
            partId: p.partId,
            ...(p.turnOrdinal !== undefined ? { turnOrdinal: p.turnOrdinal } : {}),
        })),
    });
    // Non-cryptographic 64-bit FNV-1a consistency checksum (pure JS, zero Node crypto dependency).
    let hash = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < canonical.length; i++) {
        hash ^= BigInt(canonical.charCodeAt(i));
        hash = (hash * prime) & mask;
    }
    return `mfv1:${hash.toString(16).padStart(16, '0')}`;
}

/**
 * Server-assigned public promotion location proof (R5):
 * Allows far-jump local L2 windows to prove a promoted main assistant row was already
 * committed at `mainSeq` outside the loaded window without downloading distant ciphertext.
 */
export const promotedPartLocationSchema = z.object({
    partId: z.string().min(1),
    mainId: z.string().min(1),
    mainSeq: mainSeqSchema,
    committedAtChangeSeq: changeSeqSchema,
});
export type PromotedPartLocation = z.infer<typeof promotedPartLocationSchema>;

/** Server-assigned watermarks returned in control columns and command receipts (separate from CLI manifest). */
export const serverFinalizationWatermarkSchema = z.object({
    latestMainSeq: mainSeqWatermarkSchema,
    mainChangeSeq: changeSeqSchema,
    lastProcessSeq: processSeqWatermarkSchema,
    processChangeSeq: changeSeqSchema,
    totalReadable: z.number().int().nonnegative(),
});
export type ServerFinalizationWatermark = z.infer<typeof serverFinalizationWatermarkSchema>;

// ============================================================================
// 6. Main Stream Row (`SessionMainMessageV2`) & `TurnControl`
// ============================================================================

/**
 * Turn control fields attached exclusively to `itemType === 'turn_process'` main rows.
 *
 * Visible control fields (mutations bump main `rowRevision` + `changeSeq`):
 *   turnStatus, triggerId, completedAt, finalizationManifest
 *
 * Internal high-frequency control fields (mutations DO NOT bump main `rowRevision` or `changeSeq`, INV-14):
 *   producerEpoch, lastProcessSeq, processChangeSeq, leaseExpiresAt
 */
export const turnControlSchema = z.object({
    // Visible control columns
    turnStatus: turnStatusSchema,
    triggerId: z.string().min(1).nullable(),
    completedAt: z.number().int().nonnegative().nullable(),
    finalizationManifest: finalizationManifestSchema.nullable(),
    /** Server-assigned promotion location proofs (R5), separated from CLI FinalizationManifest. */
    promotedPartLocations: z.array(promotedPartLocationSchema).optional(),
    // Internal high-frequency control columns (INV-14)
    producerEpoch: producerEpochSchema,
    lastProcessSeq: processSeqWatermarkSchema,
    processChangeSeq: changeSeqSchema,
    leaseExpiresAt: z.number().int().nonnegative().nullable(),
});
export type TurnControl = z.infer<typeof turnControlSchema>;

export const sessionMainMessageV2Schema = z
    .object({
        id: z.string().min(1),
        sessionId: z.string().min(1),
        mainSeq: mainSeqSchema,
        localId: z.string().min(1).nullable(),
        turnId: z.string().min(1).nullable(),
        partId: z.string().min(1).nullable(),
        turnOrdinal: z.number().int().nonnegative().nullable(),
        itemType: mainItemTypeSchema,
        /** Authoritatively derived from itemType on creation; immutable thereafter. */
        isReadable: z.boolean(),
        /** Cumulative readable count through this mainSeq in the immutable ledger. */
        readableThrough: z.number().int().nonnegative(),
        landmark: messageLandmarkV2Schema.nullable(),
        relatedMainId: z.string().min(1).nullable(),
        cardId: z.string().min(1).nullable(),
        cardState: cardStateSchema.nullable(),
        decisionVersion: decisionVersionSchema.nullable(),
        /** Persisted blocking attribute for `itemType === 'card'` rows so turn resumption checks only blocking pending cards (S5). */
        blocksTurnForInput: z.boolean().optional(),
        rowRevision: rowRevisionSchema,
        changeSeq: changeSeqSchema,
        content: encryptedContentSchema,
        previewCiphertext: z.string().nullable(),
        sentBy: z.string().nullable(),
        sentByName: z.string().nullable(),
        turnControl: turnControlSchema.nullable(),
        createdAt: z.number().int().nonnegative(),
        updatedAt: z.number().int().nonnegative(),
    })
    .superRefine((row, ctx) => {
        const expectedReadable = isReadableForItemType(row.itemType);
        if (row.isReadable !== expectedReadable) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `isReadable must be ${expectedReadable} for itemType "${row.itemType}"`,
                path: ['isReadable'],
            });
        }
        if (row.isReadable && row.readableThrough < 1) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'readableThrough must be >= 1 for readable rows',
                path: ['readableThrough'],
            });
        }
        if (row.itemType === 'turn_process') {
            if (!row.turnId) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'turn_process row requires non-null turnId',
                    path: ['turnId'],
                });
            }
            if (!row.turnControl) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'turn_process row requires non-null turnControl',
                    path: ['turnControl'],
                });
            }
            if (row.cardId !== null || row.cardState !== null) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'turn_process row must not carry cardId or cardState',
                    path: ['cardId'],
                });
            }
        } else if (row.turnControl !== null) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `turnControl is only valid when itemType is "turn_process", got "${row.itemType}"`,
                path: ['turnControl'],
            });
        }

        if (row.itemType === 'card') {
            if (!row.cardId) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'card row requires non-null cardId',
                    path: ['cardId'],
                });
            }
            if (!row.cardState) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'card row requires non-null cardState',
                    path: ['cardState'],
                });
            }
            if (row.decisionVersion === null) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'card row requires non-null decisionVersion',
                    path: ['decisionVersion'],
                });
            }
        } else if (row.cardId !== null || row.cardState !== null) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'cardId and cardState are only valid for itemType "card"',
                path: ['cardId'],
            });
        }

        if (row.itemType === 'assistant') {
            if (!row.turnId) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'assistant row requires non-null turnId',
                    path: ['turnId'],
                });
            }
            if (!row.partId) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'assistant row requires non-null partId',
                    path: ['partId'],
                });
            }
        }
    });
export type SessionMainMessageV2 = z.infer<typeof sessionMainMessageV2Schema>;

// ============================================================================
// 7. Process Stream Row (`SessionProcessMessageV2`) & `ProcessPlacement`
// ============================================================================

export const PROCESS_PART_KINDS = ['reasoning', 'text', 'tool', 'tool_result'] as const;
export const processPartKindSchema = z.enum(PROCESS_PART_KINDS);
export type ProcessPartKind = z.infer<typeof processPartKindSchema>;

export const sessionProcessMessageV2Schema = z.object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    processSeq: processSeqSchema,
    localId: z.string().min(1).nullable(),
    partId: z.string().min(1),
    turnOrdinal: z.number().int().nonnegative().nullable(),
    /** Latest persisted mainSeq of this turn (or session boundary) at process creation time. */
    afterMainSeq: mainSeqWatermarkSchema,
    /** Backfilled by server on finalization promotion so tail-only process pages can deduplicate directly. */
    promotedToMainId: z.string().min(1).nullable(),
    /** Server-assigned target mainSeq proof on promotion (R5) so far-jump windows can hide distant promoted copies without pending sync. */
    promotedToMainSeq: mainSeqSchema.nullable().optional(),
    /** Server-assigned main changeSeq at promotion commit (R5). */
    promotedAtChangeSeq: changeSeqSchema.nullable().optional(),
    partKind: processPartKindSchema,
    rowRevision: rowRevisionSchema,
    changeSeq: changeSeqSchema,
    content: encryptedContentSchema,
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
});
export type SessionProcessMessageV2 = z.infer<typeof sessionProcessMessageV2Schema>;

/**
 * Describes a contiguous segment of process rows anchored immediately after `afterMainSeq`.
 * Returned alongside process pages so partial-window projection never guesses placement across gaps.
 */
export const processPlacementSchema = z
    .object({
        turnId: z.string().min(1),
        afterMainSeq: mainSeqWatermarkSchema,
        fromProcessSeq: processSeqSchema,
        toProcessSeq: processSeqSchema,
        count: z.number().int().positive(),
        /** Cumulative readable main count through `afterMainSeq` so `v` remains exact even on process-only boundaries. */
        readableThroughAtBoundary: z.number().int().nonnegative(),
        anchorMainId: z.string().min(1).nullable().optional(),
    })
    .superRefine((p, ctx) => {
        if (p.toProcessSeq < p.fromProcessSeq) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'toProcessSeq must be >= fromProcessSeq',
                path: ['toProcessSeq'],
            });
            return;
        }
        const expectedSpan = p.toProcessSeq - p.fromProcessSeq + 1;
        if (p.count !== expectedSpan) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `count (${p.count}) must match contiguous processSeq span (${expectedSpan})`,
                path: ['count'],
            });
        }
    });
export type ProcessPlacement = z.infer<typeof processPlacementSchema>;

// ============================================================================
// 8. Three-Domain Write Commands & `CommandReceipt`
// ============================================================================

export const commandDomainSchema = z.enum(['client', 'producer', 'internal']);
export type CommandDomain = z.infer<typeof commandDomainSchema>;

export const commandErrorCodeSchema = z.enum([
    'idempotency_conflict',
    'stale_producer_epoch',
    'terminal_turn_conflict',
    'invalid_turn_transition',
    'active_turn_conflict',
    'turn_not_found',
    'card_not_found',
    'card_turn_mismatch',
    'terminal_card_conflict',
    'card_state_mutation_forbidden',
    'stale_decision_version',
    'lease_not_expired',
    'manifest_conflict',
    'invalid_command_domain',
    'session_version_mismatch',
    'validation_error',
    'receipt_expired',
]);
export type CommandErrorCode = z.infer<typeof commandErrorCodeSchema>;

const baseCommandFields = {
    sessionId: z.string().min(1),
    operationId: z.string().min(1),
    issuedAt: z.number().int().nonnegative(),
};

// --- 8.1 ClientCommand (App / Web user authority) ---

export const sendUserMessageCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('client'),
    type: z.literal('SendUserMessage'),
    localId: z.string().min(1),
    mainId: z.string().min(1).optional(),
    content: encryptedContentSchema,
    landmark: messageLandmarkV2Schema.nullable().optional(),
    previewCiphertext: z.string().nullable().optional(),
    sentBy: z.string().nullable().optional(),
    sentByName: z.string().nullable().optional(),
});

export const enqueuePendingMessageCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('client'),
    type: z.literal('EnqueuePendingMessage'),
    localId: z.string().min(1),
    content: encryptedContentSchema,
    priority: z.number().int().nonnegative().optional(),
});

export const steerMessageCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('client'),
    type: z.literal('SteerMessage'),
    localId: z.string().min(1),
    targetTurnId: z.string().min(1).optional(),
    content: encryptedContentSchema,
});

export const cancelPendingCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('client'),
    type: z.literal('CancelPending'),
    pendingLocalId: z.string().min(1),
});

export const respondCardCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('client'),
    type: z.literal('RespondCard'),
    cardId: z.string().min(1),
    expectedDecisionVersion: decisionVersionSchema,
    nextState: z.enum(['resolved', 'rejected']),
    responseContent: encryptedContentSchema.optional(),
    /** Optional paired answer landmark (e.g. 'question-answer' or 'preview-answer'). */
    answerLandmark: z.enum(['question-answer', 'preview-answer']).nullable().optional(),
    answerMainId: z.string().min(1).optional(),
    answerLocalId: z.string().min(1).optional(),
    answerContent: encryptedContentSchema.optional(),
});

export const clientCommandSchema = z.discriminatedUnion('type', [
    sendUserMessageCommandSchema,
    enqueuePendingMessageCommandSchema,
    steerMessageCommandSchema,
    cancelPendingCommandSchema,
    respondCardCommandSchema,
]);
export type ClientCommand = z.infer<typeof clientCommandSchema>;

// --- 8.2 ProducerCommand (CLI producer authority, fenced by `producerEpoch`) ---

export const beginTurnCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('BeginTurn'),
    turnId: z.string().min(1),
    capsuleMainId: z.string().min(1).optional(),
    triggerId: z.string().min(1).nullable().optional(),
    producerEpoch: producerEpochSchema,
    leaseExpiresAt: z.number().int().nonnegative().nullable().optional(),
    summaryContent: encryptedContentSchema,
    previewCiphertext: z.string().nullable().optional(),
});

export const processPartInputSchema = z.object({
    id: z.string().min(1).optional(),
    localId: z.string().min(1).nullable().optional(),
    partId: z.string().min(1),
    turnOrdinal: z.number().int().nonnegative().nullable().optional(),
    partKind: processPartKindSchema,
    content: encryptedContentSchema,
});
export type ProcessPartInput = z.infer<typeof processPartInputSchema>;

export const appendProcessBatchCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('AppendProcessBatch'),
    turnId: z.string().min(1),
    producerEpoch: producerEpochSchema,
    parts: z.array(processPartInputSchema).min(1),
    leaseExpiresAt: z.number().int().nonnegative().nullable().optional(),
});

export const upsertProcessPartCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('UpsertProcessPart'),
    turnId: z.string().min(1),
    producerEpoch: producerEpochSchema,
    part: processPartInputSchema,
    leaseExpiresAt: z.number().int().nonnegative().nullable().optional(),
});

export const upsertMainCardCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('UpsertMainCard'),
    /** Turn cards MUST carry their owning non-null turnId for epoch/terminal authority checks (P0-4). */
    turnId: z.string().min(1),
    producerEpoch: producerEpochSchema,
    cardId: z.string().min(1),
    mainId: z.string().min(1).optional(),
    localId: z.string().min(1).nullable().optional(),
    cardState: cardStateSchema,
    /**
     * Strictly separates ordinary non-decision content enrichment (`content_update`, which FORBIDS
     * changing `cardState` or `decisionVersion`, R8) from explicit producer state transitions.
     */
    mutationKind: z.enum(['state_transition', 'content_update']).optional(),
    /** Optional optimistic CAS guard for producer state transitions on existing cards (R8). */
    expectedDecisionVersion: decisionVersionSchema.optional(),
    landmark: messageLandmarkV2Schema.nullable().optional(),
    relatedMainId: z.string().min(1).nullable().optional(),
    content: encryptedContentSchema,
    previewCiphertext: z.string().nullable().optional(),
    /** When true and cardState is 'pending', transitions an active running turn into 'waiting_input'. */
    blocksTurnForInput: z.boolean().optional(),
});

/**
 * Early confirmed assistant part write path (P0-2):
 * Allows providers that know final assistant text mid-turn to persist it on main before FinalizeTurn,
 * so FinalizeTurn references the existing `(mainId, partId)` via FinalizationManifest without duplicating rows.
 */
export const upsertMainAssistantPartCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('UpsertMainAssistantPart'),
    turnId: z.string().min(1),
    producerEpoch: producerEpochSchema,
    mainId: z.string().min(1),
    partId: z.string().min(1),
    localId: z.string().min(1).nullable().optional(),
    turnOrdinal: z.number().int().nonnegative().nullable().optional(),
    landmark: messageLandmarkV2Schema.nullable().optional(),
    relatedMainId: z.string().min(1).nullable().optional(),
    content: encryptedContentSchema,
    previewCiphertext: z.string().nullable().optional(),
});

export const updateTurnSummaryCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('UpdateTurnSummary'),
    turnId: z.string().min(1),
    producerEpoch: producerEpochSchema,
    summaryContent: encryptedContentSchema,
    previewCiphertext: z.string().nullable().optional(),
    nextTurnStatus: z.enum(['running', 'waiting_input', 'finalizing']).optional(),
});

export const finalAssistantPartInputSchema = z.object({
    mainId: z.string().min(1),
    partId: z.string().min(1),
    localId: z.string().min(1).nullable().optional(),
    turnOrdinal: z.number().int().nonnegative().nullable().optional(),
    landmark: messageLandmarkV2Schema.nullable().optional(),
    relatedMainId: z.string().min(1).nullable().optional(),
    content: encryptedContentSchema,
    previewCiphertext: z.string().nullable().optional(),
});
export type FinalAssistantPartInput = z.infer<typeof finalAssistantPartInputSchema>;

export const finalizeTurnCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('FinalizeTurn'),
    turnId: z.string().min(1),
    producerEpoch: producerEpochSchema,
    manifest: finalizationManifestSchema,
    finalParts: z.array(finalAssistantPartInputSchema),
    summaryContent: encryptedContentSchema,
    previewCiphertext: z.string().nullable().optional(),
    /** Optional policy for reconciling any lingering non-terminal cards on turn finalization. */
    unresolvedCardTerminalState: z.enum(['cancelled', 'expired', 'failed']).optional(),
});

export const abortTurnCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('producer'),
    type: z.literal('AbortTurn'),
    turnId: z.string().min(1),
    producerEpoch: producerEpochSchema,
    terminalStatus: z.enum(['aborted', 'failed']),
    summaryContent: encryptedContentSchema.optional(),
    reason: z.string().optional(),
});

export const producerCommandSchema = z.discriminatedUnion('type', [
    beginTurnCommandSchema,
    appendProcessBatchCommandSchema,
    upsertProcessPartCommandSchema,
    upsertMainCardCommandSchema,
    upsertMainAssistantPartCommandSchema,
    updateTurnSummaryCommandSchema,
    finalizeTurnCommandSchema,
    abortTurnCommandSchema,
]);
export type ProducerCommand = z.infer<typeof producerCommandSchema>;

// --- 8.3 InternalCommand (Server-internal authority) ---

export const renewOrExpireLeaseCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('internal'),
    type: z.literal('RenewOrExpireLease'),
    turnId: z.string().min(1),
    action: z.enum(['renew', 'expire']),
    expectedProducerEpoch: producerEpochSchema.optional(),
    expectedLeaseExpiresAt: z.number().int().nonnegative().nullable().optional(),
    newLeaseExpiresAt: z.number().int().nonnegative().nullable().optional(),
    now: z.number().int().nonnegative().optional(),
});

export const takeoverTurnCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('internal'),
    type: z.literal('TakeoverTurn'),
    turnId: z.string().min(1),
    expectedCurrentEpoch: producerEpochSchema,
    newProducerEpoch: producerEpochSchema,
    newLeaseExpiresAt: z.number().int().nonnegative().nullable().optional(),
});

export const recordDeliveryIssueCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('internal'),
    type: z.literal('RecordDeliveryIssue'),
    mainMessageId: z.string().min(1),
    issueCode: z.string().min(1),
    detail: z.string().optional(),
});

export const dispatchBackgroundCallbackCommandSchema = z.object({
    ...baseCommandFields,
    domain: z.literal('internal'),
    type: z.literal('DispatchBackgroundCallback'),
    callbackId: z.string().min(1),
    mainId: z.string().min(1).optional(),
    content: encryptedContentSchema,
    landmark: messageLandmarkV2Schema.nullable().optional(),
});

export const internalCommandSchema = z.discriminatedUnion('type', [
    renewOrExpireLeaseCommandSchema,
    takeoverTurnCommandSchema,
    recordDeliveryIssueCommandSchema,
    dispatchBackgroundCallbackCommandSchema,
]);
export type InternalCommand = z.infer<typeof internalCommandSchema>;

export const chatV2CommandSchema = z.union([
    clientCommandSchema,
    producerCommandSchema,
    internalCommandSchema,
]);
export type ChatV2Command = z.infer<typeof chatV2CommandSchema>;

export const commandReceiptSchema = z.object({
    sessionId: z.string().min(1),
    operationId: z.string().min(1),
    commandDomain: commandDomainSchema,
    commandType: z.string().min(1),
    requestFingerprint: z.string().min(1),
    status: z.enum(['applied', 'conflict', 'rejected']),
    httpStatus: z.number().int().min(200).max(599),
    errorCode: commandErrorCodeSchema.optional(),
    result: z.record(z.string(), z.unknown()),
    serverWatermark: serverFinalizationWatermarkSchema.optional(),
    committedAt: z.number().int().nonnegative(),
});
export type CommandReceipt = z.infer<typeof commandReceiptSchema>;

// ============================================================================
// 9. Dual Read Endpoints, Landmarks, WS Events & `ChatV2RemoteSource`
// ============================================================================

export const latestTurnSummarySchema = z.object({
    turnId: z.string().min(1),
    capsuleMainId: z.string().min(1),
    capsuleMainSeq: mainSeqSchema,
    status: turnStatusSchema,
    /** Visible capsule freshness criteria so stale responses never clobber newer visible turn state (P1-6). */
    visibleRowRevision: rowRevisionSchema,
    visibleChangeSeq: changeSeqSchema,
    producerEpoch: producerEpochSchema,
    lastProcessSeq: processSeqWatermarkSchema,
    processChangeSeq: changeSeqSchema,
});
export type LatestTurnSummary = z.infer<typeof latestTurnSummarySchema>;

export const pageQueryModeSchema = z.enum(['latest', 'before_seq', 'after_seq', 'around_seq']);
export type PageQueryMode = z.infer<typeof pageQueryModeSchema>;

export const mainPageQuerySchema = z
    .object({
        sessionId: z.string().min(1),
        mode: pageQueryModeSchema,
        seq: mainSeqSchema.optional(),
        limit: z.number().int().positive().max(500).default(50),
    })
    .superRefine((q, ctx) => {
        if (q.mode !== 'latest' && q.seq === undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `seq is required when mode is "${q.mode}"`,
                path: ['seq'],
            });
        }
    });
export type MainPageQuery = z.infer<typeof mainPageQuerySchema>;

export const mainPageResponseSchema = z.object({
    /** Strictly ascending by `mainSeq`. */
    items: z.array(sessionMainMessageV2Schema),
    coveredFromSeq: mainSeqWatermarkSchema,
    coveredToSeq: mainSeqWatermarkSchema,
    snapshotChangeSeq: changeSeqSchema,
    latestMainSeq: mainSeqWatermarkSchema,
    oldestMainSeq: mainSeqWatermarkSchema,
    totalReadable: z.number().int().nonnegative(),
    hasMoreOlder: z.boolean(),
    hasMoreNewer: z.boolean(),
    anchorFound: z.boolean().optional(),
    latestTurn: latestTurnSummarySchema.nullable(),
});
export type MainPageResponse = z.infer<typeof mainPageResponseSchema>;

export const mainChangesQuerySchema = z.object({
    sessionId: z.string().min(1),
    afterChangeSeq: changeSeqSchema,
    limit: z.number().int().positive().max(500).default(100),
});
export type MainChangesQuery = z.infer<typeof mainChangesQuerySchema>;

export const mainChangesResponseSchema = z.object({
    changes: z.array(sessionMainMessageV2Schema),
    nextChangeSeq: changeSeqSchema,
    snapshotChangeSeq: changeSeqSchema,
    minRetainedChangeSeq: changeSeqSchema,
    totalReadable: z.number().int().nonnegative(),
    latestMainSeq: mainSeqWatermarkSchema,
    latestTurn: latestTurnSummarySchema.nullable(),
    hasMore: z.boolean(),
    requiresSnapshotReset: z.boolean().optional(),
});
export type MainChangesResponse = z.infer<typeof mainChangesResponseSchema>;

export const landmarkItemV2Schema = z.object({
    mainId: z.string().min(1),
    mainSeq: mainSeqSchema,
    turnId: z.string().min(1).nullable(),
    landmark: messageLandmarkV2Schema,
    relatedMainId: z.string().min(1).nullable(),
    previewCiphertext: z.string().nullable(),
    rowRevision: rowRevisionSchema,
    changeSeq: changeSeqSchema,
});
export type LandmarkItemV2 = z.infer<typeof landmarkItemV2Schema>;

export const landmarksQuerySchema = z.object({
    sessionId: z.string().min(1),
    beforeSeq: mainSeqSchema.optional(),
    afterChangeSeq: changeSeqSchema.optional(),
    limit: z.number().int().positive().max(500).default(100),
});
export type LandmarksQuery = z.infer<typeof landmarksQuerySchema>;

export const landmarksResponseSchema = z.object({
    items: z.array(landmarkItemV2Schema),
    nextBeforeSeq: mainSeqSchema.nullable(),
    hasMore: z.boolean(),
    snapshotChangeSeq: changeSeqSchema,
});
export type LandmarksResponse = z.infer<typeof landmarksResponseSchema>;

export const processPageQuerySchema = z
    .object({
        sessionId: z.string().min(1),
        turnId: z.string().min(1),
        mode: pageQueryModeSchema,
        seq: processSeqSchema.optional(),
        limit: z.number().int().positive().max(500).default(100),
    })
    .superRefine((q, ctx) => {
        if (q.mode !== 'latest' && q.seq === undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `seq is required when mode is "${q.mode}"`,
                path: ['seq'],
            });
        }
    });
export type ProcessPageQuery = z.infer<typeof processPageQuerySchema>;

export const processPageResponseSchema = z.object({
    /** Strictly ascending by `processSeq`. */
    items: z.array(sessionProcessMessageV2Schema),
    placements: z.array(processPlacementSchema),
    coveredFromProcessSeq: processSeqWatermarkSchema,
    coveredToProcessSeq: processSeqWatermarkSchema,
    snapshotProcessChangeSeq: changeSeqSchema,
    latestProcessSeq: processSeqWatermarkSchema,
    oldestProcessSeq: processSeqWatermarkSchema,
    hasMoreOlder: z.boolean(),
    hasMoreNewer: z.boolean(),
    anchorFound: z.boolean().optional(),
    turnStatus: turnStatusSchema,
});
export type ProcessPageResponse = z.infer<typeof processPageResponseSchema>;

export const processChangesQuerySchema = z.object({
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
    afterChangeSeq: changeSeqSchema,
    limit: z.number().int().positive().max(500).default(200),
});
export type ProcessChangesQuery = z.infer<typeof processChangesQuerySchema>;

export const processChangesResponseSchema = z.object({
    changes: z.array(sessionProcessMessageV2Schema),
    placements: z.array(processPlacementSchema),
    nextProcessChangeSeq: changeSeqSchema,
    snapshotProcessChangeSeq: changeSeqSchema,
    minRetainedProcessChangeSeq: changeSeqSchema,
    latestProcessSeq: processSeqWatermarkSchema,
    hasMore: z.boolean(),
    requiresSnapshotReset: z.boolean().optional(),
    turnStatus: turnStatusSchema,
});
export type ProcessChangesResponse = z.infer<typeof processChangesResponseSchema>;

// --- WS Channel Payloads (`v4:main` & `v4:process`) ---

export const wsMainEventSchema = z.discriminatedUnion('kind', [
    z.object({
        channel: z.literal('v4:main'),
        kind: z.literal('subscribe_ack'),
        sessionId: z.string().min(1),
        ackChangeSeq: changeSeqSchema,
        latestMainSeq: mainSeqWatermarkSchema,
        totalReadable: z.number().int().nonnegative(),
        latestTurn: latestTurnSummarySchema.nullable(),
    }),
    z.object({
        channel: z.literal('v4:main'),
        kind: z.literal('row_upsert'),
        sessionId: z.string().min(1),
        row: sessionMainMessageV2Schema,
        totalReadable: z.number().int().nonnegative(),
        latestMainSeq: mainSeqWatermarkSchema,
        latestTurn: latestTurnSummarySchema.nullable(),
    }),
]);
export type WsMainEvent = z.infer<typeof wsMainEventSchema>;

export const wsProcessEventSchema = z.discriminatedUnion('kind', [
    z.object({
        channel: z.literal('v4:process'),
        kind: z.literal('subscribe_ack'),
        sessionId: z.string().min(1),
        turnId: z.string().min(1),
        ackProcessChangeSeq: changeSeqSchema,
        latestProcessSeq: processSeqWatermarkSchema,
        turnStatus: turnStatusSchema,
    }),
    z.object({
        channel: z.literal('v4:process'),
        kind: z.literal('row_upsert'),
        sessionId: z.string().min(1),
        turnId: z.string().min(1),
        row: sessionProcessMessageV2Schema,
        placement: processPlacementSchema,
        latestProcessSeq: processSeqWatermarkSchema,
    }),
    z.object({
        channel: z.literal('v4:process'),
        kind: z.literal('stream_delta'),
        sessionId: z.string().min(1),
        turnId: z.string().min(1),
        delta: ephemeralStreamDeltaSchema,
    }),
]);
export type WsProcessEvent = z.infer<typeof wsProcessEventSchema>;

export interface ChatV2Subscription {
    unsubscribe(): void;
}

/**
 * Top-level Remote Source logical boundary (Rev 2.1 Section 5.1).
 * Mock and Real transports swap ONLY behind this interface.
 */
export interface ChatV2RemoteSource {
    getMainPage(query: MainPageQuery): Promise<MainPageResponse>;
    getMainChanges(query: MainChangesQuery): Promise<MainChangesResponse>;
    getProcessPage(query: ProcessPageQuery): Promise<ProcessPageResponse>;
    getProcessChanges(query: ProcessChangesQuery): Promise<ProcessChangesResponse>;
    getLandmarks(query: LandmarksQuery): Promise<LandmarksResponse>;
    subscribeMain(
        sessionId: string,
        listener: (event: WsMainEvent) => void,
    ): ChatV2Subscription;
    subscribeProcess(
        sessionId: string,
        turnId: string,
        listener: (event: WsProcessEvent) => void,
    ): ChatV2Subscription;
    sendCommand(command: ChatV2Command): Promise<CommandReceipt>;
}

// ============================================================================
// 10. L1 Coverage Map, ReadingPosition, AnchorTransaction & Expansion State
// ============================================================================

export const coverageRangeSchema = z
    .object({
        coveredFromSeq: mainSeqWatermarkSchema,
        coveredToSeq: mainSeqWatermarkSchema,
        snapshotChangeSeq: changeSeqSchema,
    })
    .superRefine((range, ctx) => {
        if (range.coveredToSeq < range.coveredFromSeq) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'coveredToSeq must be >= coveredFromSeq',
                path: ['coveredToSeq'],
            });
        }
    });
export type CoverageRange = z.infer<typeof coverageRangeSchema>;

export const processCoverageRangeSchema = z
    .object({
        coveredFromProcessSeq: processSeqWatermarkSchema,
        coveredToProcessSeq: processSeqWatermarkSchema,
        snapshotProcessChangeSeq: changeSeqSchema,
    })
    .superRefine((range, ctx) => {
        if (range.coveredToProcessSeq < range.coveredFromProcessSeq) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'coveredToProcessSeq must be >= coveredFromProcessSeq',
                path: ['coveredToProcessSeq'],
            });
        }
    });
export type ProcessCoverageRange = z.infer<typeof processCoverageRangeSchema>;

export const READING_MODES = ['Following', 'RestoringFrozen', 'ReadingHistory'] as const;
export const readingModeSchema = z.enum(READING_MODES);
export type ReadingMode = z.infer<typeof readingModeSchema>;

/**
 * Protocol-level reading position persisted per session (Rev 2.1 Section 3.2).
 * `offsetFromVisibleTop` is measured in effective viewport logical units after deducting top header/inset.
 */
export const readingPositionSchema = z.object({
    anchorMainId: z.string().min(1),
    anchorMainSeq: mainSeqSchema,
    offsetFromVisibleTop: z.number().finite(),
    latestSeqAtSave: mainSeqWatermarkSchema,
    wasAtBottom: z.boolean(),
    layoutSignature: z.string().min(1),
    savedAt: z.number().int().nonnegative(),
});
export type ReadingPosition = z.infer<typeof readingPositionSchema>;

/**
 * Protocol-level anchor transaction semantics (Rev 2.1 Section 4.1).
 * Intentionally excludes native view implementation props (frozen after Phase 0B Spike).
 */
export const anchorTransactionReasonSchema = z.enum([
    'restore',
    'prepend',
    'expand',
    'collapse',
    'jump',
]);
export type AnchorTransactionReason = z.infer<typeof anchorTransactionReasonSchema>;

export const anchorTransactionSchema = z.object({
    token: z.string().min(1),
    reason: anchorTransactionReasonSchema,
    itemId: z.string().min(1),
    targetViewportY: z.number().finite(),
    windowEpoch: windowEpochSchema,
});
export type AnchorTransaction = z.infer<typeof anchorTransactionSchema>;

/**
 * Three-set + retained-set expansion lifecycle state (Rev 2.1 Section 3.3).
 */
export const expansionStateSchema = z.object({
    visitEpoch: visitEpochSchema,
    manualExpandedTurnIds: z.array(z.string().min(1)),
    autoExpandedTurnId: z.string().min(1).nullable(),
    retainedAutoExpandedTurnIds: z.array(z.string().min(1)),
    suppressedAutoExpandTurnIds: z.array(z.string().min(1)),
});
export type ExpansionState = z.infer<typeof expansionStateSchema>;

/**
 * Effective viewport bottom boundary used exclusively for `v` unread-below counting (P1-2),
 * kept strictly separate from `ReadingPosition` (top restore anchor).
 */
export const bottomVisibleBoundarySchema = z.object({
    mainId: z.string().min(1).nullable(),
    mainSeq: mainSeqWatermarkSchema,
    readableThrough: z.number().int().nonnegative(),
});
export type BottomVisibleBoundary = z.infer<typeof bottomVisibleBoundarySchema>;

/** Protocol-level command receipt retention & retry window policy (P1). */
export const commandReceiptPolicySchema = z
    .object({
        maxRetryWindowMs: z.number().int().positive(),
        receiptRetentionMs: z.number().int().positive(),
    })
    .superRefine((p, ctx) => {
        if (p.receiptRetentionMs < p.maxRetryWindowMs) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'receiptRetentionMs must be >= maxRetryWindowMs',
                path: ['receiptRetentionMs'],
            });
        }
    });
export type CommandReceiptPolicy = z.infer<typeof commandReceiptPolicySchema>;

/** Capability negotiation & v1/v2 session version metadata. */
export const sessionMessageVersionSchema = z.union([z.literal(1), z.literal(2)]);
export type SessionMessageVersion = z.infer<typeof sessionMessageVersionSchema>;

export const chatV2CapabilitySchema = z
    .object({
        supportsChatV2: z.boolean(),
        minSupportedMessageVersion: sessionMessageVersionSchema,
        maxSupportedMessageVersion: sessionMessageVersionSchema,
    })
    .superRefine((cap, ctx) => {
        if (cap.minSupportedMessageVersion > cap.maxSupportedMessageVersion) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'minSupportedMessageVersion cannot exceed maxSupportedMessageVersion',
                path: ['minSupportedMessageVersion'],
            });
        }
    });
export type ChatV2Capability = z.infer<typeof chatV2CapabilitySchema>;
