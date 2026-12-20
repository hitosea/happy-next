import {
    deleteHibernatedSessionSnapshot,
    writeHibernatedSessionSnapshot,
    type HibernatedSessionSnapshot,
} from '@/daemon/hibernatedSessions';

/**
 * Default additional idle delay AFTER the 60-minute inner subprocess stop
 * before hibernating the outer `happy-cli` process (60m + 30m = 90m total idle).
 */
export const DEFAULT_IDLE_SESSION_HIBERNATE_DELAY_MS = 30 * 60_000;

export function resolveIdleSessionHibernateDelayMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.HAPPY_IDLE_HIBERNATE_MS?.trim();
    if (raw) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return DEFAULT_IDLE_SESSION_HIBERNATE_DELAY_MS;
}

export interface IdleSessionHibernateControllerOptions {
    /** Only daemon-spawned remote sessions should hibernate; local TTY sessions never auto-exit. */
    eligible: boolean;
    delayMs?: number;
    isEnabled: () => Promise<boolean>;
    canHibernate: () => boolean;
    buildSnapshot: () => HibernatedSessionSnapshot | null;
    requestHibernate: () => Promise<{ ok: boolean; reason?: string }>;
    onHibernated: () => Promise<void> | void;
    onLog?: (message: string) => void;
}

export class IdleSessionHibernateController {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private hibernating = false;
    private readonly delayMs: number;

    constructor(private readonly opts: IdleSessionHibernateControllerOptions) {
        this.delayMs = opts.delayMs ?? resolveIdleSessionHibernateDelayMs();
    }

    arm(): void {
        this.disarm();
        if (!this.opts.eligible || this.disposed || this.delayMs <= 0) {
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.fire();
        }, this.delayMs);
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
        if (!this.opts.eligible || this.disposed || this.hibernating) {
            return;
        }
        const enabled = await this.opts.isEnabled().catch(() => true);
        if (!enabled || this.disposed) {
            this.opts.onLog?.('[idleSessionHibernate] Skipped: disabled in feature flags');
            return;
        }
        if (!this.opts.canHibernate()) {
            return;
        }

        const snapshot = this.opts.buildSnapshot();
        if (!snapshot) {
            this.opts.onLog?.('[idleSessionHibernate] Skipped: unable to build wake snapshot');
            return;
        }

        this.hibernating = true;
        try {
            writeHibernatedSessionSnapshot(snapshot);
            const result = await this.opts.requestHibernate();
            if (!result.ok) {
                deleteHibernatedSessionSnapshot(snapshot.sessionId);
                this.opts.onLog?.(`[idleSessionHibernate] Server rejected hibernation (${result.reason ?? 'unknown'}); staying online`);
                if (!this.disposed && result.reason !== 'busy') {
                    this.arm();
                }
                return;
            }

            this.opts.onLog?.(
                `[idleSessionHibernate] Session ${snapshot.sessionId} hibernated after ${Math.round(this.delayMs / 60_000)}m post-subprocess idle; exiting process`,
            );
            this.disposed = true;
            await this.opts.onHibernated();
        } catch (error) {
            deleteHibernatedSessionSnapshot(snapshot.sessionId);
            this.opts.onLog?.(
                `[idleSessionHibernate] Failed to hibernate session: ${error instanceof Error ? error.message : String(error)}`,
            );
        } finally {
            this.hibernating = false;
        }
    }
}
