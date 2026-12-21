import * as React from 'react';
import { NavigationContext } from '@react-navigation/native';
import { useRouter } from 'expo-router';
import {
    resolveSessionStackAction,
    type SessionStackNavigationPlan,
    type StackRouteLike,
} from './sessionStackNavigation';

export {
    resolveSessionStackAction,
    type SessionStackNavigationPlan,
    type StackRouteLike,
};

// Stable across renders: lists hand it (or callbacks built on it) to every row, and a new
// function each render re-rendered all of them.
// Used for top-level session switching (session list, sidebar, command palette, floating player)
// where replacing the active session prevents unbounded stack growth.
export function useNavigateToSession() {
    const router = useRouter();
    return React.useCallback((sessionId: string) => {
        router.navigate(`/session/${encodeURIComponent(sessionId)}`, {
            dangerouslySingular(name, params) {
                return 'session'
            },
        });
    }, [router]);
}

/**
 * Used for drilling into another session from inside an active session (cross-session message chips,
 * subsession callback chips, fork dividers, subsession tool cards, and session info parent/child links).
 * Pushes onto the navigation stack so Back returns to the originating session, and pops back instead of
 * pushing duplicates when the target session is already earlier in the stack.
 */
export function usePushToSession() {
    const router = useRouter();
    const navigation = React.useContext(NavigationContext);
    return React.useCallback((sessionId: string) => {
        const state = navigation?.getState?.();
        const plan = state?.type === 'stack'
            ? resolveSessionStackAction(state.routes as readonly StackRouteLike[], state.index, sessionId)
            : { type: 'push' as const, href: `/session/${encodeURIComponent(sessionId)}` as `/session/${string}` };

        if (plan.type === 'noop') {
            return;
        }
        if (plan.type === 'pop') {
            router.dismiss(plan.count);
            return;
        }
        router.push(plan.href);
    }, [router, navigation]);
}
