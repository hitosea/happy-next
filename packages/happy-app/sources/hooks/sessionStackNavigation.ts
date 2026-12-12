export interface StackRouteLike {
    name?: string;
    params?: Record<string, unknown>;
}

export type SessionStackNavigationPlan =
    | { type: 'noop' }
    | { type: 'pop'; count: number }
    | { type: 'push'; href: `/session/${string}` };

/**
 * Decides how an in-session jump to another session should mutate the stack:
 * - If the target session is already the active top screen -> noop.
 * - If the target session is already earlier in the stack -> pop back to it (prevents A -> B -> A -> B loops
 *   and preserves the target session's scroll/input state).
 * - Otherwise -> push the target session on top so Back / swipe-back returns to the current session.
 */
export function resolveSessionStackAction(
    routes: readonly StackRouteLike[] | undefined,
    currentIndex: number | undefined,
    targetSessionId: string,
): SessionStackNavigationPlan {
    const href = `/session/${encodeURIComponent(targetSessionId)}` as `/session/${string}`;
    if (!routes || routes.length === 0) {
        return { type: 'push', href };
    }
    const activeIndex = typeof currentIndex === 'number' && currentIndex >= 0 && currentIndex < routes.length
        ? currentIndex
        : routes.length - 1;

    for (let i = activeIndex; i >= 0; i -= 1) {
        const route = routes[i];
        const routeId = typeof route?.params?.id === 'string' ? route.params.id : null;
        if (route?.name === 'session/[id]' && routeId === targetSessionId) {
            const popCount = activeIndex - i;
            return popCount === 0 ? { type: 'noop' } : { type: 'pop', count: popCount };
        }
    }

    return { type: 'push', href };
}
