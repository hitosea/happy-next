/**
 * Realistic Multi-Provider Event Fixtures (Claude, Codex, Antigravity/Gemini) + Deterministic Seeded PRNG.
 *
 * Each fixture provides BOTH:
 * 1. Protocol commands (`ChatV2Command[]`) for `ReferenceChatV2Server`, and
 * 2. Independent logical ground-truth events (`OracleEvent[]`) for `naiveOracle.ts`.
 */

import {
    ChatV2Command,
    EncryptedContent,
    MessageLandmarkV2,
    ProcessPartKind,
    computeFinalizationManifestDigest,
} from './contracts';
import type { OracleEvent } from './naiveOracle';

export type ProviderKind = 'claude' | 'codex' | 'antigravity-gemini';

export interface ProviderScenarioFixture {
    name: string;
    provider: ProviderKind;
    sessionId: string;
    description: string;
    turnIds: string[];
    commands: ChatV2Command[];
    oracleEvents: OracleEvent[];
}

export function enc(label: string): EncryptedContent {
    return { t: 'encrypted', c: `cipher(${label})` };
}

/** Deterministic Mulberry32 PRNG for reproducible fuzzing (shuffling, duplication, drops). */
export function createSeededRng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function seededShuffle<T>(items: readonly T[], rng: () => number): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
    }
    return arr;
}

// ============================================================================
// Fixture 1: Claude — Tool-Only Zero-Reply Turn
// ============================================================================

export function createClaudeToolOnlyFixture(sessionId = 'sess_claude_tool_only'): ProviderScenarioFixture {
    const t0 = 1_700_000_000_000;
    const commands: ChatV2Command[] = [
        {
            sessionId,
            operationId: 'op_c1_user',
            issuedAt: t0,
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_c1_user',
            mainId: 'm_c1_user',
            content: enc('claude:run lint and fix formatting silently'),
            landmark: 'prompt',
            previewCiphertext: 'preview:run lint',
        },
        {
            sessionId,
            operationId: 'op_c1_begin',
            issuedAt: t0 + 10,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_c1',
            capsuleMainId: 'm_c1_capsule',
            triggerId: 'm_c1_user',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 60_000,
            summaryContent: enc('claude:thinking...'),
        },
        {
            sessionId,
            operationId: 'op_c1_proc_1',
            issuedAt: t0 + 20,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_c1',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_c1_think',
                    partId: 'part_think_1',
                    turnOrdinal: 0,
                    partKind: 'reasoning',
                    content: enc('claude:checking package scripts'),
                },
                {
                    id: 'p_c1_bash_call',
                    partId: 'part_bash_1',
                    turnOrdinal: 1,
                    partKind: 'tool',
                    content: enc('claude:Bash yarn lint --fix'),
                },
                {
                    id: 'p_c1_bash_res',
                    partId: 'part_bash_1_res',
                    turnOrdinal: 2,
                    partKind: 'tool_result',
                    content: enc('claude:exit 0'),
                },
            ],
        },
        {
            sessionId,
            operationId: 'op_c1_finalize',
            issuedAt: t0 + 50,
            domain: 'producer',
            type: 'FinalizeTurn',
            turnId: 'turn_c1',
            producerEpoch: 1,
            manifest: {
                finalizationId: 'fin_c1',
                turnId: 'turn_c1',
                promotedParts: [], // Zero final assistant text replies!
                terminalStatus: 'completed',
                completedAt: t0 + 50,
            },
            finalParts: [],
            summaryContent: enc('claude:ran 1 tool (0 text replies)'),
        },
    ];

    const oracleEvents: OracleEvent[] = [
        { kind: 'user_message', id: 'm_c1_user' },
        { kind: 'turn_begin', turnId: 'turn_c1', capsuleId: 'm_c1_capsule' },
        { kind: 'process_step', id: 'p_c1_think', turnId: 'turn_c1', partId: 'part_think_1', partKind: 'reasoning' },
        { kind: 'process_step', id: 'p_c1_bash_call', turnId: 'turn_c1', partId: 'part_bash_1', partKind: 'tool' },
        { kind: 'process_step', id: 'p_c1_bash_res', turnId: 'turn_c1', partId: 'part_bash_1_res', partKind: 'tool_result' },
        { kind: 'turn_finalize', turnId: 'turn_c1', terminalStatus: 'completed', finalParts: [] },
    ];

    return {
        name: 'claude-tool-only-zero-reply',
        provider: 'claude',
        sessionId,
        description: 'Claude tool-only turn completing with zero assistant text replies.',
        turnIds: ['turn_c1'],
        commands,
        oracleEvents,
    };
}

// ============================================================================
// Fixture 2: Claude — Multi-Part Final Reply + Interleaved Approval Card
// ============================================================================

export function createClaudeMultiPartApprovalFixture(
    sessionId = 'sess_claude_multipart_card',
): ProviderScenarioFixture {
    const t0 = 1_700_000_100_000;
    const commands: ChatV2Command[] = [
        {
            sessionId,
            operationId: 'op_c2_user',
            issuedAt: t0,
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_c2_user',
            mainId: 'm_c2_user',
            content: enc('claude:deploy staging after confirming region'),
            landmark: 'prompt',
        },
        {
            sessionId,
            operationId: 'op_c2_begin',
            issuedAt: t0 + 10,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_c2',
            capsuleMainId: 'm_c2_capsule',
            triggerId: 'm_c2_user',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 60_000,
            summaryContent: enc('claude:starting deployment check'),
        },
        {
            sessionId,
            operationId: 'op_c2_proc_before_card',
            issuedAt: t0 + 20,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_c2',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_c2_think_1',
                    partId: 'part_think_1',
                    partKind: 'reasoning',
                    content: enc('claude:inspecting terraform config'),
                },
                {
                    id: 'p_c2_read',
                    partId: 'part_read_1',
                    partKind: 'tool',
                    content: enc('claude:Read deploy.toml'),
                },
            ],
        },
        {
            sessionId,
            operationId: 'op_c2_card_question',
            issuedAt: t0 + 30,
            domain: 'producer',
            type: 'UpsertMainCard',
            turnId: 'turn_c2',
            producerEpoch: 1,
            cardId: 'card_ask_region',
            mainId: 'm_c2_card_q',
            cardState: 'pending',
            landmark: 'question',
            content: enc('claude:AskUserQuestion: Which region?'),
            blocksTurnForInput: true,
        },
        {
            sessionId,
            operationId: 'op_c2_respond_card',
            issuedAt: t0 + 40,
            domain: 'client',
            type: 'RespondCard',
            cardId: 'card_ask_region',
            expectedDecisionVersion: 0,
            nextState: 'resolved',
            responseContent: enc('claude:AskUserQuestion resolved: us-west-2'),
            answerLandmark: 'question-answer',
            answerMainId: 'm_c2_card_ans',
            answerLocalId: 'loc_c2_ans',
            answerContent: enc('user:us-west-2'),
        },
        {
            sessionId,
            operationId: 'op_c2_proc_after_card',
            issuedAt: t0 + 50,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_c2',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_c2_deploy_tool',
                    partId: 'part_deploy_tool',
                    partKind: 'tool',
                    content: enc('claude:Bash deploy --region us-west-2'),
                },
                // Candidate final assistant text parts streamed into process first before promotion!
                {
                    id: 'p_c2_final_1_proc',
                    partId: 'part_final_1',
                    partKind: 'text',
                    content: enc('claude:Deployment summary part 1'),
                },
                {
                    id: 'p_c2_final_2_proc',
                    partId: 'part_final_2',
                    partKind: 'text',
                    content: enc('claude:Verification links part 2'),
                },
            ],
        },
        {
            sessionId,
            operationId: 'op_c2_finalize',
            issuedAt: t0 + 70,
            domain: 'producer',
            type: 'FinalizeTurn',
            turnId: 'turn_c2',
            producerEpoch: 1,
            manifest: {
                finalizationId: 'fin_c2',
                turnId: 'turn_c2',
                promotedParts: [
                    { mainId: 'm_c2_final_1', partId: 'part_final_1', turnOrdinal: 0 },
                    { mainId: 'm_c2_final_2', partId: 'part_final_2', turnOrdinal: 1 },
                ],
                terminalStatus: 'completed',
                completedAt: t0 + 70,
            },
            finalParts: [
                {
                    mainId: 'm_c2_final_1',
                    partId: 'part_final_1',
                    turnOrdinal: 0,
                    content: enc('claude:Deployment summary part 1'),
                },
                {
                    mainId: 'm_c2_final_2',
                    partId: 'part_final_2',
                    turnOrdinal: 1,
                    landmark: 'resource',
                    content: enc('claude:Verification links part 2'),
                },
            ],
            summaryContent: enc('claude:deployed to us-west-2'),
        },
    ];

    const oracleEvents: OracleEvent[] = [
        { kind: 'user_message', id: 'm_c2_user' },
        { kind: 'turn_begin', turnId: 'turn_c2', capsuleId: 'm_c2_capsule' },
        { kind: 'process_step', id: 'p_c2_think_1', turnId: 'turn_c2', partId: 'part_think_1', partKind: 'reasoning' },
        { kind: 'process_step', id: 'p_c2_read', turnId: 'turn_c2', partId: 'part_read_1', partKind: 'tool' },
        { kind: 'card_upsert', id: 'm_c2_card_q', cardId: 'card_ask_region', turnId: 'turn_c2', cardState: 'pending', blocksTurnForInput: true },
        { kind: 'card_respond', cardId: 'card_ask_region', nextState: 'resolved', answerMainId: 'm_c2_card_ans' },
        { kind: 'process_step', id: 'p_c2_deploy_tool', turnId: 'turn_c2', partId: 'part_deploy_tool', partKind: 'tool' },
        { kind: 'process_step', id: 'p_c2_final_1_proc', turnId: 'turn_c2', partId: 'part_final_1', partKind: 'text' },
        { kind: 'process_step', id: 'p_c2_final_2_proc', turnId: 'turn_c2', partId: 'part_final_2', partKind: 'text' },
        {
            kind: 'turn_finalize',
            turnId: 'turn_c2',
            terminalStatus: 'completed',
            finalParts: [
                { mainId: 'm_c2_final_1', partId: 'part_final_1' },
                { mainId: 'm_c2_final_2', partId: 'part_final_2' },
            ],
        },
    ];

    return {
        name: 'claude-multipart-interleaved-approval',
        provider: 'claude',
        sessionId,
        description:
            'Claude turn with interleaved AskUserQuestion approval card, paired question-answer landmark, and 2 promoted final assistant parts.',
        turnIds: ['turn_c2'],
        commands,
        oracleEvents,
    };
}

// ============================================================================
// Fixture 3: Codex — No-User Subsession Callback + Async HTML Preview Card + Late Tool Result
// ============================================================================

export function createCodexBackgroundPreviewFixture(
    sessionId = 'sess_codex_bg_preview',
): ProviderScenarioFixture {
    const t0 = 1_700_000_200_000;
    const commands: ChatV2Command[] = [
        // No `user` message! Starts from background/subsession callback event.
        {
            sessionId,
            operationId: 'op_x1_bg_cb',
            issuedAt: t0,
            domain: 'internal',
            type: 'DispatchBackgroundCallback',
            callbackId: 'cb_subsession_42',
            mainId: 'm_x1_callback',
            content: enc('codex:subsession callback payload'),
        },
        {
            sessionId,
            operationId: 'op_x1_begin',
            issuedAt: t0 + 10,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_x1',
            capsuleMainId: 'm_x1_capsule',
            triggerId: 'cb_subsession_42',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 60_000,
            summaryContent: enc('codex:processing subsession callback'),
        },
        {
            sessionId,
            operationId: 'op_x1_proc_1',
            issuedAt: t0 + 20,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_x1',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_x1_reason',
                    partId: 'part_reason',
                    partKind: 'reasoning',
                    content: enc('codex:rendering HTML report'),
                },
                {
                    id: 'p_x1_tool_shell',
                    partId: 'part_shell_1',
                    partKind: 'tool',
                    content: enc('codex:shell build-report'),
                },
            ],
        },
        // Async HTML preview card created in `preparing` state first...
        {
            sessionId,
            operationId: 'op_x1_preview_preparing',
            issuedAt: t0 + 30,
            domain: 'producer',
            type: 'UpsertMainCard',
            turnId: 'turn_x1',
            producerEpoch: 1,
            cardId: 'card_html_preview_1',
            mainId: 'm_x1_preview_card',
            cardState: 'preparing',
            landmark: 'preview',
            content: enc('codex:preview_html generating...'),
        },
        // Late tool result arrives via UpsertProcessPart updating earlier tool part (preserves processSeq & afterMainSeq).
        {
            sessionId,
            operationId: 'op_x1_late_tool_result',
            issuedAt: t0 + 40,
            domain: 'producer',
            type: 'UpsertProcessPart',
            turnId: 'turn_x1',
            producerEpoch: 1,
            part: {
                id: 'p_x1_tool_shell',
                partId: 'part_shell_1',
                partKind: 'tool_result',
                content: enc('codex:shell build-report finished (late result)'),
            },
        },
        // Async HTML preview card resolves in-place (same mainId/mainSeq, rowRevision++, landmark -> preview-answer).
        {
            sessionId,
            operationId: 'op_x1_preview_ready',
            issuedAt: t0 + 50,
            domain: 'producer',
            type: 'UpsertMainCard',
            turnId: 'turn_x1',
            producerEpoch: 1,
            cardId: 'card_html_preview_1',
            cardState: 'resolved',
            landmark: 'preview-answer',
            relatedMainId: 'm_x1_preview_card',
            content: enc('codex:preview_html ready <html>...</html>'),
        },
        {
            sessionId,
            operationId: 'op_x1_proc_final_draft',
            issuedAt: t0 + 55,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_x1',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_x1_final_draft',
                    partId: 'part_final_summary',
                    partKind: 'text',
                    content: enc('codex:Report generated and preview attached.'),
                },
            ],
        },
        {
            sessionId,
            operationId: 'op_x1_finalize',
            issuedAt: t0 + 60,
            domain: 'producer',
            type: 'FinalizeTurn',
            turnId: 'turn_x1',
            producerEpoch: 1,
            manifest: {
                finalizationId: 'fin_x1',
                turnId: 'turn_x1',
                promotedParts: [
                    { mainId: 'm_x1_final', partId: 'part_final_summary', turnOrdinal: 0 },
                ],
                terminalStatus: 'completed',
                completedAt: t0 + 60,
            },
            finalParts: [
                {
                    mainId: 'm_x1_final',
                    partId: 'part_final_summary',
                    turnOrdinal: 0,
                    content: enc('codex:Report generated and preview attached.'),
                },
            ],
            summaryContent: enc('codex:callback turn complete'),
        },
    ];

    const oracleEvents: OracleEvent[] = [
        { kind: 'background_event', id: 'm_x1_callback' },
        { kind: 'turn_begin', turnId: 'turn_x1', capsuleId: 'm_x1_capsule' },
        { kind: 'process_step', id: 'p_x1_reason', turnId: 'turn_x1', partId: 'part_reason', partKind: 'reasoning' },
        { kind: 'process_step', id: 'p_x1_tool_shell', turnId: 'turn_x1', partId: 'part_shell_1', partKind: 'tool' },
        { kind: 'card_upsert', id: 'm_x1_preview_card', cardId: 'card_html_preview_1', turnId: 'turn_x1', cardState: 'preparing', contentCiphertext: 'cipher(codex:preview_html generating...)' },
        { kind: 'process_update', turnId: 'turn_x1', partId: 'part_shell_1', partKind: 'tool_result', contentCiphertext: 'cipher(codex:shell build-report finished (late result))' },
        { kind: 'card_upsert', id: 'm_x1_preview_card', cardId: 'card_html_preview_1', turnId: 'turn_x1', cardState: 'resolved', contentCiphertext: 'cipher(codex:preview_html ready <html>...</html>)' },
        { kind: 'process_step', id: 'p_x1_final_draft', turnId: 'turn_x1', partId: 'part_final_summary', partKind: 'text' },
        {
            kind: 'turn_finalize',
            turnId: 'turn_x1',
            terminalStatus: 'completed',
            finalParts: [{ mainId: 'm_x1_final', partId: 'part_final_summary' }],
        },
    ];

    return {
        name: 'codex-no-user-callback-async-preview',
        provider: 'codex',
        sessionId,
        description:
            'Codex turn triggered by background/subsession callback without a user row, with async preparing->resolved HTML preview card and late tool result.',
        turnIds: ['turn_x1'],
        commands,
        oracleEvents,
    };
}

// ============================================================================
// Fixture 4: Antigravity / Gemini — Crash Takeover, Created->Interrupted Lease Expiry, Abort
// ============================================================================

export function createAntigravityTakeoverAbortFixture(
    sessionId = 'sess_agy_takeover_abort',
): ProviderScenarioFixture {
    const t0 = 1_700_000_300_000;
    const commands: ChatV2Command[] = [
        // Turn 1: Producer epoch 1 starts, opens pending card, crashes -> epoch 2 takes over & finalizes.
        {
            sessionId,
            operationId: 'op_g1_user',
            issuedAt: t0,
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_g1_user',
            mainId: 'm_g1_user',
            content: enc('gemini:refactor router and run tests'),
            landmark: 'prompt',
        },
        {
            sessionId,
            operationId: 'op_g1_begin',
            issuedAt: t0 + 10,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_g1',
            capsuleMainId: 'm_g1_capsule',
            triggerId: 'm_g1_user',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 30_000,
            summaryContent: enc('gemini:epoch 1 started'),
        },
        {
            sessionId,
            operationId: 'op_g1_proc_e1',
            issuedAt: t0 + 20,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_g1',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_g1_think',
                    partId: 'part_think',
                    partKind: 'reasoning',
                    content: enc('gemini:analyzing routes'),
                },
            ],
        },
        {
            sessionId,
            operationId: 'op_g1_card_pending',
            issuedAt: t0 + 25,
            domain: 'producer',
            type: 'UpsertMainCard',
            turnId: 'turn_g1',
            producerEpoch: 1,
            cardId: 'card_g1_perm',
            mainId: 'm_g1_card_perm',
            cardState: 'pending',
            landmark: 'question',
            content: enc('gemini:approve shell command?'),
            blocksTurnForInput: true,
        },
        // Crash takeover: epoch 1 -> epoch 2
        {
            sessionId,
            operationId: 'op_g1_takeover',
            issuedAt: t0 + 35,
            domain: 'internal',
            type: 'TakeoverTurn',
            turnId: 'turn_g1',
            expectedCurrentEpoch: 1,
            newProducerEpoch: 2,
            newLeaseExpiresAt: t0 + 90_000,
        },
        // Epoch 2 resumes, transitions waiting_input -> finalizing per Rev 2.1 §2.3, and completes (reconciling lingering pending card to cancelled!)
        {
            sessionId,
            operationId: 'op_g1_proc_e2',
            issuedAt: t0 + 40,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_g1',
            producerEpoch: 2,
            parts: [
                {
                    id: 'p_g1_tool_res',
                    partId: 'part_late_tool',
                    partKind: 'tool_result',
                    content: enc('gemini:recovered tool output'),
                },
                {
                    id: 'p_g1_final_proc',
                    partId: 'part_g1_answer',
                    partKind: 'text',
                    content: enc('gemini:Refactor complete after recovery.'),
                },
            ],
        },
        {
            sessionId,
            operationId: 'op_g1_enter_finalizing_e2',
            issuedAt: t0 + 45,
            domain: 'producer',
            type: 'UpdateTurnSummary',
            turnId: 'turn_g1',
            producerEpoch: 2,
            summaryContent: enc('gemini:entering finalizing after recovery'),
            nextTurnStatus: 'finalizing',
        },
        {
            sessionId,
            operationId: 'op_g1_finalize_e2',
            issuedAt: t0 + 50,
            domain: 'producer',
            type: 'FinalizeTurn',
            turnId: 'turn_g1',
            producerEpoch: 2,
            manifest: {
                finalizationId: 'fin_g1',
                turnId: 'turn_g1',
                promotedParts: [
                    { mainId: 'm_g1_final', partId: 'part_g1_answer', turnOrdinal: 0 },
                ],
                terminalStatus: 'completed',
                completedAt: t0 + 50,
            },
            finalParts: [
                {
                    mainId: 'm_g1_final',
                    partId: 'part_g1_answer',
                    turnOrdinal: 0,
                    content: enc('gemini:Refactor complete after recovery.'),
                },
            ],
            summaryContent: enc('gemini:recovered and completed'),
            unresolvedCardTerminalState: 'cancelled',
        },

        // Turn 2: Crashes right after BeginTurn (`created` -> `interrupted` via lease expiry).
        {
            sessionId,
            operationId: 'op_g2_begin',
            issuedAt: t0 + 100,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_g2_crash_created',
            capsuleMainId: 'm_g2_capsule',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 105,
            summaryContent: enc('gemini:starting turn 2'),
        },
        {
            sessionId,
            operationId: 'op_g2_expire',
            issuedAt: t0 + 120,
            domain: 'internal',
            type: 'RenewOrExpireLease',
            turnId: 'turn_g2_crash_created',
            action: 'expire',
            now: t0 + 120,
        },

        // Turn 3: Normal start -> user aborts mid-turn (`running` -> `aborted`).
        {
            sessionId,
            operationId: 'op_g3_user',
            issuedAt: t0 + 200,
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_g3_user',
            mainId: 'm_g3_user',
            content: enc('gemini:run full benchmark'),
            landmark: 'prompt',
        },
        {
            sessionId,
            operationId: 'op_g3_begin',
            issuedAt: t0 + 210,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_g3_aborted',
            capsuleMainId: 'm_g3_capsule',
            triggerId: 'm_g3_user',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 260_000,
            summaryContent: enc('gemini:running benchmark'),
        },
        {
            sessionId,
            operationId: 'op_g3_proc',
            issuedAt: t0 + 220,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_g3_aborted',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_g3_step',
                    partId: 'part_bench_1',
                    partKind: 'tool',
                    content: enc('gemini:running bench...'),
                },
            ],
        },
        {
            sessionId,
            operationId: 'op_g3_abort',
            issuedAt: t0 + 230,
            domain: 'producer',
            type: 'AbortTurn',
            turnId: 'turn_g3_aborted',
            producerEpoch: 1,
            terminalStatus: 'aborted',
            summaryContent: enc('gemini:aborted by user'),
            reason: 'user_cancelled',
        },
    ];

    const oracleEvents: OracleEvent[] = [
        { kind: 'user_message', id: 'm_g1_user' },
        { kind: 'turn_begin', turnId: 'turn_g1', capsuleId: 'm_g1_capsule' },
        { kind: 'process_step', id: 'p_g1_think', turnId: 'turn_g1', partId: 'part_think', partKind: 'reasoning' },
        { kind: 'card_upsert', id: 'm_g1_card_perm', cardId: 'card_g1_perm', turnId: 'turn_g1', cardState: 'pending', blocksTurnForInput: true },
        { kind: 'process_step', id: 'p_g1_tool_res', turnId: 'turn_g1', partId: 'part_late_tool', partKind: 'tool_result' },
        { kind: 'process_step', id: 'p_g1_final_proc', turnId: 'turn_g1', partId: 'part_g1_answer', partKind: 'text' },
        {
            kind: 'turn_finalize',
            turnId: 'turn_g1',
            terminalStatus: 'completed',
            finalParts: [{ mainId: 'm_g1_final', partId: 'part_g1_answer' }],
            unresolvedCardTerminalState: 'cancelled',
        },
        { kind: 'turn_begin', turnId: 'turn_g2_crash_created', capsuleId: 'm_g2_capsule' },
        { kind: 'turn_terminate', turnId: 'turn_g2_crash_created', terminalStatus: 'interrupted', unresolvedCardTerminalState: 'expired' },
        { kind: 'user_message', id: 'm_g3_user' },
        { kind: 'turn_begin', turnId: 'turn_g3_aborted', capsuleId: 'm_g3_capsule' },
        { kind: 'process_step', id: 'p_g3_step', turnId: 'turn_g3_aborted', partId: 'part_bench_1', partKind: 'tool' },
        { kind: 'turn_terminate', turnId: 'turn_g3_aborted', terminalStatus: 'aborted', unresolvedCardTerminalState: 'cancelled' },
    ];

    return {
        name: 'antigravity-gemini-takeover-created-interrupted-abort',
        provider: 'antigravity-gemini',
        sessionId,
        description:
            'Antigravity/Gemini multi-turn scenario covering producerEpoch takeover, pending card reconciliation on finalization, created->interrupted lease expiry, and user abort.',
        turnIds: ['turn_g1', 'turn_g2_crash_created', 'turn_g3_aborted'],
        commands,
        oracleEvents,
    };
}

// ============================================================================
// Fixture 5: Large Turn Pushing Capsule Above L2 Window (P0-F Boundary Projection)
// ============================================================================

export function createLargeTurnLocalWindowFixture(
    sessionId = 'sess_large_turn_window',
): ProviderScenarioFixture {
    const t0 = 1_700_000_400_000;
    const commands: ChatV2Command[] = [
        {
            sessionId,
            operationId: 'op_lt_user',
            issuedAt: t0,
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_lt_user',
            mainId: 'm_lt_user',
            content: enc('user:execute 6-step approval workflow'),
            landmark: 'prompt',
        },
        {
            sessionId,
            operationId: 'op_lt_begin',
            issuedAt: t0 + 10,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_lt',
            capsuleMainId: 'm_lt_capsule',
            triggerId: 'm_lt_user',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 60_000,
            summaryContent: enc('workflow running'),
        },
        {
            sessionId,
            operationId: 'op_lt_p0',
            issuedAt: t0 + 15,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_lt',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_lt_0_a',
                    partId: 'part_lt_0_a',
                    partKind: 'reasoning',
                    content: enc('initial plan'),
                },
                {
                    id: 'p_lt_0_b',
                    partId: 'part_lt_0_b',
                    partKind: 'tool',
                    content: enc('initial scan'),
                },
            ],
        },
    ];

    const oracleEvents: OracleEvent[] = [
        { kind: 'user_message', id: 'm_lt_user' },
        { kind: 'turn_begin', turnId: 'turn_lt', capsuleId: 'm_lt_capsule' },
        { kind: 'process_step', id: 'p_lt_0_a', turnId: 'turn_lt', partId: 'part_lt_0_a', partKind: 'reasoning' },
        { kind: 'process_step', id: 'p_lt_0_b', turnId: 'turn_lt', partId: 'part_lt_0_b', partKind: 'tool' },
    ];

    // Add 6 cards interleaved with process steps so the capsule gets pushed far above a small L2 tail window.
    for (let i = 1; i <= 6; i++) {
        const cardId = `card_lt_${i}`;
        const cardMainId = `m_lt_card_${i}`;
        commands.push({
            sessionId,
            operationId: `op_lt_card_${i}`,
            issuedAt: t0 + 20 + i * 10,
            domain: 'producer',
            type: 'UpsertMainCard',
            turnId: 'turn_lt',
            producerEpoch: 1,
            cardId,
            mainId: cardMainId,
            cardState: 'resolved',
            landmark: 'preview',
            content: enc(`workflow step card ${i}`),
        });
        oracleEvents.push({
            kind: 'card_upsert',
            id: cardMainId,
            cardId,
            turnId: 'turn_lt',
            cardState: 'resolved',
        });

        const procId = `p_lt_after_card_${i}`;
        const partId = `part_lt_after_card_${i}`;
        commands.push({
            sessionId,
            operationId: `op_lt_proc_${i}`,
            issuedAt: t0 + 25 + i * 10,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_lt',
            producerEpoch: 1,
            parts: [
                {
                    id: procId,
                    partId,
                    partKind: 'tool_result',
                    content: enc(`process output after card ${i}`),
                },
            ],
        });
        oracleEvents.push({
            kind: 'process_step',
            id: procId,
            turnId: 'turn_lt',
            partId,
            partKind: 'tool_result',
        });
    }

    commands.push({
        sessionId,
        operationId: 'op_lt_finalize',
        issuedAt: t0 + 200,
        domain: 'producer',
        type: 'FinalizeTurn',
        turnId: 'turn_lt',
        producerEpoch: 1,
        manifest: {
            finalizationId: 'fin_lt',
            turnId: 'turn_lt',
            promotedParts: [{ mainId: 'm_lt_final', partId: 'part_lt_final', turnOrdinal: 0 }],
            terminalStatus: 'completed',
            completedAt: t0 + 200,
        },
        finalParts: [
            {
                mainId: 'm_lt_final',
                partId: 'part_lt_final',
                turnOrdinal: 0,
                content: enc('all 6 steps done'),
            },
        ],
        summaryContent: enc('workflow completed'),
    });
    oracleEvents.push({
        kind: 'turn_finalize',
        turnId: 'turn_lt',
        terminalStatus: 'completed',
        finalParts: [{ mainId: 'm_lt_final', partId: 'part_lt_final' }],
    });

    return {
        name: 'large-turn-local-window-boundary',
        provider: 'claude',
        sessionId,
        description:
            'Single turn with 6 interleaved cards pushing capsule outside a small L2 tail window to verify ProcessPlacement boundary placeholders.',
        turnIds: ['turn_lt'],
        commands,
        oracleEvents,
    };
}

// ============================================================================
// Fixture 6: Early Confirmed Assistant Path (`UpsertMainAssistantPart` + `FinalizeTurn` Reference)
// ============================================================================

export function createEarlyAssistantTurnFixture(
    sessionId = 'sess_early_assistant',
): ProviderScenarioFixture {
    const t0 = 1_700_000_500_000;
    const manifestBase = {
        finalizationId: 'fin_early_1',
        turnId: 'turn_early_1',
        promotedParts: [
            { mainId: 'm_early_a1', partId: 'part_early_a1', turnOrdinal: 0 },
            { mainId: 'm_early_a2', partId: 'part_early_a2', turnOrdinal: 1 },
        ],
        terminalStatus: 'completed' as const,
        completedAt: t0 + 80,
    };
    const manifest = {
        ...manifestBase,
        manifestDigest: computeFinalizationManifestDigest(manifestBase),
    };

    const commands: ChatV2Command[] = [
        {
            sessionId,
            operationId: 'op_ea_user',
            issuedAt: t0,
            domain: 'client',
            type: 'SendUserMessage',
            localId: 'loc_ea_u1',
            mainId: 'm_ea_u1',
            content: enc('explain architecture in two parts'),
            landmark: 'prompt',
        },
        {
            sessionId,
            operationId: 'op_ea_begin',
            issuedAt: t0 + 10,
            domain: 'producer',
            type: 'BeginTurn',
            turnId: 'turn_early_1',
            capsuleMainId: 'm_ea_capsule',
            triggerId: 'm_ea_u1',
            producerEpoch: 1,
            leaseExpiresAt: t0 + 60_000,
            summaryContent: enc('streaming early confirmed parts'),
        },
        {
            sessionId,
            operationId: 'op_ea_proc',
            issuedAt: t0 + 20,
            domain: 'producer',
            type: 'AppendProcessBatch',
            turnId: 'turn_early_1',
            producerEpoch: 1,
            parts: [
                {
                    id: 'p_ea_think',
                    partId: 'part_ea_think',
                    partKind: 'reasoning',
                    content: enc('outlining two parts'),
                },
            ],
        },
        // Provider writes confirmed assistant part 1 BEFORE FinalizeTurn!
        {
            sessionId,
            operationId: 'op_ea_early_part_1',
            issuedAt: t0 + 40,
            domain: 'producer',
            type: 'UpsertMainAssistantPart',
            turnId: 'turn_early_1',
            producerEpoch: 1,
            mainId: 'm_early_a1',
            partId: 'part_early_a1',
            turnOrdinal: 0,
            content: enc('Early confirmed Part 1'),
        },
        // FinalizeTurn references existing `m_early_a1` (NOT repeated in finalParts) and promotes `m_early_a2`!
        {
            sessionId,
            operationId: 'op_ea_finalize',
            issuedAt: t0 + 80,
            domain: 'producer',
            type: 'FinalizeTurn',
            turnId: 'turn_early_1',
            producerEpoch: 1,
            manifest,
            finalParts: [
                {
                    mainId: 'm_early_a2',
                    partId: 'part_early_a2',
                    turnOrdinal: 1,
                    content: enc('Finalized Part 2'),
                },
            ],
            summaryContent: enc(`summary+manifestDigest:${manifest.manifestDigest}`),
        },
    ];

    const oracleEvents: OracleEvent[] = [
        { kind: 'user_message', id: 'm_ea_u1', contentCiphertext: 'cipher(explain architecture in two parts)' },
        { kind: 'turn_begin', turnId: 'turn_early_1', capsuleId: 'm_ea_capsule' },
        { kind: 'process_step', id: 'p_ea_think', turnId: 'turn_early_1', partId: 'part_ea_think', partKind: 'reasoning', contentCiphertext: 'cipher(outlining two parts)' },
        { kind: 'assistant_early', mainId: 'm_early_a1', turnId: 'turn_early_1', partId: 'part_early_a1', contentCiphertext: 'cipher(Early confirmed Part 1)' },
        {
            kind: 'turn_finalize',
            turnId: 'turn_early_1',
            terminalStatus: 'completed',
            finalParts: [
                { mainId: 'm_early_a1', partId: 'part_early_a1' },
                { mainId: 'm_early_a2', partId: 'part_early_a2', contentCiphertext: 'cipher(Finalized Part 2)' },
            ],
        },
    ];

    return {
        name: 'early-confirmed-assistant-plus-finalize-ref',
        provider: 'antigravity-gemini',
        sessionId,
        description:
            'Provider persists an early confirmed assistant part via UpsertMainAssistantPart and FinalizeTurn references it in FinalizationManifest without duplication.',
        turnIds: ['turn_early_1'],
        commands,
        oracleEvents,
    };
}

// ============================================================================
// P1-7: Sanitized Real-World Raw Provider Event Structure Samples & Expected Mapping
// ============================================================================

export interface RawProviderRoutingFacts {
    processPartKinds: ProcessPartKind[];
    mainCardLandmarks: MessageLandmarkV2[];
    filteredRawEventIndices: number[];
    finalAssistantPartCount: number;
    usesEphemeralStreamTriplet: boolean;
    toolOnlyZeroReplyPlaceholder: boolean;
}

export interface RawProviderNormalizationExpectation {
    provider: ProviderKind;
    sampleName: string;
    rawEvents: ReadonlyArray<Record<string, unknown>>;
    expectedV2Routing: RawProviderRoutingFacts;
}

function normalizeProviderToolName(name: string): string {
    return name.replace(/__/g, ':').replace(/^mcp:/, '').replace(/^happy:/, '');
}

/**
 * R10: Independent minimal raw-event routing extractor for Phase 0A verification.
 * Genuinely consumes `rawEvents` so emptying `rawEvents` or deleting key provider events
 * causes sample normalization tests to fail reliably.
 */
export function extractRawProviderRoutingFacts(
    provider: ProviderKind,
    rawEvents: ReadonlyArray<Record<string, unknown>>,
): RawProviderRoutingFacts {
    const processPartKinds: ProcessPartKind[] = [];
    const mainCardLandmarks: MessageLandmarkV2[] = [];
    const filteredRawEventIndices: number[] = [];
    let finalAssistantPartCount = 0;
    let usesEphemeralStreamTriplet = false;
    let toolOnlyZeroReplyPlaceholder = false;

    const pushUniqueKind = (kind: ProcessPartKind) => {
        if (!processPartKinds.includes(kind)) {
            processPartKinds.push(kind);
        }
    };
    const pushUniqueLandmark = (lm: MessageLandmarkV2) => {
        if (!mainCardLandmarks.includes(lm)) {
            mainCardLandmarks.push(lm);
        }
    };

    const toolNameByCallId = new Map<string, string>();

    for (let idx = 0; idx < rawEvents.length; idx++) {
        const ev = rawEvents[idx];
        const content = (ev.content ?? {}) as Record<string, unknown>;
        const contentType = content.type;
        const data = (content.data ?? {}) as Record<string, unknown>;

        if (provider === 'claude' && contentType === 'output') {
            const msg = (data.message ?? {}) as Record<string, unknown>;
            const blocks = Array.isArray(msg.content) ? msg.content : [];
            for (const rawBlock of blocks) {
                const block = (rawBlock ?? {}) as Record<string, unknown>;
                if (block.type === 'thinking') {
                    pushUniqueKind('reasoning');
                } else if (block.type === 'tool_use') {
                    const id = typeof block.id === 'string' ? block.id : '';
                    const name = typeof block.name === 'string' ? block.name : '';
                    if (id && name) toolNameByCallId.set(id, name);
                    if (name === 'AskUserQuestion') {
                        pushUniqueLandmark('question');
                    } else if (normalizeProviderToolName(name) === 'preview_html') {
                        pushUniqueLandmark('preview');
                    } else {
                        pushUniqueKind('tool');
                    }
                } else if (block.type === 'tool_result') {
                    const useId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
                    const toolName = toolNameByCallId.get(useId) ?? '';
                    if (toolName === 'AskUserQuestion') {
                        pushUniqueLandmark('question-answer');
                    } else if (normalizeProviderToolName(toolName) === 'preview_html') {
                        pushUniqueLandmark('preview-answer');
                    } else {
                        pushUniqueKind('tool_result');
                    }
                } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
                    finalAssistantPartCount += 1;
                }
            }
        } else if (provider === 'codex' && contentType === 'codex') {
            if (data.type === 'reasoning') {
                pushUniqueKind('reasoning');
                if (typeof data.textDelta === 'string') {
                    usesEphemeralStreamTriplet = true;
                }
            } else if (data.type === 'tool-call') {
                const callId = typeof data.callId === 'string' ? data.callId : '';
                const name = typeof data.name === 'string' ? data.name : '';
                if (callId && name) toolNameByCallId.set(callId, name);
                pushUniqueKind('tool');
                if (normalizeProviderToolName(name) === 'preview_html') {
                    pushUniqueLandmark('preview');
                }
            } else if (data.type === 'tool-call-result') {
                const callId = typeof data.callId === 'string' ? data.callId : '';
                const name = toolNameByCallId.get(callId) ?? '';
                pushUniqueKind('tool_result');
                if (normalizeProviderToolName(name) === 'preview_html') {
                    pushUniqueLandmark('preview-answer');
                }
            } else if (data.type === 'message') {
                if (typeof data.textDelta === 'string') {
                    usesEphemeralStreamTriplet = true;
                }
                if (typeof data.fullText === 'string' && data.fullText.length > 0) {
                    finalAssistantPartCount += 1;
                }
            }
        } else if (provider === 'antigravity-gemini' && contentType === 'acp') {
            if (data.type === 'permission-request') {
                filteredRawEventIndices.push(idx);
                pushUniqueLandmark('question');
            } else if (data.type === 'tool-call') {
                pushUniqueKind('tool');
            } else if (data.type === 'tool-result') {
                pushUniqueKind('tool_result');
            } else if (data.type === 'turn-complete') {
                const finalText = typeof data.finalText === 'string' ? data.finalText : '';
                if (finalText.length > 0) {
                    finalAssistantPartCount += 1;
                } else if (
                    typeof data.placeholderSummary === 'string' &&
                    data.placeholderSummary.length > 0
                ) {
                    toolOnlyZeroReplyPlaceholder = true;
                }
            }
        }
    }

    return {
        processPartKinds,
        mainCardLandmarks,
        filteredRawEventIndices,
        finalAssistantPartCount,
        usesEphemeralStreamTriplet,
        toolOnlyZeroReplyPlaceholder,
    };
}

/**
 * Sanitized raw Provider wire event structures matching Happy Next's existing Claude, Codex, and ACP/Gemini
 * adapters (P1-7), proving that Phase 0A frozen contracts have sufficient expressiveness for Phase 5 Adapters.
 */
export function createRawProviderEventSamples(): RawProviderNormalizationExpectation[] {
    return [
        {
            provider: 'claude',
            sampleName: 'claude-mixed-content-blocks-with-ask-user-question',
            rawEvents: [
                {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                role: 'assistant',
                                content: [
                                    { type: 'thinking', thinking: 'Checking deployment target files' },
                                    { type: 'tool_use', id: 'toolu_01read', name: 'Read', input: { file_path: 'deploy.toml' } },
                                    {
                                        type: 'tool_use',
                                        id: 'toolu_02ask',
                                        name: 'AskUserQuestion',
                                        input: { questions: [{ header: 'Region', question: 'Select region?' }] },
                                    },
                                ],
                            },
                        },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'user',
                            message: {
                                role: 'user',
                                content: [
                                    { type: 'tool_result', tool_use_id: 'toolu_01read', content: 'region = "us-west-2"' },
                                    { type: 'tool_result', tool_use_id: 'toolu_02ask', content: 'us-west-2' },
                                ],
                            },
                        },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                role: 'assistant',
                                content: [{ type: 'text', text: 'Deployment verified in us-west-2.' }],
                            },
                        },
                    },
                },
            ],
            expectedV2Routing: {
                processPartKinds: ['reasoning', 'tool', 'tool_result'],
                mainCardLandmarks: ['question', 'question-answer'],
                filteredRawEventIndices: [],
                finalAssistantPartCount: 1,
                usesEphemeralStreamTriplet: false,
                toolOnlyZeroReplyPlaceholder: false,
            },
        },
        {
            provider: 'codex',
            sampleName: 'codex-textDelta-fullText-and-preview-html',
            rawEvents: [
                {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: { type: 'reasoning', textDelta: 'Building HTML report...' },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'tool-call',
                            callId: 'call_preview_1',
                            name: 'mcp__happy__preview_html',
                            input: { title: 'Diff Report', html: '<h1>OK</h1>' },
                        },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: {
                            type: 'tool-call-result',
                            callId: 'call_preview_1',
                            output: { previewUrl: 'https://preview.local/1', status: 'ready' },
                        },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: { type: 'message', textDelta: 'Report ' },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: { type: 'message', fullText: 'Report generated and preview attached.' },
                    },
                },
            ],
            expectedV2Routing: {
                processPartKinds: ['reasoning', 'tool', 'tool_result'],
                mainCardLandmarks: ['preview', 'preview-answer'],
                filteredRawEventIndices: [],
                finalAssistantPartCount: 1,
                usesEphemeralStreamTriplet: true,
                toolOnlyZeroReplyPlaceholder: false,
            },
        },
        {
            provider: 'antigravity-gemini',
            sampleName: 'acp-permission-filtered-and-tool-only-no-reply',
            rawEvents: [
                {
                    role: 'agent',
                    content: {
                        type: 'acp',
                        data: {
                            type: 'permission-request',
                            requestId: 'req_acp_1',
                            message: '[ACP permission prompt filtered from prose stream]',
                            toolName: 'run_command',
                        },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'acp',
                        data: {
                            type: 'tool-call',
                            id: 'call_acp_cmd_1',
                            name: 'run_command',
                            input: { cmd: 'yarn lint --fix' },
                        },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'acp',
                        data: {
                            type: 'tool-result',
                            tool_use_id: 'call_acp_cmd_1',
                            output: 'exit 0',
                        },
                    },
                },
                {
                    role: 'agent',
                    content: {
                        type: 'acp',
                        data: {
                            type: 'turn-complete',
                            finalText: '',
                            placeholderSummary: 'Completed 1 tool call (no text reply)',
                        },
                    },
                },
            ],
            expectedV2Routing: {
                processPartKinds: ['tool', 'tool_result'],
                mainCardLandmarks: ['question'],
                filteredRawEventIndices: [0],
                finalAssistantPartCount: 0,
                usesEphemeralStreamTriplet: false,
                toolOnlyZeroReplyPlaceholder: true,
            },
        },
    ];
}

// ============================================================================
// Deterministic Randomized Valid Business Command Generator (Seed-Replayable)
// ============================================================================

export function generateRandomValidScenario(
    seed: number,
    turnCount = 3,
): ProviderScenarioFixture {
    const rng = createSeededRng(seed);
    const sessionId = `sess_rand_${seed}`;
    const commands: ChatV2Command[] = [];
    const oracleEvents: OracleEvent[] = [];
    const turnIds: string[] = [];
    let ts = 1_700_010_000_000;
    let opSeq = 0;
    const nextOp = (tag: string) => `op_r${seed}_${++opSeq}_${tag}`;

    for (let t = 1; t <= turnCount; t++) {
        const turnId = `turn_r${seed}_${t}`;
        turnIds.push(turnId);

        // Either a user prompt OR a background callback (no-user turn)
        let triggerId: string | null = null;
        if (rng() < 0.75) {
            const uMainId = `m_r${seed}_u${t}`;
            const label = `prompt_t${t}_s${seed}`;
            commands.push({
                sessionId,
                operationId: nextOp('user'),
                issuedAt: (ts += 10),
                domain: 'client',
                type: 'SendUserMessage',
                localId: `loc_r${seed}_u${t}`,
                mainId: uMainId,
                content: enc(label),
                landmark: 'prompt',
            });
            oracleEvents.push({
                kind: 'user_message',
                id: uMainId,
                contentCiphertext: `cipher(${label})`,
            });
            triggerId = uMainId;
        } else {
            const cbMainId = `m_r${seed}_cb${t}`;
            const cbId = `cb_r${seed}_${t}`;
            commands.push({
                sessionId,
                operationId: nextOp('bgcb'),
                issuedAt: (ts += 10),
                domain: 'internal',
                type: 'DispatchBackgroundCallback',
                callbackId: cbId,
                mainId: cbMainId,
                content: enc(`callback_${t}`),
            });
            oracleEvents.push({
                kind: 'background_event',
                id: cbMainId,
                contentCiphertext: `cipher(callback_${t})`,
            });
            triggerId = cbId;
        }

        const capsuleId = `m_r${seed}_cap${t}`;
        commands.push({
            sessionId,
            operationId: nextOp('begin'),
            issuedAt: (ts += 10),
            domain: 'producer',
            type: 'BeginTurn',
            turnId,
            capsuleMainId: capsuleId,
            triggerId,
            producerEpoch: 1,
            leaseExpiresAt: ts + 60_000,
            summaryContent: enc(`turn_${t}_init`),
        });
        oracleEvents.push({
            kind: 'turn_begin',
            turnId,
            capsuleId,
            contentCiphertext: `cipher(turn_${t}_init)`,
        });

        // 1~3 initial process steps
        const procSteps = 1 + Math.floor(rng() * 3);
        const createdPartIds: string[] = [];
        for (let p = 1; p <= procSteps; p++) {
            const partId = `p_${t}_${p}`;
            const procId = `proc_r${seed}_${t}_${p}`;
            const partKind: ProcessPartKind = p === 1 ? 'reasoning' : 'tool';
            createdPartIds.push(partId);
            commands.push({
                sessionId,
                operationId: nextOp(`proc_${p}`),
                issuedAt: (ts += 10),
                domain: 'producer',
                type: 'AppendProcessBatch',
                turnId,
                producerEpoch: 1,
                parts: [
                    {
                        id: procId,
                        partId,
                        partKind,
                        content: enc(`proc_${t}_${p}`),
                    },
                ],
            });
            oracleEvents.push({
                kind: 'process_step',
                id: procId,
                turnId,
                partId,
                partKind,
                contentCiphertext: `cipher(proc_${t}_${p})`,
            });
        }

        // Optional late process update via UpsertProcessPart
        if (createdPartIds.length > 1 && rng() < 0.6) {
            const targetPart = createdPartIds[createdPartIds.length - 1];
            commands.push({
                sessionId,
                operationId: nextOp('upsert_proc'),
                issuedAt: (ts += 10),
                domain: 'producer',
                type: 'UpsertProcessPart',
                turnId,
                producerEpoch: 1,
                part: {
                    partId: targetPart,
                    partKind: 'tool_result',
                    content: enc(`updated_${targetPart}`),
                },
            });
            oracleEvents.push({
                kind: 'process_update',
                turnId,
                partId: targetPart,
                partKind: 'tool_result',
                contentCiphertext: `cipher(updated_${targetPart})`,
            });
        }

        // Optional interleaved card (resolved by user OR left pending for reconciliation)
        let turnWaitingInput = false;
        if (rng() < 0.6) {
            const cardId = `card_r${seed}_${t}`;
            const cardMainId = `m_r${seed}_card_${t}`;
            const blocks = rng() < 0.5;
            commands.push({
                sessionId,
                operationId: nextOp('card'),
                issuedAt: (ts += 10),
                domain: 'producer',
                type: 'UpsertMainCard',
                turnId,
                producerEpoch: 1,
                cardId,
                mainId: cardMainId,
                cardState: 'pending',
                landmark: 'question',
                content: enc(`card_q_${t}`),
                blocksTurnForInput: blocks,
            });
            oracleEvents.push({
                kind: 'card_upsert',
                id: cardMainId,
                cardId,
                turnId,
                cardState: 'pending',
                blocksTurnForInput: blocks,
                contentCiphertext: `cipher(card_q_${t})`,
            });
            if (blocks) turnWaitingInput = true;

            if (rng() < 0.7) {
                const ansMainId = `m_r${seed}_ans_${t}`;
                commands.push({
                    sessionId,
                    operationId: nextOp('respond'),
                    issuedAt: (ts += 10),
                    domain: 'client',
                    type: 'RespondCard',
                    cardId,
                    expectedDecisionVersion: 0,
                    nextState: 'resolved',
                    responseContent: enc(`card_resolved_${t}`),
                    answerLandmark: 'question-answer',
                    answerMainId: ansMainId,
                    answerContent: enc(`ans_${t}`),
                });
                oracleEvents.push({
                    kind: 'card_respond',
                    cardId,
                    nextState: 'resolved',
                    responseCiphertext: `cipher(card_resolved_${t})`,
                    answerMainId: ansMainId,
                    answerCiphertext: `cipher(ans_${t})`,
                });
                turnWaitingInput = false;
            }
        }

        // Terminate via completed (0~2 final parts) or aborted
        if (rng() < 0.8) {
            if (turnWaitingInput) {
                commands.push({
                    sessionId,
                    operationId: nextOp('enter_fin'),
                    issuedAt: (ts += 10),
                    domain: 'producer',
                    type: 'UpdateTurnSummary',
                    turnId,
                    producerEpoch: 1,
                    summaryContent: enc(`finalizing_${t}`),
                    nextTurnStatus: 'finalizing',
                });
            }
            const finalCount = Math.floor(rng() * 3); // 0, 1, or 2 final parts
            const promotedParts: Array<{ mainId: string; partId: string; turnOrdinal: number }> = [];
            const finalParts: Array<{
                mainId: string;
                partId: string;
                turnOrdinal: number;
                content: EncryptedContent;
            }> = [];
            const oracleFinals: Array<{ mainId: string; partId: string; contentCiphertext: string }> =
                [];

            for (let f = 0; f < finalCount; f++) {
                const mainId = `m_r${seed}_fin_${t}_${f}`;
                const partId = `part_fin_${t}_${f}`;
                const procDraftId = `proc_r${seed}_fin_${t}_${f}`;
                // Stream candidate into process first
                commands.push({
                    sessionId,
                    operationId: nextOp(`fin_draft_${f}`),
                    issuedAt: (ts += 10),
                    domain: 'producer',
                    type: 'AppendProcessBatch',
                    turnId,
                    producerEpoch: 1,
                    parts: [
                        {
                            id: procDraftId,
                            partId,
                            partKind: 'text',
                            content: enc(`final_${t}_${f}`),
                        },
                    ],
                });
                oracleEvents.push({
                    kind: 'process_step',
                    id: procDraftId,
                    turnId,
                    partId,
                    partKind: 'text',
                    contentCiphertext: `cipher(final_${t}_${f})`,
                });
                promotedParts.push({ mainId, partId, turnOrdinal: f });
                finalParts.push({ mainId, partId, turnOrdinal: f, content: enc(`final_${t}_${f}`) });
                oracleFinals.push({ mainId, partId, contentCiphertext: `cipher(final_${t}_${f})` });
            }

            const completedAt = (ts += 10);
            const manifestBase = {
                finalizationId: `fin_r${seed}_${t}`,
                turnId,
                promotedParts,
                terminalStatus: 'completed' as const,
                completedAt,
            };
            commands.push({
                sessionId,
                operationId: nextOp('finalize'),
                issuedAt: completedAt,
                domain: 'producer',
                type: 'FinalizeTurn',
                turnId,
                producerEpoch: 1,
                manifest: {
                    ...manifestBase,
                    manifestDigest: computeFinalizationManifestDigest(manifestBase),
                },
                finalParts,
                summaryContent: enc(`completed_${t}`),
            });
            oracleEvents.push({
                kind: 'turn_finalize',
                turnId,
                terminalStatus: 'completed',
                finalParts: oracleFinals,
            });
        } else {
            commands.push({
                sessionId,
                operationId: nextOp('abort'),
                issuedAt: (ts += 10),
                domain: 'producer',
                type: 'AbortTurn',
                turnId,
                producerEpoch: 1,
                terminalStatus: 'aborted',
                summaryContent: enc(`aborted_${t}`),
            });
            oracleEvents.push({
                kind: 'turn_terminate',
                turnId,
                terminalStatus: 'aborted',
            });
        }
    }

    return {
        name: `random-scenario-seed-${seed}`,
        provider: 'claude',
        sessionId,
        description: `Deterministic randomized ${turnCount}-turn business scenario (seed=${seed}).`,
        turnIds,
        commands,
        oracleEvents,
    };
}

export function getAllProviderFixtures(): ProviderScenarioFixture[] {
    return [
        createClaudeToolOnlyFixture(),
        createClaudeMultiPartApprovalFixture(),
        createCodexBackgroundPreviewFixture(),
        createAntigravityTakeoverAbortFixture(),
        createLargeTurnLocalWindowFixture(),
        createEarlyAssistantTurnFixture(),
    ];
}
