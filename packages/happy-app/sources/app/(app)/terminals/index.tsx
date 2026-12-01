import { memo, useEffect, useMemo, useRef } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { TerminalWorkspace } from '@/terminal/TerminalWorkspace';
import { isTerminalPopupWindow, listenForTerminalPopupFocus } from '@/terminal/terminalPopupWindow';

/**
 * Every shell on every machine, one tab each.
 *
 * The route takes no machine: a tab strip is a place you go and stay, and one
 * that only held a single machine's shells would have to be left to reach the
 * next. `machineId` and `terminalId` are a request to reveal one particular
 * tab, which is why they are query parameters — they pick the tab to open on,
 * they do not define the screen.
 */
export default memo(function TerminalsPage() {
    const params = useLocalSearchParams<{ machineId?: string; terminalId?: string; request?: string }>();
    const machineId = typeof params.machineId === 'string' ? params.machineId : undefined;
    const terminalId = typeof params.terminalId === 'string' ? params.terminalId : undefined;
    const request = typeof params.request === 'string' ? params.request : '';

    // `request` is part of the identity on purpose: being sent to the tab that
    // is already on screen still has to bring it back into view, and a value
    // that never changes cannot make that happen.
    const focus = useMemo(
        () => (machineId && terminalId ? { machineId, terminalId } : null),
        [machineId, terminalId, request],
    );

    // In a browser popup, the page that opened it asks for tabs over a channel instead of
    // navigating the popup, which would restart the app and every stream in it.
    const router = useRouter();
    const routerRef = useRef(router);
    routerRef.current = router;
    useEffect(() => {
        if (!isTerminalPopupWindow()) {
            return;
        }
        return listenForTerminalPopupFocus((requested) => {
            routerRef.current.setParams({ ...requested, request: String(Date.now()) });
        });
    }, []);

    return <TerminalWorkspace focus={focus} />;
});
