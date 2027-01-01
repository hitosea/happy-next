import { describe, expect, it } from 'vitest';
import { buildSettledFoldIndexCandidates } from './foldIndexBuilder';
import type { Message, ToolCallMessage, UserTextMessage, AgentTextMessage } from './typesMessage';

function userMsg(id: string, seq: number, createdAt: number, text = 'hello'): UserTextMessage {
    return { kind: 'user-text', id, localId: null, seq, createdAt, text };
}

function agentText(id: string, seq: number, createdAt: number, text: string, isThinking = false): AgentTextMessage {
    return { kind: 'agent-text', id, localId: null, seq, createdAt, text, ...(isThinking ? { isThinking: true } : {}) };
}

function toolCall(
    id: string,
    seq: number,
    createdAt: number,
    name: string,
    opts?: { resultSeq?: number; input?: any; permissionStatus?: 'pending' | 'approved' },
): ToolCallMessage {
    return {
        kind: 'tool-call',
        id,
        localId: null,
        seq,
        ...(opts?.resultSeq !== undefined ? { resultSeq: opts.resultSeq } : {}),
        createdAt,
        children: [],
        tool: {
            name,
            state: opts?.permissionStatus === 'pending' ? 'running' : 'completed',
            input: opts?.input ?? {},
            createdAt,
            startedAt: createdAt,
            completedAt: opts?.permissionStatus === 'pending' ? null : createdAt + 100,
            description: null,
            ...(opts?.permissionStatus ? {
                permission: {
                    id: `perm-${id}`,
                    status: opts.permissionStatus,
                },
            } : {}),
        },
    };
}

describe('buildSettledFoldIndexCandidates', () => {
    it('builds a fold index for a settled turn keeping answer and landmark call+result seqs', () => {
        // Newest-first order as stored in sessionMessages.messages
        const messages: Message[] = [
            agentText('a2', 10, 10_000, 'Final answer'),
            toolCall('t2', 8, 8_000, 'Edit', { resultSeq: 9 }),
            toolCall('ask', 6, 6_000, 'AskUserQuestion', { resultSeq: 7, input: { questions: [] } }),
            toolCall('t1', 4, 4_000, 'Read', { resultSeq: 5 }),
            agentText('a1', 3, 3_000, 'Let me inspect the codebase'),
            userMsg('u1', 2, 2_000, 'Fix the bug'),
        ];

        const candidates = buildSettledFoldIndexCandidates({
            allMessages: messages,
            turnInFlight: false,
            fullCoverageMinSeq: 1,
            fullCoverageMaxSeq: 10,
            remoteOldestSeq: 1,
        });

        expect(candidates).toHaveLength(1);
        expect(candidates[0]).toMatchObject({
            id: '3-10',
            fromSeq: 3,
            toSeq: 10,
            anchorSeq: 3,
            // Keeps AskUserQuestion (6 + result 7) and final answer (10); hides narration (3) and tools (4,5,8,9).
            visibleSeqs: [6, 7, 10],
            summary: {
                v: 1,
                steps: 2,
                startedAt: 2_000,
                completedAt: 10_000,
                anchorCreatedAt: 3_000,
                hasAnswer: true,
                hasVisibleRows: true,
            },
        });
    });

    it('skips in-flight newest turn, pending permission turns, and out-of-coverage turns', () => {
        const messages: Message[] = [
            toolCall('t-live', 22, 22_000, 'Bash', { resultSeq: 23 }),
            userMsg('u2', 21, 21_000, 'Running now'),
            agentText('a1', 15, 15_000, 'Done'),
            toolCall('t-perm', 13, 13_000, 'Bash', { resultSeq: 14, permissionStatus: 'pending' }),
            userMsg('u1', 12, 12_000, 'Needs approval'),
            // Truncated leading turn (no prompt, fromSeq > remoteOldestSeq)
            agentText('a0', 11, 11_000, 'Leading answer'),
            toolCall('t0', 9, 9_000, 'Read', { resultSeq: 10 }),
        ];

        const candidates = buildSettledFoldIndexCandidates({
            allMessages: messages,
            turnInFlight: true,
            fullCoverageMinSeq: 9,
            fullCoverageMaxSeq: 25,
            remoteOldestSeq: 1,
        });

        expect(candidates).toEqual([]);
    });

    it('indexes a tool-only settled turn with empty visibleSeqs and hasAnswer=false', () => {
        const messages: Message[] = [
            toolCall('t2', 5, 5_000, 'Write', { resultSeq: 6 }),
            toolCall('t1', 3, 3_000, 'Read', { resultSeq: 4 }),
            userMsg('u1', 2, 2_000, 'Do silent work'),
        ];

        const candidates = buildSettledFoldIndexCandidates({
            allMessages: messages,
            turnInFlight: false,
            fullCoverageMinSeq: 1,
            fullCoverageMaxSeq: 10,
            remoteOldestSeq: 1,
        });

        expect(candidates).toHaveLength(1);
        expect(candidates[0]).toMatchObject({
            id: '3-6',
            fromSeq: 3,
            toSeq: 6,
            visibleSeqs: [],
            summary: {
                steps: 2,
                hasAnswer: false,
                hasVisibleRows: false,
            },
        });
    });
});
