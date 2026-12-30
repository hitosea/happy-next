import {
    deleteHibernatedSessionSnapshot,
    writeHibernatedSessionSnapshot,
    type HibernatedSessionSnapshot,
} from '@/daemon/hibernatedSessions';

/**
 * Default additional idle delay AFTER the 60-minute idle checkpoint
 * before hibernating the outer `happy-cli` process (60m + 30m = 90m total idle).
 * Runs independently of `idleSubprocessStopEnabled` via `idleSessionHibernateEnabled`.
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
    /** Optional relaxed idle check for explicit in-place restart (e.g. CLI upgrade while inner subprocess is still warm). */
    canRestartInPlace?: () => boolean;
    buildSnapshot: () => HibernatedSessionSnapshot | null;
    /** Optional snapshot builder for explicit in-place restart when active subprocess holds the latest native session id. */
    buildRestartSnapshot?: () => HibernatedSessionSnapshot | null;
    requestHibernate: () => Promise<{ ok: boolean; reason?: string }>;
    onHibernated: () => Promise<void> | void;
    /** Optional cleanup hook for explicit in-place restart (disposes active subprocess before closing socket & exiting). */
    onRestartInPlace?: () => Promise<void> | void;
    onLog?: (message: string) => void;
}

export interface InPlaceRestartResult {
    ok: boolean;
    reason?: string;
}

export function registerInPlaceRestartRpc(
    rpcHandlerManager: { registerHandler: <TParams, TResult>(method: string, handler: (params: TParams) => Promise<TResult>) => void },
    controller: Pick<IdleSessionHibernateController, 'requestInPlaceRestart' | 'requestHibernateNow'>,
): void {
    rpcHandlerManager.registerHandler<Record<string, never>, InPlaceRestartResult>('restartInPlace', async () => {
        return await controller.requestInPlaceRestart();
    });
    rpcHandlerManager.registerHandler<Record<string, never>, InPlaceRestartResult>('hibernateNow', async () => {
        return await controller.requestHibernateNow();
    });
}

export class IdleSessionHibernateController {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;
    private hibernating = false;
    private generation = 0;
    private readonly delayMs: number;

    constructor(private readonly opts: IdleSessionHibernateControllerOptions) {
        this.delayMs = opts.delayMs ?? resolveIdleSessionHibernateDelayMs();
    }

    arm(): void {
        this.disarm();
        if (!this.opts.eligible || this.disposed || this.delayMs <= 0) {
            return;
        }
        const gen = this.generation;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.fire(gen);
        }, this.delayMs);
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

    /**
     * Explicit in-place restart handshake (used for seamless CLI upgrades):
     * writes wake snapshot, transitions session to hibernated state on server,
     * returns `{ ok: true }` so the RPC ack reaches the caller, and then cleanly
     * disposes the inner subprocess + exits the process so the daemon can wake
     * the same sessionId with the newly installed CLI binary.
     */
    async requestInPlaceRestart(): Promise<InPlaceRestartResult> {
        return this.requestImmediateHibernate('restart');
    }

    /**
     * Explicit manual hibernation initiated by the user from the app or CLI.
     * Bypasses the automatic `idleSessionHibernateEnabled` feature toggle,
     * writes a wake snapshot, transitions the session to hibernated on the server,
     * returns `{ ok: true }`, and exits cleanly so the daemon can transparently
     * wake the same sessionId on the next message.
     */
    async requestHibernateNow(): Promise<InPlaceRestartResult> {
        return this.requestImmediateHibernate('manual');
    }

    private async requestImmediateHibernate(kind: 'manual' | 'restart'): Promise<InPlaceRestartResult> {
        if (!this.opts.eligible) {
            return { ok: false, reason: 'not_eligible' };
        }
        if (this.disposed || this.hibernating) {
            return { ok: false, reason: 'busy' };
        }
        const canHibernateNow = this.opts.canRestartInPlace
            ? this.opts.canRestartInPlace()
            : this.opts.canHibernate();
        if (!canHibernateNow) {
            return { ok: false, reason: 'busy' };
        }

        const snapshot = this.opts.buildRestartSnapshot
            ? this.opts.buildRestartSnapshot()
            : this.opts.buildSnapshot();
        if (!snapshot) {
            return { ok: false, reason: 'snapshot_unavailable' };
        }

        this.disarm();
        this.hibernating = true;
        try {
            writeHibernatedSessionSnapshot(snapshot);
            const result = await this.opts.requestHibernate();
            if (!result.ok) {
                deleteHibernatedSessionSnapshot(snapshot.sessionId);
                return { ok: false, reason: result.reason ?? 'rejected' };
            }

            this.opts.onLog?.(
                kind === 'manual'
                    ? `[idleSessionHibernate] Session ${snapshot.sessionId} manually hibernated; exiting process after RPC ack`
                    : `[idleSessionHibernate] Session ${snapshot.sessionId} prepared for in-place restart; exiting process after RPC ack`,
            );
            this.disposed = true;
            const exitHandler = this.opts.onRestartInPlace ?? this.opts.onHibernated;
            // Delay slightly so the Socket.IO RPC ack flushes to server/app before closing the socket.
            setTimeout(() => {
                void exitHandler();
            }, 50);
            return { ok: true };
        } catch (error) {
            deleteHibernatedSessionSnapshot(snapshot.sessionId);
            return {
                ok: false,
                reason: error instanceof Error ? error.message : 'error',
            };
        } finally {
            this.hibernating = false;
        }
    }

    private async fire(gen: number): Promise<void> {
        if (!this.opts.eligible || this.disposed || this.hibernating || gen !== this.generation) {
            return;
        }
        const enabled = await this.opts.isEnabled().catch(() => true);
        if (this.disposed || gen !== this.generation) {
            return;
        }
        if (!enabled) {
            this.opts.onLog?.('[idleSessionHibernate] Skipped: disabled in /settings/features');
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
                `[idleSessionHibernate] Session ${snapshot.sessionId} hibernated after ${Math.round(this.delayMs / 60_000)}m idle hibernate delay; exiting process`,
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
