import { describe, expect, it } from 'vitest';
import type { AgentModel } from 'happy-wire';
import type { Session } from '@/sync/storageTypes';
import type { Message } from '@/sync/typesMessage';
import {
    computeContextDiagnostics,
    formatTokenCountCompact,
    formatTokenCountExact,
    isCompletedCompactionEventMessage,
} from './contextDiagnostics';

const MODELS: AgentModel[] = [
    {
        code: 'claude-opus-4-6',
        value: 'Opus 4.6',
        efforts: [{ code: 'medium' }, { code: 'high' }],
        defaultEffort: 'medium',
    },
];

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        seq: 1,
        createdAt: 1000,
        updatedAt: 2000,
        active: true,
        activeAt: 2000,
        metadata: {
            path: '/repo',
            host: 'mac',
            flavor: 'claude',
            ...(overrides.metadata ?? {}),
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        permissionMode: 'default',
        modelMode: 'claude-opus-4-6:high',
        ...overrides,
    };
}

describe('computeContextDiagnostics', () => {
    it('computes exact used/window, remaining percent, model/effort, cache hit, and compaction count locally', () => {
        const messages: Message[] = [
            {
                kind: 'agent-event',
                id: 'e1',
                createdAt: 1,
                event: { type: 'message', message: 'Compaction completed' },
            },
        ];

        const snapshot = computeContextDiagnostics({
            session: makeSession({ fastMode: true }),
            usageData: {
                inputTokens: 10_000,
                outputTokens: 2_500,
                cacheCreation: 10_000,
                cacheRead: 80_000,
                contextSize: 160_000,
                contextWindowSize: 200_000,
            },
            agentModels: MODELS,
            messages,
        });

        expect(snapshot.hasUsageData).toBe(true);
        expect(snapshot.usedTokens).toBe(160_000);
        expect(snapshot.windowTokens).toBe(200_000);
        expect(snapshot.remainingTokens).toBe(40_000);
        expect(snapshot.usedPercent).toBe(80);
        expect(snapshot.remainingPercent).toBe(20);
        expect(snapshot.usageLevel).toBe('warning');
        expect(snapshot.isNearCompactThreshold).toBe(true);
        expect(snapshot.cacheHitPercent).toBe(80);
        expect(snapshot.effectiveModelLabel).toBe('Opus 4.6');
        expect(snapshot.effectiveEffortLabel).toBe('High');
        expect(snapshot.fastMode).toBe(true);
        expect(snapshot.compactSupport).toBe('with-args');
        expect(snapshot.compactionCount).toBe(1);
    });

    it('handles CLI default model and missing usage gracefully across Gemini', () => {
        const snapshot = computeContextDiagnostics({
            session: makeSession({
                metadata: { path: '/repo', host: 'mac', flavor: 'gemini', currentModelCode: 'gemini-2.5-pro' },
                modelMode: 'default',
            }),
            usageData: null,
            messages: [],
        });

        expect(snapshot.hasUsageData).toBe(false);
        expect(snapshot.usedTokens).toBe(0);
        expect(snapshot.remainingPercent).toBe(100);
        expect(snapshot.isCliDefaultModel).toBe(true);
        expect(snapshot.effectiveModelLabel).toBe('CLI (gemini-2.5-pro)');
        expect(snapshot.compactSupport).toBe('unsupported');
        expect(snapshot.cacheHitPercent).toBeNull();
    });

    it('counts only completed compactions and excludes started, failed, cancelled, and no-op events', () => {
        const pairedMessages: Message[] = [
            { kind: 'agent-event', id: 'e1', createdAt: 1, event: { type: 'message', message: 'Compaction started' } },
            { kind: 'agent-event', id: 'e2', createdAt: 2, event: { type: 'message', message: 'Compaction completed' } },
        ];
        expect(computeContextDiagnostics({ session: makeSession(), messages: pairedMessages }).compactionCount).toBe(1);

        const failedMessages: Message[] = [
            { kind: 'agent-event', id: 'e3', createdAt: 3, event: { type: 'message', message: 'Compaction started' } },
            { kind: 'agent-event', id: 'e4', createdAt: 4, event: { type: 'message', message: 'Compaction failed' } },
            { kind: 'agent-event', id: 'e5', createdAt: 5, event: { type: 'message', message: 'Compaction failed: upstream timeout' } },
            { kind: 'agent-event', id: 'e6', createdAt: 6, event: { type: 'message', message: 'Compaction cancelled.' } },
            { kind: 'agent-event', id: 'e7', createdAt: 7, event: { type: 'message', message: 'No conversation history to compact yet.' } },
            { kind: 'agent-event', id: 'e8', createdAt: 8, event: { type: 'message', message: 'Compaction could not produce a useful summary.' } },
        ];
        expect(computeContextDiagnostics({ session: makeSession(), messages: failedMessages }).compactionCount).toBe(0);

        const mixedLegacyAndLocalized: Message[] = [
            { kind: 'agent-event', id: 'e9', createdAt: 9, event: { type: 'message', message: 'Context compacted' } },
            { kind: 'agent-event', id: 'e10', createdAt: 10, event: { type: 'message', message: '开始压缩上下文' } },
            { kind: 'agent-event', id: 'e11', createdAt: 11, event: { type: 'message', message: '压缩失败：网络错误' } },
            { kind: 'agent-event', id: 'e12', createdAt: 12, event: { type: 'message', message: '上下文已压缩' } },
        ];
        expect(computeContextDiagnostics({ session: makeSession(), messages: mixedLegacyAndLocalized }).compactionCount).toBe(2);

        expect(isCompletedCompactionEventMessage('Compaction completed')).toBe(true);
        expect(isCompletedCompactionEventMessage('Context compacted.')).toBe(true);
        expect(isCompletedCompactionEventMessage('压缩完成')).toBe(true);
        expect(isCompletedCompactionEventMessage('Compaction started')).toBe(false);
        expect(isCompletedCompactionEventMessage('Compaction failed')).toBe(false);
        expect(isCompletedCompactionEventMessage('压缩已取消')).toBe(false);
    });

    it('formats exact and compact token counts cleanly', () => {
        expect(formatTokenCountExact(164200)).toBe('164,200');
        expect(formatTokenCountCompact(1_000_000)).toBe('1M');
        expect(formatTokenCountCompact(200_000)).toBe('200K');
        expect(formatTokenCountCompact(12_500)).toBe('12.5K');
        expect(formatTokenCountCompact(850)).toBe('850');
    });
});
