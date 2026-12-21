import type { ApiEphemeralActivityUpdate } from '../apiTypes';

/** How stale a live session's `activeAt` may grow before a heartbeat that changes nothing else refreshes it. */
export const ACTIVITY_TIMESTAMP_REFRESH_MS = 60_000;

/**
 * A heartbeat that only moves `activeAt` forward, by less than the refresh interval. Applying it
 * would give the session a new object every couple of seconds, re-rendering every list and screen
 * that shows it for a time nothing displays while the session is online; going offline is a change
 * of state, and carries its own time.
 */
export function isMinorActivityHeartbeat(
    session: { active: boolean; activeAt: number; thinking: boolean; hibernated?: boolean },
    update: ApiEphemeralActivityUpdate,
): boolean {
    if (update.hibernated !== undefined && update.hibernated !== Boolean(session.hibernated)) {
        return false;
    }
    return session.active === update.active
        && session.thinking === (update.thinking ?? false)
        && update.activeAt - session.activeAt < ACTIVITY_TIMESTAMP_REFRESH_MS;
}

export class ActivityUpdateAccumulator {
    private pendingUpdates = new Map<string, ApiEphemeralActivityUpdate>();
    private lastEmittedStates = new Map<string, { active: boolean; thinking: boolean; activeAt: number; hibernated?: boolean }>();
    private timeoutId: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private flushHandler: (updates: Map<string, ApiEphemeralActivityUpdate>) => void,
        private debounceDelay: number = 500
    ) {}

    addUpdate(update: ApiEphemeralActivityUpdate): void {
        const sessionId = update.id;
        const lastState = this.lastEmittedStates.get(sessionId);

        // Check if this is a critical timestamp update (more than half of disconnect timeout old)
        const timeSinceLastUpdate = lastState ? update.activeAt - lastState.activeAt : 0;
        const isCriticalTimestamp = timeSinceLastUpdate > 60000; // Half of 120 second timeout

        // Check if this is a significant state change that needs immediate emission
        const hibernatedChanged = update.hibernated !== undefined
            && lastState !== undefined
            && lastState.hibernated !== update.hibernated;
        const isSignificantChange = !lastState || 
            lastState.active !== update.active || 
            lastState.thinking !== update.thinking ||
            hibernatedChanged ||
            isCriticalTimestamp;

        if (isSignificantChange) {
            // Cancel any pending timeout
            if (this.timeoutId) {
                clearTimeout(this.timeoutId);
                this.timeoutId = null;
            }

            // Add the immediate update to pending updates
            this.pendingUpdates.set(sessionId, update);

            // Flush all pending updates together (batched)
            this.flushPendingUpdates();
        } else {
            // Accumulate for debounced emission (only timestamp updates)
            this.pendingUpdates.set(sessionId, update);

            // Only start a new timer if one isn't already running
            if (!this.timeoutId) {
                this.timeoutId = setTimeout(() => {
                    this.flushPendingUpdates();
                    this.timeoutId = null;
                }, this.debounceDelay);
            }
            // Don't reset the timer for subsequent updates - let it fire!
        }
    }

    private flushPendingUpdates(): void {
        if (this.pendingUpdates.size > 0) {
            // Create a copy of the pending updates
            const updatesToFlush = new Map(this.pendingUpdates);
            
            // Emit all updates in a single batch
            this.flushHandler(updatesToFlush);
            
            // Update last emitted states for all flushed updates
            for (const [sessionId, update] of updatesToFlush) {
                const prev = this.lastEmittedStates.get(sessionId);
                this.lastEmittedStates.set(sessionId, {
                    active: update.active,
                    thinking: update.thinking,
                    activeAt: update.activeAt,
                    hibernated: update.hibernated !== undefined ? update.hibernated : prev?.hibernated,
                });
            }
            
            // Clear pending updates
            this.pendingUpdates.clear();
        }
    }

    cancel(): void {
        if (this.timeoutId) {
            clearTimeout(this.timeoutId);
            this.timeoutId = null;
        }
        this.pendingUpdates.clear();
    }

    reset(): void {
        this.cancel();
        this.lastEmittedStates.clear();
    }

    flush(): void {
        if (this.timeoutId) {
            clearTimeout(this.timeoutId);
            this.timeoutId = null;
        }
        this.flushPendingUpdates();
    }
}