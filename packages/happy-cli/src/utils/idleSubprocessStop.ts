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
    onLog?: (message: string) => void;
}

export class IdleSubprocessController {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private stopping = false;
    private readonly idleMs: number;

    constructor(private readonly opts: IdleSubprocessControllerOptions) {
        this.idleMs = opts.idleMs ?? resolveIdleSubprocessStopMs();
    }

    arm(): void {
        this.disarm();
        if (this.disposed || this.idleMs <= 0) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.fire();
        }, this.idleMs);
        this.timer.unref?.();
    }

    disarm(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    dispose(): void {
        this.disposed = true;
        this.disarm();
    }

    private async fire(): Promise<void> {
        if (this.disposed || this.stopping) return;
        const enabled = await this.opts.isEnabled().catch(() => true);
        if (!enabled || this.disposed) {
            this.opts.onLog?.('[idleSubprocessStop] Skipped: disabled in /settings/features');
            return;
        }
        if (!this.opts.canStop()) {
            return;
        }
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
}
