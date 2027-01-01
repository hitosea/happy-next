import type { AgentState, PermissionMode } from '@/api/types';

/**
 * Tools that require explicit human interaction (questions, plan review) and must never
 * be silently auto-approved — even in yolo / full-auto / bypassPermissions mode, when
 * switching into allow-all mode while requests are pending, or via parent subsession control.
 */
export const NON_AUTO_APPROVABLE_PERMISSION_TOOLS: ReadonlySet<string> = new Set([
    'AskUserQuestion',
    'ExitPlanMode',
    'exit_plan_mode',
]);

/**
 * Pure AgentState transition moving a batch of approved request IDs from `requests`
 * to `completedRequests`. Shared by BasePermissionHandler and Claude's PermissionHandler.
 */
export function markRequestsApprovedInAgentState(
    currentState: AgentState,
    approvedIds: readonly string[],
    completedAt: number,
    meta: {
        mode?: PermissionMode;
        decision?: 'approved' | 'approved_for_session';
    } = {},
): AgentState {
    const currentRequests = currentState.requests || {};
    const remainingRequests = { ...currentRequests };
    const completedRequests = { ...currentState.completedRequests };
    let changed = false;

    for (const id of approvedIds) {
        const request = remainingRequests[id];
        if (!request) continue;
        delete remainingRequests[id];
        completedRequests[id] = {
            tool: request.tool,
            createdAt: request.createdAt,
            completedAt,
            status: 'approved',
            ...(meta.decision ? { decision: meta.decision } : {}),
            ...(meta.mode ? { mode: meta.mode } : {}),
        };
        changed = true;
    }

    if (!changed) {
        return currentState;
    }
    return {
        ...currentState,
        requests: remainingRequests,
        completedRequests,
    };
}
