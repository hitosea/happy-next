import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CLAUDE_IDLE_COMPACTION_MIN_TOKENS,
    CLAUDE_ONE_HOUR_CACHE_MS,
    ClaudeIdleCompactionController,
    ClaudePromptCacheClock,
    computeClaudeIdleCompactionDue,
} from './claudeIdleCompaction';

describe('claudeIdleCompaction (54m 1h prompt-cache pre-compaction)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('arms at 54 minutes ONLY for 1h prompt caches with >= 200,000 tokens (ignores 5m and small chats)', () => {
        const clock = new ClaudePromptCacheClock();
        const t0 = 1_700_000_000_000;

        // 5-minute cache -> ignored
        clock.observeMessage({
            type: 'stream_event',
            event: {
                type: 'message_start',
                message: {
                    usage: {
                        input_tokens: 1_000,
                        cache_creation_input_tokens: 250_000,
                        cache_creation: { ephemeral_5m_input_tokens: 250_000 },
                    },
                },
            },
        }, t0);
        expect(computeClaudeIdleCompactionDue(clock.current)).toBeNull();

        // 1h cache but < 200k tokens -> ignored
        clock.observeMessage({
            type: 'assistant',
            message: {
                usage: {
                    input_tokens: 1_000,
                    cache_creation_input_tokens: 120_000,
                    cache_creation: { ephemeral_1h_input_tokens: 120_000 },
                },
            },
        }, t0);
        expect(computeClaudeIdleCompactionDue(clock.current)).toBeNull();

        // 1h cache and >= 200k tokens -> due at 54m (90%)
        clock.observeMessage({
            type: 'assistant',
            message: {
                usage: {
                    input_tokens: 5_000,
                    cache_creation_input_tokens: 210_000,
                    cache_creation: { ephemeral_1h_input_tokens: 210_000 },
                },
            },
        }, t0);
        const due = computeClaudeIdleCompactionDue(clock.current);
        expect(due).toEqual({
            dueAt: t0 + 54 * 60_000,
            expiresAt: t0 + CLAUDE_ONE_HOUR_CACHE_MS,
        });

        // Pure cache read renews 1h TTL cleanly
        const t1 = t0 + 10 * 60_000;
        clock.observeMessage({
            type: 'assistant',
            message: {
                usage: {
                    input_tokens: 2_000,
                    cache_read_input_tokens: 220_000,
                },
            },
        }, t1);
        expect(computeClaudeIdleCompactionDue(clock.current)).toEqual({
            dueAt: t1 + 54 * 60_000,
            expiresAt: t1 + CLAUDE_ONE_HOUR_CACHE_MS,
        });
    });

    it('fires /compact at 54 minutes when enabled and idle, and skips when disabled in /settings/features', async () => {
        let now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const triggerCompact = vi.fn(async () => {});
        let enabled = true;

        const controller = new ClaudeIdleCompactionController({
            isEnabled: async () => enabled,
            canCompact: () => true,
            triggerCompact,
            now: () => Date.now(),
        });

        expect(controller.arm({
            requestedAt: now,
            ttlMs: CLAUDE_ONE_HOUR_CACHE_MS,
            contextTokens: CLAUDE_IDLE_COMPACTION_MIN_TOKENS,
        })).toBe(true);

        await vi.advanceTimersByTimeAsync(53 * 60_000);
        expect(triggerCompact).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(triggerCompact).toHaveBeenCalledTimes(1);

        // Disabled via feature toggle -> skipped
        enabled = false;
        now = Date.now();
        controller.arm({
            requestedAt: now,
            ttlMs: CLAUDE_ONE_HOUR_CACHE_MS,
            contextTokens: CLAUDE_IDLE_COMPACTION_MIN_TOKENS + 50_000,
        });
        await vi.advanceTimersByTimeAsync(55 * 60_000);
        expect(triggerCompact).toHaveBeenCalledTimes(1);

        controller.dispose();
    });
});
