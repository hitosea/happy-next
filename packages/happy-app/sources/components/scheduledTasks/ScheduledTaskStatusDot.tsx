import * as React from 'react';
import type { ViewStyle } from 'react-native';
import { StatusDot } from '@/components/StatusDot';
import { getScheduledTaskDotColor, type ScheduledTaskDot } from '@/utils/scheduledTaskDot';

export const ScheduledTaskStatusDot = React.memo(({
    dot,
    size = 8,
    style,
}: {
    dot: ScheduledTaskDot;
    size?: number;
    style?: ViewStyle;
}) => {
    if (dot === 'none') return null;
    return (
        <StatusDot
            color={getScheduledTaskDotColor(dot)}
            isPulsing={dot === 'running'}
            size={size}
            style={style}
        />
    );
});
