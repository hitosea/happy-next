import { describe, expect, it } from 'vitest';
import type { SDKAssistantMessage, SDKTokenUsage } from '@/claude/sdk/types';
import {
    ClaudeTurnContextUsageTracker,
    getUsageContextTokens,
    hasPositiveContextUsage,
    resolveFallbackContextUsage,
    stripEmptyContextUsage,
} from './claudeContextUsage';

function assistantMsg(
    usage?: SDKTokenUsage,
    opts?: { parentToolUseId?: string },
): SDKAssistantMessage {
    return {
        type: 'assistant',
        ...(opts?.parentToolUseId ? { parent_tool_use_id: opts.parentToolUseId } : {}),
        message: {
            role: 'assistant',
            model: 'claude-opus-5-6',
            content: [{ type: 'text', text: 'ok' }],
            ...(usage !== undefined ? { usage } : {}),
        },
    };
}

describe('claudeContextUsage helpers', () => {
    it('computes context tokens from input and cache fields only', () => {
        expect(getUsageContextTokens(undefined)).toBe(0);
        expect(getUsageContextTokens(null)).toBe(0);
        expect(getUsageContextTokens({
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
        })).toBe(0);
        expect(getUsageContextTokens({
            input_tokens: 0,
            output_tokens: 42,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
        })).toBe(0);
        expect(getUsageContextTokens({
            input_tokens: 69,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 16384,
            output_tokens: 10,
        })).toBe(16453);
        expect(getUsageContextTokens({
            input_tokens: 4,
            cache_creation_input_tokens: 12000,
            cache_read_input_tokens: 8000,
            output_tokens: 50,
        })).toBe(20004);
    });

    it('ignores non-finite or negative token values', () => {
        expect(getUsageContextTokens({
            input_tokens: -10,
            cache_creation_input_tokens: Number.NaN,
            cache_read_input_tokens: Number.POSITIVE_INFINITY,
        })).toBe(0);
        expect(hasPositiveContextUsage({ input_tokens: 0 })).toBe(false);
        expect(hasPositiveContextUsage({ cache_read_input_tokens: 512 })).toBe(true);
    });

    it('strips placeholder zero-context usage without mutating input', () => {
        const zeroMessage = {
            role: 'assistant' as const,
            model: 'claude-opus-5-6',
            content: [{ type: 'text', text: 'hello' }],
            usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
            },
        };

        const stripped = stripEmptyContextUsage(zeroMessage);
        expect(stripped).not.toBe(zeroMessage);
        expect('usage' in stripped).toBe(false);
        expect(stripped.model).toBe('claude-opus-5-6');
        // Original object stays intact
        expect(zeroMessage.usage).toBeDefined();
    });

    it('preserves positive usage and messages without usage', () => {
        const realMessage = {
            role: 'assistant' as const,
            content: [{ type: 'text', text: 'hello' }],
            usage: {
                input_tokens: 4,
                cache_creation_input_tokens: 15000,
                cache_read_input_tokens: 0,
                output_tokens: 12,
            },
        };
        expect(stripEmptyContextUsage(realMessage)).toBe(realMessage);

        const noUsage = {
            role: 'assistant' as const,
            content: [{ type: 'text', text: 'hello' }],
        };
        expect(stripEmptyContextUsage(noUsage)).toBe(noUsage);
    });

    it('resolves fallback context usage preferring finalized apiUsage over totalTokens', () => {
        const resolved = resolveFallbackContextUsage({
            totalTokens: 18202,
            maxTokens: 200000,
            model: 'claude-opus-5-6',
            apiUsage: {
                input_tokens: 2804,
                output_tokens: 102,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 11136,
            },
        });

        expect(resolved).toEqual({
            contextUsedTokens: 13940,
            contextWindowSize: 200000,
            outputTokens: 102,
            model: 'claude-opus-5-6',
            apiUsage: {
                input_tokens: 2804,
                output_tokens: 102,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 11136,
            },
        });
    });

    it('falls back to totalTokens when apiUsage is null or all zeros', () => {
        expect(resolveFallbackContextUsage({
            totalTokens: 20443,
            maxTokens: 400000,
            model: 'claude-haiku-5-5',
            apiUsage: null,
        })).toEqual({
            contextUsedTokens: 20443,
            contextWindowSize: 400000,
            model: 'claude-haiku-5-5',
        });

        expect(resolveFallbackContextUsage({
            totalTokens: 16500,
            maxTokens: 200000,
            apiUsage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
            },
        })).toEqual({
            contextUsedTokens: 16500,
            contextWindowSize: 200000,
        });
    });

    it('returns null when neither apiUsage nor totalTokens is positive', () => {
        expect(resolveFallbackContextUsage(null)).toBeNull();
        expect(resolveFallbackContextUsage({ maxTokens: 200000, totalTokens: 0, apiUsage: null })).toBeNull();
    });
});

describe('ClaudeTurnContextUsageTracker', () => {
    it('does not request fallback when streaming main assistant frame had positive usage', () => {
        const tracker = new ClaudeTurnContextUsageTracker();
        tracker.reset();
        tracker.observeAssistantMessage(assistantMsg({
            input_tokens: 4,
            cache_creation_input_tokens: 12000,
            cache_read_input_tokens: 0,
            output_tokens: 10,
        }));

        expect(tracker.takeResultFallbackToken()).toBeNull();
    });

    it('requests fallback when streaming main assistant frames only had zero usage', () => {
        const tracker = new ClaudeTurnContextUsageTracker();
        tracker.reset();
        tracker.observeAssistantMessage(assistantMsg({
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
        }));

        const token = tracker.takeResultFallbackToken();
        expect(token).not.toBeNull();
        expect(tracker.isGenerationCurrent(token!)).toBe(true);

        // Next turn invalidates the previous fallback token
        tracker.reset();
        expect(tracker.isGenerationCurrent(token!)).toBe(false);
    });

    it('ignores sidechain assistant frames when deciding fallback', () => {
        const tracker = new ClaudeTurnContextUsageTracker();
        tracker.reset();

        // Subagent message with non-zero usage must not suppress main-thread fallback
        tracker.observeAssistantMessage(
            assistantMsg({ input_tokens: 5000, output_tokens: 100 }, { parentToolUseId: 'tool-subagent-1' }),
        );
        // Without any main assistant message yet, no fallback
        expect(tracker.takeResultFallbackToken()).toBeNull();

        // Main assistant with zero usage still requests fallback even if subagent reported usage
        tracker.observeAssistantMessage(
            assistantMsg({ input_tokens: 5000, output_tokens: 100 }, { parentToolUseId: 'tool-subagent-2' }),
        );
        tracker.observeAssistantMessage(assistantMsg({ input_tokens: 0, output_tokens: 0 }));
        expect(tracker.takeResultFallbackToken()).not.toBeNull();
    });

    it('invalidates pending fallback on compact_boundary and skips fallback when compaction had no assistant reply', () => {
        const tracker = new ClaudeTurnContextUsageTracker();
        tracker.reset();
        tracker.observeAssistantMessage(assistantMsg({ input_tokens: 0, output_tokens: 0 }));
        const prevToken = tracker.takeResultFallbackToken();
        expect(prevToken).not.toBeNull();

        tracker.reset();
        expect(tracker.isGenerationCurrent(prevToken!)).toBe(false);
        expect(tracker.takeResultFallbackToken()).toBeNull();
    });

    it('resets per-turn flags on result so a steered follow-up turn is tracked independently', () => {
        const tracker = new ClaudeTurnContextUsageTracker();
        tracker.reset();
        tracker.observeAssistantMessage(assistantMsg({ input_tokens: 1000, output_tokens: 20 }));
        expect(tracker.takeResultFallbackToken()).toBeNull();

        // Steered turn starts without reset() and produces zero-usage streaming frame
        tracker.observeAssistantMessage(assistantMsg({ input_tokens: 0, output_tokens: 0 }));
        const token = tracker.takeResultFallbackToken();
        expect(token).not.toBeNull();
        expect(tracker.isGenerationCurrent(token!)).toBe(true);
    });
});
