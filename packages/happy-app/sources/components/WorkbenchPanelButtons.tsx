import * as React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { useTerminalPanelAvailable } from '@/hooks/useOpenTerminal';
import { toggleTerminalPanel, useTerminalPanelOpen } from '@/terminal/terminalPanelState';
import { toggleEmulatorPanel, useEmulatorPanelOpen, useEmulatorRuntime } from '@/emulator/emulatorPanelState';
import { useEmulatorPanelAvailable } from '@/emulator/useEmulatorPanelAvailable';
import { RemoteDevicesIcon, TerminalDeviceIcon } from '@/emulator/EmulatorIcons';
import { useComputerRuntime } from '@/computer/computerPanelState';

type WorkbenchPanelButtonsProps = {
    variant: 'titleBar' | 'sidebar';
};

/**
 * Shared terminal and remote-devices workbench panel toggles, placed in the desktop title bar
 * (`DesktopWindowFrame`) or the browser web sidebar header (`SidebarView`). Renders nothing when
 * neither workbench panel is available (e.g. iPad / Mac Catalyst).
 */
export const WorkbenchPanelButtons = React.memo(({ variant }: WorkbenchPanelButtonsProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const terminalPanelAvailable = useTerminalPanelAvailable();
    const terminalPanelOpen = useTerminalPanelOpen();
    const emulatorPanelAvailable = useEmulatorPanelAvailable();
    const emulatorPanelOpen = useEmulatorPanelOpen();
    const emulatorConnected = useEmulatorRuntime((s) =>
        Object.values(s.sessionsByDevice).some(
            (item) => item.status === 'connected' || item.status === 'switching-quality',
        ),
    );
    const computerConnected = useComputerRuntime((s) =>
        Object.values(s.sessionsByTarget).some(
            (item) => item.status === 'connected' || item.status === 'switching-quality',
        ),
    );
    const workbenchConnected = emulatorConnected || computerConnected;

    if (!terminalPanelAvailable && !emulatorPanelAvailable) {
        return null;
    }

    const isTitleBar = variant === 'titleBar';
    const desktopNoDragProps = isTitleBar ? ({ 'data-desktop-no-drag': true } as any) : {};
    const setWebTitle = (label: string) => (element: any) => {
        if ((isTitleBar || Platform.OS === 'web') && element && typeof element === 'object') {
            element.title = label;
        }
    };

    const buttonStyle = (active: boolean) => ({ hovered, pressed }: any) => {
        if (isTitleBar) {
            return [
                styles.titleBarButton,
                (active || hovered || pressed) && styles.titleBarButtonActive,
            ];
        }
        return [
            styles.sidebarButton,
            !active && (hovered || pressed) && styles.sidebarButtonHovered,
            active && styles.sidebarButtonActive,
        ];
    };

    const buttons = (
        <>
            {terminalPanelAvailable && (
                <Pressable
                    {...desktopNoDragProps}
                    accessibilityLabel={t('terminalSession.togglePanel')}
                    accessibilityRole="button"
                    accessibilityState={{ selected: terminalPanelOpen }}
                    onPress={toggleTerminalPanel}
                    hitSlop={isTitleBar ? undefined : 6}
                    ref={setWebTitle(t('terminalSession.togglePanel'))}
                    style={buttonStyle(terminalPanelOpen)}
                >
                    <TerminalDeviceIcon size={18} color={theme.colors.header.tint} strokeWidth={1.5} />
                </Pressable>
            )}
            {emulatorPanelAvailable && (
                <Pressable
                    {...desktopNoDragProps}
                    accessibilityLabel={t('emulatorPanel.togglePanel')}
                    accessibilityRole="button"
                    accessibilityState={{ selected: emulatorPanelOpen }}
                    onPress={toggleEmulatorPanel}
                    hitSlop={isTitleBar ? undefined : 6}
                    ref={setWebTitle(t('emulatorPanel.togglePanel'))}
                    style={buttonStyle(emulatorPanelOpen)}
                >
                    <RemoteDevicesIcon size={18} color={theme.colors.header.tint} strokeWidth={1.5} />
                    {workbenchConnected && <View style={styles.connectedDot} />}
                </Pressable>
            )}
        </>
    );

    if (isTitleBar) {
        return buttons;
    }

    return <View style={styles.sidebarContainer}>{buttons}</View>;
});

const stylesheet = StyleSheet.create((theme) => ({
    sidebarContainer: {
        marginLeft: 'auto',
        alignItems: 'center',
        flexDirection: 'row',
        gap: 6,
    },
    titleBarButton: {
        width: 30,
        height: 30,
        borderRadius: 5,
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
    },
    titleBarButtonActive: {
        backgroundColor: theme.colors.surfacePressed,
    },
    sidebarButton: {
        width: 28,
        height: 28,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
    },
    sidebarButtonHovered: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.055)',
    },
    sidebarButtonActive: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.1)',
    },
    connectedDot: {
        position: 'absolute',
        top: 2,
        right: 2,
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.colors.success,
    },
}));
