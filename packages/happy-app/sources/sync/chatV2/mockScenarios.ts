/**
 * High-Fidelity Built-In Stress & Fault Scenarios for Phase 1 Verification,
 * Phase 2 App (`ChatListV2.tsx`), and Phase 3 Web (`ChatListV2.web.tsx`).
 *
 * Scenarios:
 * 1. `long_2000_main`: 2,000 main messages with multi-image attachments, 8-column wide tables,
 *    long code blocks, all 6 landmark kinds, and multiple collapsed turns.
 * 2. `streaming_large_turn`: Actively streaming thinking turn with 200~2,000 steps,
 *    interleaved approval cards, async HTML preview cards, and live ephemeral stream delta driver.
 * 3. `background_500_unread`: Session with saved ReadingPosition + helper to inject 500
 *    background unread messages to verify Telegram anchor pinning and `v=99+` counter.
 * 4. `callback_redact_reset`: Subsession background callback turn, in-place redacted readable
 *    row (immutable readable ledger P0-B), and `requiresSnapshotReset` compaction trigger.
 */

import {
    CommandReceipt,
    EncryptedContent,
    EphemeralStreamDelta,
    MainSeq,
    MessageLandmarkV2,
    ReadingPosition,
    computeFinalizationManifestDigest,
} from './contracts';
import {
    ImmediateVirtualClock,
    MockChatV2RemoteSource,
    MockNetworkPreset,
    VirtualClock,
} from './mockRemoteSource';
import { ReferenceChatV2Server } from './referenceEngine';

// ============================================================================
// 1. Mock Encrypted Payload Codec (For Rich UI Rendering & Decrypt Cache)
// ============================================================================

export type MockDecodedKind =
    | 'markdown'
    | 'turn_summary'
    | 'process_step'
    | 'approval_card'
    | 'html_preview_card'
    | 'callback_event'
    | 'redacted';

export interface MockImageAttachment {
    id: string;
    url: string;
    width: number;
    height: number;
    alt: string;
}

export interface MockDecodedPayload {
    kind: MockDecodedKind;
    text: string;
    title?: string;
    images?: MockImageAttachment[];
    hasWideTable?: boolean;
    hasLongCodeBlock?: boolean;
    toolName?: string;
    htmlPreview?: string;
    redacted?: boolean;
    meta?: Record<string, string | number | boolean>;
}

const MOCK_CIPHER_PREFIX = 'v2mock:';

export function encodeMockPayload(payload: MockDecodedPayload): EncryptedContent {
    return {
        t: 'encrypted',
        c: `${MOCK_CIPHER_PREFIX}${JSON.stringify(payload)}`,
    };
}

export function decodeMockPayload(content: EncryptedContent): MockDecodedPayload {
    if (content.c.startsWith(MOCK_CIPHER_PREFIX)) {
        try {
            return JSON.parse(content.c.slice(MOCK_CIPHER_PREFIX.length)) as MockDecodedPayload;
        } catch {
            // Fall through to plain wrapper
        }
    }
    return {
        kind: 'markdown',
        text: content.c,
    };
}

function buildWide8ColumnTableMarkdown(index: number): string {
    return [
        `### Multi-Region Benchmark Matrix #${index}`,
        '',
        '| Region | Cluster | P50 (ms) | P95 (ms) | P99 (ms) | Throughput (req/s) | Error Rate | Status |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
        `| us-west-2 | prod-a-${index} | 12.4 | 28.1 | 44.7 | 18,420 | 0.01% | healthy |`,
        `| us-east-1 | prod-b-${index} | 14.9 | 31.5 | 51.2 | 22,190 | 0.02% | healthy |`,
        `| eu-central-1 | prod-c-${index} | 19.2 | 41.0 | 67.3 | 14,880 | 0.01% | healthy |`,
        `| ap-northeast-1 | prod-d-${index} | 21.8 | 45.6 | 73.9 | 16,040 | 0.03% | degraded |`,
    ].join('\n');
}

function buildLongCodeBlockMarkdown(index: number): string {
    const lines = [
        `### Generated Synchronization Kernel #${index}`,
        '```typescript',
        `export function reconcileWindow_${index}(rows: readonly number[], cursor: bigint): number {`,
        '    let acc = 0;',
        '    for (let i = 0; i < rows.length; i++) {',
        '        const seq = rows[i];',
        '        if (BigInt(seq) > cursor) {',
        '            acc += (seq * 31) ^ (i + 7);',
        '        }',
        '    }',
    ];
    for (let k = 0; k < 24; k++) {
        lines.push(`    // invariant check step ${k + 1}: preserve contiguous L2 range #${index}`);
    }
    lines.push('    return acc;');
    lines.push('}');
    lines.push('```');
    return lines.join('\n');
}

function buildMultiImageAttachments(index: number): MockImageAttachment[] {
    return [
        {
            id: `img_${index}_1`,
            url: `https://mock.happy.local/assets/shot-${index}-1.png`,
            width: 1280,
            height: 720,
            alt: `Architecture diagram ${index}-1`,
        },
        {
            id: `img_${index}_2`,
            url: `https://mock.happy.local/assets/shot-${index}-2.png`,
            width: 1080,
            height: 1350,
            alt: `Flamegraph capture ${index}-2`,
        },
        {
            id: `img_${index}_3`,
            url: `https://mock.happy.local/assets/shot-${index}-3.png`,
            width: 1600,
            height: 900,
            alt: `Profiler snapshot ${index}-3`,
        },
    ];
}

// ============================================================================
// 2. Scenario Catalog & Common Types
// ============================================================================

export type MockScenarioId =
    | 'long_2000_main'
    | 'streaming_large_turn'
    | 'background_500_unread'
    | 'callback_redact_reset';

export interface MockScenarioDescriptor {
    id: MockScenarioId;
    title: string;
    description: string;
}

export const MOCK_SCENARIO_CATALOG: readonly MockScenarioDescriptor[] = [
    {
        id: 'long_2000_main',
        title: '2,000 主干超长会话',
        description: '含多图、8 列宽表、长代码块、全部 6 类地标与多轮折叠过程，用于长列表滚动与内存封顶压测。',
    },
    {
        id: 'streaming_large_turn',
        title: '流式思考 + 大轮次（200~2,000 步）',
        description: '含正在流式思考的大轮次、穿插阻塞审批卡、异步 HTML 预览卡与实时流式增量驱动器。',
    },
    {
        id: 'background_500_unread',
        title: '后台新增 500 条未读',
        description: '验证 Telegram 阅读位置恢复锚点固定（INV-11）与右下角精确计数 v=500（99+）。',
    },
    {
        id: 'callback_redact_reset',
        title: '回调轮次 + 撤回占位 + Snapshot Reset',
        description: '含无用户行子会话回调、原地撤回占位（不可变可读账本）与 requiresSnapshotReset 恢复触发器。',
    },
] as const;

export interface BaseScenarioOptions {
    sessionId?: string;
    seed?: number;
    preset?: MockNetworkPreset;
    clock?: VirtualClock;
}

// ============================================================================
// 3. Scenario 1: 2,000 Main Messages Ultra-Long Session
// ============================================================================

export interface Long2000MainScenarioOptions extends BaseScenarioOptions {
    /** Exact target main row count (default 2000). */
    targetMainCount?: number;
    /** Number of process steps per collapsed turn (default 4). */
    processStepsPerTurn?: number;
}

export interface Long2000MainScenario {
    id: 'long_2000_main';
    sessionId: string;
    server: ReferenceChatV2Server;
    remote: MockChatV2RemoteSource;
    turnIds: string[];
    landmarkCounts: Record<MessageLandmarkV2, number>;
    totalMainCount: number;
    totalReadable: number;
}

export function buildLong2000MainScenario(
    options: Long2000MainScenarioOptions = {},
): Long2000MainScenario {
    const sessionId = options.sessionId ?? 'mock_sess_long_2000';
    const targetMainCount = Math.max(10, options.targetMainCount ?? 2000);
    const processStepsPerTurn = Math.max(1, options.processStepsPerTurn ?? 4);
    const clock = options.clock ?? new ImmediateVirtualClock(1_700_000_000_000);
    const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

    const turnIds: string[] = [];
    const landmarkCounts: Record<MessageLandmarkV2, number> = {
        prompt: 0,
        question: 0,
        'question-answer': 0,
        preview: 0,
        'preview-answer': 0,
        resource: 0,
    };

    let opSeq = 1;
    let turnIndex = 0;
    const nextOp = (prefix: string) => `${prefix}_${opSeq++}`;
    const currentMainCount = () => server.getSessionWatermark().mainLatestSeq;

    // Emit rich cycles until we hit exact `targetMainCount`.
    while (currentMainCount() < targetMainCount) {
        const remaining = targetMainCount - currentMainCount();
        turnIndex += 1;

        // If fewer than 4 slots remain, pad cleanly with user messages so we hit exact targetMainCount.
        if (remaining < 4) {
            const idx = currentMainCount() + 1;
            server.executeCommand({
                sessionId,
                operationId: nextOp('op_pad_u'),
                issuedAt: clock.now() + idx,
                domain: 'client',
                type: 'SendUserMessage',
                localId: `loc_pad_${idx}`,
                mainId: `m_pad_${idx}`,
                landmark: 'prompt',
                previewCiphertext: `preview:prompt #${idx}`,
                content: encodeMockPayload({
                    kind: 'markdown',
                    text: `Follow-up prompt #${idx}: verify final checklist.`,
                }),
            });
            landmarkCounts.prompt += 1;
            continue;
        }

        const turnId = `turn_long_${turnIndex}`;
        turnIds.push(turnId);
        const userMainId = `m_u_${turnIndex}`;
        const capsuleMainId = `m_cap_${turnIndex}`;

        // 1. User prompt (with multi-image attachments every 5th turn)
        const hasImages = turnIndex % 5 === 1;
        server.executeCommand({
            sessionId,
            operationId: nextOp('op_u'),
            issuedAt: clock.now() + turnIndex * 100,
            domain: 'client',
            type: 'SendUserMessage',
            localId: `loc_u_${turnIndex}`,
            mainId: userMainId,
            landmark: 'prompt',
            previewCiphertext: `preview:turn ${turnIndex} prompt`,
            content: encodeMockPayload({
                kind: 'markdown',
                text: hasImages
                    ? `Analyze these 3 screenshots for turn #${turnIndex} and optimize layout jitter.`
                    : `Turn #${turnIndex}: inspect module metrics and propose concrete patch.`,
                images: hasImages ? buildMultiImageAttachments(turnIndex) : undefined,
            }),
        });
        landmarkCounts.prompt += 1;

        // 2. BeginTurn capsule
        server.executeCommand({
            sessionId,
            operationId: nextOp('op_beg'),
            issuedAt: clock.now() + turnIndex * 100 + 5,
            domain: 'producer',
            type: 'BeginTurn',
            turnId,
            capsuleMainId,
            triggerId: userMainId,
            producerEpoch: 1,
            leaseExpiresAt: clock.now() + 600_000,
            summaryContent: encodeMockPayload({
                kind: 'turn_summary',
                title: `Turn #${turnIndex} thinking`,
                text: `Executed ${processStepsPerTurn} tool/reasoning steps`,
            }),
        });

        // 3. Process steps
        const parts = [];
        for (let s = 1; s <= processStepsPerTurn; s++) {
            parts.push({
                id: `p_${turnIndex}_${s}`,
                partId: `part_${turnIndex}_${s}`,
                turnOrdinal: s - 1,
                partKind:
                    s === 1
                        ? ('reasoning' as const)
                        : s % 2 === 0
                          ? ('tool' as const)
                          : ('tool_result' as const),
                content: encodeMockPayload({
                    kind: 'process_step',
                    toolName: s % 2 === 0 ? 'ReadFile' : undefined,
                    text: `Turn ${turnIndex} step ${s}: analyzing diff and coverage map.`,
                }),
            });
        }
        server.executeCommand({
            sessionId,
            operationId: nextOp('op_proc'),
            issuedAt: clock.now() + turnIndex * 100 + 10,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId,
            producerEpoch: 1,
            parts,
        });

        // 4. Interleave question/question-answer or preview/preview-answer cards when space allows
        const remAfterCap = targetMainCount - currentMainCount();
        if (turnIndex % 6 === 2 && remAfterCap >= 3) {
            const cardId = `card_q_${turnIndex}`;
            const cardMainId = `m_card_q_${turnIndex}`;
            const ansMainId = `m_ans_q_${turnIndex}`;
            server.executeCommand({
                sessionId,
                operationId: nextOp('op_q'),
                issuedAt: clock.now() + turnIndex * 100 + 15,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId,
                producerEpoch: 1,
                cardId,
                mainId: cardMainId,
                cardState: 'pending',
                landmark: 'question',
                blocksTurnForInput: true,
                previewCiphertext: `preview:question #${turnIndex}`,
                content: encodeMockPayload({
                    kind: 'approval_card',
                    title: `Approve migration #${turnIndex}?`,
                    text: 'Confirm applying schema migration to staging cluster.',
                }),
            });
            landmarkCounts.question += 1;

            server.executeCommand({
                sessionId,
                operationId: nextOp('op_q_ans'),
                issuedAt: clock.now() + turnIndex * 100 + 20,
                domain: 'client',
                type: 'RespondCard',
                cardId,
                expectedDecisionVersion: 0,
                nextState: 'resolved',
                responseContent: encodeMockPayload({
                    kind: 'approval_card',
                    title: `Migration #${turnIndex} approved`,
                    text: 'Approved by user.',
                }),
                answerLandmark: 'question-answer',
                answerMainId: ansMainId,
                answerLocalId: `loc_ans_${turnIndex}`,
                answerContent: encodeMockPayload({
                    kind: 'markdown',
                    text: `Approved migration #${turnIndex}.`,
                }),
            });
            landmarkCounts['question-answer'] += 1;
        } else if (turnIndex % 6 === 4 && remAfterCap >= 2) {
            const cardId = `card_prev_${turnIndex}`;
            const cardMainId = `m_card_prev_${turnIndex}`;
            server.executeCommand({
                sessionId,
                operationId: nextOp('op_prev_prep'),
                issuedAt: clock.now() + turnIndex * 100 + 15,
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId,
                producerEpoch: 1,
                cardId,
                mainId: cardMainId,
                cardState: 'preparing',
                landmark: 'preview',
                previewCiphertext: `preview:html report #${turnIndex}`,
                content: encodeMockPayload({
                    kind: 'html_preview_card',
                    title: `Rendering HTML preview #${turnIndex}...`,
                    text: 'Building interactive chart...',
                }),
            });
            // Keep half as `preview` and resolve the other half as `preview-answer` so ALL 6 landmarks appear!
            if (turnIndex % 12 === 4) {
                server.executeCommand({
                    sessionId,
                    operationId: nextOp('op_prev_done'),
                    issuedAt: clock.now() + turnIndex * 100 + 20,
                    domain: 'producer',
                    type: 'UpsertMainCard',
                    turnId,
                    producerEpoch: 1,
                    cardId,
                    cardState: 'resolved',
                    landmark: 'preview-answer',
                    relatedMainId: cardMainId,
                    previewCiphertext: `preview-answer:html report #${turnIndex}`,
                    content: encodeMockPayload({
                        kind: 'html_preview_card',
                        title: `HTML report #${turnIndex} ready`,
                        text: 'Interactive preview ready.',
                        htmlPreview: `<html><body><h1>Report ${turnIndex}</h1></body></html>`,
                    }),
                });
                landmarkCounts['preview-answer'] += 1;
            } else {
                server.executeCommand({
                    sessionId,
                    operationId: nextOp('op_prev_done_keep'),
                    issuedAt: clock.now() + turnIndex * 100 + 20,
                    domain: 'producer',
                    type: 'UpsertMainCard',
                    turnId,
                    producerEpoch: 1,
                    cardId,
                    cardState: 'resolved',
                    landmark: 'preview',
                    previewCiphertext: `preview:html report #${turnIndex}`,
                    content: encodeMockPayload({
                        kind: 'html_preview_card',
                        title: `HTML preview #${turnIndex}`,
                        text: 'Preview card ready.',
                        htmlPreview: `<html><body><div>Preview ${turnIndex}</div></body></html>`,
                    }),
                });
                landmarkCounts.preview += 1;
            }
        }

        // 5. FinalizeTurn with rich assistant reply (wide table / long code block / resource landmark)
        const finalMainId = `m_ast_${turnIndex}`;
        const finalPartId = `part_final_${turnIndex}`;
        const includeWideTable = turnIndex % 4 === 1;
        const includeLongCode = turnIndex % 4 === 2;
        const isResourceLandmark = turnIndex % 5 === 0;
        const textSections: string[] = [
            `## Result for Turn #${turnIndex}`,
            'All invariants verified with zero drift.',
        ];
        if (includeWideTable) textSections.push(buildWide8ColumnTableMarkdown(turnIndex));
        if (includeLongCode) textSections.push(buildLongCodeBlockMarkdown(turnIndex));

        const manifestBase = {
            finalizationId: `fin_${turnIndex}`,
            turnId,
            promotedParts: [{ mainId: finalMainId, partId: finalPartId, turnOrdinal: 0 }],
            terminalStatus: 'completed' as const,
            completedAt: clock.now() + turnIndex * 100 + 30,
        };
        const manifest = {
            ...manifestBase,
            manifestDigest: computeFinalizationManifestDigest(manifestBase),
        };

        server.executeCommand({
            sessionId,
            operationId: nextOp('op_fin'),
            issuedAt: clock.now() + turnIndex * 100 + 30,
            domain: 'producer',
            type: 'FinalizeTurn',
            turnId,
            producerEpoch: 1,
            manifest,
            finalParts: [
                {
                    mainId: finalMainId,
                    partId: finalPartId,
                    turnOrdinal: 0,
                    landmark: isResourceLandmark ? 'resource' : null,
                    previewCiphertext: isResourceLandmark ? `resource:artifact #${turnIndex}` : null,
                    content: encodeMockPayload({
                        kind: 'markdown',
                        text: textSections.join('\n\n'),
                        hasWideTable: includeWideTable,
                        hasLongCodeBlock: includeLongCode,
                        images: turnIndex % 7 === 0 ? buildMultiImageAttachments(turnIndex).slice(0, 2) : undefined,
                    }),
                },
            ],
            summaryContent: encodeMockPayload({
                kind: 'turn_summary',
                title: `Turn #${turnIndex} completed`,
                text: `Completed ${processStepsPerTurn} steps`,
            }),
        });
        if (isResourceLandmark) {
            landmarkCounts.resource += 1;
        }
    }

    const remote = new MockChatV2RemoteSource({
        seed: options.seed ?? 1001,
        preset: options.preset ?? 'fast',
        clock,
        servers: [server],
    });
    const wm = server.getSessionWatermark();

    return {
        id: 'long_2000_main',
        sessionId,
        server,
        remote,
        turnIds,
        landmarkCounts,
        totalMainCount: wm.mainLatestSeq,
        totalReadable: wm.totalReadable,
    };
}

// ============================================================================
// 4. Scenario 2: Actively Streaming Thinking + 200~2,000 Step Large Turn
// ============================================================================

export interface StreamingLargeTurnScenarioOptions extends BaseScenarioOptions {
    /** Number of persisted process steps to pre-seed in the active turn (default 250; supports up to 2000). */
    stepCount?: number;
}

export interface StreamingLargeTurnScenario {
    id: 'streaming_large_turn';
    sessionId: string;
    activeTurnId: string;
    streamingPartId: string;
    pendingApprovalCardId: string;
    previewCardId: string;
    server: ReferenceChatV2Server;
    remote: MockChatV2RemoteSource;
    emitNextStreamDelta(chunk?: string): EphemeralStreamDelta;
    appendNextProcessStep(text?: string): CommandReceipt;
    resolveApprovalCard(decision?: 'resolved' | 'rejected'): CommandReceipt;
    resolveHtmlPreviewCard(): CommandReceipt;
    finalizeActiveTurn(finalText?: string): CommandReceipt;
}

export function buildStreamingLargeTurnScenario(
    options: StreamingLargeTurnScenarioOptions = {},
): StreamingLargeTurnScenario {
    const sessionId = options.sessionId ?? 'mock_sess_streaming_large_turn';
    const stepCount = Math.max(10, options.stepCount ?? 250);
    const clock = options.clock ?? new ImmediateVirtualClock(1_700_010_000_000);
    const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

    const activeTurnId = 'turn_streaming_large';
    const streamingPartId = 'part_live_stream_reasoning';
    const pendingApprovalCardId = 'card_stream_approval';
    const previewCardId = 'card_stream_html_preview';

    let opSeq = 1;
    const nextOp = (prefix: string) => `${prefix}_${opSeq++}`;

    server.executeCommand({
        sessionId,
        operationId: nextOp('op_u'),
        issuedAt: clock.now(),
        domain: 'client',
        type: 'SendUserMessage',
        localId: 'loc_stream_user',
        mainId: 'm_stream_user',
        landmark: 'prompt',
        previewCiphertext: 'preview:run deep analysis with 200-2000 steps',
        content: encodeMockPayload({
            kind: 'markdown',
            text: 'Run full repository audit, render HTML preview report, and ask approval before patching.',
        }),
    });

    server.executeCommand({
        sessionId,
        operationId: nextOp('op_beg'),
        issuedAt: clock.now() + 10,
        domain: 'producer',
        type: 'BeginTurn',
        turnId: activeTurnId,
        capsuleMainId: 'm_stream_capsule',
        triggerId: 'm_stream_user',
        producerEpoch: 1,
        leaseExpiresAt: clock.now() + 3_600_000,
        summaryContent: encodeMockPayload({
            kind: 'turn_summary',
            title: 'Streaming deep analysis...',
            text: `Running ${stepCount} steps`,
        }),
    });

    // Interleave cards at ~30% and ~65% of the process steps!
    const previewAtStep = Math.max(3, Math.floor(stepCount * 0.3));
    const approvalAtStep = Math.max(previewAtStep + 2, Math.floor(stepCount * 0.65));

    const batchSize = 50;
    let currentStep = 0;

    const flushBatch = (fromStep: number, toStep: number) => {
        for (let start = fromStep; start <= toStep; start += batchSize) {
            const end = Math.min(toStep, start + batchSize - 1);
            const parts = [];
            for (let s = start; s <= end; s++) {
                parts.push({
                    id: `p_stream_${s}`,
                    partId: `part_step_${s}`,
                    turnOrdinal: s - 1,
                    partKind:
                        s % 3 === 1
                            ? ('reasoning' as const)
                            : s % 3 === 2
                              ? ('tool' as const)
                              : ('tool_result' as const),
                    content: encodeMockPayload({
                        kind: 'process_step',
                        toolName: s % 3 === 2 ? 'SearchCodebase' : undefined,
                        text: `Step ${s}/${stepCount}: scanning symbol graph & verifying constraints.`,
                    }),
                });
            }
            server.executeCommand({
                sessionId,
                operationId: nextOp('op_batch'),
                issuedAt: clock.now() + end,
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: activeTurnId,
                producerEpoch: 1,
                parts,
            });
        }
        currentStep = toStep;
    };

    // Segment 1: steps 1..previewAtStep
    flushBatch(1, previewAtStep);

    // Interleaved async HTML preview card (preparing)
    server.executeCommand({
        sessionId,
        operationId: nextOp('op_preview_prep'),
        issuedAt: clock.now() + previewAtStep + 1,
        domain: 'producer',
        type: 'UpsertMainCard',
        turnId: activeTurnId,
        producerEpoch: 1,
        cardId: previewCardId,
        mainId: 'm_stream_preview_card',
        cardState: 'preparing',
        landmark: 'preview',
        previewCiphertext: 'preview:audit html dashboard',
        content: encodeMockPayload({
            kind: 'html_preview_card',
            title: 'Generating HTML Audit Dashboard...',
            text: 'Compiling metrics chart...',
        }),
    });

    // Segment 2: steps (previewAtStep+1)..approvalAtStep
    flushBatch(previewAtStep + 1, approvalAtStep);

    // Interleaved blocking approval card (transitions turn to `waiting_input` until resolved, or keep running?
    // Wait: let's insert a non-blocking info/preview resolve or blocking approval card!)
    server.executeCommand({
        sessionId,
        operationId: nextOp('op_approval'),
        issuedAt: clock.now() + approvalAtStep + 1,
        domain: 'producer',
        type: 'UpsertMainCard',
        turnId: activeTurnId,
        producerEpoch: 1,
        cardId: pendingApprovalCardId,
        mainId: 'm_stream_approval_card',
        cardState: 'pending',
        landmark: 'question',
        blocksTurnForInput: true,
        previewCiphertext: 'question:approve patch batch?',
        content: encodeMockPayload({
            kind: 'approval_card',
            title: 'Approval Required: Apply 14 file edits?',
            text: 'Approve automated refactor across chatV2 test targets.',
        }),
    });

    // Segment 3: remaining steps after approval card
    if (approvalAtStep < stepCount) {
        flushBatch(approvalAtStep + 1, stepCount);
    }

    const remote = new MockChatV2RemoteSource({
        seed: options.seed ?? 2002,
        preset: options.preset ?? 'fast',
        clock,
        servers: [server],
    });

    let deltaSeq = 0;
    let accumulatedStreamText = '';
    const streamEpoch = 1;

    return {
        id: 'streaming_large_turn',
        sessionId,
        activeTurnId,
        streamingPartId,
        pendingApprovalCardId,
        previewCardId,
        server,
        remote,

        emitNextStreamDelta(chunk?: string): EphemeralStreamDelta {
            deltaSeq += 1;
            const piece = chunk ?? ` token_${deltaSeq}`;
            accumulatedStreamText += piece;
            const isCheckpoint = deltaSeq % 5 === 0;
            const delta: EphemeralStreamDelta = {
                sessionId,
                turnId: activeTurnId,
                partId: streamingPartId,
                triplet: {
                    streamEpoch,
                    deltaSeq,
                    snapshotThroughDeltaSeq: isCheckpoint ? deltaSeq : Math.max(0, deltaSeq - (deltaSeq % 5)),
                },
                deltaCiphertext: piece,
                ...(isCheckpoint ? { checkpointCiphertext: accumulatedStreamText } : {}),
                emittedAt: clock.now(),
            };
            server.emitEphemeralStreamDelta(delta);
            return delta;
        },

        appendNextProcessStep(text?: string): CommandReceipt {
            currentStep += 1;
            return server.executeCommand({
                sessionId,
                operationId: nextOp('op_live_step'),
                issuedAt: clock.now(),
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId: activeTurnId,
                producerEpoch: 1,
                parts: [
                    {
                        id: `p_stream_${currentStep}`,
                        partId: `part_step_${currentStep}`,
                        turnOrdinal: currentStep - 1,
                        partKind: 'reasoning',
                        content: encodeMockPayload({
                            kind: 'process_step',
                            text: text ?? `Live streaming step ${currentStep}`,
                        }),
                    },
                ],
            });
        },

        resolveApprovalCard(decision: 'resolved' | 'rejected' = 'resolved'): CommandReceipt {
            return server.executeCommand({
                sessionId,
                operationId: nextOp('op_resp_approval'),
                issuedAt: clock.now(),
                domain: 'client',
                type: 'RespondCard',
                cardId: pendingApprovalCardId,
                expectedDecisionVersion: 0,
                nextState: decision,
                responseContent: encodeMockPayload({
                    kind: 'approval_card',
                    title: `Approval ${decision}`,
                    text: `User ${decision} the edit batch.`,
                }),
                answerLandmark: 'question-answer',
                answerMainId: `m_stream_approval_answer_${opSeq}`,
                answerLocalId: `loc_stream_approval_answer_${opSeq}`,
                answerContent: encodeMockPayload({
                    kind: 'markdown',
                    text: decision === 'resolved' ? 'Approved.' : 'Rejected.',
                }),
            });
        },

        resolveHtmlPreviewCard(): CommandReceipt {
            return server.executeCommand({
                sessionId,
                operationId: nextOp('op_resolve_preview'),
                issuedAt: clock.now(),
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId: activeTurnId,
                producerEpoch: 1,
                cardId: previewCardId,
                cardState: 'resolved',
                landmark: 'preview-answer',
                relatedMainId: 'm_stream_preview_card',
                previewCiphertext: 'preview-answer:audit html dashboard ready',
                content: encodeMockPayload({
                    kind: 'html_preview_card',
                    title: 'HTML Audit Dashboard Ready',
                    text: 'Click to inspect interactive report.',
                    htmlPreview: '<html><body><h2>Audit Passed: 0 regressions</h2></body></html>',
                }),
            });
        },

        finalizeActiveTurn(finalText?: string): CommandReceipt {
            const finalMainId = 'm_stream_final_answer';
            const finalPartId = 'part_stream_final';
            const base = {
                finalizationId: 'fin_streaming_large',
                turnId: activeTurnId,
                promotedParts: [{ mainId: finalMainId, partId: finalPartId, turnOrdinal: 0 }],
                terminalStatus: 'completed' as const,
                completedAt: clock.now(),
            };
            return server.executeCommand({
                sessionId,
                operationId: nextOp('op_fin_stream'),
                issuedAt: clock.now(),
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId: activeTurnId,
                producerEpoch: 1,
                manifest: {
                    ...base,
                    manifestDigest: computeFinalizationManifestDigest(base),
                },
                finalParts: [
                    {
                        mainId: finalMainId,
                        partId: finalPartId,
                        turnOrdinal: 0,
                        landmark: 'resource',
                        content: encodeMockPayload({
                            kind: 'markdown',
                            text:
                                finalText ??
                                `Completed deep analysis across ${currentStep} steps with all checks passing.`,
                        }),
                    },
                ],
                summaryContent: encodeMockPayload({
                    kind: 'turn_summary',
                    title: `Completed (${currentStep} steps)`,
                    text: 'Deep analysis finished.',
                }),
            });
        },
    };
}

// ============================================================================
// 5. Scenario 3: Background +500 Unread Messages (Telegram Anchor Pinning & v=99+)
// ============================================================================

export interface Background500UnreadScenarioOptions extends BaseScenarioOptions {
    initialMessageCount?: number;
    wasAtBottomAtLeave?: boolean;
    anchorSeqOverride?: MainSeq;
}

export interface Background500UnreadScenario {
    id: 'background_500_unread';
    sessionId: string;
    server: ReferenceChatV2Server;
    remote: MockChatV2RemoteSource;
    savedReadingPosition: ReadingPosition;
    appendBackgroundMessages(count?: number): { addedCount: number; newLatestMainSeq: number; newTotalReadable: number };
}

export function buildBackground500UnreadScenario(
    options: Background500UnreadScenarioOptions = {},
): Background500UnreadScenario {
    const sessionId = options.sessionId ?? 'mock_sess_bg_500_unread';
    const initialCount = Math.max(10, options.initialMessageCount ?? 60);
    const wasAtBottom = options.wasAtBottomAtLeave ?? true;
    const clock = options.clock ?? new ImmediateVirtualClock(1_700_020_000_000);
    const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

    let seqCounter = 0;
    const appendMessage = (prefix: string) => {
        seqCounter += 1;
        const mainId = `m_bg_${seqCounter}`;
        server.executeCommand({
            sessionId,
            operationId: `op_${prefix}_${seqCounter}`,
            issuedAt: clock.now() + seqCounter,
            domain: 'client',
            type: 'SendUserMessage',
            localId: `loc_bg_${seqCounter}`,
            mainId,
            landmark: seqCounter % 20 === 1 ? 'prompt' : null,
            previewCiphertext: seqCounter % 20 === 1 ? `preview:msg ${seqCounter}` : null,
            content: encodeMockPayload({
                kind: 'markdown',
                text: `${prefix} message #${seqCounter}: verifying Telegram anchor pinning.`,
            }),
        });
    };

    for (let i = 0; i < initialCount; i++) {
        appendMessage('initial');
    }

    const anchorSeq = options.anchorSeqOverride ?? (wasAtBottom ? initialCount : Math.floor(initialCount / 2));
    const savedReadingPosition: ReadingPosition = {
        anchorMainId: `m_bg_${anchorSeq}`,
        anchorMainSeq: anchorSeq,
        offsetFromVisibleTop: wasAtBottom ? 0 : 42,
        latestSeqAtSave: initialCount,
        wasAtBottom,
        layoutSignature: 'w390:fs1:rv1:lmdefault:pios',
        savedAt: clock.now(),
    };

    const remote = new MockChatV2RemoteSource({
        seed: options.seed ?? 3003,
        preset: options.preset ?? 'fast',
        clock,
        servers: [server],
    });

    return {
        id: 'background_500_unread',
        sessionId,
        server,
        remote,
        savedReadingPosition,
        appendBackgroundMessages(count = 500) {
            for (let i = 0; i < count; i++) {
                appendMessage('bg_unread');
            }
            const wm = server.getSessionWatermark();
            return {
                addedCount: count,
                newLatestMainSeq: wm.mainLatestSeq,
                newTotalReadable: wm.totalReadable,
            };
        },
    };
}

// ============================================================================
// 6. Scenario 4: Callback Turn + Redaction Placeholder + `requiresSnapshotReset`
// ============================================================================

export interface CallbackRedactResetScenario {
    id: 'callback_redact_reset';
    sessionId: string;
    callbackTurnId: string;
    redactedMainId: string;
    server: ReferenceChatV2Server;
    remote: MockChatV2RemoteSource;
    triggerSnapshotReset(postResetMessageCount?: number): {
        minRetainedChangeSeq: string;
        latestMainSeq: number;
    };
}

export function buildCallbackRedactResetScenario(
    options: BaseScenarioOptions = {},
): CallbackRedactResetScenario {
    const sessionId = options.sessionId ?? 'mock_sess_callback_redact_reset';
    const callbackTurnId = 'turn_subsession_cb';
    const redactedMainId = 'm_cb_readable_to_redact';
    const clock = options.clock ?? new ImmediateVirtualClock(1_700_030_000_000);
    const server = new ReferenceChatV2Server({ sessionId, now: () => clock.now() });

    let opSeq = 1;
    const nextOp = (prefix: string) => `${prefix}_${opSeq++}`;

    // 1. Subsession background callback (no `user` row!)
    server.executeCommand({
        sessionId,
        operationId: nextOp('op_cb'),
        issuedAt: clock.now(),
        domain: 'internal',
        type: 'DispatchBackgroundCallback',
        callbackId: 'cb_worker_99',
        mainId: 'm_cb_event',
        content: encodeMockPayload({
            kind: 'callback_event',
            title: 'Subsession worker completed',
            text: 'Subsession worker finished nightly verification.',
        }),
    });

    server.executeCommand({
        sessionId,
        operationId: nextOp('op_beg'),
        issuedAt: clock.now() + 10,
        domain: 'producer',
        type: 'BeginTurn',
        turnId: callbackTurnId,
        capsuleMainId: 'm_cb_capsule',
        triggerId: 'cb_worker_99',
        producerEpoch: 1,
        leaseExpiresAt: clock.now() + 60_000,
        summaryContent: encodeMockPayload({
            kind: 'turn_summary',
            title: 'Handling subsession callback',
            text: 'Processing worker output...',
        }),
    });

    server.executeCommand({
        sessionId,
        operationId: nextOp('op_proc'),
        issuedAt: clock.now() + 20,
        domain: 'producer',
        type: 'AppendProcessBatch',
        turnId: callbackTurnId,
        producerEpoch: 1,
        parts: [
            {
                id: 'p_cb_1',
                partId: 'part_cb_reason',
                partKind: 'reasoning',
                content: encodeMockPayload({
                    kind: 'process_step',
                    text: 'Validating subsession callback artifact digest.',
                }),
            },
            {
                id: 'p_cb_2',
                partId: 'part_cb_answer',
                partKind: 'text',
                content: encodeMockPayload({
                    kind: 'process_step',
                    text: 'Callback summary: all 42 suites passed.',
                }),
            },
        ],
    });

    const base = {
        finalizationId: 'fin_cb',
        turnId: callbackTurnId,
        promotedParts: [{ mainId: 'm_cb_final', partId: 'part_cb_answer', turnOrdinal: 0 }],
        terminalStatus: 'completed' as const,
        completedAt: clock.now() + 30,
    };
    server.executeCommand({
        sessionId,
        operationId: nextOp('op_fin'),
        issuedAt: clock.now() + 30,
        domain: 'producer',
        type: 'FinalizeTurn',
        turnId: callbackTurnId,
        producerEpoch: 1,
        manifest: {
            ...base,
            manifestDigest: computeFinalizationManifestDigest(base),
        },
        finalParts: [
            {
                mainId: 'm_cb_final',
                partId: 'part_cb_answer',
                turnOrdinal: 0,
                landmark: 'resource',
                content: encodeMockPayload({
                    kind: 'markdown',
                    text: 'Callback summary: all 42 suites passed.',
                }),
            },
        ],
        summaryContent: encodeMockPayload({
            kind: 'turn_summary',
            title: 'Subsession callback handled',
            text: '2 process steps completed',
        }),
    });

    // 2. Readable message that gets redacted in-place (preserving `readableThrough`, P0-B!)
    server.executeCommand({
        sessionId,
        operationId: nextOp('op_u_redact'),
        issuedAt: clock.now() + 40,
        domain: 'client',
        type: 'SendUserMessage',
        localId: 'loc_to_redact',
        mainId: redactedMainId,
        landmark: 'prompt',
        content: encodeMockPayload({
            kind: 'markdown',
            text: 'Sensitive secret payload to be redacted.',
        }),
    });

    server.redactMainRowInPlace(
        redactedMainId,
        encodeMockPayload({
            kind: 'redacted',
            text: '[Message redacted]',
            redacted: true,
        }),
    );

    // 3. Follow-up message after redacted message
    server.executeCommand({
        sessionId,
        operationId: nextOp('op_u_after'),
        issuedAt: clock.now() + 50,
        domain: 'client',
        type: 'SendUserMessage',
        localId: 'loc_after_redact',
        mainId: 'm_cb_after_redact',
        content: encodeMockPayload({
            kind: 'markdown',
            text: 'Continue after redaction.',
        }),
    });

    const remote = new MockChatV2RemoteSource({
        seed: options.seed ?? 4004,
        preset: options.preset ?? 'fast',
        clock,
        servers: [server],
    });

    let postResetSeq = 0;

    return {
        id: 'callback_redact_reset',
        sessionId,
        callbackTurnId,
        redactedMainId,
        server,
        remote,
        triggerSnapshotReset(postResetMessageCount = 5) {
            for (let i = 0; i < postResetMessageCount; i++) {
                postResetSeq += 1;
                server.executeCommand({
                    sessionId,
                    operationId: nextOp('op_post_reset'),
                    issuedAt: clock.now() + 100 + postResetSeq,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_post_reset_${postResetSeq}`,
                    mainId: `m_post_reset_${postResetSeq}`,
                    content: encodeMockPayload({
                        kind: 'markdown',
                        text: `Post-compaction message #${postResetSeq}`,
                    }),
                });
            }
            const wm = server.getSessionWatermark();
            // Advance retention watermark to latest so any older changeSeq triggers `requiresSnapshotReset: true`!
            server.advanceMinRetainedChangeSeq(wm.mainChangeSeq);
            server.advanceProcessMinRetainedChangeSeq(callbackTurnId, '999999');
            return {
                minRetainedChangeSeq: wm.mainChangeSeq,
                latestMainSeq: wm.mainLatestSeq,
            };
        },
    };
}
