/**
 * Runs `action` and returns the reasons of all promise rejections nobody handled meanwhile.
 * In production a single one of them exits the server (see `main.ts`).
 *
 * Promises returned directly by `vi.fn()` never show up here, since vitest attaches its own handlers
 * to them: reject from a plain async function instead.
 */
export async function collectUnhandledRejections(action: () => unknown): Promise<unknown[]> {
    const reasons: unknown[] = [];
    const listener = (reason: unknown) => {
        reasons.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
        await action();
        // Node reports unhandled rejections after draining microtasks, so give it a few event loop turns
        for (let i = 0; i < 3; i += 1) {
            await new Promise((resolve) => setImmediate(resolve));
        }
    } finally {
        process.off('unhandledRejection', listener);
    }
    return reasons;
}
