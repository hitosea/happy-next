import { memo, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { isTerminalWindow } from '@/desktop/desktopWindowUtils';
import { useTerminalWindowCloseRequest } from '@/desktop/useTerminalWindowCloseRequest';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { NativeMenu } from '@/components/NativeMenu';
import { softHeaderOptions, useSoftHeaderInset } from '@/components/navigation/softHeader';
import { useTerminalPopupCloseConfirm } from './useTerminalPopupCloseConfirm';
import { isDedicatedTerminalWindow } from './terminalPopupWindow';
import { t } from '@/text';
import { useTerminalWorkspace } from '@/hooks/useTerminalWorkspace';
import { TerminalNewSheets } from './TerminalNewSheets';
import { TerminalScreen } from './TerminalScreen';
import { buildTerminalTabMenuItems, TerminalTabBar } from './TerminalTabBar';
import { TerminalWindowTitleRow } from './TerminalWindowTitleRow';
import { resolveTerminalWorkspaceChrome, terminalTabKey } from './terminalTabs';

export interface TerminalWorkspaceProps {
    /**
     * The tab something asked for.
     *
     * A new object arrives for every request, including a repeat of the tab
     * already on screen — asking again has to bring it back into view, and an
     * unchanged value cannot do that.
     */
    focus?: { machineId: string; terminalId: string } | null;
}

const HEADER_LEADING_ACTION_MARGIN = Platform.OS === 'web' ? 8 : 4;

/**
 * The terminal screen: every shell on every machine, one tab each, in a strip along the top.
 *
 * The screen of its own on phones and tablets, and the content of the desktop terminal window
 * and the browser's terminal popup. What it holds and does is `useTerminalWorkspace`'s.
 */
export const TerminalWorkspace = memo(({ focus = null }: TerminalWorkspaceProps) => {
    const { theme } = useUnistyles();
    const softHeaderInset = useSoftHeaderInset();
    const dedicatedWindow = isDedicatedTerminalWindow();
    const [menuVisible, setMenuVisible] = useState(false);
    const {
        tabs,
        orderedTabs,
        mountedTabs,
        loaded,
        isBusy,
        activeTab,
        activeKey,
        labels,
        status,
        handleNew,
        handleClose,
        handleRename,
        handleSelect,
        handleReorder,
        handleDuplicate,
        sheets,
    } = useTerminalWorkspace(focus);

    // In the terminal window, closing the window closes one tab and the window
    // only goes once there is nothing left to close. Anywhere else this window
    // is the app's, not a terminal's, and none of it applies.
    useTerminalWindowCloseRequest({
        tabCount: tabs.length,
        closeTab: activeTab ? () => handleClose(activeTab) : null,
    });
    useTerminalPopupCloseConfirm(tabs.length);

    useEffect(() => {
        if (!activeTab) {
            setMenuVisible(false);
        }
    }, [activeTab]);

    const activeLabel = activeTab && activeKey
        ? labels.get(activeKey) ?? activeTab.terminal.id
        : undefined;
    const chrome = resolveTerminalWorkspaceChrome({
        dedicatedWindow,
        tabCount: orderedTabs.length,
        hasActiveTab: activeTab !== null,
        activeLabel,
        defaultTitle: t('terminalSession.title'),
    });

    const activeMenuItems = useMemo(
        () =>
            chrome.headerMoreMenuEnabled && activeTab
                ? buildTerminalTabMenuItems(activeTab, {
                      onRename: handleRename,
                      onDuplicate: handleDuplicate,
                      onClose: handleClose,
                  })
                : null,
        [activeTab, chrome.headerMoreMenuEnabled, handleClose, handleDuplicate, handleRename],
    );

    const screenOptions = useMemo(() => {
        if (dedicatedWindow) {
            return null;
        }
        // Matches DooTaskPage and SessionView: a single custom `headerRight` row with both
        // buttons always mounted so iOS 26 draws one 80pt glass capsule from frame one instead of
        // starting as a 38pt circle while loading and overflowing when terminals arrive.
        const headerRight = () => (
            <View style={styles.headerRight}>
                <Pressable
                    accessibilityLabel={t('terminalSession.newTerminal')}
                    accessibilityRole="button"
                    disabled={isBusy}
                    hitSlop={10}
                    onPress={handleNew}
                    style={[
                        styles.headerButton,
                        styles.headerLeadingButton,
                        isBusy && styles.headerButtonBusy,
                    ]}
                >
                    <Ionicons color={theme.colors.header.tint} name="add" size={26} />
                </Pressable>
                <NativeMenu
                    activation="press"
                    disabled={!activeMenuItems}
                    items={activeMenuItems ?? []}
                    onFallbackOpen={() => setMenuVisible(true)}
                    style={[styles.headerButton, !activeMenuItems && styles.headerButtonBusy]}
                >
                    <View
                        accessible
                        accessibilityLabel={t('common.more')}
                        accessibilityRole="button"
                        accessibilityState={{ disabled: !activeMenuItems }}
                        style={styles.headerButtonInner}
                    >
                        <Ionicons color={theme.colors.header.tint} name="ellipsis-horizontal" size={24} />
                    </View>
                </NativeMenu>
            </View>
        );
        return {
            ...softHeaderOptions,
            headerTitle: chrome.headerTitle ?? t('terminalSession.title'),
            headerSubtitle: chrome.headerSubtitle,
            headerSubtitleColor: chrome.headerSubtitle ? theme.colors.textSecondary : undefined,
            headerRight,
        };
    }, [
        activeMenuItems,
        chrome.headerSubtitle,
        chrome.headerTitle,
        dedicatedWindow,
        handleNew,
        isBusy,
        theme.colors.header.tint,
        theme.colors.textSecondary,
    ]);

    if (!loaded && tabs.length === 0) {
        return (
            <View style={[styles.root, { backgroundColor: theme.colors.surface }]}>
                {screenOptions ? <Stack.Screen options={screenOptions} /> : null}
                <View style={[styles.centered, { paddingTop: softHeaderInset }]}>
                    <ActivityIndicator color={theme.colors.text} />
                </View>
                <TerminalNewSheets state={sheets} />
            </View>
        );
    }

    const tabBar = (
        <TerminalTabBar
            activeKey={activeKey}
            isBusy={isBusy}
            labels={labels}
            onClose={handleClose}
            onDuplicate={handleDuplicate}
            onNew={handleNew}
            onRename={handleRename}
            onReorder={handleReorder}
            onSelect={handleSelect}
            showNewButton={chrome.showTabBarNewButton}
            tabs={orderedTabs}
        />
    );

    return (
        <View style={[styles.root, { backgroundColor: theme.colors.surface }]}>
            {screenOptions ? <Stack.Screen options={screenOptions} /> : null}
            {isTerminalWindow() ? (
                <TerminalWindowTitleRow>{tabBar}</TerminalWindowTitleRow>
            ) : chrome.showTabBar ? (
                // Padded down past the soft header rather than placed under it: the strip's own
                // surface then runs up behind the header, which reads as one bar instead of a
                // header floating over a gap.
                <View
                    style={[
                        styles.tabBarRow,
                        {
                            backgroundColor: theme.colors.surface,
                            borderBottomColor: theme.colors.divider,
                            paddingTop: softHeaderInset,
                        },
                    ]}
                >
                    {tabBar}
                </View>
            ) : null}
            {activeTab && activeKey ? (
                // Keyed by tab, so a tab keeps its screen as long as it stays mounted; the ones not
                // on screen are hidden rather than torn down, which is what keeps their scrollback.
                <View style={[styles.screens, !chrome.showTabBar && { paddingTop: softHeaderInset }]}>
                    {mountedTabs.map((tab) => {
                        const key = terminalTabKey(tab);
                        const isActive = key === activeKey;
                        return (
                            <View key={key} style={isActive ? styles.screen : styles.hiddenScreen}>
                                <TerminalScreen
                                    active={isActive}
                                    cwd={tab.terminal.cwd}
                                    machineId={tab.machineId}
                                    status={isActive ? status : undefined}
                                    terminalId={tab.terminal.id}
                                />
                            </View>
                        );
                    })}
                </View>
            ) : (
                <View style={[styles.centered, !chrome.showTabBar && { paddingTop: softHeaderInset }]}>
                    <Text style={[styles.emptyText, { color: theme.colors.text }]}>
                        {t('terminalSession.empty')}
                    </Text>
                    <Pressable onPress={handleNew} style={styles.emptyButton}>
                        <Text style={{ color: theme.colors.textLink }}>{t('terminalSession.newTerminal')}</Text>
                    </Pressable>
                </View>
            )}
            <TerminalNewSheets state={sheets} />
            {activeMenuItems ? (
                <ActionMenuModal
                    deferItemPress
                    items={activeMenuItems}
                    onClose={() => setMenuVisible(false)}
                    title={activeLabel}
                    visible={menuVisible}
                />
            ) : null}
        </View>
    );
});

const styles = StyleSheet.create({
    root: {
        flex: 1,
    },
    headerRight: {
        alignItems: 'center',
        flexDirection: 'row',
    },
    headerButton: {
        alignItems: 'center',
        height: 38,
        justifyContent: 'center',
        width: 38,
    },
    headerButtonInner: {
        alignItems: 'center',
        alignSelf: 'stretch',
        flex: 1,
        justifyContent: 'center',
    },
    headerLeadingButton: {
        marginRight: HEADER_LEADING_ACTION_MARGIN,
    },
    headerButtonBusy: {
        opacity: 0.4,
    },
    screens: {
        flex: 1,
    },
    screen: {
        flex: 1,
    },
    hiddenScreen: {
        display: 'none',
        flex: 1,
    },
    tabBarRow: {
        borderBottomWidth: StyleSheet.hairlineWidth,
    },
    centered: {
        alignItems: 'center',
        flex: 1,
        gap: 12,
        justifyContent: 'center',
        paddingHorizontal: 24,
    },
    emptyText: {
        fontSize: 14,
        opacity: 0.6,
        textAlign: 'center',
    },
    emptyButton: {
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
});
