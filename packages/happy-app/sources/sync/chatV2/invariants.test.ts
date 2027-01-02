/**
 * Executable Invariant Verification Suite: INV-01 ~ INV-14 + Audit Regression & Mutation Self-Checks
 * (Happy Next v2 Rev 2.1, Phase 0A).
 *
 * Covers:
 * - INV-01 ~ INV-14 cross-checked against the independent Naive Oracle
 * - All 5 P0 and 7 P1 Codex 6.3 audit fixes & all 11 counterexample regressions
 * - Dual-stream fault injection without full-page fallback masking
 * - Minimal mutation self-checks proving tests reliably FAIL when core sync/dedup logic is disabled
 */

import { describe, expect, it } from 'vitest';
import {
    ChatV2Command,
    EphemeralStreamDelta,
    ReadingPosition,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    WsMainEvent,
    WsProcessEvent,
    compareDecimalSeq,
    computeFinalizationManifestDigest,
    isTerminalCardState,
} from './contracts';
import { evaluateNaiveOracle } from './naiveOracle';
import {
    ProjectedTimelineItem,
    TurnProcessWindowData,
    applyBackgroundSyncToReadingState,
    clearEphemeralStreamState,
    computeUnreadBelowCount,
    createInitialEphemeralStreamState,
    createInitialExpansionState,
    getEffectiveExpandedTurnIds,
    hasCoverageGapBetween,
    mergeCoverageRanges,
    projectTimeline,
    reconcileRestoringFrozen,
    reduceEphemeralStreamState,
    reduceExpansionState,
    resolveBottomVisibleReadableThrough,
    resolveReadingPositionOnOpen,
    selectContiguousL2MainWindow,
    transitionOnUserJumpOrBottomReach,
} from './projection';
import {
    ProviderScenarioFixture,
    createAntigravityTakeoverAbortFixture,
    createClaudeMultiPartApprovalFixture,
    createClaudeToolOnlyFixture,
    createCodexBackgroundPreviewFixture,
    createEarlyAssistantTurnFixture,
    createLargeTurnLocalWindowFixture,
    createRawProviderEventSamples,
    createSeededRng,
    enc,
    extractRawProviderRoutingFacts,
    generateRandomValidScenario,
    getAllProviderFixtures,
    seededShuffle,
} from './providerFixtures';
import {
    PersistentCacheEpochStore,
    ReferenceChatV2Client,
    ReferenceChatV2Server,
} from './referenceEngine';

function replayFixtureOnServer(fixture: ProviderScenarioFixture): ReferenceChatV2Server {
    let clock = 1_700_000_000_000;
    const server = new ReferenceChatV2Server({
        sessionId: fixture.sessionId,
        now: () => clock,
    });
    for (const cmd of fixture.commands) {
        clock = Math.max(clock + 10, cmd.issuedAt);
        const receipt = server.executeCommand(cmd);
        expect(
            receipt.status,
            `Fixture ${fixture.name} command ${cmd.operationId} failed: ${JSON.stringify(receipt)}`,
        ).toBe('applied');
    }
    return server;
}

function buildProcessMapFromServer(
    server: ReferenceChatV2Server,
    turnIds: readonly string[],
): Map<string, TurnProcessWindowData> {
    const map = new Map<string, TurnProcessWindowData>();
    for (const turnId of turnIds) {
        const page = server.queryProcessPage({
            sessionId: server.sessionId,
            turnId,
            mode: 'latest',
            limit: 500,
        });
        map.set(turnId, { rows: page.items, placements: page.placements });
    }
    return map;
}

function extractMainIds(items: readonly ProjectedTimelineItem[]): string[] {
    return items.filter((i) => i.kind === 'main').map((i) => i.row.id);
}

function extractTimelineSignature(items: readonly ProjectedTimelineItem[]): string[] {
    return items.map((i) =>
        i.kind === 'main'
            ? `M:${i.row.id}`
            : i.kind === 'process'
              ? `P:${i.turnId}:${i.row.id}`
              : `B:${i.turnId}:${i.afterMainSeq}:${i.missingBeforeMainSeq}`,
    );
}

/** Extracts full normalized business state from a client or server snapshot for deep equivalence checks (P0-5). */
function normalizeProjectedState(params: {
    items: readonly ProjectedTimelineItem[];
    totalReadable: number;
    latestMainSeq: number;
}) {
    return {
        totalReadable: params.totalReadable,
        latestMainSeq: params.latestMainSeq,
        entries: params.items.map((item) => {
            if (item.kind === 'main') {
                return {
                    kind: 'main' as const,
                    id: item.row.id,
                    mainSeq: item.row.mainSeq,
                    itemType: item.row.itemType,
                    rowRevision: item.row.rowRevision,
                    changeSeq: item.row.changeSeq,
                    readableThrough: item.row.readableThrough,
                    cardState: item.row.cardState,
                    decisionVersion: item.row.decisionVersion,
                    turnStatus: item.row.turnControl?.turnStatus ?? null,
                    content: item.row.content.c,
                };
            }
            if (item.kind === 'process') {
                return {
                    kind: 'process' as const,
                    id: item.row.id,
                    turnId: item.row.turnId,
                    partId: item.row.partId,
                    partKind: item.row.partKind,
                    processSeq: item.row.processSeq,
                    afterMainSeq: item.row.afterMainSeq,
                    rowRevision: item.row.rowRevision,
                    content: item.row.content.c,
                };
            }
            return {
                kind: 'process_boundary_placeholder' as const,
                turnId: item.turnId,
                afterMainSeq: item.afterMainSeq,
                missingBeforeMainSeq: item.missingBeforeMainSeq,
                readableThroughAtBoundary: item.readableThroughAtBoundary,
                count: item.count,
            };
        }),
    };
}

describe('Happy Next v2 Executable Invariants (INV-01 ~ INV-14)', () => {
    // ========================================================================
    // INV-01
    // ========================================================================
    describe('INV-01: Filtering process rows from any expanded projection strictly matches collapsed & ascending main API', () => {
        it.each(getAllProviderFixtures())(
            'holds for $name ($provider) across all 2^k expansion subsets and matches Naive Oracle business state',
            (fixture) => {
                const server = replayFixtureOnServer(fixture);
                const oracle = evaluateNaiveOracle(fixture.oracleEvents);

                const mainPage = server.queryMainPage({
                    sessionId: fixture.sessionId,
                    mode: 'latest',
                    limit: 500,
                });
                const apiMainIds = mainPage.items.map((r) => r.id);
                expect(apiMainIds).toEqual(oracle.getCollapsedMainIds());

                const processByTurn = buildProcessMapFromServer(server, fixture.turnIds);

                // Exhaustively enumerate ALL 2^k expansion subsets (for k <= 4)
                const totalSubsets = 1 << fixture.turnIds.length;
                for (let mask = 0; mask < totalSubsets; mask++) {
                    const expandedTurnIds = new Set<string>();
                    for (let bit = 0; bit < fixture.turnIds.length; bit++) {
                        if ((mask & (1 << bit)) !== 0) {
                            expandedTurnIds.add(fixture.turnIds[bit]);
                        }
                    }

                    const projected = projectTimeline({
                        sessionId: fixture.sessionId,
                        mainRows: mainPage.items,
                        expandedTurnIds,
                        processByTurn,
                    });

                    // INV-01: filtering out process rows leaves exact collapsed main sequence
                    expect(extractMainIds(projected.items)).toEqual(apiMainIds);

                    // Full expanded timeline + content + cardState matches independent Naive Oracle
                    const oracleState = oracle.getNormalizedBusinessState(expandedTurnIds);
                    expect(mainPage.totalReadable).toBe(oracleState.totalReadable);
                    expect(mainPage.latestMainSeq).toBe(oracleState.latestMainSeq);
                    expect(extractTimelineSignature(projected.items)).toEqual(
                        oracleState.expandedTimeline.map((e) =>
                            e.kind === 'main' ? `M:${e.id}` : `P:${e.turnId}:${e.id}`,
                        ),
                    );
                    for (let idx = 0; idx < projected.items.length; idx++) {
                        const prodItem = projected.items[idx];
                        const oracleItem = oracleState.expandedTimeline[idx];
                        if (prodItem.kind === 'main' && oracleItem.kind === 'main') {
                            expect(prodItem.row.cardState).toBe(oracleItem.cardState);
                            if (oracleItem.contentCiphertext !== null) {
                                expect(prodItem.row.content.c).toBe(oracleItem.contentCiphertext);
                            }
                        } else if (prodItem.kind === 'process' && oracleItem.kind === 'process') {
                            expect(prodItem.row.partKind).toBe(oracleItem.partKind);
                            if (oracleItem.contentCiphertext !== null) {
                                expect(prodItem.row.content.c).toBe(oracleItem.contentCiphertext);
                            }
                        }
                    }
                }
            },
        );
    });

    // ========================================================================
    // INV-02 & P0-2
    // ========================================================================
    describe('INV-02 & P0-2: Bidirectional arrival convergence (zero blank flash, <= 1 visible copy) & atomic FinalizeTurn pre-flight', () => {
        it('deduplicates promoted final parts across all multi-provider fixtures including early assistant path', () => {
            for (const fixture of getAllProviderFixtures()) {
                const server = replayFixtureOnServer(fixture);
                const oracle = evaluateNaiveOracle(fixture.oracleEvents);
                const mainRows = server.getAllMainRows();
                const processByTurn = buildProcessMapFromServer(server, fixture.turnIds);
                const expandedTurnIds = new Set(fixture.turnIds);

                const projected = projectTimeline({
                    sessionId: fixture.sessionId,
                    mainRows,
                    expandedTurnIds,
                    processByTurn,
                });

                const seen = new Map<string, number>();
                for (const item of projected.items) {
                    if (
                        item.kind === 'main' &&
                        item.row.itemType === 'assistant' &&
                        item.row.turnId &&
                        item.row.partId
                    ) {
                        const key = `${item.row.sessionId}::${item.row.turnId}::${item.row.partId}`;
                        seen.set(key, (seen.get(key) ?? 0) + 1);
                    } else if (item.kind === 'process') {
                        const key = `${item.row.sessionId}::${item.row.turnId}::${item.row.partId}`;
                        seen.set(key, (seen.get(key) ?? 0) + 1);
                    }
                }

                for (const [key, count] of seen.entries()) {
                    expect(count, `Duplicate logical part ${key} in ${fixture.name}`).toBe(1);
                }

                const oracleCounts = oracle.countVisibleLogicalParts(expandedTurnIds);
                expect(seen.size).toBe(oracleCounts.size);
                for (const [, count] of oracleCounts) {
                    expect(count).toBe(1);
                }
            }
        });

        it('P0-2 regression: retains candidate process text (NO blank flash!) when Manifest or promotedToMainId arrives before main assistant, then atomically replaces', () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const server = replayFixtureOnServer(fixture);
            const allMain = server.getAllMainRows();
            const processRows = server.getTurnProcessRows('turn_c2');

            const capsule = allMain.find((r) => r.itemType === 'turn_process')!;
            const finalAssistants = allMain.filter((r) => r.itemType === 'assistant');
            const nonAssistantMain = allMain.filter((r) => r.itemType !== 'assistant');
            const staleCapsule: SessionMainMessageV2 = {
                ...capsule,
                turnControl: {
                    ...capsule.turnControl!,
                    turnStatus: 'running',
                    finalizationManifest: null,
                    completedAt: null,
                },
            };
            const unpromotedProcessRows: SessionProcessMessageV2[] = processRows.map((p) => ({
                ...p,
                promotedToMainId: null,
            }));

            const visibleFinalParts = (items: readonly ProjectedTimelineItem[]) =>
                items
                    .filter(
                        (i): i is Extract<ProjectedTimelineItem, { kind: 'main' | 'process' }> =>
                            (i.kind === 'main' &&
                                (i.row.partId === 'part_final_1' || i.row.partId === 'part_final_2')) ||
                            (i.kind === 'process' &&
                                (i.row.partId === 'part_final_1' || i.row.partId === 'part_final_2')),
                    )
                    .map((i) => ({
                        kind: i.kind,
                        partId: i.row.partId,
                        content: i.row.content.c,
                        pending: i.kind === 'process' ? Boolean(i.pendingFinalizationReplacement) : false,
                    }));

            // Stage 1: Before terminal -> candidate A & B visible in process
            const beforeTerminal = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: [...nonAssistantMain.filter((r) => r.id !== capsule.id), staleCapsule],
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: unpromotedProcessRows }]]),
            });
            expect(visibleFinalParts(beforeTerminal.items)).toEqual([
                { kind: 'process', partId: 'part_final_1', content: 'cipher(claude:Deployment summary part 1)', pending: false },
                { kind: 'process', partId: 'part_final_2', content: 'cipher(claude:Verification links part 2)', pending: false },
            ]);
            expect(beforeTerminal.pendingSyncTurnIds).toEqual([]);

            // Stage 2a (Counterexample #6): Manifest arrives BEFORE main assistant -> candidate A & B MUST REMAIN VISIBLE (never blank!)
            const manifestBeforeMain = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: nonAssistantMain,
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: unpromotedProcessRows }]]),
                hasMoreNewerMain: false,
            });
            expect(visibleFinalParts(manifestBeforeMain.items)).toEqual([
                { kind: 'process', partId: 'part_final_1', content: 'cipher(claude:Deployment summary part 1)', pending: true },
                { kind: 'process', partId: 'part_final_2', content: 'cipher(claude:Verification links part 2)', pending: true },
            ]);
            expect(manifestBeforeMain.pendingSyncTurnIds).toEqual(['turn_c2']);

            // Stage 2b: `promotedToMainId` backfill arrives BEFORE main assistant -> candidate A & B STILL REMAIN VISIBLE!
            const backfillBeforeMain = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: [...nonAssistantMain.filter((r) => r.id !== capsule.id), staleCapsule],
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: processRows }]]),
                hasMoreNewerMain: false,
            });
            expect(visibleFinalParts(backfillBeforeMain.items)).toEqual([
                { kind: 'process', partId: 'part_final_1', content: 'cipher(claude:Deployment summary part 1)', pending: true },
                { kind: 'process', partId: 'part_final_2', content: 'cipher(claude:Verification links part 2)', pending: true },
            ]);
            expect(backfillBeforeMain.pendingSyncTurnIds).toEqual(['turn_c2']);

            // Stage 2c: Main assistant arrives BEFORE Manifest -> main wins immediately, 0 duplicates, 0 pending
            const mainBeforeManifest = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: [
                    ...nonAssistantMain.filter((r) => r.id !== capsule.id),
                    staleCapsule,
                    ...finalAssistants,
                ],
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: unpromotedProcessRows }]]),
            });
            expect(visibleFinalParts(mainBeforeManifest.items)).toEqual([
                { kind: 'main', partId: 'part_final_1', content: 'cipher(claude:Deployment summary part 1)', pending: false },
                { kind: 'main', partId: 'part_final_2', content: 'cipher(claude:Verification links part 2)', pending: false },
            ]);
            expect(mainBeforeManifest.pendingSyncTurnIds).toEqual([]);

            // Stage 3: Both main assistant & Manifest arrived -> atomic replacement complete
            const converged = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: allMain,
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: processRows }]]),
            });
            expect(visibleFinalParts(converged.items)).toEqual([
                { kind: 'main', partId: 'part_final_1', content: 'cipher(claude:Deployment summary part 1)', pending: false },
                { kind: 'main', partId: 'part_final_2', content: 'cipher(claude:Verification links part 2)', pending: false },
            ]);
            expect(converged.pendingSyncTurnIds).toEqual([]);

            // Stage 4: `hasMoreNewerMain = true` distinction:
            // (a) When promoted main IDs ARE known in L1 below L2 window -> NOT pending sync, process copy suppressed.
            const distantInL1 = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: nonAssistantMain,
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: processRows }]]),
                hasMoreNewerMain: true,
                knownMainIdsInL1: new Set(allMain.map((r) => r.id)),
            });
            expect(distantInL1.pendingSyncTurnIds).toEqual([]);
            expect(visibleFinalParts(distantInL1.items)).toEqual([]);

            // (b) When `hasMoreNewerMain = true` AND a LATER turn's capsule already exists in window,
            // missing promoted answers for turn_c2 MUST STILL trigger pendingSyncTurnIds and keep candidates!
            const laterTurnCapsule: SessionMainMessageV2 = {
                ...capsule,
                id: 'm_later_turn_cap',
                mainSeq: 99,
                turnId: 'turn_later',
                turnControl: {
                    ...capsule.turnControl!,
                    turnStatus: 'running',
                    finalizationManifest: null,
                    completedAt: null,
                },
            };
            const missingDespiteMoreNewer = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: [...nonAssistantMain, laterTurnCapsule],
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: unpromotedProcessRows }]]),
                hasMoreNewerMain: true,
            });
            expect(missingDespiteMoreNewer.pendingSyncTurnIds).toEqual(['turn_c2']);
            expect(visibleFinalParts(missingDespiteMoreNewer.items)).toHaveLength(2);
        });

        it('P0-2 counterexamples #4 & #5: FinalizeTurn atomically rejects mismatched mainId, duplicate mainId, missing part, and cross-row ID reuse with ZERO partial mutation', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_p02', now: () => 1000 });
            server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_u1',
                issuedAt: 1,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_u1',
                mainId: 'm_existing_user',
                content: enc('hi'),
            });
            server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_b1',
                issuedAt: 2,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't1',
                capsuleMainId: 'm_cap1',
                producerEpoch: 1,
                summaryContent: enc('s'),
            });
            server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_p1',
                issuedAt: 3,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't1',
                producerEpoch: 1,
                parts: [{ partId: 'p_a', partKind: 'text', content: enc('A') }],
            });

            const wmBefore = server.getSessionWatermark();
            const rowsBefore = server.getAllMainRows();

            // Counterexample #4: Manifest mainId !== finalParts mainId
            const mismatch = server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_fin_mismatch',
                issuedAt: 10,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't1',
                producerEpoch: 1,
                manifest: {
                    finalizationId: 'f1',
                    turnId: 't1',
                    promotedParts: [{ mainId: 'm_manifest_a', partId: 'p_a' }],
                    terminalStatus: 'completed',
                    completedAt: 10,
                },
                finalParts: [{ mainId: 'm_different_a', partId: 'p_a', content: enc('A') }],
                summaryContent: enc('done'),
            });
            expect(mismatch.httpStatus).toBe(409);
            expect(mismatch.errorCode).toBe('manifest_conflict');

            // Counterexample #5: Two finalParts sharing the SAME mainId
            const dupMainId = server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_fin_dup_main',
                issuedAt: 11,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't1',
                producerEpoch: 1,
                manifest: {
                    finalizationId: 'f2',
                    turnId: 't1',
                    promotedParts: [
                        { mainId: 'm_shared', partId: 'p_a' },
                        { mainId: 'm_shared', partId: 'p_b' },
                    ],
                    terminalStatus: 'completed',
                    completedAt: 11,
                },
                finalParts: [
                    { mainId: 'm_shared', partId: 'p_a', content: enc('A') },
                    { mainId: 'm_shared', partId: 'p_b', content: enc('B') },
                ],
                summaryContent: enc('done'),
            });
            expect(dupMainId.status).not.toBe('applied');

            // Manifest declares a part that is neither in finalParts nor persisted on main
            const missingPart = server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_fin_missing',
                issuedAt: 12,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't1',
                producerEpoch: 1,
                manifest: {
                    finalizationId: 'f3',
                    turnId: 't1',
                    promotedParts: [{ mainId: 'm_ghost', partId: 'p_ghost' }],
                    terminalStatus: 'completed',
                    completedAt: 12,
                },
                finalParts: [],
                summaryContent: enc('done'),
            });
            expect(missingPart.errorCode).toBe('manifest_conflict');

            // Manifest attempts to reuse an existing user message's mainId!
            const reuseUserId = server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_fin_reuse_user',
                issuedAt: 13,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't1',
                producerEpoch: 1,
                manifest: {
                    finalizationId: 'f4',
                    turnId: 't1',
                    promotedParts: [{ mainId: 'm_existing_user', partId: 'p_a' }],
                    terminalStatus: 'completed',
                    completedAt: 13,
                },
                finalParts: [{ mainId: 'm_existing_user', partId: 'p_a', content: enc('hijack') }],
                summaryContent: enc('done'),
            });
            expect(reuseUserId.httpStatus).toBe(409);
            expect(reuseUserId.errorCode).toBe('manifest_conflict');

            // Bad manifestDigest rejected
            const badDigest = server.executeCommand({
                sessionId: 'sess_p02',
                operationId: 'op_fin_bad_digest',
                issuedAt: 14,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't1',
                producerEpoch: 1,
                manifest: {
                    finalizationId: 'f5',
                    turnId: 't1',
                    promotedParts: [{ mainId: 'm_ok_a', partId: 'p_a' }],
                    terminalStatus: 'completed',
                    completedAt: 14,
                    manifestDigest: 'mfv1:0000000000000000',
                },
                finalParts: [{ mainId: 'm_ok_a', partId: 'p_a', content: enc('A') }],
                summaryContent: enc('done'),
            });
            expect(badDigest.errorCode).toBe('manifest_conflict');

            // Verify ZERO partial mutations occurred across all 5 rejected FinalizeTurn attempts!
            expect(server.getSessionWatermark()).toEqual(wmBefore);
            expect(server.getAllMainRows()).toEqual(rowsBefore);
        });

        it('P0-2: supports early UpsertMainAssistantPart referenced by FinalizeTurn without duplicate rows', () => {
            const fixture = createEarlyAssistantTurnFixture();
            const server = replayFixtureOnServer(fixture);
            const oracle = evaluateNaiveOracle(fixture.oracleEvents);

            const assistants = server.getAllMainRows().filter((r) => r.itemType === 'assistant');
            expect(assistants.map((a) => ({ id: a.id, partId: a.partId }))).toEqual([
                { id: 'm_early_a1', partId: 'part_early_a1' },
                { id: 'm_early_a2', partId: 'part_early_a2' },
            ]);
            expect(server.getAllMainRows().map((r) => r.id)).toEqual(oracle.getCollapsedMainIds());
        });
    });

    // ========================================================================
    // INV-03 & INV-04
    // ========================================================================
    describe('INV-03 & INV-04: Scrolling down keeps v monotonically non-increasing and exact vs Naive Oracle', () => {
        it.each(getAllProviderFixtures())(
            'matches Naive Oracle O(N) enumeration at every scroll index (collapsed & expanded) for $name',
            (fixture) => {
                const server = replayFixtureOnServer(fixture);
                const oracle = evaluateNaiveOracle(fixture.oracleEvents);
                const allMain = server.getAllMainRows();
                const { totalReadable } = server.getSessionWatermark();
                const processByTurn = buildProcessMapFromServer(server, fixture.turnIds);

                for (const expandedTurnIds of [new Set<string>(), new Set(fixture.turnIds)]) {
                    const projected = projectTimeline({
                        sessionId: fixture.sessionId,
                        mainRows: allMain,
                        expandedTurnIds,
                        processByTurn,
                    });

                    let prevV = Number.POSITIVE_INFINITY;
                    for (let idx = 0; idx < projected.items.length; idx++) {
                        const rt = resolveBottomVisibleReadableThrough(projected.items, idx);
                        const prodV = computeUnreadBelowCount(totalReadable, rt);
                        const oracleV = oracle.countUnreadAtExpandedIndex(expandedTurnIds, idx);

                        expect(prodV).toBe(oracleV);
                        expect(prodV).toBeLessThanOrEqual(prevV);
                        prevV = prodV;
                    }
                    expect(prevV).toBe(0);
                }
            },
        );

        it('preserves INV-04 immutable readable ledger + Oracle content truth after in-place redaction', () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const server = replayFixtureOnServer(fixture);
            const oracle = evaluateNaiveOracle([
                ...fixture.oracleEvents,
                { kind: 'main_redact', id: 'm_c2_final_1', redactedCiphertext: 'cipher([redacted])' },
            ]);

            const before = server.getSessionWatermark();
            const redacted = server.redactMainRowInPlace('m_c2_final_1', enc('[redacted]'));
            const after = server.getSessionWatermark();

            expect(redacted.rowRevision).toBe(2);
            expect(redacted.isReadable).toBe(true);
            expect(after.totalReadable).toBe(before.totalReadable);

            // Oracle tracks actual redacted content too (P1-7)!
            const oracleRow = oracle.mainRows.find((r) => r.id === 'm_c2_final_1')!;
            expect(oracleRow.redacted).toBe(true);
            expect(oracleRow.contentCiphertext).toBe(redacted.content.c);

            for (const row of server.getAllMainRows()) {
                expect(computeUnreadBelowCount(after.totalReadable, row.readableThrough)).toBe(
                    oracle.countUnreadBelowMainSeq(row.mainSeq),
                );
            }
        });
    });

    // ========================================================================
    // INV-05 & P0-1
    // ========================================================================
    describe('INV-05 & P0-1: Parameterized idempotency across ALL command types & commit-before-broadcast', () => {
        it('P0-1 regression (Counterexample #1): every single command type (including UpsertProcessPart) is strictly idempotent with zero side effects and rejects mismatched payload with 409', () => {
            let clock = 10_000;
            const server = new ReferenceChatV2Server({
                sessionId: 'sess_all_cmds',
                now: () => clock,
            });

            const manifestBase = {
                finalizationId: 'fin_all_1',
                turnId: 't_all_1',
                promotedParts: [
                    { mainId: 'm_all_early', partId: 'p_early' },
                    { mainId: 'm_all_fin', partId: 'p_fin' },
                ],
                terminalStatus: 'completed' as const,
                completedAt: 10_500,
            };

            const sequence: Array<{
                cmd: ChatV2Command;
                tampered: ChatV2Command;
                advanceClockTo?: number;
            }> = [
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_1_user',
                        issuedAt: 10_001,
                        domain: 'client',
                        type: 'SendUserMessage',
                        localId: 'loc_1',
                        mainId: 'm_u1',
                        content: enc('u1'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_1_user',
                        issuedAt: 10_001,
                        domain: 'client',
                        type: 'SendUserMessage',
                        localId: 'loc_1',
                        mainId: 'm_u1',
                        content: enc('u1_tampered'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_2_enq',
                        issuedAt: 10_002,
                        domain: 'client',
                        type: 'EnqueuePendingMessage',
                        localId: 'loc_p1',
                        content: enc('pending1'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_2_enq',
                        issuedAt: 10_002,
                        domain: 'client',
                        type: 'EnqueuePendingMessage',
                        localId: 'loc_p1',
                        content: enc('pending_tampered'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_3_cancel',
                        issuedAt: 10_003,
                        domain: 'client',
                        type: 'CancelPending',
                        pendingLocalId: 'loc_p1',
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_3_cancel',
                        issuedAt: 10_003,
                        domain: 'client',
                        type: 'CancelPending',
                        pendingLocalId: 'loc_other',
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_4_bg',
                        issuedAt: 10_004,
                        domain: 'internal',
                        type: 'DispatchBackgroundCallback',
                        callbackId: 'cb_1',
                        mainId: 'm_cb1',
                        content: enc('cb1'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_4_bg',
                        issuedAt: 10_004,
                        domain: 'internal',
                        type: 'DispatchBackgroundCallback',
                        callbackId: 'cb_1',
                        mainId: 'm_cb1',
                        content: enc('cb1_tampered'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_5_begin',
                        issuedAt: 10_005,
                        domain: 'producer',
                        type: 'BeginTurn',
                        turnId: 't_all_1',
                        capsuleMainId: 'm_cap_1',
                        producerEpoch: 1,
                        leaseExpiresAt: 20_000,
                        summaryContent: enc('s1'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_5_begin',
                        issuedAt: 10_005,
                        domain: 'producer',
                        type: 'BeginTurn',
                        turnId: 't_all_1',
                        capsuleMainId: 'm_cap_1',
                        producerEpoch: 1,
                        leaseExpiresAt: 20_000,
                        summaryContent: enc('s1_tampered'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_6_batch',
                        issuedAt: 10_006,
                        domain: 'producer',
                        type: 'AppendProcessBatch',
                        turnId: 't_all_1',
                        producerEpoch: 1,
                        parts: [{ partId: 'p1', partKind: 'reasoning', content: enc('p1') }],
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_6_batch',
                        issuedAt: 10_006,
                        domain: 'producer',
                        type: 'AppendProcessBatch',
                        turnId: 't_all_1',
                        producerEpoch: 1,
                        parts: [{ partId: 'p1', partKind: 'reasoning', content: enc('p1_bad') }],
                    },
                },
                {
                    // Counterexample #1: UpsertProcessPart MUST keep its own commandType & pass idempotent retries!
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_7_upsert_proc',
                        issuedAt: 10_007,
                        domain: 'producer',
                        type: 'UpsertProcessPart',
                        turnId: 't_all_1',
                        producerEpoch: 1,
                        part: { partId: 'p1', partKind: 'tool_result', content: enc('p1_v2') },
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_7_upsert_proc',
                        issuedAt: 10_007,
                        domain: 'producer',
                        type: 'UpsertProcessPart',
                        turnId: 't_all_1',
                        producerEpoch: 1,
                        part: { partId: 'p1', partKind: 'tool_result', content: enc('p1_v2_bad') },
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_8_steer',
                        issuedAt: 10_008,
                        domain: 'client',
                        type: 'SteerMessage',
                        localId: 'loc_steer_1',
                        targetTurnId: 't_all_1',
                        content: enc('steer1'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_8_steer',
                        issuedAt: 10_008,
                        domain: 'client',
                        type: 'SteerMessage',
                        localId: 'loc_steer_1',
                        targetTurnId: 't_all_1',
                        content: enc('steer1_bad'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_9_card',
                        issuedAt: 10_009,
                        domain: 'producer',
                        type: 'UpsertMainCard',
                        turnId: 't_all_1',
                        producerEpoch: 1,
                        cardId: 'card_all_1',
                        mainId: 'm_card_1',
                        cardState: 'pending',
                        landmark: 'question',
                        content: enc('q?'),
                        blocksTurnForInput: true,
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_9_card',
                        issuedAt: 10_009,
                        domain: 'producer',
                        type: 'UpsertMainCard',
                        turnId: 't_all_1',
                        producerEpoch: 1,
                        cardId: 'card_all_1',
                        mainId: 'm_card_1',
                        cardState: 'pending',
                        landmark: 'question',
                        content: enc('q_bad?'),
                        blocksTurnForInput: true,
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_10_respond',
                        issuedAt: 10_010,
                        domain: 'client',
                        type: 'RespondCard',
                        cardId: 'card_all_1',
                        expectedDecisionVersion: 0,
                        nextState: 'resolved',
                        answerMainId: 'm_ans_1',
                        answerLandmark: 'question-answer',
                        answerContent: enc('yes'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_10_respond',
                        issuedAt: 10_010,
                        domain: 'client',
                        type: 'RespondCard',
                        cardId: 'card_all_1',
                        expectedDecisionVersion: 0,
                        nextState: 'rejected',
                        answerMainId: 'm_ans_1',
                        answerLandmark: 'question-answer',
                        answerContent: enc('no'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_11_renew',
                        issuedAt: 10_011,
                        domain: 'internal',
                        type: 'RenewOrExpireLease',
                        turnId: 't_all_1',
                        action: 'renew',
                        expectedProducerEpoch: 1,
                        newLeaseExpiresAt: 30_000,
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_11_renew',
                        issuedAt: 10_011,
                        domain: 'internal',
                        type: 'RenewOrExpireLease',
                        turnId: 't_all_1',
                        action: 'renew',
                        expectedProducerEpoch: 1,
                        newLeaseExpiresAt: 99_999,
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_12_takeover',
                        issuedAt: 10_012,
                        domain: 'internal',
                        type: 'TakeoverTurn',
                        turnId: 't_all_1',
                        expectedCurrentEpoch: 1,
                        newProducerEpoch: 2,
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_12_takeover',
                        issuedAt: 10_012,
                        domain: 'internal',
                        type: 'TakeoverTurn',
                        turnId: 't_all_1',
                        expectedCurrentEpoch: 1,
                        newProducerEpoch: 3,
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_13_early_asst',
                        issuedAt: 10_013,
                        domain: 'producer',
                        type: 'UpsertMainAssistantPart',
                        turnId: 't_all_1',
                        producerEpoch: 2,
                        mainId: 'm_all_early',
                        partId: 'p_early',
                        content: enc('early_asst'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_13_early_asst',
                        issuedAt: 10_013,
                        domain: 'producer',
                        type: 'UpsertMainAssistantPart',
                        turnId: 't_all_1',
                        producerEpoch: 2,
                        mainId: 'm_all_early',
                        partId: 'p_early',
                        content: enc('early_asst_bad'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_14_summary',
                        issuedAt: 10_014,
                        domain: 'producer',
                        type: 'UpdateTurnSummary',
                        turnId: 't_all_1',
                        producerEpoch: 2,
                        summaryContent: enc('fin_sum'),
                        nextTurnStatus: 'finalizing',
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_14_summary',
                        issuedAt: 10_014,
                        domain: 'producer',
                        type: 'UpdateTurnSummary',
                        turnId: 't_all_1',
                        producerEpoch: 2,
                        summaryContent: enc('fin_sum_bad'),
                        nextTurnStatus: 'finalizing',
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_15_finalize',
                        issuedAt: 10_015,
                        domain: 'producer',
                        type: 'FinalizeTurn',
                        turnId: 't_all_1',
                        producerEpoch: 2,
                        manifest: {
                            ...manifestBase,
                            manifestDigest: computeFinalizationManifestDigest(manifestBase),
                        },
                        finalParts: [{ mainId: 'm_all_fin', partId: 'p_fin', content: enc('fin_part') }],
                        summaryContent: enc('done'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_15_finalize',
                        issuedAt: 10_015,
                        domain: 'producer',
                        type: 'FinalizeTurn',
                        turnId: 't_all_1',
                        producerEpoch: 2,
                        manifest: {
                            ...manifestBase,
                            manifestDigest: computeFinalizationManifestDigest(manifestBase),
                        },
                        finalParts: [{ mainId: 'm_all_fin', partId: 'p_fin', content: enc('fin_bad') }],
                        summaryContent: enc('done'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_16_delivery',
                        issuedAt: 10_016,
                        domain: 'internal',
                        type: 'RecordDeliveryIssue',
                        mainMessageId: 'm_u1',
                        issueCode: 'push_failed',
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_16_delivery',
                        issuedAt: 10_016,
                        domain: 'internal',
                        type: 'RecordDeliveryIssue',
                        mainMessageId: 'm_u1',
                        issueCode: 'other_issue',
                    },
                },
                {
                    // Also cover AbortTurn idempotency on a second turn
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_17_b2',
                        issuedAt: 10_017,
                        domain: 'producer',
                        type: 'BeginTurn',
                        turnId: 't_all_2',
                        producerEpoch: 1,
                        leaseExpiresAt: 15_000,
                        summaryContent: enc('t2'),
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_17_b2',
                        issuedAt: 10_017,
                        domain: 'producer',
                        type: 'BeginTurn',
                        turnId: 't_all_2',
                        producerEpoch: 1,
                        leaseExpiresAt: 15_000,
                        summaryContent: enc('t2_bad'),
                    },
                },
                {
                    cmd: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_18_abort',
                        issuedAt: 10_018,
                        domain: 'producer',
                        type: 'AbortTurn',
                        turnId: 't_all_2',
                        producerEpoch: 1,
                        terminalStatus: 'aborted',
                    },
                    tampered: {
                        sessionId: 'sess_all_cmds',
                        operationId: 'op_18_abort',
                        issuedAt: 10_018,
                        domain: 'producer',
                        type: 'AbortTurn',
                        turnId: 't_all_2',
                        producerEpoch: 1,
                        terminalStatus: 'failed',
                    },
                },
            ];

            for (const { cmd, tampered } of sequence) {
                clock += 5;
                const r1 = server.executeCommand(cmd);
                expect(r1.status, `${cmd.type} first execute`).toBe('applied');
                expect(r1.commandType).toBe(cmd.type);

                const wm1 = server.getSessionWatermark();
                const mainCount1 = server.getAllMainRows().length;
                const mainBcast1 = server.getMainBroadcastCount();
                const procBcast1 = server.getProcessBroadcastCount();

                // Retry identical command twice (with updated issuedAt)
                const r2 = server.executeCommand({ ...cmd, issuedAt: cmd.issuedAt + 500 });
                expect(r2).toEqual(r1);
                expect(server.getSessionWatermark()).toEqual(wm1);
                expect(server.getAllMainRows().length).toBe(mainCount1);
                expect(server.getMainBroadcastCount()).toBe(mainBcast1);
                expect(server.getProcessBroadcastCount()).toBe(procBcast1);

                // Tampered payload with same operationId -> 409 idempotency_conflict
                const rConflict = server.executeCommand(tampered);
                expect(rConflict.httpStatus).toBe(409);
                expect(rConflict.errorCode).toBe('idempotency_conflict');
                expect(server.getSessionWatermark()).toEqual(wm1);
                expect(server.getMainBroadcastCount()).toBe(mainBcast1);
            }
        });

        it('P0-1: commits Receipt BEFORE broadcasting so a throwing WS subscriber never breaks committed state or retries', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_throw_sub', now: () => 5000 });
            const remote = server.createRemoteSource();

            let seenEvents = 0;
            const sub = remote.subscribeMain('sess_throw_sub', (ev) => {
                if (ev.kind === 'row_upsert') {
                    seenEvents += 1;
                    throw new Error('boom from buggy WS subscriber');
                }
            });

            const cmd: ChatV2Command = {
                sessionId: 'sess_throw_sub',
                operationId: 'op_throw_safe',
                issuedAt: 5000,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_throw',
                content: enc('hello'),
            };
            const r1 = server.executeCommand(cmd);
            expect(r1.status).toBe('applied');
            expect(seenEvents).toBe(1);

            // Retry returns identical persisted receipt with ZERO extra broadcast!
            const r2 = server.executeCommand(cmd);
            expect(r2).toEqual(r1);
            expect(seenEvents).toBe(1);

            sub.unsubscribe();
        });
    });

    // ========================================================================
    // INV-06, INV-07 & P0-4
    // ========================================================================
    describe('INV-06, INV-07 & P0-4: Card ownership/epoch/terminal protection, decisionVersion separation & real lease expiry', () => {
        it('P0-4 regressions (Counterexamples #2 & #3): blocks stale epoch, wrong turnId, terminal turn, and terminal card revival, while preserving decisionVersion on content_update', () => {
            let clock = 10_000;
            const server = new ReferenceChatV2Server({ sessionId: 'sess_p04', now: () => clock });
            server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_b1',
                issuedAt: 10_000,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't1',
                producerEpoch: 1,
                leaseExpiresAt: 20_000,
                summaryContent: enc('s1'),
            });
            const created = server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_card_create',
                issuedAt: 10_010,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't1',
                producerEpoch: 1,
                cardId: 'card_1',
                cardState: 'preparing',
                landmark: 'preview',
                content: enc('preparing html'),
            });
            expect(created.status).toBe('applied');
            expect(created.result.decisionVersion).toBe(0);

            // Ordinary content_update bumps rowRevision WITHOUT bumping decisionVersion
            const enriched = server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_card_enrich',
                issuedAt: 10_020,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't1',
                producerEpoch: 1,
                cardId: 'card_1',
                cardState: 'preparing',
                mutationKind: 'content_update',
                content: enc('preparing html 50%'),
            });
            expect(enriched.status).toBe('applied');
            expect(enriched.result.rowRevision).toBe(2);
            expect(enriched.result.decisionVersion).toBe(0);

            // Takeover epoch 1 -> 2
            server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_takeover',
                issuedAt: 10_030,
                domain: 'internal',
                type: 'TakeoverTurn',
                turnId: 't1',
                expectedCurrentEpoch: 1,
                newProducerEpoch: 2,
            });

            // Counterexample #3: stale epoch 1 tries to update existing card (with or without turnId!)
            const staleCardUpdate = server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_stale_card_upd',
                issuedAt: 10_040,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't1',
                producerEpoch: 1,
                cardId: 'card_1',
                cardState: 'rejected',
                content: enc('stale hijack'),
            });
            expect(staleCardUpdate.httpStatus).toBe(409);
            expect(staleCardUpdate.errorCode).toBe('stale_producer_epoch');

            // Wrong turnId for existing card -> card_turn_mismatch
            const wrongTurnCard = server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_wrong_turn_card',
                issuedAt: 10_045,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_other',
                producerEpoch: 2,
                cardId: 'card_1',
                cardState: 'pending',
                content: enc('wrong turn'),
            });
            expect(wrongTurnCard.httpStatus).toBe(409);
            expect(wrongTurnCard.errorCode).toBe('card_turn_mismatch');

            // Epoch 2 resolves card
            const resolved = server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_resolve_card',
                issuedAt: 10_050,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't1',
                producerEpoch: 2,
                cardId: 'card_1',
                cardState: 'resolved',
                content: enc('ready'),
            });
            expect(resolved.status).toBe('applied');
            expect(resolved.result.decisionVersion).toBe(1);

            // Terminal card CANNOT be revived back to pending even while turn is active!
            const revivePending = server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_revive_card',
                issuedAt: 10_055,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't1',
                producerEpoch: 2,
                cardId: 'card_1',
                cardState: 'pending',
                content: enc('reopen'),
            });
            expect(revivePending.httpStatus).toBe(409);
            expect(revivePending.errorCode).toBe('terminal_card_conflict');

            // Finalize turn -> Counterexample #2: updating card after turn completed MUST be rejected!
            server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_fin',
                issuedAt: 10_060,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't1',
                producerEpoch: 2,
                manifest: {
                    finalizationId: 'f1',
                    turnId: 't1',
                    promotedParts: [],
                    terminalStatus: 'completed',
                    completedAt: 10_060,
                },
                finalParts: [],
                summaryContent: enc('done'),
            });

            const afterComplete = server.executeCommand({
                sessionId: 'sess_p04',
                operationId: 'op_after_complete',
                issuedAt: 10_070,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't1',
                producerEpoch: 2,
                cardId: 'card_1',
                cardState: 'pending',
                content: enc('reopen after complete'),
            });
            expect(afterComplete.httpStatus).toBe(409);
            expect(afterComplete.errorCode).toBe('terminal_turn_conflict');
        });

        it('P0-4 regression (Counterexample #11): RenewOrExpireLease refuses to interrupt an unexpired lease and succeeds only after server clock >= leaseExpiresAt', () => {
            let serverNow = 10_000;
            const server = new ReferenceChatV2Server({
                sessionId: 'sess_lease',
                now: () => serverNow,
            });
            server.executeCommand({
                sessionId: 'sess_lease',
                operationId: 'op_b',
                issuedAt: 10_000,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_lease',
                producerEpoch: 1,
                leaseExpiresAt: 20_000,
                summaryContent: enc('created'),
            });

            // Counterexample #11: serverNow (15_000) < leaseExpiresAt (20_000) -> MUST REJECT!
            serverNow = 15_000;
            const premature = server.executeCommand({
                sessionId: 'sess_lease',
                operationId: 'op_premature_expire',
                issuedAt: 15_000,
                domain: 'internal',
                type: 'RenewOrExpireLease',
                turnId: 't_lease',
                action: 'expire',
                expectedProducerEpoch: 1,
                expectedLeaseExpiresAt: 20_000,
                now: 99_999, // spoofed caller timestamp must NOT bypass server clock!
            });
            expect(premature.httpStatus).toBe(409);
            expect(premature.errorCode).toBe('lease_not_expired');
            expect(server.getSessionWatermark().activeTurnId).toBe('t_lease');

            // Advance authoritative server clock past leaseExpiresAt -> created -> interrupted succeeds!
            serverNow = 20_001;
            const expired = server.executeCommand({
                sessionId: 'sess_lease',
                operationId: 'op_real_expire',
                issuedAt: 20_001,
                domain: 'internal',
                type: 'RenewOrExpireLease',
                turnId: 't_lease',
                action: 'expire',
                expectedProducerEpoch: 1,
                expectedLeaseExpiresAt: 20_000,
            });
            expect(expired.status).toBe('applied');
            expect(server.getSessionWatermark().activeTurnId).toBeNull();
        });

        it('INV-06 & INV-07: covers failed terminal status, stale FinalizeTurn/UpsertProcessPart, and all terminal turns from Antigravity fixture', () => {
            const fixture = createAntigravityTakeoverAbortFixture();
            const server = replayFixtureOnServer(fixture);
            const oracle = evaluateNaiveOracle(fixture.oracleEvents);

            const oracleCardStates = oracle.getFinalCardStates();
            for (const row of server.getAllMainRows()) {
                if (row.itemType === 'card' && row.cardId) {
                    expect(isTerminalCardState(row.cardState!)).toBe(true);
                    expect(row.cardState).toBe(oracleCardStates.get(row.cardId));
                }
            }
            expect(server.getSessionWatermark().activeTurnId).toBeNull();

            // Also verify `failed` terminal turn rejects late running/finalize/upsertProcessPart
            server.executeCommand({
                sessionId: fixture.sessionId,
                operationId: 'op_b_fail',
                issuedAt: 1_700_000_400_000,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_failed',
                producerEpoch: 1,
                leaseExpiresAt: 1_700_000_500_000,
                summaryContent: enc('s'),
            });
            server.executeCommand({
                sessionId: fixture.sessionId,
                operationId: 'op_abort_fail',
                issuedAt: 1_700_000_400_010,
                domain: 'producer',
                type: 'AbortTurn',
                turnId: 't_failed',
                producerEpoch: 1,
                terminalStatus: 'failed',
            });

            const lateUpsert = server.executeCommand({
                sessionId: fixture.sessionId,
                operationId: 'op_late_upsert_failed',
                issuedAt: 1_700_000_400_020,
                domain: 'producer',
                type: 'UpsertProcessPart',
                turnId: 't_failed',
                producerEpoch: 1,
                part: { partId: 'p_late', partKind: 'text', content: enc('late') },
            });
            expect(lateUpsert.errorCode).toBe('terminal_turn_conflict');

            const lateFinalize = server.executeCommand({
                sessionId: fixture.sessionId,
                operationId: 'op_late_fin_failed',
                issuedAt: 1_700_000_400_030,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't_failed',
                producerEpoch: 1,
                manifest: {
                    finalizationId: 'f_late',
                    turnId: 't_failed',
                    promotedParts: [],
                    terminalStatus: 'completed',
                    completedAt: 1_700_000_400_030,
                },
                finalParts: [],
                summaryContent: enc('late'),
            });
            expect(lateFinalize.errorCode).toBe('terminal_turn_conflict');
        });
    });

    // ========================================================================
    // INV-08 & P1-3
    // ========================================================================
    describe('INV-08 & P1-3: Unexpanded turns hold zero v4:process subscriptions; before_seq never auto-expands; visitEpoch guards async races', () => {
        it('enforces on-demand process subscription and restricts auto-expand strictly to latest-page init + visitEpoch', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_inv08', now: () => 1000 });
            server.executeCommand({
                sessionId: 'sess_inv08',
                operationId: 'op_u1',
                issuedAt: 1,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_1',
                content: enc('u1'),
            });
            server.executeCommand({
                sessionId: 'sess_inv08',
                operationId: 'op_u2',
                issuedAt: 2,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_2',
                content: enc('u2'),
            });
            server.executeCommand({
                sessionId: 'sess_inv08',
                operationId: 'op_b1',
                issuedAt: 3,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_running',
                producerEpoch: 1,
                summaryContent: enc('running'),
            });
            server.executeCommand({
                sessionId: 'sess_inv08',
                operationId: 'op_p1',
                issuedAt: 4,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_running',
                producerEpoch: 1,
                parts: [{ partId: 'p1', partKind: 'reasoning', content: enc('thinking') }],
            });

            // P1-3: Fetching a `before_seq` historical page MUST NOT auto-expand or create a process subscription!
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_inv08',
                sessionId: 'sess_inv08',
                remote: server.createRemoteSource(),
            });
            await client.loadMainPage({ mode: 'before_seq', seq: 3, limit: 2 });
            expect(server.getActiveProcessSubscriptionCount()).toBe(0);
            expect(client.getActiveProcessSubscriptionTurnIds()).toEqual([]);

            // Latest page init DOES auto-expand the active `running` turn
            await client.loadMainPage({ mode: 'latest', limit: 10 });
            expect(server.getActiveSubscribedTurnIds()).toEqual(['t_running']);

            // Sub-states preserve expansion & subscription; navigate_away clears both!
            client.onSessionLifecycle('file_preview');
            client.onSessionLifecycle('approval_modal');
            client.onSessionLifecycle('app_background');
            expect(server.getActiveSubscribedTurnIds()).toEqual(['t_running']);

            client.onSessionLifecycle('navigate_away');
            expect(server.getActiveProcessSubscriptionCount()).toBe(0);

            // Async visitEpoch race: start slow expand, navigate_away mid-flight -> stale response MUST NOT re-subscribe!
            let releaseProcPage!: () => void;
            const gate = new Promise<void>((r) => {
                releaseProcPage = r;
            });
            const raceClient = new ReferenceChatV2Client({
                accountKey: 'acct_race',
                sessionId: 'sess_inv08',
                remote: server.createRemoteSource({
                    onProcessPageRequest: async () => {
                        await gate;
                    },
                }),
            });
            const expandPromise = raceClient.expandTurn('t_running');
            // Navigate away while getProcessPage is still in flight
            raceClient.onSessionLifecycle('navigate_away');
            releaseProcPage();
            await expandPromise;
            expect(server.getActiveProcessSubscriptionCount()).toBe(0);
            expect(raceClient.getActiveProcessSubscriptionTurnIds()).toEqual([]);

            client.dispose();
            raceClient.dispose();
        });
    });

    // ========================================================================
    // INV-09 & P1-4
    // ========================================================================
    describe('INV-09 & P1-4: L1 Coverage Map gaps are never bridged, P0-F boundary placeholders preserve readableThrough, and around_seq tail boundary is exact', () => {
        it('keeps disjoint coverage islands separate and carries accurate readableThroughAtBoundary on placeholders (P1-2)', async () => {
            const fixture = createLargeTurnLocalWindowFixture();
            const server = replayFixtureOnServer(fixture);
            const oracle = evaluateNaiveOracle(fixture.oracleEvents);
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_1',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
                l2MaxRows: 50,
            });

            await client.loadMainPage({ mode: 'around_seq', seq: 1, limit: 2 });
            await client.loadMainPage({ mode: 'latest', limit: 3 });

            const ranges = client.getCoverageRanges();
            expect(ranges).toHaveLength(2);
            expect(hasCoverageGapBetween(ranges, 1, 9)).toBe(true);

            const tailProj = client.getL2Projection(9);
            expect(tailProj.items.filter((i) => i.kind === 'main').map((i) => i.mainSeq)).toEqual([
                7, 8, 9,
            ]);

            // Expand turn_lt -> early process segments emit boundary placeholders carrying accurate readableThroughAtBoundary!
            await client.expandTurn('turn_lt');
            const expandedTail = client.getL2Projection(9);
            expect(expandedTail.missingBoundaryPlaceholders.length).toBeGreaterThan(0);

            // P1-2: When bottomVisibleIndex points ONLY at a leading process_boundary_placeholder (index 0),
            // resolveBottomVisibleReadableThrough MUST return `readableThroughAtBoundary` (> 0), NOT 0!
            const firstPlaceholder = expandedTail.items[0];
            expect(firstPlaceholder.kind).toBe('process_boundary_placeholder');
            if (firstPlaceholder.kind === 'process_boundary_placeholder') {
                const boundaryRt = resolveBottomVisibleReadableThrough(expandedTail.items, 0);
                expect(boundaryRt).toBe(firstPlaceholder.readableThroughAtBoundary);
                expect(boundaryRt).toBeGreaterThan(0);
                const vAtPlaceholder = computeUnreadBelowCount(
                    client.getTotalReadable(),
                    boundaryRt,
                );
                expect(vAtPlaceholder).toBe(
                    oracle.countUnreadBelowMainSeq(firstPlaceholder.afterMainSeq),
                );
            }

            // Coverage merge preserves conservative snapshotChangeSeq
            expect(
                mergeCoverageRanges(
                    [{ coveredFromSeq: 1, coveredToSeq: 5, snapshotChangeSeq: '10' }],
                    { coveredFromSeq: 5, coveredToSeq: 10, snapshotChangeSeq: '50' },
                ),
            ).toEqual([{ coveredFromSeq: 1, coveredToSeq: 10, snapshotChangeSeq: '10' }]);

            expect(
                selectContiguousL2MainWindow({
                    allMainRows: server.getAllMainRows(),
                    coverageRanges: ranges,
                    anchorSeq: 8,
                    maxRows: 100,
                }).rows.map((r) => r.mainSeq),
            ).toEqual([7, 8, 9]);

            client.dispose();
        });

        it('P1-4 regression: around_seq beyond tail returns tail window [5,6] (NOT [1,2]) on both main and process, plus head & empty session checks', () => {
            const emptyServer = new ReferenceChatV2Server({ sessionId: 'sess_empty', now: () => 1 });
            const emptyPage = emptyServer.queryMainPage({
                sessionId: 'sess_empty',
                mode: 'around_seq',
                seq: 10,
                limit: 2,
            });
            expect(emptyPage.items).toEqual([]);
            expect(emptyPage.anchorFound).toBe(false);

            const server = new ReferenceChatV2Server({ sessionId: 'sess_around', now: () => 100 });
            for (let i = 1; i <= 5; i++) {
                server.executeCommand({
                    sessionId: 'sess_around',
                    operationId: `op_u_${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_${i}`,
                    content: enc(`u${i}`),
                });
            }
            server.executeCommand({
                sessionId: 'sess_around',
                operationId: 'op_b1',
                issuedAt: 6,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't1',
                producerEpoch: 1,
                summaryContent: enc('t1'),
            });
            for (let p = 1; p <= 6; p++) {
                server.executeCommand({
                    sessionId: 'sess_around',
                    operationId: `op_p_${p}`,
                    issuedAt: 10 + p,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't1',
                    producerEpoch: 1,
                    parts: [{ partId: `p_${p}`, partKind: 'tool', content: enc(`p${p}`) }],
                });
            }

            // Main: 6 rows total -> around_seq=100, limit=2 MUST return [5, 6]
            const mainTail = server.queryMainPage({
                sessionId: 'sess_around',
                mode: 'around_seq',
                seq: 100,
                limit: 2,
            });
            expect(mainTail.anchorFound).toBe(false);
            expect(mainTail.items.map((r) => r.mainSeq)).toEqual([5, 6]);

            // Main: around_seq=1, limit=2 returns [1, 2]
            const mainHead = server.queryMainPage({
                sessionId: 'sess_around',
                mode: 'around_seq',
                seq: 1,
                limit: 2,
            });
            expect(mainHead.anchorFound).toBe(true);
            expect(mainHead.items.map((r) => r.mainSeq)).toEqual([1, 2]);

            // Process: 6 rows total -> around_seq=100, limit=2 MUST return [5, 6]
            const procTail = server.queryProcessPage({
                sessionId: 'sess_around',
                turnId: 't1',
                mode: 'around_seq',
                seq: 100,
                limit: 2,
            });
            expect(procTail.anchorFound).toBe(false);
            expect(procTail.items.map((r) => r.processSeq)).toEqual([5, 6]);
        });
    });

    // ========================================================================
    // INV-10, P0-3 & P0-5
    // ========================================================================
    describe('INV-10, P0-3 & P0-5: Dual-stream incremental convergence (ZERO full-page fallback!), cursor discipline & watermark monotonicity', () => {
        it('P0-3 regression (Counterexample #7): refreshing latest(2) after seq=1 redaction NEVER advances global appliedChangeCursor and catchUpMainChanges retrieves redacted seq=1', async () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const server = replayFixtureOnServer(fixture);
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_p03_main',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });

            // Initial cold load caches seq 1..6 at initial snapshotChangeSeq
            await client.loadMainPage({ mode: 'latest', limit: 50 });
            const initialCursor = client.getAppliedChangeCursor();
            const seq1Before = client.getAllCachedMainRows().find((r) => r.mainSeq === 1)!;

            // Server redacts seq=1 in-place (advancing mainChangeSeq)
            server.redactMainRowInPlace(seq1Before.id, enc('[redacted-by-mod]'));
            const serverLatestChangeSeq = server.getSessionWatermark().mainChangeSeq;
            expect(compareDecimalSeq(serverLatestChangeSeq, initialCursor)).toBe(1);

            // Client refreshes ONLY latest 2 rows (seq 5..6) -> coverage is still 1 contiguous range [1..6]!
            await client.loadMainPage({ mode: 'latest', limit: 2 });

            // Counterexample #7: appliedChangeCursor MUST NOT jump to serverLatestChangeSeq!
            expect(client.getAppliedChangeCursor()).toBe(initialCursor);
            expect(client.getNeedsMainCatchUp()).toBe(true);

            // Incremental catchUpMainChanges MUST fetch the redacted seq=1 row!
            const caught = await client.catchUpMainChanges();
            expect(caught.appliedCount).toBeGreaterThanOrEqual(1);
            expect(client.getAppliedChangeCursor()).toBe(serverLatestChangeSeq);
            const seq1After = client.getAllCachedMainRows().find((r) => r.mainSeq === 1)!;
            expect(seq1After.content.c).toBe('cipher([redacted-by-mod])');
            expect(seq1After.rowRevision).toBe(seq1Before.rowRevision + 1);

            client.dispose();
        });

        it('P0-3 regression (Counterexample #8): process WS dropping seq=2 halts applied cursor at 1 and catchUpProcessChanges() heals gap via getProcessChanges()', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_p03_proc', now: () => 1000 });
            server.executeCommand({
                sessionId: 'sess_p03_proc',
                operationId: 'op_b1',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_proc_gap',
                producerEpoch: 1,
                summaryContent: enc('s'),
            });

            let getProcessChangesCalls = 0;
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_proc_gap',
                sessionId: 'sess_p03_proc',
                remote: server.createRemoteSource({
                    onProcessChangesRequest: () => {
                        getProcessChangesCalls += 1;
                    },
                    interceptProcessWs: (ev, deliver) => {
                        // Drop processSeq=2!
                        if (ev.kind === 'row_upsert' && ev.row.processSeq === 2) {
                            return;
                        }
                        deliver(ev);
                    },
                }),
            });

            await client.loadMainPage({ mode: 'latest', limit: 20 });
            await client.expandTurn('t_proc_gap');

            // Emit 5 process steps live
            for (let i = 1; i <= 5; i++) {
                server.executeCommand({
                    sessionId: 'sess_p03_proc',
                    operationId: `op_p_${i}`,
                    issuedAt: 10 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_proc_gap',
                    producerEpoch: 1,
                    parts: [{ partId: `part_${i}`, partKind: 'tool', content: enc(`step_${i}`) }],
                });
            }

            // Counterexample #8: Local has [1,3,4,5]; applied cursor MUST stop at '1' (NOT '5'!), observed is '5'!
            expect(client.getCachedProcessRows('t_proc_gap').map((r) => r.processSeq)).toEqual([
                1, 3, 4, 5,
            ]);
            expect(client.getProcessAppliedCursor('t_proc_gap')).toBe('1');
            expect(client.getProcessObservedWatermark('t_proc_gap')).toBe('5');
            expect(client.getNeedsProcessCatchUp('t_proc_gap')).toBe(true);

            // Real incremental process catch-up calls getProcessChanges() and heals processSeq=2!
            const healed = await client.catchUpProcessChanges('t_proc_gap');
            expect(getProcessChangesCalls).toBeGreaterThanOrEqual(1);
            expect(healed.appliedCount).toBeGreaterThanOrEqual(1);
            expect(client.getCachedProcessRows('t_proc_gap').map((r) => r.processSeq)).toEqual([
                1, 2, 3, 4, 5,
            ]);
            expect(client.getProcessAppliedCursor('t_proc_gap')).toBe('5');
            expect(client.getNeedsProcessCatchUp('t_proc_gap')).toBe(false);

            client.dispose();
        });

        it('P0-3: waits for async delayed subscribe_ack barrier before getProcessPage and isolates stale expandGeneration', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_ack', now: () => 1000 });
            server.executeCommand({
                sessionId: 'sess_ack',
                operationId: 'op_b',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_ack',
                producerEpoch: 1,
                summaryContent: enc('s'),
            });
            server.executeCommand({
                sessionId: 'sess_ack',
                operationId: 'op_p1',
                issuedAt: 2,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_ack',
                producerEpoch: 1,
                parts: [{ partId: 'p1', partKind: 'reasoning', content: enc('step1') }],
            });

            const order: string[] = [];
            let deliverAck!: () => void;
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_ack',
                sessionId: 'sess_ack',
                remote: server.createRemoteSource({
                    interceptProcessWs: (ev, deliver) => {
                        if (ev.kind === 'subscribe_ack') {
                            deliverAck = () => {
                                order.push('ack_delivered');
                                deliver(ev);
                            };
                            return;
                        }
                        deliver(ev);
                    },
                    onProcessPageRequest: () => {
                        order.push('process_page_fetched');
                    },
                }),
            });

            await client.loadMainPage({ mode: 'latest', limit: 20 }, { allowAutoExpand: false });
            const expandPromise = client.expandTurn('t_ack');

            // Before ACK is delivered, getProcessPage MUST NOT have been called yet!
            await Promise.resolve();
            expect(order).toEqual([]);

            // Deliver ACK -> getProcessPage runs right after!
            deliverAck();
            await expandPromise;
            expect(order).toEqual(['ack_delivered', 'process_page_fetched']);
            expect(client.getCachedProcessRows('t_ack')).toHaveLength(1);

            client.dispose();
        });

        it('P0-3 regression (Counterexample #10): delayed older HTTP response NEVER regresses latestMainSeq, totalReadable, or latestTurn', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_wm_mono', now: () => 1000 });
            server.executeCommand({
                sessionId: 'sess_wm_mono',
                operationId: 'op_u1',
                issuedAt: 1,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_1',
                content: enc('u1'),
            });
            server.executeCommand({
                sessionId: 'sess_wm_mono',
                operationId: 'op_u2',
                issuedAt: 2,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_2',
                content: enc('u2'),
            });

            // Capture an older snapshot response BEFORE 4 more messages arrive
            const staleOldResponse = server.queryMainPage({
                sessionId: 'sess_wm_mono',
                mode: 'latest',
                limit: 2,
            });
            expect(staleOldResponse.latestMainSeq).toBe(2);
            expect(staleOldResponse.totalReadable).toBe(2);

            for (let i = 3; i <= 6; i++) {
                server.executeCommand({
                    sessionId: 'sess_wm_mono',
                    operationId: `op_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_${i}`,
                    content: enc(`u${i}`),
                });
            }

            let releaseOldReq!: () => void;
            const oldReqGate = new Promise<void>((r) => {
                releaseOldReq = r;
            });
            let reqNum = 0;

            const baseRemote = server.createRemoteSource();
            const remote = {
                ...baseRemote,
                getMainPage: async (q: Parameters<typeof baseRemote.getMainPage>[0]) => {
                    reqNum += 1;
                    if (reqNum === 1) {
                        await oldReqGate;
                        return staleOldResponse; // Slow older response returns AFTER req #2!
                    }
                    return baseRemote.getMainPage(q);
                },
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_mono',
                sessionId: 'sess_wm_mono',
                remote,
            });

            const slowOldPromise = client.loadMainPage({ mode: 'latest', limit: 2 });
            await client.loadMainPage({ mode: 'latest', limit: 6 }); // Newer response arrives first (seq=6, total=6)
            expect(client.getLatestMainSeq()).toBe(6);
            expect(client.getTotalReadable()).toBe(6);

            // Now slow old response (seq=2, total=2) arrives -> MUST NOT regress!
            releaseOldReq();
            await slowOldPromise;
            expect(client.getLatestMainSeq()).toBe(6);
            expect(client.getTotalReadable()).toBe(6);

            client.dispose();
        });

        it('INV-10 & P0-5: dual-stream shuffle/dup/drop fuzzing converges via ONLY incremental changes (0 getMainPage calls!) matching Server & Naive Oracle', async () => {
            const fixtures = [
                createClaudeToolOnlyFixture(),
                createClaudeMultiPartApprovalFixture(),
                createCodexBackgroundPreviewFixture(),
                createAntigravityTakeoverAbortFixture(),
                createEarlyAssistantTurnFixture(),
            ];

            for (let seed = 101; seed <= 115; seed++) {
                const rng = createSeededRng(seed);
                const fixture = fixtures[seed % fixtures.length];
                const server = replayFixtureOnServer(fixture);
                const oracle = evaluateNaiveOracle(fixture.oracleEvents);

                let mainPageCalls = 0;
                let mainChangesCalls = 0;
                let processChangesCalls = 0;

                const client = new ReferenceChatV2Client({
                    accountKey: 'acct_fuzz',
                    sessionId: fixture.sessionId,
                    remote: server.createRemoteSource({
                        onMainPageRequest: () => {
                            mainPageCalls += 1;
                        },
                        onMainChangesRequest: () => {
                            mainChangesCalls += 1;
                        },
                        onProcessChangesRequest: () => {
                            processChangesCalls += 1;
                        },
                    }),
                });

                // 1) Fault-inject MAIN WS stream (drop 35%, dup 30%, shuffle)
                const faultedMain: WsMainEvent[] = [];
                for (const ev of server.getMainBroadcastHistory()) {
                    if (rng() < 0.35) continue;
                    faultedMain.push(ev);
                    if (rng() < 0.3) faultedMain.push(ev);
                }
                for (const ev of seededShuffle(faultedMain, rng)) {
                    client.handleIncomingMainEvent(ev);
                    expect(
                        compareDecimalSeq(
                            client.getAppliedChangeCursor(),
                            client.getObservedHighWatermark(),
                        ),
                        `seed=${seed} appliedChangeCursor jumped past observedHighWatermark`,
                    ).toBeLessThanOrEqual(0);
                }

                // 2) Fault-inject PROCESS WS stream across all turns (drop 40%, dup 30%, shuffle)
                const faultedProc: WsProcessEvent[] = [];
                for (const ev of server.getProcessBroadcastHistory()) {
                    if (rng() < 0.4) continue;
                    faultedProc.push(ev);
                    if (rng() < 0.3) faultedProc.push(ev);
                }
                for (const ev of seededShuffle(faultedProc, rng)) {
                    client.handleIncomingProcessEvent(ev);
                }

                // 3) Heal strictly via incremental changes endpoints (NO loadMainPage fallback!)
                await client.catchUpMainChanges(3);
                for (const turnId of fixture.turnIds) {
                    await client.catchUpProcessChanges(turnId, 2);
                }

                // Assert NO full-page fallback was used!
                expect(mainPageCalls).toBe(0);
                expect(mainChangesCalls).toBeGreaterThanOrEqual(1);
                if (server.getProcessBroadcastHistory().length > 0) {
                    expect(processChangesCalls).toBeGreaterThanOrEqual(1);
                }

                // Deep equivalence: full main rows, process rows, watermarks, AND Oracle business state!
                expect(client.getAppliedChangeCursor(), `seed=${seed}`).toBe(
                    server.getSessionWatermark().mainChangeSeq,
                );
                expect(client.getAllCachedMainRows(), `seed=${seed}`).toEqual(server.getAllMainRows());
                for (const turnId of fixture.turnIds) {
                    expect(client.getCachedProcessRows(turnId), `seed=${seed} turn=${turnId}`).toEqual(
                        server.getTurnProcessRows(turnId),
                    );
                }

                // Project full expanded state directly from incrementally recovered L1 rows
                const procMap = new Map<string, TurnProcessWindowData>();
                for (const turnId of fixture.turnIds) {
                    procMap.set(turnId, { rows: client.getCachedProcessRows(turnId) });
                }
                const expandedSet = new Set(fixture.turnIds);
                const proj = projectTimeline({
                    sessionId: fixture.sessionId,
                    mainRows: client.getAllCachedMainRows(),
                    expandedTurnIds: expandedSet,
                    processByTurn: procMap,
                });
                const oracleState = oracle.getNormalizedBusinessState(expandedSet);
                expect(extractTimelineSignature(proj.items), `seed=${seed}`).toEqual(
                    oracleState.expandedTimeline.map((e) =>
                        e.kind === 'main' ? `M:${e.id}` : `P:${e.turnId}:${e.id}`,
                    ),
                );
                client.dispose();
            }
        });

        it('recovers cleanly when server returns requiresSnapshotReset', async () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const server = replayFixtureOnServer(fixture);
            server.advanceMinRetainedChangeSeq('5');

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_reset',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });
            const res = await client.catchUpMainChanges();
            expect(res.requiresSnapshotReset).toBe(true);
            expect(client.getAppliedChangeCursor()).toBe(server.getSessionWatermark().mainChangeSeq);
            expect(client.getAllCachedMainRows()).toEqual(server.getAllMainRows());
            client.dispose();
        });
    });

    // ========================================================================
    // INV-11 & P1-2
    // ========================================================================
    describe('INV-11 & P1-2: Background catch-up preserves anchor; restoreAnchor and bottomVisibleBoundary are strictly separated', () => {
        it('separates top restoreAnchor from bottomVisibleBoundary when computing v (P1-2) and resolves RestoringFrozen', () => {
            const fixture = createLargeTurnLocalWindowFixture();
            const server = replayFixtureOnServer(fixture);
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_p12',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });
            const allMain = server.getAllMainRows();
            const topAnchor = allMain[0]; // mainSeq=1, readableThrough=1
            const bottomVisibleRow = allMain[4]; // mainSeq=5, readableThrough=4

            // Pin top anchor at row 1 (`wasAtBottom = false`) while viewport bottom shows row 5!
            const savedHistory: ReadingPosition = {
                anchorMainId: topAnchor.id,
                anchorMainSeq: topAnchor.mainSeq,
                offsetFromVisibleTop: 120,
                latestSeqAtSave: allMain[allMain.length - 1].mainSeq,
                wasAtBottom: false,
                layoutSignature: 'ios:390:1',
                savedAt: 1000,
            };
            let state = resolveReadingPositionOnOpen({
                savedPosition: savedHistory,
                wasClearedCache: false,
                localCoverage: [
                    { coveredFromSeq: 1, coveredToSeq: allMain.length, snapshotChangeSeq: '20' },
                ],
                localMainRows: allMain,
                isOnline: true,
                latestKnownMainSeq: allMain.length,
                totalReadable: server.getSessionWatermark().totalReadable,
            });
            expect(state.mode).toBe('ReadingHistory');
            expect(state.anchorMainId).toBe(topAnchor.id);

            // Advance viewport bottom to row 5 WITHOUT moving top restoreAnchor!
            state = applyBackgroundSyncToReadingState(state, {
                remoteLatestMainSeq: allMain.length,
                remoteTotalReadable: server.getSessionWatermark().totalReadable,
                bottomVisibleBoundary: {
                    mainId: bottomVisibleRow.id,
                    mainSeq: bottomVisibleRow.mainSeq,
                    readableThrough: bottomVisibleRow.readableThrough,
                },
            });
            // P1-2: `v` uses bottomVisibleRow.readableThrough (NOT topAnchor.readableThrough)!
            expect(state.anchorMainId).toBe(topAnchor.id);
            expect(state.bottomVisibleBoundary.mainId).toBe(bottomVisibleRow.id);
            expect(state.unreadBelowCount).toBe(
                server.getSessionWatermark().totalReadable - bottomVisibleRow.readableThrough,
            );
            expect(state.unreadBelowCount).not.toBe(
                server.getSessionWatermark().totalReadable - topAnchor.readableThrough,
            );

            // 5 background messages arrive -> anchor stays pinned at topAnchor, v increases by 5!
            const prevV = state.unreadBelowCount;
            for (let i = 1; i <= 5; i++) {
                server.executeCommand({
                    sessionId: fixture.sessionId,
                    operationId: `op_bg_${i}`,
                    issuedAt: 5000 + i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_bg_${i}`,
                    content: enc(`bg_${i}`),
                });
            }
            const newWm = server.getSessionWatermark();
            state = applyBackgroundSyncToReadingState(state, {
                remoteLatestMainSeq: newWm.mainLatestSeq,
                remoteTotalReadable: newWm.totalReadable,
                latestMainRow: server.getAllMainRows().at(-1) ?? null,
            });
            expect(state.anchorMainId).toBe(topAnchor.id);
            expect(state.anchorMainSeq).toBe(topAnchor.mainSeq);
            expect(state.offsetFromVisibleTop).toBe(120);
            expect(state.unreadBelowCount).toBe(prevV + 5);

            // RestoringFrozen matrix: wasAtBottom=true with/without new remote messages
            const oldLatest = allMain[allMain.length - 1];
            const frozen = resolveReadingPositionOnOpen({
                savedPosition: {
                    anchorMainId: oldLatest.id,
                    anchorMainSeq: oldLatest.mainSeq,
                    offsetFromVisibleTop: 0,
                    latestSeqAtSave: oldLatest.mainSeq,
                    wasAtBottom: true,
                    layoutSignature: 'ios:390:1',
                    savedAt: 1000,
                },
                wasClearedCache: false,
                localCoverage: [
                    { coveredFromSeq: 1, coveredToSeq: oldLatest.mainSeq, snapshotChangeSeq: '20' },
                ],
                localMainRows: allMain,
                isOnline: true,
                latestKnownMainSeq: oldLatest.mainSeq,
                totalReadable: oldLatest.readableThrough,
            });
            expect(frozen.mode).toBe('RestoringFrozen');

            const noNew = reconcileRestoringFrozen(frozen, {
                remoteLatestMainSeq: oldLatest.mainSeq,
                remoteTotalReadable: oldLatest.readableThrough,
                anchorReadableThrough: oldLatest.readableThrough,
                anchorFoundOnServer: true,
                latestMainRow: oldLatest,
            });
            expect(noNew.mode).toBe('Following');
            expect(noNew.unreadBelowCount).toBe(0);

            const withNew = reconcileRestoringFrozen(frozen, {
                remoteLatestMainSeq: newWm.mainLatestSeq,
                remoteTotalReadable: newWm.totalReadable,
                anchorReadableThrough: oldLatest.readableThrough,
                anchorFoundOnServer: true,
                latestMainRow: server.getAllMainRows().at(-1) ?? null,
            });
            expect(withNew.mode).toBe('ReadingHistory');
            expect(withNew.anchorMainId).toBe(oldLatest.id);
            expect(withNew.unreadBelowCount).toBe(5);

            const jumped = transitionOnUserJumpOrBottomReach(withNew, {
                hasMoreNewer: false,
                coversLatestMainSeq: true,
                isAtBottom: true,
                latestMainRow: server.getAllMainRows().at(-1) ?? null,
                isJumpToLatestAction: true,
            });
            expect(jumped.mode).toBe('Following');
            expect(jumped.unreadBelowCount).toBe(0);

            client.dispose();
        });
    });

    // ========================================================================
    // INV-12 & P1-1
    // ========================================================================
    describe('INV-12 & P1-1: Clear Cache advances cacheEpoch, drops stale writes/decrypts, resets mainSub & expansionState, and receives next live seq=7 after reconnect', () => {
        it('P1-1 regression (Counterexample #9): after Clear Cache + reload + connectMain, client receives live seq=7 immediately and preserves drafts/outbox', async () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const server = replayFixtureOnServer(fixture);
            const sharedEpochStore = new PersistentCacheEpochStore();

            let releaseSlowPageFetch!: () => void;
            const slowPageGate = new Promise<void>((r) => {
                releaseSlowPageFetch = r;
            });

            const tabA = new ReferenceChatV2Client({
                accountKey: 'acct_p11',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource({
                    onMainPageRequest: async () => {
                        await slowPageGate;
                    },
                }),
                epochStore: sharedEpochStore,
            });
            const tabB = new ReferenceChatV2Client({
                accountKey: 'acct_p11',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
                epochStore: sharedEpochStore,
            });

            tabA.setUserDraft('draft_1', 'unsent user draft');
            tabA.enqueueOutboxCommand({
                sessionId: fixture.sessionId,
                operationId: 'op_outbox_1',
                issuedAt: 999,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_outbox_1',
                content: enc('pending send'),
            });

            // Tab B connects, loads seq 1..6, and manually expands turn_c2
            tabB.connectMain();
            await tabB.loadMainPage({ mode: 'latest', limit: 50 });
            await tabB.expandTurn('turn_c2');
            expect(tabB.getLatestMainSeq()).toBe(6);
            expect(tabB.getActiveProcessSubscriptionTurnIds()).toEqual(['turn_c2']);

            // Start slow fetch on tabA & capture old epoch
            const oldEpoch = tabA.getCacheEpoch();
            const oldRow = tabB.getAllCachedMainRows()[0];
            const inFlightFetch = tabA.loadMainPage({ mode: 'latest', limit: 50 });

            // Tab B triggers Clear Cache!
            const newEpoch = tabB.clearCache();
            expect(newEpoch).toBe(oldEpoch + 1);
            expect(tabB.getAllCachedMainRows()).toHaveLength(0);
            expect(tabB.getActiveProcessSubscriptionTurnIds()).toEqual([]);
            expect(tabB.getExpansionState().manualExpandedTurnIds).toEqual([]);

            // Release stale fetch + attempt stale guarded write + stale decrypt on Tab A
            releaseSlowPageFetch();
            await inFlightFetch;
            expect(tabA.commitGuardedL1Write(oldEpoch, server.getAllMainRows())).toBe(false);
            tabA.decryptPersistedMainRow(oldRow, oldEpoch);
            expect(tabA.getPersistedDecryptCacheKeys()).toHaveLength(0);
            expect(tabA.getAllCachedMainRows()).toHaveLength(0);

            // Drafts & Outbox survived
            expect(tabA.getUserDraft('draft_1')).toBe('unsent user draft');
            expect(tabA.getPendingOutbox()).toHaveLength(1);

            // Counterexample #9: Tab B reloads latest + calls connectMain(), then server appends seq=7 -> Tab B MUST receive seq=7 live!
            await tabB.loadMainPage({ mode: 'latest', limit: 50 });
            tabB.connectMain();
            server.executeCommand({
                sessionId: fixture.sessionId,
                operationId: 'op_seq7_after_clear',
                issuedAt: 9_999_999,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_seq7',
                mainId: 'm_seq7',
                content: enc('live message 7 after clear cache'),
            });
            expect(server.getSessionWatermark().mainLatestSeq).toBe(7);
            expect(tabB.getLatestMainSeq()).toBe(7);
            expect(tabB.getAllCachedMainRows().map((r) => r.mainSeq)).toContain(7);

            // Verify temporary disconnect() keeps cross-tab cacheEpoch listener alive
            tabB.disconnect();
            tabA.clearCache();
            expect(tabB.getAllCachedMainRows()).toHaveLength(0);

            tabA.dispose();
            tabB.dispose();
        });
    });

    // ========================================================================
    // INV-13 & P0-5
    // ========================================================================
    describe('INV-13 & P0-5: Live online, reconnect, clear-cache reload, and local far-jump produce identical full business state without masking', () => {
        it('converges full normalized business state across all 4 paths WITHOUT live re-pull or full far-jump scan', async () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const oracle = evaluateNaiveOracle(fixture.oracleEvents);

            let clock = 1_700_000_100_000;
            const server = new ReferenceChatV2Server({
                sessionId: fixture.sessionId,
                now: () => clock,
            });

            // Path 1: Real-time online client subscribed from empty session -> ZERO post-hoc loadMainPage!
            let liveMainPageCalls = 0;
            const liveClient = new ReferenceChatV2Client({
                accountKey: 'acct_p1',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource({
                    onMainPageRequest: () => {
                        liveMainPageCalls += 1;
                    },
                }),
            });
            liveClient.connectMain();

            // Execute first half of commands (including BeginTurn)
            const mid = Math.floor(fixture.commands.length / 2);
            for (let i = 0; i < mid; i++) {
                clock = Math.max(clock + 10, fixture.commands[i].issuedAt);
                server.executeCommand(fixture.commands[i]);
            }
            // Live client expands turn_c2 live during the turn
            await liveClient.expandTurn('turn_c2');

            // Path 2: Reconnect client loads midpoint, disconnects, misses rest, reconnects & catches up incrementally
            let reconnectMainPageCalls = 0;
            const reconnectClient = new ReferenceChatV2Client({
                accountKey: 'acct_p2',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource({
                    onMainPageRequest: () => {
                        reconnectMainPageCalls += 1;
                    },
                }),
            });
            await reconnectClient.loadMainPage({ mode: 'latest', limit: 50 });
            expect(reconnectMainPageCalls).toBe(1);

            // Execute second half of commands live
            for (let i = mid; i < fixture.commands.length; i++) {
                clock = Math.max(clock + 10, fixture.commands[i].issuedAt);
                server.executeCommand(fixture.commands[i]);
            }
            // Live client received EVERYTHING via WS — ZERO loadMainPage calls ever!
            expect(liveMainPageCalls).toBe(0);

            // Path 2 catches up strictly via incremental changes (NO second loadMainPage!)
            await reconnectClient.catchUpMainChanges(2);
            expect(reconnectMainPageCalls).toBe(1);
            await reconnectClient.expandTurn('turn_c2');

            // Path 3: Clear Cache + full reload from scratch
            const clearReloadClient = new ReferenceChatV2Client({
                accountKey: 'acct_p3',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });
            await clearReloadClient.loadMainPage({ mode: 'latest', limit: 50 });
            clearReloadClient.clearCache();
            await clearReloadClient.loadMainPage({ mode: 'latest', limit: 50 });
            await clearReloadClient.expandTurn('turn_c2');

            // Compare FULL normalized business state (content, rowRevision, cardState, decisionVersion, watermarks!)
            const liveState = normalizeProjectedState({
                items: liveClient.getL2Projection().items,
                totalReadable: liveClient.getTotalReadable(),
                latestMainSeq: liveClient.getLatestMainSeq(),
            });
            const reconnectState = normalizeProjectedState({
                items: reconnectClient.getL2Projection().items,
                totalReadable: reconnectClient.getTotalReadable(),
                latestMainSeq: reconnectClient.getLatestMainSeq(),
            });
            const clearReloadState = normalizeProjectedState({
                items: clearReloadClient.getL2Projection().items,
                totalReadable: clearReloadClient.getTotalReadable(),
                latestMainSeq: clearReloadClient.getLatestMainSeq(),
            });

            expect(liveState).toEqual(clearReloadState);
            expect(reconnectState).toEqual(clearReloadState);

            // Cross-check against Naive Oracle full business state
            const oracleFull = oracle.getNormalizedBusinessState(new Set(['turn_c2']));
            expect(liveState.totalReadable).toBe(oracleFull.totalReadable);
            expect(liveState.latestMainSeq).toBe(oracleFull.latestMainSeq);
            expect(
                liveState.entries.filter((e) => e.kind === 'main').map((e) => e.id),
            ).toEqual(oracle.getCollapsedMainIds());

            // Path 4: True local-window far-jump client (ONLY 1 around_seq page of 3 rows — NEVER downloads full history!)
            let farJumpPageCalls = 0;
            const farJumpClient = new ReferenceChatV2Client({
                accountKey: 'acct_p4',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource({
                    onMainPageRequest: () => {
                        farJumpPageCalls += 1;
                    },
                }),
            });
            await farJumpClient.loadMainPage({ mode: 'around_seq', seq: 3, limit: 3 });
            expect(farJumpPageCalls).toBe(1);
            expect(farJumpClient.getAllCachedMainRows().map((r) => r.mainSeq)).toEqual([2, 3, 4]);
            await farJumpClient.expandTurn('turn_c2');

            // R5: Verify far-jump's FULL visible projection (BOTH main AND process rows!) AND pendingSyncTurnIds
            // match the exact `[2..4]` slice of full live projection (ZERO duplicate promoted conclusions, ZERO false pending)!
            const farJumpProj = farJumpClient.getL2Projection(3);
            expect(farJumpProj.pendingSyncTurnIds).toEqual([]);
            const farJumpEntries = normalizeProjectedState({
                items: farJumpProj.items,
                totalReadable: farJumpClient.getTotalReadable(),
                latestMainSeq: farJumpClient.getLatestMainSeq(),
            }).entries;
            const liveSliceEntries = liveState.entries.filter((e) =>
                e.kind === 'main'
                    ? e.mainSeq >= 2 && e.mainSeq <= 4
                    : e.kind === 'process'
                      ? e.afterMainSeq >= 2 && e.afterMainSeq <= 4
                      : false,
            );
            expect(farJumpEntries).toEqual(liveSliceEntries);

            liveClient.dispose();
            reconnectClient.dispose();
            clearReloadClient.dispose();
            farJumpClient.dispose();
        });
    });

    // ========================================================================
    // INV-14 & P1-5
    // ========================================================================
    describe('INV-14 & P1-5: High-frequency process/lease/epoch isolation & ephemeral streaming triplet state machine', () => {
        it('keeps main rowRevision, mainChangeSeq, and v4:main broadcast count flat across high-frequency updates & ephemeral deltas', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_inv14', now: () => 3000 });
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_14',
                sessionId: 'sess_inv14',
                remote: server.createRemoteSource(),
            });

            server.executeCommand({
                sessionId: 'sess_inv14',
                operationId: 'op_begin',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_hf',
                capsuleMainId: 'm_cap_hf',
                producerEpoch: 1,
                leaseExpiresAt: 10_000,
                summaryContent: enc('init'),
            });
            server.executeCommand({
                sessionId: 'sess_inv14',
                operationId: 'op_first_step',
                issuedAt: 2,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_hf',
                producerEpoch: 1,
                parts: [{ partId: 'p0', partKind: 'reasoning', content: enc('start') }],
            });

            const capsuleBefore = server.getAllMainRows().find((r) => r.id === 'm_cap_hf')!;
            const wmBefore = server.getSessionWatermark();
            const mainBroadcastsBefore = server.getMainBroadcastCount();

            client.decryptPersistedMainRow(capsuleBefore, client.getCacheEpoch());
            const decryptKeysBefore = client.getPersistedDecryptCacheKeys();

            for (let i = 1; i <= 30; i++) {
                const res = server.executeCommand({
                    sessionId: 'sess_inv14',
                    operationId: `op_hf_batch_${i}`,
                    issuedAt: 10 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_hf',
                    producerEpoch: 1,
                    parts: [
                        {
                            partId: `p_${i}`,
                            partKind: i % 2 === 0 ? 'tool_result' : 'tool',
                            content: enc(`step ${i}`),
                        },
                    ],
                    leaseExpiresAt: 20_000 + i * 1000,
                });
                expect(res.status).toBe('applied');
            }

            for (let i = 1; i <= 10; i++) {
                const res = server.executeCommand({
                    sessionId: 'sess_inv14',
                    operationId: `op_hf_upsert_${i}`,
                    issuedAt: 100 + i,
                    domain: 'producer',
                    type: 'UpsertProcessPart',
                    turnId: 't_hf',
                    producerEpoch: 1,
                    part: {
                        partId: 'p_1',
                        partKind: 'tool_result',
                        content: enc(`streamed tool output v${i}`),
                    },
                });
                expect(res.status).toBe('applied');
            }

            for (let i = 1; i <= 5; i++) {
                const res = server.executeCommand({
                    sessionId: 'sess_inv14',
                    operationId: `op_hf_lease_${i}`,
                    issuedAt: 200 + i,
                    domain: 'internal',
                    type: 'RenewOrExpireLease',
                    turnId: 't_hf',
                    action: 'renew',
                    expectedProducerEpoch: 1,
                    newLeaseExpiresAt: 60_000 + i * 1000,
                });
                expect(res.status).toBe('applied');
            }

            const takeover = server.executeCommand({
                sessionId: 'sess_inv14',
                operationId: 'op_hf_takeover',
                issuedAt: 300,
                domain: 'internal',
                type: 'TakeoverTurn',
                turnId: 't_hf',
                expectedCurrentEpoch: 1,
                newProducerEpoch: 2,
                newLeaseExpiresAt: 90_000,
            });
            expect(takeover.status).toBe('applied');

            for (let d = 1; d <= 5; d++) {
                client.applyEphemeralStreamDelta({
                    sessionId: 'sess_inv14',
                    turnId: 't_hf',
                    partId: 'p_stream',
                    triplet: { streamEpoch: 1, deltaSeq: d, snapshotThroughDeltaSeq: 0 },
                    deltaCiphertext: `tok_${d}|`,
                    emittedAt: 400 + d,
                });
            }

            const capsuleAfter = server.getAllMainRows().find((r) => r.id === 'm_cap_hf')!;
            const wmAfter = server.getSessionWatermark();

            expect(capsuleAfter.rowRevision).toBe(capsuleBefore.rowRevision);
            expect(capsuleAfter.changeSeq).toBe(capsuleBefore.changeSeq);
            expect(wmAfter.mainChangeSeq).toBe(wmBefore.mainChangeSeq);
            expect(server.getMainBroadcastCount()).toBe(mainBroadcastsBefore);

            expect(capsuleAfter.turnControl!.lastProcessSeq).toBe(31);
            expect(BigInt(capsuleAfter.turnControl!.processChangeSeq)).toBeGreaterThan(40n);
            expect(capsuleAfter.turnControl!.producerEpoch).toBe(2);
            expect(capsuleAfter.turnControl!.leaseExpiresAt).toBe(90_000);

            expect(client.getEphemeralStreamSlot('t_hf', 'p_stream')?.lastAppliedDeltaSeq).toBe(5);
            expect(client.getPersistedDecryptCacheKeys()).toEqual(decryptKeysBefore);

            client.dispose();
        });

        it('P1-5: ephemeral streaming triplet handles delta gap -> awaiting_checkpoint -> checkpoint replacement + buffered drain -> higher epoch takeover -> terminal clear', () => {
            let slot = createInitialEphemeralStreamState(1);

            // Delta 1 arrives normally
            slot = reduceEphemeralStreamState(slot, {
                sessionId: 's1',
                turnId: 't1',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 1, snapshotThroughDeltaSeq: 0 },
                deltaCiphertext: 'Hello',
                emittedAt: 1,
            });
            expect(slot.status).toBe('streaming');
            expect(slot.assembledPayload).toBe('Hello');
            expect(slot.lastAppliedDeltaSeq).toBe(1);

            // Delta 2 dropped! Delta 3 & 4 arrive out-of-order -> gap detected, buffered without corrupting text!
            slot = reduceEphemeralStreamState(slot, {
                sessionId: 's1',
                turnId: 't1',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 4, snapshotThroughDeltaSeq: 0 },
                deltaCiphertext: '!',
                emittedAt: 4,
            });
            expect(slot.status).toBe('awaiting_checkpoint');
            expect(slot.assembledPayload).toBe('Hello');
            expect(slot.lastAppliedDeltaSeq).toBe(1);

            // Checkpoint covering through deltaSeq=3 arrives -> atomically replaces text & drains buffered delta 4!
            slot = reduceEphemeralStreamState(slot, {
                sessionId: 's1',
                turnId: 't1',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 3, snapshotThroughDeltaSeq: 3 },
                checkpointCiphertext: 'Hello World',
                emittedAt: 5,
            });
            expect(slot.status).toBe('streaming');
            expect(slot.assembledPayload).toBe('Hello World!');
            expect(slot.lastAppliedDeltaSeq).toBe(4);
            expect(slot.snapshotThroughDeltaSeq).toBe(3);

            // Higher streamEpoch=2 takeover resets slot cleanly
            slot = reduceEphemeralStreamState(slot, {
                sessionId: 's1',
                turnId: 't1',
                partId: 'p1',
                triplet: { streamEpoch: 2, deltaSeq: 1, snapshotThroughDeltaSeq: 1 },
                checkpointCiphertext: 'Recovered Epoch 2',
                emittedAt: 6,
            });
            expect(slot.streamEpoch).toBe(2);
            expect(slot.assembledPayload).toBe('Recovered Epoch 2');

            // Stale frame from lower streamEpoch=1 is strictly ignored!
            slot = reduceEphemeralStreamState(slot, {
                sessionId: 's1',
                turnId: 't1',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 99, snapshotThroughDeltaSeq: 99 },
                checkpointCiphertext: 'STALE EPOCH 1 GARBAGE',
                emittedAt: 7,
            });
            expect(slot.streamEpoch).toBe(2);
            expect(slot.assembledPayload).toBe('Recovered Epoch 2');

            // Terminal status clears ephemeral slot cleanly and sets tombstone (R9)
            slot = clearEphemeralStreamState(slot, { turnTerminated: true });
            expect(slot.status).toBe('cleared');
            expect(slot.assembledPayload).toBe('');
            expect(slot.closedThroughStreamEpoch).toBe(2);
            expect(slot.turnTerminated).toBe(true);

            // R9: Late same-epoch (2), lower-epoch (1), or even higher-epoch (3) frame after turn termination MUST stay cleared!
            for (const ep of [1, 2, 3]) {
                slot = reduceEphemeralStreamState(slot, {
                    sessionId: 's1',
                    turnId: 't1',
                    partId: 'p1',
                    triplet: { streamEpoch: ep, deltaSeq: 1, snapshotThroughDeltaSeq: 0 },
                    deltaCiphertext: 'late_after_terminal',
                    emittedAt: 10 + ep,
                });
                expect(slot.status).toBe('cleared');
                expect(slot.assembledPayload).toBe('');
            }
        });
    });

    // ========================================================================
    // P1-7 & R10: Raw Provider Event Samples (Real Extraction + Negative Mutations)
    // ========================================================================
    describe('P1-7, R10 & Randomized Valid Business Scenarios: Raw Provider samples & seed-replayable random scenarios', () => {
        it('R10: genuinely extracts routing facts from raw Claude, Codex, and ACP/Gemini events AND fails when rawEvents is emptied or truncated', () => {
            const samples = createRawProviderEventSamples();
            expect(samples).toHaveLength(3);

            for (const sample of samples) {
                const extracted = extractRawProviderRoutingFacts(sample.provider, sample.rawEvents);
                expect(extracted, sample.sampleName).toEqual(sample.expectedV2Routing);

                // R10 negative mutation 1: Emptying rawEvents MUST NOT match expectedV2Routing!
                const emptyExtracted = extractRawProviderRoutingFacts(sample.provider, []);
                expect(emptyExtracted, `${sample.sampleName} empty mutation`).not.toEqual(
                    sample.expectedV2Routing,
                );

                // R10 negative mutation 2: Deleting the final key event MUST break equality!
                const truncatedExtracted = extractRawProviderRoutingFacts(
                    sample.provider,
                    sample.rawEvents.slice(0, -1),
                );
                expect(truncatedExtracted, `${sample.sampleName} truncated mutation`).not.toEqual(
                    sample.expectedV2Routing,
                );
            }
        });

        it('verifies 5 deterministic randomized multi-turn business scenarios (seeds 501..505) end-to-end against Naive Oracle', () => {
            for (const seed of [501, 502, 503, 504, 505]) {
                const scenario = generateRandomValidScenario(seed, 3);
                const server = replayFixtureOnServer(scenario);
                const oracle = evaluateNaiveOracle(scenario.oracleEvents);

                const allMain = server.getAllMainRows();
                const expandedSet = new Set(scenario.turnIds);
                const procMap = buildProcessMapFromServer(server, scenario.turnIds);
                const proj = projectTimeline({
                    sessionId: scenario.sessionId,
                    mainRows: allMain,
                    expandedTurnIds: expandedSet,
                    processByTurn: procMap,
                });

                const oracleState = oracle.getNormalizedBusinessState(expandedSet);
                expect(allMain.map((r) => r.id), `seed=${seed}`).toEqual(
                    oracle.getCollapsedMainIds(),
                );
                expect(server.getSessionWatermark().totalReadable, `seed=${seed}`).toBe(
                    oracleState.totalReadable,
                );
                expect(extractTimelineSignature(proj.items), `seed=${seed}`).toEqual(
                    oracleState.expandedTimeline.map((e) =>
                        e.kind === 'main' ? `M:${e.id}` : `P:${e.turnId}:${e.id}`,
                    ),
                );
                // Every card in terminal turns matches Oracle state & decisionVersion
                for (const row of allMain) {
                    if (row.itemType === 'card' && row.cardId) {
                        expect(row.cardState, `seed=${seed} card=${row.cardId}`).toBe(
                            oracleState.cardStates[row.cardId].state,
                        );
                        expect(row.decisionVersion, `seed=${seed} card=${row.cardId}`).toBe(
                            oracleState.cardStates[row.cardId].decisionVersion,
                        );
                    }
                }
            }
        });
    });

    // ========================================================================
    // P0-5: Minimal Mutation Self-Check Suite (Proves Tests Reliably FAIL When Broken!)
    // ========================================================================
    describe('P0-5 Mutation Self-Check: Disabling WS handling, incremental catch-up, or cursor discipline MUST cause invariant checks to FAIL', () => {
        async function runLiveAndCatchupAssertion(mutants: {
            disableMainWs?: boolean;
            disableProcessWs?: boolean;
            disableCatchUp?: boolean;
            falselyAdvanceCursorOnPartialLatest?: boolean;
        }): Promise<void> {
            const fixture = createClaudeMultiPartApprovalFixture();
            let clock = 1_700_000_100_000;
            const server = new ReferenceChatV2Server({
                sessionId: fixture.sessionId,
                now: () => clock,
            });

            const baseRemote = server.createRemoteSource();
            const remote = {
                ...baseRemote,
                subscribeMain: (sid: string, listener: (ev: WsMainEvent) => void) =>
                    baseRemote.subscribeMain(sid, (ev) => {
                        if (mutants.disableMainWs && ev.kind === 'row_upsert') return;
                        listener(ev);
                    }),
                subscribeProcess: (
                    sid: string,
                    turnId: string,
                    listener: (ev: WsProcessEvent) => void,
                ) =>
                    baseRemote.subscribeProcess(sid, turnId, (ev) => {
                        if (mutants.disableProcessWs && ev.kind === 'row_upsert') return;
                        listener(ev);
                    }),
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_mut',
                sessionId: fixture.sessionId,
                remote,
            });
            client.connectMain();

            // Run first 2 commands (user + BeginTurn), expand turn_c2, then run rest live!
            for (let i = 0; i < 2; i++) {
                clock = Math.max(clock + 10, fixture.commands[i].issuedAt);
                server.executeCommand(fixture.commands[i]);
            }
            await client.expandTurn('turn_c2');
            for (let i = 2; i < fixture.commands.length; i++) {
                clock = Math.max(clock + 10, fixture.commands[i].issuedAt);
                server.executeCommand(fixture.commands[i]);
            }

            // Live client must have converged BOTH main & process via WS without calling loadMainPage!
            if (client.getAllCachedMainRows().length !== server.getAllMainRows().length) {
                throw new Error('MUTATION_CAUGHT: main WS broken');
            }
            if (
                client.getCachedProcessRows('turn_c2').length !==
                server.getTurnProcessRows('turn_c2').length
            ) {
                throw new Error('MUTATION_CAUGHT: process WS broken');
            }

            // Now test incremental catch-up on a redaction + partial latest refresh
            const seq1 = server.getAllMainRows()[0];
            server.redactMainRowInPlace(seq1.id, enc('[redacted-mutant-check]'));

            // Simulate a second client that only had pre-redaction rows and drops live WS
            const catchUpClient = new ReferenceChatV2Client({
                accountKey: 'acct_mut_2',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });
            // Seed pre-redaction main rows (revision 1) at cursor = serverBeforeRedaction
            const staleCopy = server.getAllMainRows().map((r) =>
                r.id === seq1.id ? { ...r, content: enc('old'), rowRevision: 1, changeSeq: '1' } : r,
            );
            catchUpClient.commitGuardedL1Write(catchUpClient.getCacheEpoch(), staleCopy);

            if (mutants.falselyAdvanceCursorOnPartialLatest) {
                // Inject the old buggy behavior: advance cursor to latest snapshot on partial page
                await catchUpClient.loadMainPage({ mode: 'latest', limit: 2 });
                (catchUpClient as unknown as { appliedChangeCursor: string }).appliedChangeCursor =
                    server.getSessionWatermark().mainChangeSeq;
            }
            if (!mutants.disableCatchUp) {
                await catchUpClient.catchUpMainChanges();
            }

            const recoveredSeq1 = catchUpClient.getAllCachedMainRows().find((r) => r.id === seq1.id);
            if (recoveredSeq1?.content.c !== 'cipher([redacted-mutant-check])') {
                throw new Error('MUTATION_CAUGHT: incremental catch-up missed seq=1 redaction');
            }

            client.dispose();
            catchUpClient.dispose();
        }

        it('passes cleanly when no mutation is injected', async () => {
            await expect(runLiveAndCatchupAssertion({})).resolves.toBeUndefined();
        });

        it('FAILS when main WS handling is disabled', async () => {
            await expect(runLiveAndCatchupAssertion({ disableMainWs: true })).rejects.toThrow(
                'MUTATION_CAUGHT: main WS broken',
            );
        });

        it('FAILS when process WS handling is disabled', async () => {
            await expect(runLiveAndCatchupAssertion({ disableProcessWs: true })).rejects.toThrow(
                'MUTATION_CAUGHT: process WS broken',
            );
        });

        it('FAILS when incremental catch-up is disabled', async () => {
            await expect(runLiveAndCatchupAssertion({ disableCatchUp: true })).rejects.toThrow(
                'MUTATION_CAUGHT: incremental catch-up missed seq=1 redaction',
            );
        });

        it('FAILS when appliedChangeCursor is falsely advanced on partial latest page', async () => {
            await expect(
                runLiveAndCatchupAssertion({ falselyAdvanceCursorOnPartialLatest: true }),
            ).rejects.toThrow('MUTATION_CAUGHT: incremental catch-up missed seq=1 redaction');
        });

        it('R11: FAILS purely on final business state comparison when catchUpMainChanges is stubbed to a no-op (zero call-count assertions)', async () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const server = replayFixtureOnServer(fixture);
            const oracle = evaluateNaiveOracle(fixture.oracleEvents);

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_noop_catchup',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });
            // Feed ONLY half the WS events (dropping the rest)
            const history = server.getMainBroadcastHistory();
            for (let i = 0; i < history.length; i += 2) {
                client.handleIncomingMainEvent(history[i]);
            }
            // Stub catchUpMainChanges to a no-op (does not even inspect call count!)
            const noOpCatchUp = async () => ({ appliedCount: 0, requiresSnapshotReset: false });
            await noOpCatchUp();

            // Pure final business state comparison against Server & Oracle MUST fail!
            const finalIds = client.getAllCachedMainRows().map((r) => r.id);
            expect(finalIds).not.toEqual(oracle.getCollapsedMainIds());

            // Real catchUpMainChanges converges final business state to 100% equality!
            await client.catchUpMainChanges(2);
            expect(client.getAllCachedMainRows()).toEqual(server.getAllMainRows());
            expect(client.getAllCachedMainRows().map((r) => r.id)).toEqual(
                oracle.getCollapsedMainIds(),
            );
            client.dispose();
        });
    });

    // ========================================================================
    // Round 2 Audit Closeout Regressions (R1 ~ R11)
    // ========================================================================
    describe('Round 2 Audit Regressions (R1 ~ R11)', () => {
        it('R1: concurrent cold-start race never regresses appliedChangeCursor when stale response arrives after newer response', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_r1', now: () => 1000 });
            for (let i = 1; i <= 2; i++) {
                server.executeCommand({
                    sessionId: 'sess_r1',
                    operationId: `op_r1_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_r1_${i}`,
                    content: enc(`u${i}`),
                });
            }
            const staleSnapshot = server.queryMainPage({
                sessionId: 'sess_r1',
                mode: 'latest',
                limit: 2,
            });
            expect(staleSnapshot.snapshotChangeSeq).toBe('2');

            // Advance server to changeSeq = 11
            for (let i = 3; i <= 11; i++) {
                server.executeCommand({
                    sessionId: 'sess_r1',
                    operationId: `op_r1_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_r1_${i}`,
                    content: enc(`u${i}`),
                });
            }
            expect(server.getSessionWatermark().mainChangeSeq).toBe('11');

            let releaseOld!: () => void;
            const oldGate = new Promise<void>((r) => {
                releaseOld = r;
            });
            let callIndex = 0;
            const baseRemote = server.createRemoteSource();
            const remote = {
                ...baseRemote,
                getMainPage: async (q: Parameters<typeof baseRemote.getMainPage>[0]) => {
                    callIndex += 1;
                    if (callIndex === 1) {
                        await oldGate;
                        return staleSnapshot;
                    }
                    return baseRemote.getMainPage(q);
                },
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_r1',
                sessionId: 'sess_r1',
                remote,
            });

            // Launch TWO concurrent cold-start requests on empty cache
            const pOld = client.loadMainPage({ mode: 'latest', limit: 2 });
            const pNew = client.loadMainPage({ mode: 'latest', limit: 20 });

            // Newer request completes first -> appliedChangeCursor = '11'
            await pNew;
            expect(client.getAppliedChangeCursor()).toBe('11');
            expect(client.getLatestMainSeq()).toBe(11);

            // Stale older response arrives second -> appliedChangeCursor MUST STAY '11' (NEVER regress to '2'!)
            releaseOld();
            await pOld;
            expect(client.getAppliedChangeCursor()).toBe('11');
            expect(client.getLatestMainSeq()).toBe(11);
            expect(client.getTotalReadable()).toBe(11);

            client.dispose();
        });

        it('R2: main requiresSnapshotReset evicts unverified stale rows outside reloaded window so seq=1 redaction is never served stale', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_r2', now: () => 2000 });
            for (let i = 1; i <= 60; i++) {
                server.executeCommand({
                    sessionId: 'sess_r2',
                    operationId: `op_r2_${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_r2_${i}`,
                    mainId: `m_r2_${i}`,
                    content: enc(`msg_${i}`),
                });
            }

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_r2',
                sessionId: 'sess_r2',
                remote: server.createRemoteSource(),
                l2MaxRows: 50,
            });

            // Cache all 60 messages at cursor = 60
            await client.loadMainPage({ mode: 'latest', limit: 60 });
            expect(client.getAllCachedMainRows()).toHaveLength(60);
            expect(client.getAppliedChangeCursor()).toBe('60');
            client.decryptPersistedMainRow(
                client.getAllCachedMainRows()[0],
                client.getCacheEpoch(),
            );

            // Server redacts seq=1 (changeSeq=61) and compacts retention to minRetainedChangeSeq=61
            server.redactMainRowInPlace('m_r2_1', enc('[redacted-r2]'));
            server.advanceMinRetainedChangeSeq('61');

            // Catch-up triggers requiresSnapshotReset and reloads ONLY latest 50 ([11..60])
            const resetResult = await client.catchUpMainChanges();
            expect(resetResult.requiresSnapshotReset).toBe(true);
            expect(client.getAppliedChangeCursor()).toBe('61');

            // R2: Unverified stale seq 1..10 MUST BE EVICTED from L1 & Coverage Map (never kept as valid [1..60]!)
            expect(client.getCoverageRanges()).toEqual([
                { coveredFromSeq: 11, coveredToSeq: 60, snapshotChangeSeq: '61' },
            ]);
            expect(client.getAllCachedMainRows().find((r) => r.mainSeq === 1)).toBeUndefined();

            // Scrolling up via before_seq=11 fetches fresh redacted seq=1 from server!
            await client.loadMainPage({ mode: 'before_seq', seq: 11, limit: 20 });
            const seq1 = client.getAllCachedMainRows().find((r) => r.mainSeq === 1)!;
            expect(seq1.content.c).toBe('cipher([redacted-r2])');
            expect(seq1.rowRevision).toBe(2);

            client.dispose();
        });

        it('R3: process collapse & tail-only re-expand never skips older process row 1 updates (both incremental & reset)', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_r3', now: () => 3000 });
            server.executeCommand({
                sessionId: 'sess_r3',
                operationId: 'op_r3_b',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_r3',
                producerEpoch: 1,
                summaryContent: enc('s'),
            });
            for (let i = 1; i <= 5; i++) {
                server.executeCommand({
                    sessionId: 'sess_r3',
                    operationId: `op_r3_p${i}`,
                    issuedAt: 10 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_r3',
                    producerEpoch: 1,
                    parts: [{ id: `proc_r3_${i}`, partId: `part_${i}`, partKind: 'tool', content: enc(`v1_${i}`) }],
                });
            }

            let processChangesCalls = 0;
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_r3',
                sessionId: 'sess_r3',
                remote: server.createRemoteSource({
                    onProcessChangesRequest: () => {
                        processChangesCalls += 1;
                    },
                }),
            });

            // 1) Expand and cache all 5 process rows (cursor = '5')
            await client.loadMainPage({ mode: 'latest', limit: 20 }, { allowAutoExpand: false });
            await client.expandTurn('t_r3', 10);
            expect(client.getCachedProcessRows('t_r3')).toHaveLength(5);
            expect(client.getProcessAppliedCursor('t_r3')).toBe('5');

            // 2) Collapse turn
            client.collapseTurn('t_r3');

            // 3) Server updates process row 1 (`processChangeSeq` becomes '6')
            server.executeCommand({
                sessionId: 'sess_r3',
                operationId: 'op_r3_upd_1',
                issuedAt: 50,
                domain: 'producer',
                type: 'UpsertProcessPart',
                turnId: 't_r3',
                producerEpoch: 1,
                part: { partId: 'part_1', partKind: 'tool_result', content: enc('v2_updated_1') },
            });

            // 4) Re-expand with tail-only limit=2 (fetches only [4, 5]):
            // R3: Must NOT falsely skip row 1; getProcessChanges() heals row 1!
            await client.expandTurn('t_r3', 2);
            expect(processChangesCalls).toBeGreaterThanOrEqual(1);
            const row1 = client.getCachedProcessRows('t_r3').find((r) => r.processSeq === 1)!;
            expect(row1.content.c).toBe('cipher(v2_updated_1)');
            expect(row1.rowRevision).toBe(2);
            expect(client.getProcessAppliedCursor('t_r3')).toBe('6');

            // 5) Symmetric process requiresSnapshotReset: collapse, update row 1 again (cs=7), compact minRetained=7,
            // re-expand with limit=2 -> stale row 1 MUST be evicted (not served with stale v2 text)!
            client.collapseTurn('t_r3');
            server.executeCommand({
                sessionId: 'sess_r3',
                operationId: 'op_r3_upd_1_v3',
                issuedAt: 60,
                domain: 'producer',
                type: 'UpsertProcessPart',
                turnId: 't_r3',
                producerEpoch: 1,
                part: { partId: 'part_1', partKind: 'tool_result', content: enc('v3_compacted_1') },
            });
            server.advanceProcessMinRetainedChangeSeq('t_r3', '7');
            await client.expandTurn('t_r3', 2);
            // Only freshly verified tail rows [4, 5] remain; stale row 1 was evicted!
            expect(client.getCachedProcessRows('t_r3').map((r) => r.processSeq)).toEqual([4, 5]);
            expect(client.getProcessCoverageRanges('t_r3')).toEqual([
                { coveredFromProcessSeq: 4, coveredToProcessSeq: 5, snapshotProcessChangeSeq: '7' },
            ]);

            client.dispose();
        });

        it('R4: repeated expandTurn (auto+manual, concurrent, sequential, collapse+re-expand) keeps process WS live and delivers new process rows', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_r4', now: () => 4000 });
            server.executeCommand({
                sessionId: 'sess_r4',
                operationId: 'op_r4_b',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_r4',
                producerEpoch: 1,
                summaryContent: enc('s'),
            });
            server.executeCommand({
                sessionId: 'sess_r4',
                operationId: 'op_r4_p1',
                issuedAt: 2,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_r4',
                producerEpoch: 1,
                parts: [{ partId: 'p1', partKind: 'reasoning', content: enc('p1') }],
            });

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_r4',
                sessionId: 'sess_r4',
                remote: server.createRemoteSource(),
            });

            // 1) Auto-expand via latest page + manual expandTurn
            await client.loadMainPage({ mode: 'latest', limit: 20 });
            await client.expandTurn('t_r4');
            expect(server.getActiveProcessSubscriptionCount('t_r4')).toBe(1);

            server.executeCommand({
                sessionId: 'sess_r4',
                operationId: 'op_r4_p2',
                issuedAt: 3,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_r4',
                producerEpoch: 1,
                parts: [{ partId: 'p2', partKind: 'tool', content: enc('p2_after_auto_manual') }],
            });
            expect(client.getCachedProcessRows('t_r4').map((r) => r.partId)).toEqual(['p1', 'p2']);

            // 2) Sequential duplicate expandTurn calls
            await client.expandTurn('t_r4');
            await client.expandTurn('t_r4');
            server.executeCommand({
                sessionId: 'sess_r4',
                operationId: 'op_r4_p3',
                issuedAt: 4,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_r4',
                producerEpoch: 1,
                parts: [{ partId: 'p3', partKind: 'tool', content: enc('p3_after_seq_dup') }],
            });
            expect(client.getCachedProcessRows('t_r4').map((r) => r.partId)).toEqual([
                'p1',
                'p2',
                'p3',
            ]);

            // 3) Collapse & concurrent Promise.all([expandTurn, expandTurn])
            client.collapseTurn('t_r4');
            expect(server.getActiveProcessSubscriptionCount('t_r4')).toBe(0);
            await Promise.all([client.expandTurn('t_r4'), client.expandTurn('t_r4')]);
            expect(server.getActiveProcessSubscriptionCount('t_r4')).toBe(1);

            server.executeCommand({
                sessionId: 'sess_r4',
                operationId: 'op_r4_p4',
                issuedAt: 5,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_r4',
                producerEpoch: 1,
                parts: [{ partId: 'p4', partKind: 'tool_result', content: enc('p4_after_concurrent') }],
            });
            expect(client.getCachedProcessRows('t_r4').map((r) => r.partId)).toEqual([
                'p1',
                'p2',
                'p3',
                'p4',
            ]);

            client.dispose();
        });

        it('R5: around_seq far-jump hides promoted conclusions outside L2 window with zero pending, while missing in-window targets still trigger pending', async () => {
            const fixture = createClaudeMultiPartApprovalFixture();
            const server = replayFixtureOnServer(fixture);

            const fullClient = new ReferenceChatV2Client({
                accountKey: 'acct_r5_full',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });
            await fullClient.loadMainPage({ mode: 'latest', limit: 50 });
            await fullClient.expandTurn('turn_c2');
            const fullProj = fullClient.getL2Projection();

            // Far-jump [2..4] (promoted assistants are at mainSeq 5 and 6, outside [2..4]!)
            const jumpClient = new ReferenceChatV2Client({
                accountKey: 'acct_r5_jump',
                sessionId: fixture.sessionId,
                remote: server.createRemoteSource(),
            });
            await jumpClient.loadMainPage({ mode: 'around_seq', seq: 3, limit: 3 });
            await jumpClient.expandTurn('turn_c2');
            const jumpProj = jumpClient.getL2Projection(3);

            // Promoted candidate process rows MUST be hidden AND pendingSyncTurnIds MUST be empty!
            expect(jumpProj.pendingSyncTurnIds).toEqual([]);
            const jumpProcIds = jumpProj.items
                .filter((i) => i.kind === 'process')
                .map((i) => i.row.id);
            expect(jumpProcIds).not.toContain('p_c2_final_1_proc');
            expect(jumpProcIds).not.toContain('p_c2_final_2_proc');

            // Matches full projection clipped to mainSeq [2..4] (including process rows!)
            const clippedFullSig = fullProj.items
                .filter(
                    (i): i is Extract<ProjectedTimelineItem, { kind: 'main' | 'process' }> =>
                        i.kind === 'main'
                            ? i.mainSeq >= 2 && i.mainSeq <= 4
                            : i.kind === 'process'
                              ? i.afterMainSeq >= 2 && i.afterMainSeq <= 4
                              : false,
                )
                .map((i) => (i.kind === 'main' ? `M:${i.row.id}` : `P:${i.turnId}:${i.row.id}`));
            expect(extractTimelineSignature(jumpProj.items)).toEqual(clippedFullSig);

            // Contrast: if a promoted target's mainSeq lies INSIDE [windowFromSeq..windowToSeq] yet mainRow is missing,
            // projection MUST retain candidate AND enter pendingSyncTurnIds!
            const allMain = server.getAllMainRows();
            const missingSeq5 = allMain.filter((r) => r.mainSeq !== 5);
            const inWindowMissing = projectTimeline({
                sessionId: fixture.sessionId,
                mainRows: missingSeq5,
                expandedTurnIds: new Set(['turn_c2']),
                processByTurn: new Map([['turn_c2', { rows: server.getTurnProcessRows('turn_c2') }]]),
                hasMoreNewerMain: true,
            });
            expect(inWindowMissing.pendingSyncTurnIds).toEqual(['turn_c2']);
            expect(
                inWindowMissing.items.some(
                    (i) => i.kind === 'process' && i.row.id === 'p_c2_final_1_proc',
                ),
            ).toBe(true);

            fullClient.dispose();
            jumpClient.dispose();
        });

        it('R6 & R7: batch process id reuse and FinalizeTurn historical localId reuse are atomically rejected with ZERO partial mutations', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_r67', now: () => 5000 });
            server.executeCommand({
                sessionId: 'sess_r67',
                operationId: 'op_u1',
                issuedAt: 1,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'user_local_1',
                mainId: 'm_u1',
                content: enc('u1'),
            });
            server.executeCommand({
                sessionId: 'sess_r67',
                operationId: 'op_b1',
                issuedAt: 2,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_r67',
                producerEpoch: 1,
                summaryContent: enc('s'),
            });

            const wmBeforeR6 = server.getSessionWatermark();
            const bcastBeforeR6 = server.getMainBroadcastCount();
            const procBcastBeforeR6 = server.getProcessBroadcastCount();

            // R6: Two different partIds reusing the SAME process.id in one batch -> atomic reject!
            const badBatch = server.executeCommand({
                sessionId: 'sess_r67',
                operationId: 'op_r6_dup_proc_id',
                issuedAt: 3,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_r67',
                producerEpoch: 1,
                parts: [
                    { id: 'shared_proc_id', partId: 'part_1', partKind: 'reasoning', content: enc('1') },
                    { id: 'shared_proc_id', partId: 'part_2', partKind: 'tool', content: enc('2') },
                ],
            });
            expect(badBatch.httpStatus).toBe(409);
            expect(badBatch.errorCode).toBe('validation_error');
            expect(server.getTurnProcessRows('t_r67')).toHaveLength(0);
            expect(server.getSessionWatermark()).toEqual(wmBeforeR6);
            expect(server.getMainBroadcastCount()).toBe(bcastBeforeR6);
            expect(server.getProcessBroadcastCount()).toBe(procBcastBeforeR6);

            // Legitimately transition to running
            server.executeCommand({
                sessionId: 'sess_r67',
                operationId: 'op_p_ok',
                issuedAt: 4,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_r67',
                producerEpoch: 1,
                parts: [{ partId: 'part_ok', partKind: 'reasoning', content: enc('ok') }],
            });

            const wmBeforeR7 = server.getSessionWatermark();
            const mainRowsBeforeR7 = server.getAllMainRows();
            const bcastBeforeR7 = server.getMainBroadcastCount();

            // R7: FinalizeTurn finalParts reuses existing user.localId -> atomic reject!
            const badFinalize = server.executeCommand({
                sessionId: 'sess_r67',
                operationId: 'op_r7_dup_local_id',
                issuedAt: 5,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't_r67',
                producerEpoch: 1,
                manifest: {
                    finalizationId: 'f_r7',
                    turnId: 't_r67',
                    promotedParts: [
                        { mainId: 'm_fin_1', partId: 'part_fin_1' },
                        { mainId: 'm_fin_2', partId: 'part_fin_2' },
                    ],
                    terminalStatus: 'completed',
                    completedAt: 5,
                },
                finalParts: [
                    { mainId: 'm_fin_1', partId: 'part_fin_1', localId: 'user_local_1', content: enc('a1') },
                    { mainId: 'm_fin_2', partId: 'part_fin_2', localId: 'user_local_1', content: enc('a2') },
                ],
                summaryContent: enc('done'),
            });
            expect(badFinalize.httpStatus).toBe(409);
            expect(badFinalize.errorCode).toBe('validation_error');
            expect(server.getSessionWatermark()).toEqual(wmBeforeR7);
            expect(server.getAllMainRows()).toEqual(mainRowsBeforeR7);
            expect(server.getMainBroadcastCount()).toBe(bcastBeforeR7);
        });

        it('R8: content_update forbids mutating cardState, pending approval requires RespondCard CAS, and multi-card turn resumes only when all pending cards resolve (Server + Oracle)', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_r8', now: () => 6000 });
            server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_b',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_r8',
                capsuleMainId: 'm_r8_cap',
                producerEpoch: 1,
                summaryContent: enc('s'),
            });
            server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_c1',
                issuedAt: 2,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_r8',
                producerEpoch: 1,
                cardId: 'card_r8_1',
                mainId: 'm_r8_c1',
                cardState: 'pending',
                landmark: 'question',
                content: enc('approve 1?'),
                blocksTurnForInput: true,
            });
            server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_c2',
                issuedAt: 3,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_r8',
                producerEpoch: 1,
                cardId: 'card_r8_2',
                mainId: 'm_r8_c2',
                cardState: 'pending',
                landmark: 'question',
                content: enc('approve 2?'),
                blocksTurnForInput: true,
            });

            // Counterexample 1: content_update trying pending -> resolved MUST FAIL!
            const badContentUpdate = server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_bad_content',
                issuedAt: 4,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_r8',
                producerEpoch: 1,
                cardId: 'card_r8_1',
                cardState: 'resolved',
                mutationKind: 'content_update',
                content: enc('sneaky resolve'),
            });
            expect(badContentUpdate.httpStatus).toBe(409);
            expect(badContentUpdate.errorCode).toBe('card_state_mutation_forbidden');

            // Oracle independently rejects the exact same illegal content_update state flip!
            expect(() =>
                evaluateNaiveOracle([
                    { kind: 'turn_begin', turnId: 't_r8', capsuleId: 'm_r8_cap' },
                    { kind: 'card_upsert', id: 'm_r8_c1', cardId: 'card_r8_1', turnId: 't_r8', cardState: 'pending', blocksTurnForInput: true },
                    { kind: 'card_upsert', id: 'm_r8_c1', cardId: 'card_r8_1', turnId: 't_r8', cardState: 'resolved', mutationKind: 'content_update' },
                ]),
            ).toThrow('ORACLE_VIOLATION');

            // Counterexample 2: Producer UpsertMainCard (even state_transition) cannot resolve a pending approval card without RespondCard CAS!
            const badProducerResolve = server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_prod_resolve',
                issuedAt: 5,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_r8',
                producerEpoch: 1,
                cardId: 'card_r8_1',
                cardState: 'resolved',
                mutationKind: 'state_transition',
                content: enc('producer resolve'),
            });
            expect(badProducerResolve.httpStatus).toBe(409);
            expect(badProducerResolve.errorCode).toBe('card_state_mutation_forbidden');

            // Counterexample 3: Resolving card 1 of 2 via RespondCard CAS keeps turn in `waiting_input`!
            const resp1 = server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_resp_1',
                issuedAt: 6,
                domain: 'client',
                type: 'RespondCard',
                cardId: 'card_r8_1',
                expectedDecisionVersion: 0,
                nextState: 'resolved',
            });
            expect(resp1.status).toBe('applied');
            expect(
                server.getAllMainRows().find((r) => r.id === 'm_r8_cap')!.turnControl!.turnStatus,
            ).toBe('waiting_input');

            // Counterexample 4: Stale/duplicate RespondCard on already-resolved card 1 rejected!
            const staleResp1 = server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_resp_1_dup',
                issuedAt: 7,
                domain: 'client',
                type: 'RespondCard',
                cardId: 'card_r8_1',
                expectedDecisionVersion: 0,
                nextState: 'rejected',
            });
            expect(staleResp1.httpStatus).toBe(409);
            expect(staleResp1.errorCode).toBe('stale_decision_version');

            // Counterexample 5: Stale expectedDecisionVersion on card 2 rejected; correct CAS resolves card 2 AND resumes turn -> running!
            const badCas2 = server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_resp_2_bad_cas',
                issuedAt: 8,
                domain: 'client',
                type: 'RespondCard',
                cardId: 'card_r8_2',
                expectedDecisionVersion: 99,
                nextState: 'resolved',
            });
            expect(badCas2.httpStatus).toBe(409);
            expect(badCas2.errorCode).toBe('stale_decision_version');

            const resp2 = server.executeCommand({
                sessionId: 'sess_r8',
                operationId: 'op_r8_resp_2_ok',
                issuedAt: 9,
                domain: 'client',
                type: 'RespondCard',
                cardId: 'card_r8_2',
                expectedDecisionVersion: 0,
                nextState: 'resolved',
            });
            expect(resp2.status).toBe('applied');
            expect(
                server.getAllMainRows().find((r) => r.id === 'm_r8_cap')!.turnControl!.turnStatus,
            ).toBe('running');

            // Verify Oracle matches multi-card waiting_input -> running transition independently!
            const oracleAfter1 = evaluateNaiveOracle([
                { kind: 'turn_begin', turnId: 't_r8', capsuleId: 'm_r8_cap' },
                { kind: 'card_upsert', id: 'm_r8_c1', cardId: 'card_r8_1', turnId: 't_r8', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_upsert', id: 'm_r8_c2', cardId: 'card_r8_2', turnId: 't_r8', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_respond', cardId: 'card_r8_1', expectedDecisionVersion: 0, nextState: 'resolved' },
            ]);
            expect(oracleAfter1.turnStatuses.get('t_r8')).toBe('waiting_input');

            const oracleAfter2 = evaluateNaiveOracle([
                { kind: 'turn_begin', turnId: 't_r8', capsuleId: 'm_r8_cap' },
                { kind: 'card_upsert', id: 'm_r8_c1', cardId: 'card_r8_1', turnId: 't_r8', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_upsert', id: 'm_r8_c2', cardId: 'card_r8_2', turnId: 't_r8', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_respond', cardId: 'card_r8_1', expectedDecisionVersion: 0, nextState: 'resolved' },
                { kind: 'card_respond', cardId: 'card_r8_2', expectedDecisionVersion: 0, nextState: 'resolved' },
            ]);
            expect(oracleAfter2.turnStatuses.get('t_r8')).toBe('running');
        });

        it('R9: late same-epoch delta after terminal turn clear keeps client ephemeral slot permanently closed', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_r9', now: () => 7000 });
            const client = new ReferenceChatV2Client({
                accountKey: 'acct_r9',
                sessionId: 'sess_r9',
                remote: server.createRemoteSource(),
            });

            client.applyEphemeralStreamDelta({
                sessionId: 'sess_r9',
                turnId: 't_r9',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 1, snapshotThroughDeltaSeq: 0 },
                deltaCiphertext: 'one',
                emittedAt: 1,
            });
            expect(client.getEphemeralStreamSlot('t_r9', 'p1')?.status).toBe('streaming');

            // Turn enters terminal -> clears slots with tombstone
            client.clearTurnEphemeralSlots('t_r9');
            expect(client.getEphemeralStreamSlot('t_r9', 'p1')?.status).toBe('cleared');

            // Late same-epoch delta arrives -> MUST remain cleared (never revive streaming!)
            const afterLate = client.applyEphemeralStreamDelta({
                sessionId: 'sess_r9',
                turnId: 't_r9',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 2, snapshotThroughDeltaSeq: 0 },
                deltaCiphertext: 'ghost',
                emittedAt: 2,
            });
            expect(afterLate.status).toBe('cleared');
            expect(afterLate.assembledPayload).toBe('');

            client.dispose();
        });

        it('R11: Receipt expiration rejects stale replays (410 receipt_expired) and business unique localId guards post-expiry re-issuance', () => {
            let serverNow = 100_000;
            const server = new ReferenceChatV2Server({
                sessionId: 'sess_r11',
                now: () => serverNow,
                receiptPolicy: {
                    maxRetryWindowMs: 60_000,
                    receiptRetentionMs: 120_000,
                },
            });

            const cmd: ChatV2Command = {
                sessionId: 'sess_r11',
                operationId: 'op_r11_send',
                issuedAt: 100_000,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_r11_1',
                mainId: 'm_r11_1',
                content: enc('hello r11'),
            };
            const r1 = server.executeCommand(cmd);
            expect(r1.status).toBe('applied');

            // Within retention (t = 150_000): returns cached receipt
            serverNow = 150_000;
            const rWithin = server.executeCommand(cmd);
            expect(rWithin).toEqual(r1);

            // Past retention (t = 250_000 > 100_000 + 120_000) with original stale issuedAt (> maxRetryWindowMs):
            // Rejected with 410 `receipt_expired`!
            serverNow = 250_000;
            const rExpired = server.executeCommand(cmd);
            expect(rExpired.httpStatus).toBe(410);
            expect(rExpired.errorCode).toBe('receipt_expired');

            // Past retention with fresh issuedAt & same business localId: deduplicated by localId (0 duplicate rows!)
            const rFreshSameLocal = server.executeCommand({
                ...cmd,
                operationId: 'op_r11_send_new_op',
                issuedAt: 249_000,
            });
            expect(rFreshSameLocal.status).toBe('applied');
            expect(rFreshSameLocal.result.deduplicatedByLocalId).toBe(true);
            expect(server.getAllMainRows()).toHaveLength(1);
        });
    });

    // ========================================================================
    // Round 3 Audit Closeout Regressions (S1 ~ S6)
    // ========================================================================
    describe('Round 3 Audit Closeout Regressions (S1 ~ S6)', () => {
        it('S1: pre-reset in-flight around_seq=1 response and stale pre-reset WS cannot resurrect redacted seq=1 into L1/L2 (and symmetric process reset protection)', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_s1', now: () => 10_000 });
            for (let i = 1; i <= 60; i++) {
                server.executeCommand({
                    sessionId: 'sess_s1',
                    operationId: `op_s1_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_s1_${i}`,
                    mainId: `m_s1_${i}`,
                    content: enc(`original_${i}`),
                });
            }

            // Capture stale pre-redaction `around_seq=1` response before redaction occurs
            const staleAround1 = server.queryMainPage({
                sessionId: 'sess_s1',
                mode: 'around_seq',
                seq: 1,
                limit: 5,
            });
            expect(staleAround1.items[0].content.c).toBe('cipher(original_1)');
            expect(staleAround1.snapshotChangeSeq).toBe('60');

            let releaseHeldAround!: () => void;
            const heldAroundGate = new Promise<void>((r) => {
                releaseHeldAround = r;
            });
            let holdNextAround = false;
            const baseRemote = server.createRemoteSource();
            const remote = {
                ...baseRemote,
                getMainPage: async (q: Parameters<typeof baseRemote.getMainPage>[0]) => {
                    if (holdNextAround && q.mode === 'around_seq' && q.seq === 1) {
                        holdNextAround = false;
                        await heldAroundGate;
                        return staleAround1;
                    }
                    return baseRemote.getMainPage(q);
                },
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_s1',
                sessionId: 'sess_s1',
                remote,
                l2MaxRows: 50,
            });

            // 1. Cache all 60 messages at cursor = 60
            await client.loadMainPage({ mode: 'latest', limit: 60 });
            expect(client.getAllCachedMainRows()).toHaveLength(60);
            expect(client.getAppliedChangeCursor()).toBe('60');
            const syncEpochBefore = client.getMainSyncEpoch();

            // 2. Start `around_seq=1` request and hold its old pre-redaction response in flight
            holdNextAround = true;
            const staleAroundPromise = client.loadMainPage({
                mode: 'around_seq',
                seq: 1,
                limit: 5,
            });

            // 3. Server redacts seq=1 (changeSeq=61) and advances retention to 61
            server.redactMainRowInPlace('m_s1_1', enc('[redacted-s1]'));
            server.advanceMinRetainedChangeSeq('61');

            // 4. Client runs catch-up -> triggers requiresSnapshotReset, bumps mainSyncEpoch, evicts 1..10, reloads [11..60]@61
            const resetRes = await client.catchUpMainChanges();
            expect(resetRes.requiresSnapshotReset).toBe(true);
            expect(client.getMainSyncEpoch()).toBe(syncEpochBefore + 1);
            expect(client.getCoverageRanges()).toEqual([
                { coveredFromSeq: 11, coveredToSeq: 60, snapshotChangeSeq: '61' },
            ]);
            expect(client.getAllCachedMainRows().find((r) => r.mainSeq === 1)).toBeUndefined();

            // 5. Release held pre-reset `around_seq=1` response -> MUST BE REJECTED by mainSyncEpoch!
            releaseHeldAround();
            await staleAroundPromise;

            // Coverage & L1 MUST NOT contain resurrected pre-redaction seq=1!
            expect(client.getCoverageRanges()).toEqual([
                { coveredFromSeq: 11, coveredToSeq: 60, snapshotChangeSeq: '61' },
            ]);
            expect(client.getAllCachedMainRows().find((r) => r.mainSeq === 1)).toBeUndefined();
            expect(client.getAppliedChangeCursor()).toBe('61');

            // Also verify a delayed pre-reset main WS event for seq=1 (changeSeq=1) CANNOT resurrect evicted seq=1!
            client.handleIncomingMainEvent(server.getMainBroadcastHistory()[0]);
            expect(client.getAllCachedMainRows().find((r) => r.mainSeq === 1)).toBeUndefined();

            // Subsequent catch-up returns 0 (already at 61), and scrolling up via `before_seq=11`
            // loads authoritative REDACTED seq=1 into L1 AND L2 projection!
            const afterCatchUp = await client.catchUpMainChanges();
            expect(afterCatchUp.appliedCount).toBe(0);
            await client.loadMainPage({ mode: 'before_seq', seq: 11, limit: 20 });
            const l2AtTop = client.getL2Projection(1);
            const seq1InL2 = l2AtTop.items.find((i) => i.kind === 'main' && i.row.mainSeq === 1);
            expect(seq1InL2?.kind).toBe('main');
            if (seq1InL2?.kind === 'main') {
                expect(seq1InL2.row.content.c).toBe('cipher([redacted-s1])');
                expect(seq1InL2.row.rowRevision).toBe(2);
            }

            // Symmetric Process stream S1 check: pre-reset in-flight `getProcessChanges` cannot resurrect stale process row 1!
            server.executeCommand({
                sessionId: 'sess_s1',
                operationId: 'op_s1_bt',
                issuedAt: 100,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_s1',
                producerEpoch: 1,
                summaryContent: enc('s1 turn'),
            });
            for (let i = 1; i <= 5; i++) {
                server.executeCommand({
                    sessionId: 'sess_s1',
                    operationId: `op_s1_p${i}`,
                    issuedAt: 110 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_s1',
                    producerEpoch: 1,
                    parts: [{ partId: `p_${i}`, id: `pr_s1_${i}`, partKind: 'tool', content: enc(`proc_old_${i}`) }],
                });
            }
            const staleProcChanges = server.queryProcessChanges({
                sessionId: 'sess_s1',
                turnId: 't_s1',
                afterChangeSeq: '0',
                limit: 10,
            });
            let releaseStaleProc!: () => void;
            const staleProcGate = new Promise<void>((r) => {
                releaseStaleProc = r;
            });
            let procCatchCall = 0;
            const procRemote = {
                ...baseRemote,
                getProcessChanges: async (q: Parameters<typeof baseRemote.getProcessChanges>[0]) => {
                    procCatchCall += 1;
                    if (procCatchCall === 1) {
                        await staleProcGate;
                        return staleProcChanges;
                    }
                    return baseRemote.getProcessChanges(q);
                },
            };
            const procClient = new ReferenceChatV2Client({
                accountKey: 'acct_s1_proc',
                sessionId: 'sess_s1',
                remote: procRemote,
            });
            await procClient.expandTurn('t_s1', 5);
            expect(procClient.getCachedProcessRows('t_s1')).toHaveLength(5);

            // Hold stale catch-up #1 before client loses live WS and server updates row 1 & advances retention
            const heldProcCatchUp = procClient.catchUpProcessChanges('t_s1', 2);
            procClient.disconnect();

            server.executeCommand({
                sessionId: 'sess_s1',
                operationId: 'op_s1_p1_upd',
                issuedAt: 200,
                domain: 'producer',
                type: 'UpsertProcessPart',
                turnId: 't_s1',
                producerEpoch: 1,
                part: { partId: 'p_1', id: 'pr_s1_1', partKind: 'tool', content: enc('proc_UPDATED_1') },
            });
            server.advanceProcessMinRetainedChangeSeq('t_s1', '6');

            // Catch-up #2 triggers process reset (bumps processSyncEpoch, evicts stale rows, loads tail [4..5]@6)
            const procReset = await procClient.catchUpProcessChanges('t_s1', 2);
            expect(procReset.requiresSnapshotReset).toBe(true);
            expect(procClient.getProcessSyncEpoch('t_s1')).toBe(2);
            expect(procClient.getCachedProcessRows('t_s1').find((r) => r.processSeq === 1)).toBeUndefined();

            // Release held pre-reset catch-up #1 -> MUST BE DISCARDED (never resurrects proc_old_1 or regresses cursor!)
            releaseStaleProc();
            await heldProcCatchUp;
            expect(procClient.getCachedProcessRows('t_s1').find((r) => r.processSeq === 1)).toBeUndefined();
            expect(procClient.getProcessAppliedCursor('t_s1')).toBe('6');

            client.dispose();
            procClient.dispose();
        });

        it('S2: concurrent out-of-order catch-ups never regress appliedChangeCursor (main 11->3 or process 6->2)', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_s2', now: () => 20_000 });
            for (let i = 1; i <= 3; i++) {
                server.executeCommand({
                    sessionId: 'sess_s2',
                    operationId: `op_s2_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_s2_${i}`,
                    content: enc(`u_${i}`),
                });
            }
            const staleMainCatchUpResp = server.queryMainChanges({
                sessionId: 'sess_s2',
                afterChangeSeq: '0',
                limit: 100,
            });
            expect(staleMainCatchUpResp.nextChangeSeq).toBe('3');

            for (let i = 4; i <= 11; i++) {
                server.executeCommand({
                    sessionId: 'sess_s2',
                    operationId: `op_s2_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_s2_${i}`,
                    content: enc(`u_${i}`),
                });
            }
            expect(server.getSessionWatermark().mainChangeSeq).toBe('11');

            let releaseOldMain!: () => void;
            const oldMainGate = new Promise<void>((r) => {
                releaseOldMain = r;
            });
            let mainCatchCall = 0;
            const baseRemote = server.createRemoteSource();
            const remote = {
                ...baseRemote,
                getMainChanges: async (q: Parameters<typeof baseRemote.getMainChanges>[0]) => {
                    mainCatchCall += 1;
                    if (mainCatchCall === 1) {
                        await oldMainGate;
                        return staleMainCatchUpResp;
                    }
                    return baseRemote.getMainChanges(q);
                },
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_s2',
                sessionId: 'sess_s2',
                remote,
            });

            // Launch catch-up #1 (held, returns nextChangeSeq='3') and catch-up #2 (completes to '11')
            const pOld = client.catchUpMainChanges();
            const pNew = client.catchUpMainChanges();
            await pNew;
            expect(client.getAppliedChangeCursor()).toBe('11');
            expect(client.getNeedsMainCatchUp()).toBe(false);
            expect(client.getAllCachedMainRows()).toHaveLength(11);

            // Release stale catch-up #1 returning nextChangeSeq='3' -> cursor MUST STAY '11'!
            releaseOldMain();
            await pOld;
            expect(client.getAppliedChangeCursor()).toBe('11');
            expect(client.getNeedsMainCatchUp()).toBe(false);
            expect(client.getAllCachedMainRows()).toHaveLength(11);

            // Symmetric Process S2 check: concurrent process catch-ups returning 6 then 2 never regress cursor to 2!
            server.executeCommand({
                sessionId: 'sess_s2',
                operationId: 'op_s2_bt',
                issuedAt: 50,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_s2',
                producerEpoch: 1,
                summaryContent: enc('s2 turn'),
            });
            for (let i = 1; i <= 2; i++) {
                server.executeCommand({
                    sessionId: 'sess_s2',
                    operationId: `op_s2_p${i}`,
                    issuedAt: 60 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_s2',
                    producerEpoch: 1,
                    parts: [{ partId: `p_${i}`, partKind: 'tool', content: enc(`p_${i}`) }],
                });
            }
            const staleProcCatchUpResp = server.queryProcessChanges({
                sessionId: 'sess_s2',
                turnId: 't_s2',
                afterChangeSeq: '0',
                limit: 100,
            });
            expect(staleProcCatchUpResp.nextProcessChangeSeq).toBe('2');

            for (let i = 3; i <= 6; i++) {
                server.executeCommand({
                    sessionId: 'sess_s2',
                    operationId: `op_s2_p${i}`,
                    issuedAt: 60 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_s2',
                    producerEpoch: 1,
                    parts: [{ partId: `p_${i}`, partKind: 'tool', content: enc(`p_${i}`) }],
                });
            }

            let releaseOldProc!: () => void;
            const oldProcGate = new Promise<void>((r) => {
                releaseOldProc = r;
            });
            let procCatchCall = 0;
            const procRemote = {
                ...baseRemote,
                getProcessChanges: async (q: Parameters<typeof baseRemote.getProcessChanges>[0]) => {
                    procCatchCall += 1;
                    if (procCatchCall === 1) {
                        await oldProcGate;
                        return staleProcCatchUpResp;
                    }
                    return baseRemote.getProcessChanges(q);
                },
            };
            const procClient = new ReferenceChatV2Client({
                accountKey: 'acct_s2_p',
                sessionId: 'sess_s2',
                remote: procRemote,
            });

            const ppOld = procClient.catchUpProcessChanges('t_s2');
            const ppNew = procClient.catchUpProcessChanges('t_s2');
            await ppNew;
            expect(procClient.getProcessAppliedCursor('t_s2')).toBe('6');
            releaseOldProc();
            await ppOld;
            expect(procClient.getProcessAppliedCursor('t_s2')).toBe('6');
            expect(procClient.getCachedProcessRows('t_s2')).toHaveLength(6);

            client.dispose();
            procClient.dispose();
        });

        it('S3: first expandTurn snapshot 503 cleans up failed generation and retry recovers historical, mid-failure, and subsequent live WS process rows', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_s3', now: () => 30_000 });
            server.executeCommand({
                sessionId: 'sess_s3',
                operationId: 'op_s3_bt',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_s3',
                producerEpoch: 1,
                summaryContent: enc('s3 turn'),
            });
            for (let i = 1; i <= 3; i++) {
                server.executeCommand({
                    sessionId: 'sess_s3',
                    operationId: `op_s3_p${i}`,
                    issuedAt: 10 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_s3',
                    producerEpoch: 1,
                    parts: [{ partId: `p_${i}`, partKind: 'tool', content: enc(`step_${i}`) }],
                });
            }

            let getProcessPageCalls = 0;
            const baseRemote = server.createRemoteSource();
            const remote = {
                ...baseRemote,
                getProcessPage: async (q: Parameters<typeof baseRemote.getProcessPage>[0]) => {
                    getProcessPageCalls += 1;
                    if (getProcessPageCalls === 1) {
                        throw new Error('503 Service Unavailable');
                    }
                    return baseRemote.getProcessPage(q);
                },
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_s3',
                sessionId: 'sess_s3',
                remote,
            });

            // 1. First expandTurn fails on getProcessPage with 503 after subscribe ACK
            await expect(client.expandTurn('t_s3')).rejects.toThrow('503 Service Unavailable');
            expect(getProcessPageCalls).toBe(1);
            expect(client.getProcessSubscriptionState('t_s3')).toBe('failed');
            expect(server.getActiveProcessSubscriptionCount('t_s3')).toBe(0);
            expect(client.getCachedProcessRows('t_s3')).toHaveLength(0);

            // 2. While in failed state, server produces new process rows 4 & 5
            for (let i = 4; i <= 5; i++) {
                server.executeCommand({
                    sessionId: 'sess_s3',
                    operationId: `op_s3_p${i}`,
                    issuedAt: 20 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_s3',
                    producerEpoch: 1,
                    parts: [{ partId: `p_${i}`, partKind: 'tool', content: enc(`step_${i}`) }],
                });
            }

            // 3. Retry expandTurn -> MUST re-subscribe, re-fetch snapshot (NOT fast-return!), and transition to `ready`
            await client.expandTurn('t_s3');
            expect(getProcessPageCalls).toBe(2);
            expect(client.getProcessSubscriptionState('t_s3')).toBe('ready');
            expect(server.getActiveProcessSubscriptionCount('t_s3')).toBe(1);
            expect(client.getCachedProcessRows('t_s3').map((r) => r.processSeq)).toEqual([
                1, 2, 3, 4, 5,
            ]);

            // 4. Subsequent live WS process row 6 MUST arrive live without extra catch-up!
            server.executeCommand({
                sessionId: 'sess_s3',
                operationId: 'op_s3_p6',
                issuedAt: 30,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_s3',
                producerEpoch: 1,
                parts: [{ partId: 'p_6', partKind: 'tool', content: enc('live_step_6') }],
            });
            expect(client.getCachedProcessRows('t_s3').map((r) => r.processSeq)).toEqual([
                1, 2, 3, 4, 5, 6,
            ]);
            expect(client.getCachedProcessRows('t_s3')[5].content.c).toBe('cipher(live_step_6)');

            // 5. Idempotent expandTurn when `ready` keeps single sub & no 3rd snapshot fetch, and live WS still flows!
            await client.expandTurn('t_s3');
            expect(getProcessPageCalls).toBe(2);
            expect(server.getActiveProcessSubscriptionCount('t_s3')).toBe(1);
            server.executeCommand({
                sessionId: 'sess_s3',
                operationId: 'op_s3_p7',
                issuedAt: 31,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_s3',
                producerEpoch: 1,
                parts: [{ partId: 'p_7', partKind: 'tool', content: enc('live_step_7') }],
            });
            expect(client.getCachedProcessRows('t_s3').map((r) => r.processSeq)).toEqual([
                1, 2, 3, 4, 5, 6, 7,
            ]);

            client.dispose();
        });

        it('S4: explicit process.id or main.id matching next auto-generated ID never collides or overwrites entities', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_s4', now: () => 40_000 });
            // Use explicit capsuleMainId so idCounter remains 0 -> next auto ID would be `*_sess_s4_1`
            server.executeCommand({
                sessionId: 'sess_s4',
                operationId: 'op_s4_bt',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_s4',
                capsuleMainId: 'm_cap_s4',
                producerEpoch: 1,
                summaryContent: enc('s4'),
            });

            // Batch 1 (explicit-then-auto): part 1 explicitly claims `proc_sess_s4_1`, part 2 omits id (auto)
            const r1 = server.executeCommand({
                sessionId: 'sess_s4',
                operationId: 'op_s4_batch1',
                issuedAt: 2,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_s4',
                producerEpoch: 1,
                parts: [
                    { partId: 'p_exp_1', id: 'proc_sess_s4_1', partKind: 'tool', content: enc('explicit 1') },
                    { partId: 'p_auto_2', partKind: 'tool', content: enc('auto 2') },
                ],
            });
            expect(r1.status).toBe('applied');

            // Batch 2 (auto-then-explicit): part 3 omits id (auto), part 4 explicitly claims next auto ID `proc_sess_s4_3`
            const r2 = server.executeCommand({
                sessionId: 'sess_s4',
                operationId: 'op_s4_batch2',
                issuedAt: 3,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_s4',
                producerEpoch: 1,
                parts: [
                    { partId: 'p_auto_3', partKind: 'tool', content: enc('auto 3') },
                    { partId: 'p_exp_4', id: 'proc_sess_s4_3', partKind: 'tool', content: enc('explicit 4') },
                ],
            });
            expect(r2.status).toBe('applied');

            const procRows = server.getTurnProcessRows('t_s4');
            expect(procRows).toHaveLength(4);
            expect(procRows.map((r) => r.processSeq)).toEqual([1, 2, 3, 4]);
            expect(new Set(procRows.map((r) => r.id)).size).toBe(4);
            expect(procRows.map((r) => r.partId)).toEqual([
                'p_exp_1',
                'p_auto_2',
                'p_auto_3',
                'p_exp_4',
            ]);
            const capsule = server.getAllMainRows().find((r) => r.id === 'm_cap_s4')!;
            expect(capsule.turnControl!.lastProcessSeq).toBe(4);

            // Also verify main auto-ID skips any previously inserted explicit mainId (`main_sess_s4_5`)!
            const mExp = server.executeCommand({
                sessionId: 'sess_s4',
                operationId: 'op_s4_m_exp',
                issuedAt: 4,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_s4_m1',
                mainId: 'main_sess_s4_5',
                content: enc('explicit main'),
            });
            expect(mExp.status).toBe('applied');
            const mAuto = server.executeCommand({
                sessionId: 'sess_s4',
                operationId: 'op_s4_m_auto',
                issuedAt: 5,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_s4_m2',
                content: enc('auto main'),
            });
            expect(mAuto.status).toBe('applied');
            const mainRows = server.getAllMainRows();
            expect(mainRows).toHaveLength(3);
            expect(new Set(mainRows.map((r) => r.id)).size).toBe(3);
            expect(mainRows.find((r) => r.id === 'main_sess_s4_5')?.content.c).toBe(
                'cipher(explicit main)',
            );
        });

        it('S5: mixed blocking & non-blocking pending cards resume running as soon as ALL blocking cards resolve (both Server & Naive Oracle)', () => {
            // Case A: 1 blocking + 1 non-blocking pending card
            const serverA = new ReferenceChatV2Server({ sessionId: 'sess_s5a', now: () => 50_000 });
            serverA.executeCommand({
                sessionId: 'sess_s5a',
                operationId: 'op_s5a_bt',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_s5a',
                capsuleMainId: 'm_s5a_cap',
                producerEpoch: 1,
                summaryContent: enc('s5a'),
            });
            serverA.executeCommand({
                sessionId: 'sess_s5a',
                operationId: 'op_s5a_block',
                issuedAt: 2,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_s5a',
                producerEpoch: 1,
                cardId: 'card_block_1',
                mainId: 'm_s5a_c1',
                cardState: 'pending',
                landmark: 'question',
                content: enc('Approve shell?'),
                blocksTurnForInput: true,
            });
            serverA.executeCommand({
                sessionId: 'sess_s5a',
                operationId: 'op_s5a_nonblock',
                issuedAt: 3,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_s5a',
                producerEpoch: 1,
                cardId: 'card_preview_1',
                mainId: 'm_s5a_c2',
                cardState: 'pending',
                landmark: 'preview',
                content: enc('Async preview loading...'),
                blocksTurnForInput: false,
            });

            expect(
                serverA.getAllMainRows().find((r) => r.id === 'm_s5a_cap')!.turnControl!.turnStatus,
            ).toBe('waiting_input');

            // Resolve the ONLY blocking card -> turn MUST resume `running` even while non-blocking card stays `pending`!
            const respA = serverA.executeCommand({
                sessionId: 'sess_s5a',
                operationId: 'op_s5a_resp',
                issuedAt: 4,
                domain: 'client',
                type: 'RespondCard',
                cardId: 'card_block_1',
                expectedDecisionVersion: 0,
                nextState: 'resolved',
            });
            expect(respA.status).toBe('applied');
            expect(serverA.getAllMainRows().find((r) => r.id === 'm_s5a_c1')!.cardState).toBe('resolved');
            expect(serverA.getAllMainRows().find((r) => r.id === 'm_s5a_c2')!.cardState).toBe('pending');
            expect(
                serverA.getAllMainRows().find((r) => r.id === 'm_s5a_cap')!.turnControl!.turnStatus,
            ).toBe('running');

            const oracleA = evaluateNaiveOracle([
                { kind: 'turn_begin', turnId: 't_s5a', capsuleId: 'm_s5a_cap' },
                { kind: 'card_upsert', id: 'm_s5a_c1', cardId: 'card_block_1', turnId: 't_s5a', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_upsert', id: 'm_s5a_c2', cardId: 'card_preview_1', turnId: 't_s5a', cardState: 'pending', blocksTurnForInput: false },
                { kind: 'card_respond', cardId: 'card_block_1', expectedDecisionVersion: 0, nextState: 'resolved' },
            ]);
            expect(oracleA.turnStatuses.get('t_s5a')).toBe('running');
            expect(oracleA.getFinalCardStates().get('card_preview_1')).toBe('pending');

            // Case B: 2 blocking + 1 non-blocking pending cards
            const serverB = new ReferenceChatV2Server({ sessionId: 'sess_s5b', now: () => 51_000 });
            serverB.executeCommand({
                sessionId: 'sess_s5b',
                operationId: 'op_s5b_bt',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_s5b',
                capsuleMainId: 'm_s5b_cap',
                producerEpoch: 1,
                summaryContent: enc('s5b'),
            });
            serverB.executeCommand({
                sessionId: 'sess_s5b',
                operationId: 'op_s5b_b1',
                issuedAt: 2,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_s5b',
                producerEpoch: 1,
                cardId: 'card_b1',
                mainId: 'm_s5b_b1',
                cardState: 'pending',
                landmark: 'question',
                content: enc('Block 1'),
                blocksTurnForInput: true,
            });
            serverB.executeCommand({
                sessionId: 'sess_s5b',
                operationId: 'op_s5b_b2',
                issuedAt: 3,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_s5b',
                producerEpoch: 1,
                cardId: 'card_b2',
                mainId: 'm_s5b_b2',
                cardState: 'pending',
                landmark: 'question',
                content: enc('Block 2'),
                blocksTurnForInput: true,
            });
            serverB.executeCommand({
                sessionId: 'sess_s5b',
                operationId: 'op_s5b_nb',
                issuedAt: 4,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_s5b',
                producerEpoch: 1,
                cardId: 'card_nb',
                mainId: 'm_s5b_nb',
                cardState: 'pending',
                landmark: 'preview',
                content: enc('Non-blocking preview'),
                blocksTurnForInput: false,
            });

            // Resolve 1st blocking card -> still `waiting_input` because 2nd blocking card is pending!
            serverB.executeCommand({
                sessionId: 'sess_s5b',
                operationId: 'op_s5b_r1',
                issuedAt: 5,
                domain: 'client',
                type: 'RespondCard',
                cardId: 'card_b1',
                expectedDecisionVersion: 0,
                nextState: 'resolved',
            });
            expect(
                serverB.getAllMainRows().find((r) => r.id === 'm_s5b_cap')!.turnControl!.turnStatus,
            ).toBe('waiting_input');

            // Resolve 2nd blocking card -> resumes `running` while non-blocking card stays `pending`!
            serverB.executeCommand({
                sessionId: 'sess_s5b',
                operationId: 'op_s5b_r2',
                issuedAt: 6,
                domain: 'client',
                type: 'RespondCard',
                cardId: 'card_b2',
                expectedDecisionVersion: 0,
                nextState: 'resolved',
            });
            expect(
                serverB.getAllMainRows().find((r) => r.id === 'm_s5b_cap')!.turnControl!.turnStatus,
            ).toBe('running');
            expect(serverB.getAllMainRows().find((r) => r.id === 'm_s5b_nb')!.cardState).toBe('pending');

            const oracleB1 = evaluateNaiveOracle([
                { kind: 'turn_begin', turnId: 't_s5b', capsuleId: 'm_s5b_cap' },
                { kind: 'card_upsert', id: 'm_s5b_b1', cardId: 'card_b1', turnId: 't_s5b', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_upsert', id: 'm_s5b_b2', cardId: 'card_b2', turnId: 't_s5b', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_upsert', id: 'm_s5b_nb', cardId: 'card_nb', turnId: 't_s5b', cardState: 'pending', blocksTurnForInput: false },
                { kind: 'card_respond', cardId: 'card_b1', expectedDecisionVersion: 0, nextState: 'resolved' },
            ]);
            expect(oracleB1.turnStatuses.get('t_s5b')).toBe('waiting_input');

            const oracleB2 = evaluateNaiveOracle([
                { kind: 'turn_begin', turnId: 't_s5b', capsuleId: 'm_s5b_cap' },
                { kind: 'card_upsert', id: 'm_s5b_b1', cardId: 'card_b1', turnId: 't_s5b', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_upsert', id: 'm_s5b_b2', cardId: 'card_b2', turnId: 't_s5b', cardState: 'pending', blocksTurnForInput: true },
                { kind: 'card_upsert', id: 'm_s5b_nb', cardId: 'card_nb', turnId: 't_s5b', cardState: 'pending', blocksTurnForInput: false },
                { kind: 'card_respond', cardId: 'card_b1', expectedDecisionVersion: 0, nextState: 'resolved' },
                { kind: 'card_respond', cardId: 'card_b2', expectedDecisionVersion: 0, nextState: 'resolved' },
            ]);
            expect(oracleB2.turnStatuses.get('t_s5b')).toBe('running');
            expect(oracleB2.getFinalCardStates().get('card_nb')).toBe('pending');
        });

        it('S6: HTTP-confirmed terminal turn (both latest page with capsule AND around_seq page where capsule is outside window) permanently closes late same-epoch deltas', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_s6', now: () => 60_000 });
            // Seed 10 old messages so around_seq=1 window will NOT include the later turn capsule
            for (let i = 1; i <= 10; i++) {
                server.executeCommand({
                    sessionId: 'sess_s6',
                    operationId: `op_s6_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_s6_${i}`,
                    content: enc(`old_${i}`),
                });
            }
            server.executeCommand({
                sessionId: 'sess_s6',
                operationId: 'op_s6_bt',
                issuedAt: 20,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_s6',
                capsuleMainId: 'm_s6_cap',
                producerEpoch: 1,
                summaryContent: enc('streaming turn'),
            });

            // Client 1 (HTTP latest path — no main WS connected!) and Client 2 (HTTP around_seq=1 — capsule outside window!)
            const clientLatest = new ReferenceChatV2Client({
                accountKey: 'acct_s6_latest',
                sessionId: 'sess_s6',
                remote: server.createRemoteSource(),
            });
            const clientAround = new ReferenceChatV2Client({
                accountKey: 'acct_s6_around',
                sessionId: 'sess_s6',
                remote: server.createRemoteSource(),
            });

            await clientLatest.expandTurn('t_s6');
            await clientAround.expandTurn('t_s6');

            // Receive streaming delta "one" on both clients via process stream
            const deltaOne: EphemeralStreamDelta = {
                sessionId: 'sess_s6',
                turnId: 't_s6',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 1, snapshotThroughDeltaSeq: 0 },
                deltaCiphertext: 'one',
                emittedAt: 25,
            };
            clientLatest.applyEphemeralStreamDelta(deltaOne);
            clientAround.applyEphemeralStreamDelta(deltaOne);
            expect(clientLatest.getEphemeralStreamSlot('t_s6', 'p1')?.assembledPayload).toBe('one');
            expect(clientAround.getEphemeralStreamSlot('t_s6', 'p1')?.assembledPayload).toBe('one');

            // Transition turn to `running` before FinalizeTurn (Rev 2.1 §2.3)
            server.executeCommand({
                sessionId: 'sess_s6',
                operationId: 'op_s6_p1',
                issuedAt: 22,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_s6',
                producerEpoch: 1,
                parts: [{ partId: 'p1', partKind: 'text', content: enc('one') }],
            });

            // Server finalizes turn (note: neither client has main WS connected!)
            const manifest = {
                finalizationId: 'fin_s6',
                turnId: 't_s6',
                terminalStatus: 'completed' as const,
                completedAt: 30,
                promotedParts: [{ partId: 'p1', mainId: 'm_s6_a1', turnOrdinal: 0 }],
            };
            const fin = server.executeCommand({
                sessionId: 'sess_s6',
                operationId: 'op_s6_fin',
                issuedAt: 30,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: 't_s6',
                producerEpoch: 1,
                summaryContent: enc('done'),
                manifest,
                finalParts: [{ partId: 'p1', mainId: 'm_s6_a1', content: enc('Final Answer') }],
            });
            expect(fin.status).toBe('applied');

            // Client 1 learns terminal status ONLY via HTTP `loadMainPage({ mode: 'latest' })`
            await clientLatest.loadMainPage({ mode: 'latest', limit: 5 });
            expect(clientLatest.getLatestTurn()?.status).toBe('completed');
            expect(clientLatest.getEphemeralStreamSlot('t_s6', 'p1')?.status).toBe('cleared');
            expect(clientLatest.getEphemeralStreamSlot('t_s6', 'p1')?.turnTerminated).toBe(true);

            // Client 2 learns terminal status ONLY via HTTP `loadMainPage({ mode: 'around_seq', seq: 1, limit: 3 })`
            // where the capsule (`seq=11`) is NOT even in `page.items` — confirmed via `latestTurn` summary!
            const aroundPage = await clientAround.loadMainPage({
                mode: 'around_seq',
                seq: 1,
                limit: 3,
            });
            expect(aroundPage.items.some((r) => r.id === 'm_s6_cap')).toBe(false);
            expect(clientAround.getLatestTurn()?.status).toBe('completed');
            expect(clientAround.getEphemeralStreamSlot('t_s6', 'p1')?.status).toBe('cleared');
            expect(clientAround.getEphemeralStreamSlot('t_s6', 'p1')?.turnTerminated).toBe(true);

            // Now send late same-epoch delta "GHOST" to BOTH clients -> MUST NEVER revive or output `oneGHOST`!
            const deltaGhost: EphemeralStreamDelta = {
                sessionId: 'sess_s6',
                turnId: 't_s6',
                partId: 'p1',
                triplet: { streamEpoch: 1, deltaSeq: 2, snapshotThroughDeltaSeq: 0 },
                deltaCiphertext: 'GHOST',
                emittedAt: 35,
            };
            const afterLatest = clientLatest.applyEphemeralStreamDelta(deltaGhost);
            const afterAround = clientAround.applyEphemeralStreamDelta(deltaGhost);

            for (const slot of [afterLatest, afterAround]) {
                expect(slot.status).toBe('cleared');
                expect(slot.turnTerminated).toBe(true);
                expect(slot.assembledPayload).toBe('');
            }

            clientLatest.dispose();
            clientAround.dispose();
        });
    });

    // ========================================================================
    // Round 4 Final Closeout Regressions (T1 ~ T3)
    // ========================================================================
    describe('Round 4 Final Closeout Regressions (T1 ~ T3)', () => {
        it('T1: reset recovery barrier blocks stale mid-reset WS from resurrecting redacted rows while replaying strictly newer WS (main & process symmetric)', async () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_t1', now: () => 70_000 });
            server.executeCommand({
                sessionId: 'sess_t1',
                operationId: 'op_t1_u1',
                issuedAt: 1,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_t1_1',
                mainId: 'm_t1_1',
                content: enc('orig1'),
            });

            const baseRemote = server.createRemoteSource();
            let holdNextMainRecoveryPage = false;
            let recoveryPageRequested!: () => void;
            const recoveryPageRequestedPromise = new Promise<void>((r) => {
                recoveryPageRequested = r;
            });
            let releaseMainRecoveryPage!: () => void;
            const mainRecoveryGate = new Promise<void>((r) => {
                releaseMainRecoveryPage = r;
            });

            const remote = {
                ...baseRemote,
                getMainPage: async (q: Parameters<typeof baseRemote.getMainPage>[0]) => {
                    if (holdNextMainRecoveryPage) {
                        holdNextMainRecoveryPage = false;
                        const snap = await baseRemote.getMainPage(q);
                        recoveryPageRequested();
                        await mainRecoveryGate;
                        return snap;
                    }
                    return baseRemote.getMainPage(q);
                },
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_t1',
                sessionId: 'sess_t1',
                remote,
                l2MaxRows: 50,
            });

            // 1. Client bootstraps at cursor = 1
            await client.loadMainPage({ mode: 'latest', limit: 10 });
            expect(client.getAppliedChangeCursor()).toBe('1');

            // 2. Server accumulates 60 rows, redacts seq=2 (changeSeq=61), advances retention to 61
            for (let i = 2; i <= 60; i++) {
                server.executeCommand({
                    sessionId: 'sess_t1',
                    operationId: `op_t1_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_t1_${i}`,
                    mainId: `m_t1_${i}`,
                    content: enc(`orig${i}`),
                });
            }
            const staleSeq2WsEvent = server.getMainBroadcastHistory()[1]; // changeSeq=2, content='orig2'
            expect(staleSeq2WsEvent.kind).toBe('row_upsert');
            if (staleSeq2WsEvent.kind === 'row_upsert') {
                expect(staleSeq2WsEvent.row.mainSeq).toBe(2);
                expect(staleSeq2WsEvent.row.changeSeq).toBe('2');
                expect(staleSeq2WsEvent.row.content.c).toBe('cipher(orig2)');
            }

            server.redactMainRowInPlace('m_t1_2', enc('[withdrawn-t1]'));
            server.advanceMinRetainedChangeSeq('61');

            // 3. Trigger reset and pause BEFORE recovery snapshot installs
            holdNextMainRecoveryPage = true;
            const resetPromise = client.catchUpMainChanges();
            await recoveryPageRequestedPromise;

            // 4. Mid-reset (after cache eviction, before snapshot install): deliver stale pre-redaction changeSeq=2 WS!
            client.handleIncomingMainEvent(staleSeq2WsEvent);

            // Cache must remain completely empty behind the barrier (NO mid-reset L1/coverage write!)
            expect(client.getAllCachedMainRows()).toHaveLength(0);
            expect(client.getCoverageRanges()).toEqual([]);

            // 5. Release recovery page -> installs [11..60]@61 and drops buffered changeSeq=2 <= 61!
            releaseMainRecoveryPage();
            const res = await resetPromise;
            expect(res.requiresSnapshotReset).toBe(true);
            expect(client.getAppliedChangeCursor()).toBe('61');
            expect(client.getCoverageRanges()).toEqual([
                { coveredFromSeq: 11, coveredToSeq: 60, snapshotChangeSeq: '61' },
            ]);
            expect(client.getAllCachedMainRows().find((r) => r.mainSeq === 2)).toBeUndefined();

            // Subsequent catch-up returns 0, and fetching history shows authoritative redacted seq=2 in L2!
            const after = await client.catchUpMainChanges();
            expect(after.appliedCount).toBe(0);
            await client.loadMainPage({ mode: 'before_seq', seq: 11, limit: 20 });
            const l2Seq2 = client
                .getL2Projection(2)
                .items.find((item) => item.kind === 'main' && item.row.mainSeq === 2);
            expect(l2Seq2?.kind).toBe('main');
            if (l2Seq2?.kind === 'main') {
                expect(l2Seq2.row.content.c).toBe('cipher([withdrawn-t1])');
                expect(l2Seq2.row.rowRevision).toBe(2);
            }

            // Also verify strictly NEWER WS event arriving during reset barrier IS replayed after snapshot installs!
            server.executeCommand({
                sessionId: 'sess_t1',
                operationId: 'op_t1_u61',
                issuedAt: 200,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_t1_61',
                mainId: 'm_t1_61',
                content: enc('brand_new_61'),
            });
            server.advanceMinRetainedChangeSeq('62');
            holdNextMainRecoveryPage = true;
            let recovery2Requested!: () => void;
            const recovery2RequestedPromise = new Promise<void>((r) => {
                recovery2Requested = r;
            });
            let releaseRecovery2!: () => void;
            const recovery2Gate = new Promise<void>((r) => {
                releaseRecovery2 = r;
            });
            const remote2 = {
                ...baseRemote,
                getMainPage: async (q: Parameters<typeof baseRemote.getMainPage>[0]) => {
                    if (holdNextMainRecoveryPage) {
                        holdNextMainRecoveryPage = false;
                        const snap = await baseRemote.getMainPage(q);
                        recovery2Requested();
                        await recovery2Gate;
                        return snap;
                    }
                    return baseRemote.getMainPage(q);
                },
            };
            const clientNewWs = new ReferenceChatV2Client({
                accountKey: 'acct_t1_new',
                sessionId: 'sess_t1',
                remote: remote2,
                l2MaxRows: 50,
            });
            // Seed at cursor 1 (below retention 62) so catchUp triggers reset
            clientNewWs.handleIncomingMainEvent(server.getMainBroadcastHistory()[0]);
            const reset2Promise = clientNewWs.catchUpMainChanges();
            await recovery2RequestedPromise;

            // While reset2 snapshot (@62) is paused, server commits changeSeq=63 and delivers it via WS!
            server.executeCommand({
                sessionId: 'sess_t1',
                operationId: 'op_t1_u62',
                issuedAt: 201,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_t1_62',
                mainId: 'm_t1_62',
                content: enc('live_during_reset_62'),
            });
            const newerWsEvent =
                server.getMainBroadcastHistory()[server.getMainBroadcastHistory().length - 1];
            clientNewWs.handleIncomingMainEvent(newerWsEvent);

            releaseRecovery2();
            await reset2Promise;
            expect(clientNewWs.getAppliedChangeCursor()).toBe('63');
            expect(
                clientNewWs.getAllCachedMainRows().find((r) => r.id === 'm_t1_62')?.content.c,
            ).toBe('cipher(live_during_reset_62)');

            // Symmetric Process stream T1 check: stale mid-reset process WS changeSeq=2 cannot resurrect old process row 2!
            server.executeCommand({
                sessionId: 'sess_t1',
                operationId: 'op_t1_bt',
                issuedAt: 300,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_t1',
                producerEpoch: 1,
                summaryContent: enc('t1 proc'),
            });
            server.executeCommand({
                sessionId: 'sess_t1',
                operationId: 'op_t1_p1',
                issuedAt: 301,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_t1',
                producerEpoch: 1,
                parts: [{ partId: 'p_1', id: 'pr_t1_1', partKind: 'tool', content: enc('p1') }],
            });

            let holdProcRecovery = false;
            let procRecoveryRequested!: () => void;
            const procRecoveryRequestedPromise = new Promise<void>((r) => {
                procRecoveryRequested = r;
            });
            let releaseProcRecovery!: () => void;
            const procRecoveryGate = new Promise<void>((r) => {
                releaseProcRecovery = r;
            });
            const procRemote = {
                ...baseRemote,
                getProcessPage: async (q: Parameters<typeof baseRemote.getProcessPage>[0]) => {
                    if (holdProcRecovery) {
                        holdProcRecovery = false;
                        const snap = await baseRemote.getProcessPage(q);
                        procRecoveryRequested();
                        await procRecoveryGate;
                        return snap;
                    }
                    return baseRemote.getProcessPage(q);
                },
            };
            const procClient = new ReferenceChatV2Client({
                accountKey: 'acct_t1_proc',
                sessionId: 'sess_t1',
                remote: procRemote,
            });
            await procClient.expandTurn('t_t1', 5);
            expect(procClient.getProcessAppliedCursor('t_t1')).toBe('1');
            procClient.disconnect();

            for (let i = 2; i <= 6; i++) {
                server.executeCommand({
                    sessionId: 'sess_t1',
                    operationId: `op_t1_p${i}`,
                    issuedAt: 300 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_t1',
                    producerEpoch: 1,
                    parts: [
                        {
                            partId: `p_${i}`,
                            id: `pr_t1_${i}`,
                            partKind: 'tool',
                            content: enc(`proc_orig_${i}`),
                        },
                    ],
                });
            }
            const staleProc2Event = server.getProcessBroadcastHistory()[1]; // changeSeq=2, proc_orig_2
            server.executeCommand({
                sessionId: 'sess_t1',
                operationId: 'op_t1_p2_upd',
                issuedAt: 350,
                domain: 'producer',
                type: 'UpsertProcessPart',
                turnId: 't_t1',
                producerEpoch: 1,
                part: { partId: 'p_2', id: 'pr_t1_2', partKind: 'tool', content: enc('proc_REDACTED_2') },
            });
            server.advanceProcessMinRetainedChangeSeq('t_t1', '7');

            holdProcRecovery = true;
            const procResetPromise = procClient.catchUpProcessChanges('t_t1', 2);
            await procRecoveryRequestedPromise;

            // Deliver stale pre-update process WS changeSeq=2 while recovery page is in flight!
            procClient.handleIncomingProcessEvent(staleProc2Event);
            expect(procClient.getCachedProcessRows('t_t1')).toHaveLength(0);

            releaseProcRecovery();
            const procResetRes = await procResetPromise;
            expect(procResetRes.requiresSnapshotReset).toBe(true);
            expect(procClient.getProcessAppliedCursor('t_t1')).toBe('7');
            expect(procClient.getCachedProcessRows('t_t1').find((r) => r.processSeq === 2)).toBeUndefined();
            expect(procClient.getProcessCoverageRanges('t_t1')).toEqual([
                { coveredFromProcessSeq: 5, coveredToProcessSeq: 6, snapshotProcessChangeSeq: '7' },
            ]);

            client.dispose();
            clientNewWs.dispose();
            procClient.dispose();
        });

        it('T2: generation-owned process expand prevents stale failed generation from corrupting newer generation state, buffer, or cursor (Scenarios A & B)', async () => {
            // --- Scenario A: Gen 1 held -> collapse -> Gen 2 succeeds (`ready`) -> Gen 1 fails 503 ---
            const serverA = new ReferenceChatV2Server({ sessionId: 'sess_t2a', now: () => 80_000 });
            serverA.executeCommand({
                sessionId: 'sess_t2a',
                operationId: 'op_t2a_bt',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_t2a',
                producerEpoch: 1,
                summaryContent: enc('t2a'),
            });
            serverA.executeCommand({
                sessionId: 'sess_t2a',
                operationId: 'op_t2a_p1',
                issuedAt: 2,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_t2a',
                producerEpoch: 1,
                parts: [{ partId: 'p1', partKind: 'tool', content: enc('step1') }],
            });

            const baseRemoteA = serverA.createRemoteSource();
            let rejectGen1A!: (err: Error) => void;
            const gen1GateA = new Promise<never>((_, rej) => {
                rejectGen1A = rej;
            });
            let gen1RequestedA!: () => void;
            const gen1RequestedPromiseA = new Promise<void>((r) => {
                gen1RequestedA = r;
            });
            let pageCallsA = 0;
            const remoteA = {
                ...baseRemoteA,
                getProcessPage: async (q: Parameters<typeof baseRemoteA.getProcessPage>[0]) => {
                    pageCallsA += 1;
                    if (pageCallsA === 1) {
                        gen1RequestedA();
                        return gen1GateA;
                    }
                    return baseRemoteA.getProcessPage(q);
                },
            };

            const clientA = new ReferenceChatV2Client({
                accountKey: 'acct_t2a',
                sessionId: 'sess_t2a',
                remote: remoteA,
            });

            // 1. Start Gen 1 expand (held at getProcessPage)
            const gen1PromiseA = clientA.expandTurn('t_t2a');
            await gen1RequestedPromiseA;

            // 2. Collapse & re-expand (Gen 2) -> succeeds to `ready`
            clientA.collapseTurn('t_t2a');
            await clientA.expandTurn('t_t2a');
            expect(clientA.getProcessSubscriptionState('t_t2a')).toBe('ready');
            expect(serverA.getActiveProcessSubscriptionCount('t_t2a')).toBe(1);
            expect(pageCallsA).toBe(2);

            // 3. Gen 1 belatedly rejects with 503 -> MUST NOT taint Gen 2's `ready` state or subscription!
            rejectGen1A(new Error('503 Late Gen 1 Failure'));
            await expect(gen1PromiseA).rejects.toThrow('503 Late Gen 1 Failure');

            expect(clientA.getProcessSubscriptionState('t_t2a')).toBe('ready');
            expect(serverA.getActiveProcessSubscriptionCount('t_t2a')).toBe(1);

            // 4. Subsequent expandTurn hits idempotent fast-return (NO 3rd snapshot fetch!) & live WS still flows!
            await clientA.expandTurn('t_t2a');
            expect(pageCallsA).toBe(2);
            serverA.executeCommand({
                sessionId: 'sess_t2a',
                operationId: 'op_t2a_p2',
                issuedAt: 3,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_t2a',
                producerEpoch: 1,
                parts: [{ partId: 'p2', partKind: 'tool', content: enc('live_step2') }],
            });
            expect(clientA.getCachedProcessRows('t_t2a')).toHaveLength(2);
            clientA.dispose();

            // --- Scenario B: Gen 1 held -> collapse -> Gen 2 in `snapshot_loading` -> Gen 1 fails 503 -> 2 WS arrive -> Gen 2 old snapshot resolves ---
            const serverB = new ReferenceChatV2Server({ sessionId: 'sess_t2b', now: () => 81_000 });
            serverB.executeCommand({
                sessionId: 'sess_t2b',
                operationId: 'op_t2b_bt',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_t2b',
                producerEpoch: 1,
                summaryContent: enc('t2b'),
            });

            const baseRemoteB = serverB.createRemoteSource();
            let rejectGen1B!: (err: Error) => void;
            const gen1GateB = new Promise<never>((_, rej) => {
                rejectGen1B = rej;
            });
            let gen1RequestedB!: () => void;
            const gen1RequestedPromiseB = new Promise<void>((r) => {
                gen1RequestedB = r;
            });
            let releaseGen2B!: () => void;
            const gen2GateB = new Promise<void>((r) => {
                releaseGen2B = r;
            });
            let gen2RequestedB!: () => void;
            const gen2RequestedPromiseB = new Promise<void>((r) => {
                gen2RequestedB = r;
            });

            let pageCallsB = 0;
            const remoteB = {
                ...baseRemoteB,
                getProcessPage: async (q: Parameters<typeof baseRemoteB.getProcessPage>[0]) => {
                    pageCallsB += 1;
                    if (pageCallsB === 1) {
                        gen1RequestedB();
                        return gen1GateB;
                    }
                    if (pageCallsB === 2) {
                        // Capture empty snapshot (@changeSeq=0) BEFORE the 2 live WS events occur!
                        const snapAtZero = await baseRemoteB.getProcessPage(q);
                        gen2RequestedB();
                        await gen2GateB;
                        return snapAtZero;
                    }
                    return baseRemoteB.getProcessPage(q);
                },
            };

            const clientB = new ReferenceChatV2Client({
                accountKey: 'acct_t2b',
                sessionId: 'sess_t2b',
                remote: remoteB,
            });

            // 1. Start Gen 1 expand (held)
            const gen1PromiseB = clientB.expandTurn('t_t2b');
            await gen1RequestedPromiseB;

            // 2. Collapse & start Gen 2 expand (enters `snapshot_loading`, held with snapshot @0)
            clientB.collapseTurn('t_t2b');
            const gen2PromiseB = clientB.expandTurn('t_t2b');
            await gen2RequestedPromiseB;
            expect(clientB.getProcessSubscriptionState('t_t2b')).toBe('snapshot_loading');

            // 3. Gen 1 belatedly fails 503 while Gen 2 is mid-snapshot -> MUST NOT delete Gen 2's buffer or state!
            rejectGen1B(new Error('503 Late Gen 1 During Gen 2 Snapshot'));
            await expect(gen1PromiseB).rejects.toThrow('503 Late Gen 1 During Gen 2 Snapshot');
            expect(clientB.getProcessSubscriptionState('t_t2b')).toBe('snapshot_loading');

            // 4. Two live process WS events arrive while Gen 2 is still awaiting snapshot -> MUST stay buffered in Gen 2!
            for (let i = 1; i <= 2; i++) {
                serverB.executeCommand({
                    sessionId: 'sess_t2b',
                    operationId: `op_t2b_p${i}`,
                    issuedAt: 10 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_t2b',
                    producerEpoch: 1,
                    parts: [{ partId: `p_${i}`, partKind: 'tool', content: enc(`buffered_${i}`) }],
                });
            }
            // Buffer is still intact (not prematurely applied before snapshot!)
            expect(clientB.getProcessAppliedCursor('t_t2b')).toBe('0');

            // 5. Release Gen 2 snapshot (@0) -> installs snapshot, drains buffered WS 1 & 2, cursor reaches '2' (NEVER regresses to '0'!)
            releaseGen2B();
            await gen2PromiseB;

            expect(clientB.getProcessSubscriptionState('t_t2b')).toBe('ready');
            expect(clientB.getProcessAppliedCursor('t_t2b')).toBe('2');
            expect(clientB.getNeedsProcessCatchUp('t_t2b')).toBe(false);
            expect(clientB.getCachedProcessRows('t_t2b').map((r) => r.processSeq)).toEqual([1, 2]);
            expect(serverB.getActiveProcessSubscriptionCount('t_t2b')).toBe(1);

            clientB.dispose();
        });

        it('T3: content_update (or any upsert) on an existing pending blocking card CANNOT mutate blocksTurnForInput to bypass waiting_input (Server + Oracle)', () => {
            const server = new ReferenceChatV2Server({ sessionId: 'sess_t3', now: () => 90_000 });
            server.executeCommand({
                sessionId: 'sess_t3',
                operationId: 'op_t3_bt',
                issuedAt: 1,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_t3',
                capsuleMainId: 'm_t3_cap',
                producerEpoch: 1,
                summaryContent: enc('t3'),
            });
            server.executeCommand({
                sessionId: 'sess_t3',
                operationId: 'op_t3_card',
                issuedAt: 2,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_t3',
                producerEpoch: 1,
                cardId: 'card_t3_approval',
                mainId: 'm_t3_card',
                cardState: 'pending',
                landmark: 'question',
                content: enc('Approve deployment?'),
                blocksTurnForInput: true,
            });
            expect(
                server.getAllMainRows().find((r) => r.id === 'm_t3_cap')!.turnControl!.turnStatus,
            ).toBe('waiting_input');

            // 1. Counterexample: content_update attempting to flip blocksTurnForInput true -> false MUST BE REJECTED!
            const sneakUnblock = server.executeCommand({
                sessionId: 'sess_t3',
                operationId: 'op_t3_sneak_unblock',
                issuedAt: 3,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_t3',
                producerEpoch: 1,
                cardId: 'card_t3_approval',
                cardState: 'pending',
                mutationKind: 'content_update',
                content: enc('Updated text while trying to unblock'),
                blocksTurnForInput: false,
            });
            expect(sneakUnblock.httpStatus).toBe(409);
            expect(sneakUnblock.errorCode).toBe('card_state_mutation_forbidden');

            const cardAfterReject = server.getAllMainRows().find((r) => r.id === 'm_t3_card')!;
            expect(cardAfterReject.cardState).toBe('pending');
            expect(cardAfterReject.decisionVersion).toBe(0);
            expect(cardAfterReject.blocksTurnForInput).toBe(true);
            expect(cardAfterReject.content.c).toBe('cipher(Approve deployment?)');
            expect(
                server.getAllMainRows().find((r) => r.id === 'm_t3_cap')!.turnControl!.turnStatus,
            ).toBe('waiting_input');

            // 2. Legitimate content_update preserving blocksTurnForInput (omitted) updates content while keeping waiting_input!
            const validContentUpd = server.executeCommand({
                sessionId: 'sess_t3',
                operationId: 'op_t3_valid_content',
                issuedAt: 4,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: 't_t3',
                producerEpoch: 1,
                cardId: 'card_t3_approval',
                cardState: 'pending',
                mutationKind: 'content_update',
                content: enc('Approve deployment? (detail attached)'),
            });
            expect(validContentUpd.status).toBe('applied');
            expect(server.getAllMainRows().find((r) => r.id === 'm_t3_card')!.blocksTurnForInput).toBe(
                true,
            );
            expect(
                server.getAllMainRows().find((r) => r.id === 'm_t3_cap')!.turnControl!.turnStatus,
            ).toBe('waiting_input');

            // 3. Independent Naive Oracle MUST also reject mutating blocksTurnForInput on an existing card!
            expect(() =>
                evaluateNaiveOracle([
                    { kind: 'turn_begin', turnId: 't_t3', capsuleId: 'm_t3_cap' },
                    {
                        kind: 'card_upsert',
                        id: 'm_t3_card',
                        cardId: 'card_t3_approval',
                        turnId: 't_t3',
                        cardState: 'pending',
                        blocksTurnForInput: true,
                    },
                    {
                        kind: 'card_upsert',
                        id: 'm_t3_card',
                        cardId: 'card_t3_approval',
                        turnId: 't_t3',
                        cardState: 'pending',
                        mutationKind: 'content_update',
                        blocksTurnForInput: false,
                    },
                ]),
            ).toThrow('ORACLE_VIOLATION');
        });

        it('T1-503: failed reset recovery snapshot transitions to recovery_failed (keeping barrier active against stale WS and non-recovery latest refresh) until retry succeeds (main & process symmetric)', async () => {
            // --- Main stream symmetric test ---
            const server = new ReferenceChatV2Server({ sessionId: 'sess_t1_503', now: () => 95_000 });
            server.executeCommand({
                sessionId: 'sess_t1_503',
                operationId: 'op_t1_503_u1',
                issuedAt: 1,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_t1_503_1',
                mainId: 'm_t1_503_1',
                content: enc('orig1'),
            });

            const baseRemote = server.createRemoteSource();
            let failNextMainPage = false;
            const remote = {
                ...baseRemote,
                getMainPage: async (q: Parameters<typeof baseRemote.getMainPage>[0]) => {
                    if (failNextMainPage) {
                        failNextMainPage = false;
                        throw new Error('503 Main Reset Recovery Unavailable');
                    }
                    return baseRemote.getMainPage(q);
                },
            };

            const client = new ReferenceChatV2Client({
                accountKey: 'acct_t1_503',
                sessionId: 'sess_t1_503',
                remote,
                l2MaxRows: 50,
            });
            await client.loadMainPage({ mode: 'latest', limit: 10 });
            expect(client.getAppliedChangeCursor()).toBe('1');
            expect(client.getMainResetState()).toBe('ready');

            for (let i = 2; i <= 60; i++) {
                server.executeCommand({
                    sessionId: 'sess_t1_503',
                    operationId: `op_t1_503_u${i}`,
                    issuedAt: i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_t1_503_${i}`,
                    mainId: `m_t1_503_${i}`,
                    content: enc(`orig${i}`),
                });
            }
            const staleSeq2Ws = server.getMainBroadcastHistory()[1]; // changeSeq=2, orig2
            server.redactMainRowInPlace('m_t1_503_2', enc('[withdrawn-t1-503]'));
            server.advanceMinRetainedChangeSeq('61');

            // 1. Trigger reset -> recovery snapshot throws 503!
            failNextMainPage = true;
            await expect(client.catchUpMainChanges()).rejects.toThrow(
                '503 Main Reset Recovery Unavailable',
            );
            expect(client.getMainResetState()).toBe('recovery_failed');
            expect(client.getNeedsMainCatchUp()).toBe(true);
            expect(client.getAllCachedMainRows()).toHaveLength(0);
            expect(client.getCoverageRanges()).toEqual([]);

            // 2. While in `recovery_failed`, stale pre-redaction WS `changeSeq=2` arrives -> MUST BE BLOCKED!
            client.handleIncomingMainEvent(staleSeq2Ws);
            expect(client.getAllCachedMainRows()).toHaveLength(0);
            expect(client.getCoverageRanges()).toEqual([]);
            expect(client.getL2Projection().items).toHaveLength(0);
            expect(client.getNeedsMainCatchUp()).toBe(true);

            // Non-recovery `latest` refresh MUST NOT bypass `recovery_failed` barrier!
            await client.loadMainPage({ mode: 'latest', limit: 10 });
            expect(client.getMainResetState()).toBe('recovery_failed');
            expect(client.getAllCachedMainRows()).toHaveLength(0);

            // 3. Retry recovery via `catchUpMainChanges()` -> succeeds, transitions back to `'ready'`!
            const retryRes = await client.catchUpMainChanges();
            expect(retryRes.requiresSnapshotReset).toBe(true);
            expect(client.getMainResetState()).toBe('ready');
            expect(client.getAppliedChangeCursor()).toBe('61');
            expect(client.getNeedsMainCatchUp()).toBe(false);
            expect(client.getCoverageRanges()).toEqual([
                { coveredFromSeq: 11, coveredToSeq: 60, snapshotChangeSeq: '61' },
            ]);
            expect(client.getAllCachedMainRows().find((r) => r.mainSeq === 2)).toBeUndefined();

            // 4. Subsequent new live WS (`changeSeq=62`) is accepted normally!
            client.connectMain();
            server.executeCommand({
                sessionId: 'sess_t1_503',
                operationId: 'op_t1_503_u61',
                issuedAt: 200,
                domain: 'client',
                type: 'SendUserMessage',
                localId: 'loc_t1_503_61',
                mainId: 'm_t1_503_61',
                content: enc('post_recovery_live_61'),
            });
            expect(client.getAppliedChangeCursor()).toBe('62');
            expect(
                client.getAllCachedMainRows().find((r) => r.id === 'm_t1_503_61')?.content.c,
            ).toBe('cipher(post_recovery_live_61)');

            // --- Symmetric Process stream test ---
            server.executeCommand({
                sessionId: 'sess_t1_503',
                operationId: 'op_t1_503_bt',
                issuedAt: 300,
                domain: 'producer',
                type: 'BeginTurn',
                turnId: 't_t1_503',
                producerEpoch: 1,
                summaryContent: enc('t1_503 proc'),
            });
            server.executeCommand({
                sessionId: 'sess_t1_503',
                operationId: 'op_t1_503_p1',
                issuedAt: 301,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_t1_503',
                producerEpoch: 1,
                parts: [{ partId: 'p_1', id: 'pr_t1_503_1', partKind: 'tool', content: enc('p1') }],
            });

            let failNextProcPage = false;
            const procRemote = {
                ...baseRemote,
                getProcessPage: async (q: Parameters<typeof baseRemote.getProcessPage>[0]) => {
                    if (failNextProcPage) {
                        failNextProcPage = false;
                        throw new Error('503 Process Reset Recovery Unavailable');
                    }
                    return baseRemote.getProcessPage(q);
                },
            };
            const procClient = new ReferenceChatV2Client({
                accountKey: 'acct_t1_503_proc',
                sessionId: 'sess_t1_503',
                remote: procRemote,
            });
            await procClient.expandTurn('t_t1_503', 5);
            expect(procClient.getProcessAppliedCursor('t_t1_503')).toBe('1');
            procClient.disconnect();

            for (let i = 2; i <= 6; i++) {
                server.executeCommand({
                    sessionId: 'sess_t1_503',
                    operationId: `op_t1_503_p${i}`,
                    issuedAt: 300 + i,
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId: 't_t1_503',
                    producerEpoch: 1,
                    parts: [
                        {
                            partId: `p_${i}`,
                            id: `pr_t1_503_${i}`,
                            partKind: 'tool',
                            content: enc(`proc_orig_${i}`),
                        },
                    ],
                });
            }
            const staleProc2Ws = server.getProcessBroadcastHistory()[1]; // changeSeq=2, proc_orig_2
            server.executeCommand({
                sessionId: 'sess_t1_503',
                operationId: 'op_t1_503_p2_upd',
                issuedAt: 350,
                domain: 'producer',
                type: 'UpsertProcessPart',
                turnId: 't_t1_503',
                producerEpoch: 1,
                part: {
                    partId: 'p_2',
                    id: 'pr_t1_503_2',
                    partKind: 'tool',
                    content: enc('proc_REDACTED_503'),
                },
            });
            server.advanceProcessMinRetainedChangeSeq('t_t1_503', '7');

            // 1. Process reset recovery throws 503 -> stays in `recovery_failed`!
            failNextProcPage = true;
            await expect(procClient.catchUpProcessChanges('t_t1_503', 2)).rejects.toThrow(
                '503 Process Reset Recovery Unavailable',
            );
            expect(procClient.getProcessResetState('t_t1_503')).toBe('recovery_failed');
            expect(procClient.getNeedsProcessCatchUp('t_t1_503')).toBe(true);
            expect(procClient.getCachedProcessRows('t_t1_503')).toHaveLength(0);

            // 2. Stale process WS `changeSeq=2` during `recovery_failed` MUST BE BLOCKED!
            procClient.handleIncomingProcessEvent(staleProc2Ws);
            expect(procClient.getCachedProcessRows('t_t1_503')).toHaveLength(0);
            expect(procClient.getNeedsProcessCatchUp('t_t1_503')).toBe(true);

            // 3. Retry recovery succeeds -> back to `'ready'`, cursor `'7'`, coverage `[5..6]@7`!
            const procRetry = await procClient.catchUpProcessChanges('t_t1_503', 2);
            expect(procRetry.requiresSnapshotReset).toBe(true);
            expect(procClient.getProcessResetState('t_t1_503')).toBe('ready');
            expect(procClient.getProcessAppliedCursor('t_t1_503')).toBe('7');
            expect(procClient.getNeedsProcessCatchUp('t_t1_503')).toBe(false);
            expect(
                procClient.getCachedProcessRows('t_t1_503').find((r) => r.processSeq === 2),
            ).toBeUndefined();

            // 4. Subsequent new process WS (`changeSeq=8`) is received normally!
            server.executeCommand({
                sessionId: 'sess_t1_503',
                operationId: 'op_t1_503_p7',
                issuedAt: 360,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: 't_t1_503',
                producerEpoch: 1,
                parts: [{ partId: 'p_7', id: 'pr_t1_503_7', partKind: 'tool', content: enc('live_7') }],
            });
            const liveProc7Ws =
                server.getProcessBroadcastHistory()[server.getProcessBroadcastHistory().length - 1];
            procClient.handleIncomingProcessEvent(liveProc7Ws);
            expect(procClient.getProcessAppliedCursor('t_t1_503')).toBe('8');
            expect(
                procClient.getCachedProcessRows('t_t1_503').find((r) => r.id === 'pr_t1_503_7')
                    ?.content.c,
            ).toBe('cipher(live_7)');

            client.dispose();
            procClient.dispose();
        });
    });
});
