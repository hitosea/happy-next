/**
 * Claude 1-Hour Prompt Cache 54-Minute Idle Pre-Compaction.
 *
 * Compact an idle Claude session before its 1h prompt cache expires:
 * - Only applies to 1-hour extended prompt caches (`ephemeral_1h_input_tokens > 0`, never 5m).
 * - Only triggers when context size >= 200,000 tokens.
 * - Fires at 90% of cache life (54 minutes), skipped if < 2 minutes remain before expiry.
 * - Covers all Claude sessions, toggleable via `/settings/features`.
 */

export const CLAUDE_ONE_HOUR_CACHE_MS = 60 * 60_000;
export const CLAUDE_FIVE_MIN_CACHE_MS = 5 * 60_000;
export const CLAUDE_IDLE_COMPACTION_MIN_TOKENS = 200_000;
export const CLAUDE_IDLE_COMPACTION_FRACTION = 0.9; // 54 minutes
export const CLAUDE_IDLE_COMPACTION_LATEST_BEFORE_EXPIRY_MS = 2 * 60_000;

export interface ClaudePromptCacheClockState {
    requestedAt: number;
    ttlMs: number;
    contextTokens: number;
}

function positiveCount(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

/**
 * Observes Claude SDK stream/assistant messages to track the main thread's prompt cache TTL
 * (`ephemeral_1h` vs `ephemeral_5m`) and total context token count.
 */
export class ClaudePromptCacheClock {
    current: ClaudePromptCacheClockState | null = null;

    reset(): void {
        this.current = null;
    }

    observeMessage(message: unknown, observedAt: number = Date.now()): void {
        const msg = asRecord(message);
        if (!msg) return;
        // Ignore subagent/sidechain frames — only track root conversation thread
        if (msg.parent_tool_use_id) return;

        let usage: Record<string, unknown> | null = null;
        if (msg.type === 'stream_event') {
            const event = asRecord(msg.event);
            if (event?.type !== 'message_start') return;
            usage = asRecord(asRecord(event.message)?.usage);
        } else if (msg.type === 'assistant') {
            usage = asRecord(asRecord(msg.message)?.usage);
        } else {
            return;
        }
        if (!usage) return;

        const inputTokens = positiveCount(usage.input_tokens);
        const cacheCreationTokens = positiveCount(usage.cache_creation_input_tokens);
        const cacheReadTokens = positiveCount(usage.cache_read_input_tokens);
        const contextTokens = inputTokens + cacheCreationTokens + cacheReadTokens;

        const written = asRecord(usage.cache_creation);
        // Any 5m write bounds the entire prompt cache to 5m; pure cache read renews existing TTL.
        const ttlMs = positiveCount(written?.ephemeral_5m_input_tokens)
            ? CLAUDE_FIVE_MIN_CACHE_MS
            : positiveCount(written?.ephemeral_1h_input_tokens)
                ? CLAUDE_ONE_HOUR_CACHE_MS
                : cacheReadTokens > 0
                    ? (this.current?.ttlMs ?? null)
                    : null;

        if (ttlMs === null) {
            this.current = null;
            return;
        }

        const ttftMs = positiveCount(msg.ttft_ms);
        this.current = {
            requestedAt: observedAt - ttftMs,
            ttlMs,
            contextTokens,
        };
    }
}

export function computeClaudeIdleCompactionDue(
    clock: ClaudePromptCacheClockState | null,
): { dueAt: number; expiresAt: number } | null {
    if (
        !clock ||
        clock.ttlMs !== CLAUDE_ONE_HOUR_CACHE_MS ||
        clock.contextTokens < CLAUDE_IDLE_COMPACTION_MIN_TOKENS
    ) {
        return null;
    }
    return {
        dueAt: clock.requestedAt + Math.round(clock.ttlMs * CLAUDE_IDLE_COMPACTION_FRACTION),
        expiresAt: clock.requestedAt + clock.ttlMs,
    };
}

export interface ClaudeIdleCompactionControllerOptions {
    isEnabled: () => Promise<boolean>;
    canCompact: () => boolean;
    triggerCompact: () => Promise<void>;
    now?: () => number;
    onLog?: (message: string) => void;
}

/**
 * Manages the single idle-compaction timer for a Claude session.
 */
export class ClaudeIdleCompactionController {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private readonly now: () => number;

    constructor(private readonly opts: ClaudeIdleCompactionControllerOptions) {
        this.now = opts.now ?? (() => Date.now());
    }

    cancel(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    dispose(): void {
        this.disposed = true;
        this.cancel();
    }

    arm(clock: ClaudePromptCacheClockState | null): boolean {
        this.cancel();
        if (this.disposed) return false;
        const due = computeClaudeIdleCompactionDue(clock);
        if (!due) return false;

        const currentNow = this.now();
        if (currentNow > due.expiresAt - CLAUDE_IDLE_COMPACTION_LATEST_BEFORE_EXPIRY_MS) {
            return false;
        }

        const delayMs = Math.max(0, due.dueAt - currentNow);
        this.opts.onLog?.(
            `[claudeIdleCompaction] Armed 54m pre-compaction in ${Math.round(delayMs / 1000)}s (tokens=${clock?.contextTokens})`,
        );
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.fire(due.expiresAt);
        }, delayMs);
        this.timer.unref?.();
        return true;
    }

    private async fire(expiresAt: number): Promise<void> {
        if (this.disposed) return;
        if (this.now() > expiresAt - CLAUDE_IDLE_COMPACTION_LATEST_BEFORE_EXPIRY_MS) {
            this.opts.onLog?.('[claudeIdleCompaction] Skipped: cache too close to expiry (likely after host sleep)');
            return;
        }
        const enabled = await this.opts.isEnabled().catch(() => true);
        if (!enabled || this.disposed) {
            this.opts.onLog?.('[claudeIdleCompaction] Skipped: disabled in /settings/features');
            return;
        }
        if (!this.opts.canCompact()) {
            this.opts.onLog?.('[claudeIdleCompaction] Skipped: session is no longer idle or auto-compact is disabled');
            return;
        }
        this.opts.onLog?.('[claudeIdleCompaction] Triggering /compact before 1h prompt cache expires');
        try {
            await this.opts.triggerCompact();
        } catch (error) {
            this.opts.onLog?.(
                `[claudeIdleCompaction] /compact trigger failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}
