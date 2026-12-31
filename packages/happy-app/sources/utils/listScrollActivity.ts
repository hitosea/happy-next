/**
 * Tracks whether a long list (sessions sidebar, chat transcript) is being actively scrolled on
 * web, so background store updates that would re-render big parts of the tree can wait for the
 * gesture to settle instead of landing in the middle of a scroll frame.
 *
 * WebKit (Safari / the desktop WKWebView) paints scrolled-in tiles on the main thread, and its JS
 * engine runs our React commits noticeably slower than V8: a 20–30ms background commit that Chrome
 * absorbs between frames shows up as a hitch in Safari. Nothing here ever drops work — it only
 * shifts it to the first quiet moment, bounded by `MAX_DEFER_MS` so a continuous scroll still
 * sees fresh state.
 */

/** Quiet time after the last scroll/wheel event that counts as "settled". */
export const LIST_SCROLL_IDLE_MS = 250;
/** Upper bound on how long deferred work may wait while scrolling never stops. */
export const LIST_SCROLL_MAX_DEFER_MS = 1000;

let lastScrollAt = -Infinity;
const pending = new Map<string, { run: () => void; firstDeferredAt: number }>();
let timer: ReturnType<typeof setTimeout> | null = null;

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Call from scroll/wheel handlers of long lists. Cheap: a timestamp write. */
export function noteListScrolling(): void {
    lastScrollAt = now();
}

export function isListScrolling(at: number = now()): boolean {
    return at - lastScrollAt < LIST_SCROLL_IDLE_MS;
}

function flushDue(): void {
    timer = null;
    const at = now();
    const scrolling = isListScrolling(at);
    let nextDelay = Infinity;
    for (const [key, entry] of Array.from(pending)) {
        const waited = at - entry.firstDeferredAt;
        if (!scrolling || waited >= LIST_SCROLL_MAX_DEFER_MS) {
            pending.delete(key);
            entry.run();
        } else {
            nextDelay = Math.min(
                nextDelay,
                LIST_SCROLL_IDLE_MS - (at - lastScrollAt),
                LIST_SCROLL_MAX_DEFER_MS - waited,
            );
        }
    }
    if (pending.size > 0) schedule(Math.max(16, nextDelay));
}

function schedule(delayMs: number): void {
    if (timer != null) return;
    timer = setTimeout(flushDue, delayMs);
}

/**
 * Runs `run` right away when no list is scrolling; otherwise coalesces it under `key` (the latest
 * `run` for a key wins — callers merge their own payloads) and runs it once scrolling settles.
 */
export function runWhenListScrollIdle(key: string, run: () => void): void {
    const at = now();
    if (!isListScrolling(at)) {
        // `run` supersedes anything still queued under the key (payloads are merged by callers).
        pending.delete(key);
        run();
        return;
    }
    const existing = pending.get(key);
    pending.set(key, { run, firstDeferredAt: existing?.firstDeferredAt ?? at });
    schedule(Math.max(16, Math.min(LIST_SCROLL_IDLE_MS - (at - lastScrollAt), LIST_SCROLL_MAX_DEFER_MS)));
}

/** Drops deferred work for `key` (e.g. on logout/reset). */
export function cancelListScrollIdle(key: string): void {
    pending.delete(key);
}

/** Test helper. */
export function resetListScrollActivityForTests(): void {
    lastScrollAt = -Infinity;
    pending.clear();
    if (timer != null) clearTimeout(timer);
    timer = null;
}
