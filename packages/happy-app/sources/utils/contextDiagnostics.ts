import {
    formatModelNameLabel,
    formatReasoningEffortLabel,
    getCompactSupportForAgent,
    getMaxContextSize,
    MODEL_MODE_DEFAULT,
    parseModelMode,
    type AgentModel,
    type CompactSupportMode,
} from 'happy-wire';
import type { Session } from '@/sync/storageTypes';
import type { Message } from '@/sync/typesMessage';
import { resolveSessionPickerModels } from './clientSlashCommands';

export interface ContextUsageInput {
    inputTokens: number;
    outputTokens: number;
    cacheCreation: number;
    cacheRead: number;
    contextSize: number;
    contextWindowSize?: number;
}

export interface ContextDiagnosticsSnapshot {
    hasUsageData: boolean;
    usedTokens: number;
    windowTokens: number;
    remainingTokens: number;
    usedPercent: number;
    remainingPercent: number;
    usageLevel: 'normal' | 'warning' | 'critical';
    inputTokens: number;
    outputTokens: number;
    cacheCreation: number;
    cacheRead: number;
    cacheHitPercent: number | null;
    effectiveModelLabel: string;
    effectiveModelCode: string | null;
    isCliDefaultModel: boolean;
    effectiveEffortLabel: string | null;
    fastMode: boolean;
    compactSupport: CompactSupportMode;
    compactionCount: number;
    isNearCompactThreshold: boolean;
}

/**
 * Pure local context diagnostics calculation for `/context` (zero network requests).
 */
export function computeContextDiagnostics(params: {
    session: Pick<Session, 'metadata' | 'modelMode' | 'fastMode' | 'agentState' | 'latestUsage'>;
    usageData?: ContextUsageInput | null;
    agentModels?: readonly AgentModel[];
    messages?: readonly Message[];
}): ContextDiagnosticsSnapshot {
    const { session, agentModels, messages } = params;
    const flavor = session.metadata?.flavor ?? 'claude';
    const usage = params.usageData ?? session.latestUsage ?? null;
    const hasUsageData = Boolean(usage && (usage.contextSize > 0 || usage.inputTokens > 0 || usage.outputTokens > 0));
    const usedTokens = Math.max(0, usage?.contextSize ?? 0);
    const windowTokens = Math.max(
        1,
        usage?.contextWindowSize
        ?? session.agentState?.contextWindowSize
        ?? getMaxContextSize(session.modelMode, flavor, usedTokens),
    );
    const remainingTokens = Math.max(0, windowTokens - usedTokens);
    const rawUsedPercent = (usedTokens / windowTokens) * 100;
    const usedPercent = Math.min(100, Math.max(0, Math.round(rawUsedPercent * 10) / 10));
    const remainingPercent = Math.min(100, Math.max(0, Math.round((100 - usedPercent) * 10) / 10));
    const usageLevel: 'normal' | 'warning' | 'critical' = usedPercent >= 90
        ? 'critical'
        : usedPercent >= 75
            ? 'warning'
            : 'normal';

    const inputTokens = Math.max(0, usage?.inputTokens ?? 0);
    const outputTokens = Math.max(0, usage?.outputTokens ?? 0);
    const cacheCreation = Math.max(0, usage?.cacheCreation ?? 0);
    const cacheRead = Math.max(0, usage?.cacheRead ?? 0);
    const totalInputSide = inputTokens + cacheCreation + cacheRead;
    const cacheHitPercent = totalInputSide > 0 && (cacheRead > 0 || cacheCreation > 0)
        ? Math.round((cacheRead / totalInputSide) * 1000) / 10
        : null;

    const pickerModels = resolveSessionPickerModels(session.metadata, agentModels);
    const modelMode = session.modelMode || MODEL_MODE_DEFAULT;
    const selection = parseModelMode(modelMode, flavor === 'qodercn' ? 'qoder' : flavor);
    const reportedModel = session.metadata?.currentModelCode ?? session.metadata?.model ?? null;
    const reportedEffort = session.metadata?.currentThoughtLevelCode ?? session.metadata?.reasoningEffort ?? null;
    const isCliDefaultModel = !selection.model;
    const effectiveModelCode = selection.model ?? reportedModel;
    const formattedName = formatModelNameLabel(effectiveModelCode, pickerModels);
    const effectiveModelLabel = isCliDefaultModel
        ? (formattedName ? `CLI (${formattedName})` : 'CLI')
        : (formattedName ?? effectiveModelCode ?? 'CLI');

    const effectiveEffortCode = selection.reasoningEffort ?? reportedEffort;
    const effectiveEffortLabel = formatReasoningEffortLabel(effectiveEffortCode);

    let compactionCount = 0;
    if (messages) {
        for (const msg of messages) {
            if (msg.kind === 'agent-event' && msg.event.type === 'message') {
                const lower = msg.event.message.toLowerCase();
                if (lower.includes('compact') || lower.includes('压缩')) {
                    compactionCount += 1;
                }
            }
        }
    }

    return {
        hasUsageData,
        usedTokens,
        windowTokens,
        remainingTokens,
        usedPercent,
        remainingPercent,
        usageLevel,
        inputTokens,
        outputTokens,
        cacheCreation,
        cacheRead,
        cacheHitPercent,
        effectiveModelLabel,
        effectiveModelCode,
        isCliDefaultModel,
        effectiveEffortLabel,
        fastMode: Boolean(session.fastMode),
        compactSupport: getCompactSupportForAgent(flavor),
        compactionCount,
        isNearCompactThreshold: usedPercent >= 80,
    };
}

export function formatTokenCountExact(tokens: number): string {
    return Math.max(0, Math.round(tokens)).toLocaleString('en-US');
}

export function formatTokenCountCompact(tokens: number): string {
    if (tokens >= 1_000_000) {
        const m = tokens / 1_000_000;
        return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
    }
    if (tokens >= 1_000) {
        const k = tokens / 1_000;
        return `${k >= 100 ? Math.round(k) : (Number.isInteger(k) ? k : k.toFixed(1))}K`;
    }
    return String(Math.round(tokens));
}
