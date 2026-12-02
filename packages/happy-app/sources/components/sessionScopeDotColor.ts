import type { SessionScopeDot } from './sessionListScope';

// Kept apart from sessionListScope so lightweight modules (nativeTabBadge) can use it without
// pulling in the session/machine utilities.

/** Orange for 'attention', blue for 'thinking' and 'completed' — shared by every place that draws the dot. */
export function getSessionScopeDotColor(dot: Exclude<SessionScopeDot, 'none'>): string {
    return dot === 'attention' ? '#FF9500' : '#007AFF';
}
