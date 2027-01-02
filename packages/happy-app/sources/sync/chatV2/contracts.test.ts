import { describe, expect, it } from 'vitest';
import {
    MESSAGE_LANDMARKS_V2,
    TURN_STATUS_TRANSITIONS,
    addDecimalSeq,
    anchorTransactionSchema,
    bottomVisibleBoundarySchema,
    canTransitionTurnStatus,
    chatV2CapabilitySchema,
    chatV2CommandSchema,
    commandReceiptPolicySchema,
    commandReceiptSchema,
    compareDecimalSeq,
    computeFinalizationManifestDigest,
    coverageRangeSchema,
    decimalBigIntStringSchema,
    ephemeralStreamDeltaSchema,
    finalizationManifestSchema,
    formatEphemeralStreamSlotKey,
    formatPersistedDecryptCacheKey,
    formatRowHeightCacheKey,
    isReadableForItemType,
    latestTurnSummarySchema,
    mainChangesResponseSchema,
    mainPageQuerySchema,
    mainPageResponseSchema,
    maxDecimalSeq,
    processPageQuerySchema,
    processPlacementSchema,
    readingPositionSchema,
    sessionMainMessageV2Schema,
    sessionProcessMessageV2Schema,
    streamTripletSchema,
} from './contracts';

const validEncrypted = { t: 'encrypted' as const, c: 'ciphertext_base64' };

describe('ChatV2 Protocol Contracts & Zod Schemas (Rev 2.1)', () => {
    describe('Four-dimensional sequences, decimal BigInt strings & stream triplet', () => {
        it('accepts canonical non-negative decimal BigInt strings and rejects malformed values', () => {
            expect(decimalBigIntStringSchema.parse('0')).toBe('0');
            expect(decimalBigIntStringSchema.parse('1')).toBe('1');
            expect(decimalBigIntStringSchema.parse('90071992547409931234567890')).toBe(
                '90071992547409931234567890',
            );

            for (const bad of ['', '-1', '01', '1.5', '1e5', 'abc', ' 1']) {
                expect(decimalBigIntStringSchema.safeParse(bad).success).toBe(false);
            }

            expect(compareDecimalSeq('9007199254740992', '9007199254740993')).toBe(-1);
            expect(maxDecimalSeq('42', '100')).toBe('100');
            expect(addDecimalSeq('9007199254740992', 2)).toBe('9007199254740994');
        });

        it('validates independent ephemeral streaming triplet and requires delta or checkpoint payload (P1-6)', () => {
            expect(
                streamTripletSchema.parse({
                    streamEpoch: 1,
                    deltaSeq: 12,
                    snapshotThroughDeltaSeq: 10,
                }),
            ).toEqual({
                streamEpoch: 1,
                deltaSeq: 12,
                snapshotThroughDeltaSeq: 10,
            });

            // snapshotThroughDeltaSeq cannot exceed deltaSeq
            expect(
                streamTripletSchema.safeParse({
                    streamEpoch: 1,
                    deltaSeq: 5,
                    snapshotThroughDeltaSeq: 6,
                }).success,
            ).toBe(false);

            // Valid checkpoint payload
            expect(
                ephemeralStreamDeltaSchema.parse({
                    sessionId: 's1',
                    turnId: 't1',
                    partId: 'p1',
                    triplet: { streamEpoch: 2, deltaSeq: 3, snapshotThroughDeltaSeq: 3 },
                    checkpointCiphertext: 'ckpt_3',
                    emittedAt: 1000,
                }).triplet.streamEpoch,
            ).toBe(2);

            // P1-6: Reject empty payload (neither deltaCiphertext nor checkpointCiphertext)
            expect(
                ephemeralStreamDeltaSchema.safeParse({
                    sessionId: 's1',
                    turnId: 't1',
                    partId: 'p1',
                    triplet: { streamEpoch: 1, deltaSeq: 1, snapshotThroughDeltaSeq: 0 },
                    emittedAt: 1000,
                }).success,
            ).toBe(false);
        });

        it('formats versioned decryption, ephemeral slot, and row-height cache keys cleanly', () => {
            const decKey = formatPersistedDecryptCacheKey({
                accountKey: 'acct1',
                sessionId: 's1',
                stream: 'main',
                id: 'm1',
                rowRevision: 3,
            });
            const ephKey = formatEphemeralStreamSlotKey({
                accountKey: 'acct1',
                sessionId: 's1',
                turnId: 't1',
                partId: 'p1',
                streamEpoch: 1,
            });
            const heightKey = formatRowHeightCacheKey({
                accountKey: 'acct1',
                sessionId: 's1',
                stream: 'process',
                id: 'proc1',
                rowRevision: 2,
                effectiveWidth: 390,
                fontScale: 1,
                rendererVersion: 'v2',
                layoutMode: 'normal',
                platform: 'ios',
            });

            expect(decKey).toBe('acct1:s1:main:m1:r3');
            expect(ephKey).toBe('ephemeral:acct1:s1:t1:p1:e1');
            expect(decKey).not.toBe(ephKey);
            expect(heightKey).toContain('w390:fs1:rvv2:lmnormal:pios');
        });
    });

    describe('SessionMainMessageV2 CHECK refinements, 6 landmarks & TurnControl (P1-6)', () => {
        it('supports all 6 landmarks from Rev 2.1', () => {
            expect(MESSAGE_LANDMARKS_V2).toEqual([
                'prompt',
                'question',
                'question-answer',
                'preview',
                'preview-answer',
                'resource',
            ]);
        });

        it('derives immutable isReadable strictly from itemType', () => {
            expect(isReadableForItemType('user')).toBe(true);
            expect(isReadableForItemType('assistant')).toBe(true);
            expect(isReadableForItemType('card')).toBe(true);
            expect(isReadableForItemType('turn_process')).toBe(false);
            expect(isReadableForItemType('event')).toBe(false);
        });

        it('enforces strict CHECK constraints including non-null turnId & partId on assistant rows (P1-6)', () => {
            const base = {
                id: 'm1',
                sessionId: 's1',
                mainSeq: 1,
                localId: null,
                turnId: null,
                partId: null,
                turnOrdinal: null,
                itemType: 'user' as const,
                isReadable: true,
                readableThrough: 1,
                landmark: 'prompt' as const,
                relatedMainId: null,
                cardId: null,
                cardState: null,
                decisionVersion: null,
                rowRevision: 1,
                changeSeq: '1',
                content: validEncrypted,
                previewCiphertext: null,
                sentBy: null,
                sentByName: null,
                turnControl: null,
                createdAt: 100,
                updatedAt: 100,
            };

            expect(sessionMainMessageV2Schema.safeParse(base).success).toBe(true);

            // Wrong isReadable for user
            expect(
                sessionMainMessageV2Schema.safeParse({ ...base, isReadable: false }).success,
            ).toBe(false);

            // Readable row with readableThrough = 0
            expect(
                sessionMainMessageV2Schema.safeParse({ ...base, readableThrough: 0 }).success,
            ).toBe(false);

            // turn_process missing turnId / turnControl
            expect(
                sessionMainMessageV2Schema.safeParse({
                    ...base,
                    itemType: 'turn_process',
                    isReadable: false,
                    turnId: null,
                    turnControl: null,
                }).success,
            ).toBe(false);

            // Valid turn_process row
            expect(
                sessionMainMessageV2Schema.safeParse({
                    ...base,
                    itemType: 'turn_process',
                    isReadable: false,
                    readableThrough: 0,
                    landmark: null,
                    turnId: 't1',
                    turnControl: {
                        turnStatus: 'running',
                        triggerId: 'm0',
                        completedAt: null,
                        finalizationManifest: null,
                        producerEpoch: 1,
                        lastProcessSeq: 5,
                        processChangeSeq: '5',
                        leaseExpiresAt: 2000,
                    },
                }).success,
            ).toBe(true);

            // card missing cardId / cardState / decisionVersion
            expect(
                sessionMainMessageV2Schema.safeParse({
                    ...base,
                    itemType: 'card',
                    isReadable: true,
                    cardId: 'card_1',
                    cardState: null,
                    decisionVersion: 0,
                }).success,
            ).toBe(false);

            // P1-6: assistant with BOTH turnId & partId null MUST be rejected!
            expect(
                sessionMainMessageV2Schema.safeParse({
                    ...base,
                    itemType: 'assistant',
                    isReadable: true,
                    turnId: null,
                    partId: null,
                }).success,
            ).toBe(false);

            // assistant with partId but null turnId rejected
            expect(
                sessionMainMessageV2Schema.safeParse({
                    ...base,
                    itemType: 'assistant',
                    isReadable: true,
                    turnId: null,
                    partId: 'part_1',
                }).success,
            ).toBe(false);

            // assistant with turnId but null partId rejected
            expect(
                sessionMainMessageV2Schema.safeParse({
                    ...base,
                    itemType: 'assistant',
                    isReadable: true,
                    turnId: 't1',
                    partId: null,
                }).success,
            ).toBe(false);

            // assistant with both non-null turnId & partId accepted
            expect(
                sessionMainMessageV2Schema.safeParse({
                    ...base,
                    itemType: 'assistant',
                    isReadable: true,
                    turnId: 't1',
                    partId: 'part_1',
                }).success,
            ).toBe(true);
        });
    });

    describe('Turn status transition table (including created -> interrupted)', () => {
        it('matches Rev 2.1 Section 2.3 transition matrix', () => {
            expect(canTransitionTurnStatus('created', 'running')).toBe(true);
            expect(canTransitionTurnStatus('created', 'interrupted')).toBe(true);
            expect(canTransitionTurnStatus('created', 'aborted')).toBe(true);
            expect(canTransitionTurnStatus('created', 'failed')).toBe(true);
            expect(canTransitionTurnStatus('created', 'completed')).toBe(false);

            expect(canTransitionTurnStatus('running', 'waiting_input')).toBe(true);
            expect(canTransitionTurnStatus('running', 'finalizing')).toBe(true);
            expect(canTransitionTurnStatus('running', 'completed')).toBe(true);
            expect(canTransitionTurnStatus('waiting_input', 'running')).toBe(true);
            expect(canTransitionTurnStatus('waiting_input', 'completed')).toBe(false);
            expect(canTransitionTurnStatus('finalizing', 'completed')).toBe(true);

            for (const terminal of ['completed', 'aborted', 'failed', 'interrupted'] as const) {
                expect(TURN_STATUS_TRANSITIONS[terminal]).toEqual([]);
                expect(canTransitionTurnStatus(terminal, 'running')).toBe(false);
                expect(canTransitionTurnStatus(terminal, 'completed')).toBe(false);
            }
        });
    });

    describe('Process rows, ProcessPlacement, FinalizationManifest, Query Guards & Commands (P1-6)', () => {
        it('validates ProcessPlacement count compatibility + readableThroughAtBoundary and FinalizationManifest uniqueness', () => {
            const proc = sessionProcessMessageV2Schema.parse({
                id: 'p1',
                sessionId: 's1',
                turnId: 't1',
                processSeq: 1,
                localId: null,
                partId: 'part_1',
                turnOrdinal: 0,
                afterMainSeq: 2,
                promotedToMainId: 'm_final_1',
                partKind: 'text',
                rowRevision: 2,
                changeSeq: '4',
                content: validEncrypted,
                createdAt: 100,
                updatedAt: 200,
            });
            expect(proc.promotedToMainId).toBe('m_final_1');

            // Valid placement with readableThroughAtBoundary and exact count === to - from + 1
            expect(
                processPlacementSchema.parse({
                    turnId: 't1',
                    afterMainSeq: 2,
                    fromProcessSeq: 1,
                    toProcessSeq: 3,
                    count: 3,
                    readableThroughAtBoundary: 2,
                    anchorMainId: 'm2',
                }).readableThroughAtBoundary,
            ).toBe(2);

            // P1-6: mismatched count (span is 3, count is 2) rejected
            expect(
                processPlacementSchema.safeParse({
                    turnId: 't1',
                    afterMainSeq: 2,
                    fromProcessSeq: 1,
                    toProcessSeq: 3,
                    count: 2,
                    readableThroughAtBoundary: 2,
                }).success,
            ).toBe(false);

            // P1-6: missing readableThroughAtBoundary rejected
            expect(
                processPlacementSchema.safeParse({
                    turnId: 't1',
                    afterMainSeq: 2,
                    fromProcessSeq: 1,
                    toProcessSeq: 3,
                    count: 3,
                }).success,
            ).toBe(false);

            const manifestBase = {
                finalizationId: 'fin_1',
                turnId: 't1',
                promotedParts: [{ mainId: 'm_a1', partId: 'part_a1', turnOrdinal: 0 }],
                terminalStatus: 'completed' as const,
                completedAt: 500,
            };
            const manifest = finalizationManifestSchema.parse({
                ...manifestBase,
                manifestDigest: computeFinalizationManifestDigest(manifestBase),
            });
            expect(manifest.manifestDigest).toMatch(/^mfv1:/);
            expect('mainChangeSeq' in manifest).toBe(false);
            expect('latestMainSeq' in manifest).toBe(false);

            // Duplicate mainId inside manifest.promotedParts rejected at Zod layer
            expect(
                finalizationManifestSchema.safeParse({
                    ...manifestBase,
                    promotedParts: [
                        { mainId: 'm_dup', partId: 'part_1' },
                        { mainId: 'm_dup', partId: 'part_2' },
                    ],
                }).success,
            ).toBe(false);
        });

        it('validates all three write command domains including UpsertMainAssistantPart & non-null card turnId', () => {
            const cmds = [
                {
                    sessionId: 's1',
                    operationId: 'op1',
                    issuedAt: 1,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: 'loc1',
                    content: validEncrypted,
                },
                {
                    sessionId: 's1',
                    operationId: 'op2',
                    issuedAt: 2,
                    domain: 'producer',
                    type: 'BeginTurn',
                    turnId: 't1',
                    producerEpoch: 1,
                    summaryContent: validEncrypted,
                },
                {
                    sessionId: 's1',
                    operationId: 'op2b',
                    issuedAt: 2,
                    domain: 'producer',
                    type: 'UpsertMainAssistantPart',
                    turnId: 't1',
                    producerEpoch: 1,
                    mainId: 'm_a1',
                    partId: 'part_a1',
                    content: validEncrypted,
                },
                {
                    sessionId: 's1',
                    operationId: 'op3',
                    issuedAt: 3,
                    domain: 'internal',
                    type: 'TakeoverTurn',
                    turnId: 't1',
                    expectedCurrentEpoch: 1,
                    newProducerEpoch: 2,
                },
            ];
            for (const cmd of cmds) {
                expect(chatV2CommandSchema.safeParse(cmd).success).toBe(true);
            }

            // P0-4: UpsertMainCard without turnId MUST be rejected at schema layer
            expect(
                chatV2CommandSchema.safeParse({
                    sessionId: 's1',
                    operationId: 'op_card_no_turn',
                    issuedAt: 4,
                    domain: 'producer',
                    type: 'UpsertMainCard',
                    producerEpoch: 1,
                    cardId: 'card_1',
                    cardState: 'pending',
                    content: validEncrypted,
                }).success,
            ).toBe(false);

            const receipt = commandReceiptSchema.parse({
                sessionId: 's1',
                operationId: 'op2',
                commandDomain: 'producer',
                commandType: 'BeginTurn',
                requestFingerprint: '{"type":"BeginTurn"}',
                status: 'applied',
                httpStatus: 200,
                result: { turnId: 't1' },
                serverWatermark: {
                    latestMainSeq: 2,
                    mainChangeSeq: '2',
                    lastProcessSeq: 0,
                    processChangeSeq: '0',
                    totalReadable: 1,
                },
                committedAt: 100,
            });
            expect(receipt.serverWatermark?.mainChangeSeq).toBe('2');
        });

        it('enforces seq on before/after/around queries, latestTurn freshness, capability min<=max, and receipt policy (P1-6)', () => {
            // P1-6: before_seq / after_seq / around_seq require seq
            for (const mode of ['before_seq', 'after_seq', 'around_seq'] as const) {
                expect(mainPageQuerySchema.safeParse({ sessionId: 's1', mode }).success).toBe(false);
                expect(
                    mainPageQuerySchema.safeParse({ sessionId: 's1', mode, seq: 5 }).success,
                ).toBe(true);
                expect(
                    processPageQuerySchema.safeParse({ sessionId: 's1', turnId: 't1', mode }).success,
                ).toBe(false);
                expect(
                    processPageQuerySchema.safeParse({
                        sessionId: 's1',
                        turnId: 't1',
                        mode,
                        seq: 2,
                    }).success,
                ).toBe(true);
            }
            expect(mainPageQuerySchema.safeParse({ sessionId: 's1', mode: 'latest' }).success).toBe(
                true,
            );

            // P1-6: latestTurn requires visibleRowRevision & visibleChangeSeq
            expect(
                latestTurnSummarySchema.safeParse({
                    turnId: 't1',
                    capsuleMainId: 'c1',
                    capsuleMainSeq: 2,
                    status: 'running',
                    producerEpoch: 1,
                    lastProcessSeq: 0,
                    processChangeSeq: '0',
                }).success,
            ).toBe(false);
            expect(
                latestTurnSummarySchema.safeParse({
                    turnId: 't1',
                    capsuleMainId: 'c1',
                    capsuleMainSeq: 2,
                    status: 'running',
                    visibleRowRevision: 2,
                    visibleChangeSeq: '5',
                    producerEpoch: 1,
                    lastProcessSeq: 0,
                    processChangeSeq: '0',
                }).success,
            ).toBe(true);

            // P1-6: capability minSupportedMessageVersion <= maxSupportedMessageVersion
            expect(
                chatV2CapabilitySchema.safeParse({
                    supportsChatV2: true,
                    minSupportedMessageVersion: 2,
                    maxSupportedMessageVersion: 1,
                }).success,
            ).toBe(false);
            expect(
                chatV2CapabilitySchema.safeParse({
                    supportsChatV2: true,
                    minSupportedMessageVersion: 1,
                    maxSupportedMessageVersion: 2,
                }).success,
            ).toBe(true);

            // P1-2 & P1 receipt policy
            expect(
                bottomVisibleBoundarySchema.parse({
                    mainId: 'm4',
                    mainSeq: 4,
                    readableThrough: 3,
                }).readableThrough,
            ).toBe(3);
            expect(
                commandReceiptPolicySchema.safeParse({
                    maxRetryWindowMs: 60_000,
                    receiptRetentionMs: 30_000,
                }).success,
            ).toBe(false);
            expect(
                commandReceiptPolicySchema.safeParse({
                    maxRetryWindowMs: 60_000,
                    receiptRetentionMs: 300_000,
                }).success,
            ).toBe(true);

            // CoverageRange, ReadingPosition, AnchorTransaction, Response schemas
            expect(
                coverageRangeSchema.parse({
                    coveredFromSeq: 1,
                    coveredToSeq: 20,
                    snapshotChangeSeq: '25',
                }).coveredToSeq,
            ).toBe(20);
            expect(
                coverageRangeSchema.safeParse({
                    coveredFromSeq: 10,
                    coveredToSeq: 5,
                    snapshotChangeSeq: '25',
                }).success,
            ).toBe(false);

            const readingPos = readingPositionSchema.parse({
                anchorMainId: 'm10',
                anchorMainSeq: 10,
                offsetFromVisibleTop: 44,
                latestSeqAtSave: 10,
                wasAtBottom: true,
                layoutSignature: 'ios:390:fs1',
                savedAt: 1000,
            });
            expect(readingPos.wasAtBottom).toBe(true);

            const tx = anchorTransactionSchema.parse({
                token: 'tx_1',
                reason: 'restore',
                itemId: 'm10',
                targetViewportY: 44,
                windowEpoch: 2,
            });
            expect(Object.keys(tx).sort()).toEqual([
                'itemId',
                'reason',
                'targetViewportY',
                'token',
                'windowEpoch',
            ]);

            expect(
                mainPageResponseSchema.parse({
                    items: [],
                    coveredFromSeq: 0,
                    coveredToSeq: 0,
                    snapshotChangeSeq: '0',
                    latestMainSeq: 0,
                    oldestMainSeq: 0,
                    totalReadable: 0,
                    hasMoreOlder: false,
                    hasMoreNewer: false,
                    latestTurn: null,
                }).totalReadable,
            ).toBe(0);

            expect(
                mainChangesResponseSchema.parse({
                    changes: [],
                    nextChangeSeq: '0',
                    snapshotChangeSeq: '0',
                    minRetainedChangeSeq: '0',
                    totalReadable: 0,
                    latestMainSeq: 0,
                    latestTurn: null,
                    hasMore: false,
                    requiresSnapshotReset: true,
                }).requiresSnapshotReset,
            ).toBe(true);
        });
    });
});
