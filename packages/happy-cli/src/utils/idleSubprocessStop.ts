/**
 * Shared 60-minute Idle Inner-Subprocess Release Controller across all 6 CLI runners
 * (Claude, Codex, Antigravity, DeepSeek, Qoder, and adaptive Gemini via ACP `loadSession`).
 *
 * Releases ONLY the heavy inner agent subprocess after 60 minutes of inactivity while
 * keeping the lightweight outer `happy-cli` socket/daemon wrapper 100% online. On the next
 * user message, the runner seamlessly resumes the native session.
 */

export const DEFAULT_IDLE_SUBPROCESS_STOP_MS = 60 * 60_000;

export function resolveIdleSubprocessStopMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.HAPPY_IDLE_SUBPROCESS_STOP_MS?.trim();
    if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return DEFAULT_IDLE_SUBPROCESS_STOP_MS;
}

export interface IdleSubprocessControllerOptions {
    idleMs?: number;
    isEnabled: () => Promise<boolean>;
    canStop: () => boolean;
    onIdleStop: () => Promise<void> | void;
    /** Optional hook invoked after the 60m idle checkpoint completes (whether stopped or skipped), unless disarmed/disposed in flight. */
    onAfterIdle?: () => void;
    onLog?: (message: string) => void;
}

export class IdleSubprocessController {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private stopping = false;
    private generation = 0;
    private readonly idleMs: number;

    constructor(private readonly opts: IdleSubprocessControllerOptions) {
        this.idleMs = opts.idleMs ?? resolveIdleSubprocessStopMs();
    }

    arm(): void {
        this.disarm();
        if (this.disposed || this.idleMs <= 0) return;
        const gen = this.generation;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.fire(gen);
        }, this.idleMs);
        this.timer.unref?.();
    }

    disarm(): void {
        this.generation += 1;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    dispose(): void {
        this.disposed = true;
        this.disarm();
    }

    private async fire(gen: number): Promise<void> {
        if (this.disposed || this.stopping || gen !== this.generation) return;
        const enabled = await this.opts.isEnabled().catch(() => true);
        if (this.disposed || gen !== this.generation) return;
        if (!enabled) {
            this.opts.onLog?.('[idleSubprocessStop] Skipped: disabled in /settings/features');
        } else if (this.opts.canStop()) {
            this.stopping = true;
            try {
                this.opts.onLog?.(`[idleSubprocessStop] Releasing idle inner subprocess after ${Math.round(this.idleMs / 60_000)}m`);
                await this.opts.onIdleStop();
            } catch (error) {
                this.opts.onLog?.(
                    `[idleSubprocessStop] Failed to stop idle subprocess: ${error instanceof Error ? error.message : String(error)}`,
                );
            } finally {
                this.stopping = false;
            }
        }
        if (!this.disposed && gen === this.generation) {
            this.opts.onAfterIdle?.();
        }
    }
}
