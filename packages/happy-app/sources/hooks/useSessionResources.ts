import * as React from 'react';
import { useFocusEffect } from 'expo-router';
import { sync } from '@/sync/sync';
import { subscribeSessionResources, type SessionResourcesState } from '@/sync/sessionResources';

const EMPTY: SessionResourcesState = { resources: [], loading: true, partial: false };

/**
 * A session's images, files, HTML previews and agent-read images across its whole history. Each
 * time the screen gains focus the scan runs again — reading only what is new since the last visit
 * this app run — and the list grows as it goes.
 */
export function useSessionResources(sessionId: string): SessionResourcesState {
    const [state, setState] = React.useState<SessionResourcesState>(EMPTY);
    useFocusEffect(React.useCallback(() => (
        subscribeSessionResources(sessionId, sync.resourcePages, setState)
    ), [sessionId]));
    return state;
}
