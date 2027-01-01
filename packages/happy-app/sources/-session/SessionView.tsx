import { AgentContentView } from '@/components/AgentContentView';
import { layout } from '@/components/layout';
import { AgentInput } from '@/components/AgentInput';
import { AskUserQuestionDock } from '@/components/AskUserQuestionPanel';
import { usePendingAskUserQuestion } from '@/hooks/usePendingAskUserQuestion';
import { SessionAgentCircleIcon } from '@/components/SessionAvatar';
import { MultiTextInputHandle } from '@/components/MultiTextInput';
import { getSuggestions } from '@/components/autocomplete/suggestions';
import { ChatHeaderTitle } from '@/components/ChatHeaderTitle';
import { HeaderBackButton } from '@/components/navigation/Header';
import { ChatList, type ForkMessageRequest } from '@/components/ChatList';
import { SessionFindBar } from '@/components/SessionFindBar';
import { useSessionFind } from '@/hooks/useSessionFind';
import { SessionImageGalleryProvider } from '@/components/SessionImageGalleryProvider';
import { ConversationMinimap, type ConversationMinimapEdgeTouch, type ConversationMinimapItem } from '@/components/ConversationMinimap';
import type { MessageJumpTarget, MinimapMessage } from '@/sync/typesMessage';
import { subscribeSessionMessageJump, takeSessionMessageJump } from '@/sync/sessionMessageJump';
import { Deferred } from '@/components/Deferred';
import { DuplicateSheet } from '@/components/DuplicateSheet';
import { SideQuestionSheet } from '@/components/SideQuestionSheet';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { NativeMenu } from '@/components/NativeMenu';
import { hapticsLight } from '@/components/haptics';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { EmptyMessages } from '@/components/EmptyMessages';
import { PendingQueuePanel } from '@/components/PendingQueuePanel';
import { BackgroundTasksDropdown } from '@/components/BackgroundTasksPanel';
import { useSessionBackgroundTasks } from '@/hooks/useSessionBackgroundTasks';
import { ScheduleMessageSheet } from '@/components/ScheduleMessageSheet';
import { showToast } from '@/components/Toast';
import { subscribeScheduleAtLimit } from '@/sync/usageLimitNotice';
import { toggleVoiceFloatingExpanded } from '@/components/VoiceFloatingPlayer';
import { useDraft } from '@/hooks/useDraft';
import { useProjectDisplayName } from '@/hooks/useProjectDisplayName';
import { WORKTREE_PATH_PATTERN } from '@/utils/projectLabels';
import { useChatHeaderMenu } from '@/hooks/useChatHeaderMenu';
import { DEFAULT_ALLOWED_TYPES, useImagePicker } from '@/hooks/useImagePicker';
import { useFileAttachments } from '@/hooks/useFileAttachments';
import { useSharedContentIntake } from '@/hooks/useSharedContentIntake';
import type { ShareTarget } from '@/share/sharedContent';
import { useWebFileDrop } from '@/hooks/useWebFileDrop';
import { Modal } from '@/modal';
import { voiceHooks } from '@/realtime/hooks/voiceHooks';
import { startRealtimeSession, stopRealtimeSession } from '@/realtime/RealtimeSession';
import { sessionAbort, sessionSetSubsessionAutoCallback, sessionUpdateSummary, machineGetClaudeSessionUserMessages, machineDuplicateClaudeSession, machineForkClaudeSession, machineSpawnNewSession, machineGetGeminiSessionUserMessages, machineDuplicateGeminiSession, machineForkGeminiSession, machineGetCodexSessionUserMessages, machineDuplicateCodexSession, machineForkCodexSession, machineResolveClaudeForkTarget, machineResolveGeminiForkTarget, machineResolveCodexForkTarget, machineGetClaudeSessionUserMessage, machineGetGeminiSessionUserMessage, machineGetCodexSessionUserMessage, machineGetQoderSessionUserMessages, machineGetQoderSessionUserMessage, machineResolveQoderForkTarget, machineDuplicateQoderSession, machineForkQoderSession, machineGetAntigravitySessionUserMessages, machineGetAntigravitySessionUserMessage, machineResolveAntigravityForkTarget, machineDuplicateAntigravitySession, machineForkAntigravitySession, machineGetDeepSeekSessionUserMessages, machineGetDeepSeekSessionUserMessage, machineResolveDeepSeekForkTarget, machineForkDeepSeekSession, type UserMessageWithUuid, type UserMessagePage, type ResolvedForkTarget } from '@/sync/ops';
import { storage, useIsDataReady, useRealtimeStatus, useSessionMessages, useSessionMessagesFetching, useSessionPendingMessages, useSessionCanSteer, useSessionSideQuestionCapability, useSessionUsage, useSetting } from '@/sync/storage';
import { useMachine, useRememberedModelMode, useSession } from '@/sync/storage';
import { agentChoiceOf, agentDisplayName, type AgentType } from '@/utils/agentChoice';
import { getCompactBlockReason } from '@/utils/compactCommandGate';
import {
    executeClientSlashCommand,
    reconcileSkillBypassOnTextChange,
    updateSkillBypassOnSuggestionSelect,
    type SelectedSlashSkillBypass,
} from '@/utils/clientSlashCommands';
import { buildClientSlashCommandStrings } from '@/utils/clientSlashCommandStrings';
import { computeContextDiagnostics } from '@/utils/contextDiagnostics';
import { ContextDiagnosticsSheet } from '@/components/ContextDiagnosticsSheet';
import { QuickCommandsSheet } from '@/components/QuickCommandsSheet';
import { resolveSessionRepoKeys, type QuickCommand } from '@/utils/quickCommands';
import { promptRenameSession } from '@/utils/sessionRename';
import type { ActiveSuggestionItem } from '@/components/autocomplete/useActiveSuggestions';
import { isUsageSlashCommandInput, resolveSessionUsageProvider } from '@/utils/usageCommandGate';
import { AccountQuotaSheet, openSessionUsageCommand } from '@/components/usage/AccountQuotaModal';
import { evaluateSideQuestionInput, parseSideQuestionCommand } from '@/utils/sideQuestionCommand';
import { useInputHistory } from '@/hooks/useInputHistory';
import { rememberSentSuggestions } from '@/sync/recentSuggestions';
import { useAgentModels } from '@/hooks/useAgentModels';
import { Session } from '@/sync/storageTypes';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { tracking, trackMessageSent } from '@/track';
import { handleFilePasteEvent } from '@/utils/filePaste';
import { splitComposerFiles } from '@/utils/fileDrop';
import { isRunningOnMac } from '@/utils/platform';
import { softHeaderOptions } from '@/components/navigation/softHeader';
import { floatingComposerAvailable, floatingComposerScreenOptions } from '@/components/floatingComposer';
import { useSharedValue } from 'react-native-reanimated';

// iOS 26+ with Liquid Glass: the composer floats over the conversation as glass, and the list
// scrolls on under it behind the soft bottom scroll edge effect.
import { useDeviceType, useIsLandscape, useIsTablet } from '@/utils/responsive';
import { generateCopyTitle, getSessionAvatarId, getSessionName, useSessionStatus, copySessionMetadata, copySessionModeSettings } from '@/utils/sessionUtils';
import { resolveSessionRefreshIndicator } from '@/utils/sessionRefreshStatus';
import { buildAppendSystemPrompt } from '@/sync/prompt/systemPrompt';
import { resolveResumeMcpServers } from '@/sync/mcp/sessionMcp';
import { canEditSession, canForkSession, isSessionArchived } from '@/utils/sessionLifecycle';
import { ArchivedSessionBanner } from '@/components/ArchivedSessionBanner';
import { sendFailureKey } from '@/utils/sendFailure';
import { getNativeHeaderTitleWidth } from '@/utils/nativeHeaderTitleWidth';
import { getSessionCliUpgrade } from '@/utils/cliUpdate';
import { log } from '@/log';
import { Ionicons } from '@expo/vector-icons';
import { useHeaderHeight as useNavigationHeaderHeight } from '@react-navigation/elements';
import { useFocusEffect, useIsFocused, useNavigation, useNavigationState } from '@react-navigation/native';
import { Stack, useRouter } from 'expo-router';
import * as React from 'react';
import { useMemo } from 'react';
import { ActivityIndicator, Keyboard, Platform, Pressable, Text, useWindowDimensions, View, type GestureResponderEvent } from 'react-native';
import { buildModelMode, parseModelMode, type ModelMode, type UsageProvider } from 'happy-wire';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useUnistyles } from 'react-native-unistyles';

const SILENT_REFRESH_INDICATOR_DELAY_MS = 3000;
const SILENT_REFRESH_FAILED_TIMEOUT_MS = 12000;

// Gap between the leading header-right action (orchestrator / new-session) and the avatar.
// Web (custom header) gets a roomier gap; native apps stay at the 4px baseline that
// `getNativeHeaderTitleWidth` assumes. Any value above 4 is compensated out of the iOS title
// width below, otherwise the system shifts the centered title to avoid the wider buttons.
const HEADER_LEADING_ACTION_MARGIN = Platform.OS === 'web' ? 8 : 4;

function shouldHideSessionHeaderForCompactLayout(shouldUseCompactLandscapeSessionLayout: boolean) {
    return shouldUseCompactLandscapeSessionLayout && Platform.OS !== 'web';
}

export const SessionView = React.memo((props: { id: string }) => {
    const sessionId = props.id;
    const router = useRouter();
    const navigation = useNavigation();
    const session = useSession(sessionId);
    // The machine's daemon runs a newer CLI than this session: the header's right button becomes an
    // upgrade icon that opens the session info page, where the session can restart on it
    const machine = useMachine(session?.metadata?.machineId ?? '');
    const headerCliUpgrade = getSessionCliUpgrade(session, machine);
    const isDataReady = useIsDataReady();
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const isLandscape = useIsLandscape();
    const deviceType = useDeviceType();
    const isIpad = Platform.OS === 'ios' && Platform.isPad;
    const shouldUseCompactLandscapeSessionLayout = isLandscape && !isIpad && deviceType === 'phone';
    const shouldHideHeader = shouldHideSessionHeaderForCompactLayout(shouldUseCompactLandscapeSessionLayout);
    const headerHeight = useNavigationHeaderHeight();
    const shouldUseTransparentNativeHeader = Platform.OS === 'ios' && !isRunningOnMac() && !shouldHideHeader;
    const isTablet = useIsTablet();
    // On iOS the conversation runs under the transparent header; voice controls live in the global floating widget.
    const headerInset = shouldUseTransparentNativeHeader ? headerHeight : 0;
    const listUnderHeader = shouldUseTransparentNativeHeader;
    const { width: screenWidth } = useWindowDimensions();

    // Start a new session, carrying over the current session's machine and path
    const handleNewSession = React.useCallback(() => {
        const params = new URLSearchParams();
        const machineId = session?.metadata?.machineId;
        const path = session?.metadata?.path;
        if (machineId) params.set('machineId', machineId);
        if (path) params.set('path', path);
        const query = params.toString();
        router.push(query ? `/new?${query}` : '/new');
    }, [router, session?.metadata?.machineId, session?.metadata?.path]);

    const handleBackPress = React.useCallback(() => {
        if (navigation.canGoBack()) {
            router.back();
        } else {
            router.replace('/');
        }
    }, [navigation, router]);

    // Subscribe to navigator stack state so a phone session opened at the root of the stack
    // (canGoBack === false) still exposes a fallback back button to return to the session list.
    const canGoBack = useNavigationState(() => navigation.canGoBack());
    const showFallbackBackButton = Platform.OS === 'web' || (!canGoBack && !isTablet);

    const parentSessionId = session?.parentSessionId ?? session?.metadata?.subsession?.parentSessionId ?? null;
    const parentSession = useSession(parentSessionId ?? '');
    const parentSessionName = React.useMemo(
        () => (parentSession ? getSessionName(parentSession) : null),
        [parentSession],
    );
    const isArchivedSession = !!session && isSessionArchived(session);
    const hasSubsessionLinkControl = !!session && !session.accessLevel && !!parentSessionId && !isArchivedSession;
    const subsessionAutoCallback = session?.metadata?.subsession?.autoCallback !== false;
    const [togglingSubsessionAutoCallback, setTogglingSubsessionAutoCallback] = React.useState(false);

    const handleSubsessionLinkPress = React.useCallback(async () => {
        if (!hasSubsessionLinkControl || togglingSubsessionAutoCallback) return;
        hapticsLight();
        const currentlyEnabled = subsessionAutoCallback;
        const confirmed = await Modal.confirm(
            currentlyEnabled
                ? t('subsession.autoCallbackEnabledTitle')
                : t('subsession.autoCallbackDisabledTitle'),
            currentlyEnabled
                ? (parentSessionName
                    ? t('subsession.autoCallbackEnabledMessage', { parent: parentSessionName })
                    : t('subsession.autoCallbackEnabledMessageGeneric'))
                : (parentSessionName
                    ? t('subsession.autoCallbackDisabledMessage', { parent: parentSessionName })
                    : t('subsession.autoCallbackDisabledMessageGeneric')),
            {
                cancelText: t('common.cancel'),
                confirmText: currentlyEnabled
                    ? t('subsession.disconnectAutoCallback')
                    : t('subsession.reconnectAutoCallback'),
                destructive: currentlyEnabled,
            },
        );
        if (!confirmed) return;

        const nextEnabled = !currentlyEnabled;
        setTogglingSubsessionAutoCallback(true);
        try {
            await sessionSetSubsessionAutoCallback(sessionId, nextEnabled);
            showToast(
                nextEnabled
                    ? t('subsession.autoCallbackEnabledToast')
                    : t('subsession.autoCallbackDisabledToast'),
            );
        } catch {
            Modal.alert(t('common.error'), t('subsession.autoCallbackUpdateFailed'));
        } finally {
            setTogglingSubsessionAutoCallback(false);
        }
    }, [hasSubsessionLinkControl, togglingSubsessionAutoCallback, subsessionAutoCallback, parentSessionName, sessionId]);

    const baseHeaderTitleWidth = getNativeHeaderTitleWidth({
        screenWidth: Math.min(screenWidth, layout.headerMaxWidth),
        leftActionCount: Platform.OS === 'web' ? 1 : undefined,
        rightActionCount: hasSubsessionLinkControl ? 3 : 2,
    });
    // iOS uses the system header: UIKit shifts the fixed-width title to avoid overlapping the
    // header-right buttons, which breaks centering when the leading action gap grows past the
    // 4px baseline assumed by getNativeHeaderTitleWidth. Trim the extra gap symmetrically (×2)
    // so the title stays geometrically centered.
    const headerTitleWidth = Platform.OS === 'ios' && baseHeaderTitleWidth !== undefined
        ? baseHeaderTitleWidth - Math.max(0, HEADER_LEADING_ACTION_MARGIN - 4) * 2
        : baseHeaderTitleWidth;

    // Narrow phones left-align the header title; tablets, web and Mac stay centered.
    const isNarrowPhone = Platform.OS !== 'web' && !isRunningOnMac() && !isTablet;
    // iOS native header splits a controllable subsession's header-right into 1 + 2 Liquid Glass pills
    // (standalone link circle + original "+" & avatar capsule).
    const useIosSplitHeaderRight = Platform.OS === 'ios' && !isRunningOnMac() && hasSubsessionLinkControl;
    // iOS centers the titleView regardless of alignment options, so give it the full available
    // width and left-align the text inside it. Reserve room on the right so a long title keeps
    // clear of the header-right buttons.
    const leftAlignTitleWidth = Math.max(
        120,
        Math.min(screenWidth, layout.headerMaxWidth) - (useIosSplitHeaderRight ? 248 : hasSubsessionLinkControl ? 236 : 192),
    );

    // Track if we've confirmed the session doesn't exist after data loads
    const [sessionNotFound, setSessionNotFound] = React.useState(false);

    // When session appears, reset the not found state
    React.useEffect(() => {
        if (session) {
            setSessionNotFound(false);
        }
    }, [session]);

    // When session doesn't exist, refresh sessions and check again
    React.useEffect(() => {
        if (!isDataReady || session || sessionNotFound) {
            return;
        }

        let cancelled = false;

        // Refresh sessions and then check if session exists
        sync.refreshSessions()
            .then(() => {
                if (cancelled) return;
                // After refresh, check if session exists in storage (owned or shared)
                if (!storage.getState().sessions[sessionId] && !storage.getState().sharedSessions[sessionId]) {
                    setSessionNotFound(true);
                }
            })
            .catch(() => {
                // On error, mark as not found to avoid infinite loading
                if (!cancelled) {
                    setSessionNotFound(true);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [isDataReady, session, sessionId, sessionNotFound]);

    // Compute header props based on session state. Keyed on what the header shows rather than on
    // the session object, which every streamed message replaces: the header options below follow
    // these, and new options re-render the whole stack navigator.
    const headerTitle = !isDataReady
        ? ''
        : session
            ? getSessionName(session)
            : (sessionNotFound ? t('errors.sessionDeleted') : '');
    // The machine's name, project's name as shown everywhere — its custom name if it has one — with its worktree.
    const headerMachineName = machine?.metadata?.displayName || machine?.metadata?.host || session?.metadata?.host;
    const headerProjectName = useProjectDisplayName(session?.metadata?.machineId, session?.metadata?.path, {
        worktreeBasePath: session?.metadata?.worktreeBasePath,
        homeDir: session?.metadata?.homeDir,
    });
    const headerWorktree = session?.metadata?.path?.match(WORKTREE_PATH_PATTERN)?.[2];
    const headerSubtitle = isDataReady && session?.metadata?.path
        ? [headerMachineName, headerProjectName, headerWorktree && `${t('sessionInfo.worktree.title')} ${headerWorktree}`].filter(Boolean).join(' · ')
        : undefined;
    const headerAvatarId = isDataReady && session ? getSessionAvatarId(session) : undefined;
    const headerConnected = isDataReady && session?.presence === 'online';
    const hasHeaderSession = isDataReady && !!session;
    const handleAvatarPress = React.useCallback(() => {
        router.push(`/session/${sessionId}/info`);
    }, [router, sessionId]);
    const headerProps = useMemo(() => ({
        title: headerTitle,
        subtitle: headerSubtitle,
        avatarId: headerAvatarId,
        onAvatarPress: hasHeaderSession ? handleAvatarPress : undefined,
        isConnected: headerConnected,
    }), [headerTitle, headerSubtitle, headerAvatarId, hasHeaderSession, handleAvatarPress, headerConnected]);

    const hasSession = !!session;
    const isSharedSession = !!session?.accessLevel;
    const canEditHeaderSession = !!session && (!session.accessLevel || session.accessLevel === 'edit') && !isArchivedSession;
    const isHeaderTurnRunning = Boolean(
        session && (
            session.thinking
            || (session.agentState?.requests && Object.keys(session.agentState.requests).length > 0)
        )
    );
    const {
        tasks: backgroundTasks,
        cancelTask: cancelBackgroundTask,
    } = useSessionBackgroundTasks(sessionId);
    const hasIdleBackgroundTasks = !isHeaderTurnRunning && backgroundTasks.length > 0;
    const [backgroundTasksOpen, setBackgroundTasksOpen] = React.useState(false);

    React.useEffect(() => {
        setBackgroundTasksOpen(false);
    }, [sessionId]);

    React.useEffect(() => {
        if (!hasIdleBackgroundTasks && backgroundTasksOpen) {
            setBackgroundTasksOpen(false);
        }
    }, [hasIdleBackgroundTasks, backgroundTasksOpen]);

    const handleToggleBackgroundTasks = React.useCallback(() => {
        hapticsLight();
        setBackgroundTasksOpen((prev) => !prev);
    }, []);
    const handleCloseBackgroundTasks = React.useCallback(() => {
        setBackgroundTasksOpen(false);
    }, []);
    const handleCancelBackgroundTask = React.useCallback(async (runId: string) => {
        try {
            await cancelBackgroundTask(runId);
        } catch (error) {
            Modal.alert(
                t('common.error'),
                error instanceof Error ? error.message : t('status.operationFailed'),
            );
        }
    }, [cancelBackgroundTask]);

    // The + opens /new pre-filled with this session's machine and path, which only works on a
    // machine of my own — a session shared with me points at the owner's.
    const headerNewSession = isSharedSession ? undefined : handleNewSession;
    const openFindRef = React.useRef<(() => void) | null>(null);
    const handleRegisterOpenFind = React.useCallback((fn: (() => void) | null) => {
        openFindRef.current = fn;
    }, []);
    const handleFindInSessionMenu = React.useCallback(() => {
        openFindRef.current?.();
    }, []);
    const { items: headerMenu, archiveMenu: headerArchiveMenu } = useChatHeaderMenu(session, {
        onDetails: headerProps.onAvatarPress,
        onFindInSession: Platform.OS === 'web' && hasSession ? handleFindInSessionMenu : undefined,
        onNewSessionHere: headerNewSession,
        cliUpgrade: headerCliUpgrade,
        subsessionAutoCallback: hasSubsessionLinkControl ? subsessionAutoCallback : null,
        onToggleSubsessionAutoCallback: hasSubsessionLinkControl ? handleSubsessionLinkPress : undefined,
    });
    const [headerMenuVisible, setHeaderMenuVisible] = React.useState(false);
    const openHeaderMenu = React.useCallback(() => {
        hapticsLight();
        setHeaderMenuVisible(true);
    }, []);
    const closeHeaderMenu = React.useCallback(() => setHeaderMenuVisible(false), []);
    // Stack.Screen hands new options to the navigator, which re-renders the whole stack and its
    // headers, so they are rebuilt only when something they show changes.
    // `theme` from useUnistyles is a fresh proxy on every render, so the memo keys on the colors it reads.
    const headerSubtitleColor = theme.colors.textSecondary;
    const headerTintColor = theme.colors.header.tint;
    const screenOptions = useMemo(() => ({
        headerShown: !shouldHideHeader,
        ...(shouldUseTransparentNativeHeader ? softHeaderOptions : {}),
        ...(shouldUseTransparentNativeHeader ? floatingComposerScreenOptions : {}),
        headerTitleAlign: (isNarrowPhone ? 'left' : 'center') as 'left' | 'center',
        // The soft scroll-edge effect needs plain strings: a custom title view makes
        // UIKit drop both the effect and the subtitle (iOS centers the title regardless).
        headerTitle: shouldUseTransparentNativeHeader ? headerProps.title : () => (
            <ChatHeaderTitle
                title={headerProps.title}
                subtitle={headerProps.subtitle}
                align={isNarrowPhone ? 'left' : 'center'}
                width={isNarrowPhone ? (Platform.OS === 'ios' ? leftAlignTitleWidth : undefined) : headerTitleWidth}
            />
        ),
        headerSubtitle: shouldUseTransparentNativeHeader ? headerProps.subtitle : undefined,
        headerSubtitleColor: shouldUseTransparentNativeHeader ? headerSubtitleColor : undefined,
        headerLeft: showFallbackBackButton ? () => (
            <HeaderBackButton
                tintColor={headerTintColor}
                onPress={handleBackPress}
            />
        ) : undefined,
        headerRight: hasSession && !useIosSplitHeaderRight ? () => (
            <ChatHeaderRight
                sessionId={sessionId}
                flavor={session.metadata?.flavor}
                avatarId={headerProps.avatarId}
                isConnected={headerProps.isConnected}
                onAvatarPress={headerProps.onAvatarPress}
                cliUpgrade={headerCliUpgrade}
                onNewSession={headerNewSession}
                backgroundTasksLoading={hasIdleBackgroundTasks}
                onBackgroundTasksPress={handleToggleBackgroundTasks}
                subsessionAutoCallback={hasSubsessionLinkControl ? subsessionAutoCallback : null}
                subsessionAutoCallbackLoading={togglingSubsessionAutoCallback}
                onSubsessionLinkPress={hasSubsessionLinkControl ? handleSubsessionLinkPress : undefined}
                menu={headerMenu}
                onOpenMenu={openHeaderMenu}
            />
        ) : undefined,
        // On iOS, separate the subsession link toggle into its own circular glass pill to the left
        // of the original 2-button capsule (`1 + 2`). `index: 1` places the fixed space between the
        // two reversed custom right items in RNSScreenStackHeaderConfig.
        unstable_headerRightItems: hasSession && useIosSplitHeaderRight ? () => [
            {
                type: 'custom' as const,
                element: (
                    <SubsessionLinkHeaderButton
                        autoCallback={subsessionAutoCallback}
                        loading={togglingSubsessionAutoCallback}
                        onPress={handleSubsessionLinkPress}
                        menu={headerMenu}
                        onOpenMenu={openHeaderMenu}
                    />
                ),
            },
            {
                type: 'spacing' as const,
                spacing: 8,
                ...({ index: 1 } as Record<string, number>),
            },
            {
                type: 'custom' as const,
                element: (
                    <ChatHeaderRight
                        sessionId={sessionId}
                        flavor={session.metadata?.flavor}
                        avatarId={headerProps.avatarId}
                        isConnected={headerProps.isConnected}
                        onAvatarPress={headerProps.onAvatarPress}
                        cliUpgrade={headerCliUpgrade}
                        onNewSession={headerNewSession}
                        backgroundTasksLoading={hasIdleBackgroundTasks}
                        onBackgroundTasksPress={handleToggleBackgroundTasks}
                        subsessionAutoCallback={null}
                        menu={headerMenu}
                        onOpenMenu={openHeaderMenu}
                    />
                ),
            },
        ] : undefined,
    }), [
        shouldHideHeader, shouldUseTransparentNativeHeader, isNarrowPhone, useIosSplitHeaderRight, headerProps, leftAlignTitleWidth,
        headerTitleWidth, headerSubtitleColor, headerTintColor, showFallbackBackButton, handleBackPress, hasSession,
        headerNewSession, hasIdleBackgroundTasks, handleToggleBackgroundTasks, headerCliUpgrade, hasSubsessionLinkControl, subsessionAutoCallback,
        togglingSubsessionAutoCallback, handleSubsessionLinkPress, headerMenu, openHeaderMenu,
    ]);

    return (
        <>
            {/* Status bar shadow for landscape mode */}
            {shouldUseCompactLandscapeSessionLayout && (
                <View style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    height: safeArea.top,
                    backgroundColor: theme.colors.surface,
                    zIndex: 1000,
                    shadowColor: theme.colors.shadow.color,
                    shadowOffset: {
                        width: 0,
                        height: 2,
                    },
                    shadowOpacity: theme.colors.shadow.opacity,
                    shadowRadius: 3,
                    elevation: 5,
                }} />
            )}

            {/* Native header config — iOS uses system header, Android/Web go through createHeader */}
            <Stack.Screen options={screenOptions} />
            {headerArchiveMenu}
            {headerMenu && (
                <ActionMenuModal
                    visible={headerMenuVisible}
                    items={headerMenu}
                    onClose={closeHeaderMenu}
                />
            )}

            {/* Content based on state */}
            <View style={{ flex: 1 }}>
                {!isDataReady ? (
                    // Loading state - initial data not ready
                    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : !session && !sessionNotFound ? (
                    // Loading state - waiting for session data to arrive
                    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : !session && sessionNotFound ? (
                    // Deleted state - confirmed session doesn't exist
                    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                        <Ionicons name="trash-outline" size={48} color={theme.colors.textSecondary} />
                        <Text style={{ color: theme.colors.text, fontSize: 20, marginTop: 16, fontWeight: '600' }}>{t('errors.sessionDeleted')}</Text>
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 15, marginTop: 8, textAlign: 'center', paddingHorizontal: 32 }}>{t('errors.sessionDeletedDescription')}</Text>
                    </View>
                ) : session ? (
                    // Normal session view
                    <SessionViewLoaded key={sessionId} sessionId={sessionId} session={session} headerInset={headerInset} listUnderHeader={listUnderHeader} onRegisterOpenFind={handleRegisterOpenFind} />
                ) : null}
                <BackgroundTasksDropdown
                    visible={backgroundTasksOpen && hasIdleBackgroundTasks}
                    topOffset={headerInset + 8}
                    tasks={backgroundTasks}
                    glass={shouldUseTransparentNativeHeader || Platform.OS === 'web'}
                    onClose={handleCloseBackgroundTasks}
                    onCancelTask={canEditHeaderSession ? handleCancelBackgroundTask : undefined}
                />
            </View>
        </>
    );
});


/**
 * `headerInset` is the height of a header drawn over this view (the transparent iOS header), zero
 * otherwise; `listUnderHeader` says whether the conversation starts under it or below a fixed row.
 */
function SessionViewLoaded({ sessionId, session, headerInset, listUnderHeader, onRegisterOpenFind }: { sessionId: string, session: Session, headerInset: number, listUnderHeader: boolean, onRegisterOpenFind?: (fn: (() => void) | null) => void }) {
    const { theme } = useUnistyles();
    // iOS (not Catalyst) and Android use the safe-area chat layout: the composer rides the keyboard
    // (a margin above the home indicator on iOS), and the list lifts its content natively to follow.
    const useNativeChatLayout = (Platform.OS === 'ios' && !isRunningOnMac()) || Platform.OS === 'android';
    const useFloatingComposer = useNativeChatLayout && floatingComposerAvailable;
    // Written by AgentContentView as the floating composer lays out, read by the list on the UI thread.
    const composerHeight = useSharedValue(0);
    const router = useRouter();
    const safeArea = useSafeAreaInsets();
    const isFocused = useIsFocused();
    const isLandscape = useIsLandscape();
    const deviceType = useDeviceType();
    const isIpad = Platform.OS === 'ios' && Platform.isPad;
    const shouldUseCompactLandscapeSessionLayout = isLandscape && !isIpad && deviceType === 'phone';
    const [message, setMessage] = React.useState('');
    // Read by callbacks handed to the message list, which would otherwise change on every keystroke.
    const messageRef = React.useRef(message);
    messageRef.current = message;
    const { inputHistory, rememberSentInput } = useInputHistory();
    const realtimeStatus = useRealtimeStatus();
    const { messages, isLoaded, fetchVersion, windowGeneration } = useSessionMessages(sessionId);
    const messagesFetching = useSessionMessagesFetching(sessionId);
    const pendingMessages = useSessionPendingMessages(sessionId);
    const canSteer = useSessionCanSteer(sessionId);
    const sideQuestionCapability = useSessionSideQuestionCapability(sessionId);
    const [sideQuestionSheet, setSideQuestionSheet] = React.useState<{
        visible: boolean;
        initialQuestion: string | null;
        nonce: number;
    }>({ visible: false, initialQuestion: null, nonce: 0 });
    const handleCloseSideQuestionSheet = React.useCallback(() => {
        setSideQuestionSheet((prev) => (prev.visible ? { ...prev, visible: false, initialQuestion: null } : prev));
    }, []);

    const machineId = session.metadata?.machineId;
    const sessionAgentChoice = agentChoiceOf((session.metadata?.flavor ?? 'claude') as AgentType, session.metadata?.qoderBuild);
    const { models: agentModels, loading: agentModelsLoading, refresh: refreshAgentModels } = useAgentModels(machineId, sessionAgentChoice);
    // Get permission mode from session object, default to 'default'
    const permissionMode = session.permissionMode || 'default';
    // Get model mode from session object. "default" means use CLI/profile configured model.
    const modelMode = session.modelMode || 'default';
    const rememberedModelMode = useRememberedModelMode(sessionId, sessionAgentChoice);
    const fastMode = session.fastMode ?? false;
    const sessionStatus = useSessionStatus(session);
    const sessionUsage = useSessionUsage(sessionId);
    const isTurnRunning = sessionStatus.state === 'thinking' || sessionStatus.state === 'awaiting' || sessionStatus.state === 'permission_required';

    // Whether the agent can steer comes with the session's capabilities, which reach the app
    // otherwise only through autocomplete or an update, and a new session's first update can
    // arrive before the app knows the session. They are fetched as each turn starts.
    React.useEffect(() => {
        if (!isTurnRunning || canSteer) {
            return;
        }
        sync.fetchSessionCapabilities(sessionId).catch((error) => {
            console.error('Error fetching session capabilities:', error);
        });
    }, [sessionId, isTurnRunning, canSteer]);
    const alwaysShowContextSize = useSetting('alwaysShowContextSize');
    const [silentRefreshTrackingKey, setSilentRefreshTrackingKey] = React.useState(0);
    const [silentRefreshPhase, setSilentRefreshPhase] = React.useState<'idle' | 'refreshing' | 'failed'>('idle');
    // Opens SILENT_REFRESH_INDICATOR_DELAY_MS after focus/retry. Gates the message-list
    // refreshing indicator so a fast (<3s) reload never flashes "refreshing".
    const [refreshGateOpen, setRefreshGateOpen] = React.useState(false);
    // Trips after SILENT_REFRESH_FAILED_TIMEOUT_MS if messagesFetching is still stuck true
    // (including first-load sessions where isLoaded is false and silentRefreshTracking is inactive).
    const [listRefreshTimedOut, setListRefreshTimedOut] = React.useState(false);
    const [listRefreshAttemptKey, setListRefreshAttemptKey] = React.useState(0);
    const latestMessageSnapshotRef = React.useRef({ isLoaded, messages, fetchVersion });
    latestMessageSnapshotRef.current = { isLoaded, messages, fetchVersion };
    const silentRefreshBaselineRef = React.useRef<{ isLoaded: boolean; messagesRef: typeof messages; fetchVersion: number } | null>(null);

    const startSilentRefreshTracking = React.useCallback(() => {
        const snapshot = latestMessageSnapshotRef.current;
        if (!snapshot.isLoaded) {
            setSilentRefreshTrackingKey(0);
            setSilentRefreshPhase('idle');
            silentRefreshBaselineRef.current = null;
            return;
        }

        silentRefreshBaselineRef.current = {
            isLoaded: snapshot.isLoaded,
            messagesRef: snapshot.messages,
            fetchVersion: snapshot.fetchVersion,
        };
        setSilentRefreshTrackingKey((k) => k + 1);
        setSilentRefreshPhase('idle');
    }, []);

    const isTracking = silentRefreshTrackingKey > 0;

    React.useEffect(() => {
        if (!isTracking) {
            return;
        }
        const baseline = silentRefreshBaselineRef.current;
        if (!baseline) {
            return;
        }
        if (messages !== baseline.messagesRef || isLoaded !== baseline.isLoaded || fetchVersion !== baseline.fetchVersion) {
            setSilentRefreshTrackingKey(0);
            setSilentRefreshPhase('idle');
            silentRefreshBaselineRef.current = null;
        }
    }, [isTracking, isLoaded, messages, fetchVersion]);

    React.useEffect(() => {
        if (!isTracking) {
            return;
        }
        const refreshingTimer = setTimeout(() => {
            setSilentRefreshPhase((prev) => (prev === 'idle' ? 'refreshing' : prev));
        }, SILENT_REFRESH_INDICATOR_DELAY_MS);
        const failedTimer = setTimeout(() => {
            setSilentRefreshPhase((prev) => {
                if (prev === 'idle' || prev === 'refreshing') {
                    return 'failed';
                }
                return prev;
            });
        }, SILENT_REFRESH_FAILED_TIMEOUT_MS);
        return () => {
            clearTimeout(refreshingTimer);
            clearTimeout(failedTimer);
        };
    }, [isTracking, silentRefreshTrackingKey]);

    React.useEffect(() => {
        if (sessionStatus.state === 'syncing') {
            setRefreshGateOpen(true);
        }
    }, [sessionStatus.state]);

    React.useEffect(() => {
        if (!messagesFetching) {
            setListRefreshTimedOut(false);
            return;
        }
        setListRefreshTimedOut(false);
        const timeout = setTimeout(() => {
            setListRefreshTimedOut(true);
        }, SILENT_REFRESH_FAILED_TIMEOUT_MS);
        return () => {
            clearTimeout(timeout);
        };
    }, [sessionId, messagesFetching, listRefreshAttemptKey]);

    const handleRetryStatusRefresh = React.useCallback(() => {
        startSilentRefreshTracking();
        setSilentRefreshPhase('refreshing');
        // Explicit retry: surface feedback immediately and force a fresh message bootstrap.
        setRefreshGateOpen(true);
        setListRefreshTimedOut(false);
        setListRefreshAttemptKey((k) => k + 1);
        sync.onSessionVisible(sessionId, true);
        void sync.refreshSessions().catch(() => {
            // Keep current phase and rely on timeout-based feedback.
        });
    }, [startSilentRefreshTracking, sessionId]);

    const refreshIndicator = resolveSessionRefreshIndicator({
        messagesFetching,
        refreshGateOpen,
        listRefreshTimedOut,
        silentRefreshPhase,
        isServerMessageSyncing: sessionStatus.state === 'syncing',
    });

    // useSessionStatus builds a new object on every render; keyed on it, the composer's status would
    // be new each time and re-render the composer with every streamed message.
    const { statusText, statusColor, statusDotColor, isPulsing: statusPulsing, state: statusState } = sessionStatus;
    // A resumed or copied session whose CLI is still sending its history in reads "loading…" where
    // it would read "online", rather than passing for an empty new session. It reads "online" as
    // soon as the history shows, without waiting on the CLI's own "done" round trip.
    const historyLoading = session.metadata?.historyBackfill === 'pending' && messages.length === 0;
    const inputConnectionStatus = React.useMemo(() => {
        if (refreshIndicator === 'failed') {
            return {
                text: t('status.refreshFailed'),
                color: theme.colors.status.error,
                dotColor: theme.colors.status.error,
                isPulsing: false,
                onPress: handleRetryStatusRefresh
            };
        }
        if (refreshIndicator === 'refreshing') {
            return {
                text: t('status.refreshing'),
                color: theme.colors.status.refreshing,
                dotColor: theme.colors.status.refreshing,
                isPulsing: true
            };
        }
        if (historyLoading && statusState === 'waiting') {
            return {
                text: t('status.loading'),
                color: theme.colors.status.refreshing,
                dotColor: theme.colors.status.refreshing,
                isPulsing: true
            };
        }
        return {
            text: statusText,
            color: statusColor,
            dotColor: statusDotColor,
            isPulsing: statusPulsing,
            ...(statusState === 'permission_required' && { action: 'openPermission' as const }),
        };
    }, [refreshIndicator, historyLoading, statusText, statusColor, statusDotColor, statusPulsing, statusState, theme.colors.status.refreshing, theme.colors.status.error, handleRetryStatusRefresh]);

    // Ref for the input component (used for web auto-focus)
    const inputRef = React.useRef<MultiTextInputHandle>(null);
    const selectedSkillBypassRef = React.useRef<SelectedSlashSkillBypass>(null);
    const [openSettingsRequest, setOpenSettingsRequest] = React.useState<{ tab: 'model' | 'permission'; seq: number } | null>(null);
    const [contextDiagnosticsVisible, setContextDiagnosticsVisible] = React.useState(false);
    const [accountQuotaSheet, setAccountQuotaSheet] = React.useState<{ visible: boolean; provider: UsageProvider | null }>({ visible: false, provider: null });
    const [quickCommandsVisible, setQuickCommandsVisible] = React.useState(false);
    const sessionRepoKeys = React.useMemo(() => resolveSessionRepoKeys(session.metadata), [session.metadata]);
    const sessionRepoKey = sessionRepoKeys[0];
    const handleMessageChange = React.useCallback((nextText: string) => {
        selectedSkillBypassRef.current = reconcileSkillBypassOnTextChange(selectedSkillBypassRef.current, nextText);
        setMessage(nextText);
    }, []);
    const dismissComposerKeyboard = React.useCallback(() => {
        inputRef.current?.blur();
        Keyboard.dismiss();
    }, []);
    const handleOpenModelPickerFromCommand = React.useCallback(() => {
        dismissComposerKeyboard();
        setOpenSettingsRequest((prev) => ({ tab: 'model', seq: (prev?.seq ?? 0) + 1 }));
    }, [dismissComposerKeyboard]);
    const handleOpenHistoryFromCommand = React.useCallback(({ search }: { search?: string }) => {
        dismissComposerKeyboard();
        router.push({
            pathname: '/session/history',
            params: {
                ...(search ? { search } : {}),
                ...(machineId ? { machineId } : {}),
                agent: sessionAgentChoice,
            },
        });
    }, [dismissComposerKeyboard, router, machineId, sessionAgentChoice]);
    const handleOpenContextDiagnostics = React.useCallback(() => {
        dismissComposerKeyboard();
        setContextDiagnosticsVisible(true);
    }, [dismissComposerKeyboard]);
    const handleOpenQuickCommands = React.useCallback(() => {
        dismissComposerKeyboard();
        setQuickCommandsVisible(true);
    }, [dismissComposerKeyboard]);
    const handleCloseQuickCommands = React.useCallback(() => {
        setQuickCommandsVisible(false);
    }, []);

    // Handler for filling the input from option selection
    const handleFillInput = React.useCallback(async (text: string, allOptions?: string[]) => {
        const currentMessage = messageRef.current.trim();
        if (currentMessage) {
            // Skip confirmation if current input is one of the available options
            const isCurrentInputAnOption = allOptions?.includes(currentMessage);
            if (!isCurrentInputAnOption) {
                const confirmed = await Modal.confirm(
                    t('message.confirmOverwriteInput'),
                    t('message.confirmOverwriteInputMessage'),
                    { confirmText: t('common.yes'), cancelText: t('common.cancel') }
                );
                if (!confirmed) return;
            }
        }
        setMessage(text);
        // Auto-focus input on web platform
        if (Platform.OS === 'web') {
            inputRef.current?.focus();
        }
    }, []);

    // Image picker hook for handling image attachments
    const {
        images,
        pickFromGallery,
        pickFromCamera,
        addImagesFromFiles,
        removeImage,
        clearImages,
        initImages,
        addSharedImages,
        waitForImages,
    } = useImagePicker();

    // Use draft hook for auto-saving message drafts
    const { clearDraft } = useDraft(sessionId, message, setMessage, images, initImages);

    // Files upload to the session's machine as soon as they are picked; messages carry their paths
    const fileAttachments = useFileAttachments(sessionId);

    // What another app shared, when the share-target page sent it to this session
    const shareTarget = React.useMemo<ShareTarget>(() => ({ type: 'session', sessionId }), [sessionId]);
    useSharedContentIntake({
        target: shareTarget,
        enabled: isFocused,
        setText: setMessage,
        addImages: addSharedImages,
        addFiles: fileAttachments.addSharedFiles,
    });
    const { attachments, clearFiles } = fileAttachments;
    // Paths only exist once every attached file has landed on the machine
    const filesBlockSend = React.useCallback(() => {
        if (fileAttachments.isUploading) {
            Modal.alert(t('common.error'), t('session.files.stillUploading'));
            return true;
        }
        if (fileAttachments.hasFailed) {
            Modal.alert(t('common.error'), t('session.files.removeFailed'));
            return true;
        }
        return false;
    }, [fileAttachments.isUploading, fileAttachments.hasFailed]);

    const [isUploadingImages, setIsUploadingImages] = React.useState(false);
    const [isSending, setIsSending] = React.useState(false);

    // Track failed message for retry with same localId
    const failedMessageRef = React.useRef<{ localId: string; content: string } | null>(null);

    // Duplicate sheet state
    const [duplicateSheetVisible, setDuplicateSheetVisible] = React.useState(false);
    const [duplicateMessages, setDuplicateMessages] = React.useState<UserMessageWithUuid[] | null>(null);
    const [duplicateLoading, setDuplicateLoading] = React.useState(false);
    const [duplicateLoadingMore, setDuplicateLoadingMore] = React.useState(false);
    const [duplicateHasMore, setDuplicateHasMore] = React.useState(false);
    const [duplicateBeforeIndex, setDuplicateBeforeIndex] = React.useState<number | null>(null);
    const [duplicateConfirming, setDuplicateConfirming] = React.useState(false);
    // Id of the user message whose per-message fork is in progress (drives the
    // in-icon spinner on its action bar).
    const [forkingMessageId, setForkingMessageId] = React.useState<string | null>(null);

    // Ref for hidden file input (web only)
    const fileInputRef = React.useRef<HTMLInputElement>(null);

    // Add (+) menu sheet state
    const [imagePickerSheetVisible, setImagePickerSheetVisible] = React.useState(false);
    // Schedule sheet: `limitEndsAt` is captured when it opens (epoch seconds, or null).
    const [scheduleSheet, setScheduleSheet] = React.useState<{ visible: boolean; limitEndsAt: number | null; autoFocus: boolean }>({ visible: false, limitEndsAt: null, autoFocus: false });
    // Whether the composer had the cursor when the add (+) sheet was opened. The sheet's own
    // presentation can take focus from it, so it is read on the press, before the sheet opens.
    const composerFocusedOnAddRef = React.useRef(false);
    const messagesRef = React.useRef(messages);
    messagesRef.current = messages;

    // Check if the current session flavor supports images
    const supportsImages = React.useMemo(() => {
        const flavor = session?.metadata?.flavor;
        return flavor === 'claude' || flavor === 'gemini' || flavor === 'codex' || flavor === 'qoder' || flavor === 'antigravity' || flavor === 'deepseek';
    }, [session?.metadata?.flavor]);

    // Function to update permission mode
    const updatePermissionMode = React.useCallback((mode: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'read-only' | 'on-failure' | 'full-auto' | 'auto_edit' | 'yolo') => {
        storage.getState().updateSessionPermissionMode(sessionId, mode);
    }, [sessionId]);

    // Function to update model mode
    const updateModelMode = React.useCallback((mode: string) => {
        storage.getState().updateSessionModelMode(sessionId, mode);
    }, [sessionId]);

    // Claude Code's auto-compact window can change under the App's pick (`/autocompact` in the session), and
    // what the session reports it runs with is the truth: when that report changes to a size other than the
    // picked one, the pick is dropped, so the model settings show the size in effect and the next message
    // doesn't restart Claude Code to put the old pick back. Only a report that differs from the one seen before
    // counts: the first report is what the session started with (200K by default), before any message has
    // restarted Claude Code with the pick, and a pick made since is not contradicted by an older report.
    const reportedContextWindow = session.agentState?.contextWindowSize;
    const previousReportRef = React.useRef<number | undefined>(undefined);
    const modelModeRef = React.useRef(modelMode);
    modelModeRef.current = modelMode;
    const isClaudeSession = (session.metadata?.flavor ?? 'claude') === 'claude';
    React.useEffect(() => {
        if (!isClaudeSession || !reportedContextWindow) return;
        const previous = previousReportRef.current;
        previousReportRef.current = reportedContextWindow;
        if (previous === undefined || previous === reportedContextWindow) return;
        const { model, reasoningEffort, contextWindow } = parseModelMode(modelModeRef.current as ModelMode, 'claude');
        if (model && contextWindow && contextWindow !== reportedContextWindow) {
            updateModelMode(buildModelMode(model, reasoningEffort));
        }
    }, [reportedContextWindow, isClaudeSession, updateModelMode]);

    const updateFastMode = React.useCallback((enabled: boolean) => {
        storage.getState().setSessionFastMode(sessionId, enabled);
    }, [sessionId]);

    const loadDuplicateMessagesPage = React.useCallback(async (beforeIndex?: number): Promise<UserMessagePage> => {
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const antigravitySessionId = session.metadata?.antigravitySessionId;
        const deepseekSessionId = session.metadata?.deepseekSessionId;
        const qoderSessionId = session.metadata?.qoderSessionId;
        if (!machineId) return { messages: [], hasMore: false, nextBeforeIndex: null };

        if (flavor === 'gemini') {
            return machineGetGeminiSessionUserMessages(machineId, session.id, { beforeIndex });
        }
        if (flavor === 'codex' && codexSessionId) {
            return machineGetCodexSessionUserMessages(machineId, codexSessionId, { beforeIndex });
        }
        if (flavor === 'qoder' && qoderSessionId) {
            return machineGetQoderSessionUserMessages(machineId, qoderSessionId, session.metadata?.qoderBuild, { beforeIndex });
        }
        if (flavor === 'antigravity' && antigravitySessionId) {
            return machineGetAntigravitySessionUserMessages(machineId, antigravitySessionId, { beforeIndex });
        }
        if (flavor === 'deepseek' && deepseekSessionId) {
            return machineGetDeepSeekSessionUserMessages(machineId, deepseekSessionId, { beforeIndex });
        }
        if (claudeSessionId) {
            const result = await machineGetClaudeSessionUserMessages(machineId, claudeSessionId, { beforeIndex });
            return result;
        }
        return { messages: [], hasMore: false, nextBeforeIndex: null };
    }, [machineId, session.id, session.metadata?.flavor, session.metadata?.claudeSessionId, session.metadata?.codexSessionId, session.metadata?.qoderSessionId, session.metadata?.antigravitySessionId, session.metadata?.deepseekSessionId, session.metadata?.qoderBuild]);

    const applyDuplicatePage = React.useCallback((page: UserMessagePage, appendOlder: boolean) => {
        setDuplicateMessages((current) => {
            if (!appendOlder || !current) return page.messages;
            const seen = new Set(current.map((message) => message.uuid));
            return [...page.messages.filter((message) => !seen.has(message.uuid)), ...current];
        });
        setDuplicateHasMore(page.hasMore);
        setDuplicateBeforeIndex(page.nextBeforeIndex);
    }, []);

    // Handle opening the duplicate sheet - loads user messages from the session
    const handleOpenDuplicateSheet = React.useCallback(async () => {
        if (!canForkSession(storage.getState().sessions[session.id])) return;
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const canDuplicate = Boolean(claudeSessionId || flavor === 'gemini' || codexSessionId || session.metadata?.qoderSessionId || session.metadata?.antigravitySessionId || session.metadata?.deepseekSessionId);
        if (!machineId || !canDuplicate) {
            Modal.alert(t('common.error'), t('duplicate.notAvailable'));
            return;
        }

        // Blur input to prevent keyboard from re-appearing when the modal closes
        dismissComposerKeyboard();

        setDuplicateSheetVisible(true);
        setDuplicateLoading(true);
        setDuplicateMessages(null);
        setDuplicateHasMore(false);
        setDuplicateBeforeIndex(null);

        try {
            applyDuplicatePage(await loadDuplicateMessagesPage(), false);
        } catch (error) {
            console.error('Failed to load duplicate messages:', error);
            Modal.alert(t('common.error'), t('duplicate.loadFailed'));
            setDuplicateSheetVisible(false);
        } finally {
            setDuplicateLoading(false);
        }
    }, [machineId, session.id, session.metadata?.flavor, session.metadata?.claudeSessionId, session.metadata?.codexSessionId, session.metadata?.qoderSessionId, session.metadata?.antigravitySessionId, session.metadata?.deepseekSessionId, session.metadata?.qoderBuild, dismissComposerKeyboard, loadDuplicateMessagesPage, applyDuplicatePage]);

    const handleLoadMoreDuplicateMessages = React.useCallback(async () => {
        if (duplicateLoadingMore || !duplicateHasMore || duplicateBeforeIndex == null) return;
        setDuplicateLoadingMore(true);
        try {
            applyDuplicatePage(await loadDuplicateMessagesPage(duplicateBeforeIndex), true);
        } catch (error) {
            console.error('Failed to load older duplicate messages:', error);
            Modal.alert(t('common.error'), t('duplicate.loadFailed'));
        } finally {
            setDuplicateLoadingMore(false);
        }
    }, [duplicateLoadingMore, duplicateHasMore, duplicateBeforeIndex, loadDuplicateMessagesPage, applyDuplicatePage]);

    // Core fork-and-spawn logic, shared by the duplicate sheet and the
    // per-message fork icon.
    //
    // `uuid` is the CLI message to truncate before (the new session keeps
    // everything older than it). Passing `uuid: null` forks the WHOLE session
    // with no truncation — used when forking from the latest AI reply, which has
    // no following user prompt to truncate at. `skipDraft` suppresses the draft
    // write (AI-message forks continue after the reply, so there's nothing to
    // pre-fill; user-message forks pre-fill the tapped prompt).
    const forkSessionFromUuid = React.useCallback(async (opts: { uuid: string | null; draftText?: string; skipDraft: boolean }) => {
        if (!canForkSession(storage.getState().sessions[session.id])) {
            setDuplicateConfirming(false);
            return;
        }
        const { uuid, draftText, skipDraft } = opts;
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const antigravitySessionId = session.metadata?.antigravitySessionId;
        const deepseekSessionId = session.metadata?.deepseekSessionId;
        const qoderSessionId = session.metadata?.qoderSessionId;
        const sessionPath = session.metadata?.path;
        if (!machineId || !sessionPath) {
            // Reset so the fork loading overlay / sheet spinner can't get stuck.
            setDuplicateConfirming(false);
            return;
        }

        // Start confirming state - keep sheet open with loading button
        setDuplicateConfirming(true);

        try {
            let resumeSessionId: string | undefined;
            let agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder' = 'claude';

            if (flavor === 'gemini') {
                const duplicateResult = uuid
                    ? await machineDuplicateGeminiSession(machineId, session.id, uuid)
                    : await machineForkGeminiSession(machineId, session.id);
                if (!duplicateResult.success || !duplicateResult.newSessionId) {
                    setDuplicateConfirming(false);
                    Modal.alert(t('common.error'), duplicateResult.errorMessage || t('duplicate.failed'));
                    return;
                }
                resumeSessionId = duplicateResult.newSessionId;
                agent = 'gemini';
            } else if (flavor === 'codex' && codexSessionId) {
                // A copy leaves the source as it was, so archived native history goes back to the archive.
                const duplicateResult = uuid
                    ? await machineDuplicateCodexSession(machineId, codexSessionId, uuid, { borrowArchived: true })
                    : await machineForkCodexSession(machineId, codexSessionId, { borrowArchived: true });
                if (!duplicateResult.success || !duplicateResult.newFilePath) {
                    setDuplicateConfirming(false);
                    Modal.alert(t('common.error'), duplicateResult.errorMessage || t('duplicate.failed'));
                    return;
                }
                resumeSessionId = duplicateResult.newFilePath;
                agent = 'codex';
            } else if (flavor === 'qoder' && qoderSessionId) {
                const duplicateResult = uuid
                    ? await machineDuplicateQoderSession(machineId, qoderSessionId, sessionPath, uuid, session.metadata?.qoderBuild)
                    : await machineForkQoderSession(machineId, qoderSessionId, sessionPath, session.metadata?.qoderBuild);
                if (!duplicateResult.success || !duplicateResult.newSessionId) {
                    setDuplicateConfirming(false);
                    Modal.alert(t('common.error'), duplicateResult.errorMessage || t('duplicate.failed'));
                    return;
                }
                resumeSessionId = duplicateResult.newSessionId;
                agent = 'qoder';
            } else if (flavor === 'antigravity' && antigravitySessionId) {
                const duplicateResult = uuid
                    ? await machineDuplicateAntigravitySession(machineId, antigravitySessionId, uuid)
                    : await machineForkAntigravitySession(machineId, antigravitySessionId);
                if (!duplicateResult.success || !duplicateResult.newSessionId) {
                    setDuplicateConfirming(false);
                    Modal.alert(t('common.error'), duplicateResult.errorMessage || t('duplicate.failed'));
                    return;
                }
                resumeSessionId = duplicateResult.newSessionId;
                agent = 'antigravity';
            } else if (flavor === 'deepseek' && deepseekSessionId) {
                const duplicateResult = await machineForkDeepSeekSession(machineId, deepseekSessionId, uuid ?? undefined);
                if (!duplicateResult.success || !duplicateResult.newSessionId) {
                    setDuplicateConfirming(false);
                    Modal.alert(t('common.error'), duplicateResult.errorMessage || t('duplicate.failed'));
                    return;
                }
                resumeSessionId = duplicateResult.newSessionId;
                agent = 'deepseek';
            } else if (claudeSessionId) {
                const duplicateResult = uuid
                    ? await machineDuplicateClaudeSession(machineId, claudeSessionId, uuid)
                    : await machineForkClaudeSession(machineId, claudeSessionId);
                if (!duplicateResult.success || !duplicateResult.newSessionId) {
                    setDuplicateConfirming(false);
                    Modal.alert(t('common.error'), duplicateResult.errorMessage || t('duplicate.failed'));
                    return;
                }
                resumeSessionId = duplicateResult.newSessionId;
                agent = 'claude';
            } else {
                setDuplicateConfirming(false);
                return;
            }

            // Step 2: Spawn a new Happy session that resumes the forked Claude session
            const newSessionTitle = generateCopyTitle(getSessionName(session));

            const mcpServers = await resolveResumeMcpServers(session.metadata?.externalContext);
            const spawnResult = await machineSpawnNewSession({
                machineId,
                directory: sessionPath,
                agent,
                qoderBuild: session.metadata?.qoderBuild,
                resumeSessionId,
                sessionTitle: newSessionTitle,
                forkedFrom: { sessionId: session.id, title: getSessionName(session), contextWindowSize: session.agentState?.contextWindowSize ?? undefined },
                appendSystemPrompt: buildAppendSystemPrompt(session.metadata?.externalContext),
                ...(mcpServers?.length ? { mcpServers } : {}),
                skipForkSession: true,
            });

            if (spawnResult.type === 'success' && spawnResult.sessionId) {
                await sync.refreshSessions();
                await copySessionMetadata(session, spawnResult.sessionId).catch(e => console.warn('copySessionMetadata failed:', e));
                copySessionModeSettings(session, spawnResult.sessionId);

                // Save the selected message as a draft in the new session so it appears in the input box.
                // Skipped for AI-message forks (the new session continues after the reply, nothing to pre-fill).
                if (!skipDraft && draftText) {
                    storage.getState().setDraft(spawnResult.sessionId, {
                        text: draftText,
                        images: [],
                    });
                }

                // Close the sheet and navigate to the new Happy session
                setDuplicateSheetVisible(false);
                setDuplicateConfirming(false);
                router.replace(`/session/${spawnResult.sessionId}`);
            } else if (spawnResult.type === 'error') {
                setDuplicateConfirming(false);
                Modal.alert(t('common.error'), spawnResult.errorMessage || t('duplicate.failed'));
            }
        } catch (error) {
            console.error('Failed to duplicate session:', error);
            setDuplicateConfirming(false);
            Modal.alert(t('common.error'), t('duplicate.failed'));
        }
    }, [machineId, session.id, session.metadata?.flavor, session.metadata?.claudeSessionId, session.metadata?.codexSessionId, session.metadata?.qoderSessionId, session.metadata?.antigravitySessionId, session.metadata?.deepseekSessionId, session.metadata?.qoderBuild, session.metadata?.path, router]);

    // Handle selecting a message in the duplicate sheet. Picker rows are previews,
    // so fetch the full prompt by UUID before creating the new-session draft.
    const handleDuplicateSelect = React.useCallback(async (uuid: string) => {
        if (!canForkSession(storage.getState().sessions[session.id])) return;
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const antigravitySessionId = session.metadata?.antigravitySessionId;
        const deepseekSessionId = session.metadata?.deepseekSessionId;
        const qoderSessionId = session.metadata?.qoderSessionId;
        if (!machineId) return;
        setDuplicateConfirming(true);
        try {
            let selected: UserMessageWithUuid | null = null;
            if (flavor === 'gemini') {
                selected = await machineGetGeminiSessionUserMessage(machineId, session.id, uuid);
            } else if (flavor === 'codex' && codexSessionId) {
                selected = await machineGetCodexSessionUserMessage(machineId, codexSessionId, uuid);
            } else if (flavor === 'qoder' && qoderSessionId) {
                selected = await machineGetQoderSessionUserMessage(machineId, qoderSessionId, session.metadata?.qoderBuild, uuid);
            } else if (flavor === 'antigravity' && antigravitySessionId) {
                selected = await machineGetAntigravitySessionUserMessage(machineId, antigravitySessionId, uuid);
            } else if (flavor === 'deepseek' && deepseekSessionId) {
                selected = await machineGetDeepSeekSessionUserMessage(machineId, deepseekSessionId, uuid);
            } else if (claudeSessionId) {
                selected = await machineGetClaudeSessionUserMessage(machineId, claudeSessionId, uuid);
            }
            if (!selected) {
                setDuplicateConfirming(false);
                Modal.alert(t('common.error'), t('duplicate.loadFailed'));
                return;
            }
            await forkSessionFromUuid({ uuid, draftText: selected.content, skipDraft: false });
        } catch (error) {
            console.error('Failed to load selected duplicate message:', error);
            // Compatibility fallback for older CLIs that do not expose the
            // full-message lookup RPC yet. Their picker rows contain the best
            // available content (full for Claude, preview for Codex/Gemini).
            const selectedPreview = duplicateMessages?.find((message) => message.uuid === uuid);
            if (selectedPreview) {
                await forkSessionFromUuid({ uuid, draftText: selectedPreview.content, skipDraft: false });
            } else {
                setDuplicateConfirming(false);
                Modal.alert(t('common.error'), t('duplicate.loadFailed'));
            }
        }
    }, [machineId, session.id, session.metadata?.flavor, session.metadata?.claudeSessionId, session.metadata?.codexSessionId, session.metadata?.qoderSessionId, session.metadata?.antigravitySessionId, session.metadata?.deepseekSessionId, session.metadata?.qoderBuild, forkSessionFromUuid, duplicateMessages]);

    // Runs after the user confirms a per-message fork: ask the CLI to resolve
    // the tapped message against the complete local JSONL, then fork. The RPC is
    // deferred to here (post-confirm) so tapping the fork icon shows the
    // confirm dialog instantly instead of waiting on an RPC round-trip.
    // Falls back to opening the sheet if the target can't be matched.
    //
    // `request.target` is the user message whose UUID becomes the truncation
    // point. For an AI-message fork it's the user prompt that FOLLOWS the reply
    // (so the reply is kept); when the reply has no following prompt it's null,
    // meaning fork the whole session with no truncation.
    const performForkFromMessage = React.useCallback(async (request: ForkMessageRequest) => {
        if (!canForkSession(storage.getState().sessions[session.id])) return;
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const antigravitySessionId = session.metadata?.antigravitySessionId;
        const deepseekSessionId = session.metadata?.deepseekSessionId;
        const qoderSessionId = session.metadata?.qoderSessionId;
        if (!machineId) return;

        // Turn the tapped message's fork icon into a spinner for the whole
        // post-confirm window (message load + fork), then clear it.
        setForkingMessageId(request.loadingMessageId);
        try {
            // No truncation target (forking from the latest AI reply): duplicate
            // the whole session, no draft.
            if (!request.target) {
                await forkSessionFromUuid({ uuid: null, skipDraft: true });
                return;
            }

            const target = request.target;
            let resolved: ResolvedForkTarget | null = null;
            try {
                if (flavor === 'gemini') {
                    resolved = await machineResolveGeminiForkTarget(machineId, session.id, target.text, target.createdAt);
                } else if (flavor === 'codex' && codexSessionId) {
                    resolved = await machineResolveCodexForkTarget(machineId, codexSessionId, target.text, target.createdAt);
                } else if (flavor === 'qoder' && qoderSessionId) {
                    resolved = await machineResolveQoderForkTarget(machineId, qoderSessionId, session.metadata?.qoderBuild, target.text, target.createdAt);
                } else if (flavor === 'antigravity' && antigravitySessionId) {
                    resolved = await machineResolveAntigravityForkTarget(machineId, antigravitySessionId, target.text, target.createdAt);
                } else if (flavor === 'deepseek' && deepseekSessionId) {
                    resolved = await machineResolveDeepSeekForkTarget(machineId, deepseekSessionId, target.text, target.createdAt);
                } else if (claudeSessionId) {
                    resolved = await machineResolveClaudeForkTarget(machineId, claudeSessionId, target.text, target.createdAt);
                }
            } catch (error) {
                console.warn('Failed to resolve fork target, falling back to picker:', error);
                await handleOpenDuplicateSheet();
                return;
            }

            if (!resolved) {
                // Fallback: open the paginated sheet so the user can pick manually.
                await handleOpenDuplicateSheet();
                return;
            }

            await forkSessionFromUuid({
                uuid: resolved.uuid,
                draftText: request.skipDraft ? undefined : target.text,
                skipDraft: request.skipDraft,
            });
        } finally {
            setForkingMessageId(null);
        }
    }, [machineId, session.id, session.metadata?.flavor, session.metadata?.claudeSessionId, session.metadata?.codexSessionId, session.metadata?.qoderSessionId, session.metadata?.antigravitySessionId, session.metadata?.deepseekSessionId, session.metadata?.qoderBuild, forkSessionFromUuid, handleOpenDuplicateSheet]);

    // Handle the per-message fork icon: show the confirm dialog immediately,
    // then do the network work in performForkFromMessage once confirmed.
    const handleForkFromMessage = React.useCallback((request: ForkMessageRequest) => {
        if (!canForkSession(storage.getState().sessions[session.id])) return;
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const canDuplicate = Boolean(claudeSessionId || flavor === 'gemini' || codexSessionId || session.metadata?.qoderSessionId || session.metadata?.antigravitySessionId || session.metadata?.deepseekSessionId);
        if (!machineId || !canDuplicate) {
            Modal.alert(t('common.error'), t('duplicate.notAvailable'));
            return;
        }

        // Blur input to prevent keyboard from re-appearing when the modal closes
        dismissComposerKeyboard();

        Modal.alert(
            t('duplicate.confirmTitle'),
            t('duplicate.confirmMessage'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('duplicate.confirm'), onPress: () => { performForkFromMessage(request); } },
            ]
        );
    }, [machineId, session.id, session.metadata?.flavor, session.metadata?.claudeSessionId, session.metadata?.codexSessionId, session.metadata?.qoderSessionId, session.metadata?.antigravitySessionId, session.metadata?.deepseekSessionId, session.metadata?.qoderBuild, performForkFromMessage]);

    // Handle closing the duplicate sheet (prevent closing while confirming)
    const handleCloseDuplicateSheet = React.useCallback(() => {
        if (!duplicateConfirming) {
            setDuplicateSheetVisible(false);
        }
    }, [duplicateConfirming]);

    // Memoize header-dependent styles to prevent re-renders
    const headerDependentStyles = React.useMemo(() => ({
        contentContainer: {
            flex: 1
        },
        flatListStyle: {
            marginTop: 0 // No marginTop needed since header is handled by parent
        },
    }), []);


    // Handle microphone button press - memoized to prevent button flashing
    const handleMicrophonePress = React.useCallback(async () => {
        if (realtimeStatus === 'connecting') {
            return; // Prevent actions during transitions
        }
        if (realtimeStatus === 'disconnected' || realtimeStatus === 'error') {
            try {
                const initialPrompt = voiceHooks.onVoiceStarted(sessionId);
                await startRealtimeSession(sessionId, initialPrompt);
                tracking?.capture('voice_session_started', { sessionId });
            } catch (error) {
                console.error('Failed to start realtime session:', error);
                Modal.alert(t('common.error'), t('errors.voiceSessionFailed'));
                tracking?.capture('voice_session_error', { error: error instanceof Error ? error.message : 'Unknown error' });
            }
        } else if (realtimeStatus === 'connected') {
            // On web/desktop, stop session from mic button; on mobile, toggle the floating voice panel
            if (Platform.OS === 'web') {
                await stopRealtimeSession();
                tracking?.capture('voice_session_stopped');
            } else {
                toggleVoiceFloatingExpanded();
            }
        }
    }, [realtimeStatus, sessionId]);

    // Memoize mic button state to prevent flashing during chat transitions
    const micButtonState = useMemo(() => ({
        onMicPress: handleMicrophonePress,
        isMicActive: realtimeStatus === 'connected' || realtimeStatus === 'connecting'
    }), [handleMicrophonePress, realtimeStatus]);

    // Add (+) button: opens the sheet (also the fallback where the native menu isn't available)
    const handleImageButtonPress = React.useCallback(() => {
        composerFocusedOnAddRef.current = inputRef.current?.isFocused() ?? false;
        setImagePickerSheetVisible(true);
    }, []);

    // Open the schedule sheet, offering "when the limit resets" for the given reset time, or else
    // for the newest usage-limit notice in the chat that is still in the future.
    const handleOpenScheduleSheet = React.useCallback((atLimitEndsAt?: number) => {
        const nowSeconds = Math.floor(Date.now() / 1000);
        let limitEndsAt: number | null = atLimitEndsAt ?? null;
        if (limitEndsAt === null) {
            for (const item of messagesRef.current) {
                const endsAt = item.kind === 'agent-event' && item.event.type === 'limit-reached'
                    ? item.event.endsAt
                    : item.kind === 'agent-text' ? item.limitEndsAt : undefined;
                if (endsAt !== undefined && endsAt > nowSeconds) {
                    limitEndsAt = Math.max(limitEndsAt ?? 0, endsAt);
                }
            }
        }
        // On native the schedule editor only takes the cursor if the composer had it: the native
        // iOS menu leaves the composer as it was, so it is read now; the add sheet recorded it on
        // the press. On web it always does.
        const autoFocus = Platform.OS === 'web'
            || composerFocusedOnAddRef.current
            || (inputRef.current?.isFocused() ?? false);
        composerFocusedOnAddRef.current = false;
        setScheduleSheet({ visible: true, limitEndsAt, autoFocus });
    }, []);

    // A usage-limit notice's reset time was pressed in this session's chat.
    React.useEffect(() => subscribeScheduleAtLimit((pressedSessionId, endsAt) => {
        if (pressedSessionId === sessionId) {
            handleOpenScheduleSheet(endsAt);
        }
    }), [sessionId, handleOpenScheduleSheet]);

    // Add (+) menu items. Image rows are disabled (not hidden) when the AI has no image support, so
    // scheduling stays reachable. Web has no camera and opens the file picker for the library.
    // Files write to the owner's machine, which a shared session's guests may not do.
    const pickFiles = fileAttachments.pickFiles;
    const addVideos = fileAttachments.addVideos;
    const canAttachFiles = !session.accessLevel;
    const handleCloseImagePickerSheet = React.useCallback(() => setImagePickerSheetVisible(false), []);
    const handleCloseScheduleSheet = React.useCallback(() => setScheduleSheet((current) => ({ ...current, visible: false })), []);

    // Stash what the user typed (plus any attached images/files) into the pending queue as a
    // paused draft so it will not auto-dispatch until explicitly resumed or sent.
    const handleStashPendingRef = React.useRef<() => Promise<void>>(async () => {});
    const handleStashPending = React.useCallback(() => {
        void handleStashPendingRef.current();
    }, []);

    const imagePickerMenuItems: ActionMenuItem[] = React.useMemo(() => [
        ...(Platform.OS === 'web' ? [] : [{ label: t('session.takePhoto'), icon: { ionicon: 'camera-outline', sfSymbol: 'camera' }, onPress: pickFromCamera, disabled: !supportsImages } satisfies ActionMenuItem]),
        {
            label: t('session.chooseFromLibrary'),
            icon: { ionicon: 'images-outline', sfSymbol: 'photo.on.rectangle' },
            onPress: Platform.OS === 'web' ? () => fileInputRef.current?.click() : () => void pickFromGallery(canAttachFiles ? { onVideos: addVideos } : undefined),
            disabled: !supportsImages,
        },
        ...(canAttachFiles ? [{ label: t('session.files.menu'), icon: { ionicon: 'document-outline', sfSymbol: 'doc' }, onPress: () => void pickFiles() } satisfies ActionMenuItem] : []),
        {
            label: t('session.stashToPending'),
            icon: { ionicon: 'pause-circle-outline', sfSymbol: 'pause.circle' },
            onPress: handleStashPending,
        },
        { label: t('session.scheduleMessage'), icon: { ionicon: 'time-outline', sfSymbol: 'clock' }, onPress: () => handleOpenScheduleSheet() },
    ], [pickFromCamera, pickFromGallery, addVideos, supportsImages, canAttachFiles, pickFiles, handleStashPending, handleOpenScheduleSheet]);

    // Files dropped or pasted into the composer (web): images the AI can see go as images, the
    // rest upload to the machine as files.
    const addFiles = fileAttachments.addFiles;
    const splitIncomingFiles = React.useCallback((files: File[]) => splitComposerFiles(files, {
        imageTypes: DEFAULT_ALLOWED_TYPES,
        supportsImages,
        canAttachFiles,
    }), [supportsImages, canAttachFiles]);
    const addIncomingFiles = React.useCallback(async (files: File[]) => {
        const split = splitIncomingFiles(files);
        if (split.files.length > 0) addFiles(split.files);
        if (split.images.length > 0) await addImagesFromFiles(split.images);
    }, [splitIncomingFiles, addFiles, addImagesFromFiles]);

    // Handle file input change (web only)
    const handleFileInputChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) return;

        void addIncomingFiles(Array.from(files));

        // Reset input so same file can be selected again
        event.target.value = '';
    }, [addIncomingFiles]);

    const handlePaste = React.useCallback(async (event: ClipboardEvent) => {
        await handleFilePasteEvent(event, {
            isScreenFocused: isFocused,
            accept: (files) => {
                const split = splitIncomingFiles(files);
                return [...split.images, ...split.files];
            },
            onFiles: addIncomingFiles,
        });
    }, [isFocused, splitIncomingFiles, addIncomingFiles]);

    const { dropZoneRef, isDragging: isDraggingFile } = useWebFileDrop({
        enabled: isFocused && (supportsImages || canAttachFiles),
        onFileDrop: addIncomingFiles,
    });

    // Handle loading more older messages when scrolling to top
    const [minimapItems, setMinimapItems] = React.useState<ConversationMinimapItem[]>([]);
    const [minimapActiveMessageId, setMinimapActiveMessageId] = React.useState<string | null>(null);
    const [minimapCachedMessages, setMinimapCachedMessages] = React.useState<MinimapMessage[]>([]);
    const [minimapHasMore, setMinimapHasMore] = React.useState(false);
    const [minimapLoadingMore, setMinimapLoadingMore] = React.useState(false);
    const minimapLoadingMoreRef = React.useRef(false);
    const [contentAreaWidth, setContentAreaWidth] = React.useState(0);
    const sessionFind = useSessionFind({
        sessionId,
        session,
        messages,
        isFocused,
        topOffset: headerInset + 8,
        contentWidth: contentAreaWidth,
    });
    React.useEffect(() => {
        onRegisterOpenFind?.(sessionFind.open);
        return () => onRegisterOpenFind?.(null);
    }, [onRegisterOpenFind, sessionFind.open]);
    const minimapJumpRef = React.useRef<((target: MessageJumpTarget) => void | Promise<void>) | null>(null);
    const [isJumpReady, setIsJumpReady] = React.useState(false);
    const handleRegisterMinimapJump = React.useCallback((jump: ((target: MessageJumpTarget) => void | Promise<void>) | null) => {
        minimapJumpRef.current = jump;
        setIsJumpReady(jump !== null);
    }, []);
    // A search hit or inbox notice opened from another screen: scroll to it once this session screen
    // is actually focused, the list can jump, and the messages are in. Gating on `isFocused` prevents
    // an unfocused instance kept mounted underneath a pushed route from stealing the pending target.
    React.useEffect(() => {
        if (!isFocused || !isJumpReady || !isLoaded) return;
        const consume = () => {
            const target = takeSessionMessageJump(sessionId);
            if (target) void minimapJumpRef.current?.(target);
        };
        consume();
        return subscribeSessionMessageJump(sessionId, consume);
    }, [isFocused, isJumpReady, isLoaded, sessionId]);
    // The answer is handed back rather than dropped: a jump that has to page older messages in takes a
    // while, and the rail holds itself up until it lands.
    const handleMinimapJump = React.useCallback((message: MinimapMessage) => {
        return minimapJumpRef.current?.(message);
    }, []);

    // The minimap's summoning swipe, listened for from here: the rail cannot watch the screen edge itself
    // without putting a touch zone between the list and the thumb, and this View is the nearest ancestor
    // of the list that can hear the edge instead. The touch props below are bubbling events — they read
    // touches the list is already handling, and change nothing about how the list scrolls.
    const minimapEdgeTouchRef = React.useRef<ConversationMinimapEdgeTouch | null>(null);
    const handleRegisterMinimapEdgeTouch = React.useCallback((listener: ConversationMinimapEdgeTouch | null) => {
        minimapEdgeTouchRef.current = listener;
    }, []);
    // One stable handler per phase: this view re-renders constantly, and a new identity would make RN
    // re-register the touch handlers with it every time.
    const edgeTouchHandlers = React.useMemo(() => {
        const report = (phase: 'start' | 'move' | 'end') => (event: GestureResponderEvent) => {
            minimapEdgeTouchRef.current?.(phase, event.nativeEvent.pageX, event.nativeEvent.pageY);
        };
        return {
            onTouchStart: report('start'),
            onTouchMove: report('move'),
            onTouchEnd: report('end'),
            onTouchCancel: report('end'),
        };
    }, []);

    // Tracks which session the cached minimap list currently belongs to, so we only blank it on a
    // real session switch (not on every refocus of the same session, which would flicker the rail).
    const cachedMinimapSessionRef = React.useRef<string | null>(null);
    const minimapLoadMoreTokenRef = React.useRef(0);
    const cachedMinimapWindowGenRef = React.useRef(windowGeneration);
    // Load all minimap landmarks from the persistent offline cache first, so the rail has the
    // prompts and questions this device already has; then let the server fill in the ones older
    // than the cache in the background. Refreshed on focus, session change, or window replacement
    // (tail-jump) so stale pre-jump landmarks are replaced and remote walking starts from the new floor.
    useFocusEffect(
        React.useCallback(() => {
            let cancelled = false;
            if (
                cachedMinimapSessionRef.current !== sessionId
                || cachedMinimapWindowGenRef.current !== windowGeneration
            ) {
                cachedMinimapSessionRef.current = sessionId;
                cachedMinimapWindowGenRef.current = windowGeneration;
                minimapLoadMoreTokenRef.current += 1;
                minimapLoadingMoreRef.current = false;
                setMinimapCachedMessages([]);
                setMinimapHasMore(false);
                setMinimapLoadingMore(false);
            }
            void (async () => {
                try {
                    const cached = await sync.getCachedMinimapMessages(sessionId);
                    if (cancelled) return;
                    setMinimapCachedMessages(cached);
                    const completed = await sync.getRemoteMinimapMessages(sessionId);
                    if (!cancelled) {
                        setMinimapCachedMessages(completed.messages);
                        setMinimapHasMore(completed.hasMore);
                    }
                } catch {
                    // Minimap simply falls back to loaded messages; never surface an error.
                }
            })();
            return () => {
                cancelled = true;
                minimapLoadMoreTokenRef.current += 1;
                minimapLoadingMoreRef.current = false;
                setMinimapLoadingMore(false);
                sync.cancelRemoteMinimap(sessionId);
            };
        }, [sessionId, windowGeneration])
    );

    const handleMinimapLoadMore = React.useCallback(() => {
        if (minimapLoadingMoreRef.current) return;
        const targetSessionId = sessionId;
        const token = ++minimapLoadMoreTokenRef.current;
        minimapLoadingMoreRef.current = true;
        setMinimapLoadingMore(true);
        void (async () => {
            try {
                const result = await sync.loadMoreMinimapMessages(targetSessionId);
                if (cachedMinimapSessionRef.current !== targetSessionId || minimapLoadMoreTokenRef.current !== token) return;
                setMinimapCachedMessages(result.messages);
                setMinimapHasMore(result.hasMore);
            } catch {
                // Keep existing landmarks; user can retry.
            } finally {
                if (cachedMinimapSessionRef.current === targetSessionId && minimapLoadMoreTokenRef.current === token) {
                    minimapLoadingMoreRef.current = false;
                    setMinimapLoadingMore(false);
                }
            }
        })();
    }, [sessionId]);

    const handleLoadMore = React.useCallback(() => {
        return sync.fetchOlderMessages(sessionId);
    }, [sessionId]);

    // Trigger refresh whenever this session screen gets focus.
    useFocusEffect(
        React.useCallback(() => {
            sync.onSessionVisible(sessionId, true);
            sync.onSessionChatFocused(sessionId);
            startSilentRefreshTracking();
            // Keep the message-list refreshing indicator suppressed for the first 3s, matching
            // the existing silent-refresh behavior, then let it reflect the real fetch state.
            setRefreshGateOpen(false);
            setListRefreshTimedOut(false);
            setListRefreshAttemptKey((k) => k + 1);
            const gateTimer = setTimeout(() => setRefreshGateOpen(true), SILENT_REFRESH_INDICATOR_DELAY_MS);
            void sync.refreshSessionsIfStale(15_000).catch(() => {
                // Silent refresh indicator handles delayed feedback if status stays stale.
            });
            return () => {
                clearTimeout(gateTimer);
                // Its files, info and other pages stack on top of it and do not read it.
                sync.onSessionChatBlurred(sessionId);
            };
        }, [sessionId, startSilentRefreshTracking])
    );

    // Add paste event listener for images and files (web only)
    React.useEffect(() => {
        if (Platform.OS !== 'web') return;

        const pasteListener = (e: Event) => handlePaste(e as ClipboardEvent);
        document.addEventListener('paste', pasteListener);

        return () => {
            document.removeEventListener('paste', pasteListener);
        };
    }, [handlePaste]);

    // The empty state (loading, or a session with no messages) is the list's own, so the list and
    // the scroll view under the header and the floating composer stay the same from the first
    // frame: a composer over a separate, shorter empty-state view had no soft edge under it.
    const emptyComponent = React.useMemo(() => isLoaded ? (
        <EmptyMessages sessionId={sessionId} />
    ) : (
        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
    ), [isLoaded, sessionId, theme.colors.textSecondary]);

    const getGalleryMessages = React.useCallback(
        () => storage.getState().sessionMessages[sessionId]?.messages ?? [],
        [sessionId],
    );
    const getGalleryShowThinking = React.useCallback(
        () => storage.getState().settings.showThinkingMessages,
        [],
    );

    const handleContentAreaLayout = React.useCallback((event: { nativeEvent: { layout: { width: number } } }) => {
        const nextWidth = event.nativeEvent.layout.width;
        setContentAreaWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    }, []);
    const canFork = canForkSession(session);
    const content = React.useMemo(() => (
        <Deferred>
            <SessionImageGalleryProvider
                sessionId={sessionId}
                getMessages={getGalleryMessages}
                getShowThinkingMessages={getGalleryShowThinking}
            >
                <ChatList
                    session={session}
                    onFillInput={handleFillInput}
                    // Forking from a message truncates the copy, which agy cannot do yet
                    onForkMessage={canFork ? handleForkFromMessage : undefined}
                    forkingMessageId={forkingMessageId}
                    onLoadMore={handleLoadMore}
                    minimapCachedUserMessages={minimapCachedMessages}
                    onMinimapItemsChange={setMinimapItems}
                    onActiveMessageIdChange={setMinimapActiveMessageId}
                    onRegisterMinimapJump={handleRegisterMinimapJump}
                    onRegisterFindController={sessionFind.registerListController}
                    headerOverlayInset={listUnderHeader ? headerInset : 0}
                    keyboardChatScroll={useNativeChatLayout}
                    composerInset={useFloatingComposer ? composerHeight : undefined}
                    emptyComponent={emptyComponent}
                />
            </SessionImageGalleryProvider>
        </Deferred>
    ), [
        sessionId,
        getGalleryMessages,
        getGalleryShowThinking,
        session,
        handleFillInput,
        canFork,
        handleForkFromMessage,
        forkingMessageId,
        handleLoadMore,
        minimapCachedMessages,
        handleRegisterMinimapJump,
        sessionFind.registerListController,
        listUnderHeader,
        headerInset,
        useNativeChatLayout,
        useFloatingComposer,
        composerHeight,
        emptyComponent,
    ]);

    const canEdit = canEditSession(session);

    const blockUnsupportedCompact = React.useCallback((text: string): boolean => {
        const reason = getCompactBlockReason(text, session.metadata?.flavor);
        if (!reason) {
            return false;
        }
        const agent = agentDisplayName(session.metadata?.flavor, session.metadata?.qoderBuild);
        if (reason === 'arguments-not-supported') {
            Modal.alert(
                t('session.compactArgsUnsupportedTitle'),
                t('session.compactArgsUnsupportedMessage', { agent }),
            );
            return true;
        }
        Modal.alert(
            t('session.compactUnsupportedTitle'),
            t('session.compactUnsupportedMessage', { agent }),
        );
        return true;
    }, [session.metadata?.flavor, session.metadata?.qoderBuild]);

    // Schedule what the user typed (plus any attached images) for later. The sheet's text is
    // authoritative: it was prefilled from the input and may have been edited there.
    const handleScheduleSubmit = React.useCallback(async (scheduledText: string, deliverAt: number) => {
        if (session.upgrading) {
            Modal.alert(t('sessionInfo.cliUpgradeAvailable'), t('sessionInfo.cliUpgradeSendBlocked'));
            return;
        }
        if (blockUnsupportedCompact(scheduledText)) return;
        if (filesBlockSend()) return;

        const hasImages = images.length > 0;
        if (hasImages) {
            setIsUploadingImages(true);
        }
        try {
            const readyImages = hasImages ? await waitForImages() : [];
            const imagesToSend = readyImages.length > 0 ? readyImages : undefined;
            const result = await sync.sendOrQueueMessage(
                sessionId, scheduledText, undefined, imagesToSend, undefined,
                () => {
                    setMessage('');
                    clearDraft();
                    clearImages();
                    clearFiles();
                },
                deliverAt,
                attachments,
            );
            if (!result.success) {
                Modal.alert(t('common.error'), t(sendFailureKey(result.reason)));
                return;
            }
            setScheduleSheet((current) => ({ ...current, visible: false }));
            trackMessageSent();
        } finally {
            setIsUploadingImages(false);
        }
    }, [blockUnsupportedCompact, clearDraft, clearImages, clearFiles, attachments, filesBlockSend, images, session.upgrading, sessionId, waitForImages]);

    handleStashPendingRef.current = async () => {
        if (session.upgrading) {
            Modal.alert(t('sessionInfo.cliUpgradeAvailable'), t('sessionInfo.cliUpgradeSendBlocked'));
            return;
        }
        if (isSending) return;

        const messageToStash = message.trim();
        if (!messageToStash && images.length === 0 && fileAttachments.files.length === 0) {
            showToast(t('pendingQueue.stashEmpty'));
            inputRef.current?.focus();
            return;
        }
        if (blockUnsupportedCompact(messageToStash)) return;
        if (filesBlockSend()) return;

        const hasImages = images.length > 0;
        setIsSending(true);
        if (hasImages) {
            setIsUploadingImages(true);
        }
        try {
            const readyImages = hasImages ? await waitForImages() : [];
            const imagesToSend = readyImages.length > 0 ? readyImages : undefined;
            if (!messageToStash && !imagesToSend && attachments.length === 0) {
                return;
            }
            const result = await sync.sendOrQueueMessage(
                sessionId, messageToStash, undefined, imagesToSend, undefined,
                () => {
                    setMessage('');
                    clearDraft();
                    clearImages();
                    clearFiles();
                },
                undefined,
                attachments,
                true,
            );
            if (!result.success) {
                Modal.alert(t('common.error'), t(sendFailureKey(result.reason)));
                return;
            }
            showToast(t('pendingQueue.stashed'));
        } finally {
            setIsSending(false);
            setIsUploadingImages(false);
        }
    };

    const handleRescheduleSubmit = React.useCallback(async (pendingId: string, deliverAt: number) => {
        const success = await sync.updatePendingMessageDeliverAt(sessionId, pendingId, deliverAt);
        if (!success) {
            Modal.alert(t('common.error'), t('status.operationFailed'));
        }
        return success;
    }, [sessionId]);

    const handleSendNowPending = React.useCallback(async (pendingId: string) => {
        try {
            // The server resumes, unschedules and pins the message, then dispatches it
            // right away if the session is idle.
            const sentNow = await sync.sendPendingMessageNow(sessionId, pendingId);
            if (!sentNow.success) {
                throw new Error('send-now failed');
            }
            // Session is busy: the message now heads the queue, so abort the running turn
            // and the server dispatches it when the turn ends.
            if (!sentNow.dispatched) {
                await sessionAbort(sessionId);
            }
        } catch {
            Modal.alert(t('common.error'), t('status.operationFailed'));
        }
    }, [sessionId]);

    // The message stays queued, marked as steering, until the agent reads it; if the agent cannot
    // take it now (the turn just ended, or is compacting), it simply stays in the queue.
    const handleSteerPending = React.useCallback(async (pendingId: string) => {
        const success = await sync.steerPendingMessage(sessionId, pendingId);
        if (!success) {
            Modal.alert(t('common.error'), t('pendingQueue.steerFailed'));
        }
    }, [sessionId]);

    const handlePinPending = React.useCallback(async (pendingId: string) => {
        const success = await sync.pinPendingMessage(sessionId, pendingId);
        if (!success) {
            Modal.alert(t('common.error'), t('status.operationFailed'));
        }
    }, [sessionId]);

    const handleDeletePending = React.useCallback(async (pendingId: string) => {
        const success = await sync.deletePendingMessage(sessionId, pendingId);
        if (!success) {
            Modal.alert(t('common.error'), t('status.operationFailed'));
        }
    }, [sessionId]);

    const handlePausePending = React.useCallback(async (pendingId: string) => {
        const success = await sync.pausePendingMessage(sessionId, pendingId);
        if (!success) {
            Modal.alert(t('common.error'), t('status.operationFailed'));
        }
    }, [sessionId]);

    const handleSaveEditPending = React.useCallback(async (pendingId: string, newText: string) => {
        if (blockUnsupportedCompact(newText)) {
            return;
        }
        const success = await sync.updatePendingMessageContent(sessionId, pendingId, newText);
        if (!success) {
            Modal.alert(t('common.error'), t('status.operationFailed'));
        }
    }, [blockUnsupportedCompact, sessionId]);

    const pendingQueuePanel = pendingMessages.length > 0 ? (
        <PendingQueuePanel
            sessionId={sessionId}
            messages={pendingMessages}
            canManage={canEdit}
            isBusy={isTurnRunning}
            // The web has no Liquid Glass; the queue is frosted glass there (see GlassSurface).
            glass={useFloatingComposer || Platform.OS === 'web'}
            onSendNow={handleSendNowPending}
            onSteer={canSteer ? handleSteerPending : undefined}
            onPin={handlePinPending}
            onDelete={handleDeletePending}
            onPause={handlePausePending}
            onSaveEdit={handleSaveEditPending}
            onReschedule={handleRescheduleSubmit}
        />
    ) : null;

    // The composer is memoized, and every streamed message re-renders this screen: handing it fresh
    // callbacks and objects each time would re-render it — and re-measure its textarea — per message.
    const handleSendRef = React.useRef<(textSnapshot?: string, options?: { standalone?: boolean }) => Promise<void>>(async () => {});
    handleSendRef.current = async (textSnapshot?: string, options?: { standalone?: boolean }) => {
        const standalone = options?.standalone === true;
        // Block sending during CLI upgrade
        if (session.upgrading) {
            Modal.alert(
                t('sessionInfo.cliUpgradeAvailable'),
                t('sessionInfo.cliUpgradeSendBlocked')
            );
            return;
        }

        let messageToSend = (standalone ? (textSnapshot ?? '') : (textSnapshot ?? message)).trim();
        const hasComposerAttachments = !standalone && (images.length > 0 || fileAttachments.files.length > 0);
        if (messageToSend || hasComposerAttachments) {
            const socketStatus = storage.getState().socketStatus;
            log.log(`[SEND_DEBUG][UI] tap_send sid=${sessionId} hasText=${messageToSend.length > 0} images=${standalone ? 0 : images.length} isSending=${isSending} socket=${socketStatus}`);

            // Handle client built-in slash commands locally (/duplicate, /fork, /rename, /plan, /default, /model, /effort)
            const activeSkillBypass = standalone ? null : selectedSkillBypassRef.current;
            const slashOutcome = await executeClientSlashCommand({
                text: messageToSend,
                session,
                messagesLoaded: isLoaded,
                messageCount: messages.length,
                isTurnRunning,
                isForking: duplicateConfirming || forkingMessageId !== null,
                canFork: canForkSession(storage.getState().sessions[session.id]),
                agentModels,
                rememberedModelMode,
                reportedContextWindow,
                skillBypass: activeSkillBypass,
                strings: buildClientSlashCommandStrings(),
                onOpenDuplicateSheet: handleOpenDuplicateSheet,
                onForkLatest: () => {
                    dismissComposerKeyboard();
                    void forkSessionFromUuid({ uuid: null, skipDraft: true });
                },
                onOpenRenameModal: () => {
                    dismissComposerKeyboard();
                    void promptRenameSession(session);
                },
                onRenameSession: async (title: string) => {
                    if (!session.metadata) return;
                    await sessionUpdateSummary(session.id, session.metadata, title, session.metadataVersion, true);
                },
                onUpdatePermissionMode: updatePermissionMode,
                onUpdateModelMode: updateModelMode,
                onOpenModelPicker: handleOpenModelPickerFromCommand,
                onOpenHistory: handleOpenHistoryFromCommand,
                onOpenContextDiagnostics: handleOpenContextDiagnostics,
                onRefreshModels: refreshAgentModels,
                onAlert: (title, body) => {
                    dismissComposerKeyboard();
                    Modal.alert(title, body);
                },
                onToast: showToast,
            });
            if (slashOutcome.handled) {
                if (!standalone) {
                    selectedSkillBypassRef.current = null;
                }
                if ('forwardMessage' in slashOutcome) {
                    messageToSend = slashOutcome.forwardMessage;
                } else {
                    if (!standalone && slashOutcome.clearDraft) {
                        setMessage('');
                        clearDraft();
                    }
                    return;
                }
            } else if (!standalone) {
                selectedSkillBypassRef.current = null;
            }

            // Handle /usage command locally (never forwarded to the model unless a same-name Skill was explicitly picked)
            if (activeSkillBypass?.command !== 'usage' && isUsageSlashCommandInput(messageToSend)) {
                dismissComposerKeyboard();
                if (!standalone) {
                    setMessage('');
                    clearDraft();
                }
                if (
                    resolveSessionUsageProvider(session.metadata) === 'deepseek'
                    && !storage.getState().sessionCapabilities[sessionId]
                ) {
                    await sync.fetchSessionCapabilities(sessionId).catch(() => {});
                }
                openSessionUsageCommand({
                    sessionId,
                    metadata: session.metadata,
                    capabilities: storage.getState().sessionCapabilities[sessionId]?.capabilities,
                    isOnline: sessionStatus.isConnected,
                    sessionTitle: getSessionName(session),
                    onOpenSheet: (provider) => {
                        setAccountQuotaSheet({ visible: true, provider });
                    },
                });
                return;
            }

            // Handle native /btw and /side commands strictly via capability gating and isolated RPC
            const parsedSide = parseSideQuestionCommand(messageToSend);
            if (parsedSide.isSideCommand && activeSkillBypass?.command !== parsedSide.command) {
                if (!sessionStatus.isConnected) {
                    dismissComposerKeyboard();
                    Modal.alert(t('sideQuestion.title'), t('files.sessionOffline'));
                    return;
                }
                if (!storage.getState().sessionCapabilities[sessionId]) {
                    await sync.fetchSessionCapabilities(sessionId).catch(() => {});
                }
                const capabilities = storage.getState().sessionCapabilities[sessionId]?.capabilities;
                const sideDecision = evaluateSideQuestionInput({
                    text: messageToSend,
                    hasAttachments: !standalone && (images.length > 0 || fileAttachments.files.length > 0),
                    capabilities,
                });
                if (sideDecision.kind === 'unsupported') {
                    dismissComposerKeyboard();
                    Modal.alert(t('sideQuestion.unsupportedTitle'), t('sideQuestion.unsupportedMessage'));
                    return;
                }
                if (sideDecision.kind === 'attachments_not_supported') {
                    dismissComposerKeyboard();
                    Modal.alert(t('sideQuestion.plainTextOnlyTitle'), t('sideQuestion.plainTextOnlyMessage'));
                    return;
                }
                if (sideDecision.kind === 'open') {
                    dismissComposerKeyboard();
                    if (!standalone) {
                        setMessage('');
                        clearDraft();
                    }
                    setSideQuestionSheet((prev) => ({
                        visible: true,
                        initialQuestion: sideDecision.question || null,
                        nonce: prev.nonce + 1,
                    }));
                    return;
                }
            }

            if (blockUnsupportedCompact(messageToSend)) return;

            if (!standalone && filesBlockSend()) return;

            // Remembered before the send resolves so a failed message can still be recalled.
            rememberSentInput(messageToSend);
            rememberSentSuggestions(session.metadata?.flavor ?? 'claude', messageToSend);

            const hasImages = !standalone && images.length > 0;
            const attachmentsToSend = standalone ? [] : attachments;

            // Set sending state
            setIsSending(true);
            if (hasImages) {
                setIsUploadingImages(true);
            }

            try {
                const readyImages = hasImages ? await waitForImages() : [];
                const imagesToSend = readyImages.length > 0 ? readyImages : undefined;
                if (!messageToSend && !imagesToSend && attachmentsToSend.length === 0) {
                    return;
                }
                const contentForRetry = messageToSend + JSON.stringify(imagesToSend || []) + JSON.stringify(attachmentsToSend);

                // Check if this is a retry of the same content
                const existingLocalId = failedMessageRef.current?.content === contentForRetry
                    ? failedMessageRef.current.localId
                    : undefined;

                const result = await sync.sendOrQueueMessage(
                    sessionId, messageToSend, undefined, imagesToSend, existingLocalId,
                    // Clear input before message appears in the list (skipped for standalone quick-command submits)
                    standalone
                        ? undefined
                        : () => {
                            setMessage('');
                            clearDraft();
                            clearImages();
                            clearFiles();
                        },
                    undefined,
                    attachmentsToSend,
                );
                const mode = result.success ? result.mode : 'failed';
                const errorText = result.success ? 'none' : (result.error || 'none');
                log.log(`[SEND_DEBUG][UI] send_result sid=${sessionId} success=${result.success} mode=${mode} localId=${result.localId} error=${errorText}`);

                if (result.success) {
                    failedMessageRef.current = null;
                    trackMessageSent();
                } else {
                    failedMessageRef.current = { localId: result.localId, content: contentForRetry };
                    log.log(`[SEND_DEBUG][UI] record_retry sid=${sessionId} localId=${result.localId} reason=${result.reason}`);
                    Modal.alert(t('common.error'), t(sendFailureKey(result.reason)));
                }
            } finally {
                setIsSending(false);
                setIsUploadingImages(false);
            }
        }
    };
    const handleSend = React.useCallback((textSnapshot?: string) => handleSendRef.current(textSnapshot), []);
    const handleTriggerQuickCommand = React.useCallback((cmd: QuickCommand) => {
        if (cmd.autoSubmit) {
            void handleSendRef.current(cmd.content, { standalone: true });
            return;
        }
        setMessage((prev) => (prev.trim() ? `${prev}\n${cmd.content}` : cmd.content));
        if (Platform.OS === 'web') {
            inputRef.current?.focus();
        }
    }, []);
    const handleAutocompleteSuggestionSelect = React.useCallback((suggestion: ActiveSuggestionItem) => {
        if (suggestion.kind === 'quick-command' && suggestion.quickCommand) {
            selectedSkillBypassRef.current = null;
            if (suggestion.quickCommand.autoSubmit) {
                setMessage('');
                clearDraft();
                void handleSendRef.current(suggestion.quickCommand.content);
            }
            return;
        }
        selectedSkillBypassRef.current = updateSkillBypassOnSuggestionSelect(suggestion);
    }, [clearDraft]);
    const handleAbort = React.useCallback(() => sessionAbort(sessionId), [sessionId]);
    const handleFileViewerPress = React.useCallback(() => router.push(`/session/${sessionId}/files`), [router, sessionId]);
    const usesDollarPrefix = session.metadata?.flavor === 'codex' || !!session.metadata?.codexSessionId;
    const autocompletePrefixes = React.useMemo(() => usesDollarPrefix ? ['@', '#', '/', '$'] : ['@', '#', '/'], [usesDollarPrefix]);
    const autocompleteSuggestions = React.useCallback((query: string) => getSuggestions(sessionId, query, { agentModels }), [sessionId, agentModels]);
    const contextWindowSize = session.agentState?.contextWindowSize;
    const latestUsage = session.latestUsage;
    const usageData = React.useMemo(() => sessionUsage ? {
        inputTokens: sessionUsage.inputTokens,
        outputTokens: sessionUsage.outputTokens,
        cacheCreation: sessionUsage.cacheCreation,
        cacheRead: sessionUsage.cacheRead,
        contextSize: sessionUsage.contextSize,
        contextWindowSize: sessionUsage.contextWindowSize ?? contextWindowSize ?? undefined,
    } : latestUsage ? {
        inputTokens: latestUsage.inputTokens,
        outputTokens: latestUsage.outputTokens,
        cacheCreation: latestUsage.cacheCreation,
        cacheRead: latestUsage.cacheRead,
        contextSize: latestUsage.contextSize,
        contextWindowSize: latestUsage.contextWindowSize ?? contextWindowSize ?? undefined,
    } : undefined, [sessionUsage, latestUsage, contextWindowSize]);
    const contextDiagnosticsSnapshot = React.useMemo(
        () => contextDiagnosticsVisible
            ? computeContextDiagnostics({ session, usageData, agentModels, messages })
            : null,
        [contextDiagnosticsVisible, session, usageData, agentModels, messages],
    );
    const handleImagesChange = React.useCallback((newImages: { id?: string; uri: string }[]) => {
        // Handle image removal by finding removed index (iterate backwards so indices stay valid).
        const remainingKeys = new Set(newImages.map((img) => img.id ?? img.uri));
        for (let index = images.length - 1; index >= 0; index--) {
            const img = images[index]!;
            if (!remainingKeys.has(img.id ?? img.uri)) {
                removeImage(index);
            }
        }
    }, [images, removeImage]);

    // A pending AskUserQuestion is answered in a panel docked over the composer, not in the list.
    const pendingQuestion = usePendingAskUserQuestion(messages);
    const input = canEdit ? (
        <AskUserQuestionDock sessionId={sessionId} tool={pendingQuestion}>
        <AgentInput
            ref={inputRef}
            rememberedModelMode={rememberedModelMode}
            panelSideMargin
            glassPanel={useFloatingComposer}
            placeholder={t('session.inputPlaceholder')}
            value={message}
            onChangeText={handleMessageChange}
            sessionId={sessionId}
            inputHistory={inputHistory}
            permissionMode={permissionMode}
            onPermissionModeChange={updatePermissionMode}
            modelMode={modelMode as any}
            onModelModeChange={updateModelMode as any}
            fastMode={fastMode}
            onFastModeChange={updateFastMode}
            metadata={session.metadata}
            agentModels={agentModels}
            agentModelsLoading={agentModelsLoading}
            onRefreshModels={refreshAgentModels}
            connectionStatus={inputConnectionStatus}
            onSend={handleSend}
            isSending={isSending}
            onMicPress={micButtonState.onMicPress}
            isMicActive={micButtonState.isMicActive}
            onAbort={handleAbort}
            // A turn is in flight while it is thinking, while the send is still awaiting its
            // first signal, and while it is blocked on a permission request - all three can be
            // aborted; only the online-and-idle `waiting` state cannot.
            isBusy={sessionStatus.state === 'thinking' || sessionStatus.state === 'awaiting' || sessionStatus.state === 'permission_required'}
            onFileViewerPress={handleFileViewerPress}
            // Autocomplete configuration
            autocompletePrefixes={autocompletePrefixes}
            autocompleteSuggestions={autocompleteSuggestions}
            onSuggestionSelect={handleAutocompleteSuggestionSelect}
            openSettingsRequest={openSettingsRequest}
            onQuickCommandsPress={handleOpenQuickCommands}
            usageData={usageData}
            alwaysShowContextSize={alwaysShowContextSize}
            images={images}
            onImagesChange={handleImagesChange}
            onImageButtonPress={handleImageButtonPress}
            imageMenuItems={imagePickerMenuItems}
            supportsImages={supportsImages}
            isUploadingImages={isUploadingImages}
            files={fileAttachments.files}
            onRemoveFile={fileAttachments.removeFile}
            onRetryFile={fileAttachments.retryFile}
        />
        </AskUserQuestionDock>
    ) : isSessionArchived(session) ? (
        <ArchivedSessionBanner session={session} glass={useFloatingComposer} />
    ) : null;


    return (
        <>
            {/* Hidden file input for web image upload */}
            {Platform.OS === 'web' && (
                <input
                    ref={fileInputRef as any}
                    type="file"
                    accept={canAttachFiles ? 'image/jpeg,image/png,image/gif,image/webp,video/*' : 'image/jpeg,image/png,image/gif,image/webp'}
                    multiple
                    style={{ display: 'none' }}
                    onChange={handleFileInputChange as any}
                />
            )}


            {/* Main content area - no padding since header is overlay */}
            <View
                ref={dropZoneRef}
                onLayout={handleContentAreaLayout}
                {...(minimapItems.length > 0 ? edgeTouchHandlers : null)}
                style={{ flexBasis: 0, flexGrow: 1, position: 'relative', paddingBottom: useNativeChatLayout ? 0 : safeArea.bottom + ((isRunningOnMac() || Platform.OS === 'web') ? 8 : 0) }}
            >
                <AgentContentView
                    safeAreaLayout={useNativeChatLayout}
                    floatingInput={useFloatingComposer}
                    composerHeight={composerHeight}
                    content={content}
                    input={input}
                    betweenContentAndInput={pendingQueuePanel}
                />
                <SessionFindBar {...sessionFind.barProps} />
                {isDraggingFile && (
                    <View
                        pointerEvents="none"
                        style={{
                            position: 'absolute',
                            top: 8,
                            left: 8,
                            right: 8,
                            bottom: 8,
                            zIndex: 997,
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderWidth: 2,
                            borderStyle: 'dashed',
                            borderColor: '#007AFF',
                            borderRadius: 8,
                            backgroundColor: theme.dark ? 'rgba(0, 122, 255, 0.14)' : 'rgba(0, 122, 255, 0.08)',
                        }}
                    >
                        <Ionicons name="cloud-upload-outline" size={42} color="#007AFF" />
                    </View>
                )}
            </View >

            <ConversationMinimap
                userMessages={minimapItems}
                activeMessageId={minimapActiveMessageId}
                onJumpToMessage={handleMinimapJump}
                contentWidth={contentAreaWidth}
                onRegisterMinimapEdgeTouch={handleRegisterMinimapEdgeTouch}
                hasMore={minimapHasMore}
                loadingMore={minimapLoadingMore}
                onLoadMore={handleMinimapLoadMore}
            />

            {/* Back button for landscape phone mode when header is hidden */}
            {
                shouldHideSessionHeaderForCompactLayout(shouldUseCompactLandscapeSessionLayout) && (
                    <Pressable
                        onPress={() => router.back()}
                        style={{
                            position: 'absolute',
                            top: safeArea.top + 8,
                            left: 16,
                            width: 44,
                            height: 44,
                            borderRadius: 22,
                            backgroundColor: `rgba(${theme.dark ? '28, 23, 28' : '255, 255, 255'}, 0.9)`,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...Platform.select({
                                ios: {
                                    shadowColor: '#000',
                                    shadowOffset: { width: 0, height: 2 },
                                    shadowOpacity: 0.1,
                                    shadowRadius: 4,
                                },
                                android: {
                                    elevation: 2,
                                }
                            }),
                        }}
                        hitSlop={15}
                    >
                        <Ionicons
                            name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'}
                            size={Platform.select({ ios: 28, default: 24 })}
                            color={theme.dark ? '#fff' : '#000'}
                        />
                    </Pressable>
                )
            }

            {/* Side Question Floating Sheet / Drawer */}
            <SideQuestionSheet
                visible={sideQuestionSheet.visible}
                sessionId={sessionId}
                mode={sideQuestionCapability.sideQuestionMode}
                initialQuestion={sideQuestionSheet.initialQuestion}
                openNonce={sideQuestionSheet.nonce}
                onClose={handleCloseSideQuestionSheet}
            />

            {/* Duplicate Sheet */}
            <DuplicateSheet
                visible={duplicateSheetVisible}
                messages={duplicateMessages}
                loading={duplicateLoading}
                loadingMore={duplicateLoadingMore}
                hasMore={duplicateHasMore}
                confirming={duplicateConfirming}
                onClose={handleCloseDuplicateSheet}
                onSelect={handleDuplicateSelect}
                onLoadMore={handleLoadMoreDuplicateMessages}
            />

            {/* Add (+) menu sheet */}
            <ActionMenuModal
                visible={imagePickerSheetVisible}
                items={imagePickerMenuItems}
                title={t('session.addMenuTitle')}
                onClose={handleCloseImagePickerSheet}
                deferItemPress
            />

            <ScheduleMessageSheet
                visible={scheduleSheet.visible}
                mode="create"
                // Read when the sheet opens; while it is closed the composer's text would only re-render it.
                initialText={scheduleSheet.visible ? message : ''}
                imageCount={images.length}
                fileCount={fileAttachments.files.length}
                limitEndsAt={scheduleSheet.limitEndsAt}
                autoFocus={scheduleSheet.autoFocus}
                onClose={handleCloseScheduleSheet}
                onSubmit={handleScheduleSubmit}
            />

            <ContextDiagnosticsSheet
                visible={contextDiagnosticsVisible}
                snapshot={contextDiagnosticsSnapshot}
                agentName={agentDisplayName(session.metadata?.flavor, session.metadata?.qoderBuild)}
                onClose={() => setContextDiagnosticsVisible(false)}
            />

            <AccountQuotaSheet
                visible={accountQuotaSheet.visible}
                sessionId={sessionId}
                provider={accountQuotaSheet.provider}
                sessionTitle={getSessionName(session)}
                onClose={() => setAccountQuotaSheet((prev) => (prev.visible ? { ...prev, visible: false } : prev))}
            />

            <QuickCommandsSheet
                visible={quickCommandsVisible}
                mode="agent-prompt"
                repoKey={sessionRepoKey}
                repoKeys={sessionRepoKeys}
                onTrigger={handleTriggerQuickCommand}
                onClose={handleCloseQuickCommands}
            />

        </>
    )
}


/**
 * The chat header's two buttons: delegations or a new session, then the avatar. A tap on either
 * does what it always did; a long press on either opens the header's menu — on iOS natively, out
 * of the button pressed, as the sessions list's "+" in the same capsule does; elsewhere as a sheet
 * (`onOpenMenu`).
 */
const SubsessionLinkHeaderButton = React.memo((props: {
    autoCallback: boolean;
    loading?: boolean;
    onPress: () => void;
    menu: ActionMenuItem[] | null;
    onOpenMenu: () => void;
    leading?: boolean;
}) => {
    const { theme } = useUnistyles();
    const menu = props.menu ? { items: props.menu, onOpen: props.onOpenMenu } : undefined;
    const tooltip = props.autoCallback
        ? t('subsession.autoCallbackEnabledTooltip')
        : t('subsession.autoCallbackDisabledTooltip');
    return (
        <HeaderButton
            onPress={props.onPress}
            menu={menu}
            accessibilityLabel={tooltip}
            leading={props.leading}
        >
            <Ionicons
                name={props.autoCallback ? 'link-outline' : 'unlink-outline'}
                size={22}
                color={props.autoCallback ? theme.colors.header.tint : theme.colors.textSecondary}
                style={props.loading ? { opacity: 0.5 } : undefined}
            />
        </HeaderButton>
    );
});

const ChatHeaderRight = React.memo((props: {
    sessionId?: string;
    flavor?: string | null;
    avatarId?: string;
    isConnected?: boolean;
    onAvatarPress?: () => void;
    /** The CLI version this session can restart on; its icon then takes the avatar's place. */
    cliUpgrade: string | null;
    onNewSession?: () => void;
    /** When the session is idle with active background tasks, the + icon switches to a loading spinner. */
    backgroundTasksLoading?: boolean;
    onBackgroundTasksPress?: () => void;
    /** For active subsessions: whether turns auto-report back to the parent session (`null` hides the button). */
    subsessionAutoCallback?: boolean | null;
    subsessionAutoCallbackLoading?: boolean;
    onSubsessionLinkPress?: () => void;
    menu: ActionMenuItem[] | null;
    onOpenMenu: () => void;
}) => {
    const { theme } = useUnistyles();
    const menu = props.menu ? { items: props.menu, onOpen: props.onOpenMenu } : undefined;
    return (
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            {props.subsessionAutoCallback !== undefined && props.subsessionAutoCallback !== null && props.onSubsessionLinkPress ? (
                <SubsessionLinkHeaderButton
                    autoCallback={props.subsessionAutoCallback}
                    loading={props.subsessionAutoCallbackLoading}
                    onPress={props.onSubsessionLinkPress}
                    menu={props.menu}
                    onOpenMenu={props.onOpenMenu}
                    leading
                />
            ) : null}
            {props.backgroundTasksLoading && props.onBackgroundTasksPress ? (
                <HeaderButton
                    onPress={props.onBackgroundTasksPress}
                    menu={menu}
                    accessibilityLabel={t('backgroundTasks.viewRunning')}
                    leading
                >
                    <ActivityIndicator
                        size="small"
                        color={theme.colors.header.tint}
                    />
                </HeaderButton>
            ) : props.onNewSession ? (
                <HeaderButton
                    onPress={props.onNewSession}
                    menu={menu}
                    accessibilityLabel={t('newSession.startNewSessionInFolder')}
                    leading
                >
                    <Ionicons
                        name="add"
                        size={26}
                        color={theme.colors.header.tint}
                    />
                </HeaderButton>
            ) : null}
            {props.onAvatarPress && props.cliUpgrade ? (
                <HeaderButton
                    onPress={props.onAvatarPress}
                    menu={menu}
                    accessibilityLabel={t('sessionInfo.sessionUpgradeBanner', { version: props.cliUpgrade })}
                >
                    <Ionicons name="arrow-up-circle-outline" size={30} color={theme.colors.box.success.text} />
                </HeaderButton>
            ) : (props.sessionId || props.avatarId) && props.onAvatarPress && (
                <HeaderButton
                    onPress={props.onAvatarPress}
                    menu={menu}
                >
                    <SessionAgentCircleIcon
                        sessionId={props.sessionId}
                        flavor={props.flavor}
                        size={36}
                        connected={props.isConnected}
                    />
                </HeaderButton>
            )}
        </View>
    );
});

function HeaderButton({ leading, accessibilityLabel, menu, onPress, children }: {
    onPress: () => void;
    /** Opened on a long press; `onOpen` shows it where there is no native menu. */
    menu?: { items: ActionMenuItem[]; onOpen: () => void };
    accessibilityLabel?: string;
    /** The leading button keeps a gap to the avatar. */
    leading?: boolean;
    children: React.ReactNode;
}) {
    const style = {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: leading ? HEADER_LEADING_ACTION_MARGIN : 0,
    } as const;
    if (menu) {
        return (
            <NativeMenu
                items={menu.items}
                activation="longPress"
                onPress={onPress}
                onFallbackOpen={menu.onOpen}
                style={style}
            >
                <View style={{ flex: 1, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center' }} accessible accessibilityRole="button" accessibilityLabel={accessibilityLabel}>
                    {children}
                </View>
            </NativeMenu>
        );
    }
    return (
        <Pressable
            onPress={onPress}
            hitSlop={15}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            style={style}
        >
            {children}
        </Pressable>
    );
}
