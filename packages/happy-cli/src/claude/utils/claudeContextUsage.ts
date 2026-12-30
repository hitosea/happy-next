/**
 * Context usage helpers for Claude Code remote sessions.
 *
 * Some custom API gateways (e.g. OpenAI-to-Anthropic SSE proxies) cannot populate
 * token counts during `message_start` and only send real usage in `message_delta`
 * at stream end. Claude Code emits `stream-json` `assistant` frames before
 * `message_delta` arrives, so those frames carry all-zero `message.usage` while
 * `get_context_usage` reflects the finalized counts after `result`.
 */

import type { SDKAssistantMessage, SDKContextUsage, SDKTokenUsage } from '@/claude/sdk/types';

export interface ResolvedFallbackContextUsage {
    contextUsedTokens: number;
    contextWindowSize?: number;
    outputTokens?: number;
    model?: string;
    apiUsage?: SDKTokenUsage;
}

function positiveCount(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * Total context input tokens represented by a Claude `usage` object.
 */
export function getUsageContextTokens(usage: unknown): number {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return 0;
    const record = usage as Record<string, unknown>;
    return (
        positiveCount(record.input_tokens) +
        positiveCount(record.cache_creation_input_tokens) +
        positiveCount(record.cache_read_input_tokens)
    );
}

/**
 * True when a `usage` object carries a non-zero context token count.
 */
export function hasPositiveContextUsage(usage: unknown): boolean {
    return getUsageContextTokens(usage) > 0;
}

/**
 * Omit placeholder all-zero `usage` from streaming `assistant` payloads so it does
 * not overwrite a previous turn's valid `latestUsage.contextSize` in the app or emit
 * empty usage reports.
 */
export function stripEmptyContextUsage<T extends object>(message: T): T {
    if (!message || typeof message !== 'object' || !('usage' in message)) {
        return message;
    }
    const usage = (message as { usage?: unknown }).usage;
    if (usage === undefined || hasPositiveContextUsage(usage)) {
        return message;
    }
    const copy = { ...message } as T & { usage?: unknown };
    delete copy.usage;
    return copy;
}

/**
 * Extract post-turn fallback context usage from Claude Code's `get_context_usage`
 * response. Prefers finalized `apiUsage` (exact API-reported context tokens) and
 * falls back to Claude Code's local `totalTokens` estimate when `apiUsage` is absent
 * or empty.
 */
export function resolveFallbackContextUsage(
    usage: SDKContextUsage | null | undefined,
): ResolvedFallbackContextUsage | null {
    if (!usage || typeof usage !== 'object') return null;

    const contextWindowSize = positiveCount(usage.maxTokens) || undefined;
    const model = typeof usage.model === 'string' && usage.model.trim().length > 0
        ? usage.model.trim()
        : undefined;

    const apiUsage = usage.apiUsage && typeof usage.apiUsage === 'object' ? usage.apiUsage : null;
    const apiContextTokens = getUsageContextTokens(apiUsage);
    if (apiUsage && apiContextTokens > 0) {
        const normalizedApiUsage: SDKTokenUsage = {
            input_tokens: positiveCount(apiUsage.input_tokens),
            output_tokens: positiveCount(apiUsage.output_tokens),
            cache_creation_input_tokens: positiveCount(apiUsage.cache_creation_input_tokens),
            cache_read_input_tokens: positiveCount(apiUsage.cache_read_input_tokens),
        };
        return {
            contextUsedTokens: apiContextTokens,
            ...(contextWindowSize ? { contextWindowSize } : {}),
            outputTokens: normalizedApiUsage.output_tokens,
            ...(model ? { model } : {}),
            apiUsage: normalizedApiUsage,
        };
    }

    const totalTokens = positiveCount(usage.totalTokens);
    if (totalTokens > 0) {
        return {
            contextUsedTokens: totalTokens,
            ...(contextWindowSize ? { contextWindowSize } : {}),
            ...(model ? { model } : {}),
        };
    }

    return null;
}

/**
 * Tracks whether the current main-thread turn already reported non-zero context usage
 * via streaming `assistant` frames, and issues a generation token to guard async
 * post-turn `get_context_usage` fallbacks against racing with newer turns or compaction.
 */
export class ClaudeTurnContextUsageTracker {
    private generation = 0;
    private hadMainAssistantMessage = false;
    private reportedMainContextUsage = false;

    /**
     * Advance generation and clear per-turn flags (on a new user turn,
     * `compact_boundary`, or session reset) so any in-flight fallback is dropped.
     */
    reset(): void {
        this.generation += 1;
        this.hadMainAssistantMessage = false;
        this.reportedMainContextUsage = false;
    }

    observeAssistantMessage(message: SDKAssistantMessage): void {
        if (message.parent_tool_use_id) {
            return;
        }
        this.hadMainAssistantMessage = true;
        if (hasPositiveContextUsage(message.message?.usage)) {
            this.reportedMainContextUsage = true;
        }
    }

    /**
     * Called on `result`. Returns the current generation token if the finished turn
     * produced main-thread assistant output without any non-zero streaming context
     * usage, and resets per-turn flags for any subsequent steered turn.
     */
    takeResultFallbackToken(): number | null {
        const shouldFallback = this.hadMainAssistantMessage && !this.reportedMainContextUsage;
        this.hadMainAssistantMessage = false;
        this.reportedMainContextUsage = false;
        return shouldFallback ? this.generation : null;
    }

    isGenerationCurrent(generation: number): boolean {
        return this.generation === generation;
    }
}
