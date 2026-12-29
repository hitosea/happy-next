import { Stack } from 'expo-router';
import Constants from 'expo-constants';
import 'react-native-reanimated';
import * as React from 'react';
import { Typography } from '@/constants/Typography';
import { createHeader } from '@/components/navigation/Header';
// Opt in per screen: transparent native headers require the page's scroll view to adjust its top inset.
import { softHeaderOptions } from '@/components/navigation/softHeader';
import { floatingComposerScreenOptions } from '@/components/floatingComposer';
import { Platform, TouchableOpacity, Text } from 'react-native';
import { isRunningOnMac } from '@/utils/platform';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { SettingsHeaderRight } from '@/components/SettingsHeaderRight';
import { useUnifiedScanner } from '@/hooks/useUnifiedScanner';
import { useAuth } from '@/auth/AuthContext';
import { getDesktopPlatform } from '@/desktop/desktopWindowUtils';
import { isDedicatedTerminalWindow } from '@/terminal/terminalPopupWindow';
import { TerminalPanelDock } from '@/terminal/TerminalPanelDock';
import { EmulatorPanelDock } from '@/emulator/EmulatorPanelDock';

export const unstable_settings = {
    initialRouteName: 'index',
};

export default function RootLayout() {
    // Use custom header on Android and Mac Catalyst, native header on iOS (non-Catalyst)
    const shouldUseCustomHeader = Platform.OS === 'android' || isRunningOnMac() || Platform.OS === 'web';
    const { theme } = useUnistyles();
    const { launchScanner, enterUrlManually, isLoading: isScannerLoading } = useUnifiedScanner();
    const { isAuthenticated } = useAuth();
    const hideUnauthenticatedWindowsHeader = getDesktopPlatform() === 'windows' && !isAuthenticated;
    // The terminal window already says what it is in its tab strip, and a header
    // would only push the tabs down. On a phone the same screen is a page in the
    // app, where the header is how you get back out.
    const inTerminalWindow = isDedicatedTerminalWindow();

    const stack = (
        <Stack
            initialRouteName='index'
            screenOptions={{
                header: shouldUseCustomHeader ? createHeader : undefined,
                headerBackButtonDisplayMode: 'minimal',
                headerShadowVisible: false,
                scrollEdgeEffects: shouldUseCustomHeader ? undefined : { top: 'soft' },
                contentStyle: {
                    backgroundColor: theme.colors.surface,
                },
                headerStyle: {
                    backgroundColor: theme.colors.header.background,
                },
                headerTintColor: theme.colors.header.tint,
                headerTitleStyle: {
                    color: theme.colors.header.tint,
                    ...Typography.default('semiBold'),
                },

            }}
        >
            <Stack.Screen
                name="index"
                options={{
                    headerShown: false,
                    headerTitle: ''
                }}
            />
            <Stack.Screen
                name="inbox/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('tabs.inbox'),
                }}
            />
            <Stack.Screen
                name="dootask/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('tabs.dootask'),
                }}
            />
            <Stack.Screen
                name="github/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('tabs.github'),
                }}
            />
            <Stack.Screen
                name="scheduled-tasks/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('scheduledTasks.title'),
                }}
            />
            <Stack.Screen
                name="scheduled-tasks/[id]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('scheduledTasks.title'),
                }}
            />
            <Stack.Screen
                name="quick-commands/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('quickCommands.title'),
                }}
            />
            <Stack.Screen
                name="quick-commands/[id]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('quickCommands.title'),
                }}
            />
            <Stack.Screen
                name="project/settings"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('projectSettings.title'),
                }}
            />
            <Stack.Screen
                name="project/[module]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: '',
                }}
            />
            <Stack.Screen
                name="inbox/notifications"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('inbox.notificationHistory'),
                }}
            />
            <Stack.Screen
                name="inbox/notice/[id]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('feed.noticeDetail'),
                }}
            />
            <Stack.Screen
                name="settings/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('settings.title'),
                    headerRight: () => (
                        <SettingsHeaderRight
                            onScanPress={launchScanner}
                            onManualEntryPress={enterUrlManually}
                            isLoading={isScannerLoading}
                        />
                    ),
                }}
            />
            <Stack.Screen
                name="session/[id]"
                options={{
                    headerShown: true,
                }}
            />
            <Stack.Screen
                name="session/[id]/message/[messageId]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('common.message')
                }}
            />
            <Stack.Screen
                name="session/[id]/info"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('sessionInfo.title'),
                }}
            />
            <Stack.Screen
                name="session/[id]/resources"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('sessionResources.title'),
                }}
            />
            <Stack.Screen
                name="session/[id]/files"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('files.statusTitle'),
                }}
            />
            <Stack.Screen
                name="session/[id]/file"
                options={{
                    headerShown: true,
                    headerTitle: t('common.fileViewer'),
                }}
            />
            <Stack.Screen
                name="session/[id]/media"
                options={{
                    headerShown: false,
                    animation: 'fade',
                    presentation: 'transparentModal',
                    contentStyle: { backgroundColor: 'transparent' },
                }}
            />
            <Stack.Screen
                name="session/[id]/browser"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('browser.title'),
                }}
            />
            <Stack.Screen
                name="session/[id]/commits"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('commits.title'),
                }}
            />
            <Stack.Screen
                name="session/[id]/commit"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('commits.title'),
                }}
            />
            <Stack.Screen
                name="session/[id]/status"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('status.title'),
                }}
            />
            <Stack.Screen
                name="session/[id]/edit"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('files.editFileTitle'),
                }}
            />
            <Stack.Screen
                name="session/[id]/preview"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('tools.names.previewHtml'),
                }}
            />
            <Stack.Screen
                name="session/[id]/tool-diff"
                options={{
                    headerShown: true,
                    headerTitle: t('common.fileViewer'),
                }}
            />
            <Stack.Screen
                name="session/[id]/sharing"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('session.sharing.title'),
                }}
            />
            <Stack.Screen
                name="settings/account"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settings.account'),
                }}
            />
            <Stack.Screen
                name="settings/appearance"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settings.appearance'),
                }}
            />
            <Stack.Screen
                name="settings/language"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsLanguage.title'),
                }}
            />
            <Stack.Screen
                name="settings/features"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settings.features'),
                }}
            />
            <Stack.Screen
                name="settings/cross-machine-permissions/index"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsCrossMachine.title'),
                }}
            />
            <Stack.Screen
                name="settings/cross-machine-permissions/[id]"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsCrossMachine.sheetEditTitle'),
                }}
            />
            <Stack.Screen
                name="settings/cross-machine-permissions/test"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsCrossMachine.testMatchTitle'),
                }}
            />
            <Stack.Screen
                name="settings/notifications"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsNotifications.title'),
                }}
            />
            <Stack.Screen
                name="settings/software-update"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('desktopUpdate.title'),
                }}
            />
            <Stack.Screen
                name="settings/voice"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settings.voiceAssistant'),
                }}
            />
            <Stack.Screen
                name="settings/voice/language"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsVoice.preferredLanguage'),
                }}
            />
            <Stack.Screen
                name="settings/voice/voice"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsVoice.voiceSelectTitle'),
                }}
            />
            <Stack.Screen
                name="settings/voice/welcome-message"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settingsVoice.welcomeMessage'),
                }}
            />
            <Stack.Screen
                name="terminal/connect"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('navigation.connectTerminal'),
                }}
            />
            <Stack.Screen
                name="terminal/index"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('navigation.connectTerminal'),
                }}
            />
            <Stack.Screen
                name="restore/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: !hideUnauthenticatedWindowsHeader,
                    headerTitle: t('navigation.linkNewDevice'),
                }}
            />
            <Stack.Screen
                name="restore/manual"
                options={{
                    ...softHeaderOptions,
                    headerShown: !hideUnauthenticatedWindowsHeader,
                    headerTitle: t('navigation.restoreWithSecretKey'),
                }}
            />
            <Stack.Screen
                name="changelog"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('navigation.whatsNew'),
                }}
            />
            <Stack.Screen
                name="search"
                // iOS keeps the system header, which moves along with the other headers as pages open and
                // close: the page puts its field in the title, where the back button gives way to it, and
                // the header closes the page with its own button. Where the app draws the headers, the
                // page's own bar stands in for one
                options={shouldUseCustomHeader ? { headerShown: false } : ({ navigation }) => ({
                    ...softHeaderOptions,
                    headerShown: true,
                    // The back button of a result opened from the page
                    title: t('sessionScope.search'),
                    headerTitle: '',
                    headerBackVisible: false,
                    unstable_headerRightItems: () => [{
                        type: 'button',
                        label: t('sessionScope.close'),
                        icon: { type: 'sfSymbol', name: 'xmark' },
                        onPress: () => navigation.goBack(),
                    }],
                })}
            />
            <Stack.Screen
                name="repos/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('lab.screenTitle'),
                    headerBackTitle: t('common.back'),
                }}
            />

            <Stack.Screen
                name="repos/[owner]/[repo]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: '',
                    headerBackTitle: t('common.back'),
                }}
            />
            <Stack.Screen
                name="repos/[owner]/[repo]/issues"
                options={({ navigation }) => ({
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('github.issues'),
                    headerBackTitle: t('common.back'),
                    headerRight: () => (
                        <TouchableOpacity
                            onPress={() => navigation.navigate('repos/[owner]/[repo]/issue/new' as never)}
                            style={{ paddingHorizontal: 16 }}
                        >
                            <Text style={{ color: theme.colors.button.primary.tint, fontSize: 16 }}>
                                +
                            </Text>
                        </TouchableOpacity>
                    ),
                })}
            />
            <Stack.Screen
                name="repos/[owner]/[repo]/pulls"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('github.pullRequests'),
                    headerBackTitle: t('common.back'),
                }}
            />
            <Stack.Screen
                name="repos/[owner]/[repo]/pulls/[number]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: '',
                    headerBackTitle: t('common.back'),
                }}
            />
            <Stack.Screen
                name="repos/[owner]/[repo]/issue/[number]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: '',
                    headerBackTitle: t('common.back'),
                }}
            />
            <Stack.Screen
                name="text-selection"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('textSelection.title'),
                }}
            />
            <Stack.Screen
                name="friends/index"
                options={({ navigation }) => ({
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('navigation.friends'),
                    headerRight: () => (
                        <TouchableOpacity
                            onPress={() => navigation.navigate('friends/search' as never)}
                            style={{ paddingHorizontal: 16 }}
                        >
                            <Text style={{ color: theme.colors.button.primary.tint, fontSize: 16 }}>
                                {t('friends.addFriend')}
                            </Text>
                        </TouchableOpacity>
                    ),
                })}
            />
            <Stack.Screen
                name="friends/search"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('friends.addFriend'),
                }}
            />
            <Stack.Screen
                name="share/[token]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('session.sharing.sharedSession'),
                }}
            />
            <Stack.Screen
                name="user/[id]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: '',
                }}
            />
            <Stack.Screen
                name="dev/index"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Developer Tools',
                }}
            />

            <Stack.Screen
                name="dev/list-demo"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'List Components Demo',
                }}
            />
            <Stack.Screen
                name="dev/typography"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Typography',
                }}
            />
            <Stack.Screen
                name="dev/colors"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Colors',
                }}
            />
            <Stack.Screen
                name="dev/tools2"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Tool Views Demo',
                }}
            />
            <Stack.Screen
                name="dev/shimmer-demo"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Shimmer View Demo',
                }}
            />
            <Stack.Screen
                name="dev/multi-text-input"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Multi Text Input',
                }}
            />
            <Stack.Screen
                name="dev/toast-demo"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Toast Demo',
                }}
            />
            <Stack.Screen
                name="dev/legend-chat-header"
                options={{
                    ...softHeaderOptions,
                    ...floatingComposerScreenOptions,
                    headerTitle: 'Legend Chat Header',
                }}
            />
            <Stack.Screen
                name="dev/device-info"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Device Info',
                }}
            />
            <Stack.Screen
                name="dev/expo-constants"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Expo Constants',
                }}
            />
            <Stack.Screen
                name="dev/logs"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Logs',
                }}
            />
            <Stack.Screen
                name="dev/messages-demo"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Message Demos',
                }}
            />
            <Stack.Screen
                name="dev/inverted-list"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Inverted List Test',
                }}
            />
            <Stack.Screen
                name="dev/input-styles"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Input Styles',
                }}
            />
            <Stack.Screen
                name="dev/modal-demo"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Modal System',
                }}
            />
            <Stack.Screen
                name="dev/tests"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Unit Tests',
                }}
            />
            <Stack.Screen
                name="dev/unistyles-demo"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Unistyles Demo',
                }}
            />
            <Stack.Screen
                name="dev/qr-test"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'QR Code Test',
                }}
            />
            <Stack.Screen
                name="dev/terminal"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Terminal',
                }}
            />
            <Stack.Screen
                name="dev/terminal-harness"
                options={{
                    ...softHeaderOptions,
                    headerTitle: 'Terminal Harness',
                }}
            />
            <Stack.Screen
                name="settings/desktop-diagnostics"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('desktopDiagnostics.title'),
                }}
            />
            <Stack.Screen
                name="github-callback"
                options={{
                    ...softHeaderOptions,
                    headerTitle: '',
                }}
            />
            <Stack.Screen
                name="share-target"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('shareTarget.sheetTitle', { app: Constants.expoConfig?.name ?? 'Happy' }),
                }}
            />
            <Stack.Screen
                name="session/recent"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('sessionHistory.title'),
                }}
            />
            <Stack.Screen
                name="session/claude"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('claudeHistory.title'),
                }}
            />
            <Stack.Screen
                name="session/history"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('agentHistory.title'),
                }}
            />
            <Stack.Screen
                name="settings/connect/claude"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: 'Connect to Claude',
                    // headerStyle: {
                    //     backgroundColor: Platform.OS === 'web' ? theme.colors.header.background : '#1F1E1C',
                    // },
                    // headerTintColor: Platform.OS === 'web' ? theme.colors.header.tint : '#FFFFFF',
                    // headerTitleStyle: {
                    //     color: Platform.OS === 'web' ? theme.colors.header.tint : '#FFFFFF',
                    // },
                }}
            />
            <Stack.Screen
                name="settings/connect/dootask"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('settings.connectDootask'),
                }}
            />
            <Stack.Screen
                name="dootask/add-task"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('dootask.createTask'),
                }}
            />
            <Stack.Screen
                name="dootask/add-project"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('dootask.createProject'),
                }}
            />
            <Stack.Screen
                name="dootask/[taskId]"
                options={{
                    headerShown: true,
                    headerTitle: t('dootask.taskDetail'),
                }}
            />
            <Stack.Screen
                name="dootask/chat/[dialogId]"
                options={{
                    headerShown: true,
                    headerTitle: t('dootask.chatTitle'),
                }}
            />
            <Stack.Screen
                name="new/pick/machine"
                options={{
                    ...softHeaderOptions,
                    headerTitle: '',
                }}
            />
            <Stack.Screen
                name="new/pick/path"
                options={{
                    ...softHeaderOptions,
                    headerTitle: '',
                }}
            />
            <Stack.Screen
                name="new/settings/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('sessionMcp.title'),
                }}
            />
            <Stack.Screen
                name="new/settings/add"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('sessionMcp.addMcp'),
                }}
            />
            <Stack.Screen
                name="new/index"
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('newSession.title'),
                }}
            />
            <Stack.Screen
                name="machine/[id]/repo/[repoId]"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: t('repoEdit.title'),
                }}
            />
            <Stack.Screen
                name="machine/[id]/repo/script-editor"
                options={{
                    ...softHeaderOptions,
                    headerShown: true,
                    headerTitle: '',
                }}
            />
            <Stack.Screen
                name="scanner"
                options={{
                    headerShown: false,
                    presentation: 'fullScreenModal',
                    animation: 'fade_from_bottom',
                }}
            />
            {/* Every machine's shells, one tab each. `/terminal` is a different
                feature — pairing a device — so this lives under the plural. */}
            <Stack.Screen
                name="terminals/index"
                options={{
                    ...softHeaderOptions,
                    headerShown: !inTerminalWindow,
                    headerTitle: t('terminalSession.title'),
                }}
            />
        </Stack>
    );

    // On the web and the desktop the pages share their column with the terminal panel. Decided
    // by platform alone, so resizing a window never rebuilds the stack around the pages.
    if (Platform.OS !== 'web') {
        return stack;
    }
    return (
        <EmulatorPanelDock>
            <TerminalPanelDock>{stack}</TerminalPanelDock>
        </EmulatorPanelDock>
    );
}
