export type SessionRefreshIndicator = 'none' | 'refreshing' | 'failed';

/**
 * Resolves the composer status-pill override while a session is refreshing.
 *
 * Priority:
 * 1. `failed` wins once either the silent-refresh failure timer OR the active
 *    message-list fetch timeout (12s) has elapsed, so a stalled/retrying fetch
 *    can never pin the UI to "refreshing..." forever without a retry action.
 * 2. `refreshing` shows while a message fetch is past its 3s quiet gate, the
 *    silent-refresh phase is in its 3–12s window, or the server reported
 *    `message-syncing`.
 */
export function resolveSessionRefreshIndicator(params: {
    messagesFetching: boolean;
    refreshGateOpen: boolean;
    listRefreshTimedOut: boolean;
    silentRefreshPhase: 'idle' | 'refreshing' | 'failed';
    isServerMessageSyncing: boolean;
}): SessionRefreshIndicator {
    if (params.silentRefreshPhase === 'failed' || (params.messagesFetching && params.listRefreshTimedOut)) {
        return 'failed';
    }
    if ((params.messagesFetching && params.refreshGateOpen)
        || params.silentRefreshPhase === 'refreshing'
        || params.isServerMessageSyncing) {
        return 'refreshing';
    }
    return 'none';
}
