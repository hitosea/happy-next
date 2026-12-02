import * as React from 'react';
import { ViewStyle } from 'react-native';
import { StatusDot } from './StatusDot';
import type { SessionScopeDot as Dot } from './sessionListScope';
import { getSessionScopeDotColor } from './sessionScopeDotColor';

// The status dot of a machine or sharing view, as the old session-list tabs drew it:
// orange pulse when a session needs permission, blue pulse while one is thinking,
// static blue for an unread completion.
export const SessionScopeDot = React.memo(({ dot, size = 8, style }: { dot: Dot; size?: number; style?: ViewStyle }) => {
    if (dot === 'none') return null;
    return (
        <StatusDot
            color={getSessionScopeDotColor(dot)}
            isPulsing={dot === 'attention' || dot === 'thinking'}
            size={size}
            style={style}
        />
    );
});
