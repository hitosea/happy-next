import { Platform } from 'react-native';
import { useIsTablet } from '@/utils/responsive';
import { isDedicatedTerminalWindow } from '@/terminal/terminalPopupWindow';

/**
 * Whether the right mobile emulator panel is available: web and desktop only, wide enough for
 * the sidebar, and not inside a dedicated terminal popup window.
 */
export function useEmulatorPanelAvailable(): boolean {
    const isTablet = useIsTablet();
    return Platform.OS === 'web' && isTablet && !isDedicatedTerminalWindow();
}
