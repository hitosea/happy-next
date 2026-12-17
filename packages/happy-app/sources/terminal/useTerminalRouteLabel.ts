import { useCallback } from 'react';
import { t } from '@/text';
import { getTerminalRoute, useTerminalRoutes } from './terminalRoute';
import type { TerminalTab } from './terminalTabs';

/**
 * The tooltip for something that names a terminal: the text it shows, marked
 * when the terminal is reached directly (loopback or WebRTC P2P) rather than
 * through the server.
 */
export function useTerminalRouteLabel(): (tab: TerminalTab, text: string) => string {
    const routes = useTerminalRoutes();
    return useCallback(
        (tab: TerminalTab, text: string) => {
            const route = getTerminalRoute(routes, tab.machineId, tab.terminal.id);
            if (route === 'local') {
                return `${text} (${t('terminalSession.routeLocal')})`;
            }
            if (route === 'p2p') {
                return `${text} (${t('terminalSession.routeP2p')})`;
            }
            return text;
        },
        [routes],
    );
}
