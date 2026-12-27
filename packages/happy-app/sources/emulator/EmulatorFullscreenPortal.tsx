import type { ReactNode } from 'react';
import { View } from 'react-native';

export interface EmulatorFullscreenPortalProps {
    fullscreen: boolean;
    width: number;
    children: ReactNode;
}

/**
 * Native fallback: EmulatorPanel only renders on web/desktop, so keep a plain wrapper here.
 */
export function EmulatorFullscreenPortal({
    fullscreen,
    width,
    children,
}: EmulatorFullscreenPortalProps) {
    return (
        <View style={{ width: fullscreen ? '100%' : width, height: '100%', flexShrink: 0 }}>
            {children}
        </View>
    );
}
